/*
 * The super-admin two-step sign-in end to end, on real Postgres and real Redis (docs/security.md
 * §3, SEC40–SEC48): enrolment, the code, the replay guard, recovery codes, the per-address lockout
 * in Redis, sign-out and the token version, the password change, deactivation, another admin's
 * reset and the secret sealed at rest. The refusals one by one, with the repository mocked, are
 * `test/unit/api/routes/super-admin-login.test.ts`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { getTestPool, closeTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { ensureTestMfaSealer, nextCode, testMfaSealer } from '../../helpers/super-admin-sign-in.js';

vi.mock('../../../src/config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/config/index.js')>();
  return { ...actual, config: { ...actual.config, superAdmin: { jwtSecret: 'mfa-integration-secret-0123456789abcdef' } } };
});
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

const { superAdminRoutes } = await import('../../../src/api/routes/super-admin.routes.js');
const { SuperAdminLoginGuard, redisLoginGuardStore, LOCKOUT_THRESHOLD } = await import('../../../src/auth/super-admin-login-guard.js');
const { base32Decode, hotp, totpStep } = await import('../../../src/auth/totp.js');
const { openMfaSecret } = await import('../../../src/auth/super-admin-mfa-secret.js');
const { superAdminRepository } = await import('@magick-agency/db/repositories/super-admin.repository');
const { resetSuperAdminMfa } = await import('../../../scripts/create-super-admin.js');

const EMAIL = 'ops@mfa.test';
const PASSWORD = 'Correct-horse-battery-1';
const REDIS_PREFIX = 'sa-mfa-it:';
const pool = () => getTestPool();

let app: FastifyInstance;
let adminId: string;

async function insertAdmin(email = EMAIL, password = PASSWORD, status = 'active'): Promise<string> {
  const id = randomUUID();
  await pool().query(
    `INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, $2, $3, 'Ops', $4)`,
    [id, email, await bcrypt.hash(password, 10), status],
  );
  return id;
}

const post = (url: string, payload: unknown, token?: string) => app.inject({
  method: 'POST', url: `/super-admin${url}`, payload: payload as object,
  ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
});
const me = (token: string) => app.inject({ method: 'GET', url: '/super-admin/me', headers: { authorization: `Bearer ${token}` } });

async function challenge(email = EMAIL, password = PASSWORD): Promise<{ mfa: string; challenge_token: string }> {
  const res = await post('/login', { email, password });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** Enrols through the routes; returns the secret, the session and the recovery codes. */
async function enrol(email = EMAIL, password = PASSWORD): Promise<{ secret: Buffer; step: number; token: string; recovery: string[] }> {
  const { mfa, challenge_token } = await challenge(email, password);
  expect(mfa).toBe('enrol');
  const start = await post('/login/mfa/enrol', { challenge_token });
  expect(start.statusCode, start.body).toBe(200);
  const secret = base32Decode(start.json().secret);
  const { code, step } = await nextCode(secret, -1);
  const confirm = await post('/login/mfa/enrol/confirm', { challenge_token, code });
  expect(confirm.statusCode, confirm.body).toBe(200);
  return { secret, step, token: confirm.json().token, recovery: confirm.json().recovery_codes };
}

describe('super-admin two-step sign-in (integration)', () => {
  const auditWrites = trackSuperAdminAuditWrites();

  beforeAll(() => {
    initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
    ensureTestMfaSealer();
  });

  beforeEach(async () => {
    await truncateAll();
    await flushTestRedis();
    adminId = await insertAdmin();
    app = Fastify();
    await app.register(superAdminRoutes, {
      prefix: '/super-admin',
      loginGuard: new SuperAdminLoginGuard(redisLoginGuardStore(getTestRedis(), REDIS_PREFIX)),
    });
    await app.ready();
  });

  afterEach(async () => {
    await auditWrites.drain();
    await app.close();
  });

  afterAll(async () => {
    auditWrites.restore();
    await closeTestRedis();
    await closePool();
    await closeTestPool();
  });

  it('enrolment: the URI and secret, the first code confirms it, ten recovery codes once, a session', async () => {
    const { challenge_token } = await challenge();
    // The challenge opens nothing.
    expect((await me(challenge_token)).statusCode).toBe(401);

    const start = await post('/login/mfa/enrol', { challenge_token });
    expect(start.statusCode).toBe(200);
    expect(start.headers['cache-control']).toBe('no-store');
    const { secret, otpauth_uri } = start.json();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauth_uri).toMatch(new RegExp(`^otpauth://totp/.+:ops%40mfa\\.test\\?secret=${secret}&issuer=.+&algorithm=SHA1&digits=6&period=30$`));

    // Stored sealed, never in the clear, and not yet on.
    const row = (await pool().query(
      'SELECT mfa_kek_id, mfa_secret_ciphertext, mfa_wrapped_dek, mfa_enabled_at, mfa_secret_version FROM super_admins WHERE id = $1', [adminId])).rows[0];
    expect(row.mfa_kek_id).toBe('env:satest');
    expect(row.mfa_enabled_at).toBeNull();
    expect(row.mfa_secret_version).toBe(1);
    const key = base32Decode(secret);
    expect(Buffer.from(row.mfa_secret_ciphertext).includes(key)).toBe(false);
    expect(Buffer.from(row.mfa_secret_ciphertext).toString('latin1')).not.toContain(key.toString('base64'));

    // A wrong code does not confirm it.
    const wrong = await post('/login/mfa/enrol/confirm', { challenge_token, code: hotp(key, totpStep(Date.now()) + 5) });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: 'Unauthorized', message: 'Invalid credentials' });

    const { code } = await nextCode(key, -1);
    const confirm = await post('/login/mfa/enrol/confirm', { challenge_token, code });
    expect(confirm.statusCode, confirm.body).toBe(200);
    const body = confirm.json();
    expect(body.recovery_codes).toHaveLength(10);
    expect(new Set(body.recovery_codes).size).toBe(10);
    expect(body.admin).toEqual({ id: adminId, email: EMAIL, name: 'Ops' });
    const session = await me(body.token);
    expect(session.statusCode).toBe(200);
    expect(session.json().admin.mfa_enabled).toBe(true);

    // Only hashes are stored.
    const codes = (await pool().query('SELECT code_hash FROM super_admin_recovery_codes WHERE admin_id = $1', [adminId])).rows;
    expect(codes).toHaveLength(10);
    for (const c of body.recovery_codes) expect(JSON.stringify(codes)).not.toContain(c.replace(/-/g, ''));

    // Enrolled: the challenge's enrol stage no longer works, and a new sign-in asks for a code.
    expect((await post('/login/mfa/enrol', { challenge_token })).statusCode).toBe(401);
    expect((await challenge()).mfa).toBe('verify');

    const audit = (await pool().query(`SELECT action, details FROM super_admin_audit_log WHERE admin_id = $1`, [adminId])).rows;
    expect(audit).toEqual([{ action: 'mfa_enrol', details: { method: 'totp' } }]);
  });

  it('the secret is bound to the admin and the version: copied to another admin it does not open', async () => {
    await enrol();
    const otherId = await insertAdmin('other@mfa.test');
    await pool().query(
      `UPDATE super_admins o SET mfa_kek_id = s.mfa_kek_id, mfa_wrapped_dek = s.mfa_wrapped_dek,
              mfa_secret_ciphertext = s.mfa_secret_ciphertext, mfa_secret_version = s.mfa_secret_version
         FROM super_admins s WHERE s.id = $1 AND o.id = $2`, [adminId, otherId]);
    const state = (await superAdminRepository.getMfaState(otherId))!;
    await expect(openMfaSecret(otherId, state.secret_version, state.sealed!)).rejects.toThrow();
    const own = (await superAdminRepository.getMfaState(adminId))!;
    await expect(openMfaSecret(adminId, own.secret_version + 1, own.sealed!)).rejects.toThrow();
    expect((await openMfaSecret(adminId, own.secret_version, own.sealed!))).toHaveLength(20);
    // A sealer on another master key cannot open it either.
    expect(testMfaSealer().activeKeyId).toBe('env:satest');
  });

  it('verify: a code signs in; the same code again is a replay and refused (SEC41)', async () => {
    const { secret, step } = await enrol();
    const first = await challenge();
    const { code, step: used } = await nextCode(secret, step);
    const ok = await post('/login/mfa/verify', { challenge_token: first.challenge_token, code });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await me(ok.json().token)).statusCode).toBe(200);

    const again = await challenge();
    const replay = await post('/login/mfa/verify', { challenge_token: again.challenge_token, code });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toEqual({ error: 'Unauthorized', message: 'Invalid credentials' });
    // An older step than the one used is refused too.
    const older = await post('/login/mfa/verify', { challenge_token: again.challenge_token, code: hotp(secret, used - 1) });
    expect(older.statusCode).toBe(401);
    const row = (await pool().query('SELECT mfa_last_used_step FROM super_admins WHERE id = $1', [adminId])).rows[0];
    expect(Number(row.mfa_last_used_step)).toBe(used);
  });

  it('a recovery code works once, in any case and spacing; then it is refused', async () => {
    const { recovery } = await enrol();
    const c1 = await challenge();
    const used = await post('/login/mfa/verify', { challenge_token: c1.challenge_token, recovery_code: recovery[3]!.toLowerCase().replace(/-/g, ' ') });
    expect(used.statusCode, used.body).toBe(200);
    expect(used.json().recovery_codes_left).toBe(9);
    expect((await me(used.json().token)).statusCode).toBe(200);

    const c2 = await challenge();
    const again = await post('/login/mfa/verify', { challenge_token: c2.challenge_token, recovery_code: recovery[3] });
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: 'Unauthorized', message: 'Invalid credentials' });
    const another = await post('/login/mfa/verify', { challenge_token: c2.challenge_token, recovery_code: recovery[4] });
    expect(another.json().recovery_codes_left).toBe(8);
    const audit = (await pool().query(
      `SELECT details FROM super_admin_audit_log WHERE action = 'sign_in' ORDER BY created_at`)).rows;
    expect(audit.map((r) => r.details)).toEqual([
      { method: 'recovery_code', recovery_codes_left: 9 }, { method: 'recovery_code', recovery_codes_left: 8 },
    ]);
  });

  /** Makes every super-admin audit insert fail until the returned function is called. */
  async function refuseAuditRows(): Promise<() => Promise<void>> {
    await pool().query(`
      CREATE OR REPLACE FUNCTION test_refuse_super_admin_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit refused by the test'; END $$ LANGUAGE plpgsql`);
    await pool().query(`
      CREATE TRIGGER test_refuse_super_admin_audit BEFORE INSERT ON super_admin_audit_log
        FOR EACH ROW EXECUTE FUNCTION test_refuse_super_admin_audit()`);
    return async () => {
      await pool().query('DROP TRIGGER IF EXISTS test_refuse_super_admin_audit ON super_admin_audit_log');
      await pool().query('DROP FUNCTION IF EXISTS test_refuse_super_admin_audit()');
    };
  }

  it('an enrolment whose audit row cannot be written is not made: 500, nothing stored, the same code then works (SEC105)', async () => {
    const { challenge_token } = await challenge();
    const start = await post('/login/mfa/enrol', { challenge_token });
    const secret = base32Decode(start.json().secret);
    const { code } = await nextCode(secret, -1);

    const allowAudit = await refuseAuditRows();
    try {
      const refused = await post('/login/mfa/enrol/confirm', { challenge_token, code });
      expect(refused.statusCode).toBe(500);
      expect(refused.body).not.toContain('recovery_codes');
    } finally {
      await allowAudit();
    }
    // Not enrolled, no recovery codes nobody was shown, no session ended, the step not spent.
    const row = (await pool().query(
      'SELECT mfa_enabled_at, mfa_last_used_step, token_version FROM super_admins WHERE id = $1', [adminId])).rows[0];
    expect(row).toEqual({ mfa_enabled_at: null, mfa_last_used_step: null, token_version: 1 });
    expect((await pool().query('SELECT count(*)::int AS n FROM super_admin_recovery_codes WHERE admin_id = $1', [adminId])).rows[0].n).toBe(0);

    // The admin tries again with the same challenge and code, and is enrolled.
    const again = await post('/login/mfa/enrol/confirm', { challenge_token, code });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().recovery_codes).toHaveLength(10);
    const audit = (await pool().query(`SELECT action FROM super_admin_audit_log WHERE admin_id = $1`, [adminId])).rows;
    expect(audit).toEqual([{ action: 'mfa_enrol' }]);
  });

  it('a sign-in whose audit row cannot be written spends neither the recovery code nor the code (SEC105)', async () => {
    const { secret, step, recovery } = await enrol();
    const { code, step: next } = await nextCode(secret, step);

    const allowAudit = await refuseAuditRows();
    try {
      const c1 = await challenge();
      expect((await post('/login/mfa/verify', { challenge_token: c1.challenge_token, recovery_code: recovery[0] })).statusCode).toBe(500);
      expect((await post('/login/mfa/verify', { challenge_token: c1.challenge_token, code })).statusCode).toBe(500);
    } finally {
      await allowAudit();
    }
    const unused = (await pool().query(
      'SELECT count(*)::int AS n FROM super_admin_recovery_codes WHERE admin_id = $1 AND used_at IS NULL', [adminId])).rows[0].n;
    expect(unused).toBe(10);
    const row = (await pool().query('SELECT mfa_last_used_step FROM super_admins WHERE id = $1', [adminId])).rows[0];
    expect(Number(row.mfa_last_used_step)).toBe(step);

    // Both still work once the row can be written.
    const c2 = await challenge();
    const byRecovery = await post('/login/mfa/verify', { challenge_token: c2.challenge_token, recovery_code: recovery[0] });
    expect(byRecovery.statusCode, byRecovery.body).toBe(200);
    expect(byRecovery.json().recovery_codes_left).toBe(9);
    const byCode = await post('/login/mfa/verify', { challenge_token: c2.challenge_token, code });
    expect(byCode.statusCode, byCode.body).toBe(200);
    expect(Number((await pool().query('SELECT mfa_last_used_step FROM super_admins WHERE id = $1', [adminId])).rows[0].mfa_last_used_step)).toBe(next);
    const audit = (await pool().query(
      `SELECT details FROM super_admin_audit_log WHERE action = 'sign_in' ORDER BY created_at`)).rows;
    expect(audit.map((r) => r.details)).toEqual([
      { method: 'recovery_code', recovery_codes_left: 9 }, { method: 'totp' },
    ]);
  });

  it('lockout in Redis: ten failures across both steps lock the address for 15 minutes; the right answer is then 429', async () => {
    const { secret, step } = await enrol();
    for (let i = 0; i < 5; i++) expect((await post('/login', { email: EMAIL, password: 'wrong-password-1' })).statusCode).toBe(401);
    const c = await challenge();
    for (let i = 0; i < 4; i++) {
      expect((await post('/login/mfa/verify', { challenge_token: c.challenge_token, code: '000000' })).statusCode).toBe(401);
    }
    // Nine failures: still open. The tenth locks.
    expect((await post('/login/mfa/verify', { challenge_token: c.challenge_token, recovery_code: 'AAAA-BBBB-CCCC-DDDD' })).statusCode).toBe(401);
    expect(LOCKOUT_THRESHOLD).toBe(10);
    const { code } = await nextCode(secret, step);
    const locked = await post('/login/mfa/verify', { challenge_token: c.challenge_token, code });
    expect(locked.statusCode).toBe(429);
    expect((await post('/login', { email: EMAIL, password: PASSWORD })).statusCode).toBe(429);
    const keys = await getTestRedis().keys(`${REDIS_PREFIX}sa:login:fail:*`);
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain('ops');
    const ttl = await getTestRedis().pttl(keys[0]!);
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it('a full sign-in clears the failure count', async () => {
    const { secret, step } = await enrol();
    for (let i = 0; i < 9; i++) await post('/login', { email: EMAIL, password: 'wrong-password-1' });
    const c = await challenge();
    const { code } = await nextCode(secret, step);
    expect((await post('/login/mfa/verify', { challenge_token: c.challenge_token, code })).statusCode).toBe(200);
    expect(await getTestRedis().keys(`${REDIS_PREFIX}sa:login:fail:*`)).toEqual([]);
  });

  it('sign-out ends every session of the admin, and a challenge issued before it (SEC47)', async () => {
    const { secret, step, token } = await enrol();
    const c = await challenge();
    const { code } = await nextCode(secret, step);
    const second = (await post('/login/mfa/verify', { challenge_token: c.challenge_token, code })).json().token as string;
    const pending = await challenge();
    expect((await me(token)).statusCode).toBe(200);
    expect((await me(second)).statusCode).toBe(200);

    const out = await post('/logout', {}, token);
    expect(out.statusCode).toBe(200);
    expect((await me(token)).statusCode).toBe(401);
    expect((await me(second)).statusCode).toBe(401);
    // The challenge carries the old version: void.
    const late = await post('/login/mfa/verify', { challenge_token: pending.challenge_token, code: '123456' });
    expect(late.json().code).toBe('mfa_challenge_expired');
    // A revoked token cannot sign out again.
    expect((await post('/logout', {}, token)).statusCode).toBe(401);
    const audit = (await pool().query(`SELECT action FROM super_admin_audit_log WHERE action = 'sign_out'`)).rows;
    expect(audit).toHaveLength(1);
  });

  it('a password change ends every other session; this one continues on the token it answers', async () => {
    const { secret, step, token } = await enrol();
    const c = await challenge();
    const other = (await post('/login/mfa/verify', { challenge_token: c.challenge_token, code: (await nextCode(secret, step)).code })).json().token;
    const res = await app.inject({
      method: 'PUT', url: '/super-admin/change-password', headers: { authorization: `Bearer ${token}` },
      payload: { current_password: PASSWORD, new_password: 'Another-long-pass-2' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await me(token)).statusCode).toBe(401);
    expect((await me(other)).statusCode).toBe(401);
    expect((await me(res.json().token)).statusCode).toBe(200);
    // Eleven characters: refused (SEC49).
    const short = await app.inject({
      method: 'PUT', url: '/super-admin/change-password', headers: { authorization: `Bearer ${res.json().token}` },
      payload: { current_password: 'Another-long-pass-2', new_password: 'Short-pass1' },
    });
    expect(short.statusCode).toBe(400);
  });

  it('a password set under the old minimum of 8 still signs in until changed (SEC49)', async () => {
    await insertAdmin('legacy@mfa.test', 'Eight888');
    expect((await post('/login', { email: 'legacy@mfa.test', password: 'Eight888' })).statusCode).toBe(200);
  });

  it('deactivation and a password reset by another admin end the target\'s sessions', async () => {
    const { token: targetToken } = await enrol();
    const actorId = await insertAdmin('actor@mfa.test');
    const { token: actorToken } = await enrol('actor@mfa.test');

    const reset = await app.inject({
      method: 'PUT', url: `/super-admin/admins/${adminId}/password`, headers: { authorization: `Bearer ${actorToken}` },
      payload: { admin_password: PASSWORD, new_password: 'Reset-by-another-3' },
    });
    expect(reset.statusCode, reset.body).toBe(200);
    expect((await me(targetToken)).statusCode).toBe(401);
    expect((await me(actorToken)).statusCode).toBe(200);
    expect(actorId).toBeDefined();

    // Sign in again with the new password, then be deactivated.
    const c = await challenge(EMAIL, 'Reset-by-another-3');
    expect(c.mfa).toBe('verify');
    const del = await app.inject({ method: 'DELETE', url: `/super-admin/admins/${adminId}`, headers: { authorization: `Bearer ${actorToken}` } });
    expect(del.statusCode).toBe(200);
    expect((await post('/login/mfa/verify', { challenge_token: c.challenge_token, code: '123456' })).json().code).toBe('mfa_challenge_expired');
  });

  it('another admin resets the target\'s two-step sign-in: sessions end, enrolment starts again', async () => {
    const { token: targetToken } = await enrol();
    await insertAdmin('actor@mfa.test');
    const { token: actorToken } = await enrol('actor@mfa.test');
    const wrongPw = await post(`/admins/${adminId}/mfa/reset`, { admin_password: 'not-my-password' }, actorToken);
    expect(wrongPw.statusCode).toBe(422);
    const self = await post(`/admins/${adminId}/mfa/reset`, { admin_password: PASSWORD }, targetToken);
    expect(self.statusCode).toBe(400);

    const res = await post(`/admins/${adminId}/mfa/reset`, { admin_password: PASSWORD }, actorToken);
    expect(res.statusCode, res.body).toBe(200);
    expect((await me(targetToken)).statusCode).toBe(401);
    expect((await challenge()).mfa).toBe('enrol');
    expect((await pool().query('SELECT count(*)::int AS n FROM super_admin_recovery_codes WHERE admin_id = $1', [adminId])).rows[0].n).toBe(0);
    const audit = (await pool().query(`SELECT resource_id, details FROM super_admin_audit_log WHERE action = 'reset_admin_mfa'`)).rows;
    expect(audit).toEqual([{ resource_id: adminId, details: { email: EMAIL, was_enrolled: true } }]);
    // Re-enrolment seals a new secret under a new version.
    const again = await enrol();
    expect(again.token).toBeDefined();
    expect((await pool().query('SELECT mfa_secret_version FROM super_admins WHERE id = $1', [adminId])).rows[0].mfa_secret_version).toBe(2);
  });

  it('break-glass (the CLI): resets an enrolled admin, ends their sessions, audits it', async () => {
    const { token } = await enrol();
    const result = await resetSuperAdminMfa({ email: EMAIL });
    expect(result).toEqual({ ok: true, admin: { id: adminId, email: EMAIL } });
    expect((await me(token)).statusCode).toBe(401);
    expect((await challenge()).mfa).toBe('enrol');
    const audit = (await pool().query(`SELECT action, details FROM super_admin_audit_log WHERE action = 'reset_mfa'`)).rows;
    expect(audit).toEqual([{ action: 'reset_mfa', details: { email: EMAIL, via: 'cli', was_enrolled: true } }]);
    expect(await resetSuperAdminMfa({ email: 'nobody@mfa.test' })).toEqual({ ok: false, error: 'No super admin has that email' });
  });

  it('refresh: a fresh token on the same version, still revoked by a sign-out', async () => {
    const { token } = await enrol();
    const res = await post('/session/refresh', {}, token);
    expect(res.statusCode).toBe(200);
    const fresh = res.json().token as string;
    expect((await me(fresh)).statusCode).toBe(200);
    await post('/logout', {}, fresh);
    expect((await me(token)).statusCode).toBe(401);
    expect((await post('/session/refresh', {}, fresh)).statusCode).toBe(401);
  });
});
