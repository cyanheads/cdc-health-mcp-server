/**
 * @fileoverview Socrata SODA API client for CDC Open Data portal.
 * Handles discovery, metadata, and SoQL queries with rate-limit-aware request spacing.
 * Failed responses are classified by status into distinct contract reasons so callers can
 * tell a permanent access decision (403) from a transient upstream outage (5xx). A request
 * that never yields a readable body — unreachable, cut off, past its deadline, or answered with
 * a 2xx body that fails its schema — is the same retryable outage as a 5xx.
 * @module services/socrata/socrata-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  forbidden,
  McpError,
  notFound,
  rateLimited,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { USER_AGENT } from '@/services/user-agent.js';
import { nonBlank, toPlainText, truncatePlainText } from '@/utils/text.js';
import { parseRowCount } from './row-count.js';
import {
  type AccessPoint,
  type CatalogAssetType,
  type CatalogDataset,
  type DatasetColumn,
  type DatasetFile,
  type DatasetMetadata,
  type DiscoverResult,
  type QueryResult,
  REQUEST_TIMEOUT_MS,
  type SocrataDomain,
  type VocabularyTerm,
} from './types.js';

const MIN_REQUEST_INTERVAL_MS = 250;

/**
 * Explicit page size for the tag vocabulary. `domain_tags` answers a request that names no
 * limit with 100 values and reports `resultSetSize: 100` beside them, so the response looks
 * complete at a small fraction of the vocabulary and nothing in it says otherwise. Measured
 * live, `data.cdc.gov` carries roughly 1,600 tags and a larger limit returns the same set — so
 * this value reaches the whole set rather than trading one silent cap for another.
 */
const TAG_VOCABULARY_LIMIT = 10_000;

/**
 * Deadline on a count-only request, which annotates a response that has usually
 * already arrived. Shorter than `REQUEST_TIMEOUT_MS` because the answer it decorates is
 * complete without it, and a stalled count would otherwise hold that answer for the full
 * request deadline. Measured live, the request returns in well under a second.
 */
const ROW_COUNT_TIMEOUT_MS = 5_000;

/**
 * Socrata's `cachedContents.top` holds at most 20 items per column. A column with fewer than 20
 * items was not truncated at that cache cap; one with 20 may hold more distinct values.
 */
const CACHED_TOP_CAP = 20;

/** Maps caller-facing discovery sort names to Socrata Discovery API `order` parameters. */
const DISCOVER_ORDER_PARAMS = new Map<string, string>([
  ['updated', 'updatedAt'],
  ['created', 'createdAt'],
]);

/**
 * Body schemas, one per endpoint, each naming what its reader needs. A 2xx body that fails one
 * is an upstream fault — an edge error page, a changed shape — never data: read leniently,
 * `{"message":"ok"}` passes for an empty catalog page or a non-tabular asset. Optional fields
 * are `nullish` because Socrata sends `null` for an absent value as readily as it omits the key.
 */
const CatalogSearchBody = z.object({
  results: z.array(
    z.object({
      resource: z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().nullish(),
        type: z.string().nullish(),
        columns_field_name: z.array(z.string()).nullish(),
        columns_datatype: z.array(z.string()).nullish(),
        createdAt: z.string().nullish(),
        updatedAt: z.string().nullish(),
        data_updated_at: z.string().nullish(),
        page_views: z.object({ page_views_total: z.number().nullish() }).nullish(),
        // Empty, not absent, on an entry built on no other dataset.
        parent_fxf: z.array(z.string()).nullish(),
        /**
         * Carried by `file` entries alone, parameters included (`application/pdf; charset=binary`).
         * Left `unknown` and read in `discover()`, so a type change in a field only a file uses
         * cannot fail the search page for every entry on it.
         */
        blob_mime_type: z.unknown().optional(),
      }),
      classification: z
        .object({
          domain_category: z.string().nullish(),
          domain_tags: z.array(z.string()).nullish(),
        })
        .nullish(),
      /**
       * `access_points` maps publisher free-text labels to URLs. It stays `unknown` here and is
       * read by `accessPointsOf`: a Zod record copies each key onto a fresh object, where a label
       * of `__proto__` would set that object's prototype instead of surviving as a key.
       */
      metadata: z.object({ access_points: z.unknown().optional() }).nullish(),
      permalink: z.string().nullish(),
    }),
  ),
  resultSetSize: z.number(),
});

/** `domain_categories` / `domain_tags` rows; a row with an unusable value or count is dropped by the reader. */
const VocabularyBody = z.object({ results: z.array(z.record(z.string(), z.unknown())) });

/** `/api/views/{id}.json`. `columns` is empty, not absent, on a chart, map, or story. */
const MetadataDocumentBody = z.object({
  name: z.string(),
  description: z.string().nullish(),
  // The dataset a chart, map, or filter is a view of; absent on every other asset.
  modifyingViewUid: z.string().nullish(),
  /**
   * `file` on a file asset, the only one whose `blob*` fields are set — `null` on every other.
   * Left `unknown` and read by `fileOf`, so a type change in fields that matter only to a file
   * cannot fail the document of a dataset.
   */
  assetType: z.unknown().optional(),
  blobFilename: z.unknown().optional(),
  blobFileSize: z.unknown().optional(),
  rowsUpdatedAt: z.number().nullish(),
  attribution: z.string().nullish(),
  // `null` on a dataset the publisher gave no license.
  license: z.object({ name: z.string().nullish() }).nullish(),
  /**
   * `custom_fields` maps publisher-labelled sections to publisher-labelled fields. It stays
   * `unknown` and is read by `customField`, for the reason `access_points` is.
   */
  metadata: z.object({ custom_fields: z.unknown().optional() }).nullish(),
  columns: z.array(
    z.object({
      fieldName: z.string(),
      dataTypeName: z.string(),
      name: z.unknown().optional(),
      description: z.string().nullish(),
      // `top` stays `unknown` so GeoJSON objects (`point`) and booleans (`checkbox`) never fail parsing.
      cachedContents: z
        .object({
          count: z.unknown().optional(),
          top: z.unknown().optional(),
        })
        .nullish(),
    }),
  ),
});

/** SODA rows, a `count(*)` answer included. Values are strings, or GeoJSON objects for geo columns. */
const RowsBody = z.array(z.record(z.string(), z.unknown()));

/**
 * The `only` spelling of each asset type. Measured live, every plural answered with the full
 * count on every draw, while the bare `dataset` answered an empty page on some.
 */
const ONLY_FORMS = {
  dataset: 'datasets',
  filter: 'filters',
  chart: 'charts',
  map: 'maps',
  story: 'stories',
  file: 'files',
  href: 'hrefs',
} as const satisfies Record<CatalogAssetType, string>;

/**
 * A catalog entry's `metadata.access_points` as `{ label, url }` entries, in the order the parsed
 * body holds them — upstream order, save that a JavaScript object lists an integer-like key
 * first. Read off the parsed JSON itself, so every label is kept as an own key, `__proto__` and
 * `constructor` included. An entry whose URL is not a non-empty string is dropped.
 */
function accessPointsOf(value: unknown): AccessPoint[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([label, url]) =>
    typeof url === 'string' && url.length > 0 ? [{ label, url }] : [],
  );
}

/** Publisher text with its surrounding whitespace off; absent when not a string or blank. */
function publisherText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/** `value[key]` when `value` is a plain object carrying `key` as its own property. */
function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * One field of a metadata document's `custom_fields`, read off the parsed JSON by own-key
 * lookups, section first and field second, as the portal's metadata form labels them. A
 * section or field of any other shape reads as absent rather than failing the document.
 */
function customField(customFields: unknown, section: string, field: string): string | undefined {
  return publisherText(ownValue(ownValue(customFields, section), field));
}

/**
 * Extract cached distinct values for text and number columns from `cachedContents.top`.
 * Preserves exact stored strings (including `""` and surrounding whitespace) in Socrata's
 * descending-frequency order. The cap applies before filtering malformed entries.
 */
function cachedValues({
  dataTypeName,
  cachedContents,
}: z.infer<typeof MetadataDocumentBody>['columns'][number]) {
  const rawTop = cachedContents?.top;
  if ((dataTypeName !== 'text' && dataTypeName !== 'number') || !Array.isArray(rawTop)) return;
  const values: string[] = [];
  for (const entry of rawTop) {
    const item = ownValue(entry, 'item');
    if (typeof item === 'string') values.push(item);
  }
  if (values.length === 0) return;
  const cachedCount = parseRowCount(cachedContents?.count);
  return {
    values,
    valuesComplete: rawTop.length < CACHED_TOP_CAP,
    ...(cachedCount !== undefined && { cachedCount }),
  };
}

const Timestamp = z.iso.datetime({ local: true, offset: true });

interface MetadataOptions {
  columnLimit?: number;
  columnOffset?: number;
  includeValues?: boolean;
  liveRowCount?: boolean;
}

function inWindow(index: number, { columnOffset = 0, columnLimit }: MetadataOptions): boolean {
  return index >= columnOffset && (columnLimit === undefined || index - columnOffset < columnLimit);
}

/**
 * A file asset's download URL with the file name and size in bytes its metadata document
 * records, each kept only when usable; undefined for every other asset type.
 */
function fileOf(
  document: z.infer<typeof MetadataDocumentBody>,
  downloadUrl: string,
): DatasetFile | undefined {
  if (document.assetType !== 'file') return;
  const { blobFilename: name, blobFileSize: sizeBytes } = document;
  return {
    downloadUrl,
    ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
    ...(typeof sizeBytes === 'number' && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0
      ? { sizeBytes }
      : {}),
  };
}

/** Options for discovering datasets. */
export interface DiscoverOptions {
  /** Limits the search to these asset types; omitted or empty searches every type. */
  assetTypes?: readonly CatalogAssetType[] | undefined;
  category?: string | undefined;
  domain?: SocrataDomain | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  order?: string | undefined;
  query?: string | undefined;
  tags?: string[] | undefined;
}

/** Options for querying a dataset via SoQL. */
export interface QueryOptions {
  datasetId: string;
  domain?: SocrataDomain | undefined;
  group?: string | undefined;
  having?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  order?: string | undefined;
  search?: string | undefined;
  select?: string | undefined;
  where?: string | undefined;
}

/** The `$limit` a data request sent on the wire beside the one its caller asked for. */
interface OverFetch {
  offset: number;
  requested: number;
  sent: number;
}

/** Clauses of a SoQL query that decide whether a `column-not-in-group-bys` 400 stems from omitting `select`. */
interface GroupedQueryClauses {
  group?: string | undefined;
  having?: string | undefined;
  select?: string | undefined;
}

interface FetchOptions {
  /**
   * True when the request carries caller-supplied free text (`query`/`category`/`tags` on
   * discovery; `search`/`select`/`where`/`group`/`having`/`order` on SoQL queries) that
   * Socrata's edge filter can refuse with a generic 403.
   */
  hasCallerText?: boolean;
  /**
   * The data endpoint's over-fetch, so a 400 that quotes the compiled query relays the
   * caller's `$limit` rather than the probe's.
   */
  overFetch?: OverFetch;
  /**
   * Grouped-without-select clauses from `query()`, so `query.soql.column-not-in-group-bys` can
   * suggest a working `select` instead of sending callers through columns one by one.
   */
  queryClauses?: GroupedQueryClauses;
  /** Deadline over headers and body; `REQUEST_TIMEOUT_MS` unless the request needs a shorter one. */
  timeoutMs?: number;
}

/**
 * Strip the trailing Scala `; position: Map(...)` debug dump that Socrata appends
 * to SoQL error messages — noise for an agent acting on the error.
 */
function stripPositionTail(message: string): string {
  return message.replace(/;\s*position:\s*Map\([\s\S]*$/, '').trimEnd();
}

/**
 * Socrata's parse errors quote the SoQL it compiled (`data.query`), which ends in the
 * server-added `limit <sent> offset <n>`. Swap that tail back to the caller's own limit so the
 * relayed message agrees with `effectiveQuery` — in every copy, since an unexpected-character
 * error quotes the query twice: inline, and again on its own line above a caret line. Only the
 * tail moves and every caller clause precedes it, so a `character N` position, and the caret
 * under the second copy, still point at the same character. A message that quotes no such
 * query is returned unchanged.
 */
function withCallerLimit(message: string, query: unknown, overFetch?: OverFetch): string {
  if (!overFetch || typeof query !== 'string') return message;
  const { offset, requested, sent } = overFetch;
  for (const [limit, offsetKeyword] of [
    ['limit', 'offset'],
    ['LIMIT', 'OFFSET'],
  ] as const) {
    const tail = ` ${limit} ${sent} ${offsetKeyword} ${offset}`;
    if (!query.endsWith(tail)) continue;
    const callerQuery = `${query.slice(0, -tail.length)} ${limit} ${requested} ${offsetKeyword} ${offset}`;
    return message.replaceAll(query, () => callerQuery);
  }
  return message;
}

/**
 * Whether the caret of a Socrata error `position` sits in the ORDER BY clause of the query line
 * it quotes; false when the position carries no line and column. Socrata normalizes that line —
 * keywords upper-case, identifiers backticked, literals single-quoted — so the clause opens at
 * the first ` ORDER BY ` outside a quote, and only LIMIT and OFFSET follow it. One pass up to
 * the caret, since the line is as long as the caller's query.
 */
function caretInOrderBy(position: unknown): boolean {
  const { column, line } = (position ?? {}) as { column?: unknown; line?: unknown };
  if (typeof line !== 'string' || typeof column !== 'number') return false;
  const caret = Math.min(column - 1, line.length);
  let quote: string | undefined;
  for (let i = 0; i < caret; i++) {
    const char = line[i];
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '`') {
      quote = char;
    } else if (char === ' ' && line.startsWith(' ORDER BY ', i)) {
      return true;
    }
  }
  return false;
}

/**
 * True when any top-level comma-separated item in a SoQL `group` clause is `count`
 * (case-insensitively, stripping surrounding whitespace and backticks). Used to avoid an alias
 * collision when suggesting `select="<group>, count(*) as <alias>"`. One forward pass.
 */
function groupHasCountColumn(group: string): boolean {
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  const isCountItem = (raw: string): boolean => {
    const item = raw.trim();
    const unquoted =
      item.startsWith('`') && item.endsWith('`') && item.length >= 2
        ? item.slice(1, -1).trim()
        : item;
    return unquoted.toLowerCase() === 'count';
  };
  for (let i = 0; i < group.length; i++) {
    const char = group[i];
    if (quote) {
      if (char === quote) {
        if (quote === "'" && group[i + 1] === "'") {
          i++;
        } else {
          quote = undefined;
        }
      }
    } else if (char === "'" || char === '`') {
      quote = char;
    } else if (char === '(') {
      depth++;
    } else if (char === ')') {
      depth = Math.max(depth - 1, 0);
    } else if (char === ',' && depth === 0) {
      if (isCountItem(group.slice(start, i))) return true;
      start = i + 1;
    }
  }
  return isCountItem(group.slice(start));
}

/**
 * Render the SoQL parameters as `key=value` pairs carrying each clause in the exact text the
 * caller supplied, so a clause can be lifted out of the echo and fed straight back into the
 * matching tool parameter. Reading the values back off `URLSearchParams` sidesteps the trap
 * in decoding its output: it writes a space as `+` and a caller's literal `+` as `%2B`, so
 * `decodeURIComponent` alone leaves every space as a plus sign, and swapping plus for space
 * after decoding erases the arithmetic `+` in an expression like `deaths + births`.
 */
function decodedQueryString(params: URLSearchParams): string {
  return [...params].map(([key, value]) => `${key}=${value}`).join('&');
}

/** Characters of upstream detail — a JSON `message` or a page title — an error message relays. */
const DETAIL_CAP = 200;

/**
 * Pull Socrata's own `message` out of a JSON error body. Returns undefined when the body
 * isn't JSON or carries no message, so callers can fall back to a status-only description.
 */
function socrataMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const message = parsed.message;
    const trimmed = typeof message === 'string' ? message.trim() : '';
    return trimmed.length > 0 ? trimmed.slice(0, DETAIL_CAP) : undefined;
  } catch {
    return;
  }
}

/** A `<title` opener or `</title` closer, its name ended by whitespace, `/`, or `>` — `<titles>` is neither. */
const TITLE_OPENER = /<title[\s/>]/i;
const TITLE_CLOSER = /<\/title[\s/>]/i;

/**
 * The text of an HTML page's first `<title>` — where an edge proxy's error page names its
 * failure — with tags off and entities decoded once (`toPlainText`), cut to {@link DETAIL_CAP}
 * characters; undefined when the body holds no complete title element or the title has no text.
 *
 * One forward pass over a body of any size. Only the first opener is read: a later one could
 * close only on the closer this one meets first, and when this one has no `>` or no closer after
 * it, no later opener has one either.
 */
export function pageTitle(body: string): string | undefined {
  const opener = body.search(TITLE_OPENER);
  if (opener === -1) return;
  const start = body.indexOf('>', opener + '<title'.length);
  if (start === -1) return;
  const rest = body.slice(start + 1);
  const end = rest.search(TITLE_CLOSER);
  if (end === -1) return;
  return truncatePlainText(toPlainText(rest.slice(0, end)), DETAIL_CAP) || undefined;
}

/**
 * The error for a status the `fetchJson` ladder gives no handling of its own: a 5xx, which
 * carries `upstream_error`, or an unexpected 3xx or 4xx, which carries no reason.
 *
 * `httpErrorFromResponse` classifies the status and captures the body as a server-only field —
 * logged, never sent to the client — where a `body` passed in `data` would be the service's own
 * field and reach the client as given. The body was read already, so the helper gets a copy of the
 * response carrying its text, `null` when empty since a 304 can carry none. `Response` refuses a
 * status above 599, which `fetch` still returns, so that response goes as it arrived, and the
 * body it already gave up is captured by no one.
 *
 * The message is the helper's status line, extended by the first detail that says more than it
 * does: Socrata's JSON `message`, else the page's `<title>`. A plain-text body adds nothing.
 */
async function statusError(response: Response, body: string, url: string): Promise<McpError> {
  const { status, statusText } = response;
  const failure = await httpErrorFromResponse(
    status <= 599
      ? new Response(body || null, { status, statusText, headers: response.headers })
      : response,
    { service: 'Socrata', data: { ...(status >= 500 ? { reason: 'upstream_error' } : {}), url } },
  );
  const detail = socrataMessage(body) ?? pageTitle(body);
  if (!detail || failure.message.toLowerCase().includes(detail.toLowerCase())) return failure;
  const end = /[.!?…]$/.test(detail) ? '' : '.';
  // `failure.data` carries the helper's marker that keeps the captured body off the wire.
  return new McpError(
    failure.code,
    `Socrata returned HTTP ${status}${statusText ? ` ${statusText}` : ''}: ${detail}${end}`,
    failure.data,
  );
}

export class SocrataService {
  private lastRequestTime = 0;

  /**
   * Resolve the SODA base URL for a request. An explicit allowlisted `domain` selects the
   * host; otherwise the configured `CDC_BASE_URL` (default `https://data.cdc.gov`) applies.
   * Every tool declares `domain` with a default, so Zod always supplies one and the env
   * override is reached only from `cdc://datasets/{datasetId}`, the one call that omits it.
   */
  private baseUrlFor(domain: SocrataDomain | undefined): string {
    return domain ? `https://${domain}` : getServerConfig().baseUrl;
  }

  /**
   * Where a `file` asset is downloaded: `/download/{id}` on the host `baseUrlFor` resolves,
   * which redirects to the file. The route serves files alone — it answers HTTP 500 for a
   * dataset, filter, chart, map, story, or link — so only a file is ever given one.
   */
  private downloadUrlFor(domain: SocrataDomain | undefined, id: string): string {
    return `${this.baseUrlFor(domain)}/download/${id}`;
  }

  /**
   * Search the CDC dataset catalog by keyword, category, or tag.
   */
  async discover(options: DiscoverOptions, signal?: AbortSignal): Promise<DiscoverResult> {
    const config = getServerConfig();
    const domain = options.domain ?? 'data.cdc.gov';
    const params = new URLSearchParams({
      domains: domain,
      search_context: domain,
    });

    const query = nonBlank(options.query);
    const category = nonBlank(options.category);
    let hasTag = false;
    if (query) params.set('q', query);
    if (category) params.set('categories', category);
    for (const tag of options.tags ?? []) {
      if (nonBlank(tag)) {
        params.append('tags', tag);
        hasTag = true;
      }
    }
    // One comma-joined parameter; an empty `only=` matches nothing, so no types sends none.
    if (options.assetTypes?.length) {
      params.set('only', options.assetTypes.map((type) => ONLY_FORMS[type]).join(','));
    }
    params.set('limit', String(options.limit ?? 10));
    params.set('offset', String(options.offset ?? 0));
    if (options.order) {
      params.set('order', DISCOVER_ORDER_PARAMS.get(options.order) ?? options.order);
    }

    const url = `${config.catalogUrl}?${params}`;
    const hasCallerText = Boolean(query || category || hasTag);
    const { results, resultSetSize } = await this.fetchJson(url, CatalogSearchBody, signal, {
      hasCallerText,
    });

    const datasets: CatalogDataset[] = results.map(
      ({ resource, classification, metadata, permalink }) => {
        const category = classification?.domain_category;
        const tags = classification?.domain_tags;
        const pageViews = resource.page_views?.page_views_total;
        const accessPoints = accessPointsOf(metadata?.access_points);
        const parentIds = resource.parent_fxf;
        const isFile = resource.type === 'file';
        const mimeType = typeof resource.blob_mime_type === 'string' ? resource.blob_mime_type : '';
        const createdAt = nonBlank(resource.createdAt ?? undefined);
        const catalogUpdatedAt = nonBlank(resource.updatedAt ?? undefined);
        return {
          id: resource.id,
          name: resource.name,
          ...(resource.type ? { assetType: resource.type } : {}),
          ...(permalink ? { permalink } : {}),
          ...(isFile ? { downloadUrl: this.downloadUrlFor(domain, resource.id) } : {}),
          ...(isFile && mimeType ? { mimeType } : {}),
          ...(accessPoints.length > 0 ? { accessPoints } : {}),
          ...(parentIds?.length ? { parentIds } : {}),
          ...(resource.description ? { description: resource.description } : {}),
          ...(category ? { category } : {}),
          ...(tags ? { tags } : {}),
          ...(resource.columns_field_name ? { columnNames: resource.columns_field_name } : {}),
          ...(resource.columns_datatype ? { columnTypes: resource.columns_datatype } : {}),
          ...(resource.data_updated_at ? { updatedAt: resource.data_updated_at } : {}),
          ...(catalogUpdatedAt ? { catalogUpdatedAt } : {}),
          ...(createdAt ? { createdAt } : {}),
          ...(typeof pageViews === 'number' ? { pageViews } : {}),
        };
      },
    );

    return { datasets, totalCount: resultSetSize };
  }

  /**
   * Every value in the catalog's category vocabulary for a domain, ranked by entry count.
   *
   * The whole vocabulary arrives in one request: `domain_categories` answers with a few dozen
   * values for both CDC hosts and reports the same figure as `resultSetSize`, well inside any
   * page size the endpoint applies.
   */
  listCategories(domain?: SocrataDomain, signal?: AbortSignal): Promise<VocabularyTerm[]> {
    return this.fetchVocabulary('domain_categories', 'domain_category', domain, signal);
  }

  /**
   * Every value in the catalog's tag vocabulary for a domain, ranked by entry count.
   *
   * Sends `TAG_VOCABULARY_LIMIT` explicitly — without it the endpoint returns a silent
   * hundred-value page.
   */
  listTags(domain?: SocrataDomain, signal?: AbortSignal): Promise<VocabularyTerm[]> {
    return this.fetchVocabulary('domain_tags', 'domain_tag', domain, signal, {
      limit: String(TAG_VOCABULARY_LIMIT),
    });
  }

  /**
   * Read one of the Discovery API's vocabulary endpoints, which are siblings of the catalog
   * search URL and answer `{ results: [{ <key>, count }] }`.
   *
   * A row whose value or count is missing or unusable is dropped rather than passed on as an
   * empty string or a `NaN`. The result is sorted by count descending with the value as a
   * tiebreak: callers rank against it — the near-miss notice and the tag page's threshold
   * bound both assume the order — so it is established here rather than assumed of upstream.
   */
  private async fetchVocabulary(
    path: 'domain_categories' | 'domain_tags',
    key: 'domain_category' | 'domain_tag',
    domain: SocrataDomain | undefined,
    signal: AbortSignal | undefined,
    extra?: Record<string, string>,
  ): Promise<VocabularyTerm[]> {
    const params = new URLSearchParams({ domains: domain ?? 'data.cdc.gov', ...extra });
    const { results } = await this.fetchJson(
      `${getServerConfig().catalogUrl}/${path}?${params}`,
      VocabularyBody,
      signal,
    );

    const terms: VocabularyTerm[] = [];
    for (const row of results) {
      const value = row[key];
      const datasetCount = Number(row.count);
      if (typeof value !== 'string' || value.length === 0) continue;
      if (!Number.isInteger(datasetCount) || datasetCount < 0) continue;
      terms.push({ value, datasetCount });
    }

    return terms.sort((a, b) => b.datasetCount - a.datasetCount || a.value.localeCompare(b.value));
  }

  /**
   * Fetch full metadata and column schema for a dataset.
   *
   * The live count runs alongside the document read unless the caller wants values. Then
   * the requested columns determine which date aggregates accompany the count. A failed
   * aggregate leaves the cached total in place. Caller cancellation always propagates.
   *
   * @param domain - Allowlisted CDC Socrata host. Omit to use the configured default host.
   * @param options - `liveRowCount: false` returns the cached figure and issues one request,
   *   for callers that want the column list and will discard the row total anyway.
   *   `includeValues: true` annotates columns in the selected window, leaving the full list
   *   available for pagination.
   */
  async getMetadata(
    datasetId: string,
    signal?: AbortSignal,
    domain?: SocrataDomain,
    options: MetadataOptions = {},
  ): Promise<DatasetMetadata> {
    signal?.throwIfAborted();
    const document = this.fetchMetadataDocument(datasetId, signal, domain, options);
    if (options.liveRowCount === false) return document;
    const dates = options.includeValues
      ? (await document).columns.filter(
          (column, index) => column.dataType === 'calendar_date' && inWindow(index, options),
        )
      : [];
    const [documentResult, countResult] = await Promise.allSettled([
      document,
      dates.length
        ? this.countWithDates(datasetId, domain, dates, signal)
        : this.countRows({ datasetId, domain }, signal),
    ]);

    signal?.throwIfAborted();
    if (documentResult.status === 'rejected') throw documentResult.reason as Error;
    if (countResult.status === 'rejected' && !(countResult.reason instanceof McpError))
      throw countResult.reason;

    const metadata = documentResult.value;
    const liveCount = countResult.status === 'fulfilled' ? countResult.value : undefined;
    if (liveCount === undefined) return metadata;
    return { ...metadata, rowCount: liveCount, rowCountSource: 'live' };
  }

  /** The `/api/views/{id}.json` document, carrying the cached row count Socrata stored. */
  private async fetchMetadataDocument(
    datasetId: string,
    signal: AbortSignal | undefined,
    domain: SocrataDomain | undefined,
    options: MetadataOptions,
  ): Promise<DatasetMetadata> {
    const url = `${this.baseUrlFor(domain)}/api/views/${datasetId}.json`;
    const data = await this.fetchJson(url, MetadataDocumentBody, signal);

    const columns: DatasetColumn[] = data.columns.map((col, index) => {
      const name = publisherText(col.name);
      const cached =
        options.includeValues && inWindow(index, options) ? cachedValues(col) : undefined;
      return {
        fieldName: col.fieldName,
        ...(name ? { name } : {}),
        dataType: col.dataTypeName,
        ...(col.description ? { description: col.description } : {}),
        ...(cached ?? {}),
      };
    });

    const rowCount = parseRowCount(data.columns[0]?.cachedContents?.count);
    const { rowsUpdatedAt } = data;
    const updatedAt =
      typeof rowsUpdatedAt === 'number' ? new Date(rowsUpdatedAt * 1000).toISOString() : undefined;
    const description = toPlainText(data.description ?? '');
    /**
     * The `Common Core` section, never `Common Core 3`: the later section repeats it in other
     * forms (`Monthly` beside `R/P1M`) and, measured across the catalog's tabular entries, adds
     * one coverage value and no cadence the first lacks.
     */
    const customFields = data.metadata?.custom_fields;
    const temporalCoverage = customField(customFields, 'Common Core', 'Temporal Applicability');
    const updateFrequency = customField(customFields, 'Common Core', 'Update Frequency');
    const geographicCoverage = customField(customFields, 'Common Core', 'Geographic Coverage');
    const citation = customField(customFields, 'Data Quality', 'Suggested Citation');
    const footnotes =
      customField(customFields, 'Data Quality', 'Footnotes') ??
      customField(customFields, 'Common Core', 'Footnotes');
    const license = publisherText(data.license?.name);
    const attribution = publisherText(data.attribution);
    // Built on the host this document came from, so the URL answers wherever the read did.
    const file = fileOf(data, this.downloadUrlFor(domain, datasetId));

    return {
      name: data.name,
      columns,
      ...(description ? { description } : {}),
      ...(file ? { file } : {}),
      ...(data.modifyingViewUid ? { parentId: data.modifyingViewUid } : {}),
      ...(rowCount !== undefined ? { rowCount, rowCountSource: 'cached' as const } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(temporalCoverage ? { temporalCoverage } : {}),
      ...(updateFrequency ? { updateFrequency } : {}),
      ...(geographicCoverage ? { geographicCoverage } : {}),
      ...(citation ? { citation } : {}),
      ...(footnotes ? { footnotes } : {}),
      ...(license ? { license } : {}),
      ...(attribution ? { attribution } : {}),
    };
  }

  /** Every projection is an aggregate so the count stays dataset-wide, even on all-null dates. */
  private async countWithDates(
    datasetId: string,
    domain: SocrataDomain | undefined,
    dates: DatasetColumn[],
    signal?: AbortSignal,
  ) {
    const select = ['count(*) as n'];
    for (const [i, column] of dates.entries()) {
      const field = `\`${column.fieldName.replaceAll('`', '``')}\``;
      select.push(`min(${field}) as lo${i}`, `max(${field}) as hi${i}`);
    }
    const params = new URLSearchParams({ $select: select.join(',') });
    const url = `${this.baseUrlFor(domain)}/resource/${datasetId}.json?${params}`;
    // Date extrema can require full scans, so allow the ordinary data request deadline.
    const rows = await this.fetchJson(url, RowsBody, signal);
    const row = rows[0];
    if (!row || rows.length !== 1) return;
    for (const [i, column] of dates.entries()) {
      const min = Timestamp.safeParse(row[`lo${i}`]);
      const max = Timestamp.safeParse(row[`hi${i}`]);
      if (min.success) column.min = min.data;
      if (max.success) column.max = max.data;
    }
    return parseRowCount(row.n);
  }

  /**
   * Current total after optional filters. Operational failures propagate to the caller.
   *
   * The bare count alias has varied across SODA versions, so read the sole value
   * of one row. Multiple rows or fields cannot establish an ungrouped count.
   *
   * The request runs under `ROW_COUNT_TIMEOUT_MS` rather than the full request deadline.
   */
  async countRows(
    {
      datasetId,
      domain,
      search,
      where,
    }: Pick<QueryOptions, 'datasetId' | 'domain' | 'where' | 'search'>,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const params = new URLSearchParams({ $select: 'count(*)' });
    if (search && nonBlank(search)) params.set('$q', search);
    if (where && nonBlank(where)) params.set('$where', where);
    const url = `${this.baseUrlFor(domain)}/resource/${datasetId}.json?${params}`;
    const rows = await this.fetchJson(url, RowsBody, signal, {
      timeoutMs: ROW_COUNT_TIMEOUT_MS,
      hasCallerText: params.size > 1,
    });
    const values = Object.values(rows[0] ?? {});
    return rows.length === 1 && values.length === 1 ? parseRowCount(values[0]) : undefined;
  }

  /**
   * Execute a SoQL query against a CDC dataset.
   *
   * The wire request asks for one row more than the caller's limit. The SODA data endpoint
   * reports no total, so that extra row is the only evidence that separates a result set
   * whose last page happens to fill the limit from one that was cut short. It is dropped
   * before returning and recorded as `hasMore`; the echoed `query`, and any error Socrata
   * raises quoting the query it compiled, keep the caller's own `$limit` so neither hands the
   * probe back.
   *
   * A blank or whitespace-only clause is omitted, as an absent one is; a clause with text in
   * it is sent exactly as given.
   */
  async query(options: QueryOptions, signal?: AbortSignal): Promise<QueryResult> {
    const params = new URLSearchParams();
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const search = nonBlank(options.search);
    const select = nonBlank(options.select);
    const where = nonBlank(options.where);
    const group = nonBlank(options.group);
    const having = nonBlank(options.having);
    const order = nonBlank(options.order);

    const clauses = [
      ['$q', search],
      ['$select', select],
      ['$where', where],
      ['$group', group],
      ['$having', having],
      ['$order', order],
    ] as const;
    for (const [key, value] of clauses) {
      if (value) params.set(key, value);
    }
    params.set('$limit', String(limit));
    params.set('$offset', String(offset));

    const query = decodedQueryString(params);
    params.set('$limit', String(limit + 1));

    const hasCallerText = Boolean(search || select || where || group || having || order);
    const url = `${this.baseUrlFor(options.domain)}/resource/${options.datasetId}.json?${params}`;
    const fetched = await this.fetchJson(url, RowsBody, signal, {
      hasCallerText,
      overFetch: { offset, requested: limit, sent: limit + 1 },
      queryClauses: { select, group, having },
    });

    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;

    return { rows, rowCount: rows.length, query, hasMore };
  }

  private throwBadRequest(
    body: string,
    url: string,
    overFetch?: OverFetch,
    queryClauses?: GroupedQueryClauses,
  ): never {
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      // Body wasn't JSON — fall through to generic.
    }

    // Socrata names the error code `errorCode` for query.soql.* (semantic) errors
    // but `code` for query.compiler.* (parse) errors — check both.
    const code = (parsed?.errorCode ?? parsed?.code) as string | undefined;
    const data = parsed?.data as Record<string, unknown> | undefined;
    const message = (parsed?.message ?? parsed?.error) as string | undefined;
    const rawMessage =
      typeof message === 'string' ? withCallerLimit(message, data?.query, overFetch) : message;

    if (code === 'query.soql.no-such-column') {
      const col = data?.column ?? 'unknown';
      throw validationError(
        `No such column "${col}". Use cdc_get_dataset_schema to see available columns for this dataset.`,
        { reason: 'no_such_column', column: col, url },
      );
    }
    if (code === 'query.soql.type-mismatch') {
      const detail = rawMessage?.split(';')[1]?.trim() ?? 'check column types';
      throw validationError(
        `SoQL type mismatch: ${detail}. Use cdc_get_dataset_schema to verify column data types.`,
        { reason: 'type_mismatch', url },
      );
    }
    if (code === 'query.soql.column-not-in-group-bys') {
      const col = data?.column ?? 'unknown';
      /**
       * In ORDER BY, adding the column to `group` makes Socrata accept the query and silently
       * splits every aggregate into finer rows — so that advice is given only for the SELECT
       * and HAVING positions, where it is one of two real fixes.
       */
      if (caretInOrderBy(data?.position)) {
        throw validationError(
          `Column "${col}" in the order clause is neither grouped nor aggregated, so it cannot order grouped rows. Order by the grouped columns or by aggregate aliases from select instead.`,
          { reason: 'invalid_query', column: col, url },
        );
      }
      /**
       * When a grouped query omits `select` (or passes `*`), Socrata expands it to every column
       * and rejects the first ungrouped one. Advising `Add group="..."` sends callers through
       * every column one by one instead of naming the missing `select`.
       */
      const noSelect = !queryClauses?.select || queryClauses.select.trim() === '*';
      if (noSelect && queryClauses?.group) {
        const trimmedGroup = queryClauses.group.trim();
        const alias = groupHasCountColumn(trimmedGroup) ? 'row_count' : 'count';
        const suggestedSelect = `${trimmedGroup}, count(*) as ${alias}`;
        throw validationError(
          `Grouped queries require an explicit select clause — without one Socrata selects every column and rejects the first ungrouped column ("${col}"). Pass select="${suggestedSelect}" (or use another aggregate in select).`,
          { reason: 'invalid_query', column: col, url },
          { literals: [suggestedSelect] },
        );
      }
      if (noSelect && queryClauses?.having) {
        const suggestedSelect = 'count(*) as count';
        throw validationError(
          `Grouped queries with having require an explicit select clause — without one Socrata selects every column and rejects the first ungrouped column ("${col}"). Pass select="${suggestedSelect}", or to count per value add group and list the same columns in select.`,
          { reason: 'invalid_query', column: col, url },
          { literals: [suggestedSelect] },
        );
      }
      // The column is the value to send as `group`, so `content[]` renders it as copyable code.
      throw validationError(
        `Column "${col}" must appear in GROUP BY or be wrapped in an aggregate (e.g. sum()). Add group="${col}" or aggregate it in select.`,
        { reason: 'invalid_query', column: col, url },
        { literals: [String(col)] },
      );
    }
    if (
      code === 'query.compiler.malformed' &&
      rawMessage &&
      /Expected an expression, but got/i.test(rawMessage)
    ) {
      const example = "`group`='By Year'";
      throw validationError(
        `SoQL parse error: ${stripPositionTail(rawMessage).slice(0, 200)}. If a column name matches a SoQL keyword (group, select, where, order, limit, offset, having, search), wrap it in backticks — e.g. ${example}.`,
        { reason: 'invalid_query', url },
        { literals: [example] },
      );
    }

    if (typeof rawMessage === 'string') {
      throw validationError(`Socrata query error: ${stripPositionTail(rawMessage).slice(0, 300)}`, {
        reason: 'invalid_query',
        url,
      });
    }

    throw validationError(`Socrata API error 400: ${body.slice(0, 300)}`, {
      reason: 'invalid_query',
      url,
    });
  }

  /**
   * One request to a Socrata endpoint, its body parsed through `schema`.
   *
   * The status ladder classifies every non-2xx response. Everything else that keeps a body from
   * becoming data is `upstream_error`: a request that fails before any response arrives, a body
   * cut off mid-transfer, a request still unfinished at its deadline, a 2xx body that is not
   * JSON, and JSON that fails `schema`. The caller's own cancellation is rethrown exactly as it
   * arrived.
   */
  private async fetchJson<T>(
    url: string,
    schema: z.ZodType<T>,
    signal: AbortSignal | undefined,
    { hasCallerText, overFetch, queryClauses, timeoutMs = REQUEST_TIMEOUT_MS }: FetchOptions = {},
  ): Promise<T> {
    await this.throttle();
    const config = getServerConfig();

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (config.appToken) headers['X-App-Token'] = config.appToken;

    /**
     * One controller ends the request on its deadline or on the caller's cancellation, over the
     * headers and the body read alike. The caller's reason is forwarded, so whatever it cuts
     * short rejects with exactly what the caller aborted with; whether the caller's signal fired
     * is what tells the two apart. A plain timer rather than `AbortSignal.timeout()`, which the
     * framework's own fetch helper avoids under Bun's stdio transport.
     */
    const request = new AbortController();
    const timer = setTimeout(() => request.abort(), timeoutMs);
    const cancel = () => request.abort(signal?.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel);

    const unreadable = (err: unknown, message: string): unknown => {
      if (signal?.aborted) return err;
      if (!request.signal.aborted) {
        return serviceUnavailable(message, { reason: 'upstream_error', url }, { cause: err });
      }
      const advice = new URL(url).pathname.includes('/resource/')
        ? ' A narrower where or select, or a smaller limit, answers sooner.'
        : '';
      return serviceUnavailable(
        `Socrata did not finish answering within ${timeoutMs / 1000} seconds, so the request was abandoned.${advice}`,
        { reason: 'upstream_error', url },
        { cause: err },
      );
    };

    let response: Response;
    let body: string;
    try {
      try {
        response = await globalThis.fetch(url, { headers, signal: request.signal });
      } catch (err) {
        throw unreadable(
          err,
          'Could not reach Socrata: the request failed before any response arrived (a network, DNS, or TLS failure).',
        );
      }
      try {
        body = await response.text();
      } catch (err) {
        // An error status classifies the failure by itself; its body only adds detail.
        if (response.ok || signal?.aborted) {
          throw unreadable(err, "Socrata's response was cut off before it finished arriving.");
        }
        body = '';
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }

    if (!response.ok) {
      if (response.status === 404) {
        /**
         * `dataset_not_found` covers a 404 from any of the three endpoints, and the two
         * catalog consumers reach it too. Telling them to verify a dataset ID and search
         * again with cdc_discover_datasets describes neither their failure nor a corrective
         * they can take, so the message names the endpoint that answered and leaves the
         * per-consumer advice to the contract recovery.
         */
        const catalog = url.startsWith(config.catalogUrl);
        throw notFound(
          catalog
            ? 'Socrata catalog endpoint not found (404). The Discovery API address did not resolve to a catalog.'
            : 'Dataset not found (404). Verify the dataset ID exists — it may have been retired or replaced.',
          { reason: 'dataset_not_found', url },
        );
      }
      if (response.status === 429) {
        throw rateLimited(
          'Rate limited by Socrata API (429). Retry after a brief delay. Consider setting CDC_APP_TOKEN for higher limits.',
          { reason: 'rate_limited', url },
        );
      }
      if (response.status === 400) {
        this.throwBadRequest(body, url, overFetch, queryClauses);
      }
      if (response.status === 403) {
        const detail = socrataMessage(body);
        if (hasCallerText && !detail) {
          const catalog = url.startsWith(config.catalogUrl);
          throw validationError(
            catalog
              ? 'Socrata refused the wording of this catalog search (403) rather than denying access. Remove tautologies (conditions that are always true or false), markup, or file paths from the query or filter and try again.'
              : 'Socrata refused the wording of this query (403) rather than denying access to the dataset. Remove tautologies (conditions that are always true or false), markup, or file paths from the clause or search and try again.',
            { reason: 'invalid_query', url },
          );
        }
        throw forbidden(
          `Socrata denied access to this resource (403)${detail ? `: ${detail}` : ''}. This is an access decision, not an outage — the same request will keep failing.`,
          { reason: 'access_denied', url },
        );
      }
      /**
       * 5xx is the only band left that maps to a reason — `upstream_error` is the one
       * retryable reason, and a server error is the one thing worth retrying. Every other
       * status (401, 410, 451, …) is thrown without a reason on purpose: the framework's
       * status-to-code classification is more accurate than any single reason string, and
       * a reason no contract declares would be re-dispatched by the callers' catch blocks
       * into an InternalError whose data carries their declared-reason list to the client.
       * With no reason the callers rethrow this error unchanged.
       */
      throw await statusError(response, body, url);
    }

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch (err) {
      throw serviceUnavailable(
        `Socrata answered HTTP ${response.status} with a body that is not JSON — typically an HTML error page or a response cut off mid-transfer.`,
        { reason: 'upstream_error', url },
        { cause: err },
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw serviceUnavailable(
        `Socrata answered HTTP ${response.status} with JSON in a shape this server does not recognize, so the response could not be read.`,
        { reason: 'upstream_error', url },
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  private async throttle(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < MIN_REQUEST_INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve, MIN_REQUEST_INTERVAL_MS - elapsed));
    }
    this.lastRequestTime = Date.now();
  }
}

let _service: SocrataService | undefined;

export function initSocrataService(): void {
  _service = new SocrataService();
}

export function getSocrataService(): SocrataService {
  if (!_service)
    throw serviceUnavailable(
      'SocrataService not initialized — call initSocrataService() in setup()',
    );
  return _service;
}
