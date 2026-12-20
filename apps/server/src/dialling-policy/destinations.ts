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
 * ── NANP areas outside the US and Canada (SEC14a) ───────────────────────────
 * `1` is shared by the whole North American Numbering Plan: the US and Canada, and 23 other
 * countries and territories each on area codes of its own. Calls to those are international
 * (Caribbean ones are a favourite of toll fraud: "one-ring" and revenue-share scams), so allowing
 * `1` allows the US and Canada only. Each other area is a destination of its own, `1-NPA`
 * (`1-876` Jamaica), that a tenant's allow-list must name; the verdict, the refusal and the
 * first-call record (SEC16) name it so too. The area codes, from NANPA's list of NANP area codes
 * by country and territory, cross-checked against the ITU-T E.164 list's `1` entries (2026):
 *
 *  242 Bahamas, 246 Barbados, 264 Anguilla, 268 Antigua and Barbuda, 284 British Virgin Islands,
 *  340 US Virgin Islands, 345 Cayman Islands, 441 Bermuda, 473 Grenada, 649 Turks and Caicos,
 *  658 and 876 Jamaica, 664 Montserrat, 670 Northern Mariana Islands, 671 Guam, 684 American Samoa,
 *  721 Sint Maarten, 758 Saint Lucia, 767 Dominica, 784 Saint Vincent and the Grenadines,
 *  787 and 939 Puerto Rico, 809, 829 and 849 Dominican Republic, 868 Trinidad and Tobago,
 *  869 Saint Kitts and Nevis.
 *
 * The US territories (340, 670, 671, 684, 787, 939) are in the US, but billed and abused as the
 * islands are, so they are named the same way. A new area code NANPA opens there is covered by
 * `1` until it is added here: the list is reviewed with the E.164 list.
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
import { NANP_SEPARATE_AREA_CODES } from '@magick-agency/contracts/api/platform/super-admin';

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

/**
 * SEC14a: NANP area codes outside the US and Canada, each a destination of its own (`1-876`)
 * that `1` does not cover. The contract's list, so the super-admin form checks what this does;
 * sources in the module note.
 */
const NANP_AREAS: ReadonlySet<string> = new Set(NANP_SEPARATE_AREA_CODES);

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
 * The destination an E.164 number is allowed by (SEC14, SEC14a): its country calling code, or for
 * a NANP area outside the US and Canada `1-` and its area code (`+18765550100` → `1-876`). Null
 * when it is not E.164.
 */
export function destinationOf(e164: string): string | null {
  const code = callingCodeOf(e164);
  if (code !== '1') return code;
  const area = e164.slice(2, 5);
  return NANP_AREAS.has(area) ? `1-${area}` : code;
}

/**
 * An entry a tenant's allow-list may hold: a country calling code, one to three digits that are
 * themselves the code of a number starting with them (so `911`, which is `91` followed by a digit,
 * is not), and not a blocked one (SEC15); or a NANP area outside the US and Canada, `1-876`
 * (SEC14a; `1-212`, in the US, is not one: `1` covers it).
 */
export function isListableCallingCode(code: string): boolean {
  const area = /^1-(\d{3})$/.exec(code);
  if (area) return NANP_AREAS.has(area[1]!);
  if (!/^[1-9]\d{0,2}$/.test(code)) return false;
  if (callingCodeOf(`+${code}0000000`) !== code) return false;
  return !BLOCKED_DESTINATION_PREFIXES.includes(code);
}

/** What the allow-list holds: codes and NANP areas (`1-876`, SEC14a), or `*` (any country; tests and dev machines only, SEC14). */
export type AllowedCallingCodes = readonly string[] | '*';

/** Why a destination is refused: the built-in block, or a country the tenant has not allowed. */
export type DestinationRefusalReason = 'blocked_range' | 'country_not_allowed';

/**
 * `callingCode` is the number's destination as {@link destinationOf} names it: its country
 * calling code, or `1-876` for a NANP area outside the US and Canada (SEC14a).
 */
export type DestinationVerdict =
  | { ok: true; callingCode: string }
  | { ok: false; reason: DestinationRefusalReason; callingCode: string | null };

/**
 * May a call go to `e164` under `allowed`? The block first (SEC15), then the allow-list (SEC14):
 * the list must hold the number's destination, so `1` lets through the US and Canada but not a
 * NANP area of its own, which must be listed itself (`1-876`, SEC14a).
 * A number that is not E.164 is refused `country_not_allowed` with no code: nothing can be said of
 * where it goes, and the dial paths' own number checks refuse it before this ever does.
 */
export function checkDestination(e164: string, allowed: AllowedCallingCodes): DestinationVerdict {
  const callingCode = destinationOf(e164);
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
