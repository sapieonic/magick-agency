// The mobile number a person signs in with (docs/mobile-number-sign-in.md MN4, MN7, MN9). The table
// is shared with the agent app's Dart port, so the two cannot send a code to different numbers.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatSignInNumber,
  parseSignInNumber,
  personLabel,
  personSignIn,
  SIGN_IN_NUMBER_ERRORS,
  signInCountries,
  signInNumberLast4,
  type SignInNumberError,
} from '../../src/sign-in-number';

const table = JSON.parse(
  readFileSync(resolve(__dirname, '../../../contracts/fixtures/agent/sign-in-numbers.json'), 'utf8'),
) as {
  messages: Record<SignInNumberError, string>;
  cases: Array<{ raw: string; picked: string; allowed: string[]; e164?: string; formatted?: string; error?: SignInNumberError }>;
};

describe('parseSignInNumber', () => {
  it.each(table.cases)('$raw picked $picked allowed $allowed', ({ raw, picked, allowed, e164, formatted, error }) => {
    expect(parseSignInNumber(raw, picked, allowed)).toEqual(
      error ? { ok: false, code: error, message: table.messages[error] } : { ok: true, e164, formatted },
    );
  });

  it('the table covers every refusal, and has words for each', () => {
    expect(new Set(table.cases.flatMap((c) => c.error ?? []))).toEqual(new Set(SIGN_IN_NUMBER_ERRORS));
    expect(Object.keys(table.messages).sort()).toEqual([...SIGN_IN_NUMBER_ERRORS].sort());
  });

  it('leaves a number it wrote unchanged, whatever country is picked', () => {
    for (const { e164, allowed } of table.cases) {
      if (e164) expect(parseSignInNumber(e164, '44', allowed)).toMatchObject({ ok: true, e164 });
    }
  });

  it('allows nothing when no country is allowed', () => {
    expect(parseSignInNumber('9876543210', '91', [])).toMatchObject({ ok: false, code: 'country_not_allowed' });
  });
});

describe('signInCountries', () => {
  it('keeps the server order and names a code the picker does not list by itself', () => {
    expect(signInCountries(['971', '91', '27']).map((c) => c.name)).toEqual(['United Arab Emirates', 'India', '+27']);
  });
});

describe('naming a person', () => {
  const phone_e164 = '+919876544821';
  it('takes the name, then the email address, then the number ending', () => {
    expect(personLabel({ display_name: ' Ravi ', email: 'r@example.in', phone_e164 })).toBe('Ravi');
    expect(personLabel({ display_name: '  ', email: 'r@example.in', phone_e164 })).toBe('r@example.in');
    expect(personLabel({ display_name: null, email: null, phone_e164 })).toBe('Mobile ending 4821');
    expect(personLabel({ display_name: null, email: null, phone_e164: null })).toBeNull();
    expect(personLabel(null)).toBeNull();
  });
  it('shows a manager how they sign in, in full', () => {
    expect(personSignIn({ email: 'r@example.in', phone_e164 })).toBe('r@example.in');
    expect(personSignIn({ email: null, phone_e164 })).toBe('+91 98765 44821');
    expect(personSignIn({})).toBeNull();
    expect(formatSignInNumber(phone_e164)).toBe('+91 98765 44821');
    expect(signInNumberLast4(phone_e164)).toBe('4821');
  });
});
