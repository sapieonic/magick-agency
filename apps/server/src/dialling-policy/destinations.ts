/**
 * Where a call may go (docs/security.md SEC14, SEC15). Pure and total: no I/O, nothing throws.
 *
 * ── The country calling code of a number ────────────────────────────────────
 * ITU-T E.164 country codes are a prefix code: no assigned code is the start of another. So the
 * code of an E.164 number is its first one, two or three digits, decided by the one- and two-digit
 * codes alone: `1` (NANP) and `7`, then the assigned two-digit codes below, and otherwise the
 * first three digits (every other assigned code has three; an unassigned three-digit prefix is
 * read as itself, which no allow-list names). Source: ITU-T Recommendation E.164, "List of ITU-T
 * Recommendation E.164 assigned country codes" (Annex to ITU Operational Bulletin, 2016 edition and
 * its amendments).
 *
 * ── The built-in block (SEC15) ───────────────────────────────────────────────
 * Ranges refused whatever a tenant's allow-list says, because they are where toll fraud lands
 * (international revenue share): the ITU's global services, whose numbers belong to no country
 * and are billed at international-network or premium rates, and NANP's premium-rate area codes.
 *
 *  - `800` International Freephone (UIFN), `808` International Shared Cost Service,
 *    `870` Inmarsat, `878` Universal Personal Telecommunications, `881` Global Mobile Satellite
 *    System (Iridium, Globalstar, Thuraya…), `882` and `883` International Networks,
 *    `888` UN OCHA, `979` International Premium Rate Service, `991` ITPCS trial: ITU-T E.164 list,
 *    "Global services" (spare codes `801`–`807`, `809` and the like are not assigned and so are
 *    not reachable by any allow-list either).
 *  - `1900` and `1976`: NANP premium-rate service codes (NANPA, "900 numbers"; 976 the legacy
 *    premium exchange). Listed by number prefix, so they are refused even where `1` is allowed.
 *
 * The block is checked before the allow-list, and a super admin cannot list one of its codes.
 */

/** The assigned two-digit country codes (ITU-T E.164). Every other code but `1` and `7` has three digits. */
const TWO_DIGIT_CODES: ReadonlySet<string> = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66',
  '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
]);

/**
 * SEC15: the destinations no call may reach, as digit prefixes of the E.164 number (no `+`).
 * The international-network and premium-rate global services, and NANP's premium area codes.
 */
export const BLOCKED_DESTINATION_PREFIXES: readonly string[] = Object.freeze([
  '800', '808', '870', '878', '881', '882', '883', '888', '979', '991',
  '1900', '1976',
]);

/** The country calling code of an E.164 number (`+919876543210` → `91`), or null when it is not one. */
export function callingCodeOf(e164: string): string | null {
  const m = /^\+([1-9]\d{6,14})$/.exec(e164);
  if (!m) return null;
  const digits = m[1]!;
  if (digits[0] === '1' || digits[0] === '7') return digits[0];
  const two = digits.slice(0, 2);
  return TWO_DIGIT_CODES.has(two) ? two : digits.slice(0, 3);
}

/**
 * A country calling code a tenant's allow-list may hold: one to three digits that are themselves
 * the code of a number starting with them (so `911`, which is `91` followed by a digit, is not),
 * and not a blocked one (SEC15).
 */
export function isListableCallingCode(code: string): boolean {
  if (!/^[1-9]\d{0,2}$/.test(code)) return false;
  if (callingCodeOf(`+${code}0000000`) !== code) return false;
  return !BLOCKED_DESTINATION_PREFIXES.includes(code);
}

/** What the allow-list holds: codes, or `*` (any country; tests and dev machines only, SEC14). */
export type AllowedCallingCodes = readonly string[] | '*';

/** Why a destination is refused: the built-in block, or a country the tenant has not allowed. */
export type DestinationRefusalReason = 'blocked_range' | 'country_not_allowed';

export type DestinationVerdict =
  | { ok: true; callingCode: string }
  | { ok: false; reason: DestinationRefusalReason; callingCode: string | null };

/**
 * May a call go to `e164` under `allowed`? The block first (SEC15), then the allow-list (SEC14).
 * A number that is not E.164 is refused `country_not_allowed` with no code: nothing can be said of
 * where it goes, and the dial paths' own number checks refuse it before this ever does.
 */
export function checkDestination(e164: string, allowed: AllowedCallingCodes): DestinationVerdict {
  const callingCode = callingCodeOf(e164);
  if (callingCode === null) return { ok: false, reason: 'country_not_allowed', callingCode: null };
  const digits = e164.slice(1);
  if (BLOCKED_DESTINATION_PREFIXES.some((prefix) => digits.startsWith(prefix))) {
    return { ok: false, reason: 'blocked_range', callingCode };
  }
  if (allowed !== '*' && !allowed.includes(callingCode)) {
    return { ok: false, reason: 'country_not_allowed', callingCode };
  }
  return { ok: true, callingCode };
}
