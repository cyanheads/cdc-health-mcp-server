/**
 * @fileoverview Inspect SoQL clauses for query notices without rewriting the request.
 * @module mcp-server/tools/definitions/soql-guidance
 */

import { parseRowCount } from '@/services/socrata/row-count.js';
import type { QueryOptions } from '@/services/socrata/socrata-service.js';

type Term = { text: string; tokens: string[] };
const WORD = /[\p{L}\p{N}\p{M}_$:@]+/uy;

/** Keep quoted text intact and split only at commas outside calls. */
function terms(source: string): Term[] {
  const parts: Term[] = [];
  let start = 0;
  const spans: string[] = [];
  let depth = 0;
  let tokens: string[] = [];
  function finish(end: number) {
    if (tokens.length) {
      spans.push(source.slice(start, end));
      parts.push({ text: spans.join(' ').trim(), tokens });
    }
    spans.length = 0;
    tokens = [];
    start = end + 1;
  }
  for (let i = 0; i < source.length; ) {
    const from = i;
    const c = source.charAt(i++);
    if (/\s/.test(c)) continue;
    if (c === ',' && depth === 0) {
      finish(from);
      continue;
    }
    if (c === '-' && source[i] === '-') {
      spans.push(source.slice(start, from));
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      start = i;
      continue;
    }
    if (c === '/' && source[i] === '*') {
      const end = source.indexOf('*/', i + 1);
      spans.push(source.slice(start, from));
      i = end < 0 ? source.length : end + 2;
      start = i;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      while (i < source.length) {
        const next = source[i++];
        if (c === '"' && next === '\\') i++;
        else if (next === c) {
          if (c === "'" && source[i] === c) i++;
          else break;
        }
      }
    } else if (c === '(') depth++;
    else if (c === ')') depth--;
    else {
      WORD.lastIndex = from;
      if (WORD.test(source)) i = WORD.lastIndex;
    }
    tokens.push(source.slice(from, i));
  }
  finish(source.length);
  return parts;
}

function identifier(token: string | undefined) {
  if (!token) return;
  if (token.startsWith('`') && token.endsWith('`')) return token.slice(1, -1);
  return /^[:_$\p{L}]/u.test(token) ? token : undefined;
}

// Aggregate overloads in Socrata's SoQLFunctions, including unary spatial_union.
const AGGREGATES = new Set([
  'count',
  'count_distinct',
  'sum',
  'avg',
  'median',
  'min',
  'max',
  'stddev_pop',
  'stddev_samp',
  'regr_intercept',
  'regr_r2',
  'regr_slope',
  'extent',
  'spatial_union',
  'bool_and',
  'bool_or',
]);

function hasAggregate(tokens: string[]) {
  const stack: { name: string; multiple: boolean }[] = [];
  for (const [i, token] of tokens.entries()) {
    if (token === '(') stack.push({ name: tokens[i - 1]?.toLowerCase() ?? '', multiple: false });
    else if (token === ',') {
      const parent = stack.at(-1);
      if (parent) parent.multiple = true;
    } else if (token === ')') {
      const call = stack.pop();
      if (!call || !AGGREGATES.has(call.name) || (call.name === 'spatial_union' && call.multiple))
        continue;
      if (tokens[i + 1]?.toLowerCase() !== 'over') return true;
    }
  }
  return false;
}

/** Strip only wrappers enclosing the entire expression, never the two operands in (x)+(y). */
function unwrapped(tokens: string[]) {
  if (tokens[0] !== '(' || tokens.at(-1) !== ')') return tokens;
  let start = 0;
  while (tokens[start] === '(') start++;
  let end = tokens.length;
  while (tokens[end - 1] === ')') end--;
  let wrappers = start;
  let depth = start;
  for (let i = start; i < end; i++) {
    if (tokens[i] === '(') depth++;
    else if (tokens[i] === ')') wrappers = Math.min(wrappers, --depth);
  }
  return depth === tokens.length - end && wrappers > 0 ? tokens.slice(wrappers, -wrappers) : tokens;
}

function column({ text, tokens }: Term) {
  const alias = tokens.at(-2)?.toLowerCase() === 'as' ? tokens.at(-1) : undefined;
  const raw = alias ? tokens.slice(0, -2) : tokens;
  const expr = unwrapped(raw);
  const source = expr.length === 1 ? identifier(expr[0]) : undefined;
  const direct =
    expr.length === 4 &&
    expr[0]?.toLowerCase() === 'count' &&
    expr[1] === '(' &&
    expr[2] === '*' &&
    expr[3] === ')';
  // Socrata gives an unaliased parenthesized field a generated name.
  const name = identifier(alias) ?? (raw === expr ? source : undefined);
  return { name, source, direct, expr, order: alias ?? text, aggregate: hasAggregate(expr) };
}

const SORT_MODIFIERS = new Set(['asc', 'desc', 'null', 'nulls', 'first', 'last']);
function sortKey(tokens: string[]) {
  let end = tokens.length;
  while (end > 1 && SORT_MODIFIERS.has(tokens[end - 1]?.toLowerCase() ?? '')) end--;
  return unwrapped(tokens.slice(0, end))
    .map((t) => identifier(t)?.toLowerCase() ?? t)
    .join(' ');
}

/** Resolve names only for explicit fields, aliases and direct counts with SODA's known key. */
export function inspectQuery({ select, order, group, having }: QueryOptions) {
  const list = terms(select ?? '*');
  const firstTerm = list[0];
  const distinct = firstTerm?.tokens[0]?.toLowerCase() === 'distinct';
  if (distinct && firstTerm) {
    firstTerm.tokens.shift();
    firstTerm.text = firstTerm.text.slice('distinct'.length).trimStart();
  }
  const columns = list.map(column);
  const aggregate = columns.some((c) => c.aggregate) || Boolean(having);
  const wildcard = columns.find((c) => c.expr[0] === '*');
  const systemWildcard = columns.find((c) => c.expr[0] === ':' && c.expr[1] === '*');
  const distinctWildcard = distinct && (wildcard || systemWildcard);
  const names = new Map<string, string>();
  const sources = new Map<string, string>();
  const counts = new Set<string>();
  for (const { name, source, direct } of columns) {
    // A competing explicit alias can move an unaliased count(*) to count_1.
    if (direct) counts.add(name?.toLowerCase() ?? 'count');
    if (!name) continue;
    const key = name.toLowerCase();
    names.set(key, name);
    if (source) sources.set(source.toLowerCase(), name);
  }

  if (columns.some((c) => !c.direct && c.name?.toLowerCase() === 'count')) counts.delete('count');
  const sorted = terms(order ?? '');
  const original =
    order?.includes('--') || order?.includes('/*')
      ? sorted.map((t) => t.text).join(', ')
      : order?.trim();
  const present = new Set(sorted.map((term) => sortKey(term.tokens)));
  const additions: string[] = [];
  let reason: string;
  if (group) {
    reason = 'The grouped columns identify each row of a grouped result';
    for (const { text, tokens } of terms(group)) {
      if (!present.has(sortKey(tokens))) additions.push(text);
    }
  } else if (distinct) {
    reason = 'The selected columns identify each row of a distinct select';
    for (const c of columns) {
      if (distinctWildcard) break;
      if (c.name && present.has(c.name.toLowerCase())) continue;
      if (!present.has(sortKey(c.expr))) additions.push(c.order);
    }
  } else {
    reason = '":id" is the row identifier every dataset carries';
    if (!present.has(':id')) additions.push(':id');
  }

  function resume(nextOffset: number) {
    if (distinctWildcard)
      return 'For gap-free paging, list the DISTINCT columns explicitly in select and restart at offset=0 with all selected columns as sortable order keys. A wildcard leaves the tie-breakers unknown.';
    if (original && !additions.length)
      return `Call again with offset=${nextOffset} and the same order="${original}" to continue.`;
    const suggested = [original, ...additions].filter(Boolean).join(', ');
    return `To page on without skipping or repeating rows, call again from offset=0 with order="${suggested}" and continue by offset from there. ${reason}, and this page was read without that tie-breaker, so the rows returned so far need not be the ones that order puts first.`;
  }

  function missing(rows: Record<string, unknown>[], fieldless: boolean) {
    const guidance: string[] = [];
    const first = rows[0];
    if (!first) return guidance;
    if (names.size && !fieldless) {
      const absent = new Map(names);
      for (const row of rows) {
        for (const key of Object.keys(row)) absent.delete(key.toLowerCase());
        if (!absent.size) break;
      }
      if (absent.size)
        guidance.push(
          `Selected fields absent throughout this page: ${[...absent.values()].join(', ')}. Socrata omits null fields.`,
        );
    }
    const lead = sorted[0];
    if (lead?.tokens.at(-1)?.toLowerCase() !== 'desc' || (aggregate && !group)) return guidance;
    const expression = unwrapped(lead.tokens.slice(0, -1));
    const field = expression.length === 1 ? identifier(expression[0]) : undefined;
    if (!field) return guidance;
    const key = field.toLowerCase();
    const star = key.startsWith(':') ? systemWildcard : wildcard;
    const included = star && !star.expr.some((t) => identifier(t)?.toLowerCase() === key);
    const projected = names.get(key) ?? sources.get(key) ?? (included ? field : undefined);
    const projectedKey = projected?.toLowerCase();
    if (projected && !Object.keys(first).some((k) => k.toLowerCase() === projectedKey)) {
      const ranking = [
        `${lead.text} NULL LAST`,
        ...sorted.slice(1).map((t) => t.text),
        ...additions,
      ].join(', ');
      guidance.push(
        `The first row lacks ${projected}. Socrata puts nulls first on DESC${fieldless || guidance.length ? '' : ' and omits null fields'}. To rank populated values first, restart at offset=0 with order="${ranking}".`,
      );
    }
    return guidance;
  }

  function inputCount(row: Record<string, unknown>) {
    for (const [key, value] of Object.entries(row)) {
      if (counts.has(key.toLowerCase())) {
        const count = parseRowCount(value);
        if (count !== undefined) return count;
      }
    }
    return;
  }
  return { aggregate, resume, missing, inputCount };
}
