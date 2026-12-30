/**
 * @fileoverview Count reads through the metadata and filtered SODA request paths.
 * @module tests/services/socrata/row-count
 */

import { afterEach, expect, it, vi } from 'vitest';
import { SocrataService } from '@/services/socrata/socrata-service.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function metadata(count: unknown, live: unknown) {
  vi.useFakeTimers();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    Response.json(
      new URL(String(url)).pathname.startsWith('/api/views/')
        ? {
            name: 'Counts',
            columns: [{ fieldName: 'x', dataTypeName: 'text', cachedContents: { count } }],
          }
        : [{ count_1: live }],
    ),
  );
  const pending = new SocrataService().getMetadata('abcd-1234', undefined, 'data.cdc.gov');
  return vi.advanceTimersByTimeAsync(250).then(() => pending);
}

it('preserves zero from an alternate count alias and from the fallback', async () => {
  await expect(metadata(42, '0')).resolves.toMatchObject({ rowCount: 0, rowCountSource: 'live' });
  await expect(metadata(0, 'bad')).resolves.toMatchObject({
    rowCount: 0,
    rowCountSource: 'cached',
  });
});

it.each(
  [
    '',
    ' ',
    '2\n',
    null,
    false,
    true,
    [],
    [1],
    {},
    '1e3',
    '+2',
    '0x10',
    -1,
    0.5,
    '9007199254740992',
    9007199254740992,
  ].map((value) => ({ value })),
)('omits invalid counts ($value) from both sources', async ({ value }) => {
  const result = await metadata(value, value);
  expect(result).not.toHaveProperty('rowCount');
  expect(result).not.toHaveProperty('rowCountSource');
});

it('counts only the matching rows on the selected host', async () => {
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json([{ count: '9007199254740991' }]));
  const options = {
    datasetId: 'abcd-1234',
    domain: 'chronicdata.cdc.gov',
    search: ' A+B ',
    where: "state='WA'",
    order: 'year',
    limit: 2,
    offset: 99,
  } as const;
  await expect(new SocrataService().countRows(options)).resolves.toBe(Number.MAX_SAFE_INTEGER);
  const url = new URL(String(spy.mock.calls[0]?.[0]));
  expect(url.origin).toBe('https://chronicdata.cdc.gov');
  expect(url.pathname).toBe('/resource/abcd-1234.json');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    $select: 'count(*)',
    $q: ' A+B ',
    $where: "state='WA'",
  });
});

it('surfaces operational failures and sends no blank filters', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 503 }));
  await expect(
    new SocrataService().countRows({ datasetId: 'abcd-1234', search: ' ', where: '\n' }),
  ).rejects.toMatchObject({ data: { reason: 'upstream_error' } });
  expect([...new URL(String(spy.mock.calls[0]?.[0])).searchParams]).toEqual([
    ['$select', 'count(*)'],
  ]);
});

it.each([true, false])(
  'skips all requests on prior cancellation (values %s)',
  async (includeValues) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const reason = new Error('cancelled');
    await expect(
      new SocrataService().getMetadata('abcd-1234', AbortSignal.abort(reason), undefined, {
        includeValues,
      }),
    ).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  },
);

function stalledDates() {
  vi.useFakeTimers();
  const controller = new AbortController();
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({
        name: 'Periods',
        columns: [
          { fieldName: 'day', dataTypeName: 'calendar_date', cachedContents: { count: '10' } },
        ],
      }),
    )
    .mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
  const pending = new SocrataService().getMetadata('abcd-1234', controller.signal, undefined, {
    includeValues: true,
  });
  return { controller, pending, spy };
}

it('allows the full data request deadline for date scans, then falls back without retrying', async () => {
  const { pending, spy } = stalledDates();
  await vi.advanceTimersByTimeAsync(19_000);
  const signal = spy.mock.calls[1]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1_250);
  expect(signal?.aborted).toBe(true);
  await expect(pending).resolves.toMatchObject({ rowCount: 10, rowCountSource: 'cached' });
  expect(spy).toHaveBeenCalledTimes(2);
});

it('propagates caller cancellation during the date read', async () => {
  const { controller, pending, spy } = stalledDates();
  await vi.advanceTimersByTimeAsync(250);
  const reason = new Error('cancel date scan');
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(spy.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
});
