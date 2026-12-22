/**
 * The mobile number a person signs in with (docs/mobile-number-sign-in.md): what an agent or a
 * supervisor types, as the one E.164 number a code is sent to, or a refusal that says what to do.
 *
 * A LEAF: no I/O. The console runs it on the invite form and both sign-in pages, the server on
 * `POST /users/invite`, and the agent app carries a hand-written Dart port (`agency_wire`). All are
 * held to one table, `packages/contracts/fixtures/agent/sign-in-numbers.json`.
 *
 * It must write a number exactly as Firebase writes the `phone_number` claim of a sign-in, because
 * the server compares the two as strings (MN4). So it is the customer search's parser
 * (`customer-search-number.ts`: spaces, dashes, a trunk 0, `00` and `+` all cleaned to E.164) with
 * two rules of its own: the country must be one codes are sent to (MN9), and an Indian number must
 * be a mobile (it starts 6 to 9), since a landline cannot receive the code.
 */

import { indianMobileDigits } from './fact-phone';
import { formatSearchNumber, parseSearchNumber, platformDefaultSearchCountry, type SearchCountry } from './customer-search-number';

export const SIGN_IN_NUMBER_ERRORS = [
  'empty',
  'too_short',
  'invalid',
  'not_mobile',
  'country_not_allowed',
] as const;
export type SignInNumberError = (typeof SIGN_IN_NUMBER_ERRORS)[number];

export type SignInNumberResult =
  | {
    ok: true;
    /** E.164 (`+919876543210`). */
    e164: string;
    /** For display: `+91 98765 43210`. */
    formatted: string;
  }
  | { ok: false; code: SignInNumberError; message: string };

const MESSAGES: Record<SignInNumberError, string> = {
  empty: 'Enter a mobile number.',
  too_short: 'This number is too short. Enter the full mobile number.',
  invalid: 'This is not a valid mobile number. Check it and try again.',
  not_mobile: 'This looks like a landline. Enter a mobile number that can receive an SMS.',
  country_not_allowed: 'We cannot send a code to this country. Use a number from a listed country.',
};

const E164 = /^\+[1-9]\d{6,14}$/;

function refuse(code: SignInNumberError): SignInNumberResult {
  return { ok: false, code, message: MESSAGES[code] };
}

/** The calling code of an E.164 number among `callingCodes`, the longest that matches; else null. */
function allowedCallingCode(e164: string, callingCodes: readonly string[]): string | null {
  return callingCodes
    .filter((code) => code !== '' && e164.startsWith(`+${code}`))
    .sort((a, b) => b.length - a.length)[0] ?? null;
}

/** The countries a picker offers, in the server's order: `phone_sign_in.calling_codes` (MN9). */
export function signInCountries(callingCodes: readonly string[]): SearchCountry[] {
  return callingCodes.map(platformDefaultSearchCountry);
}

/**
 * The typed number, with the country picked beside it, as one E.164 number or a refusal.
 *
 * @param pickedCallingCode the picker's calling code; a number typed with `+` or `00` names its own
 * @param callingCodes the calling codes a code may be sent to (`phone_sign_in.calling_codes`)
 */
export function parseSignInNumber(
  raw: string,
  pickedCallingCode: string,
  callingCodes: readonly string[],
): SignInNumberResult {
  const parsed = parseSearchNumber(raw, platformDefaultSearchCountry(pickedCallingCode));
  if (!parsed.ok) {
    return refuse(parsed.code === 'empty' || parsed.code === 'too_short' ? parsed.code : 'invalid');
  }
  if (!E164.test(parsed.e164)) return refuse('invalid');
  if (!allowedCallingCode(parsed.e164, callingCodes)) return refuse('country_not_allowed');
  if (parsed.e164.startsWith('+91') && indianMobileDigits(parsed.e164.slice(1)) === null) return refuse('not_mobile');
  return { ok: true, e164: parsed.e164, formatted: parsed.formatted };
}

/** `+91 98765 43210`: a number this module wrote, for a person to read. */
export function formatSignInNumber(e164: string): string {
  return formatSearchNumber(e164);
}

/** The last four digits: all that a join link, a log line or an audit row shows of a number (MN11). */
export function signInNumberLast4(e164: string): string {
  return e164.slice(-4);
}

/** Whoever a list, a report or an audit row names. */
export interface NamedPerson {
  display_name?: string | null;
  email?: string | null;
  phone_e164?: string | null;
}

/**
 * What to call a person: their name, else their email address, else `Mobile ending 4821` (MN7), else
 * `null`. The SQL the server's lists use (`PERSON_LABEL_SQL`, `packages/db`) writes the same words.
 */
export function personLabel(person: NamedPerson | null | undefined): string | null {
  const name = person?.display_name?.trim();
  if (name) return name;
  const email = person?.email?.trim();
  if (email) return email;
  return person?.phone_e164 ? `Mobile ending ${signInNumberLast4(person.phone_e164)}` : null;
}

/** How a person signs in, in full, for whoever manages them: their email or their number. */
export function personSignIn(person: NamedPerson | null | undefined): string | null {
  const email = person?.email?.trim();
  if (email) return email;
  return person?.phone_e164 ? formatSignInNumber(person.phone_e164) : null;
}
