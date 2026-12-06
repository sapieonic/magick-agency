import { describe, it, expect } from 'vitest';
import type { AnalyticsConfig } from '@magick-agency/db/models/prompt.model';
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import {
  ANTHROPIC_SCHEMA_LIMITS,
  adaptSchemaForAnthropic,
  countOptionalParameters,
  countUnionParameters,
} from '../../../src/ai/anthropic-schema.js';
import { AiError } from '../../../src/ai/index.js';
import { buildJsonSchema } from '../../../src/analysis/prompt-builder.js';
import { STYLE_V1_CITED_ITEMS } from '../../../src/analysis/style-rubric.js';

type Schema = Record<string, unknown>;

/**
 * The JSON Schema subset the analysis schema uses (type, enum, anyOf, properties, required,
 * additionalProperties, items), enough to show the adapted schema accepts exactly what the
 * original does.
 */
function accepts(schema: Schema, value: unknown): boolean {
  if (Array.isArray(schema['anyOf'])) return (schema['anyOf'] as Schema[]).some((s) => accepts(s, value));
  if (Array.isArray(schema['enum']) && !(schema['enum'] as unknown[]).some((e) => e === value)) return false;
  const type = schema['type'];
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    const ok = types.some((t) => {
      switch (t) {
        case 'null': return value === null;
        case 'boolean': return typeof value === 'boolean';
        case 'string': return typeof value === 'string';
        case 'number': return typeof value === 'number';
        case 'integer': return Number.isInteger(value);
        case 'array': return Array.isArray(value);
        case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
        default: throw new Error(`unknown type ${String(t)}`);
      }
    });
    if (!ok) return false;
  }
  if (Array.isArray(value) && schema['items']) return value.every((v) => accepts(schema['items'] as Schema, v));
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && schema['properties']) {
    const props = schema['properties'] as Record<string, Schema>;
    const obj = value as Record<string, unknown>;
    if (((schema['required'] ?? []) as string[]).some((k) => !(k in obj))) return false;
    if (schema['additionalProperties'] === false && Object.keys(obj).some((k) => !(k in props))) return false;
    return Object.entries(obj).every(([k, v]) => !(k in props) || accepts(props[k]!, v));
  }
  return true;
}

const CUSTOM: AnalyticsConfig = {
  custom_dimensions: [
    { key: 'payment_intent', description: 'Willing to pay', type: 'boolean' },
    { key: 'amount', description: 'Amount promised', type: 'number' },
    { key: 'objection_category', description: 'Main objection', type: 'enum', options: ['affordability', 'dispute'] },
    { key: 'notes', description: 'Notes', type: 'string' },
  ],
};

const schemaOf = (config: AnalyticsConfig, style: boolean) =>
  buildJsonSchema(config, style ? { styleRubricVersion: STYLE_RUBRIC_VERSION } : {}).schema;

const styleNode = (schema: Schema) => (schema['properties'] as Record<string, Schema>)['style']!;
const styleProp = (schema: Schema, key: string) => (styleNode(schema)['properties'] as Record<string, Schema>)[key]!;

/** Every combination of these values over `keys`, as objects. */
function combinations(keys: string[], values: unknown[]): Record<string, unknown>[] {
  return keys.reduce<Record<string, unknown>[]>(
    (acc, key) => acc.flatMap((o) => values.map((v) => ({ ...o, [key]: v }))),
    [{}],
  );
}

const PROBE_VALUES = [true, false, null, 0, 3, 1.5, 'x'];

describe('adaptSchemaForAnthropic on the real analysis schema', () => {
  it.each([
    ['no custom dimensions', { custom_dimensions: [] }],
    ['custom dimensions of every type', CUSTOM],
  ])('without the talking style checklist (%s): already within the limits, sent unchanged', (_label, config) => {
    const schema = schemaOf(config, false);
    expect(countUnionParameters(schema)).toBe(0);
    expect(countOptionalParameters(schema)).toBe(0);
    expect(adaptSchemaForAnthropic(schema)).toEqual(schema);
  });

  it.each([
    ['no custom dimensions', { custom_dimensions: [] }],
    ['custom dimensions of every type', CUSTOM],
  ])('with the checklist (%s): over the union limit as built, within every limit adapted', (_label, config) => {
    const schema = schemaOf(config, true);
    // 12 cited items × 2 nullable fields, 2 question counts, 3 objection counts.
    expect(countUnionParameters(schema)).toBe(29);
    expect(countUnionParameters(schema)).toBeGreaterThan(ANTHROPIC_SCHEMA_LIMITS.unionParameters);

    const adapted = adaptSchemaForAnthropic(schema);

    // 12 nullable turn indices, 2 question counts, 1 objections anyOf.
    expect(countUnionParameters(adapted)).toBe(15);
    expect(countUnionParameters(adapted)).toBeLessThanOrEqual(ANTHROPIC_SCHEMA_LIMITS.unionParameters);
    expect(countOptionalParameters(adapted)).toBe(0);
    // Only the style object changes; common and custom go as they were.
    const props = (s: Schema) => s['properties'] as Record<string, unknown>;
    expect(props(adapted)['common']).toEqual(props(schema)['common']);
    expect(props(adapted)['custom']).toEqual(props(schema)['custom']);
    // No `anyOf` sits beside `type` or `properties` (unsupported by Anthropic).
    const objections = styleProp(adapted, 'objections');
    expect(Object.keys(objections)).toEqual(['anyOf']);
  });

  it('a cited item accepts exactly what it did: every answer / turn combination probed', () => {
    const original = schemaOf({ custom_dimensions: [] }, true);
    const adapted = adaptSchemaForAnthropic(original);
    for (const item of STYLE_V1_CITED_ITEMS) {
      const before = styleProp(original, item);
      const after = styleProp(adapted, item);
      expect((after['properties'] as Record<string, Schema>)['answer']).toEqual({ enum: [true, false, null] });
      for (const value of combinations(['answer', 'turn_index'], PROBE_VALUES)) {
        expect([item, value, accepts(after, value)]).toEqual([item, value, accepts(before, value)]);
      }
    }
  });

  it('objections accepts exactly what it did: every raised / answered / turn combination probed', () => {
    const original = schemaOf({ custom_dimensions: [] }, true);
    const before = styleProp(original, 'objections');
    const after = styleProp(adaptSchemaForAnthropic(original), 'objections');
    expect(after['anyOf']).toHaveLength(8);
    const probes = combinations(['raised', 'answered', 'turn_index'], [null, 0, 2, 1.5, 'x', true]);
    let accepted = 0;
    for (const value of probes) {
      expect([value, accepts(after, value)]).toEqual([value, accepts(before, value)]);
      if (accepts(before, value)) accepted++;
    }
    expect(accepted).toBe(27); // null, 0 or 2 for each of the three
    expect(accepts(after, { raised: 1, answered: 1 })).toBe(false);
    expect(accepts(after, { raised: 1, answered: 1, turn_index: 3, extra: 1 })).toBe(false);
  });

  it('a whole answer the original accepts is accepted adapted, and a wrong one refused by both', () => {
    const original = schemaOf(CUSTOM, true);
    const adapted = adaptSchemaForAnthropic(original);
    const cited = Object.fromEntries(STYLE_V1_CITED_ITEMS.map((k, i) => [k, i % 3 === 0
      ? { answer: null, turn_index: null }
      : { answer: i % 2 === 0, turn_index: i }]));
    const answer = {
      common: {
        overall_sentiment: { label: 'neutral', score: 0 },
        turn_sentiments: [{ turn_index: 0, role: 'user', sentiment: { label: 'positive', score: 0.5 } }],
        key_topics: ['payment'],
        conversation_quality: { coherence: 7, resolution_achieved: false, effectiveness_score: 6 },
        summary: 'A call.',
      },
      custom: { payment_intent: true, amount: 2500, objection_category: 'dispute', notes: 'n' },
      style: {
        ...cited,
        hardship: { answer: false, turn_index: null },
        open_questions: null,
        closed_questions: 4,
        objections: { raised: 2, answered: 1, turn_index: null },
      },
    };
    expect(accepts(original, answer)).toBe(true);
    expect(accepts(adapted, answer)).toBe(true);

    const wrong = { ...answer, style: { ...answer.style, greeted: { answer: 'yes', turn_index: 1 } } };
    expect(accepts(original, wrong)).toBe(false);
    expect(accepts(adapted, wrong)).toBe(false);
  });

  it('never changes the schema it is given (the rubric schema is shared and frozen)', () => {
    const schema = schemaOf(CUSTOM, true);
    const copy = structuredClone(schema);
    adaptSchemaForAnthropic(schema);
    expect(schema).toEqual(copy);
  });
});

describe('adaptSchemaForAnthropic rules', () => {
  const obj = (properties: Record<string, Schema>, extra: Schema = {}): Schema => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false, ...extra,
  });

  it('leaves a union alone while within the limit: only nullable booleans are rewritten', () => {
    const schema = obj({ a: obj({ n: { type: ['integer', 'null'] }, m: { type: ['string', 'null'] } }), b: { type: ['boolean', 'null'] } });
    const adapted = adaptSchemaForAnthropic(schema);
    expect(adapted).toEqual(obj({ a: obj({ n: { type: ['integer', 'null'] }, m: { type: ['string', 'null'] } }), b: { enum: [true, false, null] } }));
  });

  it('a nullable boolean that already has an enum is left as it is', () => {
    const schema = obj({ b: { type: ['boolean', 'null'], enum: [true, null] } });
    expect(adaptSchemaForAnthropic(schema)).toEqual(schema);
  });

  it('expands objects with the most nullable properties first, keeping their description, until within the limit', () => {
    // 17 unions: a 3-property object, a 2-property one and 12 single nullable integers.
    const singles = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, obj({ v: { type: ['integer', 'null'] } })]));
    const schema = obj({
      three: obj({ x: { type: ['integer', 'null'] }, y: { type: ['number', 'null'] }, z: { type: ['string', 'null'] } }, { description: 'three' }),
      two: obj({ p: { type: ['integer', 'null'] }, q: { type: ['integer', 'null'] } }),
      ...singles,
    });
    expect(countUnionParameters(schema)).toBe(17);

    const adapted = adaptSchemaForAnthropic(schema);
    const props = adapted['properties'] as Record<string, Schema>;

    expect(countUnionParameters(adapted)).toBe(15);
    expect(props['three']!['description']).toBe('three');
    expect(props['three']!['anyOf']).toHaveLength(8);
    expect(props['two']).toEqual((schema['properties'] as Record<string, Schema>)['two']); // not needed
  });

  it('refuses a schema still over the union limit with unsupported_input, before any request', () => {
    const singles = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`s${i}`, obj({ v: { type: ['integer', 'null'] } })]));
    const err = (() => { try { adaptSchemaForAnthropic(obj(singles)); } catch (e) { return e; } return null; })();
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: 'unsupported_input', provider: 'anthropic', nonRetryable: true });
    expect((err as Error).message).toMatch(/17 union-typed parameters/);
  });

  it('refuses more than 24 optional parameters', () => {
    const properties = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: 'string' }]));
    expect(() => adaptSchemaForAnthropic({ type: 'object', properties, required: [], additionalProperties: false }))
      .toThrow(/25 optional parameters/);
    const within = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`p${i}`, { type: 'string' }]));
    expect(() => adaptSchemaForAnthropic({ type: 'object', properties: within, required: [], additionalProperties: false }))
      .not.toThrow();
  });
});
