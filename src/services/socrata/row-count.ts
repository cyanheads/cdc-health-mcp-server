/**
 * @fileoverview Row totals shared by SODA aggregates and cached column metadata.
 * @module services/socrata/row-count
 */

/** Socrata can encode a count as a number or decimal digits. Preserve zero and reject rounding. */
export function parseRowCount(value: unknown): number | undefined {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}
