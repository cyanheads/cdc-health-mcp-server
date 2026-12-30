/**
 * @fileoverview Tests for cdc_query_wonder tool.
 * @module tests/mcp-server/tools/definitions/query-wonder
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryWonder } from '@/mcp-server/tools/definitions/query-wonder.tool.js';
import {
  resetObservedFinalVintage,
  type WonderResult,
  wonderYearSpan,
} from '@/services/wonder/types.js';
import { contractError } from '../../../helpers/contract-error.js';
import { contentText } from '../../../helpers/contract-text.js';
import {
  readBack,
  renderedCells,
  renderMarkdown,
  strayElements,
} from '../../../helpers/markdown-render.js';

const mockQuery = vi.fn<() => Promise<WonderResult>>();

vi.mock('@/services/wonder/wonder-service.js', () => ({
  getWonderService: () => ({ query: mockQuery }),
}));

const INVALID_QUERY_HINT = queryWonder.errors?.find((e) => e.reason === 'invalid_query')?.recovery;

const contractRejection = (input: Parameters<typeof contractError<typeof queryWonder>>[1]) =>
  contractError(queryWonder, input);

const sampleResult: WonderResult = {
  rows: [
    {
      year: '2019',
      sex: 'Female',
      deaths: 283725,
      population: 166582199,
      crude_rate: 170.3,
      age_adjusted_rate: 126.2,
    },
    {
      year: '2019',
      sex: 'Male',
      deaths: 315876,
      population: 161657324,
      crude_rate: 195.4,
      age_adjusted_rate: 172.9,
    },
  ],
  rowCount: 2,
  database: 'D76',
  databaseTitle: 'Underlying Cause of Death, 1999-2020',
  caveats: ['A caveat.'],
  cellNotes: [],
  messages: [],
  suppressedCount: 0,
  columns: ['year', 'sex', 'deaths', 'population', 'crude_rate', 'age_adjusted_rate'],
};

/** CDC's message for strata it hid because they recorded no deaths. */
const ZERO_ROWS_HIDDEN =
  'Rows with zero Deaths are hidden. Use Quick Options above to show zero rows.';
/** CDC's message for strata it hid because their death count is suppressed. */
const SUPPRESSED_ROWS_HIDDEN =
  'Rows with suppressed Deaths are hidden. Use Quick Options above to show suppressed rows.';
/** The two messages D76 returns when it drops rows from a table before sending it. */
const HIDDEN_ROW_MESSAGES = [ZERO_ROWS_HIDDEN, SUPPRESSED_ROWS_HIDDEN];

/** One row whose crude rate CDC flagged Unreliable — the token stands where the rate would. */
const unreliableResult: WonderResult = {
  ...sampleResult,
  rows: [
    {
      age_group: '15-24 years',
      deaths: 10,
      population: 42687510,
      crude_rate: null,
    },
  ],
  rowCount: 1,
  cellNotes: [{ row: 0, column: 'crude_rate', token: 'Unreliable' }],
  columns: ['age_group', 'deaths', 'population', 'crude_rate'],
};

/**
 * Every prose string the tool advertises, labelled by where it sits: `description` for the tool
 * description, the property path for a schema description (`input.limit`,
 * `output.cellNotes.items.token`), and `when.<reason>` for an error contract's `when`.
 */
function proseSurfaces(): [field: string, text: string][] {
  const surfaces: [string, string][] = [['description', queryWonder.description]];
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((child, index) => {
        walk(child, `${path}.${index}`);
      });
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' && typeof value === 'string') surfaces.push([path, value]);
      else walk(value, key === 'properties' ? path : `${path}.${key}`);
    }
  };
  walk(z.toJSONSchema(queryWonder.input), 'input');
  walk(z.toJSONSchema(queryWonder.output), 'output');
  walk(z.toJSONSchema(z.object({ ...queryWonder.enrichment })), 'enrichment');
  for (const { reason, when } of queryWonder.errors ?? []) surfaces.push([`when.${reason}`, when]);
  return surfaces;
}

/** The fields whose prose matches `pattern`. */
const fieldsStating = (pattern: RegExp) =>
  proseSurfaces()
    .filter(([, text]) => pattern.test(text))
    .map(([field]) => field);

describe('cdc_query_wonder', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    resetObservedFinalVintage();
  });

  it('returns rows, database, caveats and suppressedCount', async () => {
    mockQuery.mockResolvedValue(sampleResult);
    const ctx = createMockContext({ errors: queryWonder.errors });
    const input = queryWonder.input.parse({ group_by: ['year', 'sex'], cause_icd10: 'C00-C97' });
    const result = await queryWonder.handler(input, ctx);

    expect(result.rowCount).toBe(2);
    expect(result.database).toBe('D76');
    expect(result.databaseTitle).toBe('Underlying Cause of Death, 1999-2020');
    expect(result.caveats).toEqual(['A caveat.']);
    expect(result.suppressedCount).toBe(0);
    // internal ordering column list is not part of the tool output
    expect((result as Record<string, unknown>).columns).toBeUndefined();
  });

  it('maps friendly inputs to service options (empty cause coerced away)', async () => {
    mockQuery.mockResolvedValue(sampleResult);
    const ctx = createMockContext({ errors: queryWonder.errors });
    const input = queryWonder.input.parse({
      group_by: ['year'],
      cause_icd10: '',
      sex: 'male',
      age_groups: ['25-34'],
      year_range: { from: 2018, to: 2020 },
    });
    await queryWonder.handler(input, ctx);

    expect(mockQuery).toHaveBeenCalledWith(
      {
        database: 'underlying_1999_2020',
        groupBy: ['year'],
        sex: 'male',
        ageGroups: ['25-34'],
        yearRange: { from: 2018, to: 2020 },
      },
      ctx.signal,
    );
  });

  it('passes the selected database and multiple-cause filter through to the service', async () => {
    mockQuery.mockResolvedValue({ ...sampleResult, database: 'D77' });
    const ctx = createMockContext({ errors: queryWonder.errors });
    const input = queryWonder.input.parse({
      database: 'multiple_1999_2020',
      group_by: ['year'],
      mcd_icd10: 'J00-J98',
    });
    await queryWonder.handler(input, ctx);

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ database: 'multiple_1999_2020', mcdIcd10: ['J00-J98'] }),
      ctx.signal,
    );
  });

  it('passes showHiddenRows and echoes show_hidden_rows=true in effectiveQuery only when enabled', async () => {
    mockQuery.mockResolvedValue({
      ...sampleResult,
      database: 'D158',
      databaseTitle: 'Underlying Cause of Death, 2018-2025, Single Race',
    });
    const ctx = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(
      queryWonder.input.parse({
        database: 'underlying_2018_2024',
        group_by: ['year'],
        show_hidden_rows: true,
      }),
      ctx,
    );

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ database: 'underlying_2018_2024', showHiddenRows: true }),
      ctx.signal,
    );
    expect(getEnrichment(ctx).effectiveQuery).toContain(
      'D158 — Underlying Cause of Death, 2018-2025, Single Race',
    );
    expect(getEnrichment(ctx).effectiveQuery).toContain('show_hidden_rows=true');

    const ctxDefault = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(
      queryWonder.input.parse({ database: 'underlying_2018_2024', group_by: ['year'] }),
      ctxDefault,
    );
    expect(getEnrichment(ctxDefault).effectiveQuery).not.toContain('show_hidden_rows');
  });

  it('never suggests show_hidden_rows in a hidden-rows notice for leading_causes or when already enabled', async () => {
    mockQuery.mockResolvedValue({ ...sampleResult, messages: HIDDEN_ROW_MESSAGES });
    const ctxLeading = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(
      queryWonder.input.parse({ group_by: ['leading_causes'] }),
      ctxLeading,
    );
    const leadingNotice = getEnrichment(ctxLeading).notice ?? '';
    expect(leadingNotice).toContain(
      'WONDER never returns zero-death or suppressed rows for leading_causes',
    );
    expect(leadingNotice).not.toContain('pass show_hidden_rows: true');

    const ctxUnhidden = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(
      queryWonder.input.parse({ group_by: ['year'], show_hidden_rows: true }),
      ctxUnhidden,
    );
    expect(getEnrichment(ctxUnhidden).notice ?? '').not.toContain('pass show_hidden_rows: true');
  });

  it('notes that show_hidden_rows has no effect on leading_causes even when WONDER sends no hidden-rows message', async () => {
    mockQuery.mockResolvedValue({
      ...sampleResult,
      messages: [
        'When you group results by 15 Leading Causes, results are sorted by death count. Furthermore, total rows, zero rows, suppressed rows, and Percent of Total are not available.',
      ],
    });
    const ctxLeading = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(
      queryWonder.input.parse({ group_by: ['leading_causes'], show_hidden_rows: true }),
      ctxLeading,
    );
    const notice = getEnrichment(ctxLeading).notice ?? '';
    expect(notice).toContain('show_hidden_rows: true has no effect');
    expect(notice).toContain('leading_causes');
  });

  it('documents month_start on stagedTable output description', () => {
    expect(queryWonder.output.shape.stagedTable.description).toContain('month_start');
  });

  it('enriches with a human-readable query summary', async () => {
    mockQuery.mockResolvedValue(sampleResult);
    const ctx = createMockContext({ errors: queryWonder.errors });
    const input = queryWonder.input.parse({ group_by: ['year', 'sex'], cause_icd10: 'C00-C97' });
    await queryWonder.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('grouped by year, sex');
    expect(enrichment.effectiveQuery).toContain('cause C00-C97');
    expect(enrichment.notice).toBeUndefined();
  });

  it('notices when no rows matched', async () => {
    mockQuery.mockResolvedValue({ ...sampleResult, rows: [], rowCount: 0 });
    const ctx = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(queryWonder.input.parse({ group_by: ['year'] }), ctx);
    expect(getEnrichment(ctx).notice).toContain('No rows matched');
  });

  it('returns the hidden-row messages and warns that the row set is filtered', async () => {
    /**
     * A row CDC hid never reaches `rows`, and nothing in the table marks the gap — without
     * this the caller cannot tell a stratum with no deaths from one that was dropped.
     */
    mockQuery.mockResolvedValue({ ...sampleResult, messages: HIDDEN_ROW_MESSAGES });
    const ctx = createMockContext({ errors: queryWonder.errors });
    const result = await queryWonder.handler(queryWonder.input.parse({ group_by: ['year'] }), ctx);

    expect(result.messages).toEqual(HIDDEN_ROW_MESSAGES);
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain('CDC withheld whole rows');
    expect(notice).toContain('Rows with zero Deaths are hidden.');
    expect(notice).toContain('Rows with suppressed Deaths are hidden.');
    expect(notice).toContain('partial');
  });

  it('leaves the notice alone when the messages are not about withheld rows', async () => {
    mockQuery.mockResolvedValue({
      ...sampleResult,
      messages: ['Totals are not available for these results due to suppression constraints.'],
    });
    const ctx = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(queryWonder.input.parse({ group_by: ['year'] }), ctx);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('does not read an empty result as "nothing matched" when rows were withheld', async () => {
    /** Every matching stratum can be hidden, which reads as zero rows and means the opposite. */
    mockQuery.mockResolvedValue({
      ...sampleResult,
      rows: [],
      rowCount: 0,
      messages: HIDDEN_ROW_MESSAGES,
    });
    const ctx = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(queryWonder.input.parse({ group_by: ['year'] }), ctx);
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain('not evidence that nothing matched');
    expect(notice).not.toContain('No rows matched');
  });

  describe('which rows CDC said it withheld', () => {
    /**
     * A stratum CDC hides for recording zero deaths takes nothing from the deaths in rows; one
     * hidden for a suppressed count does. The notice keys on which message CDC sent, so a true
     * zero never reads as hidden data that a wider query might uncover.
     */
    const TOTALS_UNAVAILABLE =
      'Totals are not available for these results due to suppression constraints.';
    const PARTIAL = 'treat counts, rankings, and completeness claims drawn from rows as partial';

    async function noticeFor(
      messages: string[],
      rows = sampleResult.rows,
      fields: Record<string, unknown> = {},
    ) {
      mockQuery.mockResolvedValue({ ...sampleResult, rows, rowCount: rows.length, messages });
      const ctx = createMockContext({ errors: queryWonder.errors });
      const result = await queryWonder.handler(
        queryWonder.input.parse({ group_by: ['year'], ...fields }),
        ctx,
      );
      return { result, notice: getEnrichment(ctx).notice ?? '' };
    }

    it('reads an empty table with only zero-death rows hidden as no deaths recorded, once', async () => {
      /**
       * An empty table has no rows to sum, so the hidden-rows clause (its "deaths summed from
       * rows are complete") would only restate the empty-table sentence a second time.
       */
      const { result, notice } = await noticeFor([ZERO_ROWS_HIDDEN], []);

      expect(notice).toBe(
        'No rows came back because CDC recorded no deaths for this combination: the only rows it reported withholding are strata with zero deaths.',
      );
      expect(result.messages).toEqual([ZERO_ROWS_HIDDEN]);
    });

    it.each([
      ['the suppressed-deaths message alone', [TOTALS_UNAVAILABLE, SUPPRESSED_ROWS_HIDDEN]],
      ['both hidden-row messages', HIDDEN_ROW_MESSAGES],
      ['a hidden-row message naming neither kind', ['Rows with incomplete records are hidden.']],
    ])('keeps the suppression wording on an empty table with %s', async (_label, messages) => {
      const { result, notice } = await noticeFor(messages, []);

      expect(notice).toContain('not evidence that nothing matched');
      expect(notice).toContain('Widen the query');
      expect(notice).toContain(PARTIAL);
      expect(notice).not.toMatch(/recorded no deaths|summed from rows are complete/);
      expect(result.messages).toEqual(messages);
    });

    it('tells a non-empty table with only zero-death rows hidden that its deaths are complete', async () => {
      const { notice } = await noticeFor([ZERO_ROWS_HIDDEN]);

      expect(notice).toContain('CDC withheld whole rows from this table');
      expect(notice).toContain(ZERO_ROWS_HIDDEN);
      expect(notice).toContain('recorded zero deaths');
      expect(notice).toContain('deaths summed from rows are complete');
      expect(notice).not.toMatch(/partial|suppress|may have been dropped/i);
      expect(notice).not.toContain('recorded no deaths for this combination');
    });

    it('keeps the hidden-rows clause on a page past the end of a table that has rows', async () => {
      /** The page is empty but the table is not: its deaths still sum, so the reading stays. */
      const { notice } = await noticeFor([ZERO_ROWS_HIDDEN], sampleResult.rows, { offset: 5 });

      expect(notice).toContain('offset 5 is past the end of this table');
      expect(notice).toContain(`CDC withheld whole rows from this table — ${ZERO_ROWS_HIDDEN}`);
      expect(notice).toContain('deaths summed from rows are complete');
      expect(notice).not.toContain('recorded no deaths for this combination');
    });

    it.each([
      ['the suppressed-deaths message alone', [SUPPRESSED_ROWS_HIDDEN]],
      ['a hidden-row message naming neither kind', ['Rows with incomplete records are hidden.']],
    ])('keeps the partial wording on a non-empty table with %s', async (_label, messages) => {
      const { notice } = await noticeFor(messages);

      expect(notice).toContain('may have been dropped rather than unobserved');
      expect(notice).toContain(PARTIAL);
      expect(notice).not.toMatch(/recorded zero deaths|summed from rows are complete/);
    });

    it('keys the wording on the message alone, never on the cause filter or the row count', async () => {
      const filtered = await noticeFor([ZERO_ROWS_HIDDEN], [], {
        cause_icd10: 'C61',
        sex: 'female',
      });
      const unfiltered = await noticeFor([ZERO_ROWS_HIDDEN], []);
      expect(filtered.notice).toBe(unfiltered.notice);

      const oneRow = await noticeFor([SUPPRESSED_ROWS_HIDDEN], sampleResult.rows.slice(0, 1));
      const twoRows = await noticeFor([SUPPRESSED_ROWS_HIDDEN]);
      expect(oneRow.notice).toContain(PARTIAL);
      expect(twoRows.notice).toContain(PARTIAL);
    });
  });

  it('notices when cells were suppressed', async () => {
    mockQuery.mockResolvedValue({
      ...sampleResult,
      cellNotes: [
        { row: 0, column: 'deaths', token: 'Suppressed' },
        { row: 1, column: 'deaths', token: 'Suppressed' },
        { row: 1, column: 'crude_rate', token: 'Suppressed' },
      ],
      suppressedCount: 3,
    });
    const ctx = createMockContext({ errors: queryWonder.errors });
    await queryWonder.handler(queryWonder.input.parse({ group_by: ['year'] }), ctx);
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain('3 cell(s) were withheld');
    // Suppression is withholding — it must never be tallied with the tokens that are not.
    expect(notice).not.toContain('not suppressed for confidentiality');
    expect(notice).not.toContain('Suppressed (3 cells)');
  });

  it('returns cellNotes and notices an unreliable cell as a rate the token replaced', async () => {
    mockQuery.mockResolvedValue(unreliableResult);
    const ctx = createMockContext({ errors: queryWonder.errors });
    const result = await queryWonder.handler(
      queryWonder.input.parse({ group_by: ['age_group'], cause_icd10: 'E11' }),
      ctx,
    );

    expect(result.cellNotes).toEqual([{ row: 0, column: 'crude_rate', token: 'Unreliable' }]);
    expect(result.suppressedCount).toBe(0);
    expect(getEnrichment(ctx).notice).toBe(
      "CDC returned a status token instead of a number for some cells — Unreliable (1 cell): no rate shown — CDC flags the rate as statistically unstable and puts the token in its place (on D76, when it is computed from 20 or fewer deaths), while the row's deaths and population stand. Those cells are null for the reason given, not suppressed for confidentiality; cellNotes gives the row index and column of each.",
    );
  });

  describe('the Unreliable criterion of the database queried', () => {
    /** CDC's caveat on each database, as its responses carry it. */
    const DEATH_COUNT = 'when it is computed from 20 or fewer deaths';
    const INTERVAL_WIDTH =
      'when its 95% confidence interval is wider than 160% of the rate, whatever the death count';

    it.each([
      ['underlying_1999_2020', 'D76', DEATH_COUNT],
      ['multiple_1999_2020', 'D77', DEATH_COUNT],
      ['underlying_2018_2024', 'D158', INTERVAL_WIDTH],
      ['multiple_2018_2024', 'D157', INTERVAL_WIDTH],
      ['provisional', 'D176', INTERVAL_WIDTH],
    ] as const)('states %s’s rule in the notice and in content[]', async (database, id, rule) => {
      mockQuery.mockResolvedValue({ ...unreliableResult, database: id });
      const result = await runToolContract(queryWonder, {
        database,
        group_by: ['age_group'],
        year_range: { from: 2019, to: 2019 },
      });
      const criterion = `(on ${id}, ${rule})`;
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(criterion),
      });
      const text = contentText(result);
      expect(text).toContain('| 15-24 years | 10 | 42687510 | Unreliable |');
      expect(text).toContain('Unreliable (1 cell): no rate shown');
      expect(text.split(criterion)).toHaveLength(2);
    });

    it('never calls an Unreliable rate published on any surface that names the token', () => {
      const naming = proseSurfaces().filter(([, text]) => text.includes('Unreliable'));
      expect(naming.map(([field]) => field)).toContain('output.cellNotes.items.token');
      for (const [field, text] of naming) {
        expect(text, field).not.toMatch(/published, not withheld|fewer than 20 deaths/);
      }
    });

    it('states each database’s rule on the token description', () => {
      const token = queryWonder.output.shape.cellNotes.element.shape.token.description ?? '';
      expect(token).toContain('D76 and D77 when it is computed from 20 or fewer deaths');
      expect(token).toContain(`D176, D158, and D157 ${INTERVAL_WIDTH}`);
    });
  });

  describe('each restated fact lives on the field it governs', () => {
    /**
     * Every client loads tools/list before its first call, so a fact stated on several fields
     * costs each session its bytes several times and leaves the copies free to drift. Each fact
     * here has one home; the notice and content[] still state what applies to the response in
     * hand, the Unreliable rule of the database queried included.
     */
    it.each([
      ['month rows carry deaths only', /(?:returns|carry) deaths only/, 'input.group_by'],
      ['cause_icd10 takes a row’s cause_code', /cause_icd10 (?:takes|accepts)/, 'input.group_by'],
      ['cause_113 rows nest', /nested|across levels|already counted/, 'input.group_by'],
      ['a coarser level adds nothing to the bound', /adds? nothing/, 'input.group_by'],
      ['the table bound', /10,000 or fewer|more than 10,000 rows/, 'input.group_by'],
      [
        'the per-call ceiling',
        /at most 10,000 rows|per-call ceiling|the most one call returns/,
        'input.limit',
      ],
      [
        'every page carries the same caveats and messages',
        /every page|whichever page/,
        'input.limit',
      ],
      [
        'the per-database Unreliable rule',
        /20 or fewer deaths|wider than 160%/,
        'output.cellNotes.items.token',
      ],
      ['CDC hides whole rows', /are hidden|drops whole rows/, 'output.messages'],
    ] as const)('states that %s on one field', (_fact, pattern, home) => {
      expect(fieldsStating(pattern)).toEqual([home]);
    });

    it('names 10,000 only on the two fields whose rules it bounds', () => {
      expect(fieldsStating(/10,000/)).toEqual(['input.group_by', 'input.limit']);
    });

    it('gives the list-entry ICD-10 code a description of its own', () => {
      for (const field of ['cause_icd10', 'mcd_icd10']) {
        const entry = fieldsStating(/^ICD-10 code or range\.$/).filter((f) =>
          f.startsWith(`input.${field}`),
        );
        expect(entry, field).toEqual([`input.${field}.anyOf.3.items.anyOf.1`]);
      }
    });
  });

  it('forwards a service McpError through ctx.fail with its declared reason', async () => {
    mockQuery.mockRejectedValue(
      validationError('CDC WONDER rejected the request: bad code', { reason: 'invalid_query' }),
    );
    const err = await contractRejection({ group_by: ['year'] });
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      recovery: { hint: INVALID_QUERY_HINT },
    });
  });

  describe('database-conditional rejections', () => {
    /**
     * Every check runs in the handler rather than a Zod refinement. A refinement contributes
     * nothing to the emitted JSON Schema and fails argument parsing as a -32602
     * `invalid_arguments` envelope before the handler runs, out of reach of the declared
     * reason and its recovery hint — the defect #27 corrected for
     * cdc_discover_datasets. These cases pin the handler-level behaviour: a declared reason,
     * the contract recovery attached, and a message that names the way out.
     */
    function passingContext() {
      return createMockContext({ errors: queryWonder.errors });
    }

    it('rejects a year range outside the selected database, naming that database’s span', async () => {
      const err = await contractRejection({
        group_by: ['year'],
        year_range: { from: 2021, to: 2024 },
      });

      expect(err.data).toMatchObject({
        reason: 'invalid_query',
        recovery: { hint: INVALID_QUERY_HINT },
      });
      expect(err.message).toContain('1999–2020');
      expect(err.message).toContain('2021–2024');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('accepts a year range the selected database does hold but the default does not', async () => {
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D176' });
      const ctx = passingContext();
      const input = queryWonder.input.parse({
        database: 'provisional',
        group_by: ['year'],
        year_range: { from: 2021, to: 2024 },
      });
      await queryWonder.handler(input, ctx);
      expect(mockQuery).toHaveBeenCalled();
    });

    it.each(['underlying_1999_2020', 'underlying_2018_2024'] as const)(
      'rejects mcd_icd10 against %s and names the databases that accept it',
      async (database) => {
        const err = await contractRejection({
          database,
          group_by: ['year'],
          mcd_icd10: 'J00-J98',
        });

        expect(err.data).toMatchObject({
          reason: 'invalid_query',
          recovery: { hint: INVALID_QUERY_HINT },
        });
        expect(err.message).toContain('multiple_1999_2020');
        expect(err.message).toContain('provisional');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it.each(['multiple_1999_2020', 'multiple_2018_2024', 'provisional'] as const)(
      'accepts mcd_icd10 against %s',
      async (database) => {
        mockQuery.mockResolvedValue(sampleResult);
        const ctx = passingContext();
        const input = queryWonder.input.parse({
          database,
          group_by: ['year'],
          mcd_icd10: 'J00-J98',
        });
        await queryWonder.handler(input, ctx);
        expect(mockQuery).toHaveBeenCalled();
      },
    );

    it.each([
      ['underlying_1999_2020', 'cause_icd10'],
      ['underlying_2018_2024', 'cause_icd10'],
      ['multiple_1999_2020', 'mcd_icd10'],
      ['multiple_2018_2024', 'mcd_icd10'],
    ] as const)(
      'rejects the withheld-cause marker on %s (%s) and names the database that holds it',
      async (database, field) => {
        /**
         * WONDER's own rejection calls `999--999` an invalid ICD-10 code and points at the
         * finder tool, which reads as "no such code" when the code is real on another database.
         */
        const err = await contractRejection({
          database,
          group_by: ['year'],
          [field]: '999--999',
        });

        expect(err.data).toMatchObject({
          reason: 'invalid_query',
          recovery: { hint: INVALID_QUERY_HINT },
        });
        // The enum value, not just the word — the message has to be actionable as an input.
        expect(err.message).toContain('database "provisional"');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it.each(['cause_icd10', 'mcd_icd10'] as const)(
      'accepts the withheld-cause marker as %s on the provisional database',
      async (field) => {
        mockQuery.mockResolvedValue({ ...sampleResult, database: 'D176' });
        const ctx = passingContext();
        const input = queryWonder.input.parse({
          database: 'provisional',
          group_by: ['year'],
          [field]: '999--999',
        });
        await queryWonder.handler(input, ctx);
        expect(mockQuery).toHaveBeenCalledWith(
          expect.objectContaining(
            field === 'cause_icd10' ? { causeIcd10: ['999--999'] } : { mcdIcd10: ['999--999'] },
          ),
          ctx.signal,
        );
      },
    );

    it('warns that an unfiltered multiple-cause database repeats its underlying-cause twin', async () => {
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D77' });
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({ database: 'multiple_1999_2020', group_by: ['year'] }),
        ctx,
      );
      const notice = getEnrichment(ctx).notice ?? '';
      expect(notice).toContain('D76');
      expect(notice).toContain('mcd_icd10');
    });

    it('drops the twin notice once mcd_icd10 gives the database something its twin cannot do', async () => {
      /**
       * The notice says the selected database is repeating its twin's figures. With a
       * multiple-cause filter that is false — the counts diverge — and pointing the caller at
       * the underlying-cause database would send them to a query that cannot express the
       * question they asked.
       */
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D77' });
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({
          database: 'multiple_1999_2020',
          group_by: ['year'],
          mcd_icd10: 'J00-J98',
        }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('stays quiet about a twin on the provisional database, which has none', async () => {
      /**
       * Provisional runs past where the final databases stop, so selecting it is never a no-op.
       * The range stops before the partial latest year, so no reporting-lag clause fires either.
       */
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D176' });
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({
          database: 'provisional',
          group_by: ['year'],
          year_range: { from: 2018, to: 2024 },
        }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('the provisional database’s reporting lag', () => {
    /** The provisional database's last year: the current year, computed per call. */
    const CURRENT_YEAR = wonderYearSpan('provisional').latestAvailableYear;

    async function noticeFor(input: Record<string, unknown>, result: Partial<WonderResult> = {}) {
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D176', ...result });
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({ database: 'provisional', ...input }),
        ctx,
      );
      return getEnrichment(ctx).notice;
    }

    it('names the partial year whatever group_by holds, since a sum hides its label', async () => {
      const notice = await noticeFor(
        { group_by: ['sex'], year_range: { from: 2025, to: 2026 } },
        { dataThrough: '2026-10-17' },
      );
      expect(notice).toBe(
        "The provisional database holds 2026 only through October 17, 2026: deaths for 2026 cover part of the year while its population is the full-year estimate, so counts and rates that include 2026 read low, and neither compares with a finished year's.",
      );
    });

    it('names the month a month grouping ends in as partial, unless the data runs to its last day', async () => {
      const partialYear = (through: string) =>
        `The provisional database holds 2026 only through ${through}, 2026: deaths for 2026 cover part of the year while its population is the full-year estimate, so counts and rates that include 2026 read low, and neither compares with a finished year's.`;
      expect(
        await noticeFor(
          { group_by: ['year', 'month'], year_range: { from: 2026, to: 2026 } },
          { dataThrough: '2026-10-17' },
        ),
      ).toBe(
        `${partialYear('October 17')} October 2026, the month that date falls in, is itself partial, so its deaths read low beside a full month's.`,
      );
      expect(
        await noticeFor(
          { group_by: ['month'], year_range: { from: 2026, to: 2026 } },
          { dataThrough: '2026-10-31' },
        ),
      ).toBe(partialYear('October 31'));
    });

    it('says nothing for a range that ends before the withheld window’s year', async () => {
      // Data through October 17, 2026 puts the cutoff at May 2, 2026; 2025 is finished and whole.
      const notice = await noticeFor(
        { cause_icd10: 'X42', year_range: { from: 2018, to: 2025 } },
        { dataThrough: '2026-10-17' },
      );
      expect(notice).toBeUndefined();
    });

    it('names the cutoff for a finished year that a January data-through date reaches back into', async () => {
      /** Data through January 8, 2026 withholds causes from July 24, 2025 on. */
      const notice = await noticeFor(
        { cause_icd10: 'X40-X49', year_range: { from: 2024, to: 2025 } },
        { dataThrough: '2026-01-08' },
      );
      expect(notice).toBe(
        'CDC withholds the cause of external-cause (V01-Y89), sudden-death (R95, R96) and drug-poisoning (T36-T50) deaths after July 24, 2025 — the 24 weeks before January 8, 2026 — counting them under "999--999" until their cause is released, so the cause filter here misses them and its counts and rates for any period after July 24, 2025 run low. Query cause_icd10 "999--999" on this database for the count withheld across all three: it spans every withheld cause at once, so it bounds what any one filter or cause row is missing and is never added to that filter\'s or row\'s count.',
      );
      expect(
        await noticeFor(
          { cause_icd10: 'X40-X49', year_range: { from: 2018, to: 2024 } },
          { dataThrough: '2026-01-08' },
        ),
      ).toBeUndefined();
    });

    it.each([
      ['a chapter holding the sudden-death codes', { cause_icd10: 'R00-R99' }, true],
      ['an external-cause code in a list', { cause_icd10: ['I21', 'W01'] }, true],
      ['drug poisoning as a listed cause', { mcd_icd10: 'T40.1' }, true],
      ['no cause filter', {}, false],
      ['a cause outside the withheld spans', { cause_icd10: 'I00-I99' }, false],
      ['a listed cause outside them', { mcd_icd10: 'J09-J18' }, false],
      ['the withheld-cause marker', { cause_icd10: '999--999' }, false],
    ] as const)('adds the withheld-cause clause for %s: %s', async (_label, filter, expected) => {
      const notice = await noticeFor(
        { ...filter, year_range: { from: 2025, to: 2026 } },
        { dataThrough: '2026-10-17' },
      );
      expect(notice).toContain('The provisional database holds 2026 only through October 17, 2026');
      const lag = 'after May 2, 2026 — the 24 weeks before October 17, 2026';
      expect(notice).toEqual(
        expected ? expect.stringContaining(lag) : expect.not.stringContaining(lag),
      );
    });

    it('words both clauses without dates when the response names no data-through date', async () => {
      const notice = await noticeFor({ cause_icd10: 'X42' });
      expect(notice).toBe(
        `The provisional database holds ${CURRENT_YEAR}, the current year, only through its latest weekly update: deaths for ${CURRENT_YEAR} cover part of the year while its population is the full-year estimate, so counts and rates that include ${CURRENT_YEAR} read low, and neither compares with a finished year's. CDC withholds the cause of external-cause (V01-Y89), sudden-death (R95, R96) and drug-poisoning (T36-T50) deaths in the 24 weeks before the provisional data ends, counting them under "999--999" until their cause is released, so the cause filter here misses them and its counts and rates for those weeks run low. Query cause_icd10 "999--999" on this database for the count withheld across all three: it spans every withheld cause at once, so it bounds what any one filter or cause row is missing and is never added to that filter's or row's count.`,
      );
      expect(
        await noticeFor({ cause_icd10: 'X42', year_range: { from: 2018, to: CURRENT_YEAR - 1 } }),
      ).toBeUndefined();
    });

    it('never fires on a final database, whatever its response carries', async () => {
      mockQuery.mockResolvedValue({ ...sampleResult, database: 'D158', dataThrough: '2024-12-31' });
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({ database: 'underlying_2018_2024', cause_icd10: 'X42' }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('carries both clauses after the page position when the page is cut', async () => {
      mockQuery.mockResolvedValue({
        ...sampleResult,
        database: 'D176',
        dataThrough: '2026-10-17',
      });
      const result = await runToolContract(queryWonder, {
        database: 'provisional',
        cause_icd10: 'X42',
        year_range: { from: 2025, to: 2026 },
        limit: 1,
      });
      const sc = result.structuredContent as { notice: string; nextOffset: number };
      expect(sc.nextOffset).toBe(1);
      expect(sc.notice.startsWith('Showing rows 1–1 of 2.')).toBe(true);
      const partial = sc.notice.indexOf('The provisional database holds 2026');
      const lag = sc.notice.indexOf('CDC withholds the cause');
      expect(partial).toBeGreaterThan(0);
      expect(lag).toBeGreaterThan(partial);
      const text = contentText(result);
      expect(text).toContain('after May 2, 2026 — the 24 weeks before October 17, 2026');
    });

    describe('cause groupings', () => {
      /**
       * Grouped by underlying cause inside the window, CDC moves the withheld deaths out of
       * their own cause's row — a chapter grouping returns a 999--999 row beside an undercounted
       * V01-Y89 chapter — so the rows run low exactly as a filtered count does.
       */
      const GROUPING_CLAUSE = (dims: string) =>
        `CDC withholds the cause of external-cause (V01-Y89), sudden-death (R95, R96) and drug-poisoning (T36-T50) deaths after May 2, 2026 — the 24 weeks before October 17, 2026 — counting them under "999--999" until their cause is released, so the ${dims} rows for those causes miss them and their counts and rates for any period after May 2, 2026 run low — the withheld deaths fill a row of their own by ICD chapter or sub-chapter, and a ranking across causes places those causes lower than their full count would. Query cause_icd10 "999--999" on this database for the count withheld across all three: it spans every withheld cause at once, so it bounds what any one filter or cause row is missing and is never added to that filter's or row's count.`;
      const FILTER_CLAUSE =
        'so the cause filter here misses them and its counts and rates for any period after May 2, 2026 run low.';

      it.each(['icd_chapter', 'icd_subchapter', 'cause_113', 'leading_causes', 'injury_intent'])(
        'adds the withheld-cause clause to %s with no cause filter',
        async (dim) => {
          const notice = await noticeFor(
            { group_by: [dim], year_range: { from: 2026, to: 2026 } },
            { dataThrough: '2026-10-17' },
          );
          expect(notice).toContain(GROUPING_CLAUSE(dim));
        },
      );

      it('names every cause grouping in the clause, and only those', async () => {
        const notice = await noticeFor(
          { group_by: ['icd_chapter', 'sex', 'cause_113'], year_range: { from: 2026, to: 2026 } },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toContain(GROUPING_CLAUSE('icd_chapter and cause_113'));
      });

      it.each([
        ['an underlying-cause filter clear of the withheld spans', { cause_icd10: 'C00-D48' }],
        ['the withheld-cause marker itself', { cause_icd10: '999--999' }],
      ] as const)('leaves the clause off for %s', async (_label, filter) => {
        const notice = await noticeFor(
          { group_by: ['icd_subchapter'], ...filter, year_range: { from: 2026, to: 2026 } },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).not.toContain('CDC withholds the cause');
      });

      it('keeps the filter wording when the filter reaches a withheld cause too', async () => {
        const notice = await noticeFor(
          {
            group_by: ['icd_subchapter'],
            cause_icd10: 'V01-Y89',
            year_range: { from: 2026, to: 2026 },
          },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toContain(FILTER_CLAUSE);
        expect(notice).not.toContain('rows for those causes');
      });

      it('takes the grouping wording beside a listed-cause filter that reaches nothing withheld', async () => {
        // A death with influenza listed and an external underlying cause still leaves its chapter.
        const notice = await noticeFor(
          { group_by: ['icd_chapter'], mcd_icd10: 'J09-J18', year_range: { from: 2026, to: 2026 } },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toContain(GROUPING_CLAUSE('icd_chapter'));
      });

      it.each(['hispanic_origin', 'month', 'year'])(
        'adds no withheld-cause clause to %s, which does not partition by cause',
        async (dim) => {
          const notice = await noticeFor(
            { group_by: [dim], year_range: { from: 2026, to: 2026 } },
            { dataThrough: '2026-10-17' },
          );
          expect(notice).toContain('The provisional database holds 2026 only through');
          expect(notice).not.toContain('CDC withholds the cause');
        },
      );

      it('suppresses the unhidden-zero warning on provisional leading_causes even when show_hidden_rows is true', async () => {
        const notice = await noticeFor(
          {
            group_by: ['leading_causes'],
            year_range: { from: 2026, to: 2026 },
            show_hidden_rows: true,
          },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toContain('CDC withholds the cause');
        expect(notice).not.toContain('withheld or none, not confirmed zero deaths');
      });

      it('adds the unhidden-zero warning on provisional cause groupings when show_hidden_rows is true', async () => {
        const notice = await noticeFor(
          {
            group_by: ['icd_chapter'],
            year_range: { from: 2026, to: 2026 },
            show_hidden_rows: true,
          },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toContain(
          'With show_hidden_rows enabled, strata covering time after May 2, 2026 return 0 deaths rather than "Suppressed" while their cause is withheld — a 0 there means withheld or none, not confirmed zero deaths.',
        );
      });

      it('adds no clause for years that end before the window', async () => {
        const notice = await noticeFor(
          { group_by: ['icd_chapter'], year_range: { from: 2018, to: 2025 } },
          { dataThrough: '2026-10-17' },
        );
        expect(notice).toBeUndefined();
      });
    });
  });

  describe('cause, origin and month groupings', () => {
    /** One query's notice, or the error the handler raised before calling the service. */
    async function run(input: Record<string, unknown>, result: Partial<WonderResult> = {}) {
      mockQuery.mockResolvedValue({ ...sampleResult, ...result });
      const ctx = createMockContext({ errors: queryWonder.errors });
      const output = await queryWonder.handler(queryWonder.input.parse(input), ctx);
      return { output, notice: z.string().optional().parse(getEnrichment(ctx).notice) };
    }

    const NESTING =
      'Rows grouped by cause_113 nest: cause_level gives each cause\'s depth in CDC\'s 113-cause list, and a cause below level 1 is part of the cause one level up that contains it — "Respiratory tuberculosis (A16)" within "#Tuberculosis (A16-A19)" — so its deaths are counted in that row too, and summing deaths across levels counts them more than once.';

    const CAUSE_113_ROWS = {
      rows: [
        {
          cause_113: '#Tuberculosis (A16-A19)',
          cause_level: 1,
          deaths: 526,
          population: 328239523,
          crude_rate: 0.2,
        },
        {
          cause_113: 'Respiratory tuberculosis (A16)',
          cause_level: 2,
          deaths: 346,
          population: 328239523,
          crude_rate: 0.1,
        },
      ],
      rowCount: 2,
      columns: ['cause_113', 'deaths', 'population', 'crude_rate'],
    } satisfies Partial<WonderResult>;

    it('says the cause_113 rows nest, and nothing of the kind for any other grouping', async () => {
      expect((await run({ group_by: ['cause_113'] }, CAUSE_113_ROWS)).notice).toBe(NESTING);
      expect((await run({ group_by: ['icd_subchapter'] })).notice).toBeUndefined();
    });

    it('leaves the nesting clause off a table with no rows', async () => {
      const { notice } = await run({ group_by: ['cause_113'] }, { rows: [], rowCount: 0 });
      expect(notice).not.toContain('nest');
      expect(notice).toContain('No rows matched');
    });

    it('places the nesting clause after the flagged cells and before the twin database', async () => {
      const { notice = '' } = await run(
        { database: 'multiple_1999_2020', group_by: ['cause_113'], limit: 1 },
        {
          ...CAUSE_113_ROWS,
          database: 'D77',
          messages: HIDDEN_ROW_MESSAGES,
          cellNotes: [{ row: 0, column: 'crude_rate', token: 'Not Applicable' }],
        },
      );
      const order = [
        'Showing rows 1–1 of 2.',
        'CDC withheld whole rows',
        'CDC returned a status token',
        'Rows grouped by cause_113 nest',
        'D77 records every cause listed',
      ].map((clause) => notice.indexOf(clause));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('places the nesting clause before the provisional partial-year and lag clauses', async () => {
      const { notice = '' } = await run(
        { database: 'provisional', group_by: ['cause_113'], year_range: { from: 2026, to: 2026 } },
        { ...CAUSE_113_ROWS, database: 'D176', dataThrough: '2026-10-17' },
      );
      const nesting = notice.indexOf('Rows grouped by cause_113 nest');
      const partial = notice.indexOf('The provisional database holds 2026');
      const lag = notice.indexOf('CDC withholds the cause');
      expect(nesting).toBe(0);
      expect(partial).toBeGreaterThan(nesting);
      expect(lag).toBeGreaterThan(partial);
    });

    it('passes each new grouping through to the service in the order given', async () => {
      await run({ group_by: ['hispanic_origin', 'month', 'injury_intent'] });
      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({ groupBy: ['hispanic_origin', 'month', 'injury_intent'] }),
        expect.anything(),
      );
    });

    it('renders cause_code and cause_level as columns of the content[] table', () => {
      const text = (
        queryWonder.format!({
          ...sampleResult,
          rows: [
            {
              icd_chapter: 'Neoplasms',
              cause_code: 'C00-D48',
              deaths: 615191,
              population: 328239523,
              crude_rate: 187.4,
            },
          ],
          rowCount: 1,
        })[0] as { text: string }
      ).text;
      expect(text).toContain('| icd_chapter | cause_code | deaths | population | crude_rate |');
      expect(text).toContain('| Neoplasms | C00-D48 | 615191 | 328239523 | 187.4 |');
      const levels = (
        queryWonder.format!({ ...sampleResult, ...CAUSE_113_ROWS, cellNotes: [] })[0] as {
          text: string;
        }
      ).text;
      expect(levels).toContain('| cause_113 | cause_level | deaths | population | crude_rate |');
      expect(levels).toContain('| Respiratory tuberculosis (A16) | 2 | 346 | 328239523 | 0.1 |');
    });
  });

  describe('row pagination', () => {
    /**
     * Six rows of a year × sex breakdown with two flagged cells at known indices — an
     * Unreliable rate on row 1 and a Suppressed death count on row 4. The distance between
     * them is what a page has to survive: `format()` looks a token up by render index, so a
     * page sliced without re-basing `cellNotes` paints the row-1 token onto whichever row
     * happens to sit at index 1 of that page.
     */
    const pagedResult: WonderResult = {
      ...sampleResult,
      rows: [
        { year: '2019', sex: 'Female', deaths: 100, population: 1000, crude_rate: 10 },
        { year: '2019', sex: 'Male', deaths: 110, population: 1000, crude_rate: null },
        { year: '2020', sex: 'Female', deaths: 120, population: 1000, crude_rate: 12 },
        { year: '2020', sex: 'Male', deaths: 130, population: 1000, crude_rate: 13 },
        { year: '2021', sex: 'Female', deaths: null, population: 1000, crude_rate: null },
        { year: '2021', sex: 'Male', deaths: 160, population: 1000, crude_rate: 16 },
      ],
      rowCount: 6,
      caveats: ['Population figures are bridged-race estimates.'],
      cellNotes: [
        { row: 1, column: 'crude_rate', token: 'Unreliable' },
        { row: 4, column: 'deaths', token: 'Suppressed' },
      ],
      messages: HIDDEN_ROW_MESSAGES,
      suppressedCount: 1,
      columns: ['year', 'sex', 'deaths', 'population', 'crude_rate'],
    };

    /** Run the tool over `pagedResult` with the given page inputs. */
    async function page(fields: Record<string, unknown>) {
      mockQuery.mockResolvedValue(pagedResult);
      const ctx = createMockContext({ errors: queryWonder.errors });
      const result = await queryWonder.handler(
        queryWonder.input.parse({ group_by: ['year', 'sex'], ...fields }),
        ctx,
      );
      return { result, enrichment: getEnrichment(ctx) };
    }

    it('returns a table under the row ceiling whole when limit and offset are omitted', async () => {
      const { result, enrichment } = await page({});

      expect(result.rows).toEqual(pagedResult.rows);
      expect(result.rowCount).toBe(6);
      expect(result.cellNotes).toEqual(pagedResult.cellNotes);
      expect(result.suppressedCount).toBe(1);
      expect(result.caveats).toEqual(pagedResult.caveats);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.shown).toBeUndefined();
      expect(enrichment.cap).toBeUndefined();
      expect(enrichment.nextOffset).toBeUndefined();
    });

    it('reports the table total whether or not a page was taken', async () => {
      expect((await page({})).enrichment.totalCount).toBe(6);
      expect((await page({ limit: 2 })).enrichment.totalCount).toBe(6);
      expect((await page({ offset: 4 })).enrichment.totalCount).toBe(6);
    });

    it('bounds the table at limit and points at the next page', async () => {
      const { result, enrichment } = await page({ limit: 3 });

      expect(result.rows).toEqual(pagedResult.rows.slice(0, 3));
      expect(result.rowCount).toBe(3);
      expect(enrichment.totalCount).toBe(6);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(3);
      expect(enrichment.cap).toBe(3);
      expect(enrichment.nextOffset).toBe(3);
      expect(enrichment.notice).toContain('rows 1–3 of 6');
      expect(enrichment.notice).toContain('offset=3');
      expect(enrichment.notice).toContain('or raise limit to pull more per call');
      expect(enrichment.notice).not.toContain('(max');
    });

    it('takes a limit past the table on both surfaces, publishing no maximum for it', async () => {
      mockQuery.mockResolvedValue(pagedResult);
      const result = await runToolContract(queryWonder, {
        group_by: ['year', 'sex'],
        limit: 1_000_000,
      });
      const structured = result.structuredContent as { rowCount: number; truncated?: boolean };
      expect(result.isError).toBeFalsy();
      expect(structured.rowCount).toBe(6);
      expect(structured.truncated).toBeUndefined();

      const text = contentText(result);
      expect(text).toContain('— 6 rows');
      expect(text.split('\n').filter((l) => /^\| 20\d\d \|/.test(l))).toHaveLength(6);
      expect(text).not.toMatch(/nextOffset|truncated/i);

      const schema = z.toJSONSchema(queryWonder.input) as unknown as {
        properties: { limit: { minimum?: number; maximum?: number; description?: string } };
      };
      // Zod publishes an integer's safe-integer bound; nothing tighter.
      expect(schema.properties.limit.maximum ?? Number.MAX_SAFE_INTEGER).toBe(
        Number.MAX_SAFE_INTEGER,
      );
      expect(schema.properties.limit.minimum).toBe(1);
      expect(schema.properties.limit.description).not.toMatch(/5000|5,000/);
    });

    it('continues from an explicit offset', async () => {
      const { result, enrichment } = await page({ limit: 2, offset: 2 });

      expect(result.rows).toEqual(pagedResult.rows.slice(2, 4));
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBe(4);
    });

    it('re-indexes cellNotes to the returned page and recounts suppression from it', async () => {
      /**
       * The parser numbers a cell note against the whole parsed table. A page that carries
       * the table's numbering describes cells it does not contain, and `suppressedCount`
       * then counts withholding that happened somewhere else.
       */
      const { result } = await page({ limit: 3, offset: 3 });

      expect(result.rows).toEqual(pagedResult.rows.slice(3, 6));
      expect(result.cellNotes).toEqual([{ row: 1, column: 'deaths', token: 'Suppressed' }]);
      expect(result.suppressedCount).toBe(1);
    });

    it('leaves a later page carrying only its own notes, with none from an earlier one', async () => {
      const { result } = await page({ limit: 3, offset: 3 });
      expect(result.cellNotes.every((n) => n.token === 'Suppressed')).toBe(true);
      expect(result.cellNotes.map((n) => n.row)).toEqual([1]);
    });

    it('paints each status token on the row it belongs to on a later page', async () => {
      /**
       * The mis-painting this guards: `format()` keys `cellNotes` by render index, so a page
       * whose notes still carry table indices moves the row-1 `Unreliable` marker onto the
       * row sitting at index 1 of the page — a withheld figure and a published-but-unstable
       * one swapped onto healthy rows, with nothing in the output saying so.
       */
      const { result } = await page({ limit: 3, offset: 3 });
      const text = (queryWonder.format!(result)[0] as { type: 'text'; text: string }).text;

      expect(text).toContain('| 2020 | Male | 130 | 1000 | 13 |');
      expect(text).toContain('| 2021 | Female | Suppressed | 1000 |  |');
      expect(text).toContain('| 2021 | Male | 160 | 1000 | 16 |');
      expect(text).not.toContain('Unreliable');
      expect(text).toContain('1 cell(s) withheld by CDC for confidentiality');
    });

    it('renders exactly the page in content[] that structuredContent carries', async () => {
      const { result } = await page({ limit: 2, offset: 1 });
      const text = (queryWonder.format!(result)[0] as { type: 'text'; text: string }).text;
      const dataRows = text.split('\n').filter((l) => /^\| 20\d\d \|/.test(l));

      expect(text).toContain('— 2 rows');
      expect(dataRows).toHaveLength(result.rows.length);
      expect(dataRows[0]).toBe('| 2019 | Male | 110 | 1000 | Unreliable |');
      expect(dataRows[1]).toBe('| 2020 | Female | 120 | 1000 | 12 |');
    });

    it('returns an empty page rather than an error when offset is past the end', async () => {
      const { result, enrichment } = await page({ offset: 20 });

      expect(result.rows).toEqual([]);
      expect(result.rowCount).toBe(0);
      expect(result.cellNotes).toEqual([]);
      expect(result.suppressedCount).toBe(0);
      expect(enrichment.totalCount).toBe(6);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.nextOffset).toBeUndefined();
      expect(enrichment.notice).toContain('past the end');
      // The query matched — an empty page is not an empty result set.
      expect(enrichment.notice).not.toContain('No rows matched');
    });

    it('returns only the remaining rows when offset plus limit runs past the end', async () => {
      const { result, enrichment } = await page({ limit: 5, offset: 4 });

      expect(result.rows).toEqual(pagedResult.rows.slice(4));
      expect(result.rowCount).toBe(2);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.nextOffset).toBeUndefined();
      expect(enrichment.notice).toContain('the end of the table');
    });

    it('returns every row when limit exceeds the table', async () => {
      const { result, enrichment } = await page({ limit: 500 });

      expect(result.rows).toEqual(pagedResult.rows);
      expect(enrichment.totalCount).toBe(6);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.nextOffset).toBeUndefined();
    });

    it('takes the whole remainder when offset is set and limit is omitted', async () => {
      const { result, enrichment } = await page({ offset: 2 });

      expect(result.rows).toEqual(pagedResult.rows.slice(2));
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.nextOffset).toBeUndefined();
    });

    it('reaches every row across a sequence of pages, without gaps or repeats', async () => {
      const seen: unknown[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const { result, enrichment } = await page({ limit: 2, offset });
        seen.push(...result.rows);
        offset = enrichment.nextOffset as number | undefined;
        pages += 1;
      }
      expect(pages).toBe(3);
      expect(seen).toEqual(pagedResult.rows);
    });

    it('keeps caveats and messages whole and identical on every page', async () => {
      /**
       * Both describe the table CDC assembled, not the slice handed back. Scoping them to a
       * page would let a caveat or a hidden-row notice disappear from the page a reader
       * happens to stop on — the disclosure the whole-table notices exist to prevent.
       */
      const first = await page({ limit: 3 });
      const second = await page({ limit: 3, offset: 3 });

      expect(first.result.caveats).toEqual(pagedResult.caveats);
      expect(second.result.caveats).toEqual(first.result.caveats);
      expect(first.result.messages).toEqual(HIDDEN_ROW_MESSAGES);
      expect(second.result.messages).toEqual(first.result.messages);

      for (const { result } of [first, second]) {
        const text = (queryWonder.format!(result)[0] as { type: 'text'; text: string }).text;
        for (const message of HIDDEN_ROW_MESSAGES) expect(text).toContain(message);
        expect(text).toContain('Population figures are bridged-race estimates.');
      }
    });

    it('composes the page guidance with the other notices instead of replacing them', async () => {
      /**
       * `ctx.enrich.truncated()` writes `notice` and last-wins over every other notice call,
       * so the continuation guidance has to arrive carrying the suppression and hidden-row
       * warnings rather than after them.
       */
      const { enrichment } = await page({ limit: 5 });

      expect(enrichment.truncated).toBe(true);
      expect(enrichment.notice).toContain('offset=5');
      expect(enrichment.notice).toContain('withheld by CDC for confidentiality');
      expect(enrichment.notice).toContain('CDC withheld whole rows');
    });

    it('still reads an empty table as "no rows matched" rather than a spent offset', async () => {
      mockQuery.mockResolvedValue({ ...sampleResult, rows: [], rowCount: 0 });
      const ctx = createMockContext({ errors: queryWonder.errors });
      const result = await queryWonder.handler(
        queryWonder.input.parse({ group_by: ['year'], limit: 10 }),
        ctx,
      );

      expect(result.rowCount).toBe(0);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.notice).toContain('No rows matched');
      expect(enrichment.notice).not.toContain('past the end');
    });

    it('counts only the page when tallying suppression and other status tokens', async () => {
      const { result, enrichment } = await page({ limit: 2 });

      expect(result.suppressedCount).toBe(0);
      expect(result.cellNotes).toEqual([{ row: 1, column: 'crude_rate', token: 'Unreliable' }]);
      expect(enrichment.notice).toContain('Unreliable (1 cell)');
      expect(enrichment.notice).not.toContain('withheld by CDC for confidentiality');
    });

    it('leaves limit unset and offset at zero by default', () => {
      const input = queryWonder.input.parse({});
      expect(input.limit).toBeUndefined();
      expect(input.offset).toBe(0);
    });
  });

  describe('input validation', () => {
    it('defaults group_by to year and sex to all', () => {
      const input = queryWonder.input.parse({});
      expect(input.group_by).toEqual(['year']);
      expect(input.sex).toBe('all');
    });

    it('defaults database to the one the tool queried before the selector existed', () => {
      expect(queryWonder.input.parse({}).database).toBe('underlying_1999_2020');
    });

    it('rejects unknown codes and database names', () => {
      expect(() => queryWonder.input.parse({ database: 'D999' })).toThrow();
      expect(() => queryWonder.input.parse({ database: 'natality' })).toThrow();
    });

    it('publishes the minimum year in the schema and leaves the upper year bound to per-call validation', () => {
      /**
       * Dropping `.max()` prevents a long-running process from pinning a startup-time upper bound
       * in JSON Schema; the handler enforces each database's live upper bound per call.
       */
      const schema = z.toJSONSchema(queryWonder.input) as unknown as {
        properties: {
          year_range: {
            properties: {
              from: { minimum: number; maximum?: number };
              to: { minimum: number; maximum?: number };
            };
          };
        };
      };
      const { from, to } = schema.properties.year_range.properties;
      expect(from.minimum).toBe(1999);
      expect(to.minimum).toBe(1999);
      expect(from.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
      expect(to.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('defaults show_hidden_rows to false and documents leading_causes and provisional window caveats', () => {
      expect(queryWonder.input.parse({}).show_hidden_rows).toBe(false);
      const description = queryWonder.input.shape.show_hidden_rows.description ?? '';
      expect(description).toContain('leading_causes');
      expect(description).toContain('provisional');
      expect(description).toContain('24-week');
      expect(queryWonder.input.shape.database.description).toContain(
        '2018 through the latest final year',
      );
      expect(queryWonder.input.shape.database.description).not.toContain('2018–2024');
    });

    it('accepts an ICD-10 range for mcd_icd10 and rejects a malformed one', () => {
      expect(queryWonder.input.parse({ mcd_icd10: 'S00-T98' }).mcd_icd10).toBe('S00-T98');
      expect(queryWonder.input.parse({ mcd_icd10: '' }).mcd_icd10).toBe('');
      expect(() => queryWonder.input.parse({ mcd_icd10: 'respiratory' })).toThrow();
    });

    it('says on the race grouping that the two race families are not comparable', () => {
      /**
       * Bridged race collapses Asian and Pacific Islander into one group; single race splits
       * them and counts "More than one race" as one of its six categories. A reader who
       * splices the two series produces a discontinuity that looks like a finding.
       */
      expect(queryWonder.input.shape.group_by.description).toContain('bridged');
      expect(queryWonder.input.shape.database.description).toContain('not comparable');
    });

    it('says a coarser level grouped beside its finer one adds nothing to the row bound', () => {
      expect(queryWonder.input.shape.group_by.description).toContain(
        'year beside month, and icd_chapter beside icd_subchapter, add nothing to the product',
      );
    });

    it('counts six single-race categories with "More than one race" among them, not six plus one', () => {
      const description = queryWonder.input.shape.group_by.description ?? '';
      expect(description).toContain('six single-race categories');
      expect(description).toContain('More than one race');
      expect(description).not.toMatch(/plus a multiracial/);
    });

    it('tells the caller that concurrent calls queue, each adding about 16 seconds', () => {
      expect(queryWonder.description).toContain('wait their turn');
      expect(queryWonder.description).toContain('each queued call adding about 16 seconds');
      const rateLimited = queryWonder.errors?.find((e) => e.reason === 'rate_limited');
      expect(rateLimited?.recovery).toContain('wait their turn');
      expect(rateLimited?.recovery).toContain('each queued call adding about 16 seconds');
    });

    it('says caveats and messages keep CDC links as Markdown links', () => {
      expect(queryWonder.output.shape.caveats.description).toContain('Markdown links');
      expect(queryWonder.output.shape.messages.description).toContain('Markdown links');
    });

    it('rejects more than four group-by dimensions', () => {
      expect(() =>
        queryWonder.input.parse({ group_by: ['year', 'age_group', 'sex', 'race', 'year'] }),
      ).toThrow();
    });

    it('rejects cause_of_death as a grouping (it is a filter)', () => {
      expect(() => queryWonder.input.parse({ group_by: ['cause_of_death'] })).toThrow();
    });

    it('accepts a valid ICD-10 range and rejects a malformed code', () => {
      expect(queryWonder.input.parse({ cause_icd10: 'C00-C97' }).cause_icd10).toBe('C00-C97');
      expect(() => queryWonder.input.parse({ cause_icd10: 'cancer' })).toThrow();
    });

    it('leaves a reversed year range and a repeated group_by dimension to the handler', async () => {
      /**
       * Rejected at the schema they would fail as `invalid_arguments`, out of reach of the
       * declared `invalid_query` recovery; the handler rejects both before calling the service.
       */
      const expected = { reason: 'invalid_query', recovery: { hint: INVALID_QUERY_HINT } };
      const reversed = await contractRejection({ year_range: { from: 2020, to: 2018 } });
      const repeated = await contractRejection({ group_by: ['sex', 'sex'] });
      expect(reversed.data).toMatchObject(expected);
      expect(repeated.data).toMatchObject(expected);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('deduplicates repeated age groups and cause codes before they reach the service', async () => {
      mockQuery.mockResolvedValue(sampleResult);
      const ctx = createMockContext({ errors: queryWonder.errors });
      await queryWonder.handler(
        queryWonder.input.parse({
          database: 'provisional',
          age_groups: ['25-34', '25-34'],
          cause_icd10: ['X40', 'X40', 'X41'],
          mcd_icd10: 'T40.1',
        }),
        ctx,
      );
      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          ageGroups: ['25-34'],
          causeIcd10: ['X40', 'X41'],
          mcdIcd10: ['T40.1'],
        }),
        ctx.signal,
      );
    });

    it('accepts a cause as one value or a list of them on both cause inputs', () => {
      expect(queryWonder.input.parse({ cause_icd10: ['X40', 'X41'] }).cause_icd10).toEqual([
        'X40',
        'X41',
      ]);
      expect(queryWonder.input.parse({ mcd_icd10: ['T40.1', '999--999'] }).mcd_icd10).toEqual([
        'T40.1',
        '999--999',
      ]);
      expect(queryWonder.input.parse({ cause_icd10: 'X40' }).cause_icd10).toBe('X40');
      expect(() => queryWonder.input.parse({ cause_icd10: [''] })).toThrow();
    });

    it('advertises the list form with its bounds in the input schema', () => {
      const schema = z.toJSONSchema(queryWonder.input) as unknown as {
        properties: Record<
          string,
          { anyOf: { type?: string; minItems?: number; maxItems?: number; description?: string }[] }
        >;
      };
      for (const field of ['cause_icd10', 'mcd_icd10']) {
        const list = schema.properties[field]?.anyOf.find((branch) => branch.type === 'array');
        expect(list).toMatchObject({ maxItems: 50 });
        expect(list?.minItems).toBeUndefined();
        expect(list?.description).toContain('An empty list reads as omitted');
      }
    });

    it('describes ICD-10 ranges as nodes of WONDER’s tree, not chapter boundaries', () => {
      /**
       * WONDER takes a chapter, a block, or a code, and rejects any other span. "Chapter
       * boundaries" steered callers away from blocks such as X40-X49, which WONDER accepts.
       */
      const text = JSON.stringify(z.toJSONSchema(queryWonder.input)).replaceAll(
        String.raw`\"`,
        `"`,
      );
      expect(text).not.toMatch(/chapter boundaries/i);
      expect(text).toContain('a block such as "X40-X49"');
      expect(text).toContain('rejects any other span, e.g. "X40-X44"');
    });

    it('rejects an unknown age group', () => {
      expect(() => queryWonder.input.parse({ age_groups: ['30-40'] })).toThrow();
    });

    it('offers the whole .V5 value list, Not Stated included', () => {
      /**
       * The twelve values below are `.V5` as every mortality database's request form lists it.
       * Dropping `NS` makes deaths with no recorded age unselectable: a filter naming the
       * eleven ten-year groups then returns fewer deaths than the same query unfiltered, with
       * nothing in the result explaining the gap.
       */
      expect(queryWonder.input.parse({ age_groups: ['NS'] }).age_groups).toEqual(['NS']);
      const schema = z.toJSONSchema(queryWonder.input) as unknown as {
        properties: { age_groups: { items: { enum: string[] } } };
      };
      expect(schema.properties.age_groups.items.enum).toEqual([
        '1',
        '1-4',
        '5-14',
        '15-24',
        '25-34',
        '35-44',
        '45-54',
        '55-64',
        '65-74',
        '75-84',
        '85+',
        'NS',
      ]);
    });

    it('says what the Not Stated group covers and what leaving it out costs', () => {
      const description = queryWonder.input.shape.age_groups.description ?? '';
      expect(description).toContain('NS');
      expect(description).toContain('not recorded');
      expect(description).toContain('fewer deaths');
      expect(description).toContain('CDC refuses "NS" beside only some of the other groups');
      const invalidQuery = queryWonder.errors?.find((e) => e.reason === 'invalid_query');
      expect(invalidQuery?.when).toContain('age_groups holding "NS" beside only some');
      expect(invalidQuery?.recovery).toContain('age_groups');
    });

    it('accepts the withheld-cause marker on both cause inputs, which no ICD-10 form allows', () => {
      /**
       * `999--999` is CDC's own finder value, not an ICD-10 code — the pattern cannot spell it.
       * `999-999` is the cause_code a sub-chapter row carries for the same stratum, so a row
       * chains into the filter; no other spelling of the marker is accepted.
       */
      expect(queryWonder.input.parse({ cause_icd10: '999--999' }).cause_icd10).toBe('999--999');
      expect(queryWonder.input.parse({ mcd_icd10: '999--999' }).mcd_icd10).toBe('999--999');
      expect(queryWonder.input.parse({ cause_icd10: '999-999' }).cause_icd10).toBe('999-999');
      expect(queryWonder.input.parse({ cause_icd10: ['I21', '999-999'] }).cause_icd10).toEqual([
        'I21',
        '999-999',
      ]);
      expect(() => queryWonder.input.parse({ cause_icd10: '999---999' })).toThrow();
      expect(() => queryWonder.input.parse({ cause_icd10: '999' })).toThrow();
    });

    it('says age_adjusted_rate is the rate that compares groups', () => {
      expect(queryWonder.output.shape.rows.description).toContain(
        "age_groups selects a single group, and it is the rate to compare across groups, since crude_rate moves with each group's age mix.",
      );
    });

    it('says on cause_icd10 that the withheld-cause code of either cause row chains into it', () => {
      expect(queryWonder.input.shape.cause_icd10.description).toContain(
        'and the cause_code a chapter row carries for them',
      );
      expect(queryWonder.output.shape.rows.description).not.toContain('999');
      expect(queryWonder.input.shape.cause_icd10.description).toContain(
        '"999-999", the cause_code a sub-chapter row carries for the same deaths, is accepted too and sent as "999--999"',
      );
    });

    it('states that age_groups matches any of the listed groups', () => {
      /**
       * Every multi-value filter on this surface unions its values. Leaving that implied
       * lets a reader take a second age group as a narrowing conjunction, which selects
       * nothing — a death falls in exactly one age group.
       */
      expect(queryWonder.input.shape.age_groups.description).toContain('any of the listed');
    });

    it('keeps advertised JSON Schema defaults and descriptions intact after blank-input wrapping', () => {
      const schema = z.toJSONSchema(queryWonder.input) as unknown as {
        properties: {
          database: { default?: unknown; description?: string; enum?: string[] };
          sex: { default?: unknown; description?: string; enum?: string[] };
          group_by: {
            default?: unknown;
            description?: string;
            minItems?: number;
            maxItems?: number;
          };
          age_groups: { description?: string; items?: { enum?: string[] } };
          cause_icd10: { anyOf: { const?: string; pattern?: string }[] };
          mcd_icd10: { anyOf: { const?: string; pattern?: string }[] };
        };
      };
      expect(schema.properties.database.default).toBe('underlying_1999_2020');
      expect(schema.properties.database.description).toBeTruthy();
      expect(schema.properties.sex.default).toBe('all');
      expect(schema.properties.sex.description).toBe('Filter by sex.');
      expect(schema.properties.group_by.default).toEqual(['year']);
      expect(schema.properties.group_by.minItems).toBe(1);
      expect(schema.properties.group_by.maxItems).toBe(4);
      expect(schema.properties.group_by.description).toBeTruthy();
      expect(schema.properties.age_groups.description).toBeTruthy();
      expect((schema as { required?: string[] }).required ?? []).not.toContain('age_groups');
      expect(schema.properties.cause_icd10.anyOf[0]).toEqual({
        type: 'string',
        const: '',
        description: 'Empty string omits the filter.',
      });
      expect(schema.properties.mcd_icd10.anyOf[0]).toEqual({
        type: 'string',
        const: '',
        description: 'Empty string omits the filter.',
      });
      const causePattern = schema.properties.cause_icd10.anyOf.find((b) => b.pattern)?.pattern;
      expect(causePattern).toContain('O00-O9A');
    });
  });

  describe('format', () => {
    it('renders a markdown table with a caveats section', () => {
      const blocks = queryWonder.format!(sampleResult);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('D76 — Underlying Cause of Death, 1999-2020 — 2 rows');
      expect(text).toContain(
        '| year | sex | deaths | population | crude_rate | age_adjusted_rate |',
      );
      expect(text).toContain('| 2019 | Female | 283725 | 166582199 | 170.3 | 126.2 |');
      expect(text).toContain('**Caveats:**');
    });

    it('renders suppressed cells as the Suppressed token and notes the count', () => {
      const blocks = queryWonder.format!({
        ...sampleResult,
        rows: [
          {
            year: '2020',
            sex: 'Female',
            deaths: null,
            population: 100,
            crude_rate: null,
            age_adjusted_rate: null,
          },
        ],
        rowCount: 1,
        cellNotes: [{ row: 0, column: 'deaths', token: 'Suppressed' }],
        suppressedCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('| 2020 | Female | Suppressed | 100 |  |  |');
      expect(text).toContain('1 cell(s) withheld by CDC for confidentiality');
      expect(text).not.toContain('Cells CDC returned as a status token');
    });

    it('leaves the explanation of an unreliable cell to the notice', () => {
      const blocks = queryWonder.format!(unreliableResult);
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('| 15-24 years | 10 | 42687510 | Unreliable |');
      expect(text).not.toContain('Cells CDC returned as a status token');
      expect(text).not.toContain('- row ');
      expect(text).not.toContain('no rate shown');
      expect(text).not.toContain('withheld by CDC for confidentiality');
    });

    it.each([unreliableResult.rows, []].map((rows) => ({ rows })))(
      'renders unmatched cell notes separately (row count $rows.length)',
      ({ rows }) => {
        const unmatched = [
          { row: 0, column: 'other_rate', token: '*Pending*' },
          { row: 4, column: 'deaths', token: 'Suppressed' },
        ];
        const blocks = queryWonder.format!({
          ...unreliableResult,
          rows,
          rowCount: rows.length,
          cellNotes: [...(rows.length ? unreliableResult.cellNotes : []), ...unmatched],
        });
        const text = readBack(renderMarkdown(contentText({ content: blocks })));
        expect(text).toContain(JSON.stringify(unmatched));
      },
    );

    it('renders each rate’s interval bounds as the columns right after it', () => {
      const blocks = queryWonder.format!({
        ...sampleResult,
        rows: [
          {
            age_group: '< 1 year',
            deaths: 12,
            population: 3795762,
            crude_rate: null,
            crude_rate_lower: 0.2,
            crude_rate_upper: 0.6,
          },
          {
            age_group: 'Not Stated',
            deaths: 12,
            population: null,
            crude_rate: null,
            crude_rate_lower: null,
            crude_rate_upper: null,
          },
        ],
        rowCount: 2,
        cellNotes: [
          { row: 0, column: 'crude_rate', token: 'Unreliable' },
          { row: 1, column: 'population', token: 'Not Applicable' },
          { row: 1, column: 'crude_rate', token: 'Not Applicable' },
        ],
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain(
        '| age_group | deaths | population | crude_rate | crude_rate_lower | crude_rate_upper |',
      );
      // An Unreliable rate shows its token beside the interval CDC published with it.
      expect(text).toContain('| < 1 year | 12 | 3795762 | Unreliable | 0.2 | 0.6 |');
      expect(text).toContain('| Not Stated | 12 | Not Applicable | Not Applicable |  |  |');
    });

    it('keeps a cell containing a newline or pipe inside its own row', () => {
      /**
       * The escaping here guarded pipes but not line breaks, so a multi-line measure label
       * would terminate its row and spill the rest of the table into loose text.
       */
      const blocks = queryWonder.format!({
        ...sampleResult,
        rows: [{ year: '2019\n', sex: 'Female | Male', deaths: 1, population: 2 }],
        rowCount: 1,
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      const dataRow = text.split('\n').find((l) => l.includes('Female'));
      expect(dataRow).toBe('| 2019 | Female \\| Male | 1 | 2 |');
    });

    it('renders every caveat, not a leading slice', () => {
      const caveats = Array.from({ length: 18 }, (_, i) => `Caveat number ${i + 1}.`);
      const blocks = queryWonder.format!({ ...sampleResult, caveats });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      for (const caveat of caveats) expect(text).toContain(caveat);
    });

    it('renders the CDC messages below the table so a filtered row set is visible in content[]', () => {
      const blocks = queryWonder.format!({ ...sampleResult, messages: HIDDEN_ROW_MESSAGES });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain(
        ['**CDC messages on this table:**', ...HIDDEN_ROW_MESSAGES.map((m) => `- ${m}`)].join('\n'),
      );
      expect(text).not.toContain('rows may have been withheld');
    });

    it('heads a message that withholds nothing without claiming rows were withheld', () => {
      /**
       * CDC attaches messages that withhold nothing — here the ordering note on every
       * leading_causes table. The heading names the block after the field; what a hidden-row
       * message means for the counts is the handler's notice to say.
       */
      const ordering =
        'When you group results by 15 Leading Causes, results are initially ordered by Death counts; also, total rows, zero rows, suppressed rows, and Percent of Total are not available. Click any green up/down arrow to change the order. #Top15#';
      const blocks = queryWonder.format!({ ...sampleResult, messages: [ordering] });
      const text = (blocks[0] as { type: 'text'; text: string }).text;

      expect(text).toContain(`**CDC messages on this table:**\n- ${ordering}`);
      expect(text).not.toMatch(/withheld|hidden/i);
    });

    it('renders an empty page as its heading, the CDC messages, and the caveats, stating no cause', () => {
      /**
       * `format()` cannot tell an exhausted page from a query that matched nothing, so it says
       * neither — the cause reaches content[] through the notice the handler writes.
       */
      const blocks = queryWonder.format!({
        ...sampleResult,
        rows: [],
        rowCount: 0,
        messages: HIDDEN_ROW_MESSAGES,
        caveats: ['Population figures are bridged-race estimates.', 'Deaths are national totals.'],
      });
      expect((blocks[0] as { type: 'text'; text: string }).text).toBe(
        [
          '**D76 — Underlying Cause of Death, 1999-2020 — 0 rows**',
          '',
          '**CDC messages on this table:**',
          `- ${HIDDEN_ROW_MESSAGES[0]}`,
          `- ${HIDDEN_ROW_MESSAGES[1]}`,
          '',
          '**Caveats:**',
          '- Population figures are bridged-race estimates.',
          '- Deaths are national totals.',
        ].join('\n'),
      );
    });

    it('renders an empty page with no notices or caveats as its heading alone', () => {
      const blocks = queryWonder.format!({
        ...sampleResult,
        rows: [],
        rowCount: 0,
        caveats: [],
      });
      expect((blocks[0] as { type: 'text'; text: string }).text).toBe(
        '**D76 — Underlying Cause of Death, 1999-2020 — 0 rows**',
      );
    });
  });

  describe('empty pages on both surfaces', () => {
    const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as { notice?: string }).notice ?? '';
    const occurrences = (text: string, phrase: string) => text.split(phrase).length - 1;

    const NO_CAUSE_CLAIMS = ['No rows matched', 'No rows came back', 'Broaden', 'Widen'];

    it.each([
      ['without hidden-row messages', []],
      ['with hidden-row messages', HIDDEN_ROW_MESSAGES],
    ])('says only that an offset past the end ran out of rows, %s', async (_label, messages) => {
      mockQuery.mockResolvedValue({ ...sampleResult, messages });
      const result = await runToolContract(queryWonder, { group_by: ['year', 'sex'], offset: 2 });

      expect(result.isError).toBeFalsy();
      const text = contentText(result);
      for (const claim of NO_CAUSE_CLAIMS) {
        expect(text).not.toContain(claim);
        expect(noticeOf(result)).not.toContain(claim);
      }
      const pastTheEnd = 'offset 2 is past the end of this table, which holds 2 row(s)';
      expect(noticeOf(result)).toContain(pastTheEnd);
      expect(occurrences(text, pastTheEnd)).toBe(1);
      expect(text).toContain('**D76 — Underlying Cause of Death, 1999-2020 — 0 rows**');
      expect(occurrences(text, '**CDC messages on this table:**')).toBe(
        messages.length > 0 ? 1 : 0,
      );
      expect(text).not.toContain('rows may have been withheld');
    });

    it('carries "no rows matched" once, through the notice, when the table is empty', async () => {
      mockQuery.mockResolvedValue({ ...sampleResult, rows: [], rowCount: 0 });
      const result = await runToolContract(queryWonder, { group_by: ['year'] });

      expect(noticeOf(result)).toContain('No rows matched. Broaden the filters');
      expect(occurrences(contentText(result), 'No rows matched')).toBe(1);
    });

    it('carries the withheld-rows wording once, through the notice, when CDC hid every row', async () => {
      mockQuery.mockResolvedValue({
        ...sampleResult,
        rows: [],
        rowCount: 0,
        messages: HIDDEN_ROW_MESSAGES,
      });
      const result = await runToolContract(queryWonder, { group_by: ['year'] });

      expect(noticeOf(result)).toContain('not evidence that nothing matched');
      expect(occurrences(contentText(result), 'No rows came back')).toBe(1);
      expect(occurrences(contentText(result), 'No rows matched')).toBe(0);
    });

    it('carries the no-deaths wording once, through the notice, when CDC hid only zero-death rows', async () => {
      mockQuery.mockResolvedValue({
        ...sampleResult,
        rows: [],
        rowCount: 0,
        messages: [ZERO_ROWS_HIDDEN],
      });
      const result = await runToolContract(queryWonder, { group_by: ['year'] });

      const text = contentText(result);
      const notice =
        'No rows came back because CDC recorded no deaths for this combination: the only rows it reported withholding are strata with zero deaths.';
      expect(noticeOf(result)).toBe(notice);
      expect(occurrences(text, notice)).toBe(1);
      // CDC's message reaches content[] once, under the messages heading, not again in the notice.
      expect(occurrences(text, ZERO_ROWS_HIDDEN)).toBe(1);
      expect(occurrences(text, 'No rows matched')).toBe(0);
      expect(text).not.toMatch(/Widen|partial|summed from rows/);
    });
  });

  describe('content[] Markdown rendering', () => {
    const CAVEAT_LINK =
      'Age-adjusted rates are standardized. [More information.](https://wonder.cdc.gov/wonder/help/ucd.html#Age-Adjusted%20Rates)';

    const rendered = (result: WonderResult) =>
      renderMarkdown((queryWonder.format!(result)[0] as { type: 'text'; text: string }).text);

    it('keeps CDC caveat and message links live', () => {
      const html = rendered({
        ...sampleResult,
        caveats: [CAVEAT_LINK],
        messages: [
          `${HIDDEN_ROW_MESSAGES[0]} [Details.](https://wonder.cdc.gov/wonder/help/faq.html#Privacy)`,
        ],
      });
      expect(html).toContain(
        '<a href="https://wonder.cdc.gov/wonder/help/ucd.html#Age-Adjusted%20Rates">More information.</a>',
      );
      expect(html).toContain(
        '<a href="https://wonder.cdc.gov/wonder/help/faq.html#Privacy">Details.</a>',
      );
    });

    it('renders an age label and a signed figure in a cell exactly as CDC wrote them', () => {
      const html = rendered({
        ...sampleResult,
        rows: [{ age_group: '< 1 year', deaths: -5, population: null, crude_rate: null }],
        rowCount: 1,
      });
      expect(renderedCells(html).map(readBack)).toEqual(['< 1 year', '-5', '', '']);
      expect(
        strayElements(html, [
          'p',
          'strong',
          'table',
          'thead',
          'tbody',
          'tr',
          'th',
          'td',
          'ul',
          'li',
        ]),
      ).toEqual([]);
    });

    it('renders a dimension label and a status token as the literal text CDC sent', async () => {
      const label = '<b>*2025*</b> [prov](https://e.com) _x_';
      const token = '`Not *Ready*`';
      mockQuery.mockResolvedValue({
        ...sampleResult,
        rows: [{ year: label, deaths: 1, population: 2, crude_rate: null }],
        rowCount: 1,
        cellNotes: [{ row: 0, column: 'crude_rate', token }],
      });

      const result = await runToolContract(queryWonder, {});
      const html = renderMarkdown(contentText(result));
      expect(renderedCells(html).map(readBack)).toEqual([label, '1', '2', token]);
      expect(readBack(html)).toContain(`${token} (1 cell)`);
      expect(
        strayElements(html, [
          'p',
          'strong',
          'table',
          'thead',
          'tbody',
          'tr',
          'th',
          'td',
          'ul',
          'li',
          'code',
          'blockquote',
        ]),
      ).toEqual([]);
    });
  });
});
