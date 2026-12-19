import { SESSION_MAX_AGE_HOURS_DEFAULT } from '../config/blocks/platform.js';
import type { DecodedFirebaseToken } from './firebase.js';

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
 */

export type SessionRefusalCode = 'session_revoked' | 'session_too_old';

export interface SessionRefusal {
  code: SessionRefusalCode;
  message: string;
}

const MESSAGES: Record<SessionRefusalCode, string> = {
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

function revokedAtMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Why this sign-in may not be used, or null when it may. Pure: `now` is passed in.
 */
export function sessionRefusal(
  token: Pick<DecodedFirebaseToken, 'auth_time'>,
  user: { sessions_revoked_at?: Date | string | null },
  now: number = Date.now(),
): SessionRefusal | null {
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
