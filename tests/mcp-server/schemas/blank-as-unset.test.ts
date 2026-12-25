/**
 * @fileoverview Unit tests for shared blank-as-unset input preprocess helpers.
 * @module tests/mcp-server/schemas/blank-as-unset
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  blankAsEmpty,
  blankAsUndefined,
  blankListAsUndefined,
} from '@/mcp-server/schemas/blank-as-unset.js';

describe('blankAsUndefined', () => {
  const schema = blankAsUndefined(z.enum(['a', 'b']).default('a')).describe('Pick a or b.');

  it.each(['', ' ', '\t\n'])('turns %j into undefined so the inner default applies', (input) => {
    expect(schema.parse(input)).toBe('a');
  });

  it('preserves valid values and rejects unknown nonblank values', () => {
    expect(schema.parse('b')).toBe('b');
    expect(() => schema.parse('c')).toThrow();
    expect(() => schema.parse(' a ')).toThrow();
  });

  it('keeps JSON Schema byte-identical to the bare inner schema', () => {
    const raw = z.enum(['a', 'b']).default('a').describe('Pick a or b.');
    expect(z.toJSONSchema(schema, { io: 'input' })).toStrictEqual(
      z.toJSONSchema(raw, { io: 'input' }),
    );
  });
});

describe('blankListAsUndefined', () => {
  const schema = blankListAsUndefined(
    z
      .array(z.enum(['year', 'sex', 'race']))
      .min(1)
      .default(['year']),
  ).describe('Grouping dimensions.');

  it.each([[''], [' ', '\t'], '', '   '])('turns %j into undefined so default applies', (input) => {
    expect(schema.parse(input)).toEqual(['year']);
  });

  it('drops blank entries from mixed arrays', () => {
    expect(schema.parse(['', 'sex', '  ', 'race'])).toEqual(['sex', 'race']);
  });

  it('wraps a lone non-blank string with no comma or line break to preserve string_as_array repair', () => {
    expect(schema.parse('sex')).toEqual(['sex']);
  });

  it.each([
    'year,sex',
    'year\nsex',
    'year\rsex',
    'year\u2028sex',
    'year\u2029sex',
    '["sex"]',
    ' ["sex"]',
    '{"a":1}',
  ])('does not wrap multi-value delimiter or JSON-opening string %j', (input) => {
    expect(() => schema.parse(input)).toThrow();
  });

  it('rejects unknown nonblank entries and non-array/non-string values', () => {
    expect(() => schema.parse(['unknown'])).toThrow();
    expect(() => schema.parse(42)).toThrow();
  });

  it('keeps JSON Schema byte-identical to the bare inner schema', () => {
    const raw = z
      .array(z.enum(['year', 'sex', 'race']))
      .min(1)
      .default(['year'])
      .describe('Grouping dimensions.');
    expect(z.toJSONSchema(schema, { io: 'input' })).toStrictEqual(
      z.toJSONSchema(raw, { io: 'input' }),
    );
  });
});

describe('blankAsEmpty', () => {
  const schema = blankAsEmpty();

  it.each(['', ' ', '\t\n'])('normalizes %j to empty string', (input) => {
    expect(schema.parse(input)).toBe('');
  });

  it('rejects non-blank strings and non-strings', () => {
    expect(() => schema.parse('J00-J98')).toThrow();
    expect(() => schema.parse(123)).toThrow();
  });

  it('keeps JSON Schema byte-identical to z.literal("")', () => {
    expect(z.toJSONSchema(schema, { io: 'input' })).toStrictEqual(
      z.toJSONSchema(z.literal('').describe('Empty string omits the filter.'), { io: 'input' }),
    );
  });
});
