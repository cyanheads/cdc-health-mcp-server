/**
 * @fileoverview Shared `z.preprocess()` helpers that treat blank or whitespace-only optional
 * string inputs and blank enum-list entries as unset without altering advertised `tools/list`
 * JSON Schema or regressing the framework's lone-string-to-array repair.
 * @module mcp-server/schemas/blank-as-unset
 */

import { z } from '@cyanheads/mcp-ts-core';

/**
 * Matches a comma or any Unicode line break — the exact delimiter class `@cyanheads/mcp-ts-core`'s
 * `wrapsAsArray` guard rejects when repairing a lone string into a one-element array.
 */
const MULTI_VALUE_DELIMITER = /[,\n\v\f\r\x85\p{Zl}\p{Zp}]/u;

/**
 * Treat a blank or whitespace-only string as `undefined` before validating `schema`.
 *
 * Put `.default(...)` on `schema` (inside the preprocess) so Zod 4 emits `"default"` in
 * `tools/list`, and put `.describe(...)` on the returned wrapper so `lint:mcp`'s
 * `describe-on-fields` rule sees it.
 */
export function blankAsUndefined<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema,
  );
}

/**
 * Normalize an optional enum-list input before validating `schema`:
 * - A blank/whitespace-only string becomes `undefined`.
 * - A lone non-blank string with no comma or Unicode line break wraps into `[value]`,
 *   preserving the framework's `string_as_array` repair (which skips fields wrapped in a
 *   `ZodPipe` / `z.preprocess()`).
 * - An array drops blank/whitespace-only string entries; an array left empty becomes
 *   `undefined` so defaults apply instead of minimum-length errors.
 *
 * Put `.default(...)` on `schema` (inside the preprocess) and `.describe(...)` on the
 * returned wrapper.
 */
export function blankListAsUndefined<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed === '') return;
      if (trimmed.startsWith('[') || trimmed.startsWith('{') || MULTI_VALUE_DELIMITER.test(value)) {
        return value;
      }
      return [value];
    }
    if (Array.isArray(value)) {
      const kept = value.filter((item) => !(typeof item === 'string' && item.trim() === ''));
      return kept.length === 0 ? undefined : kept;
    }
    return value;
  }, schema);
}

/**
 * Treat a whitespace-only string as `""` on a `z.literal('')` union branch so `" "` behaves
 * identically to `""` without changing the emitted JSON Schema.
 */
export function blankAsEmpty() {
  return z
    .preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? '' : value),
      z.literal(''),
    )
    .describe('Empty string omits the filter.');
}
