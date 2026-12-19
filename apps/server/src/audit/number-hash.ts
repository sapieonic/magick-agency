import { createHmac } from 'node:crypto';
import { config } from '../config/index.js';

/**
 * The key outside production when `AUDIT_NUMBER_HASH_SECRET` is unset (development, tests). Public,
 * so production refuses to boot without its own (platform plugin, SEC102).
 */
export const DEVELOPMENT_NUMBER_HASH_KEY = 'magick-agency-development-only-number-hash-key';

/** The scheme and key version a hash is written with, so a later change of either is visible. */
const PREFIX = 'hmac-sha256:v1:';

/**
 * A keyed hash of a customer's number for an audit row (docs/security.md §6, SEC102): HMAC-SHA256
 * of the E.164 number under the deployment's `AUDIT_NUMBER_HASH_SECRET`. The trail never stores the
 * number (a DNC removal, an erasure), yet a later complaint ("you called me after I asked you to
 * stop") can be matched: hash the complainant's number the same way and search the trail for it.
 * Keyed, not a plain hash, because the space of phone numbers is small enough to enumerate: a plain
 * SHA-256 of every Indian mobile number is an afternoon's work.
 *
 * `e164` must already be normalised (`+` and digits): the same number spelled two ways would hash
 * to two values. `secret` defaults to the config's.
 */
export function auditNumberHash(e164: string, secret: string = config.auditNumberHashSecret ?? DEVELOPMENT_NUMBER_HASH_KEY): string {
  return PREFIX + createHmac('sha256', secret).update(e164, 'utf8').digest('hex');
}

/**
 * Boot check (SEC102): production refuses to start without its own key, because a hash made with
 * the public development key is a hash anyone can make. Called by the platform plugin.
 */
export function assertNumberHashSecretConfigured(env: string, secret: string | undefined): void {
  if (!secret && env === 'production') {
    throw new Error('AUDIT_NUMBER_HASH_SECRET is required in production (platform config block)');
  }
}
