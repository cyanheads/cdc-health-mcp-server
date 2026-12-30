/**
 * @fileoverview Column values, date ranges, and cache notices through both tool surfaces.
 * @module tests/mcp-server/tools/definitions/schema-values
 */

import { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDatasetSchema } from '@/mcp-server/tools/definitions/get-dataset-schema.tool.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import { contentText } from '../../../helpers/markdown-render.js';

beforeEach(() => {
  initSocrataService();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const datasetId = 'xkkf-xrst';
const domain = 'chronicdata.cdc.gov';
const date = (fieldName: string) => ({
  dataTypeName: 'calendar_date',
  fieldName,
  cachedContents: { largest: '2022-04-20T00:00:00.000' },
});
const list = (fieldName: string, count: unknown, items = ['A'], dataTypeName = 'text') => ({
  fieldName,
  dataTypeName,
  cachedContents: { count, top: items.map((item) => ({ item })) },
});

async function schema(columns: unknown[], response: Response, input: Record<string, unknown> = {}) {
  const urls: URL[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
    const url = new URL(String(request));
    urls.push(url);
    return url.pathname.startsWith('/api/views/')
      ? Response.json({ name: 'Periods', columns })
      : response;
  });
  const pending = runToolContract(getDatasetSchema, {
    datasetId,
    domain,
    include_values: true,
    ...input,
  });
  await vi.advanceTimersByTimeAsync(500);
  const result = await pending;
  expect(urls.map((u) => u.origin + u.pathname)).toEqual([
    'https://chronicdata.cdc.gov/api/views/xkkf-xrst.json',
    'https://chronicdata.cdc.gov/resource/xkkf-xrst.json',
  ]);
  return {
    output: z
      .looseObject({ columns: z.array(z.unknown()), notice: z.string().optional() })
      .parse(result.structuredContent),
    text: contentText(result),
    params: [...urls[1]!.searchParams],
  };
}

it('retains the raw cache cap even if some entries are malformed', async () => {
  const top = [{ item: ' Census ' }, ...Array.from({ length: 19 }, () => ({ item: null }))];
  const { output, text, params } = await schema(
    [{ fieldName: 'state', dataTypeName: 'text', cachedContents: { count: '0', top } }],
    Response.json([{ count: 0 }]),
  );
  expect(params).toEqual([['$select', 'count(*)']]);
  expect(output).toMatchObject({
    rowCount: 0,
    columns: [{ values: [' Census '], valuesComplete: false }],
  });
  expect(output).not.toHaveProperty('notice');
  expect(text).toContain('`" Census "`, …');
});

it('preserves the bare count and no value fields by default', async () => {
  const { output, text, params } = await schema(
    [date('day'), list('year', 1, ['2020'], 'number')],
    Response.json([{ count: '1' }]),
    { include_values: false },
  );
  expect(params).toEqual([['$select', 'count(*)']]);
  expect(output).toMatchObject({ rowCount: 1, rowCountSource: 'live' });
  expect(output?.columns).toEqual([
    { fieldName: 'day', dataType: 'calendar_date' },
    { fieldName: 'year', dataType: 'number' },
  ]);
  expect(text).not.toContain('| Values |');
});

it('names mismatched and unknown counts separately on the selected page', async () => {
  const numbers = ['3.00', '-2.5', ...Array.from({ length: 18 }, (_, i) => String(i + 5))];
  const { output, text, params } = await schema(
    [
      list('off_page', 1),
      list('year', 44550, ['2022', '2021']),
      list('rate', '0', numbers, 'number'),
      list('missing', false),
      list('month', undefined, ['09', '11'], 'number'),
      list('match', '56700'),
      list('absent', 8, []),
      date('elsewhere'),
    ],
    Response.json([{ count: '56700' }]),
    { column_offset: 1, column_limit: 6 },
  );
  expect(params).toEqual([['$select', 'count(*)']]);
  expect(output).toMatchObject({ rowCount: 56700, nextOffset: 7, totalCount: 8 });
  for (const surface of [output?.notice, text]) {
    expect(surface).toContain('column_offset=7');
    expect(surface).toContain('Cached and live row counts differ for year, rate.');
    expect(surface).toContain('Cannot compare row counts for missing, month.');
    expect(surface).toContain('GROUP BY');
    expect(surface).toContain('cdc_query_dataset');
    expect(surface).not.toContain('44550');
  }
  expect(output?.notice).not.toMatch(/off_page|absent|match|elsewhere/);
  expect(output?.columns).toEqual(
    expect.arrayContaining([
      { fieldName: 'rate', dataType: 'number', values: numbers, valuesComplete: false },
      { fieldName: 'month', dataType: 'number', values: ['09', '11'], valuesComplete: true },
    ]),
  );
  expect(text).toContain('`3.00`, `-2.5`');
  expect(text).toContain('`22`, …');
  expect(text).toContain('`09`, `11`');
});

const min = '2020-01-31T00:00:00.000';
const max = '2026-03-31T00:00:00.000';
it('reads one ungrouped aggregate by alias on a date-only page, preserving partial and omitted bounds', async () => {
  const { output, text, params } = await schema(
    [date('off_page'), date('end'), date('as_of'), date('since'), date('empty'), list('hidden', 1)],
    Response.json([
      { hi1: max, lo2: min, lo0: min, n: '235800', hi0: max, hi2: null, lo3: ' ', hi3: false },
    ]),
    { column_offset: 1, column_limit: 4 },
  );
  expect(params).toEqual([
    [
      '$select',
      'count(*) as n,min(`end`) as lo0,max(`end`) as hi0,min(`as_of`) as lo1,max(`as_of`) as hi1,min(`since`) as lo2,max(`since`) as hi2,min(`empty`) as lo3,max(`empty`) as hi3',
    ],
  ]);
  expect(output).toMatchObject({ rowCount: 235800, rowCountSource: 'live', nextOffset: 5 });
  expect(output?.columns).toEqual([
    { fieldName: 'end', dataType: 'calendar_date', min, max },
    { fieldName: 'as_of', dataType: 'calendar_date', max },
    { fieldName: 'since', dataType: 'calendar_date', min },
    { fieldName: 'empty', dataType: 'calendar_date' },
  ]);
  expect(text).toContain('| Values |');
  expect(text).toContain(`${min} – ${max}`);
  expect(text).toContain(`max ${max}`);
  expect(text).toContain(`min ${min}`);
  expect(text).not.toContain('2022-04-20');
  expect(text).not.toContain('GROUP BY');
});

it.each([[], [{}], [{ lo0: '1', n: false }]].map((rows) => ({ rows })))(
  'never reads a date alias as a count ($rows)',
  async ({ rows }) => {
    const { output, text } = await schema([date('day')], Response.json(rows));
    expect(output).not.toHaveProperty('rowCount');
    expect(output).not.toHaveProperty('rowCountSource');
    expect(output?.notice).toContain('Live row count');
    expect(text).toContain('Live row count');
  },
);

it('keeps an all-null date column without inventing a failed read or cached date', async () => {
  const { output, text } = await schema([date('day')], Response.json([{ n: '0' }]));
  expect(output).toEqual({
    name: 'Periods',
    columns: [{ fieldName: 'day', dataType: 'calendar_date' }],
    rowCount: 0,
    rowCountSource: 'live',
    totalCount: 1,
  });
  expect(text).not.toContain('| Values |');
  expect(text).not.toContain('unavailable');
  expect(text).not.toContain('2022-04-20');
});

it('discloses a failed aggregate with cached fallback and pagination on both surfaces', async () => {
  const { output, text } = await schema(
    [list('state', '12'), date('day'), list('hidden', 99)],
    new Response('', { status: 503 }),
    { column_limit: 2 },
  );
  expect(output).toMatchObject({ rowCount: 12, rowCountSource: 'cached', nextOffset: 2 });
  for (const surface of [output?.notice, text]) {
    expect(surface).toContain('column_offset=2');
    expect(surface).toContain('Cannot compare row counts for state.');
    expect(surface).toContain('Live row count and date bounds were unavailable');
    expect(surface).not.toContain('hidden');
    expect(surface).not.toContain('2022-04-20');
  }
});

it('does not request off-page dates or warn about off-page lists past the end', async () => {
  const { output, text, params } = await schema(
    [date('day'), list('state', 1)],
    Response.json([{ count: 5 }]),
    { column_offset: 2 },
  );
  expect(params).toEqual([['$select', 'count(*)']]);
  expect(output?.columns).toEqual([]);
  expect(text).toContain('past the end');
  expect(text).not.toContain('GROUP BY');
});
