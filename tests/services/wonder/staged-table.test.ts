/**
 * @fileoverview The canvas projection of a parsed WONDER table — column order, status columns,
 * the declared schema, the table name — checked on tables parsed from captured WONDER
 * responses, then registered on a real DuckDB canvas to show the declared types hold the
 * values CDC sends.
 * @module tests/services/wonder/staged-table
 */

import { readFileSync } from 'node:fs';
import { assertValidIdentifier, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseMonthStart, stagedTable } from '@/services/wonder/staged-table.js';
import {
  WONDER_GROUP_BY,
  type WonderGroupBy,
  type WonderQueryOptions,
  type WonderResult,
} from '@/services/wonder/types.js';
import { getWonderService, initWonderService } from '@/services/wonder/wonder-service.js';
import { expectLinearDoublings, fill } from '../../helpers/cpu-cost.js';
import { createStagingCanvas, disposeStagingCanvas } from '../../helpers/staging-canvas.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/wonder/${name}`, import.meta.url), 'utf8');

/** One parse of a captured response through the real service, with only `fetch` faked. */
async function parsed(
  name: string,
  groupBy: WonderGroupBy[],
  options: Partial<WonderQueryOptions> = {},
): Promise<WonderResult> {
  initWonderService();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(fixture(name), { status: 200 }));
  return getWonderService().query({ database: 'underlying_1999_2020', groupBy, ...options });
}

const STATUS_COLUMNS = [
  'deaths_status',
  'population_status',
  'crude_rate_status',
  'age_adjusted_rate_status',
];

describe('stagedTable', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the inline columns in order, then one status column per measure', async () => {
    const result = await parsed('d76-icd-chapter-and-subchapter.response.xml', [
      'icd_chapter',
      'icd_subchapter',
    ]);
    const table = stagedTable(result.rows, result.cellNotes);

    expect(table.schema).toEqual([
      { name: 'icd_chapter', type: 'VARCHAR' },
      { name: 'icd_subchapter', type: 'VARCHAR' },
      { name: 'cause_code', type: 'VARCHAR' },
      { name: 'deaths', type: 'DOUBLE' },
      { name: 'population', type: 'DOUBLE' },
      { name: 'crude_rate', type: 'DOUBLE' },
      { name: 'crude_rate_lower', type: 'DOUBLE' },
      { name: 'crude_rate_upper', type: 'DOUBLE' },
      { name: 'age_adjusted_rate', type: 'DOUBLE' },
      { name: 'age_adjusted_rate_lower', type: 'DOUBLE' },
      { name: 'age_adjusted_rate_upper', type: 'DOUBLE' },
      ...STATUS_COLUMNS.map((name) => ({ name, type: 'VARCHAR' })),
    ]);
    expect(table.rows).toHaveLength(177);
    for (const row of table.rows) {
      expect(Object.keys(row)).toEqual(table.schema.map((column) => column.name));
    }
  });

  it("carries CDC's token in the status column of exactly the cells cellNotes flag", async () => {
    const result = await parsed('d76-icd-chapter-and-subchapter.response.xml', [
      'icd_chapter',
      'icd_subchapter',
    ]);
    const table = stagedTable(result.rows, result.cellNotes);

    // The fixture flags four crude and four age-adjusted rates as Unreliable, nothing else.
    expect(result.cellNotes).toHaveLength(8);
    const flagged = table.rows.flatMap((row, index) =>
      STATUS_COLUMNS.flatMap((column) =>
        row[column] === null ? [] : [{ row: index, column, token: row[column] }],
      ),
    );
    expect(flagged).toEqual(
      result.cellNotes.map((note) => ({
        row: note.row,
        column: `${note.column}_status`,
        token: 'Unreliable',
      })),
    );
    for (const note of result.cellNotes) {
      expect(table.rows[note.row]?.[note.column]).toBeNull();
    }
  });

  it('declares cause_level as INTEGER and adds no status column for a measure the rows lack', async () => {
    const nested = await parsed('d77-cause-113-2019.response.xml', ['cause_113'], {
      database: 'multiple_1999_2020',
    });
    const nestedTable = stagedTable(nested.rows, nested.cellNotes);
    expect(nestedTable.schema.slice(0, 2)).toEqual([
      { name: 'cause_113', type: 'VARCHAR' },
      { name: 'cause_level', type: 'INTEGER' },
    ]);

    // Grouped by age group, CDC sends no age-adjusted rate, so nothing stands for one.
    const byAge = await parsed('d76-year-age-sex-race.response.xml', [
      'year',
      'age_group',
      'sex',
      'race',
    ]);
    const byAgeTable = stagedTable(byAge.rows, byAge.cellNotes);
    const names = byAgeTable.schema.map((column) => column.name);
    expect(names).not.toContain('age_adjusted_rate');
    expect(names.slice(-3)).toEqual(['deaths_status', 'population_status', 'crude_rate_status']);
    expect(
      byAgeTable.rows.filter((row) => row.crude_rate_status === 'Not Applicable'),
    ).toHaveLength(byAge.cellNotes.filter((n) => n.column === 'crude_rate').length);
  });

  it('names every table wonder_ plus 10 lowercase letters and digits, fresh per staging', async () => {
    const result = await parsed('d76-icd-chapter-2019.response.xml', ['icd_chapter']);
    const names = Array.from({ length: 20 }, () => stagedTable(result.rows, []).name);

    for (const name of names) expect(name).toMatch(/^wonder_[a-z0-9]{10}$/);
    expect(new Set(names).size).toBe(names.length);
  });

  it('produces only names the canvas accepts as identifiers, for every grouping dimension', () => {
    const row = Object.fromEntries(
      [
        ...WONDER_GROUP_BY,
        'cause_code',
        'cause_level',
        'deaths',
        'population',
        'crude_rate',
        'crude_rate_lower',
        'crude_rate_upper',
        'age_adjusted_rate',
        'age_adjusted_rate_lower',
        'age_adjusted_rate_upper',
      ].map((key) => [key, null]),
    );
    const table = stagedTable([row], []);

    assertValidIdentifier(table.name, 'table');
    for (const column of table.schema) assertValidIdentifier(column.name, 'column');
    // WONDER_GROUP_BY includes `month`, so stagedTable adds `month_start` (DATE) right after it.
    expect(table.schema).toHaveLength(Object.keys(row).length + 1 + STATUS_COLUMNS.length);
    const monthIndex = table.schema.findIndex((c) => c.name === 'month');
    expect(table.schema[monthIndex + 1]).toEqual({ name: 'month_start', type: 'DATE' });
  });

  it('refuses an empty table, which has no row to read the columns from', () => {
    expect(() => stagedTable([], [])).toThrow('at least one row');
  });

  it('inserts a DATE month_start column immediately after month and keeps month verbatim', async () => {
    const d76 = await parsed('d76-year-month-2019.response.xml', ['year', 'month']);
    const d76Table = stagedTable(d76.rows, d76.cellNotes);
    expect(d76Table.schema.slice(0, 3)).toEqual([
      { name: 'year', type: 'VARCHAR' },
      { name: 'month', type: 'VARCHAR' },
      { name: 'month_start', type: 'DATE' },
    ]);
    expect(d76Table.rows[0]?.month).toBe('Jan., 2019');
    expect(d76Table.rows[0]?.month_start).toBe('2019-01-01');
    expect(d76Table.rows[4]?.month).toBe('May, 2019');
    expect(d76Table.rows[4]?.month_start).toBe('2019-05-01');
    expect(d76Table.rows[11]?.month).toBe('Dec., 2019');
    expect(d76Table.rows[11]?.month_start).toBe('2019-12-01');
    for (const row of d76Table.rows) {
      expect(Object.keys(row)).toEqual(d76Table.schema.map((column) => column.name));
    }

    const d176 = await parsed('d176-month-2026.response.xml', ['month'], {
      database: 'provisional',
    });
    const d176Table = stagedTable(d176.rows, d176.cellNotes);
    expect(d176Table.schema.slice(0, 2)).toEqual([
      { name: 'month', type: 'VARCHAR' },
      { name: 'month_start', type: 'DATE' },
    ]);
    expect(d176Table.rows[0]?.month).toBe('Jan., 2026 (provisional)');
    expect(d176Table.rows[0]?.month_start).toBe('2026-01-01');
    expect(d176Table.rows[4]?.month).toBe('May., 2026 (provisional and partial)');
    expect(d176Table.rows[4]?.month_start).toBe('2026-05-01');
  });

  it('parses all month spellings and returns null for Not Stated or unparseable labels', () => {
    const cases: [string | null, string | null][] = [
      ['Jan., 2025', '2025-01-01'],
      ['Feb., 2024', '2024-02-01'],
      ['Mar., 2025', '2025-03-01'],
      ['Apr., 2025', '2025-04-01'],
      ['May, 2018', '2018-05-01'],
      ['May., 2025', '2025-05-01'],
      ['May., 2026 (provisional)', '2026-05-01'],
      ['May., 2026 (provisional and partial)', '2026-05-01'],
      ['Jun., 2025', '2025-06-01'],
      ['June, 2018', '2018-06-01'],
      ['Jul., 2025', '2025-07-01'],
      ['July, 2018', '2018-07-01'],
      ['Aug., 2025', '2025-08-01'],
      ['Sep., 2025', '2025-09-01'],
      ['Sept., 2025', '2025-09-01'],
      ['Sept, 2025', '2025-09-01'],
      ['Oct., 2025', '2025-10-01'],
      ['Nov., 2025', '2025-11-01'],
      ['Dec., 2025', '2025-12-01'],
      ['January, 2020', '2020-01-01'],
      ['february, 2024', '2024-02-01'],
      ['MARCH., 2021', '2021-03-01'],
      ['April, 2022', '2022-04-01'],
      ['August, 2023', '2023-08-01'],
      ['September, 2024 (provisional)', '2024-09-01'],
      ['October, 2024', '2024-10-01'],
      ['November, 2024', '2024-11-01'],
      ['December, 2024', '2024-12-01'],
      ['Not Stated', null],
      ['', null],
      ['Unknown', null],
      ['Jan., 20250', null],
      ['Jan.., 2025', null],
      ['Jan., 25', null],
      ['2025-01', null],
      ['Foo., 2025', null],
      ['JanuaryX, 2025', null],
      ['constructor, 2025', null],
      [null, null],
    ];
    const table = stagedTable(
      cases.map(([month]) => ({ month, deaths: 10 })),
      [],
    );
    expect(table.rows.map((row) => [row.month, row.month_start])).toEqual(cases);
  });

  describe('parseMonthStart timing', () => {
    it.each<[string, (n: number) => string]>([
      ['long leading whitespace', (n) => `${fill(' ', n)}Jan., 2025`],
      ['long alpha prefix without comma', (n) => fill('a', n)],
      ['month followed by many spaces without comma', (n) => `January${fill(' ', n)}`],
      ['month and comma followed by many spaces', (n) => `Jan.,${fill(' ', n)}`],
      ['valid label with a long suffix', (n) => `Jan., 2025 ${fill('(provisional) ', n)}`],
    ])(
      'stays linear on %s',
      (_label, build) => expectLinearDoublings(build, 320_000, parseMonthStart, 50),
      0,
    );
  });
});

describe('stagedTable on a real canvas', () => {
  let canvas: DataCanvas;

  beforeAll(() => {
    canvas = createStagingCanvas();
  });

  afterAll(async () => {
    await disposeStagingCanvas(canvas);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('holds a multi-year population past the INTEGER range as a JSON number', async () => {
    const result = await parsed('d76-icd-chapter-and-subchapter.response.xml', [
      'icd_chapter',
      'icd_subchapter',
    ]);
    const table = stagedTable(result.rows, result.cellNotes);
    const instance = await canvas.acquireShared(createMockContext({ tenantId: 'population' }));
    await instance.registerTable(table.name, table.rows, { schema: table.schema });

    const { rows } = await instance.query(`SELECT max(population) AS p FROM ${table.name}`);
    expect(rows).toEqual([{ p: 6746356647 }]);
  });

  it('reads cause_level back as an integer and the status columns as text', async () => {
    const result = await parsed('d77-cause-113-2019.response.xml', ['cause_113'], {
      database: 'multiple_1999_2020',
    });
    const table = stagedTable(result.rows, result.cellNotes);
    const instance = await canvas.acquireShared(createMockContext({ tenantId: 'levels' }));
    await instance.registerTable(table.name, table.rows, { schema: table.schema });

    const { rows } = await instance.query(
      `SELECT * FROM ${table.name} LIMIT ${result.rows.length}`,
      { rowLimit: result.rows.length },
    );
    expect(rows).toEqual(table.rows);
    expect(rows.every((row) => Number.isInteger(row.cause_level))).toBe(true);
    const [described] = await instance.describe({ tableName: table.name });
    expect(described?.columns.find((c) => c.name === 'cause_level')?.engineType).toBe('INTEGER');
    expect(described?.columns.find((c) => c.name === 'deaths_status')?.engineType).toBe('VARCHAR');
  });

  it('registers month_start as DATE and supports chronological sorting, monthname, date filters, and leap-year day counts', async () => {
    const table = stagedTable(
      [
        { month: 'May., 2026 (provisional and partial)', deaths: 3100 },
        { month: 'Feb., 2024', deaths: 2900 },
        { month: 'Feb., 2025', deaths: 2800 },
        { month: 'Jan., 2025', deaths: 3100 },
        { month: 'May, 2018', deaths: 3100 },
        { month: 'Not Stated', deaths: 5 },
      ],
      [],
    );
    const instance = await canvas.acquireShared(createMockContext({ tenantId: 'month-dates' }));
    await instance.registerTable(table.name, table.rows, { schema: table.schema });

    const [described] = await instance.describe({ tableName: table.name });
    expect(described?.columns.slice(0, 2)).toEqual([
      { name: 'month', type: 'VARCHAR', engineType: 'VARCHAR', nullable: true },
      { name: 'month_start', type: 'DATE', engineType: 'DATE', nullable: true },
    ]);

    const ordered = await instance.query(
      `SELECT month, month_start, monthname(month_start) AS mname, day(last_day(month_start)) AS days FROM ${table.name} ORDER BY month_start`,
    );
    expect(ordered.rows).toEqual([
      { month: 'May, 2018', month_start: '2018-05-01', mname: 'May', days: '31' },
      { month: 'Feb., 2024', month_start: '2024-02-01', mname: 'February', days: '29' },
      { month: 'Jan., 2025', month_start: '2025-01-01', mname: 'January', days: '31' },
      { month: 'Feb., 2025', month_start: '2025-02-01', mname: 'February', days: '28' },
      {
        month: 'May., 2026 (provisional and partial)',
        month_start: '2026-05-01',
        mname: 'May',
        days: '31',
      },
      { month: 'Not Stated', month_start: null, mname: null, days: null },
    ]);

    const perDay = await instance.query(
      `SELECT monthname(month_start) AS m, sum(deaths) AS deaths, sum(day(last_day(month_start)))::DOUBLE AS days, round(sum(deaths) / sum(day(last_day(month_start))), 1) AS deaths_per_day FROM ${table.name} WHERE month_start IS NOT NULL AND month_start < DATE '2026-01-01' GROUP BY monthname(month_start) ORDER BY m`,
    );
    expect(perDay.rows).toEqual([
      { m: 'February', deaths: 5700, days: 57, deaths_per_day: 100 },
      { m: 'January', deaths: 3100, days: 31, deaths_per_day: 100 },
      { m: 'May', deaths: 3100, days: 31, deaths_per_day: 100 },
    ]);
  });
});
