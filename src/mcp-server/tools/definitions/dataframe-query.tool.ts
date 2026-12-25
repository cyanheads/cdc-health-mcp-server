/**
 * @fileoverview Tool to run one read-only SQL SELECT over the WONDER tables cdc_query_wonder
 * staged on this server's DataCanvas.
 * @module mcp-server/tools/definitions/dataframe-query
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  DUCKDB_ERROR_REASONS,
  type QueryResult,
  SQL_GATE_REASONS,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { liveCanvas } from '@/services/canvas-accessor.js';
import { MAX_STAGED_TABLES } from '@/services/wonder/staged-table.js';
import { escapeTableCell, markdownCodeSpan } from '@/utils/markdown.js';

/** Rows returned when the caller names no limit. */
const DEFAULT_LIMIT = 100;
/** Most rows one call returns; a larger limit is lowered to this with a notice. */
const MAX_LIMIT = 2_500;

const count = (n: number) => n.toLocaleString('en-US');

/**
 * Suffix repeated column names (`name`, `name:1`, `name:2`) to match DuckDB's
 * `getRowObjectsJson()` row keys on both non-empty and empty results.
 */
function deduplicateColumns(columns: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((name) => {
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return n === 0 ? name : `${name}:${n}`;
  });
}

/**
 * A value a GFM table cell carries losslessly: a number, a boolean, null (an empty cell), or a
 * non-empty single-line string with no surrounding whitespace, which `escapeTableCell` leaves
 * reading back as written.
 */
function fitsTableCell(value: unknown): boolean {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return true;
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.trim() === value &&
    !value.includes('\n') &&
    !value.includes('\r')
  );
}

export const dataframeQuery = tool('cdc_dataframe_query', {
  title: 'Query Staged WONDER Tables',
  description: `Rank, compare, aggregate, or join staged WONDER tables with one read-only DuckDB SELECT. Use the stagedTable from cdc_query_wonder or a name from cdc_dataframe_describe. Tables keep CDC row order: SELECT * FROM <name> LIMIT <n> OFFSET <m> continues an inline page without another WONDER request. Each <measure>_status holds CDC's token (Suppressed, Unreliable, Not Applicable) or null for a numeric value. Null sorts last in either direction. Dimensions are text; provisional year and month labels carry a suffix for whichever years remain provisional (e.g. '2026 (provisional and partial)'), so match them with year LIKE '2026%' or month LIKE '%, 2026%'. Tables grouped by month also stage a DATE column month_start (first of each month, NULL when unparseable such as 'Not Stated') for chronological sorting, date comparisons, and calendar math. BIGINT results such as count(*) are strings; cast to DOUBLE for a number. File, network, and settings reads are refused. Tables expire an hour after their last read, or earlier, earliest-expiring first, at ${MAX_STAGED_TABLES} tables.`,
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'missing_table',
      code: JsonRpcErrorCode.NotFound,
      when: `The SQL names a table that is not staged — dropped after an hour unread or earlier to make room once ${MAX_STAGED_TABLES} were staged, never staged, or mistyped — or nothing is staged on this server yet.`,
      recovery:
        'Call cdc_dataframe_describe to list the tables staged now, or call cdc_query_wonder again at offset 0 to stage the table afresh and query the name it returns.',
    },
    {
      reason: 'invalid_sql',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The SELECT did not parse or bind — a syntax error, unknown column, or unknown function.',
      recovery: 'Fix the syntax or identifier the diagnostic points to and retry the SELECT.',
    },
    {
      reason: 'reserved_column_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SELECT returns a column named __proto__, which a reply row cannot hold as a key.',
      recovery:
        'Rename the column with AS to any other name, such as AS proto, and retry the SELECT.',
    },
    {
      reason: SQL_GATE_REASONS.multiStatement,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The SQL contains more than one statement.',
      recovery: 'Send one read-only SELECT statement per call over the staged tables.',
    },
    {
      reason: SQL_GATE_REASONS.deniedFunction,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The SELECT calls a function that accesses data outside the staged tables or reads engine settings.',
      recovery: 'Remove the function the message names and query the staged tables.',
    },
    {
      reason: SQL_GATE_REASONS.nonSelectStatement,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The statement is not one read-only SELECT — DDL, DML, utility statements, or a PIVOT that lists no IN values.',
      recovery:
        'Send one read-only SELECT over the staged tables; for PIVOT, list the values as ON column IN (value, ...).',
    },
    {
      reason: SQL_GATE_REASONS.planOperatorNotAllowed,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The SELECT plan uses an operation outside the canvas read-only query surface.',
      recovery:
        'Rewrite the query using joins, aggregates, window functions, or CTEs over staged tables.',
    },
    {
      reason: DUCKDB_ERROR_REASONS.sqlReadOnly,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The statement names a file or attempts an operation the read-only canvas refuses.',
      recovery:
        'Send a SELECT that references only staged tables. Use cdc_dataframe_describe to list them.',
    },
    {
      reason: DUCKDB_ERROR_REASONS.sqlExecutionError,
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The SELECT parsed and bound, but a value or function argument caused it to fail during execution.',
      recovery:
        'Correct the expression or filter the rows the diagnostic names. Use TRY_CAST when a cast may fail.',
    },
  ],

  input: z.object({
    sql: z
      .string()
      .min(1)
      .describe(
        'One read-only SELECT (DuckDB SQL) over staged tables, named as stagedTable or cdc_dataframe_describe gives them. A trailing semicolon is accepted.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_LIMIT)
      .describe(
        `Most rows to return (default ${DEFAULT_LIMIT}). At most ${count(MAX_LIMIT)} rows come back per call; a larger limit is lowered to ${count(MAX_LIMIT)} and the notice says so. Put LIMIT and OFFSET in the SQL to page past them.`,
      ),
  }),

  output: z.object({
    columns: z
      .array(z.string())
      .describe(
        'Result column names, in SELECT order. A name the SELECT repeats comes back suffixed (deaths, deaths:1), so each keys its own value in rows.',
      ),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        'Result rows, keyed by column name, in the order the SELECT produced them. DOUBLE and INTEGER values are numbers, except that a DOUBLE NaN, Infinity, or -Infinity comes back as that string; DATE (YYYY-MM-DD), BIGINT, DECIMAL, and text values are strings; null where the value is null.',
      ),
    rowCount: z.number().describe('Rows returned in this response.'),
  }),

  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe('True when the SELECT produced more rows than were returned.'),
    shown: z.number().optional().describe('Rows returned, present when truncated is set.'),
    cap: z
      .number()
      .optional()
      .describe(
        `The row limit that ended the response — limit, lowered to ${count(MAX_LIMIT)} when set higher. Present when truncated is set.`,
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Present when more rows remain than were returned, saying how to reach them, or when limit was lowered to ${count(MAX_LIMIT)}.`,
      ),
  },

  async handler(input, ctx) {
    const instance = await liveCanvas(ctx);
    if (!instance) {
      throw ctx.fail(
        'missing_table',
        'Nothing is staged on this server yet, so the SELECT has no table to read.',
      );
    }

    const limit = Math.min(input.limit, MAX_LIMIT);

    let result: QueryResult;
    try {
      result = await instance.query(input.sql, {
        rowLimit: limit,
        signal: ctx.signal,
      });
    } catch (err) {
      if (err instanceof McpError && err.data?.reason === 'missing_table') {
        const tableName = typeof err.data?.tableName === 'string' ? err.data.tableName : undefined;
        /** The canvas hint would outrank the declared recovery naming this server's tools. */
        throw ctx.fail(
          'missing_table',
          `${tableName ? `Table ${tableName}` : 'A table the SELECT names'} is not staged on this server.`,
          tableName ? { tableName } : undefined,
          { cause: err },
        );
      }
      throw err;
    }

    const columns = deduplicateColumns(result.columns);
    /**
     * The engine builds each row by assigning its keys to a plain object, which drops a
     * `__proto__` key, and the reply's row schema drops one too, so such a column would be
     * listed with its value missing from every row.
     */
    if (columns.includes('__proto__')) {
      throw ctx.fail(
        'reserved_column_name',
        'The SELECT returns a column named __proto__, which a reply row cannot hold as a key.',
      );
    }
    const rows = result.rows;
    const truncated = result.truncated === true;

    const lowered = input.limit > MAX_LIMIT;
    const loweredNotice = lowered
      ? `limit=${input.limit} was lowered to ${MAX_LIMIT}, the most rows one call returns.`
      : undefined;
    /** `enrich.truncated()` writes `notice` too, and the last writer wins, so it carries both. */
    if (truncated) {
      ctx.enrich.truncated({
        shown: rows.length,
        cap: limit,
        guidance: [
          `Showing the first ${count(rows.length)} rows; more remain.`,
          loweredNotice,
          'Aggregate or filter in the SQL, or add LIMIT and OFFSET to page through the rest.',
        ]
          .filter(Boolean)
          .join(' '),
      });
    } else if (loweredNotice) {
      ctx.enrich.notice(loweredNotice);
    }

    ctx.log.info('Staged tables queried', { rowCount: rows.length, truncated });
    return { columns, rows, rowCount: rows.length };
  },

  format: (result) => {
    const heading = `**${result.rowCount} rows**`;
    if (result.rows.length === 0) {
      return [
        {
          type: 'text',
          text: `${heading}\n\nColumns: ${result.columns.map(markdownCodeSpan).join(', ')}`,
        },
      ];
    }
    const lossless =
      result.columns.every(fitsTableCell) &&
      result.rows.every((row) => result.columns.every((column) => fitsTableCell(row[column])));
    if (!lossless) {
      /** A cell a table would alter (a line break, an object) — the whole result as JSON. */
      const json = JSON.stringify({ columns: result.columns, rows: result.rows });
      return [
        { type: 'text', text: `${heading}\n\n${markdown().codeBlock(json, 'json').build()}` },
      ];
    }
    const cell = (value: unknown) => (value === null ? '' : escapeTableCell(String(value)));
    const lines = [
      heading,
      '',
      `| ${result.columns.map(cell).join(' | ')} |`,
      `| ${result.columns.map(() => '---').join(' | ')} |`,
      ...result.rows.map((row) => `| ${result.columns.map((c) => cell(row[c])).join(' | ')} |`),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
