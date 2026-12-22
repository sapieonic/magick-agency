/**
 * What to call a person in a list, a report or an audit row, in SQL: their name, else their email
 * address, else `Mobile ending 4821`; NULL when they have none of the three
 * (docs/mobile-number-sign-in.md MN7). The same words as `personLabel`
 * (`@magick-agency/domain/sign-in-number`), pinned against it by
 * `test/integration/db/mobile-number-sign-in-migration.test.ts`.
 *
 * Use it wherever a query fell back from the name to the email address: `users.email` is NULL for a
 * person who signs in with a mobile number, and the whole number is personal data that a colleague
 * reading a report has no need of. A fallback written by hand elsewhere fails
 * `apps/server/test/unit/db/person-label-guard.test.ts`.
 *
 * @param alias the `users` alias in the query; a literal in the code, never input
 */
export function personLabelSql(alias: string): string {
  return `COALESCE(${filled(alias, 'display_name')}, ${filled(alias, 'email')}, 'Mobile ending ' || right(${alias}.phone_e164, 4))`;
}

/**
 * The name for words that leave the organisation (a message to a customer): the person's name, else
 * their email address, else NULL. Never the ending of an agent's mobile number, which MN7 gives to
 * colleagues only (MN11).
 *
 * @param alias as on {@link personLabelSql}
 */
export function personOutsideNameSql(alias: string): string {
  return `COALESCE(${filled(alias, 'display_name')}, ${filled(alias, 'email')})`;
}

/** The column trimmed of the whitespace JavaScript's `trim` takes off, NULL when nothing is left. */
function filled(alias: string, column: 'display_name' | 'email'): string {
  return `NULLIF(btrim(${alias}.${column}, E' \\t\\n\\r\\f'), '')`;
}
