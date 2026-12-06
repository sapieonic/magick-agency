import { AiError } from './types.js';

/**
 * Anthropic's structured outputs compile the JSON schema into a grammar and refuse a schema
 * over these totals with a 400 (Structured outputs, "Schema complexity limits"): parameters
 * that use `anyOf` or a type array (`"type": ["integer", "null"]`), and parameters left out of
 * `required`, each counted across the whole schema.
 */
export const ANTHROPIC_SCHEMA_LIMITS = Object.freeze({ unionParameters: 16, optionalParameters: 24 });

/** Objects of at most this many nullable properties may be expanded into variants (2^n of them). */
const MAX_EXPANDED_NULLABLE_PROPERTIES = 4;

type Schema = Record<string, unknown>;

const isSchema = (v: unknown): v is Schema => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The analysis schema as Anthropic accepts it, describing exactly the same JSON values, so the
 * answer needs no translating back. The other providers get the schema unchanged; this runs
 * only in the Anthropic client.
 *
 * The talking style checklist (`analysis/style-rubric.ts`) makes most of its fields nullable,
 * 29 type arrays, over the limit of 16. Two lossless rewrites bring it under:
 *  1. A nullable boolean, `{"type": ["boolean", "null"]}`, becomes `{"enum": [true, false, null]}`:
 *     the same three values, and an `enum` is not a union.
 *  2. While still over the limit, an object with 2 to 4 nullable properties becomes an `anyOf`
 *     of one variant per null / not-null combination: one union parameter where there were
 *     several, and the variants together accept exactly what the object did.
 * A schema still over a limit afterwards is refused here with `unsupported_input` (not retried),
 * rather than sent for a 400. A schema with no union types (the analysis without the
 * checklist, with any custom dimensions) comes back equal to the one given.
 *
 * The given schema is never changed, and the result is built afresh (shares no object with it).
 * It is kept per given schema object, so a call's retries and its fallback adapt it once: the
 * result is shared, and no caller may change it (the client only sends it).
 */
export function adaptSchemaForAnthropic(schema: Schema): Schema {
  let adapted = adaptedSchemas.get(schema);
  if (!adapted) {
    adapted = adapt(schema);
    adaptedSchemas.set(schema, adapted);
  }
  return adapted;
}

/** {@link adaptSchemaForAnthropic}'s results, by the schema object they were adapted from. */
const adaptedSchemas = new WeakMap<Schema, Schema>();

function adapt(schema: Schema): Schema {
  // A fresh copy: every object and array is rebuilt, so the rewrites below never touch `schema`.
  const adapted = rewriteNullableBooleans(schema) as Schema;

  let unions = countUnionParameters(adapted);
  if (unions > ANTHROPIC_SCHEMA_LIMITS.unionParameters) {
    for (const candidate of expandableObjects(adapted)) {
      if (unions <= ANTHROPIC_SCHEMA_LIMITS.unionParameters) break;
      candidate.replace(expandNullableObject(candidate.node, candidate.nullable));
      unions -= candidate.nullable.length - 1;
    }
  }

  const optional = countOptionalParameters(adapted);
  if (unions > ANTHROPIC_SCHEMA_LIMITS.unionParameters || optional > ANTHROPIC_SCHEMA_LIMITS.optionalParameters) {
    throw new AiError(
      'unsupported_input',
      'anthropic',
      `The analysis schema is over Anthropic's structured output limits: ${unions} union-typed parameters `
      + `(at most ${ANTHROPIC_SCHEMA_LIMITS.unionParameters}), ${optional} optional parameters `
      + `(at most ${ANTHROPIC_SCHEMA_LIMITS.optionalParameters})`,
    );
  }
  return adapted;
}

/** Parameters that use `anyOf` or a type array, anywhere in the schema. */
export function countUnionParameters(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n: number, v) => n + countUnionParameters(v), 0);
  if (!isSchema(node)) return 0;
  const own = Array.isArray(node['type']) || Array.isArray(node['anyOf']) ? 1 : 0;
  return own + Object.values(node).reduce((n: number, v) => n + countUnionParameters(v), 0);
}

/** Properties of an object schema not listed in its `required`, anywhere in the schema. */
export function countOptionalParameters(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n: number, v) => n + countOptionalParameters(v), 0);
  if (!isSchema(node)) return 0;
  let own = 0;
  if (isSchema(node['properties'])) {
    const required = new Set(Array.isArray(node['required']) ? node['required'] : []);
    own = Object.keys(node['properties']).filter((key) => !required.has(key)).length;
  }
  return own + Object.values(node).reduce((n: number, v) => n + countOptionalParameters(v), 0);
}

/** `[T, "null"]` in either order, T one type name: the non-null type, else null. */
function nullableOf(node: Schema): string | null {
  const type = node['type'];
  if (!Array.isArray(type) || type.length !== 2 || !type.includes('null')) return null;
  const other = type.find((t) => t !== 'null');
  return typeof other === 'string' ? other : null;
}

function rewriteNullableBooleans(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(rewriteNullableBooleans);
  if (!isSchema(node)) return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) out[key] = rewriteNullableBooleans(value);
  if (nullableOf(out) === 'boolean' && out['enum'] === undefined) {
    delete out['type'];
    out['enum'] = [true, false, null];
  }
  return out;
}

interface ExpandableObject {
  node: Schema;
  /** Its properties typed `[T, "null"]`, with no `enum` or `const` and no other union inside. */
  nullable: string[];
  replace(next: Schema): void;
}

/** Objects with 2 to {@link MAX_EXPANDED_NULLABLE_PROPERTIES} nullable properties and no other union, most first. */
function expandableObjects(root: Schema): ExpandableObject[] {
  const found: ExpandableObject[] = [];
  const visit = (node: unknown, replace: (next: Schema) => void): void => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => visit(v, (next) => { node[i] = next; }));
      return;
    }
    if (!isSchema(node)) return;
    const properties = node['properties'];
    if (node['type'] === 'object' && isSchema(properties)) {
      const props = Object.entries(properties).filter((e): e is [string, Schema] => isSchema(e[1]));
      // An `enum` or `const` beside the type array would have to be split per variant too; none needs it.
      const nullable = props
        .filter(([, p]) => nullableOf(p) !== null && p['enum'] === undefined && p['const'] === undefined
          && countUnionParameters(p) === 1)
        .map(([k]) => k);
      const unions = countUnionParameters(node);
      if (nullable.length >= 2 && nullable.length <= MAX_EXPANDED_NULLABLE_PROPERTIES && unions === nullable.length) {
        found.push({ node, nullable, replace });
        return;
      }
    }
    for (const [key, value] of Object.entries(node)) visit(value, (next) => { node[key] = next; });
  };
  visit(root, () => { throw new Error('anthropic-schema: the root schema is never expanded'); });
  return found.sort((a, b) => b.nullable.length - a.nullable.length);
}

/** One variant per combination of the nullable properties being null or not. */
function expandNullableObject(node: Schema, nullable: string[]): Schema {
  const { description, title, ...objectSchema } = node;
  const properties = objectSchema['properties'] as Record<string, Schema>;
  const variants: Schema[] = [];
  for (let mask = 0; mask < 1 << nullable.length; mask++) {
    const variantProps: Record<string, Schema> = { ...properties };
    nullable.forEach((key, bit) => {
      const prop = properties[key]!;
      variantProps[key] = mask & (1 << bit) ? { ...prop, type: 'null' } : { ...prop, type: nullableOf(prop)! };
    });
    variants.push({ ...objectSchema, properties: variantProps });
  }
  return {
    ...(description !== undefined ? { description } : {}),
    ...(title !== undefined ? { title } : {}),
    anyOf: variants,
  };
}
