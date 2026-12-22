import { SESSION_MAX_AGE_HOURS_DEFAULT } from '../config/blocks/platform.js';
import type { SessionEnded } from '@magick-agency/contracts/api/platform/auth';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import type { DecodedFirebaseToken } from './firebase.js';
import { provenPhoneNumber } from './session-phone.js';

/*
 * The server's own rules on a sign-in, beyond the token's signature and its one-hour expiry
 * (docs/security.md §2). Firebase refreshes an ID token silently for as long as the client keeps
 * its refresh token, and there is no service account here to ask Firebase whether a sign-in was
 * revoked (`verifyIdToken` without `checkRevoked`), so both rules read the token's `auth_time`:
 * when the person actually signed in, which a refresh does not move.
 *
 *  - SEC21/SEC23 **revoked**: the person's `users.sessions_revoked_at` is at or after `auth_time`
 *    (Sign out everywhere, removal from their last seat, deactivation). `auth_time` is whole
 *    seconds, so a sign-in in the same second as the revocation is refused too; the next second's
 *    is not.
 *  - SEC24 **too old**: `auth_time` is more than the configured maximum age ago
 *    (`AUTH_SESSION_MAX_AGE_HOURS`, default 30 days).
 *
 * Each answers 401 with its own `code`, which both clients already treat as "the sign-in is over":
 * the console signs out and shows the sign-in page, the agent app signs out once no call or
 * wrap-up is on screen (docs/mobile.md). A token without `auth_time` (Firebase always sets it; only
 * a hand-built test token lacks it) is judged only on the revocation, and fails it closed when a
 * revocation is recorded.
 *
 * A third rule reads HOW the person signed in (docs/mobile-number-sign-in.md MN18): somebody known by
 * a mobile number only must have signed in with that number. Firebase keeps one account per number
 * for ever, so whoever had the number before may have left a password or a Google account on it. Its
 * 401 has no wire `code`: a client reads it as any other "sign in again", with the message.
 */

export type SessionRefusalCode = SessionEnded['code'] | 'wrong_sign_in';

export interface SessionRefusal {
  code: SessionRefusalCode;
  message: string;
}

const MESSAGES: Record<SessionEnded['code'], string> = {
  session_revoked: 'You have been signed out. Please sign in again.',
  session_too_old: 'Your sign-in has expired. Please sign in again.',
};

let maxAgeMs = SESSION_MAX_AGE_HOURS_DEFAULT * 60 * 60 * 1000;

/** Set from config at the platform's start (`config.sessions.maxAgeHours`); tests reset it. */
export function configureSessionRules({ maxAgeHours }: { maxAgeHours: number }): void {
  maxAgeMs = maxAgeHours * 60 * 60 * 1000;
}

/** The current maximum session age in milliseconds (tests, logs). */
export function sessionMaxAgeMs(): number {
  return maxAgeMs;
}

/** How long a code typed for a number vouches for who has the number (MN18). */
const FRESH_PROOF_MS = 60 * 60 * 1000;

/**
 * The refusal of a sign-in too old to join with, else null (MN18). A refreshed token goes on saying
 * the number was proved for as long as the session may live, weeks after the SIM changed hands, so
 * joining asks for a code typed within the hour.
 */
export function staleProofRefusal(
  token: Pick<DecodedFirebaseToken, 'auth_time'>,
  now: number = Date.now(),
): SessionRefusal | null {
  return typeof token.auth_time === 'number' && now - token.auth_time * 1000 <= FRESH_PROOF_MS
    ? null
    : { code: 'session_too_old', message: MESSAGES.session_too_old };
}

/** The 401 body of a refusal. `wrong_sign_in` is ours alone and goes out without a code. */
export function sessionRefusalBody({ code, message }: SessionRefusal): { error: 'Unauthorized'; code?: SessionEnded['code']; message: string } {
  return { error: 'Unauthorized', ...(code === 'wrong_sign_in' ? {} : { code }), message };
}

/**
 * MN18, both ways round. A person with an address may not come in by SMS either: a number linked to
 * their Firebase account would open whatever role they hold with a code (MN3). Except where an
 * invitation was accepted that way and the address was never proved: the sign-in is all they have.
 */
function wrongSignIn(token: TokenFacts, user: PersonFacts): SessionRefusal | null {
  const number = provenPhoneNumber(token);
  if (user.email === null) {
    return number !== null && number === user.phone_e164
      ? null
      : { code: 'wrong_sign_in', message: 'Please sign in again with your mobile number.' };
  }
  return number !== null && user.email !== undefined && user.email_unverified === false
    ? { code: 'wrong_sign_in', message: 'Please sign in again with your email address.' }
    : null;
}

type TokenFacts = Pick<DecodedFirebaseToken, 'auth_time' | 'phone_number' | 'sign_in_provider'>;
type PersonFacts = Partial<Pick<UserRecord, 'email' | 'phone_e164' | 'email_unverified' | 'sessions_revoked_at'>>;

function revokedAtMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Why this sign-in may not be used, or null when it may. Pure: `now` is passed in.
 */
export function sessionRefusal(
  token: TokenFacts,
  user: PersonFacts,
  now: number = Date.now(),
): SessionRefusal | null {
  const wrong = wrongSignIn(token, user);
  if (wrong) return wrong;
  const signedInMs = typeof token.auth_time === 'number' && Number.isFinite(token.auth_time)
    ? token.auth_time * 1000
    : null;
  const revoked = revokedAtMs(user.sessions_revoked_at);
  // SEC23: at or before the revocation (auth_time is floored to the second, so compare in seconds).
  if (revoked !== null && (signedInMs === null || signedInMs <= Math.floor(revoked / 1000) * 1000)) {
    return { code: 'session_revoked', message: MESSAGES.session_revoked };
  }
  // SEC24.
  if (signedInMs !== null && now - signedInMs > maxAgeMs) {
    return { code: 'session_too_old', message: MESSAGES.session_too_old };
  }
  return null;
}
