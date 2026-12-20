/*
 * The super-admin sign-in's refusals (docs/security.md §3, SEC44–SEC47), with the repository
 * mocked: one 401 body for every failure, the dummy bcrypt compare for an unknown address, the
 * per-address lockout and its fail-closed 503, and the middleware's token version check. The
 * whole flow on real Postgres and Redis is `test/integration/api/super-admin-mfa.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'test-super-admin-secret-at-least-16';
  return {
    repo: {
      findByEmail: vi.fn(),
      findById: vi.fn(),
      findSessionById: vi.fn(),
      findByIdWithHash: vi.fn(),
      getMfaState: vi.fn(),
      acceptTotpStep: vi.fn(),
      useRecoveryCode: vi.fn(),
      bumpTokenVersion: vi.fn(),
    },
    compare: vi.fn(),
    audit: vi.fn(async () => undefined),
    /** The second step's transaction (SEC105): its client and whether it rolled back. */
    tx: { client: { query: vi.fn() }, rolledBack: false },
  };
});

vi.mock('@magick-agency/db/repositories/super-admin.repository', () => ({ superAdminRepository: mocks.repo }));
vi.mock('@magick-agency/db', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getPool: () => ({}),
}));
vi.mock('@magick-agency/db/utils/transaction', () => ({
  withTransaction: async (fn: (client: unknown, tx: unknown) => Promise<unknown>) => {
    mocks.tx.rolledBack = false;
    return fn(mocks.tx.client, { own: true, rollback: async () => { mocks.tx.rolledBack = true; } });
  },
}));
vi.mock('../../../../src/audit/super-admin-audit.js', () => ({ writeSuperAdminAudit: mocks.audit }));
vi.mock('bcryptjs', async (importOriginal) => {
  const actual = (await importOriginal()) as { default: Record<string, unknown> };
  return { default: { ...actual.default, compare: mocks.compare } };
});
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  createChildLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import Fastify from 'fastify';
import bcrypt from 'bcryptjs';
import { superAdminRoutes } from '../../../../src/api/routes/super-admin.routes.js';
import { CHALLENGE_EXPIRED, DUMMY_PASSWORD_HASH, SIGN_IN_FAILED } from '../../../../src/api/routes/super-admin/login.js';
import { BCRYPT_ROUNDS } from '../../../../src/api/routes/super-admin/account.js';
import {
  LOCKOUT_THRESHOLD, SuperAdminLoginGuard, memoryLoginGuardStore, type LoginGuardStore,
} from '../../../../src/auth/super-admin-login-guard.js';
import { setMfaSealerForTests } from '../../../../src/auth/super-admin-mfa-secret.js';
import { signChallenge } from '../../../../src/auth/super-admin-session.js';
import { signTestSuperAdminToken } from '../../../helpers/super-admin-token.js';
import { testMfaSealer } from '../../../helpers/super-admin-sign-in.js';

const SECRET = 'test-super-admin-secret-at-least-16';
const ADMIN = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'root@magick.test', name: 'Root', status: 'active' as const,
  is_system: false, mfa_enabled: true, token_version: 4, password_hash: '$2b$10$real', created_at: new Date(), updated_at: new Date(),
};

let app: FastifyInstance;

async function build(store: LoginGuardStore = memoryLoginGuardStore()): Promise<FastifyInstance> {
  const a = Fastify();
  await a.register(superAdminRoutes, { prefix: '/super-admin', loginGuard: new SuperAdminLoginGuard(store, 50) });
  await a.ready();
  return a;
}

const login = (email: string, password: string) =>
  app.inject({ method: 'POST', url: '/super-admin/login', payload: { email, password } });

beforeEach(async () => {
  vi.clearAllMocks();
  setMfaSealerForTests(testMfaSealer());
  mocks.repo.findByEmail.mockImplementation(async (email: string) => (email === ADMIN.email ? ADMIN : null));
  mocks.compare.mockImplementation(async (password: string, hash: string) => hash === ADMIN.password_hash && password === 'right-password');
  app = await build();
});

afterEach(async () => {
  await app.close();
  setMfaSealerForTests(undefined);
});

describe('POST /super-admin/login: one answer for every failure (SEC44)', () => {
  it('unknown email, wrong password and inactive admin all answer the same 401 body', async () => {
    const unknown = await login('nobody@magick.test', 'right-password');
    const wrong = await login(ADMIN.email, 'wrong-password');
    mocks.repo.findByEmail.mockResolvedValueOnce({ ...ADMIN, status: 'inactive' });
    const inactive = await login(ADMIN.email, 'right-password');
    for (const res of [unknown, wrong, inactive]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(SIGN_IN_FAILED);
      expect(res.json()).toEqual({ error: 'Unauthorized', message: 'Invalid credentials' });
    }
    expect(unknown.body).toBe(wrong.body);
    expect(inactive.body).toBe(wrong.body);
  });

  it('an unknown email still runs one bcrypt compare, against the dummy hash', async () => {
    await login('nobody@magick.test', 'whatever-password');
    expect(mocks.compare).toHaveBeenCalledTimes(1);
    expect(mocks.compare).toHaveBeenCalledWith('whatever-password', DUMMY_PASSWORD_HASH);
  });

  it('an inactive admin is compared too (the password is checked before the status)', async () => {
    mocks.repo.findByEmail.mockResolvedValueOnce({ ...ADMIN, status: 'inactive' });
    await login(ADMIN.email, 'right-password');
    expect(mocks.compare).toHaveBeenCalledWith('right-password', ADMIN.password_hash);
  });

  it('the dummy hash is a real bcrypt hash at the cost real hashes use', async () => {
    expect(bcrypt.getRounds(DUMMY_PASSWORD_HASH)).toBe(BCRYPT_ROUNDS);
  });

  it('a right password earns a challenge, never a session', async () => {
    const res = await login(ADMIN.email, 'right-password');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ mfa: 'verify', challenge_token: expect.any(String), expires_in: 300 });
    expect(res.headers['cache-control']).toBe('no-store');
    mocks.repo.findByEmail.mockResolvedValueOnce({ ...ADMIN, mfa_enabled: false });
    expect((await login(ADMIN.email, 'right-password')).json().mfa).toBe('enrol');
  });

  it('without a keyring, a right password is refused 503: no sign-in without two-step (SEC52)', async () => {
    setMfaSealerForTests(null);
    const res = await login(ADMIN.email, 'right-password');
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('mfa_unavailable');
    // A wrong password still answers the uniform 401.
    expect((await login(ADMIN.email, 'wrong-password')).statusCode).toBe(401);
  });
});

describe('per-address lockout (SEC45)', () => {
  it('ten failures lock the address: the right password is then refused 429 with Retry-After', async () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) expect((await login(ADMIN.email, 'wrong-password')).statusCode).toBe(401);
    const locked = await login(ADMIN.email, 'right-password');
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ code: 'sign_in_locked', message: 'Too many failed sign-ins. Try again in 15 minutes.' });
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(890);
    // No password work while locked.
    mocks.compare.mockClear();
    await login(ADMIN.email, 'right-password');
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it('an unknown address locks the same way, so the lockout tells nothing about which exist', async () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await login('nobody@magick.test', 'x');
    expect((await login('nobody@magick.test', 'x')).statusCode).toBe(429);
  });

  it('Redis down: the sign-in is refused 503, never let through unguarded', async () => {
    await app.close();
    const down: LoginGuardStore = {
      read: async () => { throw new Error('ECONNREFUSED'); },
      increment: async () => { throw new Error('ECONNREFUSED'); },
      clear: async () => { throw new Error('ECONNREFUSED'); },
    };
    app = await build(down);
    const res = await login(ADMIN.email, 'right-password');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Service Unavailable', message: 'Sign-in is unavailable right now. Try again in a few minutes.' });
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it('Redis failing after the read: a failure that cannot be counted is 503, not 401', async () => {
    await app.close();
    const store = memoryLoginGuardStore();
    app = await build({ ...store, increment: async () => { throw new Error('READONLY'); } });
    expect((await login(ADMIN.email, 'wrong-password')).statusCode).toBe(503);
  });

  it('a failed code counts toward the lockout of the admin\'s address', async () => {
    mocks.repo.findByIdWithHash.mockResolvedValue(ADMIN);
    mocks.repo.getMfaState.mockResolvedValue({ sealed: null, secret_version: 1, enabled_at: new Date(), last_used_step: null });
    mocks.repo.useRecoveryCode.mockResolvedValue(null);
    const challenge = signChallenge(SECRET, ADMIN, 'verify').token;
    // getMfaState says enrolled but nothing sealed: answered as an expired challenge, which does not count.
    const expired = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token: challenge, code: '123456' } });
    expect(expired.json()).toEqual(CHALLENGE_EXPIRED);
    mocks.repo.getMfaState.mockResolvedValue({
      sealed: { kek_id: 'env:satest', wrapped_dek: Buffer.alloc(60), ciphertext: Buffer.alloc(60) }, secret_version: 1, enabled_at: new Date(), last_used_step: null,
    });
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      const res = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token: challenge, recovery_code: 'AAAA-BBBB-CCCC-DDDD' } });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(SIGN_IN_FAILED);
    }
    expect((await login(ADMIN.email, 'right-password')).statusCode).toBe(429);
  });
});

describe('the second step\'s write and its audit row (SEC105)', () => {
  beforeEach(() => {
    mocks.repo.findByIdWithHash.mockResolvedValue(ADMIN);
    mocks.repo.getMfaState.mockResolvedValue({
      sealed: { kek_id: 'env:satest', wrapped_dek: Buffer.alloc(60), ciphertext: Buffer.alloc(60) }, secret_version: 1, enabled_at: new Date(), last_used_step: null,
    });
  });

  it('a recovery code is spent on the transaction\'s client, and the row is written on that same client', async () => {
    mocks.repo.useRecoveryCode.mockResolvedValue(9);
    const challenge_token = signChallenge(SECRET, ADMIN, 'verify').token;
    const res = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token, recovery_code: 'AAAA-BBBB-CCCC-DDDD' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().recovery_codes_left).toBe(9);
    expect(mocks.repo.useRecoveryCode).toHaveBeenCalledWith(ADMIN.id, expect.any(String), mocks.tx.client);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'sign_in', details: { method: 'recovery_code', recovery_codes_left: 9 } }),
      { client: mocks.tx.client },
    );
  });

  it('a row that cannot be written fails the sign-in (500): no session is signed', async () => {
    mocks.repo.useRecoveryCode.mockResolvedValue(9);
    mocks.audit.mockRejectedValueOnce(new Error('audit insert failed'));
    const challenge_token = signChallenge(SECRET, ADMIN, 'verify').token;
    const res = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token, recovery_code: 'AAAA-BBBB-CCCC-DDDD' } });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('token');
  });

  it('a code that spends nothing (no match) rolls back and writes no row', async () => {
    mocks.repo.useRecoveryCode.mockResolvedValue(null);
    const challenge_token = signChallenge(SECRET, ADMIN, 'verify').token;
    const res = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token, recovery_code: 'AAAA-BBBB-CCCC-DDDD' } });
    expect(res.statusCode).toBe(401);
    expect(mocks.tx.rolledBack).toBe(true);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('the second step\'s challenge (SEC44)', () => {
  it('a session token, a forged token, a wrong stage or a moved token version is an expired challenge', async () => {
    mocks.repo.findByIdWithHash.mockResolvedValue(ADMIN);
    const session = signTestSuperAdminToken({ sub: ADMIN.id, email: ADMIN.email, ver: ADMIN.token_version }, SECRET);
    const enrolStage = signChallenge(SECRET, ADMIN, 'enrol').token;
    const oldVersion = signChallenge(SECRET, { ...ADMIN, token_version: 3 }, 'verify').token;
    const forged = signChallenge('another-secret-of-sixteen+', ADMIN, 'verify').token;
    for (const challenge_token of [session, enrolStage, oldVersion, forged, 'not-a-jwt']) {
      const res = await app.inject({ method: 'POST', url: '/super-admin/login/mfa/verify', payload: { challenge_token, code: '123456' } });
      expect(res.statusCode, challenge_token).toBe(401);
      expect(res.json()).toEqual(CHALLENGE_EXPIRED);
    }
    expect(mocks.repo.acceptTotpStep).not.toHaveBeenCalled();
  });

  it('a challenge is no session: the middleware refuses it', async () => {
    const challenge = signChallenge(SECRET, ADMIN, 'verify').token;
    mocks.repo.findSessionById.mockResolvedValue(ADMIN);
    const res = await app.inject({ method: 'GET', url: '/super-admin/me', headers: { authorization: `Bearer ${challenge}` } });
    expect(res.statusCode).toBe(401);
  });
});

describe('session token version (SEC47)', () => {
  it('a session is accepted only while its ver is the admin\'s token_version, and only for an active admin', async () => {
    const { password_hash: _hash, ...sessionRow } = ADMIN;
    mocks.repo.findSessionById.mockResolvedValue(sessionRow);
    const me = (ver: number) => app.inject({
      method: 'GET', url: '/super-admin/me',
      headers: { authorization: `Bearer ${signTestSuperAdminToken({ sub: ADMIN.id, email: ADMIN.email, ver }, SECRET)}` },
    });
    const ok = await me(4);
    expect(ok.statusCode).toBe(200);
    // The answer never carries the version.
    expect(ok.json().admin.token_version).toBeUndefined();
    expect(ok.json().admin.email).toBe(ADMIN.email);
    expect((await me(3)).statusCode).toBe(401);
    expect((await me(5)).statusCode).toBe(401);
    mocks.repo.findSessionById.mockResolvedValue({ ...sessionRow, status: 'inactive' });
    expect((await me(4)).statusCode).toBe(401);
    mocks.repo.findSessionById.mockResolvedValue(null);
    expect((await me(4)).statusCode).toBe(401);
  });

  it('sign-out bumps the version from the one the session carries', async () => {
    mocks.repo.findSessionById.mockResolvedValue({ ...ADMIN });
    mocks.repo.bumpTokenVersion.mockResolvedValue(true);
    const token = signTestSuperAdminToken({ sub: ADMIN.id, email: ADMIN.email, ver: 4 }, SECRET);
    const res = await app.inject({ method: 'POST', url: '/super-admin/logout', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(mocks.repo.bumpTokenVersion).toHaveBeenCalledWith(ADMIN.id, 4);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'sign_out', admin_id: ADMIN.id }));
  });

  it('refresh keeps the version and the sign-in time, and stops 12 hours after the sign-in (SEC48)', async () => {
    mocks.repo.findSessionById.mockResolvedValue({ ...ADMIN });
    const authTime = Math.floor(Date.now() / 1000) - 60;
    const token = signTestSuperAdminToken({ sub: ADMIN.id, email: ADMIN.email, ver: 4, auth_time: authTime }, SECRET);
    const res = await app.inject({ method: 'POST', url: '/super-admin/session/refresh', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const fresh = JSON.parse(Buffer.from(res.json().token.split('.')[1], 'base64url').toString()) as { ver: number; auth_time: number; exp: number; iat: number };
    expect(fresh).toMatchObject({ ver: 4, auth_time: authTime });
    expect(fresh.exp - fresh.iat).toBe(3600);

    const old = signTestSuperAdminToken({ sub: ADMIN.id, email: ADMIN.email, ver: 4, auth_time: Math.floor(Date.now() / 1000) - 12 * 3600 }, SECRET);
    const refused = await app.inject({ method: 'POST', url: '/super-admin/session/refresh', headers: { authorization: `Bearer ${old}` } });
    expect(refused.statusCode).toBe(401);
  });
});
