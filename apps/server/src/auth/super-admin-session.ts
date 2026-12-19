/**
 * Super-admin tokens (docs/security.md §3).
 *
 * Two kinds, both HS256 under `SUPER_ADMIN_JWT_SECRET`, told apart by `type` and `aud`, and
 * verified with the algorithm pinned:
 *
 *  - The **MFA challenge** (SEC44): what a right password earns. Five minutes, `stage` `verify`
 *    (enrolled: send a code) or `enrol` (not enrolled: enrol first). It carries the token version,
 *    so a password change or sign-out between the two steps voids it. It opens no route but the
 *    second step's.
 *  - The **session** (SEC47, SEC48): one hour, carrying the token version (`ver`) the middleware
 *    compares on every request and `auth_time`, when the two steps were passed. A signed-in admin's
 *    console refreshes it while in use (`POST /super-admin/session/refresh`), never past
 *    {@link SESSION_MAX_AGE_SECONDS} from `auth_time`: then both steps again.
 */
import jwt from 'jsonwebtoken';
import { keyringEntries } from '../config/blocks/voice.js';

export const SESSION_TTL_SECONDS = 60 * 60;
export const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
export const CHALLENGE_TTL_SECONDS = 5 * 60;
/** Below this `SUPER_ADMIN_JWT_SECRET` is refused at load (the config schema); below 32 boot logs an error (SEC50). */
export const JWT_SECRET_RECOMMENDED_LENGTH = 32;

const ALGORITHM = 'HS256' as const;
export const SESSION_AUD = 'magick-agency/super-admin';
const CHALLENGE_AUD = 'magick-agency/super-admin-mfa';

export type MfaStage = 'verify' | 'enrol';

export interface SessionClaims {
  sub: string;
  email: string;
  type: 'super_admin';
  ver: number;
  auth_time: number;
}

export interface ChallengeClaims {
  sub: string;
  type: 'super_admin_mfa';
  stage: MfaStage;
  ver: number;
}

interface TokenSubject { id: string; email: string; token_version: number }

/**
 * A session token: an hour, or less when the sign-in (`authTime`) is near
 * {@link SESSION_MAX_AGE_SECONDS} old, so no token, refreshed or not, outlives that (SEC48).
 */
export function signSession(
  secret: string, admin: TokenSubject, authTime: number, nowSeconds: number = Math.floor(Date.now() / 1000),
): { token: string; expires_in: number } {
  const claims: SessionClaims = { sub: admin.id, email: admin.email, type: 'super_admin', ver: admin.token_version, auth_time: authTime };
  const expiresIn = Math.max(0, Math.min(SESSION_TTL_SECONDS, authTime + SESSION_MAX_AGE_SECONDS - nowSeconds));
  const token = jwt.sign(claims, secret, { algorithm: ALGORITHM, expiresIn, audience: SESSION_AUD });
  return { token, expires_in: expiresIn };
}

export function signChallenge(secret: string, admin: TokenSubject, stage: MfaStage): { token: string; expires_in: number } {
  const claims: ChallengeClaims = { sub: admin.id, type: 'super_admin_mfa', stage, ver: admin.token_version };
  const token = jwt.sign(claims, secret, { algorithm: ALGORITHM, expiresIn: CHALLENGE_TTL_SECONDS, audience: CHALLENGE_AUD });
  return { token, expires_in: CHALLENGE_TTL_SECONDS };
}

function verify(token: string, secret: string, audience: string): Record<string, unknown> | null {
  try {
    const payload = jwt.verify(token, secret, { algorithms: [ALGORITHM], audience });
    return typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The session's claims, or null for anything else: expired, forged, a challenge, or a token without `ver`. */
export function verifySession(token: string, secret: string): SessionClaims | null {
  const p = verify(token, secret, SESSION_AUD);
  if (!p || p['type'] !== 'super_admin' || typeof p['sub'] !== 'string' || typeof p['email'] !== 'string'
    || !Number.isInteger(p['ver']) || !Number.isInteger(p['auth_time'])) return null;
  return p as unknown as SessionClaims;
}

export function verifyChallenge(token: string, secret: string): ChallengeClaims | null {
  const p = verify(token, secret, CHALLENGE_AUD);
  if (!p || p['type'] !== 'super_admin_mfa' || typeof p['sub'] !== 'string'
    || (p['stage'] !== 'verify' && p['stage'] !== 'enrol') || !Number.isInteger(p['ver'])) return null;
  return p as unknown as ChallengeClaims;
}

/**
 * Boot-time problems with the super-admin sign-in, as error lines (SEC50, SEC52). Empty when the
 * super-admin tree is off or all is well. Boot never stops on these: refusing to start would take
 * the dialler down with the admin console. Two-step sign-in seals with whichever credential key
 * is configured: a KMS key alone is enough (SEC53), so the keyring is only missed when neither
 * is set.
 */
export function superAdminBootProblems(cfg: {
  superAdmin?: { jwtSecret: string } | undefined;
  telephonyCredentials: { keyring: string; kmsKeyId?: string | undefined };
}): string[] {
  if (!cfg.superAdmin) return [];
  const problems: string[] = [];
  if (cfg.superAdmin.jwtSecret.length < JWT_SECRET_RECOMMENDED_LENGTH) {
    problems.push(`SUPER_ADMIN_JWT_SECRET is shorter than ${JWT_SECRET_RECOMMENDED_LENGTH} characters: replace it with a long random value (openssl rand -base64 48). Changing it signs every super-admin out.`);
  }
  const keyConfigured = Boolean(cfg.telephonyCredentials.kmsKeyId) || keyringEntries(cfg.telephonyCredentials.keyring).length > 0;
  if (!keyConfigured) {
    problems.push('Neither TELEPHONY_CREDENTIAL_KMS_KEY_ID nor TELEPHONY_CREDENTIAL_KEYS is set: super-admin two-step sign-in has no key to seal secrets with, so no super-admin can sign in until one is set.');
  }
  return problems;
}
