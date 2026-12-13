/**
 * The one shape check for an id the schema types `UUID`.
 *
 * A non-UUID string that reaches a `$n::uuid` / `uuid[]` cast is a Postgres
 * `22P02`, which surfaces as a 500 carrying the database's error text for what is
 * a caller's typo — so ids from paths and query strings are checked against this
 * at the edge. Here rather than in a route or agency module so both layers import
 * it without either importing the other.
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Is `value` a UUID string (either case)? The edge check before an id reaches a `uuid` cast. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * The canonical spelling (lower-case, hyphenated 8-4-4-4-12) of a uuid Postgres would accept in
 * any of its other spellings (`{…}` braces, no hyphens, upper case); null when it is not a uuid.
 * For keying an in-memory map on the same tenant a `uuid` lookup resolved: a raw header string
 * keyed as-is misses the entry the database's own (canonical) output was stored under.
 */
export function canonicalUuidOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const inner = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  const hex = inner.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
