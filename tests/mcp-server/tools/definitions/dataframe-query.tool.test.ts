/**
 * @fileoverview cdc_dataframe_query over a real DuckDB canvas, with tables staged through
 * cdc_query_wonder from WONDER responses served by a faked `fetch`: the row limit and its
 * notices, direct execution without a byte ceiling, tables that are not staged, the SQL gate,
 * and the table, JSON, and empty renderings of `format()`.
 * @module tests/mcp-server/tools/definitions/dataframe-query.tool
 */

import { readFileSync } from 'node:fs';
import type { Context } from '@cyanheads/mcp-ts-core';
import { CanvasInstance, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { DuckDBConnection, DuckDBResultReader } from '@duckdb/node-api';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataframeQuery } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import type { WonderGroupBy, WonderRow } from '@/services/wonder/types.js';
import { getWonderService, initWonderService } from '@/services/wonder/wonder-service.js';
import { contentText } from '../../../helpers/contract-text.js';
import { expectLinearDoublings, fill } from '../../../helpers/cpu-cost.js';
import { readBack, renderedCells, renderMarkdown } from '../../../helpers/markdown-render.js';
import {
  createStagingCanvas,
  disposeStagingCanvas,
  numberedWonderTable,
  shareTenantStore,
  stageWonderTable,
} from '../../../helpers/staging-canvas.js';

const CHAPTER_SUBCHAPTER = readFileSync(
  new URL('../../../fixtures/wonder/d76-icd-chapter-and-subchapter.response.xml', import.meta.url),
  'utf8',
);
const GROUPING: WonderGroupBy[] = ['icd_chapter', 'icd_subchapter'];
const TABLE_ROWS = 177;
const STATUS_COLUMNS = [
  'deaths_status',
  'population_status',
  'crude_rate_status',
  'age_adjusted_rate_status',
];

const MISSING_TABLE_HINT =
  'Call cdc_dataframe_describe to list the tables staged now, or call cdc_query_wonder again at offset 0 to stage the table afresh and query the name it returns.';
const RESERVED_COLUMN_HINT =
  'Rename the column with AS to any other name, such as AS proto, and retry the SELECT.';
const PAGE_ON = 'Aggregate or filter in the SQL, or add LIMIT and OFFSET to page through the rest.';
const LOWERED = 'limit=5000 was lowered to 2500, the most rows one call returns.';

type Row = Record<string, unknown>;
type Structured = Row & { columns: string[]; rows: Row[]; rowCount: number; notice?: string };
type ToolError = { code: number; message: string; data: Record<string, unknown> };
type Result = Awaited<ReturnType<typeof runToolContract>>;

const structured = (result: Result) => result.structuredContent as Structured;
const failure = (result: Result) => (result.structuredContent as { error: ToolError }).error;

async function query(sql: string, limit?: number): Promise<Result> {
  return runToolContract(dataframeQuery, { sql, ...(limit === undefined ? {} : { limit }) });
}

/** The whole table the service parses from the chapter × sub-chapter response. */
async function wholeTable() {
  initWonderService();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(CHAPTER_SUBCHAPTER, { status: 200 }),
  );
  return getWonderService().query({
    database: 'underlying_1999_2020',
    groupBy: ['icd_chapter', 'icd_subchapter'],
    sex: 'all',
  });
}

/** Only the columns a parsed row carries — a staged row adds its status columns. */
function inlineColumns(row: Row, like: WonderRow): WonderRow {
  return Object.fromEntries(Object.keys(like).map((key) => [key, row[key]])) as WonderRow;
}

describe('cdc_dataframe_query', () => {
  let canvas: DataCanvas;
  let store: Context;

  beforeAll(() => {
    canvas = createStagingCanvas();
  });

  afterAll(async () => {
    await disposeStagingCanvas(canvas);
  });

  beforeEach(() => {
    initWonderService();
    // Nothing here may reach the live API; every staging serves a fixture.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
    store = shareTenantStore(canvas);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('row limit', () => {
    it('returns 100 rows by default, in table order, and says more remain', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const whole = await wholeTable();

      const result = await query(`SELECT * FROM ${name}`);
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc.columns).toEqual([...Object.keys(whole.rows[0] as WonderRow), ...STATUS_COLUMNS]);
      expect(sc.rowCount).toBe(100);
      sc.rows.forEach((row, i) => {
        const expected = whole.rows[i] as WonderRow;
        expect(inlineColumns(row, expected)).toEqual(expected);
      });
      expect(sc.truncated).toBe(true);
      expect(sc.shown).toBe(100);
      expect(sc.cap).toBe(100);
      expect(sc.notice).toBe(`Showing the first 100 rows; more remain. ${PAGE_ON}`);

      const shown = readBack(renderMarkdown(contentText(result)));
      expect(shown).toContain('100 rows');
      expect(shown).toContain(`Showing the first 100 rows; more remain. ${PAGE_ON}`);
    });

    it('marks nothing truncated when the result fills the limit exactly', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const sc = structured(await query(`SELECT * FROM ${name} LIMIT 100`));

      expect(sc.rowCount).toBe(100);
      expect(sc.truncated).toBeUndefined();
      expect(sc.shown).toBeUndefined();
      expect(sc.cap).toBeUndefined();
      expect(sc.notice).toBeUndefined();
    });

    it('lowers a limit above 2,500 to 2,500 and says so beside the rows that remain', async () => {
      const name = await stageWonderTable(numberedWonderTable(5000), ['year']);

      const result = await query(`SELECT deaths FROM ${name}`, 5000);
      const sc = structured(result);

      expect(sc.rows.map((row) => row.deaths)).toEqual(Array.from({ length: 2500 }, (_, i) => i));
      expect(sc.truncated).toBe(true);
      expect(sc.shown).toBe(2500);
      expect(sc.cap).toBe(2500);
      expect(sc.notice).toBe(`Showing the first 2,500 rows; more remain. ${LOWERED} ${PAGE_ON}`);
      expect(readBack(renderMarkdown(contentText(result)))).toContain(LOWERED);

      const justOver = structured(await query(`SELECT deaths FROM ${name}`, 2501));
      expect(justOver.rowCount).toBe(2500);
      expect(justOver.cap).toBe(2500);
      expect(justOver.notice).toBe(
        `Showing the first 2,500 rows; more remain. limit=2501 was lowered to 2500, the most rows one call returns. ${PAGE_ON}`,
      );
    });

    it('lowers a limit above 2,500 with a notice when every row fits', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(`SELECT * FROM ${name}`, 5000);
      const sc = structured(result);

      expect(sc.rowCount).toBe(TABLE_ROWS);
      expect(sc.truncated).toBeUndefined();
      expect(sc.notice).toBe(LOWERED);
      expect(readBack(renderMarkdown(contentText(result)))).toContain(LOWERED);
    });

    it('returns SELECT * at limit 2,500 unclamped even past 1,000,000 bytes of JSON', async () => {
      const name = await stageWonderTable(numberedWonderTable(3000), ['year']);

      // Add a wide text column so 2,500 rows exceed 1 MB of serialized JSON.
      const result = await query(`SELECT *, repeat('x', 350) AS pad FROM ${name}`, 2500);
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc.rowCount).toBe(2500);
      expect(Buffer.byteLength(JSON.stringify(sc.rows), 'utf8')).toBeGreaterThan(1_000_000);
      expect(sc.rows.map((row) => row.deaths)).toEqual(Array.from({ length: 2500 }, (_, i) => i));
      expect(sc.truncated).toBe(true);
      expect(sc.cap).toBe(2500);
      expect(sc.notice).toBe(`Showing the first 2,500 rows; more remain. ${PAGE_ON}`);
    });

    it('keeps the columns, values, and order of a SELECT naming columns like ord, reply_rows, and reply_bytes', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const sc = structured(
        await query(
          `SELECT deaths, -deaths AS ord, 1000 AS reply_rows, 2000000 AS reply_bytes, 'q' AS q, 'r' AS r FROM ${name} LIMIT 3`,
        ),
      );

      expect(sc.columns).toEqual(['deaths', 'ord', 'reply_rows', 'reply_bytes', 'q', 'r']);
      const deaths = (await wholeTable()).rows.slice(0, 3).map((row) => row.deaths);
      expect(sc.rows).toEqual(
        deaths.map((d) => ({
          deaths: d,
          ord: -(d as number),
          reply_rows: 1000,
          reply_bytes: 2000000,
          q: 'q',
          r: 'r',
        })),
      );
      expect(sc.truncated).toBeUndefined();
      expect(sc.notice).toBeUndefined();
    });

    it('streams lazily via rowLimit without materializing the whole table', async () => {
      const name = await stageWonderTable(numberedWonderTable(5000), ['year']);
      const querySpy = vi.spyOn(CanvasInstance.prototype, 'query');
      const read: number[] = [];
      const getRowObjectsJson = DuckDBResultReader.prototype.getRowObjectsJson;
      vi.spyOn(DuckDBResultReader.prototype, 'getRowObjectsJson').mockImplementation(function (
        this: DuckDBResultReader,
      ) {
        const rows = getRowObjectsJson.call(this);
        read.push(rows.length);
        return rows;
      });

      const sql = `SELECT deaths FROM ${name}`;
      const sc = structured(await query(sql, 10));

      expect(sc.rows.map((row) => row.deaths)).toEqual(Array.from({ length: 10 }, (_, i) => i));
      expect(sc.truncated).toBe(true);
      expect(querySpy).toHaveBeenCalledWith(sql, expect.objectContaining({ rowLimit: 10 }));
      // DuckdbProvider.query() streams lazily in 2,048-row vector chunks instead of reading all 5,000 rows.
      expect(read.length).toBeGreaterThan(0);
      expect(Math.max(...read)).toBeLessThan(5000);
    });
  });

  describe('direct execution', () => {
    it('returns replies past 1,000,000 bytes with no byte ceiling', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(`SELECT repeat('x', 11000) AS pad FROM ${name}`);
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc.rowCount).toBe(100);
      expect(sc.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(sc.rows), 'utf8')).toBeGreaterThan(1_000_000);
      expect(sc.rows.every((row) => row.pad === 'x'.repeat(11_000))).toBe(true);
    });

    it('runs the caller SELECT directly once without wrapping', async () => {
      const name = await stageWonderTable(numberedWonderTable(5000), ['year']);
      // The gate parses and explains a statement without running it; a statement runs through these.
      const started = [
        vi.spyOn(DuckDBConnection.prototype, 'start'),
        vi.spyOn(DuckDBConnection.prototype, 'startStream'),
      ];
      const marker = 'executed_once';
      const sql = `SELECT deaths AS ${marker} FROM ${name}`;

      const sc = structured(await query(sql, 10));

      expect(sc.columns).toEqual([marker]);
      expect(sc.rows.map((row) => row[marker])).toEqual(Array.from({ length: 10 }, (_, i) => i));
      expect(sc.truncated).toBe(true);
      const runs = started
        .flatMap((spy) => spy.mock.calls.map(([executedSql]) => executedSql))
        .filter((executedSql) => executedSql.includes(marker));
      expect(runs).toEqual([sql]);
    });
  });

  describe('tables that are not staged', () => {
    it.each([
      ['a table that was never staged', false],
      ['a staged table since dropped', true],
    ])('fails missing_table for %s', async (_label, dropStaged) => {
      const staged = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      if (dropStaged) {
        const instance = await canvas.acquireShared(store, { create: false });
        await instance?.drop(staged);
      }
      const table = dropStaged ? staged : 'wonder_gone';

      const result = await query(`SELECT * FROM ${table}`);
      const error = failure(result);

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(`Table ${table} is not staged on this server.`);
      expect(error.data.reason).toBe('missing_table');
      expect(error.data.tableName).toBe(table);
      expect(error.data.recovery).toEqual({ hint: MISSING_TABLE_HINT });
      expect(contentText(result)).toContain(`Recovery: ${MISSING_TABLE_HINT}`);
    });

    it('fails missing_table for any SELECT when nothing is staged', async () => {
      const result = await query('SELECT 1 AS one');
      const error = failure(result);

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(
        'Nothing is staged on this server yet, so the SELECT has no table to read.',
      );
      expect(error.data.reason).toBe('missing_table');
      expect(error.data).not.toHaveProperty('tableName');
      expect(error.data.recovery).toEqual({ hint: MISSING_TABLE_HINT });
      expect(contentText(result)).toContain(`Recovery: ${MISSING_TABLE_HINT}`);
    });
  });

  describe('the SQL gate', () => {
    it('pages a SELECT through two CTE layers and renders the selected row', async () => {
      const name = await stageWonderTable(numberedWonderTable(177), ['year']);
      const result = await query(
        `-- page\nWITH first AS (SELECT deaths FROM ${name}), second AS (SELECT deaths FROM first ORDER BY deaths LIMIT 3 OFFSET 1) SELECT deaths FROM second ORDER BY deaths;`,
        1,
      );

      expect(structured(result)).toMatchObject({ rows: [{ deaths: 1 }], truncated: true, cap: 1 });
      expect(contentText(result)).toContain('| 1 |');
      expect(contentText(result)).toContain('Showing the first 1 rows; more remain.');
    });

    it.each([
      ['a DROP', (name: string) => `DROP TABLE ${name}`, 'non_select_statement'],
      ['two statements', () => 'SELECT 1; SELECT 2', 'multi_statement'],
      ['a file read', () => "SELECT * FROM read_csv('/etc/hosts')", 'denied_function'],
      [
        'a PIVOT with no IN list',
        (name: string) => `PIVOT ${name} ON deaths_status USING count(*)`,
        'non_select_statement',
      ],
    ])('refuses %s as %s and leaves the staged table in place', async (_label, sql, reason) => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(sql(name));
      const error = failure(result);

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe(reason);
      expect(error.data.recovery).toEqual({ hint: expect.any(String) });
      const count = structured(await query(`SELECT count(*)::DOUBLE AS n FROM ${name}`));
      expect(count.rows).toEqual([{ n: TABLE_ROWS }]);
    });

    it.each([
      ['TRUNCATE', (name: string) => `TRUNCATE ${name}`],
      ['CHECKPOINT', () => 'CHECKPOINT'],
      ['VACUUM behind a comment', () => '-- tidy up\nvacuum'],
      ['VACUUM behind nested comments', () => '/* outer /* inner */ note */ VACUUM'],
      ['USE', () => '(USE memory)'],
      ['DELETE', (name: string) => `DELETE FROM ${name}`],
      ['UPDATE', (name: string) => `UPDATE ${name} SET deaths = 1`],
      ['BEGIN', () => 'BEGIN TRANSACTION'],
      ['COMMIT', () => 'COMMIT'],
      ['EXPLAIN', () => 'EXPLAIN SELECT 1'],
      ['PREPARE', () => 'PREPARE p AS SELECT 1'],
    ])(
      'refuses a %s statement natively as non_select_statement rather than as a table to stage',
      async (_label, sql) => {
        const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

        const result = await query(sql(name));
        const error = failure(result);

        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('non_select_statement');
        expect(error.data.recovery).toEqual({ hint: expect.any(String) });
        const count = structured(await query(`SELECT count(*)::DOUBLE AS n FROM ${name}`));
        expect(count.rows).toEqual([{ n: TABLE_ROWS }]);
      },
    );

    it('uses caller line numbers in a multiline binder diagnostic and its detail', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const result = await query(`SELECT 1 AS a,\n2 AS b,\nnope AS c FROM ${name}`);
      const error = failure(result);

      expect(error.data.reason).toBe('invalid_sql');
      expect(error.data.binderMessage).toContain('LINE 3: nope AS c');
      expect(error.message).toContain('LINE 3: nope AS c');
      expect(readBack(renderMarkdown(contentText(result)))).toContain('LINE 3: nope AS c');
    });

    it.each([
      ['an unfinished block comment', 'SELECT 1 /* open', 'unterminated /* comment', 'LINE 1'],
      ['an unfinished literal', "SELECT 'unfinished", 'unterminated string literal', 'LINE 1'],
      ['a missing operand', 'SELECT 1 +', 'syntax error', undefined],
    ])('reports %s without any generated SQL', async (_label, sql, diagnostic, location) => {
      await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const result = await query(sql);
      const error = failure(result);

      expect(error.data.reason).toBe('invalid_sql');
      const rendered = readBack(renderMarkdown(contentText(result)));
      for (const detail of [error.message, error.data.binderMessage, rendered]) {
        expect(detail).toContain(diagnostic);
        if (location) expect(detail).toContain(location);
        expect(detail).not.toMatch(/m\.reply_bytes|LIMIT 101|LINE [2-9]:/);
      }
    });

    it('preserves quoted text while rebasing a cast diagnostic and keeping its recovery', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const literal = 'LINE 17: m.reply_bytes';
      const result = await query(`SELECT CAST('${literal}' AS INTEGER) FROM ${name}`);
      const error = failure(result);
      const rendered = readBack(renderMarkdown(contentText(result)));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('sql_execution_error');
      expect(error.data.recovery).toEqual({ hint: expect.stringContaining('TRY_CAST') });
      for (const detail of [error.message, rendered]) {
        expect(detail).toContain(literal);
        expect(detail).toContain('LINE 1: SELECT CAST');
      }
      expect(rendered).toContain('TRY_CAST');
    });

    it.each([
      'invalid_sql',
      'multi_statement',
      'denied_function',
      'non_select_statement',
      'plan_operator_not_allowed',
      'sql_read_only',
      'sql_execution_error',
    ])('declares %s as a canvas validation error with recovery', (reason) => {
      expect(dataframeQuery.errors).toContainEqual(
        expect.objectContaining({
          reason,
          code: JsonRpcErrorCode.ValidationError,
          thrownBy: 'service',
          recovery: expect.any(String),
        }),
      );
      expect(dataframeQuery.errors?.map((entry) => entry.reason)).not.toContain('result_too_large');
    });

    it.each([
      ['a number', '1', 'LIMIT 1'],
      ['a struct', "{'a': 1, 'b': 'two'}", 'LIMIT 1'],
      ['an empty result', '1', 'LIMIT 0'],
    ])(
      'refuses a column named __proto__ holding %s, which no reply row can hold',
      async (_label, value, limitClause) => {
        const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

        const result = await query(
          `SELECT ${value} AS "__proto__", deaths FROM ${name} ${limitClause}`,
        );
        const error = failure(result);

        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('reserved_column_name');
        expect(error.message).toBe(
          'The SELECT returns a column named __proto__, which a reply row cannot hold as a key.',
        );
        expect(error.data.recovery).toEqual({ hint: RESERVED_COLUMN_HINT });
        expect(contentText(result)).toContain(`Recovery: ${RESERVED_COLUMN_HINT}`);
      },
    );

    it.each(['1 AS x, 2 AS x, 3 AS "x:1"', '1 AS "x:1", 2 AS x, 3 AS x'])(
      'refuses colliding row keys for %s even on an empty page',
      async (projection) => {
        const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
        for (const limit of [1, 0]) {
          const result = await query(`SELECT ${projection} FROM ${name} LIMIT ${limit}`);
          expect(result.isError).toBe(true);
          const error = failure(result);
          expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
          expect(error.data.reason).toBe('reserved_column_name');
          expect(error.data.recovery).toEqual({ hint: expect.stringContaining('AS') });
          expect(contentText(result)).toContain('AS');
        }
      },
    );

    it('preserves distinct explicit suffixes beside a repeated column', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const sql = `SELECT 1 AS x, 2 AS x, 3 AS "x:2" FROM ${name}`;
      const result = await query(`${sql} LIMIT 1`);
      expect(structured(result).rows).toEqual([{ x: 1, 'x:1': 2, 'x:2': 3 }]);
      expect(renderedCells(renderMarkdown(contentText(result))).map(readBack)).toEqual([
        '1',
        '2',
        '3',
      ]);
      const empty = await query(`${sql} LIMIT 0`);
      expect(structured(empty)).toMatchObject({ columns: ['x', 'x:1', 'x:2'], rows: [] });
      expect(readBack(renderMarkdown(contentText(empty)))).toContain('Columns: x, x:1, x:2');
    });

    it('declares the canvas memory limit failure and tells callers how to narrow the query', () => {
      expect(dataframeQuery.errors).toContainEqual(
        expect.objectContaining({
          reason: 'query_out_of_memory',
          code: JsonRpcErrorCode.DatabaseError,
          thrownBy: 'service',
          recovery: expect.stringContaining('fewer columns'),
        }),
      );
    });

    it('returns columns named like other Object.prototype members', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const sc = structured(
        await query(`SELECT 3 AS "constructor", 4 AS "toString", deaths FROM ${name} LIMIT 1`),
      );

      expect(sc.columns).toEqual(['constructor', 'toString', 'deaths']);
      for (const row of sc.rows) expect(Object.keys(row)).toEqual(sc.columns);
    });

    it.each([
      ['a trailing semicolon', ';'],
      ['a trailing semicolon and whitespace', ';  \n'],
      ['a trailing line comment', ' -- first three rows'],
    ])('runs a SELECT that ends in %s', async (_label, suffix) => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const whole = await wholeTable();

      const result = await query(`SELECT * FROM ${name} LIMIT 3${suffix}`);
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc.rowCount).toBe(3);
      sc.rows.forEach((row, i) => {
        const expected = whole.rows[i] as WonderRow;
        expect(inlineColumns(row, expected)).toEqual(expected);
      });
    });

    it.each([
      ['an empty SQL string', { sql: '' }],
      ['a zero limit', { sql: 'SELECT 1', limit: 0 }],
    ])('rejects %s before the handler runs', async (_label, input) => {
      const result = await runToolContract(dataframeQuery, input);

      expect(result.isError).toBe(true);
      expect(failure(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    });
  });

  describe('format()', () => {
    it('renders a GFM table whose cells read back as the rows, nulls as empty cells', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);
      const columns = [
        'icd_subchapter',
        'cause_code',
        'deaths',
        'age_adjusted_rate',
        'age_adjusted_rate_status',
      ];

      const result = await query(
        `SELECT ${columns.join(', ')} FROM ${name} WHERE age_adjusted_rate_status IS NOT NULL`,
      );
      const sc = structured(result);
      const html = renderMarkdown(contentText(result));

      // The fixture flags four age-adjusted rates Unreliable; each reads null.
      expect(sc.rowCount).toBe(4);
      expect(sc.rows.every((row) => row.age_adjusted_rate === null)).toBe(true);
      expect(html).toContain('<table>');
      expect(readBack(html)).toContain('4 rows');
      const headers = [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) =>
        readBack(m[1] ?? ''),
      );
      expect(headers).toEqual(columns);
      const expected = sc.rows.flatMap((row) =>
        columns.map((column) => (row[column] === null ? '' : String(row[column]))),
      );
      expect(renderedCells(html).map(readBack)).toEqual(expected);
    });

    it('keys every row by deduplicated column names (name:1, name:2) on both non-empty and empty results', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(
        `SELECT deaths, deaths * 2 AS deaths, deaths * 3 AS deaths FROM ${name} LIMIT 2`,
      );
      const sc = structured(result);

      expect(sc.columns).toEqual(['deaths', 'deaths:1', 'deaths:2']);
      for (const row of sc.rows) {
        expect(Object.keys(row)).toEqual(sc.columns);
        expect(row['deaths:1']).toBe((row.deaths as number) * 2);
        expect(row['deaths:2']).toBe((row.deaths as number) * 3);
      }
      const expected = sc.rows.flatMap((row) => sc.columns.map((column) => String(row[column])));
      expect(renderedCells(renderMarkdown(contentText(result))).map(readBack)).toEqual(expected);

      const empty = await query(
        `SELECT deaths, deaths * 2 AS deaths, deaths * 3 AS deaths FROM ${name} LIMIT 0`,
      );
      const emptySc = structured(empty);
      expect(emptySc).toMatchObject({
        columns: ['deaths', 'deaths:1', 'deaths:2'],
        rows: [],
        rowCount: 0,
      });
      expect(readBack(renderMarkdown(contentText(empty)))).toContain(
        'Columns: deaths, deaths:1, deaths:2',
      );
    });

    it('returns a DOUBLE NaN or infinity as that string on both surfaces', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(
        `SELECT 'NaN'::DOUBLE AS a, 'Infinity'::DOUBLE AS b, '-Infinity'::DOUBLE AS c, deaths FROM ${name} LIMIT 1`,
      );
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc.rows[0]).toEqual(
        expect.objectContaining({ a: 'NaN', b: 'Infinity', c: '-Infinity' }),
      );
      const cells = renderedCells(renderMarkdown(contentText(result))).map(readBack);
      expect(cells.slice(0, 3)).toEqual(['NaN', 'Infinity', '-Infinity']);
    });

    it('falls back to fenced JSON when a value would not survive a table cell', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(
        `SELECT cause_code || chr(10) || icd_subchapter AS label, deaths FROM ${name} LIMIT 2`,
      );
      const sc = structured(result);
      const text = contentText(result);

      expect(sc.rows[0]?.label).toContain('\n');
      expect(renderMarkdown(text)).not.toContain('<table>');
      const fenced = text.match(/```json\n([\s\S]*?)\n```/);
      expect(fenced).not.toBeNull();
      expect(JSON.parse(fenced?.[1] as string)).toEqual({ columns: sc.columns, rows: sc.rows });
    });

    it.each([
      [
        'a value with surrounding spaces',
        (name: string) => `SELECT ' padded ' AS label, deaths FROM ${name} LIMIT 2`,
        { label: ' padded ' },
      ],
      [
        'an empty string',
        (name: string) => `SELECT '' AS label, deaths FROM ${name} LIMIT 2`,
        { label: '' },
      ],
      [
        'a carriage return inside a value',
        (name: string) => `SELECT 'a' || chr(13) || 'b' AS label, deaths FROM ${name} LIMIT 2`,
        { label: 'a\rb' },
      ],
      [
        'a column alias with a trailing space',
        (name: string) => `SELECT deaths AS "two words " FROM ${name} LIMIT 2`,
        { 'two words ': expect.any(Number) },
      ],
    ])(
      'falls back to fenced JSON for %s, which a table would alter',
      async (_label, sql, first) => {
        const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

        const result = await query(sql(name));
        const sc = structured(result);
        const text = contentText(result);

        expect(sc.rowCount).toBe(2);
        expect(sc.rows[0]).toEqual(expect.objectContaining(first));
        expect(renderMarkdown(text)).not.toContain('<table>');
        const fenced = text.match(/```json\n([\s\S]*?)\n```/);
        expect(fenced).not.toBeNull();
        expect(JSON.parse(fenced?.[1] as string)).toEqual({ columns: sc.columns, rows: sc.rows });
      },
    );

    it('names the columns of an empty result, such as an offset past the end', async () => {
      const name = await stageWonderTable(CHAPTER_SUBCHAPTER, GROUPING);

      const result = await query(`SELECT icd_chapter, deaths FROM ${name} LIMIT 10 OFFSET 500`);
      const sc = structured(result);

      expect(result.isError).toBeFalsy();
      expect(sc).toMatchObject({ columns: ['icd_chapter', 'deaths'], rows: [], rowCount: 0 });
      expect(sc.truncated).toBeUndefined();
      expect(readBack(renderMarkdown(contentText(result)))).toContain(
        'Columns: icd_chapter, deaths',
      );
    });

    /**
     * Timing: the rows are whatever the caller's SELECT builds, up to the reply ceiling. Each
     * shape doubles from 5,000 characters to 320,000, and at every size the least of several
     * measurements stays under four times the growth against the 5,000-character base re-timed
     * beside it — under 256× at the full 64× span. The table, fenced-JSON, and empty renderings
     * are each covered.
     */
    describe('timing', () => {
      const inCell = (value: string) => ({
        columns: ['label'],
        rows: [{ label: value }],
        rowCount: 1,
      });
      const asColumn = (name: string) => ({ columns: [name], rows: [], rowCount: 0 });

      it.each<[string, (n: number) => string, typeof inCell, number]>([
        ['one long line ending in a break', (n) => `${fill('§1 x', n)}\ny`, inCell, 20],
        ['line breaks throughout', (n) => fill('  \r\n', n), inCell, 20],
        ['a table cell of Markdown punctuation', (n) => fill('*_|<&\\`x', n), inCell, 5],
        ['backtick runs in fenced JSON', (n) => `${fill('`a``', n)}\n`, inCell, 20],
        ['one backtick run in fenced JSON', (n) => `${fill('`', n)}\n`, inCell, 20],
        ['a long column name with no rows', (n) => fill('`a``', n), asColumn, 20],
      ])(
        'stays linear on %s',
        (_name, build, wrap, repeats) =>
          expectLinearDoublings(
            build,
            320_000,
            (text) => dataframeQuery.format!(wrap(text)),
            repeats,
          ),
        0,
      );
    });
  });
});
