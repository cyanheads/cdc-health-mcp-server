/**
 * @fileoverview Tests for `hiddenRowsKind`, which reads which rows a WONDER message says CDC
 * withheld from a table — and holds its scan linear in the message length — and for
 * `reachesLagWithheldCause`, which reads whether a cause filter reaches a cause the provisional
 * database is still withholding, and for `groupingValueCounts`, the per-dimension ceilings whose
 * product bounds a table before any request.
 * @module tests/services/wonder/types
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  groupingValueCounts,
  hiddenRowsKind,
  reachesLagWithheldCause,
  recordFinalVintage,
  resetObservedFinalVintage,
  rewriteChapterRange,
  WONDER_CAUSE_GROUPINGS,
  WONDER_DATABASES,
  WONDER_GROUP_BY,
  WONDER_LAG_WINDOW_DAYS,
  WONDER_MAX_TABLE_ROWS,
  type WonderDatabase,
  type WonderGroupBy,
  wonderYearSpan,
} from '@/services/wonder/types.js';
import { expectLinearDoublings, fill } from '../../helpers/cpu-cost.js';

describe('groupingValueCounts', () => {
  it('pins the table bound at 10,000 rows', () => {
    expect(WONDER_MAX_TABLE_ROWS).toBe(10_000);
  });

  /** A final database's ceilings with no filter, from its request form and its own span. */
  const finalDatabase = (years: number, race: number): Record<WonderGroupBy, number> => ({
    year: years,
    month: years * 12,
    age_group: 12,
    sex: 2,
    race,
    icd_chapter: 20,
    icd_subchapter: 177,
    cause_113: 137,
    leading_causes: 15,
    injury_intent: 6,
    hispanic_origin: 3,
  });
  const provisionalYears = new Date().getUTCFullYear() - 2017;

  /**
   * Each dimension's ceiling on every database with no filter narrowing it, written out from the
   * request forms, the database spans, and the sub-chapter counts CDC returned over each span.
   */
  afterEach(() => {
    vi.useRealTimers();
    resetObservedFinalVintage();
  });

  const UNFILTERED: Record<WonderDatabase, Record<WonderGroupBy, number>> = {
    underlying_1999_2020: finalDatabase(22, 4),
    multiple_1999_2020: finalDatabase(22, 4),
    underlying_2018_2024: finalDatabase(8, 7),
    multiple_2018_2024: finalDatabase(8, 7),
    // The withheld-cause row is one value more in the chapter and 113-cause lists.
    provisional: { ...finalDatabase(provisionalYears, 7), icd_chapter: 21, cause_113: 138 },
  };

  it.each(WONDER_DATABASES.flatMap((db) => WONDER_GROUP_BY.map((dim) => [db, dim] as const)))(
    'counts %s grouped by %s with no filter',
    (database, dimension) => {
      expect(groupingValueCounts({ database, groupBy: [dimension] })).toEqual([
        { dimension, values: UNFILTERED[database][dimension] },
      ]);
    },
  );

  it('narrows the dimensions a filter restricts, in groupBy order', () => {
    expect(
      groupingValueCounts({
        groupBy: ['month', 'sex', 'age_group', 'year'],
        yearRange: { from: 2010, to: 2014 },
        sex: 'female',
        ageGroups: ['25-34', '35-44', 'NS'],
      }),
    ).toEqual([
      { dimension: 'month', values: 60 },
      { dimension: 'sex', values: 1 },
      { dimension: 'age_group', values: 3 },
      { dimension: 'year', values: 1, within: 'month' },
    ]);
    expect(groupingValueCounts({ groupBy: ['year'], yearRange: { from: 2010, to: 2014 } })).toEqual(
      [{ dimension: 'year', values: 5 }],
    );
  });

  it('reads an empty age-group list and sex "all" as no narrowing, and a cause filter as none', () => {
    expect(
      groupingValueCounts({
        groupBy: ['age_group', 'sex', 'icd_subchapter'],
        ageGroups: [],
        sex: 'all',
        causeIcd10: ['C00-D48'],
      }).map(({ values }) => values),
    ).toEqual([12, 2, 177]);
  });

  /**
   * A month cell is a year-month and a sub-chapter lies inside one chapter, so the finer level
   * already enumerates the coarser one: grouped together, the coarser adds no rows of its own.
   */
  it.each<[WonderGroupBy[], [WonderGroupBy, number, WonderGroupBy?][], number]>([
    [
      ['year', 'month', 'sex'],
      [
        ['year', 1, 'month'],
        ['month', 264],
        ['sex', 2],
      ],
      528,
    ],
    [
      ['month', 'sex', 'year'],
      [
        ['month', 264],
        ['sex', 2],
        ['year', 1, 'month'],
      ],
      528,
    ],
    [
      ['icd_chapter', 'icd_subchapter', 'year'],
      [
        ['icd_chapter', 1, 'icd_subchapter'],
        ['icd_subchapter', 177],
        ['year', 22],
      ],
      3_894,
    ],
    [
      ['icd_subchapter', 'year', 'icd_chapter'],
      [
        ['icd_subchapter', 177],
        ['year', 22],
        ['icd_chapter', 1, 'icd_subchapter'],
      ],
      3_894,
    ],
  ])('counts the coarser level of %j as 1 beside its finer one', (groupBy, counts, product) => {
    const values = groupingValueCounts({ groupBy });
    expect(values).toEqual(
      counts.map(([dimension, n, within]) => ({
        dimension,
        values: n,
        ...(within ? { within } : {}),
      })),
    );
    expect(values.reduce((total, { values: n }) => total * n, 1)).toBe(product);
  });

  it('keeps counting year and chapter in full when only the other level of each pair is grouped', () => {
    expect(groupingValueCounts({ groupBy: ['year', 'icd_subchapter'] })).toEqual([
      { dimension: 'year', values: 22 },
      { dimension: 'icd_subchapter', values: 177 },
    ]);
    expect(groupingValueCounts({ groupBy: ['icd_chapter', 'month'] })).toEqual([
      { dimension: 'icd_chapter', values: 20 },
      { dimension: 'month', values: 264 },
    ]);
  });

  it('tracks the live UTC year for provisional and raises icd_subchapter when showHiddenRows is true', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2028-03-01T00:00:00Z'));
    expect(groupingValueCounts({ database: 'provisional', groupBy: ['year'] })).toEqual([
      { dimension: 'year', values: 11 },
    ]);
    // Unreleased 2026/2027 final years do not raise D158's row bound until observed.
    expect(
      groupingValueCounts({
        database: 'underlying_2018_2024',
        groupBy: ['year', 'race', 'icd_subchapter'],
      }).reduce((p, { values }) => p * values, 1),
    ).toBe(9_912);
    // With showHiddenRows: true, icd_subchapter rises to 179 on final DBs (10,024 > 10,000) and 180 on provisional.
    expect(
      groupingValueCounts({
        database: 'underlying_2018_2024',
        groupBy: ['year', 'race', 'icd_subchapter'],
        showHiddenRows: true,
      }),
    ).toEqual([
      { dimension: 'year', values: 8 },
      { dimension: 'race', values: 7 },
      { dimension: 'icd_subchapter', values: 179 },
    ]);
    expect(
      groupingValueCounts({
        database: 'provisional',
        groupBy: ['icd_subchapter'],
        showHiddenRows: true,
      }),
    ).toEqual([{ dimension: 'icd_subchapter', values: 180 }]);
  });

  it('advances D158/D157 default years and groupingValueCounts monotonically when a newer final vintage is observed', () => {
    const now2027 = new Date('2027-06-01T00:00:00Z');
    // Before observing 2026: maxRequestedYear is 2026 (2027 - 1), latestAvailableYear stays 2025.
    expect(wonderYearSpan('underlying_2018_2024', now2027)).toEqual({
      firstYear: 2018,
      latestAvailableYear: 2025,
      maxRequestedYear: 2026,
    });

    // Observing a newer final vintage raises latestAvailableYear for D158 and D157 only.
    recordFinalVintage(2026);
    expect(wonderYearSpan('underlying_2018_2024', now2027)).toEqual({
      firstYear: 2018,
      latestAvailableYear: 2026,
      maxRequestedYear: 2026,
    });
    expect(wonderYearSpan('multiple_2018_2024', now2027)).toEqual({
      firstYear: 2018,
      latestAvailableYear: 2026,
      maxRequestedYear: 2026,
    });
    expect(wonderYearSpan('underlying_1999_2020', now2027)).toEqual({
      firstYear: 1999,
      latestAvailableYear: 2020,
      maxRequestedYear: 2020,
    });
    expect(
      groupingValueCounts({
        database: 'underlying_2018_2024',
        groupBy: ['year', 'race', 'icd_subchapter'],
      }).reduce((p, { values }) => p * values, 1),
    ).toBe(11_151);

    // Older or non-integer values never lower the observed vintage.
    recordFinalVintage(2024);
    recordFinalVintage(2027.5);
    expect(wonderYearSpan('underlying_2018_2024', now2027).latestAvailableYear).toBe(2026);
  });

  it('names the groupings that partition deaths by underlying cause', () => {
    expect(WONDER_GROUP_BY.filter((dim) => WONDER_CAUSE_GROUPINGS.has(dim))).toEqual([
      'icd_chapter',
      'icd_subchapter',
      'cause_113',
      'leading_causes',
      'injury_intent',
    ]);
  });
});

describe('reachesLagWithheldCause', () => {
  it('pins the withheld window at 24 weeks', () => {
    expect(WONDER_LAG_WINDOW_DAYS).toBe(168);
  });

  it.each([
    [['X42'], 'underlying', true],
    [['X40-X49'], 'underlying', true],
    [['V01-Y89'], 'underlying', true],
    [['V01'], 'underlying', true],
    [['Y89.9'], 'underlying', true],
    [['R95'], 'underlying', true],
    [['R96'], 'underlying', true],
    // A chapter that contains a withheld code reaches it.
    [['R00-R99'], 'underlying', true],
    [['R94'], 'underlying', false],
    [['R97-R99'], 'underlying', false],
    [['U07.1'], 'underlying', false],
    [['Z00-Z99'], 'underlying', false],
    [['A00-B99'], 'underlying', false],
    // Any entry of a list is enough.
    [['I21', 'I22'], 'underlying', false],
    [['I21', 'Y14'], 'underlying', true],
    // Drug poisoning is withheld only as a listed cause; it is never the underlying one.
    [['T40.1'], 'underlying', false],
    [['S00-T98'], 'underlying', false],
    [['T40.1'], 'multiple', true],
    [['T36'], 'multiple', true],
    [['T50.9'], 'multiple', true],
    [['T35'], 'multiple', false],
    [['T51-T65'], 'multiple', false],
    [['S00-T98'], 'multiple', true],
    [['J09-J18'], 'multiple', false],
    [['X44'], 'multiple', true],
    // The marker counts the backlog rather than missing it.
    [['999--999'], 'underlying', false],
    [['999--999'], 'multiple', false],
    [[], 'underlying', false],
  ] as const)('reads %j on the %s finder as %s', (codes, finder, reaches) => {
    expect(reachesLagWithheldCause(codes, finder)).toBe(reaches);
  });
});

describe('hiddenRowsKind', () => {
  it.each([
    ['Rows with zero Deaths are hidden. Use Quick Options above to show zero rows.', 'zero_deaths'],
    [
      'Rows with suppressed Deaths are hidden. Use Quick Options above to show suppressed rows.',
      'suppressed_deaths',
    ],
    // A message naming both kinds can hide a suppressed count, so suppression wins.
    ['Rows with zero or suppressed Deaths are hidden.', 'suppressed_deaths'],
    [
      'Rows with zero Deaths are hidden. Rows with suppressed Deaths are hidden.',
      'suppressed_deaths',
    ],
    // Rows hidden for a reason CDC does not name are read the cautious way.
    ['Rows with incomplete records are hidden.', 'unspecified'],
    ['Rows with zero Deaths are hidden. Rows with incomplete records are hidden.', 'unspecified'],
    ['ROWS WITH ZERO DEATHS ARE HIDDEN.', 'zero_deaths'],
    // A sentence holding several rows→hidden spans is read whole, past its first span.
    ['Rows with zero Deaths are hidden; suppressed rows are hidden too.', 'suppressed_deaths'],
    [
      'Rows with zero Deaths are hidden; rows with incomplete records are hidden too.',
      'unspecified',
    ],
    ['Rows with zero Deaths are hidden, and rows with zero population are hidden.', 'zero_deaths'],
  ] as const)('reads %j as %s', (message, kind) => {
    expect(hiddenRowsKind(message)).toBe(kind);
  });

  it.each([
    'Totals are not available for these results due to suppression constraints. [More Information.](https://wonder.cdc.gov/wonder/help/faq.html#Privacy)',
    // "rows" and "hidden" in different sentences report nothing withheld.
    'Zero rows. Nothing is hidden.',
    // "hidden" before "rows" is not CDC's form.
    'Hidden from these rows: nothing.',
    // Whole words only.
    'Arrows are hidden.',
    '',
  ])('reads %j as no hidden rows', (message) => {
    expect(hiddenRowsKind(message)).toBeUndefined();
  });

  /**
   * Timing: a message is upstream text, so its scan must stay linear however CDC sizes it. Each
   * shape doubles from 5,000 characters while the cost stays under four times the growth — a
   * quadratic scan breaks that bound by the second doubling, before an expensive size runs.
   * Shapes stay at or below 80,000 characters, under the size where Bun's regex engine switches
   * to a slower mode on some patterns; the digit run carries the full 64× span to 320,000.
   */
  describe('timing', () => {
    /** Enough scans per size that the 5,000-character base costs about 100 µs, well above jitter. */
    const REPEATS = 200;
    const expectLinear = (build: (n: number) => string, largest: number) =>
      expectLinearDoublings(build, largest, hiddenRowsKind, REPEATS);

    it.each([
      ['an opener repeated with no closer', (n: number) => fill('rows ', n)],
      ['one sentence that opens and never closes', (n: number) => `rows ${fill('zer ', n)}`],
      [
        'one long clause between opener and closer',
        (n: number) => `rows ${fill('zero ', n)}hidden`,
      ],
      ['many complete sentences', (n: number) => fill('rows with zero deaths are hidden. ', n)],
      ['many spans in one sentence', (n: number) => fill('rows zero hidden; ', n)],
      [
        'one span, then an opener repeated with no closer',
        (n: number) => `rows hidden ${fill('rows ', n)}`,
      ],
      [
        'many spans and an opener at every step, suppression last',
        (n: number) => `${fill('rows rows zero hidden ', n)}suppressed`,
      ],
      ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
      ['line breaks throughout', (n: number) => fill('  \r\n', n)],
    ])('stays linear on %s', (_label, build) => {
      expectLinear(build, 80_000);
    });

    it('stays linear across the full 64× span on a long digit run', () => {
      expectLinear((n) => '1'.repeat(n), 320_000);
    });
  });
});

describe('rewriteChapterRange', () => {
  it.each([
    ['C00-D49', 'C00-D48'],
    ['E00-E89', 'E00-E88'],
    ['E00-E90', 'E00-E88'],
    ['F00-F99', 'F01-F99'],
    ['G00-G99', 'G00-G98'],
    ['H00-H59', 'H00-H57'],
    ['H60-H95', 'H60-H93'],
    ['J00-J99', 'J00-J98'],
    ['K00-K93', 'K00-K92'],
    ['K00-K95', 'K00-K92'],
    ['L00-L99', 'L00-L98'],
    ['N00-N99', 'N00-N98'],
    ['O00-O9A', 'O00-O99'],
    ['U00-U85', 'U00-U99'],
    ['V01-Y98', 'V01-Y89'],
    ['V00-Y99', 'V01-Y89'],
  ] as const)('rewrites published chapter %s → %s on the underlying finder', (sent, target) => {
    expect(rewriteChapterRange(sent, 'underlying')).toEqual({ target });
  });

  it.each([
    ['C00-D49', 'C00-D48'],
    ['E00-E90', 'E00-E89'],
    ['F00-F99', 'F01-F99'],
    ['G00-G99', 'G00-G98'],
    ['J00-J99', 'J00-J98'],
    ['K00-K93', 'K00-K92'],
    ['K00-K95', 'K00-K92'],
    ['L00-L99', 'L00-L98'],
    ['O00-O9A', 'O00-O99'],
    ['U00-U85', 'U00-U99'],
    ['V01-Y98', 'V01-Y89'],
    ['V00-Y99', 'V01-Y89'],
  ] as const)('rewrites published chapter %s → %s on the multiple-cause finder', (sent, target) => {
    expect(rewriteChapterRange(sent, 'multiple')).toEqual({ target });
  });

  it.each([
    ['E00-E88', 'E00-E89', 'E89'],
    ['H00-H57', 'H00-H59', 'H58-H59'],
    ['H60-H93', 'H60-H95', 'H94-H95'],
    ['N00-N98', 'N00-N99', 'N99'],
  ] as const)(
    'widens UCD chapter %s → %s on the multiple-cause finder, naming added %s',
    (sent, target, widenedCodes) => {
      expect(rewriteChapterRange(sent, 'multiple')).toEqual({ target, widenedCodes });
      expect(rewriteChapterRange(sent, 'underlying')).toBeUndefined();
    },
  );

  it.each([
    // Accepted as sent on multiple-cause finder
    ['E00-E89', 'multiple'],
    ['H00-H59', 'multiple'],
    ['H60-H95', 'multiple'],
    ['N00-N99', 'multiple'],
    // Valid WONDER nodes (never rewritten)
    ['A00-B99', 'underlying'],
    ['J09-J18', 'underlying'],
    ['C00-C97', 'underlying'],
    ['U00-U49', 'underlying'],
    ['S00-T98', 'multiple'],
    // Non-chapter spans (deliberately rejected upstream)
    ['X40-X44', 'underlying'],
    ['J12-J18', 'underlying'],
    ['K70-K74', 'underlying'],
    ['C00-C96', 'underlying'],
    ['S00-T88', 'multiple'],
    ['S00-T88', 'underlying'],
  ] as const)('leaves %s untouched on the %s finder', (code, finder) => {
    expect(rewriteChapterRange(code, finder)).toBeUndefined();
  });
});
