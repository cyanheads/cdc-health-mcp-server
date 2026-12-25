/**
 * @fileoverview Edge-case tests for cdc_get_dataset_schema: sparse metadata, format variants.
 * @module tests/mcp-server/tools/definitions/get-dataset-schema-edge
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDatasetSchema } from '@/mcp-server/tools/definitions/get-dataset-schema.tool.js';
import type { DatasetMetadata } from '@/services/socrata/types.js';
import { contractError } from '../../../helpers/contract-error.js';
import { contentText, readBack, renderMarkdown } from '../../../helpers/markdown-render.js';

const mockGetMetadata = vi.fn<() => Promise<DatasetMetadata>>();

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: () => ({ getMetadata: mockGetMetadata }),
}));

describe('cdc_get_dataset_schema — edge cases', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('sparse metadata', () => {
    it('handles metadata with no rowCount, no updatedAt, no description', async () => {
      const sparseMetadata: DatasetMetadata = {
        name: 'Minimal Dataset',
        columns: [{ fieldName: 'id', dataType: 'number' }],
        // rowCount, updatedAt, description omitted
      };
      mockGetMetadata.mockResolvedValue(sparseMetadata);
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });
      const result = await getDatasetSchema.handler(input, ctx);

      expect(result.name).toBe('Minimal Dataset');
      expect(result.rowCount).toBeUndefined();
      expect(result.updatedAt).toBeUndefined();
      expect(result.description).toBeUndefined();
      expect(result.columns).toHaveLength(1);
    });

    it('fails as not_queryable rather than returning an empty columns array', async () => {
      /**
       * A `file`, `href`, `chart`, `map`, or `story` catalog asset answers the metadata
       * endpoint with a 200 and zero columns. Returning that bare is a failed lookup
       * dressed as a result — the caller learns nothing and spends another call finding out.
       */
      const meta: DatasetMetadata = {
        name: 'Pulmonary evaluation of 3D printer emissions',
        columns: [],
      };
      mockGetMetadata.mockResolvedValue(meta);

      const err = await contractError(getDatasetSchema, { datasetId: '235m-gsry' });
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({
        reason: 'not_queryable',
        recovery: { hint: expect.stringContaining('columnCount') },
      });
      expect(err.message).toContain('235m-gsry');
      expect(err.message).toContain('has no columns');
    });

    it('keeps the parentless failure text for a story or link, which names neither a dataset nor a file', async () => {
      mockGetMetadata.mockResolvedValue({
        name: 'Vaccine Hesitancy for COVID-19',
        columns: [],
      });

      const err = await contractError(getDatasetSchema, { datasetId: 'cnd2-a6zw' });
      expect(err.message).toBe(
        'Dataset cnd2-a6zw ("Vaccine Hesitancy for COVID-19") has no columns. The ID names a non-tabular catalog asset, so there is no schema to return and cdc_query_dataset cannot read it.',
      );
      expect(err.data.recovery?.hint).toBe(
        getDatasetSchema.errors?.find((e) => e.reason === 'not_queryable')?.recovery,
      );
    });

    it('names the dataset a chart is built on in the message and the recovery hint', async () => {
      mockGetMetadata.mockResolvedValue({
        name: 'National Weekly Pfizer Allocations',
        columns: [],
        parentId: 'saz5-9hgg',
      });

      const err = await contractError(getDatasetSchema, { datasetId: 'sxbq-3sid' });
      expect(err.data.reason).toBe('not_queryable');
      expect(err.message).toBe(
        'Dataset sxbq-3sid ("National Weekly Pfizer Allocations") has no columns. The ID names a non-tabular catalog asset, so there is no schema to return and cdc_query_dataset cannot read it. It is a view of dataset saz5-9hgg, which carries the rows behind it.',
      );
      expect(err.data.recovery?.hint).toBe(
        'Call cdc_get_dataset_schema with datasetId "saz5-9hgg", the dataset this asset is built on, then query that ID with cdc_query_dataset.',
      );
      // The parent comes off the document the check already read: one metadata call, as before.
      expect(mockGetMetadata).toHaveBeenCalledTimes(1);
    });

    describe('a file', () => {
      const DOWNLOAD = 'https://data.cdc.gov/download/235m-gsry';
      const NO_SCHEMA =
        'Dataset 235m-gsry ("Pulmonary evaluation of 3D printer emissions") has no columns. The ID names a non-tabular catalog asset, so there is no schema to return and cdc_query_dataset cannot read it.';

      it('names the file, its size in bytes, and its download URL in the message and the hint', async () => {
        mockGetMetadata.mockResolvedValue({
          name: 'Pulmonary evaluation of 3D printer emissions',
          columns: [],
          file: { downloadUrl: DOWNLOAD, name: 'rd-1083-2024-0.zip', sizeBytes: 306191 },
        });

        const err = await contractError(getDatasetSchema, { datasetId: '235m-gsry' });
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data.reason).toBe('not_queryable');
        expect(err.message).toBe(
          `${NO_SCHEMA} It is a file, "rd-1083-2024-0.zip" (306,191 bytes), downloadable from ${DOWNLOAD}, which redirects to the file.`,
        );
        expect(err.data.recovery?.hint).toBe(
          `Download the file with a GET request to ${DOWNLOAD} rather than querying this ID.`,
        );
        // Read off the document the check already fetched: one metadata call.
        expect(mockGetMetadata).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['no file name', { sizeBytes: 306191 }, ' (306,191 bytes)'],
        ['no size', { name: 'rd-1083-2024-0.zip' }, ', "rd-1083-2024-0.zip"'],
        ['neither', {}, ''],
      ])('still names the URL of a file document recording %s', async (_label, detail, named) => {
        mockGetMetadata.mockResolvedValue({
          name: 'Pulmonary evaluation of 3D printer emissions',
          columns: [],
          file: { downloadUrl: DOWNLOAD, ...detail },
        });

        const err = await contractError(getDatasetSchema, { datasetId: '235m-gsry' });
        expect(err.message).toBe(
          `${NO_SCHEMA} It is a file${named}, downloadable from ${DOWNLOAD}, which redirects to the file.`,
        );
        expect(err.data.recovery?.hint).toContain(DOWNLOAD);
      });

      it('carries the URL through content[] as the address it spells', async () => {
        mockGetMetadata.mockResolvedValue({
          name: 'Legislation glossary',
          columns: [],
          file: {
            downloadUrl: 'https://data.cdc.gov/download/5qag-uzp2',
            name: 'Legislation_Glossary_Methodology_12.17.2024.xls',
            sizeBytes: 297984,
          },
        });

        const result = await runToolContract(getDatasetSchema, { datasetId: '5qag-uzp2' });
        const html = renderMarkdown(contentText(result));
        expect(html).toContain(
          '<a href="https://data.cdc.gov/download/5qag-uzp2">https://data.cdc.gov/download/5qag-uzp2</a>',
        );
        expect(readBack(html)).toContain(
          '"Legislation_Glossary_Methodology_12.17.2024.xls" (297,984 bytes)',
        );
      });
    });

    it('handles column with no description', async () => {
      const meta: DatasetMetadata = {
        name: 'Dataset',
        columns: [{ fieldName: 'mystery', dataType: 'text' /* no description */ }],
      };
      mockGetMetadata.mockResolvedValue(meta);
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });
      const result = await getDatasetSchema.handler(input, ctx);
      expect(result.columns[0]?.description).toBeUndefined();
    });
  });

  describe('column window — boundaries', () => {
    const columns = Array.from({ length: 40 }, (_, i) => ({
      fieldName: `col_${i}`,
      dataType: 'text',
    }));

    it('applies the documented defaults when no selector is given', () => {
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });
      expect(input.column_limit).toBe(100);
      expect(input.column_offset).toBe(0);
    });

    it('succeeds on the pre-change call shape', async () => {
      mockGetMetadata.mockResolvedValue({ name: 'Narrow', columns: columns.slice(0, 6) });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const result = await getDatasetSchema.handler(
        getDatasetSchema.input.parse({ datasetId: 'bi63-dtpu' }),
        ctx,
      );
      expect(result.columns).toHaveLength(6);
    });

    it('returns a well-formed empty page when column_offset is past the end', async () => {
      /**
       * Consistent with how cdc_discover_datasets treats an offset past its result set: the
       * lookup succeeded, the window is simply empty. An error here would be a lie about
       * the dataset.
       */
      mockGetMetadata.mockResolvedValue({ name: 'Wide enough', columns });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_offset: 400 });
      const result = await getDatasetSchema.handler(input, ctx);

      expect(result.columns).toEqual([]);
      expect(result.name).toBe('Wide enough');
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(40);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(0);
      expect(enrichment.nextOffset).toBeUndefined();
      expect(enrichment.notice).toContain('past the end');
      expect(enrichment.notice).toContain('40');
    });

    it('returns the last column when column_offset lands on it exactly', async () => {
      mockGetMetadata.mockResolvedValue({ name: 'Wide enough', columns });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_offset: 39 });
      const result = await getDatasetSchema.handler(input, ctx);

      expect(result.columns).toHaveLength(1);
      expect(result.columns[0]?.fieldName).toBe('col_39');
      expect(getEnrichment(ctx).nextOffset).toBeUndefined();
    });

    it('honours column_limit=1', async () => {
      mockGetMetadata.mockResolvedValue({ name: 'Wide enough', columns });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_limit: 1 });
      const result = await getDatasetSchema.handler(input, ctx);

      expect(result.columns).toHaveLength(1);
      expect(getEnrichment(ctx).nextOffset).toBe(1);
    });

    it('still fails not_queryable when the asset has no columns at all', async () => {
      /**
       * The empty-columns signal is read off the full upstream schema, never off an empty
       * window — a chart asset must keep failing rather than looking like a paged-past page.
       */
      mockGetMetadata.mockResolvedValue({ name: 'A chart', columns: [] });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'sxbq-3sid', column_offset: 0 });

      await expect(getDatasetSchema.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'not_queryable' },
      });
    });

    it('rejects out-of-range column_limit and column_offset', () => {
      const bad = [
        { column_limit: 0 },
        { column_limit: 1.5 },
        { column_limit: '5' },
        { full_description: 'yes' },
        { include_values: 'yes' },
        { column_offset: -1 },
        { column_offset: 1.5 },
      ];
      for (const extra of bad) {
        expect(getDatasetSchema.input.safeParse({ datasetId: 'ab12-cd34', ...extra }).success).toBe(
          false,
        );
      }
    });

    it('accepts the column_limit boundaries', () => {
      expect(
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_limit: 1 }).column_limit,
      ).toBe(1);
      expect(
        getDatasetSchema.input.parse({ datasetId: 'ab12-cd34', column_limit: 500 }).column_limit,
      ).toBe(500);
    });

    it('returns every column of the widest schema at column_limit 501, with no truncation', async () => {
      /**
       * column_limit only slices a schema already fetched whole, so a value past the widest
       * schema in the catalog (322 columns) costs nothing upstream and is no longer rejected.
       */
      mockGetMetadata.mockResolvedValue({
        name: 'Weekly Hospital Respiratory Data',
        columns: Array.from({ length: 322 }, (_, i) => ({ fieldName: `c${i}`, dataType: 'text' })),
      });
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const result = await getDatasetSchema.handler(
        getDatasetSchema.input.parse({ datasetId: 'ua7e-t2fy', column_limit: 501 }),
        ctx,
      );

      expect(result.columns).toHaveLength(322);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(322);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.notice).toBeUndefined();
    });

    it('quotes no column_limit maximum in the input description', () => {
      const description = getDatasetSchema.input.shape.column_limit.description ?? '';
      expect(description).not.toMatch(/\bmax\b/i);
      expect(description).toContain('default 100');
    });

    it('describes both selectors and names the other as the way to continue', () => {
      const limitDesc = getDatasetSchema.input.shape.column_limit.description ?? '';
      const offsetDesc = getDatasetSchema.input.shape.column_offset.description ?? '';
      expect(limitDesc).toContain('column_offset');
      expect(limitDesc).toContain('100');
      expect(offsetDesc).toContain('column_limit');
    });
  });

  describe('input validation — boundary IDs', () => {
    it('accepts all-digit four-by-four ID', () => {
      const input = getDatasetSchema.input.parse({ datasetId: '1234-5678' });
      expect(input.datasetId).toBe('1234-5678');
    });

    it('accepts all-alpha (lowercase) four-by-four ID', () => {
      const input = getDatasetSchema.input.parse({ datasetId: 'abcd-efgh' });
      expect(input.datasetId).toBe('abcd-efgh');
    });

    it('lowercases an ID with uppercase letters before it reaches Socrata', async () => {
      mockGetMetadata.mockResolvedValue({
        name: 'Cased',
        columns: [{ fieldName: 'id', dataType: 'number' }],
      });
      const result = await runToolContract(getDatasetSchema, { datasetId: 'AB12-cd34' });

      expect(result.isError).toBeFalsy();
      expect(mockGetMetadata).toHaveBeenCalledWith('ab12-cd34', expect.anything(), 'data.cdc.gov', {
        includeValues: false,
      });
    });

    it('rejects an ID no case makes valid, keeping the error shape and naming the form', async () => {
      const err = await contractError(getDatasetSchema, { datasetId: 'AB12-cd3' });

      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data.reason).toBe('invalid_arguments');
      expect(err.message).toContain('datasetId: Expected a four-by-four ID such as "bi63-dtpu".');
      expect(err.data.issues).toEqual([
        expect.objectContaining({
          code: 'invalid_format',
          path: ['datasetId'],
          pattern: '/^[a-z0-9]{4}-[a-z0-9]{4}$/',
        }),
      ]);
    });

    it('rejects ID that is only 7 chars (too short)', () => {
      expect(() => getDatasetSchema.input.parse({ datasetId: 'ab12-cd3' })).toThrow();
    });

    it('rejects ID that is 10 chars (too long)', () => {
      expect(() => getDatasetSchema.input.parse({ datasetId: 'ab12-cd345' })).toThrow();
    });
  });

  describe('format — edge cases', () => {
    it('renders dash when rowCount is omitted', () => {
      const meta: DatasetMetadata = { name: 'No Count', columns: [] };
      const blocks = getDatasetSchema.format!(meta);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('**Rows:** —');
    });

    it('renders dash when updatedAt is omitted', () => {
      const meta: DatasetMetadata = { name: 'No Date', columns: [] };
      const blocks = getDatasetSchema.format!(meta);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('**Updated:** —');
    });

    it('renders description when present', () => {
      const meta: DatasetMetadata = {
        name: 'Described',
        description: 'This is a detailed description.',
        columns: [],
      };
      const blocks = getDatasetSchema.format!(meta);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('This is a detailed description.');
    });

    it('renders large row count with locale formatting', () => {
      const meta: DatasetMetadata = {
        name: 'Big Dataset',
        rowCount: 1234567,
        columns: [],
      };
      const blocks = getDatasetSchema.format!(meta);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('1,234,567');
    });

    it('renders many columns correctly', () => {
      const columns = Array.from({ length: 20 }, (_, i) => ({
        fieldName: `col_${i}`,
        dataType: 'text',
        description: `Column ${i}`,
      }));
      const meta: DatasetMetadata = { name: 'Wide Dataset', columns };
      const blocks = getDatasetSchema.format!(meta);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('`col_0`');
      expect(text).toContain('`col_19`');
    });
  });

  describe('handler — service error re-throw with recovery', () => {
    it('re-throws McpError through ctx.fail with the declared recovery filled', async () => {
      const serviceErr = new McpError(JsonRpcErrorCode.NotFound, 'Dataset not found (404).', {
        reason: 'dataset_not_found',
      });
      mockGetMetadata.mockRejectedValue(serviceErr);

      const err = await contractError(getDatasetSchema, { datasetId: 'ab12-cd34' });
      expect(err.data).toMatchObject({
        reason: 'dataset_not_found',
        recovery: { hint: expect.stringContaining('cdc_discover_datasets') },
      });
    });

    it('re-throws non-McpError errors unchanged', async () => {
      mockGetMetadata.mockRejectedValue(new Error('network failure'));
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });

      await expect(getDatasetSchema.handler(input, ctx)).rejects.toThrow('network failure');
    });

    it.each([
      JsonRpcErrorCode.ServiceUnavailable,
      JsonRpcErrorCode.Timeout,
      JsonRpcErrorCode.InternalError,
    ])(
      'reports every 5xx as the contract ServiceUnavailable, whatever code the status carried (%i)',
      async (serviceCode) => {
        /**
         * No HTTP status classifies as InternalError — that code means this server failed,
         * which a remote status cannot establish. 500 and 501 join 502/503 as
         * ServiceUnavailable, 504 stays Timeout, and InternalError is reachable only when
         * the status is missing. The handler rebuilds from the contract entry, so
         * `upstream_error` lands the whole band on one retryable code whichever of the
         * three the service carried.
         */
        mockGetMetadata.mockRejectedValue(
          new McpError(serviceCode, 'Socrata returned a server error.', {
            reason: 'upstream_error',
          }),
        );
        const ctx = createMockContext({ errors: getDatasetSchema.errors });
        const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });

        const err = (await Promise.resolve(getDatasetSchema.handler(input, ctx)).catch(
          (e: unknown) => e,
        )) as McpError;
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
      },
    );

    it('rethrows an unreasoned service error without leaking the declared-reason list', async () => {
      /**
       * This is the failure the reason ladder is arranged to avoid. A status the service
       * leaves unreasoned must miss the `err.data.reason` dispatch entirely: routing it
       * through `ctx.fail` with a reason no contract declares does not fall back to the
       * thrown code — it returns an InternalError whose data carries every declared reason
       * of this tool straight to the caller.
       */
      const serviceErr = new McpError(JsonRpcErrorCode.Unauthorized, 'Socrata returned 401.', {
        url: 'https://data.cdc.gov/api/views/ab12-cd34.json',
      });
      mockGetMetadata.mockRejectedValue(serviceErr);
      const ctx = createMockContext({ errors: getDatasetSchema.errors });
      const input = getDatasetSchema.input.parse({ datasetId: 'ab12-cd34' });

      const err = (await Promise.resolve(getDatasetSchema.handler(input, ctx)).catch(
        (e: unknown) => e,
      )) as McpError;
      expect(err).toBe(serviceErr);
      expect(err.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(err.code).not.toBe(JsonRpcErrorCode.InternalError);
      expect(err.data).not.toHaveProperty('declaredReasons');
      expect(JSON.stringify(err.data)).not.toContain('not_queryable');
    });

    it('surfaces a service 403 as Forbidden with a recovery that does not promise a retry', async () => {
      /**
       * The catch block dispatches on the reason string alone, so a 403 tagged
       * upstream_error arrived as a retryable ServiceUnavailable telling the caller the
       * portal might be down. A distinct reason keeps the code and the advice honest.
       */
      const serviceErr = new McpError(
        JsonRpcErrorCode.Forbidden,
        'Socrata denied access to this resource (403).',
        { reason: 'access_denied' },
      );
      mockGetMetadata.mockRejectedValue(serviceErr);

      const err = await contractError(getDatasetSchema, { datasetId: '235m-gsry' });
      expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
      expect(err.data.reason).toBe('access_denied');
      expect(err.data.retryable).toBeUndefined();
      expect(err.data.recovery?.hint).toContain('cdc_discover_datasets');
      expect(err.data.recovery?.hint).not.toMatch(/temporarily unavailable|retry after/i);
    });
  });

  describe('format — untrusted column metadata', () => {
    it('keeps one table row per column when a description carries newlines and pipes', () => {
      /**
       * Socrata column descriptions are free text: hn4x-zwk7 ships two whose descriptions
       * end in a literal newline, which terminates the row and drops every column after it
       * into loose prose for content[]-only clients.
       */
      const meta: DatasetMetadata = {
        name: 'Escaping',
        columns: [
          {
            fieldName: 'data_value_type',
            dataType: 'text',
            description: 'Description of type of data e.g. Value, Percentage, Number\n',
          },
          {
            fieldName: 'total',
            dataType: 'text',
            description: 'Total/Overall breakout category\n',
          },
          {
            fieldName: 'range',
            dataType: 'text',
            description: 'Low | High bounds\nsecond line',
          },
          { fieldName: 'data_value', dataType: 'number', description: 'Data value' },
        ],
      };
      const text = (getDatasetSchema.format!(meta)[0] as { type: 'text'; text: string }).text.split(
        '\n',
      );
      const rows = text.filter((l) => l.startsWith('| `'));

      expect(rows).toEqual([
        '| `data_value_type` | text | Description of type of data e.g. Value, Percentage, Number |',
        '| `total` | text | Total/Overall breakout category |',
        '| `range` | text | Low \\| High bounds<br>second line |',
        '| `data_value` | number | Data value |',
      ]);
      // Every rendered row has exactly the three cells the header declares.
      for (const row of rows) {
        expect(row.replaceAll('\\|', '').split('|').filter(Boolean)).toHaveLength(3);
      }
    });

    it('escapes fieldName and dataType, which come from the same upstream payload', () => {
      const meta: DatasetMetadata = {
        name: 'Hostile',
        columns: [{ fieldName: 'a|b', dataType: 'text\nnumber' }],
      };
      const text = (getDatasetSchema.format!(meta)[0] as { type: 'text'; text: string }).text;
      const row = text.split('\n').find((l) => l.startsWith('| `'));
      expect(row).toBe('| `a\\|b` | text number | — |');
    });

    it('renders Display name and Values columns together cleanly and omits Values on an empty window', async () => {
      const meta: DatasetMetadata = {
        name: 'Combined Columns',
        columns: [
          {
            fieldName: 'state',
            name: 'State Name',
            dataType: 'text',
            description: 'Jurisdiction',
            values: ['WA', 'OR'],
            valuesComplete: true,
          },
          {
            fieldName: 'deaths',
            dataType: 'number',
            description: 'Count',
          },
        ],
      };
      const text = (getDatasetSchema.format!(meta)[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('| Column | Display name | Type | Description | Values |');
      expect(text).toContain('| `state` | State Name | text | Jurisdiction | `WA`, `OR` |');
      expect(text).toContain('| `deaths` |  | number | Count | — |');

      // Empty window (column_offset past the end) with include_values: true omits Values column
      mockGetMetadata.mockResolvedValue(meta);
      const pastEnd = await runToolContract(getDatasetSchema, {
        datasetId: 'ab12-cd34',
        include_values: true,
        column_offset: 10,
      });
      expect(contentText(pastEnd)).not.toContain('| Values |');
    });
  });
});
