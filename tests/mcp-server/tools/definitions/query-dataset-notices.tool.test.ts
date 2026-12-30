/**
 * @fileoverview Query guidance through the tool contract and the real Socrata client.
 * @module tests/mcp-server/tools/definitions/query-dataset-notices
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { inspectQuery } from '@/mcp-server/tools/definitions/soql-guidance.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import { expectLinearCost, fill } from '../../../helpers/cpu-cost.js';
import { contentText, readBack, renderMarkdown } from '../../../helpers/markdown-render.js';

beforeEach(() => {
  initSocrataService();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const datasetId = 'akvg-8vrb';
const where = "state_territory='UT'";

function serve(...pages: unknown[]) {
  const requests: URL[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    requests.push(new URL(String(url)));
    return Response.json(pages.shift());
  });
  return requests;
}

it('keeps the caller order, page size and sparse first-seen column union when overfetching', async () => {
  const requests = serve([
    { county: 'A' },
    { county: 'B', Deaths: '8' },
    { county: 'C', Deaths: '4' },
  ]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    select: 'county, deaths as Deaths',
    order: 'Deaths DESC, :id',
    limit: 2,
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.searchParams.get('$order')).toBe('Deaths DESC, :id');
  expect(requests[0]?.searchParams.get('$limit')).toBe('3');
  expect(result.structuredContent).toMatchObject({
    rows: [{ county: 'A' }, { county: 'B', Deaths: '8' }],
    rowCount: 2,
    truncated: true,
    nextOffset: 2,
    notice: expect.stringContaining(
      'Call again with offset=2 and the same order="Deaths DESC, :id"',
    ),
  });
  expect(contentText(result)).toContain('| county | Deaths |');
  expectBoth(result, 'Deaths DESC NULL LAST, :id');
  expect(notice(result)).not.toContain('absent throughout');
});

function notice(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { notice?: string }).notice;
}

function expectBoth(result: Awaited<ReturnType<typeof runToolContract>>, expected: string) {
  expect(notice(result)).toContain(expected);
  expect(readBack(renderMarkdown(contentText(result)))).toContain(expected);
}

it.each([
  [
    'distinct "x, fake as blank, y" as Label, deaths as Deaths',
    'Deaths DESC',
    'Deaths DESC, Label',
  ],
  [
    'distinct "x\\", fake as blank, y" as Label, deaths as Deaths',
    'deaths DESC',
    'deaths DESC, Label',
  ],
  [
    "distinct 'x'', fake as blank, y' as Label, deaths as Deaths",
    'deaths DESC',
    'deaths DESC, Label',
  ],
])('keeps the only missing DISTINCT tie breaker for %s', async (select, order, suggestion) => {
  serve([{ Label: 'a' }, { Label: 'b' }]);
  const result = await runToolContract(queryDataset, { datasetId, select, order, limit: 1 });
  expectBoth(result, `order="${suggestion}"`);
  expectBoth(result, suggestion.replace('DESC', 'DESC NULL LAST'));
  expectBoth(result, 'absent throughout this page: Deaths');
});

it.each([
  ['count(*)', { count: '0' }],
  ['(count(*)) as n, 5 as f', { n: '0', f: '5' }],
  ['/*start*/((count(/* comment */ *))) as n, 5 as f', { n: '0', f: '5' }],
  ['-- header\n((count(*))), 5 as f', { count: '0', f: '5' }],
  ['count(*), 2 as x', { count: '0', x: '2' }],
  ['COUNT ( * ) as `N`, "other" as Label', { N: 0, Label: 'other' }],
  ['count(*) as n, sum(x) as total', { n: '0' }],
])('uses %s without a probe', async (select, row) => {
  const requests = serve([row]);
  const result = await runToolContract(queryDataset, { datasetId, select, where, limit: 1 });
  expect(requests).toHaveLength(1);
  expectBoth(result, 'No rows matched the query.');
  expectBoth(result, "upper(state_territory)='UT'");
  expect(notice(result)).not.toContain('absent throughout');
  expect(result.structuredContent).toMatchObject({ rows: [row], rowCount: 1 });
});

it('checks metadata before a filtered count and gives neutral fieldless guidance', async () => {
  const requests = serve(
    [{}],
    { name: 'Real', columns: [{ fieldName: 'population_served', dataTypeName: 'number' }] },
    [{ count: '0' }],
  );
  const result = await runToolContract(queryDataset, {
    datasetId,
    where,
    domain: 'chronicdata.cdc.gov',
    select: 'sum(population_served) as p',
    search: 'water',
    having: 'count(*)=0',
    order: 'p desc',
  });
  expect(requests.map((url) => url.pathname)).toEqual([
    '/resource/akvg-8vrb.json',
    '/api/views/akvg-8vrb.json',
    '/resource/akvg-8vrb.json',
  ]);
  expect(requests[2]?.hostname).toBe('chronicdata.cdc.gov');
  expect(Object.fromEntries(requests[2]!.searchParams)).toEqual({
    $select: 'count(*)',
    $where: where,
    $q: 'water',
  });
  expectBoth(result, 'No rows matched the query.');
  expectBoth(result, 'no fields');
  expect(contentText(result)).not.toMatch(/matched row|rows matched,|NULL LAST|absent throughout/);
});

it('does not infer input matches from an aggregate at offset zero', async () => {
  const requests = serve([], [{ n: '0' }]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    where,
    select: 'count(*) as n',
    offset: 1,
  });
  expectBoth(result, 'past the end');
  expect(contentText(result)).not.toContain('so it matched');
  expect(requests).toHaveLength(2);
});

it.each([{ count: '37' }, { count: '0' }, { count: false }, { count: null }])(
  'checks zero sums independently with %j',
  async (count) => {
    const requests = serve([{ p: '0' }], [count]);
    const result = await runToolContract(queryDataset, { datasetId, select: 'sum(x) as p', where });
    expect(requests).toHaveLength(2);
    if (count?.count === '0') expectBoth(result, 'No rows matched');
    else if (count?.count === '37') expect(notice(result)).toBeUndefined();
    else expectBoth(result, 'could not verify');
  },
);

it.each([
  ['*', 'deaths DESC', 'deaths DESC NULL LAST, :id'],
  ['county, deaths as D', 'DEATHS desc, county', 'DEATHS desc NULL LAST, county, :id'],
  ['county, `deaths` as `D`', '`d` DESC, :id', '`d` DESC NULL LAST, :id'],
  ['county, :updated_at', ':updated_at DESC', ':updated_at DESC NULL LAST, :id'],
])('ranks projected keys under %s without changing the order', async (select, order, expected) => {
  const requests = serve([{ county: 'A' }]);
  const result = await runToolContract(queryDataset, { datasetId, select, order });
  expectBoth(result, expected);
  expect(requests[0]?.searchParams.get('$order')).toEqual(order);
  expect(requests).toHaveLength(1);
});

it('preserves comment-like literal text and multiplication in a DISTINCT order', async () => {
  const select = "distinct county, deaths * 2, 'a''--b/*c*/' as label";
  const order = "county DESC, 'a''--b/*c*/'";
  const requests = serve([
    { county: 'A', label: 'x' },
    { county: 'B', label: 'x' },
  ]);
  const result = await runToolContract(queryDataset, { datasetId, select, order, limit: 1 });
  expectBoth(result, `order="${order}, deaths * 2"`);
  expect(requests[0]?.searchParams.get('$select')).toBe(select);
  expect(requests[0]?.searchParams.get('$order')).toBe(order);
});

it.each([
  'distinct *',
  'distinct *, deaths as d',
  'distinct :*, *',
  'distinct :*, deaths',
  '/* start */distinct/* mid */ *',
  '-- lead\ndistinct * (except label, state)',
])('avoids wildcard tie breakers in %s', async (select) => {
  const requests = serve([{ county: 'A' }, { county: 'B' }]);
  const order = 'deaths DESC, county';
  const result = await runToolContract(queryDataset, { datasetId, select, order, limit: 1 });
  expectBoth(result, 'explicitly');
  expectBoth(result, 'order="deaths DESC NULL LAST, county"');
  expect(notice(result)).not.toMatch(/\*|:id|without skipping/);
  expect(requests[0]?.searchParams.get('$select')).toBe(select);
  expect(result.structuredContent).toMatchObject({
    nextOffset: 1,
    effectiveQuery: expect.stringContaining(select),
  });
});

it.each([
  ['deaths as d, county', 'd DESC -- order', 'd DESC NULL LAST, :id'],
  ['deaths as d, county', '(d) DESC', '(d) DESC NULL LAST, :id'],
  [
    '((deaths)) as d, county',
    '((deaths)) DESC, (county) /* trailing */',
    '((deaths)) DESC NULL LAST, (county), :id',
  ],
  [
    '/*top*/distinct ((deaths)) as d, county -- skip',
    '((d)) DESC /*note*/',
    '((d)) DESC NULL LAST, county',
  ],
  [
    'deaths as d, county',
    "d DESC --tail\n, case(county='--',1,true,2) /*end*/",
    "d DESC NULL LAST, case(county='--',1,true,2), :id",
  ],
])('cleans proposed orders only for %s / %s', async (select, order, expected) => {
  const requests = serve([{ county: 'A' }, { county: 'B' }]);
  const result = await runToolContract(queryDataset, { datasetId, select, order, limit: 1 });
  expectBoth(result, `order="${expected}"`);
  expectBoth(result, `order="${expected.replace(' NULL LAST', '')}"`);
  expect(notice(result)).not.toMatch(/-- (order|skip)|--tail|\/\*/);
  expect(requests[0]?.searchParams.get('$order')).toBe(order);
  expect(result.structuredContent).toMatchObject({
    effectiveQuery: expect.stringContaining(order),
  });
});

it.each(['distinct * (except deaths)', 'distinct :*', '((deaths)), county'])(
  'avoids inferring excluded or generated keys in %s',
  async (select) => {
    serve([{ county: 'A', deaths_1: '7' }]);
    const result = await runToolContract(queryDataset, {
      datasetId,
      select,
      order: '(deaths) DESC',
    });
    expect(notice(result)).toBeUndefined();
  },
);

it('keeps grouped tie breakers on the optional ranking restart', async () => {
  serve([{ county: 'A' }, { county: 'B' }]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    select: 'county, sum(x) as Deaths, sum(y) as _other_',
    group: 'state, county',
    order: 'deaths DESC, county',
    limit: 1,
  });
  expectBoth(result, 'absent throughout this page: Deaths, _other_');
  expectBoth(result, 'order="deaths DESC NULL LAST, county, state"');
  expectBoth(result, 'order="deaths DESC, county, state"');
  expect(contentText(result)).not.toContain(':id');
});

it.each([
  ['county', 'x DESC'],
  ['county, x', 'x ASC'],
  ['*', ':id DESC'],
  ['county,x', 'x desc nulls first'],
  ['county,x', 'x DESC NULL LAST'],
  ['county,x', 'county, x desc'],
  ['county,sum(x)', 'sum(x) DESC'],
  ['county, upper(x)', 'upper_x DESC'],
  ['county, X', 'X DESC'],
])('avoids an unsupported ranking for %s under %s', async (select, order) => {
  serve([order === 'X DESC' ? { county: 'A', x: '3' } : { county: 'A' }]);
  const result = await runToolContract(queryDataset, { datasetId, select, order });
  expect(notice(result) ?? '').not.toContain('restart');
  expect(contentText(result)).not.toContain('restart');
});

it.each([
  ["'count(*) as n' as n", '0'],
  ['"count(*)" as n', '0'],
  ['0 /*count(*)*/ as n', '0'],
  ['count(*) over() as n', '0'],
  ['(count(*))-(count(*)) as n', '9'],
  ['count(*) as n', false],
  ['count(*) as n', ''],
  ['avg(x) as n', '21'],
  ['sum(x) as n', '0.000001'],
])('avoids checks on %s with %j', async (select, n) => {
  const requests = serve([{ n }]);
  const result = await runToolContract(queryDataset, { datasetId, where, select });
  expect(notice(result)).toBeUndefined();
  expect(requests).toHaveLength(1);
});

it.each([
  { where, group: 'x' },
  { where: '  ', search: ' ' },
  { where, offset: 1 },
])('does not check filtered aggregates for %j', async (options) => {
  const requests = serve([{ n: '0' }]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    select: 'count(x) as n',
    ...options,
  });
  expect(notice(result)).toBeUndefined();
  expect(requests).toHaveLength(1);
});

it('avoids treating a literal alias collision as an unaliased count', async () => {
  const requests = serve([{ count: '0', count_1: '45' }]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    where,
    select: 'count(*), 0 as count',
  });
  expect(notice(result)).toBeUndefined();
  expect(requests).toHaveLength(1);
});

it.each([
  'count(x)',
  'count(distinct x)',
  'count(*) filter(where false)',
  'coalesce(sum(nullif(x,x)),0)',
])('checks %s under a search without where', async (expr) => {
  const requests = serve([{ n: '0' }], [{ count: '3' }]);
  const result = await runToolContract(queryDataset, {
    datasetId,
    select: `${expr} as n`,
    search: 'water',
  });
  expect(requests).toHaveLength(2);
  expect(requests[1]?.searchParams.get('$q')).toBe('water');
  expect(notice(result)).toBeUndefined();
});

it('keeps a failed count probe distinct from no matches', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([{ n: '0.00' }]))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const result = await runToolContract(queryDataset, { datasetId, where, select: 'sum(x) as n' });
  expectBoth(result, 'could not verify');
  expect(contentText(result)).not.toContain('No rows matched');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('propagates caller cancellation during the filtered count', async () => {
  const controller = new AbortController();
  const reason = new Error('cancel');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([{ n: '0' }]))
    .mockImplementationOnce(async (_url, init) => {
      controller.abort(reason);
      init?.signal?.throwIfAborted();
      return Response.json([{ count: '0' }]);
    });
  const ctx = createMockContext({ errors: queryDataset.errors, signal: controller.signal });
  await expect(
    queryDataset.handler(
      queryDataset.input.parse({ datasetId, where, select: 'count(x) as n' }),
      ctx,
    ),
  ).rejects.toBe(reason);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  'avg',
  'median',
  'count',
  'count_distinct',
  'max',
  'min',
  'sum',
  'stddev_samp',
  'stddev_pop',
  'extent',
  'spatial_union',
  'regr_slope',
  'regr_intercept',
  'regr_r2',
  'bool_and',
  'bool_or',
])('recognizes SoQL aggregate %s in a nested expression', (name) => {
  const args = name.startsWith('regr_') ? 'x,y' : 'x';
  expect(inspectQuery({ datasetId, select: `coalesce(${name}(${args}),0) as n` }).aggregate).toBe(
    true,
  );
});
it('distinguishes the scalar spatial_union overload', () => {
  expect(inspectQuery({ datasetId, select: 'spatial_union(a,b)' }).aggregate).toBe(false);
});

it.each([
  ['nested calls', (n: number) => fill('f(', n) + ')'.repeat(n / 2)],
  ['unterminated literal', (n: number) => `"${fill('\\\\', n)}`],
  ['repeated apostrophes', (n: number) => fill("''", n)],
  ['unclosed identifier', (n: number) => `\`${fill('x', n)}`],
  ['repeated comments', (n: number) => fill('/*x*/', n)],
  ['line comments', (n: number) => fill('--x\ny', n)],
  ['nested wrappers', (n: number) => `${'('.repeat(n / 2)}count(*)${')'.repeat(n / 2)}`],
  ['long word', (n: number) => `${fill('0', n)}x`],
  ['trailing newline', (n: number) => `${fill('x', n)}\ny`],
  ['line breaks', (n: number) => fill('  \r\n', n)],
])('scans %s in linear CPU time', { timeout: 0 }, (_label, build) => {
  expectLinearCost(build, (value) => inspectQuery({ datasetId, select: value, order: value }));
});
