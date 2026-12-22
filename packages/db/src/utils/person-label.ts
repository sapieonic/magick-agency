/**
 * What to call a person in a list, a report or an audit row, in SQL: their name, else their email
 * address, else `Mobile ending 4821`; NULL when they have none of the three
 * (docs/mobile-number-sign-in.md MN7). The same words as `personLabel`
 * (`@magick-agency/domain/sign-in-number`), pinned against it by
 * `test/integration/db/mobile-number-sign-in-migration.test.ts`.
 *
 * Use it wherever a query fell back from the name to the email address: `users.email` is NULL for a
 * person who signs in with a mobile number, and the whole number is personal data that a colleague
 * reading a report has no need of.
 *
 * @param alias the `users` alias in the query; a literal in the code, never input
 */
export function personLabelSql(alias: string): string {
  return `COALESCE(NULLIF(btrim(${alias}.display_name), ''), NULLIF(btrim(${alias}.email), ''), 'Mobile ending ' || right(${alias}.phone_e164, 4))`;
}
