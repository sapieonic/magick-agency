/**
 * Client-side session-lifetime enforcement.
 *
 * Firebase persists auth state in localStorage and silently refreshes ID
 * tokens indefinitely, so without an explicit cap a signed-in user stays
 * authenticated forever. We stamp the moment of authentication and force a
 * re-login once SESSION_MAX_AGE_MS elapses. This is an *absolute* lifetime
 * (measured from sign-in) — not an idle/inactivity timeout.
 *
 * NOTE: this layer lives in localStorage and is therefore tamper-able, so it
 * is UX / defence-in-depth only. Real enforcement must also reject stale
 * sessions server-side (the backend returns 401, handled in api/client.ts).
 */

/** Maximum session lifetime before a forced re-auth: 6 hours from sign-in. */
export const SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const SESSION_STARTED_KEY = 'magick-session-started-at';

/** User-facing message shown on the login screen after a forced re-auth. */
export const SESSION_EXPIRED_MESSAGE =
  'Your session expired after 6 hours. Please sign in again.';

/**
 * Shown on the sign-in page when the server ended the sign-in on purpose (`session_revoked`,
 * SEC21): the person signed out of every device, or was removed from their last organisation.
 */
export const SESSION_SIGNED_OUT_MESSAGE =
  'You have been signed out. Please sign in again.';

/**
 * Shown on the sign-in page when the server refused a sign-in older than its maximum age
 * (`session_too_old`, `AUTH_SESSION_MAX_AGE_HOURS`, 30 days by default, SEC24). Names no number:
 * the age is the server's setting, not this page's, and it is not the six hours above (SEC33).
 */
export const SESSION_TOO_OLD_MESSAGE =
  'It has been too long since you last signed in. Please sign in again.';

/**
 * Shown where somebody asks for a new code, when the server no longer accepts the sign-in that their
 * last code gave: it was too old to join with (`session_too_old`), or it was ended.
 */
export const NEW_CODE_NEEDED_MESSAGE =
  'Your sign-in has ended. Please sign in again with a new code.';

/** Shown when the person signs in one way only and used the other (docs/mobile-number-sign-in.md MN18). */
export const USE_PHONE_MESSAGE = 'Please sign in with your mobile number.';
export const USE_EMAIL_MESSAGE = 'Please sign in with your email address.';

/**
 * Record the start of an authenticated session.
 *
 * Idempotent: only writes when no timestamp exists yet, so silent re-syncs
 * (page reload → onAuthStateChanged → syncSession) never reset the clock.
 * The timestamp is cleared on logout / expiry, so the next real sign-in
 * re-stamps a fresh start.
 */
export function markSessionStart(now: number = Date.now()): void {
  try {
    if (!localStorage.getItem(SESSION_STARTED_KEY)) {
      localStorage.setItem(SESSION_STARTED_KEY, String(now));
    }
  } catch {
    /* localStorage unavailable — fail open */
  }
}

/** Clear the recorded session start (on logout / forced expiry). */
export function clearSessionStart(): void {
  try {
    localStorage.removeItem(SESSION_STARTED_KEY);
  } catch {
    /* */
  }
}

/** Epoch-ms when the current session began, or null if unknown. */
export function getSessionStart(): number | null {
  try {
    const raw = localStorage.getItem(SESSION_STARTED_KEY);
    if (!raw) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) ? ts : null;
  } catch {
    return null;
  }
}

/**
 * True when an authenticated session has exceeded its maximum lifetime.
 * Returns false when no session start is recorded (nothing to expire yet).
 */
export function isSessionExpired(now: number = Date.now()): boolean {
  const started = getSessionStart();
  if (started === null) return false;
  return now - started >= SESSION_MAX_AGE_MS;
}
