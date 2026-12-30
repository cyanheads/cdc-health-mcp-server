/**
 * @fileoverview Tool to fetch the full column schema for a CDC dataset.
 * @module mcp-server/tools/definitions/get-dataset-schema
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { blankAsUndefined } from '@/mcp-server/schemas/blank-as-unset.js';
import { datasetIdSchema } from '@/mcp-server/schemas/dataset-id.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';
import {
  CDC_SOCRATA_DOMAINS,
  type DatasetMetadata,
  REQUEST_TIMEOUT_TEXT,
} from '@/services/socrata/types.js';
import {
  escapeMarkdownText,
  escapeTableCell,
  formatMultilineTableCell,
  formatTableValueCodeSpan,
  markdownBlockquote,
  markdownCodeSpan,
  markdownTableCodeSpan,
} from '@/utils/markdown.js';
import { nonQueryableFailure } from '@/utils/non-queryable-asset.js';
import {
  DATASET_DESCRIPTION_CAP,
  DATASET_DESCRIPTION_CAP_TEXT,
  truncatePlainText,
} from '@/utils/text.js';

/**
 * At 100 columns most datasets arrive whole, while wide schemas take several pages.
 * Descriptions carry the field semantics needed to write a correct query, so the count of columns returned is the knob —
 * never their content. `column_limit` has no ceiling: it slices a schema already fetched
 * whole, so the full schema is the most any call can return.
 */
const DEFAULT_COLUMN_LIMIT = 100;

export const getDatasetSchema = tool('cdc_get_dataset_schema', {
  description: `Get a CDC dataset's SoQL fields, display labels, types, descriptions, row count and last update. Filters identify their parent dataset. Publisher metadata includes coverage, update frequency, citation, footnotes, license and attribution when available. Pass include_values: true for cached text and number values and live date ranges. A chart or map's error names its parent dataset. A file's error supplies its download URL and any recorded name and size. The first 100 columns are returned by default. Continue with column_offset. For a dataset description beyond ${DATASET_DESCRIPTION_CAP_TEXT} characters, pass full_description: true. Get dataset IDs from cdc_discover_datasets.`,
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset ID does not exist or has been retired.',
      recovery:
        'Search again with cdc_discover_datasets to find a current ID for the topic of interest.',
    },
    {
      reason: 'not_queryable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The ID names a catalog asset with no columns — a chart, map, story, file, or external link rather than a tabular dataset.',
      recovery:
        'Pick an ID from cdc_discover_datasets whose columnCount is above zero; those are the entries cdc_query_dataset can read.',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Socrata returned 403 — the asset is not readable through this endpoint or access is restricted.',
      recovery:
        'Choose a different dataset ID from cdc_discover_datasets; repeating this request returns the same refusal.',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Socrata rejected the metadata request with a 400.',
      recovery:
        'Read the returned message for the rejected part, then re-fetch the ID from cdc_discover_datasets and retry.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Socrata API returns 429 Too Many Requests.',
      retryable: true,
      recovery: 'Retry after a brief delay; the request was rate-limited.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: `Socrata metadata API returned a 5xx server error, could not be reached, did not finish answering within ${REQUEST_TIMEOUT_TEXT}, or answered with a body that is not the JSON it serves.`,
      retryable: true,
      recovery: 'Retry after a brief delay; the Socrata portal may be temporarily unavailable.',
    },
  ],

  input: z.object({
    domain: blankAsUndefined(z.enum(CDC_SOCRATA_DOMAINS).default('data.cdc.gov')).describe(
      'CDC Socrata host to fetch the dataset from. "data.cdc.gov" (default) and "chronicdata.cdc.gov" front the same catalog, so a four-by-four ID resolves on either and the default works whichever host the dataset was found on.',
    ),
    datasetId: datasetIdSchema('cdc_get_dataset_schema').describe(
      'Four-by-four dataset identifier (e.g., "bi63-dtpu"). Obtain from cdc_discover_datasets.',
    ),
    column_limit: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_COLUMN_LIMIT)
      .describe(
        `Columns to return in this call (default ${DEFAULT_COLUMN_LIMIT}). Every dataset under the default arrives whole; past it the response reports totalCount and a nextOffset to pass back as column_offset. Raise this to pull a wide schema in one call — a value at or above the column count returns every column.`,
      ),
    column_offset: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .default(0)
      .describe(
        'Index of the first column to return, for continuing past a previous call (default 0). Columns keep the order the dataset declares, so column_offset plus column_limit walks the schema without gaps or repeats. An offset at or past the column count returns an empty window rather than an error.',
      ),
    full_description: z
      .boolean()
      .default(false)
      .describe(
        `Return the dataset description whole (default false). By default a description longer than ${DATASET_DESCRIPTION_CAP_TEXT} characters is cut there, and the response sets descriptionTruncated and descriptionLength. Column descriptions are never shortened either way.`,
      ),
    include_values: z
      .boolean()
      .default(false)
      .describe(
        'Include cached text and number values and live calendar_date bounds on this page (default false). Even matching row counts cannot establish freshness. For current values or absent lists, run a GROUP BY query via cdc_query_dataset.',
      ),
  }),

  output: z.object({
    name: z
      .string()
      .describe(
        'Dataset display name from the catalog (e.g., "Provisional COVID-19 Deaths by Sex and Age").',
      ),
    description: z
      .string()
      .optional()
      .describe(
        `Dataset description when provided, as plain text — markup stripped and entity references decoded. Capped at ${DATASET_DESCRIPTION_CAP_TEXT} characters by default and ending in "…" when cut, with descriptionTruncated and descriptionLength set.`,
      ),
    descriptionTruncated: z
      .boolean()
      .optional()
      .describe(
        `True when description was cut at the ${DATASET_DESCRIPTION_CAP_TEXT}-character cap. Absent means description is the whole text.`,
      ),
    descriptionLength: z
      .number()
      .optional()
      .describe('Character count of the whole description, present only when description was cut.'),
    rowCount: z
      .number()
      .optional()
      .describe(
        'Total rows in the dataset; omitted when neither a live nor a cached figure is available. Read rowCountSource before sizing a pagination walk against it — the cached figure can understate an actively-updated dataset by a third or more.',
      ),
    rowCountSource: z
      .enum(['live', 'cached'])
      .optional()
      .describe(
        'Provenance of rowCount. "live" is a count(*) run against the dataset for this call. "cached" is the figure Socrata stored when it last built its column cache, returned when the count request did not succeed; Socrata does not refresh it as rows land. Absent exactly when rowCount is absent.',
      ),
    updatedAt: z.string().optional().describe('Last data update timestamp when provided.'),
    parentId: z
      .string()
      .optional()
      .describe(
        'Four-by-four ID of the dataset this asset is a view of — set on a filter, naming the dataset it was derived from. Absent on a dataset in its own right.',
      ),
    temporalCoverage: z
      .string()
      .optional()
      .describe(
        'Period the data covers — publisher-written text in no fixed format, relayed as written ("2015-01-01/2026-05-31", "1999/2018", "2019/present", "N/A"). Absent when the publisher recorded none.',
      ),
    updateFrequency: z
      .string()
      .optional()
      .describe(
        'How often the publisher updates the dataset — publisher-written text in no fixed format ("R/P1M", "Weekly", "irregular", "No longer updated (dataset archived)"). Absent when the publisher recorded none; updatedAt is when the data last changed, which alone does not tell a monthly series from a closed one.',
      ),
    geographicCoverage: z
      .string()
      .optional()
      .describe(
        'Area the data covers — publisher-written text in no fixed format ("United States", "50 states and District of Columbia"). Absent when the publisher recorded none.',
      ),
    citation: z
      .string()
      .optional()
      .describe(
        'How the publisher asks the dataset to be cited — publisher-written text in no fixed format, placeholders such as "[Last accessed date]" included. Absent when the publisher recorded none.',
      ),
    footnotes: z
      .string()
      .optional()
      .describe(
        'Dataset footnotes explaining symbols or caveats in data rows — publisher-written text in no fixed format, sometimes a URL to a footnote lookup dataset. Absent when the publisher recorded none.',
      ),
    license: z
      .string()
      .optional()
      .describe(
        'Name of the license the dataset is published under — publisher-written text in no fixed format ("Public Domain U.S. Government", "Open Data Commons Attribution License"). Absent when the publisher named none.',
      ),
    attribution: z
      .string()
      .optional()
      .describe(
        'The office the publisher credits for the dataset — publisher-written text in no fixed format ("National Center for Health Statistics"). Absent when the publisher recorded none.',
      ),
    columns: z
      .array(
        z
          .object({
            fieldName: z.string().describe('Column field name (use in SoQL queries).'),
            name: z.string().optional().describe('Display label supplied by the publisher.'),
            dataType: z.string().describe('Column data type (text, number, calendar_date, etc.).'),
            description: z.string().optional().describe('Column description when provided.'),
            min: z
              .string()
              .optional()
              .describe(
                'Earliest live calendar_date timestamp, when available with include_values.',
              ),
            max: z
              .string()
              .optional()
              .describe('Latest live calendar_date timestamp, when available with include_values.'),
            values: z
              .array(z.string())
              .optional()
              .describe(
                'Cached text or number values as stored strings, most frequent first (up to 20). Present with include_values when available.',
              ),
            valuesComplete: z
              .boolean()
              .optional()
              .describe(
                'Present only with values. True for a cached list shorter than 20 entries. False at the cap. The cache can lag live rows. Use GROUP BY in cdc_query_dataset for current values.',
              ),
          })
          .describe('A single column in the dataset schema.'),
      )
      .describe(
        'The requested window of dataset columns, with full types and descriptions. Bounded by column_limit/column_offset; the enrichment fields say how the window sits in the whole schema.',
      ),
  }),

  // Agent-facing window context: the dataset's true column total, whether this response is
  // a subset of it, and where to resume. Reaches structuredContent AND content[]
  // automatically — no format() entry needed or allowed.
  enrichment: {
    totalCount: z
      .number()
      .describe('Total columns in the dataset schema, before column_limit/column_offset.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when the returned columns are a subset of the schema. Absent means every column of the dataset is in this response.',
      ),
    shown: z.number().optional().describe('Number of columns returned in this response.'),
    cap: z.number().optional().describe('The column_limit that bounded this response.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Value to pass as column_offset on the next call to continue after the last column returned. Present only when columns remain beyond this window.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Column paging guidance, unavailable live reads and cached lists whose row counts differ from the live total or cannot be compared.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: markdownBlockquote },
  },

  async handler(input, ctx) {
    const service = getSocrataService();
    let metadata: DatasetMetadata;
    try {
      metadata = await service.getMetadata(input.datasetId, ctx.signal, input.domain, {
        includeValues: input.include_values,
        ...(input.include_values && {
          columnOffset: input.column_offset,
          columnLimit: input.column_limit,
        }),
      });
    } catch (err) {
      if (err instanceof McpError && typeof err.data?.reason === 'string') {
        const reason = err.data.reason as Parameters<typeof ctx.fail>[0];
        throw ctx.fail(reason, err.message);
      }
      throw err;
    }

    /**
     * The metadata endpoint answers 200 for every catalog asset, including charts, maps,
     * stories, files, and external links. Those come back with an empty `columns` array —
     * the one signal that lines up with what `/resource/{id}.json` will actually serve.
     * `resource.type` does not: `filter` assets carry real columns and query successfully.
     * A chart or map names the dataset it draws on in the same document, and a file its name,
     * size, and download URL, so the failure can point there at no extra request.
     */
    if (metadata.columns.length === 0) {
      const { message, options } = nonQueryableFailure(
        input.datasetId,
        metadata,
        (parentId) =>
          `Call cdc_get_dataset_schema with datasetId "${parentId}", the dataset this asset is built on, then query that ID with cdc_query_dataset.`,
      );
      throw ctx.fail('not_queryable', message, options);
    }

    const total = metadata.columns.length;
    const page = metadata.columns.slice(
      input.column_offset,
      input.column_offset + input.column_limit,
    );
    const notices: string[] = [];
    const differing: string[] = [];
    const unknown: string[] = [];
    const liveCount = metadata.rowCountSource === 'live' ? metadata.rowCount : undefined;
    const columns = page.map(({ cachedCount, ...column }) => {
      if (column.values) {
        if (cachedCount === undefined || liveCount === undefined) unknown.push(column.fieldName);
        else if (cachedCount !== liveCount) differing.push(column.fieldName);
      }
      return column;
    });
    if (input.include_values && liveCount === undefined) {
      const dates = columns.filter((c) => c.dataType === 'calendar_date');
      notices.push(
        dates.length && dates.every((c) => !c.min && !c.max)
          ? 'Live row count and date bounds were unavailable.'
          : 'Live row count was unavailable.',
      );
    }
    if (differing.length)
      notices.push(`Cached and live row counts differ for ${differing.join(', ')}.`);
    if (unknown.length) notices.push(`Cannot compare row counts for ${unknown.join(', ')}.`);
    if (differing.length || unknown.length)
      notices.push('For current values run a GROUP BY query via cdc_query_dataset.');
    const consumed = input.column_offset + columns.length;

    ctx.enrich.total(total);

    if (columns.length < total) {
      /**
       * `enrich.truncated()` writes `notice` itself and last-wins over any other notice
       * call, so the three window cases compose into the single `guidance` string.
       */
      const guidance =
        input.column_offset >= total
          ? `column_offset ${input.column_offset} is past the end of this schema, which holds ${total} columns. Lower column_offset below ${total} to see columns.`
          : consumed < total
            ? `Showing columns ${input.column_offset + 1}–${consumed} of ${total}. Call again with column_offset=${consumed} for the next window, or raise column_limit to pull more per call.`
            : `Showing columns ${input.column_offset + 1}–${consumed} of ${total} — the end of the schema. The earlier columns are at lower column_offset values.`;
      notices.unshift(guidance);
      ctx.enrich.truncated({
        shown: columns.length,
        cap: input.column_limit,
        guidance: notices.join(' '),
      });
      if (consumed < total) ctx.enrich({ nextOffset: consumed });
    } else if (notices.length) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Schema retrieved', {
      domain: input.domain,
      datasetId: input.datasetId,
      name: metadata.name,
      columnCount: total,
      columnsShown: columns.length,
      columnOffset: input.column_offset,
      rowCount: metadata.rowCount,
      rowCountSource: metadata.rowCountSource,
    });

    const { description } = metadata;
    const cut =
      description && !input.full_description
        ? truncatePlainText(description, DATASET_DESCRIPTION_CAP)
        : description;
    return {
      ...metadata,
      ...(description && cut !== description
        ? { description: cut, descriptionTruncated: true, descriptionLength: description.length }
        : {}),
      columns,
    };
  },

  format: (result) => {
    const lines = [`## ${escapeMarkdownText(result.name, 'heading')}`, ''];
    if (result.description) lines.push(escapeMarkdownText(result.description, 'line'), '');
    if (result.descriptionTruncated && result.descriptionLength !== undefined) {
      lines.push(
        `**Description:** shortened to at most ${DATASET_DESCRIPTION_CAP_TEXT} of its ${result.descriptionLength.toLocaleString('en-US')} characters — call again with full_description: true for the whole text.`,
        '',
      );
    }
    const rows = typeof result.rowCount === 'number' ? result.rowCount.toLocaleString() : '—';
    const provenance =
      result.rowCountSource === 'live'
        ? ' (live count)'
        : result.rowCountSource === 'cached'
          ? " (cached count — a live count was unavailable, and Socrata's cache can lag the dataset)"
          : '';
    lines.push(`**Rows:** ${rows}${provenance} | **Updated:** ${result.updatedAt ?? '—'}`);
    if (result.parentId) {
      lines.push(
        `**View of:** ${markdownCodeSpan(result.parentId)} — the dataset it was derived from`,
      );
    }
    const publisherFields: [string, string | undefined][] = [
      ['Temporal coverage', result.temporalCoverage],
      ['Update frequency', result.updateFrequency],
      ['Geographic coverage', result.geographicCoverage],
      ['Suggested citation', result.citation],
      ['License', result.license],
      ['Attribution', result.attribution],
    ];
    for (const [label, value] of publisherFields) {
      if (value) lines.push(`**${label}:** ${escapeMarkdownText(value)}`);
    }
    if (result.footnotes) {
      lines.push('', '**Footnotes**', '', markdownBlockquote(result.footnotes));
    }
    const hasNames = result.columns.some((column) => column.name !== undefined);
    const hasValues = result.columns.some((column) => column.values || column.min || column.max);
    const nameHeader = hasNames ? ' Display name |' : '';
    const valuesHeader = hasValues ? ' Values |' : '';
    lines.push(
      '',
      `| Column |${nameHeader} Type | Description |${valuesHeader}`,
      `|:-------|${hasNames ? ':-------------|' : ''}:-----|:------------|${hasValues ? ':-------|' : ''}`,
    );

    for (const col of result.columns) {
      const description = formatMultilineTableCell(col.description ?? '') || '—';
      const name = col.name ?? '';
      const label = /[\r\n]/.test(name)
        ? markdownTableCodeSpan(JSON.stringify(name))
        : escapeTableCell(name);
      const values = col.values?.map(formatTableValueCodeSpan) ?? [];
      if (col.valuesComplete === false) values.push('…');
      if (col.min && col.max)
        values.push(`${escapeTableCell(col.min)} – ${escapeTableCell(col.max)}`);
      else if (col.min) values.push(`min ${escapeTableCell(col.min)}`);
      else if (col.max) values.push(`max ${escapeTableCell(col.max)}`);
      const valuesCell = values.join(', ') || '—';
      lines.push(
        `| ${markdownTableCodeSpan(col.fieldName)} |${hasNames ? ` ${label} |` : ''} ${escapeTableCell(col.dataType)} | ${description} |${hasValues ? ` ${valuesCell} |` : ''}`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
