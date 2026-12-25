/**
 * @fileoverview Edge-case tests for cdc_query_dataset: format variants, boundary validation.
 * @module tests/mcp-server/tools/definitions/query-dataset-edge
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import type { DatasetMetadata, QueryResult } from '@/services/socrata/types.js';
import { contractError } from '../../../helpers/contract-error.js';

const mockQuery = vi.fn<() => Promise<QueryResult>>();
const mockGetMetadata = vi.fn<() => Promise<DatasetMetadata>>();

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: () => ({ query: mockQuery, getMetadata: mockGetMetadata }),
}));

describe('cdc_query_dataset — edge cases', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('input validation — additional boundaries', () => {
    it('defaults offset to 0', () => {
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34' });
      expect(input.offset).toBe(0);
    });

    it('accepts offset > 0', () => {
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', offset: 500 });
      expect(input.offset).toBe(500);
    });

    it('accepts offset at the ceiling (1,000,000)', () => {
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', offset: 1_000_000 });
      expect(input.offset).toBe(1_000_000);
    });

    it('rejects offset above the ceiling (1,000,001)', () => {
      const result = queryDataset.input.safeParse({ datasetId: 'bi63-dtpu', offset: 1_000_001 });
      expect(result.success).toBe(false);
    });

    it('rejects a pathological max-safe-integer offset', () => {
      const result = queryDataset.input.safeParse({
        datasetId: 'bi63-dtpu',
        offset: Number.MAX_SAFE_INTEGER,
      });
      expect(result.success).toBe(false);
    });

    it('accepts all optional SoQL fields as undefined', () => {
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34' });
      expect(input.search).toBeUndefined();
      expect(input.select).toBeUndefined();
      expect(input.where).toBeUndefined();
      expect(input.group).toBeUndefined();
      expect(input.having).toBeUndefined();
      expect(input.order).toBeUndefined();
    });

    it('rejects non-integer limit', () => {
      expect(() => queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 1.5 })).toThrow();
    });
  });

  describe('handler — edge cases', () => {
    it('propagates service errors', async () => {
      mockQuery.mockRejectedValue(new Error('No such column "badcol"'));
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', where: "badcol='x'" });
      await expect(queryDataset.handler(input, ctx)).rejects.toThrow(/badcol/);
    });

    it('emits effectiveQuery as enrichment for zero-row result', async () => {
      const emptyQueryStr = '$where=year%3D2020&$limit=100&$offset=0';
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0, query: emptyQueryStr, hasMore: false });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', where: 'year=2020' });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toBe(emptyQueryStr);
    });

    it('does NOT include query in output object (only in enrichment)', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0, query: '$limit=100', hasMore: false });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34' });
      const result = await queryDataset.handler(input, ctx);
      expect((result as Record<string, unknown>).query).toBeUndefined();
    });

    it('large result set: rowCount matches rows length', async () => {
      const rows = Array.from({ length: 500 }, (_, i) => ({
        id: String(i),
        state: 'California',
      }));
      mockQuery.mockResolvedValue({ rows, rowCount: 500, query: '$limit=500', hasMore: false });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 500 });
      const result = await queryDataset.handler(input, ctx);
      expect(result.rowCount).toBe(500);
      expect(result.rows).toHaveLength(500);
    });
  });

  describe('handler — truncation notice', () => {
    it('emits a truncation notice when the probe found a further row', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ state: 'CA' }],
        rowCount: 1,
        query: '$limit=100',
        hasMore: true,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 100 });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toContain('More rows');
      // No order: the page is no prefix of the advised one, so the walk restarts at 0.
      expect(enrichment.notice).toContain('call again from offset=0 with order=":id"');
      expect(enrichment.nextOffset).toBe(1);
    });

    it('does not emit a truncation notice when no further row exists', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ state: 'CA' }],
        rowCount: 1,
        query: '$limit=100',
        hasMore: false,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 100 });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeUndefined();
    });

    it('does not emit truncation notice for empty results', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0, query: '$limit=100', hasMore: false });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 100 });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toContain('No rows matched');
    });
  });

  describe('handler — the page is what the service returned', () => {
    /** A row roughly the width of a 38-column surveillance dataset. */
    const wideRow = (i: number) =>
      Object.fromEntries(
        Array.from({ length: 38 }, (_, c) => [`col_${c}`, `${i}-${'v'.repeat(28)}`]),
      );

    it('returns a full page of wide rows whole, with truncation from the over-fetch alone', async () => {
      const rows = Array.from({ length: 1000 }, (_, i) => wideRow(i));
      mockQuery.mockResolvedValue({
        rows,
        rowCount: 1000,
        query: '$limit=1000&$offset=0',
        hasMore: true,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'akvg-8vrb', limit: 1000 });
      const result = await queryDataset.handler(input, ctx);

      expect(result.rows).toBe(rows);
      expect(result.rowCount).toBe(1000);

      const enrichment = getEnrichment(ctx);
      expect(enrichment).toMatchObject({
        truncated: true,
        shown: 1000,
        cap: 1000,
        nextOffset: 1000,
      });
      expect(enrichment.notice).not.toMatch(/budget|character/);
    });

    it('reports no truncation for a full page with no further row', async () => {
      const rows = Array.from({ length: 1000 }, (_, i) => wideRow(i));
      mockQuery.mockResolvedValue({
        rows,
        rowCount: 1000,
        query: '$limit=1000&$offset=0',
        hasMore: false,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'akvg-8vrb', limit: 1000 });
      const result = await queryDataset.handler(input, ctx);

      expect(result.rows).toHaveLength(1000);
      expect(getEnrichment(ctx).truncated).toBeUndefined();
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('keeps a row wider than 200,000 characters and the row after it', async () => {
      const monster = { blob: 'x'.repeat(300_000) };
      mockQuery.mockResolvedValue({
        rows: [monster, { blob: 'y' }],
        rowCount: 2,
        query: '$limit=2&$offset=0',
        hasMore: false,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 2 });
      const result = await queryDataset.handler(input, ctx);

      expect(result.rows).toHaveLength(2);
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('leaves an ordinary page untouched', async () => {
      const rows = Array.from({ length: 100 }, (_, i) => ({ id: String(i) }));
      mockQuery.mockResolvedValue({
        rows,
        rowCount: 100,
        query: '$limit=100&$offset=0',
        hasMore: false,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34' });
      const result = await queryDataset.handler(input, ctx);

      expect(result.rows).toHaveLength(100);
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });
  });

  describe('handler — nextOffset boundaries', () => {
    it('omits nextOffset when the next page would land past the offset ceiling', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ state: 'CA' }],
        rowCount: 1,
        query: '$limit=1&$offset=1000000',
        hasMore: true,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({
        datasetId: 'ab12-cd34',
        limit: 1,
        offset: 1_000_000,
      });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBeUndefined();
      expect(enrichment.notice).toContain('1,000,000');
    });

    it('walks a result set to exhaustion by replaying nextOffset', async () => {
      /**
       * Past the first page: each call must resume where the last stopped and the walk must
       * end on the page the probe finds no successor for — not one page early, not looping.
       */
      const all = Array.from({ length: 7 }, (_, i) => ({ id: String(i) }));
      mockQuery.mockImplementation(((options: { limit: number; offset: number }) => {
        const page = all.slice(options.offset, options.offset + options.limit);
        return Promise.resolve({
          rows: page,
          rowCount: page.length,
          query: `$limit=${options.limit}&$offset=${options.offset}`,
          hasMore: options.offset + page.length < all.length,
        });
      }) as unknown as () => Promise<QueryResult>);

      const seen: string[] = [];
      let offset: number | undefined = 0;
      let calls = 0;
      while (offset !== undefined) {
        calls++;
        const ctx = createMockContext({ errors: queryDataset.errors });
        const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 3, offset });
        const page = await queryDataset.handler(input, ctx);
        seen.push(...page.rows.map((r) => r.id as string));
        offset = getEnrichment(ctx).nextOffset as number | undefined;
      }

      expect(seen).toEqual(['0', '1', '2', '3', '4', '5', '6']);
      expect(calls).toBe(3);
    });

    it('carries the caller offset into nextOffset rather than restarting at zero', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ a: '1' }, { a: '2' }],
        rowCount: 2,
        query: '$limit=2&$offset=400',
        hasMore: true,
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34', limit: 2, offset: 400 });
      await queryDataset.handler(input, ctx);

      expect(getEnrichment(ctx).nextOffset).toBe(402);
    });
  });

  describe('handler — service error re-throw with recovery', () => {
    it('re-throws McpError through ctx.fail with the declared recovery filled', async () => {
      const serviceErr = new McpError(-32602, 'No such column "badcol"', {
        reason: 'no_such_column',
        column: 'badcol',
      });
      mockQuery.mockRejectedValue(serviceErr);

      const err = await contractError(queryDataset, {
        datasetId: 'ab12-cd34',
        where: "badcol='x'",
      });
      expect(err.data).toMatchObject({
        reason: 'no_such_column',
        recovery: { hint: expect.stringContaining('cdc_get_dataset_schema') },
      });
    });

    it('re-throws non-McpError errors unchanged', async () => {
      const plainErr = new Error('network failure');
      mockQuery.mockRejectedValue(plainErr);
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({ datasetId: 'ab12-cd34' });

      await expect(queryDataset.handler(input, ctx)).rejects.toThrow('network failure');
    });

    it('surfaces a service 403 as Forbidden with a recovery that does not promise a retry', async () => {
      /**
       * Querying a non-tabular asset ID answers 403. Reported as upstream_error it came
       * back as a retryable ServiceUnavailable claiming data.cdc.gov might be down, so a
       * caller burned retries against a decision that never changes.
       */
      const serviceErr = new McpError(
        JsonRpcErrorCode.Forbidden,
        'Socrata denied access to this resource (403): no row or column access to non-tabular tables.',
        { reason: 'access_denied' },
      );
      mockQuery.mockRejectedValue(serviceErr);

      const err = await contractError(queryDataset, { datasetId: '235m-gsry', limit: 2 });
      expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
      expect(err.data.reason).toBe('access_denied');
      expect(err.data.retryable).toBeUndefined();
      expect(err.data.recovery?.hint).toContain('cdc_get_dataset_schema');
      expect(err.data.recovery?.hint).not.toMatch(/temporarily unavailable|retry after/i);
    });

    it('points a file at the schema tool for its download URL, still as access_denied', async () => {
      /**
       * SODA answers a file, a story, and a link with the same 403 body, and this path holds no
       * metadata document, so the reason stays and the recovery says where a file's URL is.
       */
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.Forbidden,
          'Socrata denied access to this resource (403): no row or column access to non-tabular tables.',
          { reason: 'access_denied' },
        ),
      );

      const err = await contractError(queryDataset, { datasetId: '235m-gsry' });
      expect(err.data.reason).toBe('access_denied');
      expect(err.data.recovery?.hint).toBe(
        'Call cdc_get_dataset_schema on this ID: for a file, its failure names the URL to download the file from; otherwise query an ID whose schema lists columns. Retrying this ID returns the same refusal.',
      );
      expect(mockGetMetadata).not.toHaveBeenCalled();
    });
  });

  describe('handler — fieldless rows alongside truncation', () => {
    it('carries both the null-projection and the truncation guidance in one notice', async () => {
      /**
       * `enrich.notice` is last-wins and `enrich.truncated()` writes `notice` too, so two
       * conditions that co-occur would silently destroy one another's guidance.
       */
      mockQuery.mockResolvedValue({
        rows: [{}, {}],
        rowCount: 2,
        query: '$select=footnote&$limit=2&$offset=0',
        hasMore: true,
      });
      mockGetMetadata.mockResolvedValue({
        name: 'Provisional COVID-19 Deaths',
        columns: [{ fieldName: 'footnote', dataType: 'text' }],
      });
      const ctx = createMockContext({ errors: queryDataset.errors });
      const input = queryDataset.input.parse({
        datasetId: '9bhg-hcku',
        select: 'footnote',
        limit: 2,
      });
      await queryDataset.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      const notice = enrichment.notice as string;
      expect(notice).toContain('null on all 2 matched rows');
      expect(notice).toContain('More rows exist beyond this response');
      expect(notice).toContain('call again from offset=0 with order=":id"');
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(2);
      expect(enrichment.cap).toBe(2);
      expect(enrichment.nextOffset).toBe(2);
    });

    it('re-raises a failed queryability probe through the tool contract', async () => {
      mockQuery.mockResolvedValue({
        rows: [{}],
        rowCount: 1,
        query: '$limit=1&$offset=0',
        hasMore: false,
      });
      mockGetMetadata.mockRejectedValue(
        new McpError(JsonRpcErrorCode.RateLimited, 'Rate limited by Socrata API (429).', {
          reason: 'rate_limited',
        }),
      );
      const err = await contractError(queryDataset, { datasetId: 'ab12-cd34', limit: 1 });
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toMatchObject({
        reason: 'rate_limited',
        recovery: { hint: expect.stringContaining('Retry after a brief delay') },
      });
    });
  });

  describe('error contract — non-tabular assets', () => {
    it('declares not_queryable as a validation failure with a columnCount recovery', () => {
      const entry = queryDataset.errors?.find((e) => e.reason === 'not_queryable');
      expect(entry).toBeDefined();
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
      // A non-tabular asset is a permanent answer, so the entry must not advertise a retry.
      expect(entry).not.toHaveProperty('retryable');
      expect(entry?.recovery).toContain('columnCount');
    });

    it('scopes access_denied to the asset classes that actually 403', () => {
      /**
       * Chart and map assets never 403 — they answer 200 with rows carrying no fields.
       * Naming them here sent callers chasing an access decision that never happened.
       */
      const when = queryDataset.errors?.find((e) => e.reason === 'access_denied')?.when ?? '';
      expect(when).toContain('403');
      expect(when).toMatch(/story/i);
      expect(when).toMatch(/file/i);
      expect(when).not.toMatch(/\bchart\b/i);
      expect(when).not.toMatch(/\bmap\b/i);
    });
  });

  describe('format — additional edge cases', () => {
    it('renders single row correctly', () => {
      const blocks = queryDataset.format!({
        rows: [{ state: 'Alaska', deaths: '42' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('1 rows returned');
      expect(text).toContain('Alaska');
      expect(text).toContain('42');
    });

    it('handles row where value contains a newline by rendering a JSON code span', () => {
      const blocks = queryDataset.format!({
        rows: [{ note: 'line1\nline2', id: '1' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      // Line breaks stay visible as a JSON string code span rather than collapsing or splitting the row.
      expect(text).toContain('| `"line1\\nline2"` | 1 |');
    });

    it('handles row where value is a number (not string)', () => {
      const blocks = queryDataset.format!({
        rows: [{ count: 42, label: 'test' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      // non-string values use JSON.stringify
      expect(text).toContain('42');
    });

    it('empty page renders one block with no table and no schema tip', () => {
      const blocks = queryDataset.format!({ rows: [], rowCount: 0 });
      expect(blocks).toHaveLength(1);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).not.toContain('|');
      expect(text).not.toContain('Tip:');
    });

    it('non-empty result includes schema tip', () => {
      const blocks = queryDataset.format!({
        rows: [{ state: 'Alaska', deaths: '42' }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('cdc_get_dataset_schema');
    });

    it('renders columns that first appear in a later row (sparse rows)', () => {
      // row 0 lacks the footnote field; it appears only in row 1. The union-of-keys
      // column derivation must keep it in the header so content[] does not drop data.
      const blocks = queryDataset.format!({
        rows: [
          { stateabbr: 'CA', data_value: '1.2' },
          { stateabbr: 'TX', data_value: '3.4', data_value_footnote: 'suppressed' },
        ],
        rowCount: 2,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      const lines = text.split('\n');
      const headerLine = lines.find((l) => l.startsWith('| stateabbr'))!;
      const caRow = lines.find((l) => l.startsWith('| CA'))!;
      const pipeCount = (s: string) => (s.match(/\|/g) ?? []).length;

      // Late-appearing column present in the header...
      expect(headerLine).toContain('data_value_footnote');
      // ...the earlier row renders a cell for every column (trailing empty cell)...
      expect(pipeCount(caRow)).toBe(pipeCount(headerLine));
      // ...and the later row's value is still rendered.
      expect(text).toContain('suppressed');
    });
  });

  describe('input schema — datasetId description', () => {
    it('datasetId description includes cdc_discover_datasets pointer', () => {
      const shape = queryDataset.input.shape;
      const desc = shape.datasetId.description;
      expect(desc).toContain('cdc_discover_datasets');
    });
  });

  describe('input schema — where description', () => {
    it('where description includes reserved-word backtick-escape guidance', () => {
      const desc = queryDataset.input.shape.where.description;
      expect(desc).toMatch(/backtick/i);
      expect(desc).toContain('group');
    });

    it('where description states text comparisons are case-sensitive and shows upper()', () => {
      const desc = queryDataset.input.shape.where.description ?? '';
      expect(desc).toMatch(/case-sensitive/i);
      expect(desc).toContain("upper(state_territory)='UT'");
    });
  });

  describe('output schema — rows description', () => {
    it('points footnote-column symbols to footnotes on cdc_get_dataset_schema (#107)', () => {
      const desc = queryDataset.output.shape.rows.description ?? '';
      expect(desc).toContain('footnotes');
      expect(desc).toContain('cdc_get_dataset_schema');
    });
  });

  describe('input schema — order description', () => {
    it('order description names :id as the minimum tie-breaker for offset pagination', () => {
      /**
       * SODA does not order results implicitly, so an offset walk without an ORDER BY can
       * skip or repeat rows. `:id` is a system field on every dataset, which is what makes
       * it usable by a caller who knows no unique column.
       */
      const desc = queryDataset.input.shape.order.description ?? '';
      expect(desc).toMatch(/deterministic|stable/i);
      expect(desc).toContain(':id');
    });

    it('scopes :id to ungrouped rows and names the grouped columns as the grouped tie-breaker', () => {
      /** Socrata rejects `:id` once rows are grouped, and answers it with HTTP 500 on a distinct select. */
      const desc = queryDataset.input.shape.order.description ?? '';
      expect(desc).toContain('on ungrouped rows, the system field `:id`');
      expect(desc).toContain('on a grouped query, the grouped columns (order="total DESC, state")');
      expect(desc).toContain('on a distinct select, the selected columns');
    });

    it('asks for the order from the first page and keeps it for the whole walk', () => {
      const desc = queryDataset.input.shape.order.description ?? '';
      expect(desc).toContain(
        'Set one from the first page whenever paging with offset, and keep it for the whole walk',
      );
      expect(desc).toContain('or under a changed one, can skip or repeat rows');
    });

    it('select description enumerates distinct values with a tie-broken order', () => {
      const desc = queryDataset.input.shape.select.description ?? '';
      expect(desc).toContain('order="count DESC, {column}"');
    });
  });

  describe('enrichment schema — nextOffset', () => {
    it('says nextOffset only appears when a further page exists', () => {
      const desc = queryDataset.enrichment?.nextOffset.description ?? '';
      expect(desc).toContain('offset');
      expect(desc).toMatch(/only when|present only/i);
    });

    it('scopes nextOffset to the same order and names the restart when that order lacks a tie-breaker', () => {
      const desc = queryDataset.enrichment?.nextOffset.description ?? '';
      expect(desc).toContain('Offset to pass on the next call, under the same order,');
      expect(desc).toContain('the notice says to restart from offset 0 with one');
    });
  });
});
