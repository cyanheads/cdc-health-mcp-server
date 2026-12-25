/**
 * @fileoverview cdc_query_wonder run end to end against the real WonderService, with only
 * `fetch` faked: link rendering in both response surfaces, the request lane under concurrent
 * tool calls, captured empty responses that differ in which rows CDC hid, captured responses
 * carrying confidence intervals, captured provisional responses and their reporting-lag
 * notices (a month grouping's partial month among them), and a request that never answers.
 * @module tests/mcp-server/tools/definitions/query-wonder.service-seam
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { queryWonder } from '@/mcp-server/tools/definitions/query-wonder.tool.js';
import { resetObservedFinalVintage, wonderYearSpan } from '@/services/wonder/types.js';
import { initWonderService } from '@/services/wonder/wonder-service.js';
import { contentText } from '../../../helpers/contract-text.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/wonder/${name}`, import.meta.url), 'utf8');

/** A real D158 response (race × age group, cause C00, 2024), captured from WONDER unchanged. */
const D158_RESPONSE = fixture('d158-race-age-c00-2024.response.xml');

const OK_TABLE = `<results><data-table>
  <r><c l="1999"/><c v="2,391,399"/><c v="279,040,168"/><c v="857.0"/><c v="875.6"/></r>
</data-table></results>`;

/** The interval WONDER needs between a response and the next request, written out. */
const MIN_INTERVAL_MS = 16_000;

const CONFIDENCE_LINK =
  '[More information.](https://wonder.cdc.gov/wonder/help/ucd-expanded.html#Confidence-Intervals)';
const PRIVACY_LINK = '[More Information.](https://wonder.cdc.gov/wonder/help/faq.html#Privacy)';

function textOf(blocks: ReturnType<NonNullable<typeof queryWonder.format>>): string {
  return (blocks[0] as { type: 'text'; text: string }).text;
}

describe('cdc_query_wonder over the real service', () => {
  beforeEach(() => {
    initWonderService();
    // Nothing here may reach the live API; each test installs its own fake over this guard.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetObservedFinalVintage();
  });

  it('keeps caveat and message links in structuredContent and in content[]', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(D158_RESPONSE, { status: 200 }));
    const ctx = createMockContext({ errors: queryWonder.errors });
    const input = queryWonder.input.parse({
      database: 'underlying_2018_2024',
      group_by: ['race', 'age_group'],
      cause_icd10: 'C00',
      year_range: { from: 2024, to: 2024 },
    });

    const result = await queryWonder.handler(input, ctx);
    expect(result.rowCount).toBe(4);
    expect(result.caveats).toContain(
      `The method used to calculate 95% confidence intervals is documented here: ${CONFIDENCE_LINK}`,
    );
    expect(result.messages[0]).toBe(
      `Totals are not available for these results due to suppression constraints. ${PRIVACY_LINK}`,
    );

    const text = textOf(queryWonder.format!(result));
    // Rendered as list items, unescaped, so a Markdown client shows a working link.
    expect(text).toContain(
      `- The method used to calculate 95% confidence intervals is documented here: ${CONFIDENCE_LINK}`,
    );
    expect(text).toContain(
      `- Totals are not available for these results due to suppression constraints. ${PRIVACY_LINK}`,
    );
    expect(text).toContain(
      '(https://wonder.cdc.gov/wonder/help/ucd-expanded.html#Assurance%20of%20Confidentiality)',
    );
    expect(text).not.toMatch(/onclick|setfocus|<a\b/);
  });

  it('runs two concurrent tool calls one after another, spaced from the first response', async () => {
    vi.useFakeTimers();
    const RESPONSE_MS = 1_500;
    const requestedAt: number[] = [];
    const respondedAt: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      requestedAt.push(Date.now());
      return new Promise((resolve) => {
        setTimeout(() => {
          respondedAt.push(Date.now());
          resolve(new Response(OK_TABLE, { status: 200 }));
        }, RESPONSE_MS);
      });
    });

    const calls = [
      queryWonder.handler(
        queryWonder.input.parse({ group_by: ['year'] }),
        createMockContext({ errors: queryWonder.errors }),
      ),
      queryWonder.handler(
        queryWonder.input.parse({ group_by: ['year'] }),
        createMockContext({ errors: queryWonder.errors }),
      ),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(requestedAt).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2 * RESPONSE_MS + MIN_INTERVAL_MS);
    const results = await Promise.all(calls);
    expect(results.map((r) => r.rowCount)).toEqual([1, 1]);
    expect(requestedAt).toHaveLength(2);
    expect(requestedAt[1]! - respondedAt[0]!).toBe(MIN_INTERVAL_MS);
  });

  describe('captured empty responses replayed through the handler', () => {
    /**
     * Three live WONDER responses, each an empty table, that differ only in which hidden-row
     * messages CDC sent: zero-death rows, suppressed-death rows, or both. The wording the caller
     * reads must follow the message, so a true zero is never sent chasing suppression.
     */
    const ZERO_HIDDEN =
      'Rows with zero Deaths are hidden. Use Quick Options above to show zero rows.';
    const SUPPRESSED_HIDDEN =
      'Rows with suppressed Deaths are hidden. Use Quick Options above to show suppressed rows.';
    const fixture = (name: string) =>
      readFileSync(new URL(`../../../fixtures/wonder/${name}`, import.meta.url), 'utf8');

    it.each([
      {
        label: 'zero-death rows hidden (D76, C61, female, 2019)',
        file: 'd76-c61-female-2019-zero-rows-hidden.response.xml',
        input: { cause_icd10: 'C61', sex: 'female', year_range: { from: 2019, to: 2019 } },
        messages: [ZERO_HIDDEN],
        noDeaths: true,
      },
      {
        label: 'suppressed-death rows hidden (D158, A82, 2021)',
        file: 'd158-a82-2021-suppressed-rows-hidden.response.xml',
        input: {
          database: 'underlying_2018_2024',
          cause_icd10: 'A82',
          year_range: { from: 2021, to: 2021 },
        },
        messages: [
          `Totals are not available for these results due to suppression constraints. ${PRIVACY_LINK}`,
          SUPPRESSED_HIDDEN,
        ],
        noDeaths: false,
      },
      {
        label: 'both kinds hidden (D158, A82, 2018–2024)',
        file: 'd158-a82-2018-2024-both-hidden.response.xml',
        input: {
          database: 'underlying_2018_2024',
          cause_icd10: 'A82',
          year_range: { from: 2018, to: 2024 },
        },
        messages: [ZERO_HIDDEN, SUPPRESSED_HIDDEN],
        noDeaths: false,
      },
    ] as const)('replays $label', async ({ file, input, messages, noDeaths }) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(fixture(file), { status: 200 }));
      const result = await runToolContract(queryWonder, { group_by: ['year'], ...input });

      expect(result.isError).toBeFalsy();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sc = result.structuredContent as {
        rows: unknown[];
        messages: string[];
        notice: string;
      };
      expect(sc.rows).toEqual([]);
      expect(sc.messages).toEqual(messages);
      const text = contentText(result);
      expect(text).toContain(
        ['**CDC messages on this table:**', ...messages.map((m) => `- ${m}`)].join('\n'),
      );
      expect(text).not.toContain('rows may have been withheld');

      if (noDeaths) {
        // The table is empty, so the one sentence is the whole reading: there is nothing to sum.
        const NO_DEATHS =
          'No rows came back because CDC recorded no deaths for this combination: the only rows it reported withholding are strata with zero deaths.';
        expect(sc.notice).toBe(NO_DEATHS);
        expect(text.split(NO_DEATHS)).toHaveLength(2);
        expect(text.split(ZERO_HIDDEN)).toHaveLength(2);
      } else {
        expect(sc.notice).toContain('not evidence that nothing matched');
        expect(sc.notice).toContain('Widen the query');
        expect(sc.notice).toContain(
          'treat counts, rankings, and completeness claims drawn from rows as partial',
        );
        expect(sc.notice).not.toMatch(/recorded no deaths|summed from rows are complete/);
      }
    });
  });

  describe('captured responses that carry confidence intervals', () => {
    const fixture = (name: string) =>
      readFileSync(new URL(`../../../fixtures/wonder/${name}`, import.meta.url), 'utf8');
    const sentXml = (spy: MockInstance<typeof fetch>) => {
      const body = spy.mock.calls[0]?.[1]?.body;
      if (!(body instanceof URLSearchParams)) throw new Error('expected a form-encoded body');
      return body.get('request_xml') ?? '';
    };

    it('returns both rates’ intervals from D77, asked for on the wire', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(fixture('d77-2019-intervals.response.xml')));
      const result = await runToolContract(queryWonder, {
        database: 'multiple_1999_2020',
        group_by: ['year'],
        year_range: { from: 2019, to: 2019 },
      });

      expect(result.isError).toBeFalsy();
      const xml = sentXml(spy);
      expect(xml).toContain('<parameter><name>M_32</name><value>D77.M32</value></parameter>');
      expect(xml).toContain('<parameter><name>O_aar_CI</name><value>true</value></parameter>');
      expect((result.structuredContent as { rows: unknown[] }).rows).toEqual([
        {
          year: '2019',
          deaths: 2854838,
          population: 328239523,
          crude_rate: 869.7,
          crude_rate_lower: 868.7,
          crude_rate_upper: 870.8,
          age_adjusted_rate: 715.2,
          age_adjusted_rate_lower: 714.4,
          age_adjusted_rate_upper: 716.1,
        },
      ]);
      const text = contentText(result);
      expect(text).toContain(
        '| year | deaths | population | crude_rate | crude_rate_lower | crude_rate_upper | age_adjusted_rate | age_adjusted_rate_lower | age_adjusted_rate_upper |',
      );
      expect(text).toContain(
        '| 2019 | 2854838 | 328239523 | 869.7 | 868.7 | 870.8 | 715.2 | 714.4 | 716.1 |',
      );
    });

    it('keeps an Unreliable rate’s interval and leaves a Not Applicable rate’s bounds blank', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(fixture('d76-x40-x49-year-age-1999-2001-intervals.response.xml')),
        );
      const result = await runToolContract(queryWonder, {
        group_by: ['year', 'age_group'],
        cause_icd10: 'X40-X49',
        year_range: { from: 1999, to: 2001 },
      });

      expect(result.isError).toBeFalsy();
      const xml = sentXml(spy);
      expect(xml).toContain('<parameter><name>M_32</name><value>D76.M32</value></parameter>');
      // Age is the grouping axis, so no age-adjusted rate is computed and no interval asked for.
      expect(xml).not.toContain('O_aar_CI');
      const sc = result.structuredContent as {
        rows: Record<string, unknown>[];
        cellNotes: { row: number; column: string; token: string }[];
      };
      expect(sc.rows).toHaveLength(35);
      expect(sc.rows[0]).toMatchObject({
        crude_rate: null,
        crude_rate_lower: 0.2,
        crude_rate_upper: 0.6,
      });
      expect(sc.rows[11]).toMatchObject({
        age_group: 'Not Stated',
        crude_rate: null,
        crude_rate_lower: null,
        crude_rate_upper: null,
      });
      expect(sc.rows.every((row) => !('age_adjusted_rate_lower' in row))).toBe(true);
      expect(sc.cellNotes[0]).toEqual({ row: 0, column: 'crude_rate', token: 'Unreliable' });

      const text = contentText(result);
      expect(text).toContain('| 1999 | < 1 year | 12 | 3795762 | Unreliable | 0.2 | 0.6 |');
      expect(text).toContain('| 1999 | Not Stated | 12 | Not Applicable | Not Applicable |  |  |');
    });
  });

  describe('captured provisional responses and the reporting lag', () => {
    /**
     * Three live D176 responses drawn with data through October 17, 2026: every cause for
     * 2025–2026, the overdose code set for the same years, and the withheld-cause marker across
     * every year. Their rows read as complete; the notice is what says they are not.
     */
    const fixture = (name: string) =>
      readFileSync(new URL(`../../../fixtures/wonder/${name}`, import.meta.url), 'utf8');
    const OVERDOSE = [
      'X40',
      'X41',
      'X42',
      'X43',
      'X44',
      'X60',
      'X61',
      'X62',
      'X63',
      'X64',
      'X85',
      'Y10',
      'Y11',
      'Y12',
      'Y13',
      'Y14',
    ];
    const PARTIAL_2026 =
      "The provisional database holds 2026 only through October 17, 2026: deaths for 2026 cover part of the year while its population is the full-year estimate, so counts and rates that include 2026 read low, and neither compares with a finished year's.";
    const LAG_AFTER_MAY_2 =
      'CDC withholds the cause of external-cause (V01-Y89), sudden-death (R95, R96) and drug-poisoning (T36-T50) deaths after May 2, 2026 — the 24 weeks before October 17, 2026 — counting them under "999--999" until their cause is released, so the cause filter here misses them and its counts and rates for any period after May 2, 2026 run low. Query cause_icd10 "999--999" on this database for the count withheld across all three: it spans every withheld cause at once, so it bounds what any one filter or cause row is missing and is never added to that filter\'s or row\'s count.';
    // Replay a captured table with the zero-only message observed on the monthly overdose query.
    const ZERO_ONLY_LAG_TABLE = fixture('d176-overdose-2025-2026-lag.response.xml').replace(
      '</page>',
      '<message>Rows with zero Deaths are hidden.</message></page>',
    );

    async function replay(file: string, input: Record<string, unknown>) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(fixture(file)));
      const result = await runToolContract(queryWonder, { database: 'provisional', ...input });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as { rows: Record<string, unknown>[]; notice?: string };
      const text = contentText(result);
      return { rows: sc.rows, notice: sc.notice ?? '', text };
    }

    it('names the partial year on an all-cause query that includes it', async () => {
      const { rows, notice, text } = await replay('d176-2025-2026-partial-year.response.xml', {
        year_range: { from: 2025, to: 2026 },
      });
      expect(rows.map((r) => [r.year, r.deaths, r.population])).toEqual([
        ['2025 (provisional)', 3096843, 340110988],
        ['2026 (provisional and partial)', 2373108, 340110988],
      ]);
      expect(notice).toBe(PARTIAL_2026);
      expect(text).toContain(PARTIAL_2026);
      // No cause filter: CDC counts the withheld deaths in all-cause totals.
      expect(notice).not.toContain('999--999');
    });

    it('adds the withheld-cause cutoff when the cause filter reaches withheld causes', async () => {
      const { rows, notice, text } = await replay('d176-overdose-2025-2026-lag.response.xml', {
        cause_icd10: OVERDOSE,
        year_range: { from: 2025, to: 2026 },
      });
      expect(rows.map((r) => [r.year, r.deaths])).toEqual([
        ['2025 (provisional)', 69391],
        ['2026 (provisional and partial)', 20062],
      ]);
      expect(notice).toBe(`${PARTIAL_2026} ${LAG_AFTER_MAY_2}`);
      expect(text).toContain(PARTIAL_2026);
      expect(text).toContain(LAG_AFTER_MAY_2);
    });

    it.each([
      { case: 'before the cutoff year', cause_icd10: OVERDOSE, to: 2025 },
      { case: 'with all causes', cause_icd10: undefined, to: 2026 },
    ])('preserves true-zero guidance $case', async ({ cause_icd10, to }) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(ZERO_ONLY_LAG_TABLE));
      const result = await runToolContract(queryWonder, {
        database: 'provisional',
        cause_icd10,
        year_range: { from: 2025, to },
      });
      const guidance = 'summed from rows are complete';
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(guidance) });
      expect(contentText(result)).toContain(guidance);
    });

    it.each([
      { limit: 1, offset: 0, pagination: 'Showing rows 1–1 of 2' },
      { limit: 1, offset: 1, pagination: 'the end of the table' },
      { limit: 1, offset: 2, pagination: 'is past the end of this table' },
    ])(
      'qualifies missing rows inside the cutoff window at offset $offset',
      async ({ limit, offset, pagination }) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(ZERO_ONLY_LAG_TABLE));
        const result = await runToolContract(queryWonder, {
          database: 'provisional',
          cause_icd10: OVERDOSE,
          year_range: { from: 2025, to: 2026 },
          limit,
          offset,
        });
        const sc = result.structuredContent as { notice: string; messages: string[] };
        expect(sc.messages).toEqual(['Rows with zero Deaths are hidden.']);
        expect(sc.notice).toContain(pagination);
        expect(sc.notice).toContain('may include deaths CDC counted under "999--999"');
        expect(sc.notice).toContain('May 2, 2026');
        expect(sc.notice).toContain(
          'Any other withheld stratum recorded zero deaths; population summed from rows leaves the withheld strata out.',
        );
        expect(sc.notice).not.toContain('summed from rows are complete');
        expect(contentText(result)).toContain(sc.notice);
      },
    );

    it.each([true, false])(
      'qualifies an empty table with a zero-only message (dated: %s)',
      async (dated) => {
        const body = fixture('d76-c61-female-2019-zero-rows-hidden.response.xml').replace(
          ' vintage="2020"',
          dated ? ' vintage="October 17, 2026 as of October 25, 2026"' : '',
        );
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
        const result = await runToolContract(queryWonder, {
          database: 'provisional',
          cause_icd10: OVERDOSE,
          year_range: { from: 2025, to: 2026 },
        });
        const sc = result.structuredContent as { rows: unknown[]; notice: string };
        expect(sc.rows).toEqual([]);
        expect(sc.notice).toContain('may include deaths CDC counted under "999--999"');
        expect(sc.notice).toContain(dated ? 'May 2, 2026' : '24 weeks before');
        expect(sc.notice).not.toContain('CDC recorded no deaths');
        expect(contentText(result)).toContain(sc.notice);
      },
    );

    describe('a month grouping', () => {
      /** Data through October 17, 2026: October holds 17 days' deaths beside September's 30. */
      const MONTHS = fixture('d176-month-2026.response.xml');
      const PARTIAL_OCTOBER =
        " October 2026, the month that date falls in, is itself partial, so its deaths read low beside a full month's.";

      async function replayMonths(body: string, to = 2026) {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
        const result = await runToolContract(queryWonder, {
          database: 'provisional',
          group_by: ['month'],
          year_range: { from: 2026, to },
        });
        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          rows: Record<string, unknown>[];
          notice: string;
        };
        return { rows: sc.rows, notice: sc.notice, text: contentText(result) };
      }

      it('names the month the data-through date falls in as partial', async () => {
        const { rows, notice, text } = await replayMonths(MONTHS);
        expect(rows.slice(-2).map((r) => [r.month, r.deaths])).toEqual([
          ['Sep., 2026 (provisional and partial)', 234461],
          ['Oct., 2026 (provisional and partial)', 105025],
        ]);
        expect(notice.endsWith(`${PARTIAL_2026}${PARTIAL_OCTOBER}`)).toBe(true);
        expect(text).toContain(`${PARTIAL_2026}${PARTIAL_OCTOBER}`);
      });

      it('keeps the undated wording when the response names no data-through date', async () => {
        /** Undated, the partial year is the database's last year: the current one. */
        const CURRENT_YEAR = wonderYearSpan('provisional').latestAvailableYear;
        const undated = MONTHS.replace(/ vintage="[^"]*"/, '');
        expect(undated).not.toBe(MONTHS);
        const { notice } = await replayMonths(undated, CURRENT_YEAR);
        expect(
          notice.endsWith(
            `The provisional database holds ${CURRENT_YEAR}, the current year, only through its latest weekly update: deaths for ${CURRENT_YEAR} cover part of the year while its population is the full-year estimate, so counts and rates that include ${CURRENT_YEAR} read low, and neither compares with a finished year's.`,
          ),
        ).toBe(true);
        expect(notice).not.toContain('is itself partial');
      });
    });

    it('emits both partial-year and withheld-cause notices when a response rolls past startup year with year_range omitted', async () => {
      const shifted = fixture('d176-2025-2026-partial-year.response.xml')
        .replaceAll('2026', '2027')
        .replaceAll('2025', '2026');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(shifted));
      const allCause = await runToolContract(queryWonder, {
        database: 'provisional',
        group_by: ['year'],
      });
      expect(allCause.isError).toBeFalsy();
      expect((allCause.structuredContent as { notice?: string }).notice).toContain(
        'The provisional database holds 2027 only through October 17, 2027',
      );

      initWonderService();
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(shifted));
      const withheld = await runToolContract(queryWonder, {
        database: 'provisional',
        group_by: ['year'],
        cause_icd10: 'X42',
      });
      expect(withheld.isError).toBeFalsy();
      const notice = (withheld.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('The provisional database holds 2027 only through October 17, 2027');
      expect(notice).toContain('CDC withholds the cause');
      expect(notice).toContain('May 2, 2027');
      expect(contentText(withheld)).toContain('May 2, 2027');
    });

    it('accepts year_range for a newly rolled-over year under fake timers and rejects future years in the handler', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
      const shifted = fixture('d176-2025-2026-partial-year.response.xml')
        .replaceAll('2026', '2027')
        .replaceAll('2025', '2026');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(shifted));
      const ok = await runToolContract(queryWonder, {
        database: 'provisional',
        year_range: { from: 2027, to: 2027 },
      });
      expect(ok.isError).toBeFalsy();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      fetchSpy.mockClear();
      const future = await runToolContract(queryWonder, {
        database: 'provisional',
        year_range: { from: 2028, to: 2028 },
      });
      expect(future.isError).toBe(true);
      expect(
        (future.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
      ).toBe('invalid_query');
      expect(fetchSpy).not.toHaveBeenCalled();

      const extreme = await runToolContract(queryWonder, {
        database: 'provisional',
        year_range: { from: 2018, to: 99999999 },
      });
      expect(extreme.isError).toBe(true);
      expect(
        (extreme.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
      ).toBe('invalid_query');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('names the partial year, not the lag, on the withheld-cause count itself', async () => {
      const { rows, notice, text } = await replay('d176-withheld-cause-all-years.response.xml', {
        cause_icd10: '999--999',
      });
      expect(rows.map((r) => [r.year, r.deaths])).toEqual([
        ['2026 (provisional and partial)', 96700],
      ]);
      // The hidden-row clause reads first; what the database means for the figures reads last.
      expect(notice.indexOf('CDC withheld whole rows')).toBe(0);
      expect(notice.endsWith(PARTIAL_2026)).toBe(true);
      expect(notice).not.toContain('CDC withholds the cause');
      expect(text).toContain(PARTIAL_2026);
    });
  });

  describe('captured cause, origin and month responses', () => {
    const fixture = (name: string) =>
      readFileSync(new URL(`../../../fixtures/wonder/${name}`, import.meta.url), 'utf8');

    async function replay(file: string, input: Record<string, unknown>) {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(fixture(file)));
      const result = await runToolContract(queryWonder, input);
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        rows: Record<string, unknown>[];
        notice?: string;
        cellNotes: { row: number; column: string; token: string }[];
        messages: string[];
      };
      const text = contentText(result);
      const body = spy.mock.calls[0]?.[1]?.body;
      const xml = body instanceof URLSearchParams ? (body.get('request_xml') ?? '') : '';
      return { sc, notice: sc.notice ?? '', text, xml };
    }

    it('renders the leading-causes ordering note as a CDC message that withholds nothing', async () => {
      /**
       * CDC's one message on a leading_causes table says how the rows are ordered and withholds
       * none of them, so it sets no notice, and its heading makes no claim about the rows.
       */
      const ORDERING =
        'When you group results by 15 Leading Causes, results are initially ordered by Death counts; also, total rows, zero rows, suppressed rows, and Percent of Total are not available. Click any green up/down arrow to change the order. #Top15#';
      const { sc, text } = await replay('d158-leading-causes-2023.response.xml', {
        database: 'underlying_2018_2024',
        group_by: ['leading_causes'],
        year_range: { from: 2023, to: 2023 },
      });
      expect(sc.rows).toHaveLength(15);
      expect(sc.messages).toEqual([ORDERING]);
      expect(sc.notice).toBeUndefined();
      expect(text).toContain(`**CDC messages on this table:**\n- ${ORDERING}\n\n**Caveats:**`);
      expect(text).not.toMatch(/rows may have been withheld|CDC withheld whole rows/);
    });

    it('returns ICD chapters with a cause_code that chains into cause_icd10, on both surfaces', async () => {
      const { sc, text, xml } = await replay('d76-icd-chapter-2019.response.xml', {
        group_by: ['icd_chapter'],
        year_range: { from: 2019, to: 2019 },
      });
      expect(xml).toContain('<parameter><name>B_1</name><value>D76.V2-level1</value></parameter>');
      expect(sc.rows).toHaveLength(20);
      expect(sc.rows[1]).toMatchObject({
        icd_chapter: 'Neoplasms',
        cause_code: 'C00-D48',
        deaths: 615191,
      });
      expect(text).toContain(
        '| icd_chapter | cause_code | deaths | population | crude_rate | crude_rate_lower | crude_rate_upper | age_adjusted_rate | age_adjusted_rate_lower | age_adjusted_rate_upper |',
      );
      expect(text).toContain(
        '| Neoplasms | C00-D48 | 615191 | 328239523 | 187.4 | 187 | 187.9 | 150 | 149.6 | 150.4 |',
      );
      // The code is the form cause_icd10 takes, so the next call can filter on it.
      expect(queryWonder.input.safeParse({ cause_icd10: sc.rows[1]?.cause_code }).success).toBe(
        true,
      );
    });

    it('says the 113-cause rows nest, before naming the twin database, on D77', async () => {
      const { sc, notice, text } = await replay('d77-cause-113-2019.response.xml', {
        database: 'multiple_1999_2020',
        group_by: ['cause_113'],
        year_range: { from: 2019, to: 2019 },
      });
      expect(sc.rows).toHaveLength(131);
      expect(sc.rows.slice(2, 5).map((row) => [row.cause_113, row.cause_level])).toEqual([
        ['#Tuberculosis (A16-A19)', 1],
        ['Respiratory tuberculosis (A16)', 2],
        ['Other tuberculosis (A17-A19)', 2],
      ]);
      const nesting = notice.indexOf('Rows grouped by cause_113 nest');
      expect(nesting).toBeGreaterThan(notice.indexOf('CDC withheld whole rows'));
      expect(notice.indexOf('D77 records every cause listed')).toBeGreaterThan(nesting);
      expect(text).toContain('| Respiratory tuberculosis (A16) | 2 | 346 |');
    });

    it('covers the provisional chapter grouping inside the lag window, withheld-cause row and all', async () => {
      const { sc, notice, text } = await replay('d176-icd-chapter-2026-lag.response.xml', {
        database: 'provisional',
        group_by: ['icd_chapter'],
        year_range: { from: 2026, to: 2026 },
      });
      expect(sc.rows.map((row) => row.cause_code).slice(-2)).toEqual(['V01-Y89', '999--999']);
      const partial = notice.indexOf(
        'The provisional database holds 2026 only through October 17, 2026',
      );
      const lag = notice.indexOf(
        'so the icd_chapter rows for those causes miss them and their counts and rates for any period after May 2, 2026 run low',
      );
      expect(partial).toBe(0);
      expect(lag).toBeGreaterThan(partial);
      expect(text).toContain('| 999--999 | 96700 |');
    });

    it('returns months as deaths only, tallying the Not Applicable cells', async () => {
      const { sc, notice, xml } = await replay('d76-year-month-2019.response.xml', {
        group_by: ['year', 'month'],
        year_range: { from: 2019, to: 2019 },
      });
      expect(xml).toContain('<parameter><name>B_2</name><value>D76.V1-level2</value></parameter>');
      expect(sc.rows).toHaveLength(12);
      expect(sc.rows[0]).toMatchObject({ year: '2019', month: 'Jan., 2019', deaths: 257649 });
      expect(sc.cellNotes).toHaveLength(36);
      expect(notice).toContain('Not Applicable (36 cells)');
    });
  });

  describe('show_hidden_rows opt-in on captured responses', () => {
    it('returns all 8 years (3 zeros, 5 suppressed) for D158 A82 with show_hidden_rows: true', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(fixture('d158-a82-by-year-unhidden.response.xml')));
      const result = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        cause_icd10: 'A82',
        show_hidden_rows: true,
      });
      expect(result.isError).toBeFalsy();
      expect(spy).toHaveBeenCalledTimes(1);
      const body = spy.mock.calls[0]?.[1]?.body;
      const xml = body instanceof URLSearchParams ? (body.get('request_xml') ?? '') : '';
      expect(xml).toContain('<parameter><name>O_show_zeros</name><value>true</value></parameter>');
      expect(xml).toContain(
        '<parameter><name>O_show_suppressed</name><value>true</value></parameter>',
      );

      const sc = result.structuredContent as {
        rows: Record<string, unknown>[];
        databaseTitle: string;
        effectiveQuery: string;
        messages: string[];
        suppressedCount: number;
        cellNotes: unknown[];
      };
      expect(sc.databaseTitle).toBe('Underlying Cause of Death, 2018-2025, Single Race');
      expect(sc.effectiveQuery).toContain('Underlying Cause of Death, 2018-2025, Single Race');
      expect(sc.effectiveQuery).toContain('show_hidden_rows');
      expect(sc.rows).toHaveLength(8);
      expect(sc.messages).toEqual([]);
      expect(sc.suppressedCount).toBe(15);
      expect(sc.cellNotes).toHaveLength(15);
      const text = contentText(result);
      expect(text).toContain('Underlying Cause of Death, 2018-2025, Single Race');
      expect(text).toContain('| 2020 | 0 |');
      expect(text).toContain('| 2025 | Suppressed |');
    });

    it('warns that 0 means withheld or none inside the provisional lag window when show_hidden_rows is true', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(fixture('d176-x72-ages-1-14-2026-month-unhidden.response.xml')),
        );
      const result = await runToolContract(queryWonder, {
        database: 'provisional',
        group_by: ['month'],
        cause_icd10: 'X72',
        age_groups: ['1-4', '5-14'],
        year_range: { from: 2026, to: 2026 },
        show_hidden_rows: true,
      });
      expect(result.isError).toBeFalsy();
      expect(spy).toHaveBeenCalledTimes(1);
      const sc = result.structuredContent as { rows: Record<string, unknown>[]; notice?: string };
      expect(sc.rows).toHaveLength(12);
      expect(sc.notice).toContain('after June 27, 2026');
      expect(sc.notice).toContain('withheld or none, not confirmed zero deaths');
      expect(contentText(result)).toContain('withheld or none, not confirmed zero deaths');
    });

    it('notes that show_hidden_rows has no effect on leading_causes and suppresses the unhidden-zero warning there', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(fixture('d158-leading-causes-narrow-unhidden.response.xml')),
      );
      const result = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        group_by: ['leading_causes'],
        cause_icd10: 'V01-Y89',
        age_groups: ['1-4'],
        year_range: { from: 2024, to: 2024 },
        show_hidden_rows: true,
      });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        rows: unknown[];
        messages: string[];
        notice?: string;
      };
      expect(sc.rows).toHaveLength(3);
      expect(sc.messages[0]).toContain(
        'zero rows, suppressed rows, and Percent of Total are not available',
      );
      expect(sc.notice).toContain('show_hidden_rows: true has no effect');
      expect(sc.notice).toContain('leading_causes');
      expect(sc.notice).not.toContain('withheld or none');
      expect(sc.notice).not.toContain('pass show_hidden_rows: true');
    });

    it('returns 2025 data and CDC 2018-2025 label on D158 and D157 for year_range 2025..2025', async () => {
      for (const [database, file, expectedLabel] of [
        [
          'underlying_2018_2024',
          'd158-by-year-2018-2025.response.xml',
          'Underlying Cause of Death, 2018-2025, Single Race',
        ],
        [
          'multiple_2018_2024',
          'd157-by-year-2018-2025.response.xml',
          'Multiple Cause of Death, 2018-2025, Single Race',
        ],
      ] as const) {
        initWonderService();
        const spy = vi
          .spyOn(globalThis, 'fetch')
          .mockClear()
          .mockResolvedValue(new Response(fixture(file)));
        const result = await runToolContract(queryWonder, {
          database,
          year_range: { from: 2025, to: 2025 },
        });
        expect(result.isError).toBeFalsy();
        expect(spy).toHaveBeenCalledTimes(1);
        const sc = result.structuredContent as {
          databaseTitle: string;
          effectiveQuery: string;
          rows: Record<string, unknown>[];
        };
        expect(sc.databaseTitle).toBe(expectedLabel);
        expect(sc.effectiveQuery).toContain(expectedLabel);
        expect(sc.rows.at(-1)).toMatchObject({ year: '2025', deaths: 3096843 });
        expect(contentText(result)).toContain(expectedLabel);
      }
    });

    it('combines clock rollover, omitted year_range, withheld cause, and show_hidden_rows: true', async () => {
      const shifted = fixture('d176-x72-ages-1-14-2026-month-unhidden.response.xml')
        .replaceAll('2026', '2027')
        .replaceAll('2025', '2026');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(shifted));
      const result = await runToolContract(queryWonder, {
        database: 'provisional',
        group_by: ['month'],
        cause_icd10: 'X72',
        age_groups: ['1-4', '5-14'],
        show_hidden_rows: true,
      });
      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(
        'The provisional database holds 2027 only through December 12, 2027',
      );
      expect(notice).toContain('after June 27, 2027');
      expect(notice).toContain('withheld or none, not confirmed zero deaths');
      expect(contentText(result)).toContain('withheld or none, not confirmed zero deaths');
    });

    it('surfaces enriched unreleased-year error and advances row bound once vintage 2026 is observed', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(fixture('d158-year-2026-error.response.xml'), { status: 500 }),
      );
      const rejected = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        year_range: { from: 2026, to: 2026 },
      });
      expect(rejected.isError).toBe(true);
      const err = (
        rejected.structuredContent as { error: { message: string; data: { reason: string } } }
      ).error;
      expect(err.data.reason).toBe('invalid_query');
      expect(err.message).toContain("Invalid 'Year/Month' codes were found: '2026'");
      expect(err.message).toContain('end year_range earlier');
      expect(err.message).toContain('provisional');

      // Once D158 responds with vintage="2026", omitted-year_range row bound grows to 9 years (11,151 > 10,000).
      initWonderService();
      const body2026 = fixture('d158-by-year-2018-2025.response.xml')
        .replace('vintage="2025"', 'vintage="2026"')
        .replaceAll('2018-2025', '2018-2026');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body2026));
      const ok = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        year_range: { from: 2026, to: 2026 },
      });
      expect(ok.isError).toBeFalsy();
      expect((ok.structuredContent as { databaseTitle: string }).databaseTitle).toContain(
        '2018-2026',
      );

      fetchSpy.mockClear();
      const overBound = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        group_by: ['year', 'race', 'icd_subchapter'],
      });
      expect(overBound.isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        (overBound.structuredContent as { error: { message: string } }).error.message,
      ).toContain('up to 11,151 rows on D158');
    });

    it('names show_hidden_rows: true in hidden-row notices when show_hidden_rows is false', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(D158_RESPONSE));
      const result = await runToolContract(queryWonder, {
        database: 'underlying_2018_2024',
        group_by: ['race', 'age_group'],
        cause_icd10: 'C00',
        year_range: { from: 2024, to: 2024 },
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('show_hidden_rows: true');
      expect(notice).not.toContain('no input that unhides them');
      expect(contentText(result)).toContain('show_hidden_rows: true');
    });
  });

  it('returns a request WONDER never answers as a retryable upstream_error after 20 s', async () => {
    /**
     * The deadline lives in the service; this proves the tool hands its expiry back under the
     * declared reason, on both surfaces, rather than as a cancellation or a framework Timeout.
     */
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const pending = runToolContract(queryWonder, { group_by: ['year'] });
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await pending;

    expect(outcome.isError).toBe(true);
    const error = (outcome.structuredContent as { error: { code: number; data: object } }).error;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      recovery: { hint: queryWonder.errors?.find((e) => e.reason === 'upstream_error')?.recovery },
    });
    const text = contentText(outcome);
    expect(text).toContain('CDC WONDER did not answer within 20 seconds');
  });
});
