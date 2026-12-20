/*
 * The super-admin sign-in, registered outside the authenticated scope. Part of
 * `super-admin.routes.ts`. Two steps (docs/security.md §3):
 *
 *   POST /super-admin/login                     email + password → an MFA challenge (SEC44)
 *   POST /super-admin/login/mfa/enrol           not enrolled: a new secret to add to an app (SEC40)
 *   POST /super-admin/login/mfa/enrol/confirm   its first code → session + ten recovery codes
 *   POST /super-admin/login/mfa/verify          enrolled: a code or a recovery code → session
 *
 * Every failure of either step that could tell an attacker something (no such email, an inactive
 * admin, a wrong password, a wrong or replayed code, a spent recovery code) answers the one 401
 * {@link SIGN_IN_FAILED}, and an unknown email still runs a bcrypt compare (SEC44). Each counts
 * toward the per-address lockout (SEC45); a store outage answers 503, never an unguarded sign-in.
 *
 * The second step's write (the enrolment, a spent recovery code, the TOTP step recorded as used)
 * and its audit row are one transaction (SEC105): a row that cannot be written answers 500 and
 * spends nothing, so the admin tries the same step again.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { config } from '../../../config/index.js';
import { superAdminRepository } from '@magick-agency/db/repositories/super-admin.repository';
import type { SuperAdminRecord } from '@magick-agency/db/models/super-admin.model';
import { createChildLogger } from '@magick-agency/observability';
import { writeSuperAdminAudit } from '../../../audit/super-admin-audit.js';
import {
  superAdminLoginSchema,
  superAdminMfaEnrolConfirmSchema,
  superAdminMfaEnrolStartSchema,
  superAdminMfaVerifySchema,
} from '../../validators/super-admin.validator.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { LoginGuardUnavailableError, type SuperAdminLoginGuard } from '../../../auth/super-admin-login-guard.js';
import { signChallenge, signSession, verifyChallenge, type ChallengeClaims, type MfaStage } from '../../../auth/super-admin-session.js';
import { base32Encode, generateTotpSecret, matchTotpStep, otpauthUri } from '../../../auth/totp.js';
import { generateRecoveryCodes, hashRecoveryCode, normaliseRecoveryCode } from '../../../auth/super-admin-recovery-codes.js';
import { MfaStoreUnavailableError, getMfaSealer, openMfaSecret, sealMfaSecret } from '../../../auth/super-admin-mfa-secret.js';
import { BCRYPT_ROUNDS } from './account.js';

const log = createChildLogger({ component: 'super-admin-login' });

/** The one answer to every failed sign-in, either step (SEC44). */
export const SIGN_IN_FAILED = { error: 'Unauthorized', message: 'Invalid credentials' } as const;
/** The challenge expired, was forged, or the admin changed under it (a sign-out, a password change): start again. */
export const CHALLENGE_EXPIRED = { error: 'Unauthorized', code: 'mfa_challenge_expired', message: 'Your sign-in timed out. Start again.' } as const;
const LOCKED_MESSAGE = 'Too many failed sign-ins. Try again in 15 minutes.';
const GUARD_UNAVAILABLE = { error: 'Service Unavailable', message: 'Sign-in is unavailable right now. Try again in a few minutes.' } as const;
const MFA_UNAVAILABLE = {
  error: 'Service Unavailable',
  code: 'mfa_unavailable',
  message: 'Two-step sign-in is not set up on this server. Ask your operator to set TELEPHONY_CREDENTIAL_KEYS.',
} as const;

/**
 * A bcrypt hash (cost {@link BCRYPT_ROUNDS}) of a random value nobody knows, compared against
 * when no admin has the email, so an unknown address costs the same bcrypt work as a known one
 * (SEC44). `test/unit/api/routes/super-admin-login.test.ts` pins its cost to BCRYPT_ROUNDS.
 */
export const DUMMY_PASSWORD_HASH = '$2b$10$gx2OGRPO4IE/Ks0ryMyliuJ31nUMNTTqOBdZTjO1o1guOa018yrd2';

/** The MFA steps' per-IP limit (SEC45): beside the per-address lockout, a cap on one source. */
const MFA_RATE_LIMIT = {
  max: 10,
  timeWindow: '1 minute',
  keyGenerator: (request: FastifyRequest) => `sam:${request.ip}`,
};

export interface SuperAdminLoginDeps {
  guard: SuperAdminLoginGuard;
  now?: () => number;
}

type Admin = SuperAdminRecord;

/** Registered by `superAdminRoutes` on its own instance, before the authenticated scope. */
export async function registerSuperAdminLoginRoute(app: FastifyInstance, deps: SuperAdminLoginDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const { guard } = deps;

  const secretOr503 = (reply: FastifyReply): string | null => {
    const secret = config.superAdmin?.jwtSecret;
    if (!secret) {
      void reply.code(503).send({ error: 'Service Unavailable', message: 'Super admin not configured' });
      return null;
    }
    return secret;
  };

  /** The lockout's answer for an address, or null when it may try (SEC45). Replies on refusal. */
  const lockedOrUnavailable = async (email: string, reply: FastifyReply): Promise<boolean> => {
    try {
      const state = await guard.check(email);
      if (!state.locked) return false;
      void reply.code(429).header('retry-after', String(state.retryAfterSeconds))
        .send({ error: 'Too Many Requests', code: 'sign_in_locked', message: LOCKED_MESSAGE });
      return true;
    } catch (err) {
      log.error({ err }, 'Super-admin sign-in refused: the lockout store is unavailable');
      void reply.code(503).send(GUARD_UNAVAILABLE);
      return true;
    }
  };

  /** Counts a failure and answers the uniform 401 (or 503 when the count cannot be kept). */
  const failed = async (email: string, reply: FastifyReply, reason: string, adminId?: string): Promise<FastifyReply> => {
    try {
      const count = await guard.fail(email);
      log.warn({ reason, adminId, failures: count }, 'Super-admin sign-in failed');
    } catch (err) {
      log.error({ err, reason, adminId }, 'Super-admin sign-in failed and the lockout store is unavailable');
      return reply.code(503).send(GUARD_UNAVAILABLE);
    }
    return reply.code(401).send(SIGN_IN_FAILED);
  };

  /**
   * The second step's write and its audit row in one transaction (SEC105): `write` runs on the
   * transaction's client and answers null when it found nothing to change (a replay, a moved
   * enrolment), which rolls back and writes no row. A row that cannot be written throws (500) and
   * rolls the write back with it: no enrolment whose recovery codes nobody was shown, no recovery
   * code or TOTP step spent on a sign-in that did not complete.
   */
  const writeAudited = async <T>(
    admin: Admin,
    write: (client: PoolClient) => Promise<T | null>,
    audit: (value: T) => { action: string; details: Record<string, unknown> },
  ): Promise<T | null> => withTransaction(async (client, tx) => {
    const value = await write(client);
    if (value === null) {
      await tx.rollback();
      return null;
    }
    const { action, details } = audit(value);
    await writeSuperAdminAudit({
      admin_id: admin.id, admin_email: admin.email,
      action, resource_type: 'super_admin', resource_id: admin.id, details,
    }, { client });
    return value;
  }, { pool: getPool() });

  /** Both steps passed and the sign-in is written and audited: clear the count, sign the session. */
  const signedIn = async (
    secret: string, admin: Admin, tokenVersion: number, reply: FastifyReply, extra: Record<string, unknown> = {},
  ): Promise<FastifyReply> => {
    try {
      await guard.succeed(admin.email);
    } catch (err) {
      // The sign-in is complete; a count left behind lapses with its window.
      log.warn({ err, adminId: admin.id }, 'Super-admin sign-in: could not clear the failure count');
    }
    const at = Math.floor(now() / 1000);
    const session = signSession(secret, { id: admin.id, email: admin.email, token_version: tokenVersion }, at, at);
    return reply.header('cache-control', 'no-store').send({
      token: session.token,
      expires_in: session.expires_in,
      admin: { id: admin.id, email: admin.email, name: admin.name },
      ...extra,
    });
  };

  /**
   * The challenge's admin, still active and on the version the challenge was signed for, at the
   * stage this route serves; or null after replying.
   */
  const challengeAdmin = async (
    token: string, stage: MfaStage, secret: string, reply: FastifyReply,
  ): Promise<{ claims: ChallengeClaims; admin: Admin } | null> => {
    const claims = verifyChallenge(token, secret);
    const admin = claims && claims.stage === stage ? await superAdminRepository.findByIdWithHash(claims.sub) : null;
    if (!claims || !admin || admin.status !== 'active' || admin.token_version !== claims.ver) {
      void reply.code(401).send(CHALLENGE_EXPIRED);
      return null;
    }
    if (await lockedOrUnavailable(admin.email, reply)) return null;
    return { claims, admin };
  };

  /** Opens the admin's sealed secret; replies 503 when it cannot (no keyring, a key missing). */
  const openSecret = async (
    admin: Admin, state: { sealed: NonNullable<Awaited<ReturnType<typeof superAdminRepository.getMfaState>>>['sealed']; secret_version: number },
    reply: FastifyReply,
  ): Promise<Buffer | null> => {
    try {
      return await openMfaSecret(admin.id, state.secret_version, state.sealed!);
    } catch (err) {
      if (err instanceof MfaStoreUnavailableError) {
        void reply.code(503).send(MFA_UNAVAILABLE);
      } else {
        log.error({ err, adminId: admin.id }, 'Super-admin TOTP secret could not be opened (keyring changed?)');
        void reply.code(503).send({ ...MFA_UNAVAILABLE, message: 'Two-step sign-in is unavailable for this account. Ask your operator to reset it.' });
      }
      return null;
    }
  };

  /**
   * POST /super-admin/login
   * Email + password → an MFA challenge (five minutes). Rate limited separately: 5/minute per IP.
   *
   * The key is pinned here, not inherited. A per-route `rateLimit` inherits the app-scope
   * limiter's `keyGenerator`, which keys a request carrying `Authorization: Bearer` as
   * `ipa:<ip>` and one without as `<ip>` (the `ip_auth` split, Q9): two counters, so
   * alternating a bogus bearer with none would double the brute-force budget to 10. One
   * key per IP whatever the headers, in its own namespace.
   */
  app.post('/login', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '1 minute',
        keyGenerator: (request: FastifyRequest) => `sal:${request.ip}`,
      },
    },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = secretOr503(reply);
    if (!secret) return reply;

    const parsed = parseOr400(superAdminLoginSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const { email, password } = parsed.data;
    if (await lockedOrUnavailable(email, reply)) return reply;

    const admin = await superAdminRepository.findByEmail(email);
    // Always one bcrypt compare, against the dummy hash when there is no admin (SEC44).
    const valid = await bcrypt.compare(password, admin?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!admin || !valid || admin.status !== 'active') {
      return failed(email, reply, !admin ? 'unknown_email' : !valid ? 'wrong_password' : 'inactive', admin?.id);
    }

    if (!getMfaSealer()) {
      log.error({ adminId: admin.id }, 'Super-admin sign-in refused: no credential key is set (TELEPHONY_CREDENTIAL_KMS_KEY_ID or TELEPHONY_CREDENTIAL_KEYS; two-step sign-in has no key)');
      return reply.code(503).send(MFA_UNAVAILABLE);
    }

    const stage: MfaStage = admin.mfa_enabled ? 'verify' : 'enrol';
    const challenge = signChallenge(secret, admin, stage);
    return reply.header('cache-control', 'no-store').send({
      mfa: stage,
      challenge_token: challenge.token,
      expires_in: challenge.expires_in,
    });
  });

  /**
   * POST /super-admin/login/mfa/enrol
   * An admin not yet enrolled gets a new secret (sealed and stored, not yet active): the
   * `otpauth://` URI for a QR code and the base32 secret to type. Calling it again replaces it.
   */
  app.post('/login/mfa/enrol', { config: { rateLimit: MFA_RATE_LIMIT } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = secretOr503(reply);
    if (!secret) return reply;
    const parsed = parseOr400(superAdminMfaEnrolStartSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const found = await challengeAdmin(parsed.data.challenge_token, 'enrol', secret, reply);
    if (!found) return reply;
    const { admin } = found;

    const state = await superAdminRepository.getMfaState(admin.id);
    if (!state || state.enabled_at) return reply.code(401).send(CHALLENGE_EXPIRED);

    const totpSecret = generateTotpSecret();
    try {
      const newVersion = state.secret_version + 1;
      const sealed = await sealMfaSecret(admin.id, newVersion, totpSecret);
      if (!(await superAdminRepository.storePendingMfaSecret(admin.id, sealed, newVersion))) {
        return reply.code(409).send({ error: 'Conflict', message: 'Your set-up changed in another window. Start again.' });
      }
      const secretBase32 = base32Encode(totpSecret);
      return reply.header('cache-control', 'no-store').send({
        secret: secretBase32,
        otpauth_uri: otpauthUri({ issuer: `${config.brand.name} admin`, account: admin.email, secretBase32 }),
      });
    } catch (err) {
      if (err instanceof MfaStoreUnavailableError) return reply.code(503).send(MFA_UNAVAILABLE);
      throw err;
    } finally {
      totpSecret.fill(0);
    }
  });

  /**
   * POST /super-admin/login/mfa/enrol/confirm
   * The first code from the new authenticator confirms the enrolment: two-step sign-in is on,
   * every earlier session ends, ten recovery codes are made (shown this once) and a session is
   * signed.
   */
  app.post('/login/mfa/enrol/confirm', { config: { rateLimit: MFA_RATE_LIMIT } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = secretOr503(reply);
    if (!secret) return reply;
    const parsed = parseOr400(superAdminMfaEnrolConfirmSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const found = await challengeAdmin(parsed.data.challenge_token, 'enrol', secret, reply);
    if (!found) return reply;
    const { admin } = found;

    const state = await superAdminRepository.getMfaState(admin.id);
    if (!state || state.enabled_at || !state.sealed) return reply.code(401).send(CHALLENGE_EXPIRED);

    const key = await openSecret(admin, state, reply);
    if (!key) return reply;
    const step = matchTotpStep(key, parsed.data.code.replace(/\s/g, ''), now());
    key.fill(0);
    if (step === null) return failed(admin.email, reply, 'wrong_enrol_code', admin.id);

    const recovery = generateRecoveryCodes();
    const version = await writeAudited(admin,
      (client) => superAdminRepository.confirmMfa(admin.id, state.secret_version, step, recovery.hashes, client),
      () => ({ action: 'mfa_enrol', details: { method: 'totp' } }));
    if (version === null) return failed(admin.email, reply, 'enrol_moved_or_replayed', admin.id);

    return signedIn(secret, admin, version, reply, { recovery_codes: recovery.codes });
  });

  /**
   * POST /super-admin/login/mfa/verify
   * An enrolled admin's second step: a six-digit code (±1 step, never a step already used) or one
   * of the recovery codes (each works once).
   */
  app.post('/login/mfa/verify', { config: { rateLimit: MFA_RATE_LIMIT } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = secretOr503(reply);
    if (!secret) return reply;
    const parsed = parseOr400(superAdminMfaVerifySchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const found = await challengeAdmin(parsed.data.challenge_token, 'verify', secret, reply);
    if (!found) return reply;
    const { admin } = found;

    const state = await superAdminRepository.getMfaState(admin.id);
    if (!state || !state.enabled_at || !state.sealed) return reply.code(401).send(CHALLENGE_EXPIRED);

    if (parsed.data.recovery_code !== undefined) {
      const normalised = normaliseRecoveryCode(parsed.data.recovery_code);
      const remaining = normalised
        ? await writeAudited(admin,
          (client) => superAdminRepository.useRecoveryCode(admin.id, hashRecoveryCode(normalised), client),
          (left) => ({ action: 'sign_in', details: { method: 'recovery_code', recovery_codes_left: left } }))
        : null;
      if (remaining === null) return failed(admin.email, reply, 'wrong_recovery_code', admin.id);
      log.warn({ adminId: admin.id, remaining }, 'Super-admin signed in with a recovery code');
      return signedIn(secret, admin, admin.token_version, reply, { recovery_codes_left: remaining });
    }

    const key = await openSecret(admin, state, reply);
    if (!key) return reply;
    const step = matchTotpStep(key, (parsed.data.code ?? '').replace(/\s/g, ''), now());
    key.fill(0);
    if (step === null) return failed(admin.email, reply, 'wrong_code', admin.id);
    // The replay guard (SEC41): the step must be later than the last one used, set atomically.
    const accepted = await writeAudited(admin,
      async (client) => ((await superAdminRepository.acceptTotpStep(admin.id, step, client)) ? true : null),
      () => ({ action: 'sign_in', details: { method: 'totp' } }));
    if (accepted === null) return failed(admin.email, reply, 'replayed_code', admin.id);
    return signedIn(secret, admin, admin.token_version, reply);
  });
}

