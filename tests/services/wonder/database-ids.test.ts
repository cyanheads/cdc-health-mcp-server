/**
 * @fileoverview Guards the pinned CDC WONDER dataset IDs.
 *
 * The IDs are constants rather than something resolved per call, so the risk they carry is
 * silent staleness: WONDER mints a new ID per vintage for its archived datasets (cancer runs
 * D144/D151/D160/D172, TB runs D147/D156/D165), and a pinned ID that has been retired would
 * keep building requests against a dataset that no longer answers.
 *
 * The hermetic cases check the table's internal shape. The live case checks the IDs against
 * WONDER itself and is opt-in — `WONDER_LIVE_TESTS=1 bun run test` — because the rest of the
 * suite is hermetic and the default run must not depend on wonder.cdc.gov being reachable.
 * It costs no rate-limited POST: `GET /controller/datarequest/<ID>` returns a plain message
 * page naming the request page the ID belongs to, and a retired or never-allocated ID names
 * none, which is what makes the check unambiguous.
 * @module tests/services/wonder/database-ids
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { USER_AGENT } from '@/services/user-agent.js';
import {
  resetObservedFinalVintage,
  WONDER_DATABASE_SPECS,
  WONDER_DATABASES,
  WONDER_DEFAULT_DATABASE,
  WONDER_FINAL_VINTAGE_BASELINE,
  WONDER_FIRST_YEAR,
  wonderYearSpan,
} from '@/services/wonder/types.js';

/** The request page each pinned ID resolved to when the mapping was verified. */
const REQUEST_PAGE: Record<string, string> = {
  D76: 'ucd-icd10.html',
  D158: 'ucd-icd10-expanded.html',
  D77: 'mcd-icd10.html',
  D157: 'mcd-icd10-expanded.html',
  D176: 'mcd-icd10-provisional.html',
};

/** An ID WONDER has not allocated — the negative control for the live check. */
const UNALLOCATED_ID = 'D177';

describe('WONDER database IDs', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetObservedFinalVintage();
  });

  it('pins one distinct ID per selectable database', () => {
    const ids = WONDER_DATABASES.map((d) => WONDER_DATABASE_SPECS[d].id);
    expect(ids).toEqual(['D76', 'D176', 'D158', 'D77', 'D157']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps the default on D76, the database the tool queried before the selector existed', () => {
    expect(WONDER_DATABASE_SPECS[WONDER_DEFAULT_DATABASE].id).toBe('D76');
  });

  it('gives every database an ordered live span starting at or after WONDER_FIRST_YEAR', () => {
    const provisionalSpan = wonderYearSpan('provisional');
    for (const database of WONDER_DATABASES) {
      const span = wonderYearSpan(database);
      expect(span.firstYear).toBeLessThanOrEqual(span.latestAvailableYear);
      expect(span.latestAvailableYear).toBeLessThanOrEqual(span.maxRequestedYear);
      expect(span.firstYear).toBeGreaterThanOrEqual(WONDER_FIRST_YEAR);
      expect(span.maxRequestedYear).toBeLessThanOrEqual(provisionalSpan.maxRequestedYear);
    }
  });

  it('computes rolling spans per call for provisional and 2018-on final databases', () => {
    const now = new Date('2028-04-15T00:00:00Z');
    expect(wonderYearSpan('provisional', now)).toEqual({
      firstYear: 2018,
      latestAvailableYear: 2028,
      maxRequestedYear: 2028,
    });
    expect(wonderYearSpan('underlying_2018_2024', now)).toEqual({
      firstYear: 2018,
      latestAvailableYear: WONDER_FINAL_VINTAGE_BASELINE,
      maxRequestedYear: 2027,
    });
    expect(wonderYearSpan('underlying_1999_2020', now)).toEqual({
      firstYear: 1999,
      latestAvailableYear: 2020,
      maxRequestedYear: 2020,
    });
  });

  it('names an underlying-cause twin for exactly the redundant multiple-cause databases', () => {
    /**
     * The twin is what makes "you selected a multiple-cause database and filtered nothing"
     * worth saying. The provisional database has none — its years run past where the final
     * databases stop, so selecting it is never a no-op.
     */
    for (const database of WONDER_DATABASES) {
      const spec = WONDER_DATABASE_SPECS[database];
      if (!spec.underlyingCauseTwin) continue;
      const twin = WONDER_DATABASE_SPECS[spec.underlyingCauseTwin];
      expect(spec.multipleCause).toBe(true);
      expect(twin.multipleCause).toBe(false);
      expect(twin.firstYear).toBe(spec.firstYear);
      expect(twin.spanKind).toBe(spec.spanKind);
      expect(twin.fixedLastYear).toBe(spec.fixedLastYear);
      expect(twin.raceVariable).toBe(spec.raceVariable);
    }
    expect(WONDER_DATABASE_SPECS.provisional.underlyingCauseTwin).toBeUndefined();
  });

  describe.skipIf(!process.env.WONDER_LIVE_TESTS)('against the live controller', () => {
    /** A GET returns WONDER's message page with HTTP 500 for both valid and unallocated IDs. */
    async function controllerMessage(id: string) {
      const response = await fetch(`https://wonder.cdc.gov/controller/datarequest/${id}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(5_000),
      });
      const body = await response.text();
      expect(body).toContain('Access WONDER data by completing and submitting a request page.');
      return body;
    }

    it.each(WONDER_DATABASES)('resolves %s to the request page it was mapped from', async (db) => {
      const { id } = WONDER_DATABASE_SPECS[db];
      const body = await controllerMessage(id);
      expect(body).toContain(REQUEST_PAGE[id]);
    });

    it('gets no request page back for an ID WONDER has not allocated', async () => {
      const body = await controllerMessage(UNALLOCATED_ID);
      expect(body).not.toMatch(/To access data for the requested resource/);
    });
  });
});
