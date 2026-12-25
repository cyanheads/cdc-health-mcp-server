/**
 * @fileoverview Security tests for CDC tool inputs: injection attempts, oversized inputs,
 * and assertions that secrets/env values never appear in tool output or error messages.
 * @module tests/security/tools-security
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverDatasets } from '@/mcp-server/tools/definitions/discover-datasets.tool.js';
import { getDatasetSchema } from '@/mcp-server/tools/definitions/get-dataset-schema.tool.js';
import { listCatalogVocabulary } from '@/mcp-server/tools/definitions/list-catalog-vocabulary.tool.js';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { queryWonder } from '@/mcp-server/tools/definitions/query-wonder.tool.js';
import type { DiscoverOptions, QueryOptions } from '@/services/socrata/socrata-service.js';
import type {
  DatasetMetadata,
  DiscoverResult,
  QueryResult,
  SocrataDomain,
  VocabularyTerm,
} from '@/services/socrata/types.js';

/**
 * A token shaped like a real Socrata credential. Every "no secrets" assertion below is
 * only meaningful if this value is actually in play on the code path under test, so the
 * config mock hands it to the real service rather than leaving `appToken` undefined.
 */
const { APP_TOKEN } = vi.hoisted(() => ({ APP_TOKEN: 'cdc-app-tok-S3NT1NEL-never-ship' }));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    appToken: APP_TOKEN,
    baseUrl: 'https://data.cdc.gov',
    catalogUrl: 'https://api.us.socrata.com/api/catalog/v1',
    normalizeInputCase: true,
  }),
}));

const mockDiscover =
  vi.fn<(options: DiscoverOptions, signal?: AbortSignal) => Promise<DiscoverResult>>();
const mockGetMetadata =
  vi.fn<
    (datasetId: string, signal?: AbortSignal, domain?: SocrataDomain) => Promise<DatasetMetadata>
  >();
const mockQuery = vi.fn<(options: QueryOptions, signal?: AbortSignal) => Promise<QueryResult>>();
const mockListCategories =
  vi.fn<(domain?: SocrataDomain, signal?: AbortSignal) => Promise<VocabularyTerm[]>>();
const mockListTags =
  vi.fn<(domain?: SocrataDomain, signal?: AbortSignal) => Promise<VocabularyTerm[]>>();

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: () => ({
    discover: mockDiscover,
    getMetadata: mockGetMetadata,
    listCategories: mockListCategories,
    listTags: mockListTags,
    query: mockQuery,
  }),
}));

const emptyDiscover: DiscoverResult = { datasets: [], totalCount: 0 };
const emptyQuery: QueryResult = { rows: [], rowCount: 0, query: '', hasMore: false };

describe('Security — input validation', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('dataset ID format enforcement', () => {
    const invalidIds = [
      'ab12-cd3', // too short
      'ab12-cd345', // too long
      'ab12cd34', // no hyphen
      'ab12-cd3!', // special char
      '../etc/passwd', // path traversal
      'ab12-cd34; DROP TABLE datasets;', // SQL-style injection
      '../../../../etc/shadow', // deep path traversal
      '',
      'Kab1-cd34', // Kelvin sign, whose toLowerCase() is "k"
      'AB12-CD34; DROP TABLE datasets;', // uppercase, but no case makes it a four-by-four
    ];

    it.each(invalidIds)('rejects datasetId %j in getDatasetSchema', (id) => {
      expect(() => getDatasetSchema.input.parse({ datasetId: id })).toThrow();
    });

    it.each(invalidIds)('rejects datasetId %j in queryDataset', (id) => {
      expect(() => queryDataset.input.parse({ datasetId: id })).toThrow();
    });

    it('lowercases an uppercase ID on both tools, since every catalog ID is lowercase', () => {
      expect(getDatasetSchema.input.parse({ datasetId: 'ABCD-1234' }).datasetId).toBe('abcd-1234');
      expect(queryDataset.input.parse({ datasetId: 'ABCD-1234' }).datasetId).toBe('abcd-1234');
    });
  });

  describe('domain allowlist enforcement (SSRF guard)', () => {
    const disallowedDomains = [
      'evil.com',
      'data.cdc.gov.evil.com',
      'http://data.cdc.gov',
      'localhost',
      '169.254.169.254',
      'DATA.CDC.GOV', // case-sensitive enum
    ];

    it.each(disallowedDomains)('rejects domain %j in discoverDatasets', (domain) => {
      expect(() => discoverDatasets.input.parse({ domain })).toThrow();
    });

    it.each(disallowedDomains)('rejects domain %j in getDatasetSchema', (domain) => {
      expect(() => getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', domain })).toThrow();
    });

    it.each(disallowedDomains)('rejects domain %j in queryDataset', (domain) => {
      expect(() => queryDataset.input.parse({ datasetId: 'ab12-cd34', domain })).toThrow();
    });

    it.each(disallowedDomains)('rejects domain %j in listCatalogVocabulary', (domain) => {
      expect(() => listCatalogVocabulary.input.parse({ domain })).toThrow();
    });

    it.each(['', '  '])(
      'defaults blank domain %j safely to data.cdc.gov across all four Socrata tools',
      (domain) => {
        expect(discoverDatasets.input.parse({ domain }).domain).toBe('data.cdc.gov');
        expect(getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', domain }).domain).toBe(
          'data.cdc.gov',
        );
        expect(queryDataset.input.parse({ datasetId: 'ab12-cd34', domain }).domain).toBe(
          'data.cdc.gov',
        );
        expect(listCatalogVocabulary.input.parse({ domain }).domain).toBe('data.cdc.gov');
      },
    );

    it('accepts the two allowlisted CDC Socrata hosts', () => {
      for (const domain of ['data.cdc.gov', 'chronicdata.cdc.gov'] as const) {
        expect(discoverDatasets.input.parse({ domain }).domain).toBe(domain);
        expect(getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', domain }).domain).toBe(
          domain,
        );
        expect(queryDataset.input.parse({ datasetId: 'ab12-cd34', domain }).domain).toBe(domain);
        expect(listCatalogVocabulary.input.parse({ domain }).domain).toBe(domain);
      }
    });

    it('defaults domain to data.cdc.gov when omitted', () => {
      expect(discoverDatasets.input.parse({}).domain).toBe('data.cdc.gov');
      expect(getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' }).domain).toBe('data.cdc.gov');
      expect(queryDataset.input.parse({ datasetId: 'ab12-cd34' }).domain).toBe('data.cdc.gov');
      expect(listCatalogVocabulary.input.parse({}).domain).toBe('data.cdc.gov');
    });

    it('exposes no host input on the vocabulary tool beyond the allowlisted enum', () => {
      /**
       * The vocabulary endpoints are addressed by path off CDC_CATALOG_URL with the domain as
       * a query value, so `domain` is the only caller-supplied component that reaches a URL.
       */
      expect(Object.keys(listCatalogVocabulary.input.shape)).toEqual([
        'domain',
        'filter',
        'tag_limit',
        'tag_offset',
      ]);
    });
  });

  describe('listCatalogVocabulary — input bounds', () => {
    it('rejects tag_limit of 0', () => {
      expect(() => listCatalogVocabulary.input.parse({ tag_limit: 0 })).toThrow();
    });

    it('bounds what a huge tag_limit returns by the vocabulary fetched, with no extra request', async () => {
      /** tag_limit slices a vocabulary already fetched whole, so its size reaches no URL. */
      const tags = Array.from({ length: 3 }, (_, i) => ({ value: `t${i}`, datasetCount: 3 - i }));
      mockListCategories.mockResolvedValue([]);
      mockListTags.mockResolvedValue(tags);
      const ctx = createMockContext({ errors: listCatalogVocabulary.errors });
      const result = await listCatalogVocabulary.handler(
        listCatalogVocabulary.input.parse({ tag_limit: Number.MAX_SAFE_INTEGER }),
        ctx,
      );

      expect(result.tags).toEqual(tags);
      expect(mockListTags).toHaveBeenCalledTimes(1);
      expect(mockListTags).toHaveBeenCalledWith('data.cdc.gov', ctx.signal);
    });

    it('rejects a negative and a pathological tag_offset', () => {
      expect(() => listCatalogVocabulary.input.parse({ tag_offset: -1 })).toThrow();
      expect(() =>
        listCatalogVocabulary.input.parse({ tag_offset: Number.MAX_SAFE_INTEGER }),
      ).toThrow();
    });

    it('keeps a filter at the length cap out of any URL, since it is matched in-process', async () => {
      /**
       * `filter` never reaches the wire — both vocabularies are fetched whole and narrowed
       * locally — and the input schema bounds its length.
       */
      mockListCategories.mockResolvedValue([]);
      mockListTags.mockResolvedValue([]);
      const ctx = createMockContext({ errors: listCatalogVocabulary.errors });
      const longFilter = 'x'.repeat(500);
      await listCatalogVocabulary.handler(
        listCatalogVocabulary.input.parse({ filter: longFilter }),
        ctx,
      );

      expect(mockListCategories).toHaveBeenCalledWith('data.cdc.gov', ctx.signal);
      expect(mockListTags).toHaveBeenCalledWith('data.cdc.gov', ctx.signal);
    });

    it('rejects a filter one character over the 500-character cap', () => {
      expect(() => listCatalogVocabulary.input.parse({ filter: 'x'.repeat(501) })).toThrow();
      expect(listCatalogVocabulary.input.parse({ filter: 'x'.repeat(500) }).filter).toHaveLength(
        500,
      );
    });
  });

  describe('discoverDatasets — input bounds', () => {
    it('rejects limit of 0', () => {
      expect(() => discoverDatasets.input.parse({ limit: 0 })).toThrow();
    });

    it('rejects limit above 10,000', () => {
      expect(() => discoverDatasets.input.parse({ limit: 10_001 })).toThrow();
    });

    it('rejects negative offset', () => {
      expect(() => discoverDatasets.input.parse({ offset: -1 })).toThrow();
    });

    it('rejects offset above 9999', () => {
      expect(() => discoverDatasets.input.parse({ offset: 10000 })).toThrow();
    });

    it.each(['Dataset', 'DATASET', 'datasets', 'bogus', 'dataset,filter', 'dataset&only=x'])(
      'rejects asset_types entry %j — the catalog answers any unrecognized type with an empty page',
      (value) => {
        expect(() => discoverDatasets.input.parse({ asset_types: [value] })).toThrow();
      },
    );

    it('drops blank asset_types entries so an all-blank list reads as unset', () => {
      expect(discoverDatasets.input.parse({ asset_types: ['', '  '] }).asset_types).toBeUndefined();
    });

    it('accepts oversized query string without throwing at schema level (passed to service)', async () => {
      // The tool schema does not restrict query length — oversized queries are passed to
      // the service which handles them. This test confirms the tool does not crash on long input.
      mockDiscover.mockResolvedValue(emptyDiscover);
      const longQuery = 'x'.repeat(2000);
      const ctx = createMockContext({ errors: discoverDatasets.errors });
      const input = discoverDatasets.input.parse({ query: longQuery });
      await discoverDatasets.handler(input, ctx);
      expect(mockDiscover).toHaveBeenCalledWith(
        expect.objectContaining({ query: longQuery }),
        ctx.signal,
      );
    });
  });

  describe('queryDataset — input bounds', () => {
    it('rejects limit of 0', () => {
      expect(() => queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 0 })).toThrow();
    });

    it('rejects limit above 1,000,000, past which no paging reaches', () => {
      expect(() =>
        queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 1_000_001 }),
      ).toThrow();
    });

    it('accepts limit of 1 (minimum boundary)', () => {
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 1 });
      expect(input.limit).toBe(1);
    });

    it('accepts limit of 5000 (the per-call cap) and a larger one the handler clamps to it', () => {
      expect(queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 5000 }).limit).toBe(5000);
      expect(queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 10_000 }).limit).toBe(
        10_000,
      );
    });

    it('rejects negative offset', () => {
      expect(() => queryDataset.input.parse({ datasetId: 'ab12-cd34', offset: -1 })).toThrow();
    });
  });

  describe('getDatasetSchema — column window bounds', () => {
    it('rejects column_limit of 0', () => {
      expect(() =>
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_limit: 0 }),
      ).toThrow();
    });

    it('rejects a pathological max-safe-integer column_offset', () => {
      expect(() =>
        getDatasetSchema.input.parse({
          datasetId: 'ab12-cd34',
          column_offset: Number.MAX_SAFE_INTEGER,
        }),
      ).toThrow();
    });

    it('rejects negative column_offset', () => {
      expect(() =>
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_offset: -1 }),
      ).toThrow();
    });

    it('rejects non-numeric column window values', () => {
      for (const value of ['100', null, {}, []]) {
        expect(
          getDatasetSchema.input.safeParse({ datasetId: 'ab12-cd34', column_limit: value }).success,
        ).toBe(false);
      }
    });
  });

  describe('SoQL injection — query clauses are passed to service (no server-side sanitization)', () => {
    // These tests document expected behavior: the server forwards SoQL clauses as-is to
    // the Socrata API. Socrata itself is responsible for parsing and rejecting malformed queries.
    // The server's security boundary is dataset ID format and numeric range constraints.

    it('forwards WHERE clause with SQL-style injection attempt to service', async () => {
      mockQuery.mockResolvedValue(emptyQuery);
      const ctx = createMockContext({ errors: queryDataset.errors });
      const injectionWhere = "year=2020 OR '1'='1'";
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', where: injectionWhere });
      await queryDataset.handler(input, ctx);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({ where: injectionWhere }),
        ctx.signal,
      );
    });
  });

  describe('no secrets in tool output', () => {
    /**
     * Asserting a token is absent proves nothing unless the token is on the code path and
     * could plausibly reach the caller. These tests therefore run the REAL SocrataService
     * under the sentinel `appToken` above and hand its output to the tools, so the whole
     * chain from credential to client payload is exercised. The token enters in exactly
     * one place — the `X-App-Token` request header — and Socrata also accepts it as a
     * `$$app_token` query parameter, which is the mistake these tests exist to catch: that
     * form reaches the caller through `effectiveQuery` and through the `url` on every
     * error the service throws.
     */
    async function withRealService(response: Response) {
      const actual = await vi.importActual<typeof import('@/services/socrata/socrata-service.js')>(
        '@/services/socrata/socrata-service.js',
      );
      const real = new actual.SocrataService();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
      mockDiscover.mockImplementation((options, signal) => real.discover(options, signal));
      mockGetMetadata.mockImplementation((id, signal, domain) =>
        real.getMetadata(id, signal, domain),
      );
      mockQuery.mockImplementation((options, signal) => real.query(options, signal));
      mockListCategories.mockImplementation((domain, signal) =>
        real.listCategories(domain, signal),
      );
      mockListTags.mockImplementation((domain, signal) => real.listTags(domain, signal));
      return fetchSpy;
    }

    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('carries the app token in the request header and nowhere in the request URL', async () => {
      const fetchSpy = await withRealService(json([{ state: 'Texas', deaths: '100' }]));
      const ctx = createMockContext({ errors: queryDataset.errors });
      await queryDataset.handler(
        queryDataset.input.parse({ datasetId: 'ab12-cd34', where: 'year=2020' }),
        ctx,
      );

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      expect(headers['X-App-Token']).toBe(APP_TOKEN);
      expect(url).not.toContain(APP_TOKEN);
      expect(url).not.toContain('app_token');
    });

    it('keeps the app token out of every payload cdc_query_dataset returns', async () => {
      await withRealService(json([{ state: 'Texas', deaths: '100' }]));
      const ctx = createMockContext({ errors: queryDataset.errors });
      const result = await queryDataset.handler(
        queryDataset.input.parse({ datasetId: 'ab12-cd34', where: 'year=2020' }),
        ctx,
      );

      const enrichment = getEnrichment(ctx);
      // effectiveQuery echoes the assembled clauses verbatim — a token added as a SoQL
      // parameter would ride straight out with them.
      expect(enrichment.effectiveQuery).toBeDefined();
      const surfaces = [
        JSON.stringify(result),
        JSON.stringify(enrichment),
        (queryDataset.format!(result)[0] as { type: 'text'; text: string }).text,
      ];
      for (const surface of surfaces) {
        expect(surface).not.toContain(APP_TOKEN);
        expect(surface).not.toContain('CDC_APP_TOKEN');
      }
    });

    it('keeps the app token out of the payloads cdc_discover_datasets returns', async () => {
      await withRealService(
        json({
          results: [{ resource: { id: 'ab12-cd34', name: 'Test', type: 'dataset' } }],
          resultSetSize: 1,
        }),
      );
      const ctx = createMockContext({ errors: discoverDatasets.errors });
      const result = await discoverDatasets.handler(
        discoverDatasets.input.parse({ query: 'test' }),
        ctx,
      );

      for (const surface of [JSON.stringify(result), JSON.stringify(getEnrichment(ctx))]) {
        expect(surface).not.toContain(APP_TOKEN);
        expect(surface).not.toContain('CDC_APP_TOKEN');
      }
    });

    it('keeps the app token out of the vocabulary URLs and payloads', async () => {
      /**
       * Both vocabulary endpoints are catalog siblings and go through the same `fetchJson`,
       * so the token rides `X-App-Token`. Socrata also accepts it as a `$$app_token` query
       * parameter — that form would ship in the `url` on every error the service throws.
       */
      const fetchSpy = await withRealService(json({}));
      /**
       * Both vocabulary reads are issued together and each consumes a body, so the single
       * canned `Response` the helper hands back cannot serve both — mint a fresh one per call
       * and route it by endpoint.
       */
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          String(input).includes('/domain_tags')
            ? json({ results: [{ domain_tag: 'nndss', count: 294 }], resultSetSize: 1 })
            : json({ results: [{ domain_category: 'Vaccinations', count: 89 }], resultSetSize: 1 }),
        ),
      );
      const ctx = createMockContext({ errors: listCatalogVocabulary.errors });
      const result = await listCatalogVocabulary.handler(
        listCatalogVocabulary.input.parse({}),
        ctx,
      );

      const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(urls).toHaveLength(2);
      expect(urls.some((url) => url.includes('/domain_categories?'))).toBe(true);
      expect(urls.some((url) => url.includes('/domain_tags?'))).toBe(true);
      for (const url of urls) {
        expect(url).not.toContain(APP_TOKEN);
        expect(url).not.toContain('app_token');
      }

      const surfaces = [
        JSON.stringify(result),
        JSON.stringify(getEnrichment(ctx)),
        (listCatalogVocabulary.format!(result)[0] as { type: 'text'; text: string }).text,
      ];
      for (const surface of surfaces) {
        expect(surface).not.toContain(APP_TOKEN);
        expect(surface).not.toContain('CDC_APP_TOKEN');
      }
    });

    it('keeps the app token out of the payloads cdc_get_dataset_schema returns', async () => {
      await withRealService(
        json({
          name: 'Test',
          columns: [{ fieldName: 'state', dataTypeName: 'text' }],
        }),
      );
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const result = await getDatasetSchema.handler(
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' }),
        ctx,
      );

      const surfaces = [
        JSON.stringify(result),
        (getDatasetSchema.format!(result)[0] as { type: 'text'; text: string }).text,
      ];
      for (const surface of surfaces) {
        expect(surface).not.toContain(APP_TOKEN);
        expect(surface).not.toContain('CDC_APP_TOKEN');
      }
    });

    it('keeps the token out of every URL the schema path builds, count request included', async () => {
      /**
       * Fetching a dataset's schema issues two requests — the metadata document and the live
       * `count(*)` that annotates it. Checking only the first would leave the second free to
       * carry the token as the `$$app_token` query parameter Socrata also accepts.
       */
      const fetchSpy = await withRealService(
        json({ name: 'Test', columns: [{ fieldName: 'state', dataTypeName: 'text' }] }),
      );
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      await getDatasetSchema.handler(getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' }), ctx);

      const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(urls).toHaveLength(2);
      expect(urls.some((url) => url.includes('/api/views/ab12-cd34.json'))).toBe(true);
      expect(urls.some((url) => url.includes('/resource/ab12-cd34.json'))).toBe(true);
      for (const url of urls) {
        expect(url).not.toContain(APP_TOKEN);
        expect(url).not.toContain('app_token');
        expect(url.startsWith('https://data.cdc.gov/')).toBe(true);
      }
    });

    it('keeps the app token out of a reasoned failure, which reaches the caller as a message', async () => {
      /**
       * A reasoned failure is rebuilt by the handler from the contract, so only
       * `err.message` — Socrata's own text plus whatever the service interpolates —
       * crosses to the client.
       */
      await withRealService(
        json({ error: true, message: 'no row or column access to non-tabular tables' }, 403),
      );
      const ctx = createMockContext({ errors: queryDataset.errors });
      const err = (await Promise.resolve(
        queryDataset.handler(queryDataset.input.parse({ datasetId: '235m-gsry', limit: 2 }), ctx),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain(APP_TOKEN);
    });

    it('keeps the app token out of an unreasoned failure, which reaches the caller with its data', async () => {
      /**
       * A status outside the reason ladder is rethrown untouched, so the service's own
       * `data` — including the request `url` and a slice of the response body — travels
       * to the client verbatim. This is the one path where a token placed in the URL
       * would ship, and the only reason the reasoned case above is not the whole test.
       */
      await withRealService(new Response('Unauthorized', { status: 401 }));
      const ctx = createMockContext({ errors: queryDataset.errors });
      const err = (await Promise.resolve(
        queryDataset.handler(queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 2 }), ctx),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      // The rethrow-unchanged path is what makes `data.url` reachable — pin it.
      expect((err.data as { url?: string }).url).toContain('/resource/ab12-cd34.json');
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain(APP_TOKEN);
    });
  });

  describe('upstream markup in descriptions', () => {
    /**
     * Catalog descriptions are publisher-authored HTML that reaches both response surfaces.
     * Converting them to plain text is what keeps upstream markup from arriving as markup —
     * and keeps an escaped `&amp;lt;` from being decoded twice back into a live tag.
     */
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const INJECTION =
      '<script>alert(1)</script><p onclick="steal()">Weekly counts</p>' +
      '&amp;lt;img src=x onerror=alert(2)&amp;gt;';

    it('strips markup from a discovery description on both surfaces', async () => {
      mockDiscover.mockResolvedValue({
        datasets: [{ id: 'ab12-cd34', name: 'Injected', description: INJECTION }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: discoverDatasets.errors });
      const result = await discoverDatasets.handler(discoverDatasets.input.parse({}), ctx);
      const text = (discoverDatasets.format!(result)[0] as { type: 'text'; text: string }).text;

      for (const surface of [JSON.stringify(result), text]) {
        expect(surface).not.toContain('<script>');
        expect(surface).not.toContain('<p ');
      }
      const description = result.datasets[0]?.description ?? '';
      // No angle bracket survives, so nothing upstream wrote can reopen as an element...
      expect(description).not.toContain('<');
      // ...while the pre-escaped fragment stays escaped rather than decoding into a tag.
      expect(description).toContain('&lt;img src=x onerror=alert(2)&gt;');
      expect(description).toContain('Weekly counts');
    });

    it('strips markup from a schema description on both surfaces', async () => {
      mockGetMetadata.mockResolvedValue({
        name: 'Injected',
        description: INJECTION,
        columns: [{ fieldName: 'state', dataType: 'text' }],
      });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const result = await getDatasetSchema.handler(
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' }),
        ctx,
      );

      // The service owns the conversion, so run it for real rather than trusting the stub.
      const actual = await vi.importActual<typeof import('@/services/socrata/socrata-service.js')>(
        '@/services/socrata/socrata-service.js',
      );
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            name: 'Injected',
            description: INJECTION,
            columns: [{ fieldName: 'state', dataTypeName: 'text' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const converted = await new actual.SocrataService().getMetadata('ab12-cd34');

      expect(converted.description).not.toContain('<');
      expect(converted.description).toContain('&lt;img src=x onerror=alert(2)&gt;');
      expect(result.name).toBe('Injected');
    });

    it('never emits a decoded lone surrogate, which a strict JSON consumer rejects', async () => {
      /**
       * Bun round-trips an unpaired surrogate through JSON.stringify/parse without complaint,
       * so the runtime's tolerance proves nothing — `jq` fails the entire frame as an invalid
       * surrogate pair escape. An out-of-range reference is the neighbouring hazard: decoding
       * one raises a RangeError from String.fromCodePoint.
       */
      mockDiscover.mockResolvedValue({
        datasets: [
          {
            id: 'ab12-cd34',
            name: 'Edge',
            description: 'Lone &#xD800; and over-range &#x110000; and &#128169; pile.',
          },
        ],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: discoverDatasets.errors });
      const result = await discoverDatasets.handler(discoverDatasets.input.parse({}), ctx);

      const payload = JSON.stringify(result);
      for (let i = 0; i < payload.length; i++) {
        const code = payload.charCodeAt(i);
        const isHighSurrogate = code >= 0xd800 && code <= 0xdbff;
        const isLowSurrogate = code >= 0xdc00 && code <= 0xdfff;
        if (isHighSurrogate) {
          const next = payload.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          i++;
        } else {
          expect(isLowSurrogate).toBe(false);
        }
      }
      // The two undecodable references stay literal; a valid astral one still decodes.
      expect(result.datasets[0]?.description).toContain('&#xD800;');
      expect(result.datasets[0]?.description).toContain('&#x110000;');
      expect(result.datasets[0]?.description).toContain('💩');
    });
  });

  describe('cdc_query_wonder — input bounds', () => {
    /**
     * WONDER's request body is an XML document the builder assembles from these inputs, and
     * `cause_icd10` is the only free-text field that reaches it. The regex is the guard —
     * no markup character can pass input validation, so escaping downstream is a second
     * line rather than the only one.
     */
    const icd10Injections = [
      '</value></parameter><parameter><name>B_1</name><value>D76.V9',
      'I21<script>',
      'I21&amp;',
      "I21' or '1'='1",
      'I2', // too short
      '*All*',
      'I00-',
      // Letters whose toUpperCase() is an ASCII letter: dotless i and long s.
      'ı21',
      'ſ00',
      'i21<script>', // uppercased, still markup
    ];

    it.each(icd10Injections)('rejects cause_icd10 %j', (cause) => {
      expect(() => queryWonder.input.parse({ cause_icd10: cause })).toThrow();
    });

    it.each(icd10Injections)('rejects %j inside a cause list on either field', (cause) => {
      /** Each list entry becomes its own `<value>`, so every entry carries the same guard. */
      expect(() => queryWonder.input.parse({ cause_icd10: ['I21', cause] })).toThrow();
      expect(() => queryWonder.input.parse({ mcd_icd10: ['I21', cause] })).toThrow();
    });

    it('bounds a cause list at 50 entries', () => {
      const codes = Array.from({ length: 51 }, (_, i) => `X${i + 10}`);
      expect(() => queryWonder.input.parse({ cause_icd10: codes })).toThrow();
      expect(() => queryWonder.input.parse({ mcd_icd10: codes })).toThrow();
      expect(queryWonder.input.parse({ cause_icd10: codes.slice(0, 50) }).cause_icd10).toHaveLength(
        50,
      );
    });

    it('accepts a well-formed code and chapter range', () => {
      expect(queryWonder.input.parse({ cause_icd10: 'I21' }).cause_icd10).toBe('I21');
      expect(queryWonder.input.parse({ cause_icd10: 'C00-C97' }).cause_icd10).toBe('C00-C97');
      expect(queryWonder.input.parse({ cause_icd10: '' }).cause_icd10).toBe('');
    });

    it('uppercases a lowercase code before the guard, on both fields and in a list', () => {
      expect(queryWonder.input.parse({ cause_icd10: 'i21' }).cause_icd10).toBe('I21');
      expect(queryWonder.input.parse({ mcd_icd10: ['I21', 'i22'] }).mcd_icd10).toEqual([
        'I21',
        'I22',
      ]);
    });

    it.each([
      'country',
      'state',
      'location',
      'YEAR',
      // Raw variable codes and near misses of the cause groupings: only the enum reaches a B_ slot.
      'D76.V9',
      'V2-level1',
      'icd_chapters',
      'cause_of_death',
      'Month',
    ])('rejects group_by value %j', (dim) => {
      expect(() => queryWonder.input.parse({ group_by: [dim] })).toThrow();
    });

    it.each([
      'icd_chapter',
      'icd_subchapter',
      'cause_113',
      'leading_causes',
      'injury_intent',
      'hispanic_origin',
      'month',
    ])('accepts group_by value %j, which the builder maps to a fixed variable', (dim) => {
      expect(queryWonder.input.parse({ group_by: [dim] }).group_by).toEqual([dim]);
    });

    it('defaults an empty or blank-only group_by list to ["year"] and rejects an oversized list', () => {
      expect(queryWonder.input.parse({ group_by: [] }).group_by).toEqual(['year']);
      expect(queryWonder.input.parse({ group_by: ['', '  '] }).group_by).toEqual(['year']);
      expect(() =>
        queryWonder.input.parse({ group_by: ['year', 'age_group', 'sex', 'race', 'year'] }),
      ).toThrow();
    });

    const CURRENT_YEAR = new Date().getUTCFullYear();

    it('rejects year_range before 1999 at schema validation', () => {
      expect(() => queryWonder.input.parse({ year_range: { from: 1998, to: 2000 } })).toThrow();
    });

    it.each([
      { from: 1999, to: CURRENT_YEAR + 1 },
      { from: 1999, to: 999_999 },
    ])(
      'rejects future or extreme year_range %j in the handler before any fetch or XML expansion',
      async (range) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const ctx = createMockContext({ errors: queryWonder.errors });
        const parsed = queryWonder.input.parse({ database: 'provisional', year_range: range });
        await expect(queryWonder.handler(parsed, ctx)).rejects.toMatchObject({
          data: { reason: 'invalid_query' },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
      },
    );

    it('leaves a reversed year_range inside the bounds to the handler', () => {
      /**
       * The handler rejects it as invalid_query before any request, with the declared recovery
       * (pinned in query-wonder.input-seam.test.ts). Each year is still bounded here, so the
       * loop that expands the range into finder values never runs past the union span.
       */
      expect(queryWonder.input.parse({ year_range: { from: 2010, to: 2005 } }).year_range).toEqual({
        from: 2010,
        to: 2005,
      });
    });

    it('leaves a range inside the schema bounds but outside a database to the handler', () => {
      /**
       * The bounds span every database, so 2021–2024 parses even though the default database
       * stops at 2020 — that rejection belongs in the handler, where it can carry the declared
       * recovery hint instead of failing argument parsing as `invalid_arguments`. What matters
       * here is only that widening the bounds did not open a hole: the value is still an
       * integer inside the union, and nothing outside it gets through.
       */
      expect(queryWonder.input.parse({ year_range: { from: 2021, to: 2024 } }).year_range).toEqual({
        from: 2021,
        to: 2024,
      });
      expect(() => queryWonder.input.parse({ year_range: { from: 2020.5, to: 2021 } })).toThrow();
    });

    it.each(['J00-J98</value><value>*All*', 'j00-j98</value><value>*All*', 'J0', 'anything'])(
      'rejects mcd_icd10 %j',
      (code) => {
        /** The second free-text field reaching the request XML gets the same regex guard. */
        expect(() => queryWonder.input.parse({ mcd_icd10: code })).toThrow();
      },
    );

    it.each([0, -1, 2.5, '10', Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects limit %j',
      (limit) => {
        /**
         * `limit` slices a table already held in memory, so an out-of-range value costs no
         * upstream call — but a non-integer or non-positive value would reach
         * Array.prototype.slice unchecked.
         */
        expect(() => queryWonder.input.parse({ limit })).toThrow();
      },
    );

    it.each([-1, 10_001, 1.5, '0'])('rejects offset %j', (offset) => {
      expect(() => queryWonder.input.parse({ offset })).toThrow();
    });

    it.each([1, 5000, 5001, 1_000_000, Number.MAX_SAFE_INTEGER])(
      'accepts limit %j, which only slices a table already fetched whole',
      (limit) => {
        /**
         * The handler lowers a limit past the 10,000-row ceiling to it rather than rejecting
         * it (pinned in query-wonder.paging.test.ts), so every positive integer parses.
         */
        expect(queryWonder.input.parse({ limit }).limit).toBe(limit);
      },
    );

    it('accepts the ends of the offset range', () => {
      expect(queryWonder.input.parse({ offset: 0 }).offset).toBe(0);
      expect(queryWonder.input.parse({ offset: 10_000 }).offset).toBe(10_000);
    });

    it('leaves limit unset and offset at zero when neither is supplied', () => {
      /**
       * An omitted limit takes its default in the handler — the rest of the table up to the
       * 10,000-row ceiling, or 100 rows where a canvas stages the table. A page that stops short
       * is disclosed with truncated and nextOffset rather than capped silently.
       */
      const input = queryWonder.input.parse({});
      expect(input.limit).toBeUndefined();
      expect(input.offset).toBe(0);
    });

    it.each([
      ['D76', 'underlying_1999_2020'],
      ['D176', 'provisional'],
    ])('resolves the public code %s to its configured database', (database, canonical) => {
      expect(queryWonder.input.parse({ database }).database).toBe(canonical);
    });

    it.each(['D999', 'D0176', 'natality', '*All*'])('rejects database %j', (database) => {
      expect(() => queryWonder.input.parse({ database })).toThrow();
    });

    it('exposes no host input, so there is no SSRF surface to allowlist', () => {
      /**
       * The Socrata tools guard a `domain` enum; WONDER reaches a single fixed host with no
       * caller-supplied component, and adding one would need the same allowlist treatment.
       */
      expect(Object.keys(queryWonder.input.shape)).not.toContain('domain');
    });
  });

  describe('format — output encoding', () => {
    it('queryDataset format renders cell newlines as a single-line JSON code span', () => {
      const blocks = queryDataset.format!({
        rows: [{ note: 'line1\nline2' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      // Cell value with embedded newline renders as a single-line JSON code span (`"line1\nline2"`)
      expect(text).toContain('`"line1\\nline2"`');
      // The cell itself should not contain a raw newline that splits the table row
      const tableRows = text.split('\n').filter((l) => l.startsWith('|'));
      const dataRow = tableRows.find((l) => l.includes('line1'));
      expect(dataRow).toBeDefined();
      expect(dataRow).not.toContain('\n');
    });

    it('discoverDatasets format handles unicode characters in dataset names', () => {
      const blocks = discoverDatasets.format!({
        datasets: [
          {
            id: 'ab12-cd34',
            name: 'Données épidémiologiques — données COVID‑19',
            description: '日本語テスト',
          },
        ],
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('Données épidémiologiques');
      expect(text).toContain('COVID‑19');
      expect(text).toContain('日本語テスト');
    });

    it('queryDataset format serializes a GeoJSON cell into its own column', () => {
      const geoValue = { type: 'Point', coordinates: [-73.93, 40.73] };
      const blocks = queryDataset.format!({
        rows: [{ location: geoValue, name: 'NYC' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      const dataRow = text.split('\n').find((l) => l.includes('NYC'));
      /**
       * The whole object renders in one cell, and the row keeps its two columns. Its brackets
       * are escaped like any other cell's, so the JSON reads back verbatim on render.
       */
      expect(dataRow).toBe('| {"type":"Point","coordinates":\\[-73.93,40.73\\]} | NYC |');
    });

    it('queryDataset format renders null and undefined cells as blanks, not literals', () => {
      const blocks = queryDataset.format!({
        rows: [{ state: null, year: undefined, deaths: '100' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      const dataRow = text.split('\n').find((l) => l.includes('100'));
      /**
       * Pin the whole rendered row: a nullish cell must occupy its column as an empty
       * cell so the value under `deaths` stays aligned with its header, and the words
       * "null"/"undefined" must never reach the caller as if they were data.
       */
      expect(dataRow).toBe('|  |  | 100 |');
      expect(dataRow).not.toContain('null');
      expect(dataRow).not.toContain('undefined');
    });
  });
});
