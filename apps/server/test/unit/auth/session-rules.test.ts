import { afterEach, describe, expect, it } from 'vitest';
import {
  configureSessionRules, sessionMaxAgeMs, sessionRefusal, sessionRefusalBody, staleProofRefusal,
} from '../../../src/auth/session-rules.js';
import { SESSION_MAX_AGE_HOURS_DEFAULT } from '../../../src/config/blocks/platform.js';

/**
 * SEC21/SEC23 (a recorded revocation refuses every sign-in that began at or before it) and SEC24
 * (a sign-in older than the configured maximum is refused), both read from the token's
 * `auth_time`, which a silent token refresh does not move.
 */

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const secs = (ms: number): number => Math.floor(ms / 1000);

afterEach(() => configureSessionRules({ maxAgeHours: SESSION_MAX_AGE_HOURS_DEFAULT }));

describe('sessionRefusal — revoked (SEC21, SEC23)', () => {
  it('lets a sign-in through when nothing was revoked', () => {
    expect(sessionRefusal({ auth_time: secs(NOW - HOUR) }, { sessions_revoked_at: null }, NOW)).toBeNull();
    expect(sessionRefusal({ auth_time: secs(NOW - HOUR) }, {}, NOW)).toBeNull();
  });

  it('refuses a sign-in that began before the revocation', () => {
    const revoked = new Date(NOW - 10 * 60 * 1000);
    const refusal = sessionRefusal({ auth_time: secs(NOW - HOUR) }, { sessions_revoked_at: revoked }, NOW);
    expect(refusal).toEqual({ code: 'session_revoked', message: 'You have been signed out. Please sign in again.' });
  });

  it('refuses a sign-in in the same second as the revocation, and accepts the next second\u2019s', () => {
    const revoked = new Date(Date.parse('2026-12-10T11:00:00.700Z'));
    const sameSecond = secs(Date.parse('2026-12-10T11:00:00.000Z'));
    expect(sessionRefusal({ auth_time: sameSecond }, { sessions_revoked_at: revoked }, NOW)?.code).toBe('session_revoked');
    expect(sessionRefusal({ auth_time: sameSecond + 1 }, { sessions_revoked_at: revoked }, NOW)).toBeNull();
  });

  it('reads a revocation sent as a string (a cached user row)', () => {
    const revoked = new Date(NOW - 60_000).toISOString();
    expect(sessionRefusal({ auth_time: secs(NOW - HOUR) }, { sessions_revoked_at: revoked }, NOW)?.code).toBe('session_revoked');
    expect(sessionRefusal({ auth_time: secs(NOW - 1000) }, { sessions_revoked_at: revoked }, NOW)).toBeNull();
  });

  it('fails closed on a token without auth_time when a revocation is recorded', () => {
    expect(sessionRefusal({}, { sessions_revoked_at: new Date(NOW - HOUR) }, NOW)?.code).toBe('session_revoked');
    expect(sessionRefusal({}, { sessions_revoked_at: null }, NOW)).toBeNull();
  });
});

describe('sessionRefusal — too old (SEC24)', () => {
  it('defaults to 30 days', () => {
    expect(SESSION_MAX_AGE_HOURS_DEFAULT).toBe(720);
    expect(sessionMaxAgeMs()).toBe(720 * HOUR);
    expect(sessionRefusal({ auth_time: secs(NOW - 719 * HOUR) }, {}, NOW)).toBeNull();
    expect(sessionRefusal({ auth_time: secs(NOW - 721 * HOUR) }, {}, NOW))
      .toEqual({ code: 'session_too_old', message: 'Your sign-in has expired. Please sign in again.' });
  });

  it('follows the configured maximum', () => {
    configureSessionRules({ maxAgeHours: 12 });
    expect(sessionRefusal({ auth_time: secs(NOW - 11 * HOUR) }, {}, NOW)).toBeNull();
    expect(sessionRefusal({ auth_time: secs(NOW - 13 * HOUR) }, {}, NOW)?.code).toBe('session_too_old');
  });

  it('a revocation wins over age (the person was signed out, not timed out)', () => {
    expect(sessionRefusal({ auth_time: secs(NOW - 800 * HOUR) }, { sessions_revoked_at: new Date(NOW - HOUR) }, NOW)?.code)
      .toBe('session_revoked');
  });
});

describe('sessionRefusal — how the person signed in (docs/mobile-number-sign-in.md MN18)', () => {
  const NUMBER = '+919876543210';
  const byCode = { auth_time: secs(NOW), phone_number: NUMBER, sign_in_provider: 'phone' };
  const person = { email: null, phone_e164: NUMBER };

  it('lets a person with only a number in by that number alone', () => {
    expect(sessionRefusal(byCode, person, NOW)).toBeNull();
    for (const token of [
      { ...byCode, sign_in_provider: 'password' },
      { ...byCode, sign_in_provider: undefined },
      { ...byCode, phone_number: '+919876543211' },
    ]) expect(sessionRefusal(token, person, NOW)?.code).toBe('wrong_sign_in');
    // Their number was taken off them (MN14).
    expect(sessionRefusal(byCode, { email: null, phone_e164: null }, NOW)?.code).toBe('wrong_sign_in');
  });

  it('keeps a code away from a person with a proved address, not from one who joined that way', () => {
    expect(sessionRefusal(byCode, { email: 'a@example.com', email_unverified: false }, NOW)?.code).toBe('wrong_sign_in');
    expect(sessionRefusal(byCode, { email: 'a@example.com', email_unverified: true }, NOW)).toBeNull();
    expect(sessionRefusal({ ...byCode, sign_in_provider: 'password' }, { email: 'a@example.com', email_unverified: false }, NOW)).toBeNull();
  });

  it('sends no code for it, as the clients know none', () => {
    expect(sessionRefusalBody({ code: 'wrong_sign_in', message: 'M' })).toEqual({ error: 'Unauthorized', message: 'M' });
    expect(sessionRefusalBody({ code: 'session_revoked', message: 'M' })).toEqual({ error: 'Unauthorized', code: 'session_revoked', message: 'M' });
  });

  it('counts a proof as fresh for an hour, and one with no time never', () => {
    expect(staleProofRefusal({ auth_time: secs(NOW - HOUR) }, NOW)).toBeNull();
    expect(staleProofRefusal({ auth_time: secs(NOW - HOUR) - 1 }, NOW)?.code).toBe('session_too_old');
    expect(staleProofRefusal({}, NOW)?.code).toBe('session_too_old');
  });
});
