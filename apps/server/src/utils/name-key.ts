/**
 * How two names a person typed are compared for "already taken": Unicode-compatibility folded,
 * trimmed, inner whitespace collapsed, case-folded. "Sales ", "sales" and "SALES" are one name in a
 * list, so they are one name here. The rule of account names (AA2,
 * `api/routes/helpers/create-account.ts`) and of campaign template names (CT13,
 * `db/repositories/agency/campaign-template.repository.ts`). Invisible format characters are not
 * folded: the routes refuse them (`hasInvisibleCharacter`).
 */
export function nameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Whether `name` holds a control or invisible format character (`\p{Cc}`, `\p{Cf}`: tabs, newlines,
 * zero-width spaces, bidi overrides) or a line or paragraph separator. Each renders as nothing, or
 * reorders the text, in a list while still making the name differ from a visible twin.
 */
export function hasInvisibleCharacter(name: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
}

/** `name` without them, trimmed: a format character goes, a tab or a line break becomes a space. */
export function withoutInvisibleCharacters(name: string): string {
  return name.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}
