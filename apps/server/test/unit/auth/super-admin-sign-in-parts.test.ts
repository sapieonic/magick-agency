import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  generateRecoveryCodes, hashRecoveryCode, normaliseRecoveryCode, RECOVERY_CODE_COUNT,
} from '../../../src/auth/super-admin-recovery-codes.js';
import {
  LOCKOUT_THRESHOLD, LOCKOUT_WINDOW_MS, LoginGuardUnavailableError, SuperAdminLoginGuard, lockoutKey,
  memoryLoginGuardStore, type LoginGuardStore,
} from '../../../src/auth/super-admin-login-guard.js';
import {
  CHALLENGE_TTL_SECONDS, SESSION_AUD, SESSION_MAX_AGE_SECONDS, SESSION_TTL_SECONDS, signChallenge, signSession, superAdminBootProblems,
  verifyChallenge, verifySession,
} from '../../../src/auth/super-admin-session.js';

/** The parts of the super-admin two-step sign-in (docs/security.md §3), each on its own. */

const SECRET = 'unit-test-super-admin-secret-0123456789';
const ADMIN = { id: '11111111-1111-4111-8111-111111111111', email: 'ops@example.com', token_version: 3 };

describe('recovery codes (SEC43)', () => {
  it('ten distinct codes of 80 bits, shown as four groups of four, with their hashes', () => {
    const { codes, hashes } = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(RECOVERY_CODE_COUNT).toBe(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(hashes).toEqual(codes.map((c) => hashRecoveryCode(normaliseRecoveryCode(c)!)));
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    // The hash is never the code.
    expect(hashes.join()).not.toContain(codes[0]!.replace(/-/g, ''));
  });

  it('a code typed in lower case, with spaces or without dashes is the same code', () => {
    const { codes } = generateRecoveryCodes(1);
    const code = codes[0]!;
    const expected = normaliseRecoveryCode(code);
    expect(normaliseRecoveryCode(code.toLowerCase())).toBe(expected);
    expect(normaliseRecoveryCode(code.replace(/-/g, ' '))).toBe(expected);
    expect(normaliseRecoveryCode(code.replace(/-/g, ''))).toBe(expected);
  });

  it('anything that cannot be a code normalises to null (nothing is hashed)', () => {
    for (const bad of ['', 'ABCD-EFGH-JKLM', 'ABCD-EFGH-JKLM-NPQ1', 'ABCD-EFGH-JKLM-NPQRS', '123456']) {
      expect(normaliseRecoveryCode(bad), bad).toBeNull();
    }
  });
});

describe('per-address lockout (SEC45)', () => {
  it('locks an address after ten failures, for 15 minutes, keyed by the hashed, lower-cased address', async () => {
    let now = 1_000_000;
    const guard = new SuperAdminLoginGuard(memoryLoginGuardStore(() => now));
    for (let i = 1; i < LOCKOUT_THRESHOLD; i++) {
      expect(await guard.fail('Ops@Example.com')).toBe(i);
      expect(await guard.check('ops@example.com')).toEqual({ locked: false });
    }
    await guard.fail('ops@example.com');
    expect(await guard.check('OPS@example.com ')).toEqual({ locked: true, retryAfterSeconds: 15 * 60 });
    // Another address is untouched.
    expect(await guard.check('other@example.com')).toEqual({ locked: false });
    now += LOCKOUT_WINDOW_MS - 1000;
    expect(await guard.check('ops@example.com')).toEqual({ locked: true, retryAfterSeconds: 1 });
    now += 1000;
    expect(await guard.check('ops@example.com')).toEqual({ locked: false });
    expect(lockoutKey(' Ops@Example.com')).toBe(lockoutKey('ops@example.com'));
    expect(lockoutKey('ops@example.com')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a full sign-in clears the count', async () => {
    const guard = new SuperAdminLoginGuard(memoryLoginGuardStore());
    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i++) await guard.fail('ops@example.com');
    await guard.succeed('ops@example.com');
    expect(await guard.fail('ops@example.com')).toBe(1);
  });

  it('fails closed: a store that throws is unavailable, never "not locked"', async () => {
    const broken: LoginGuardStore = {
      read: async () => { throw new Error('ECONNREFUSED'); },
      increment: async () => { throw new Error('ECONNREFUSED'); },
      clear: async () => { throw new Error('ECONNREFUSED'); },
    };
    const guard = new SuperAdminLoginGuard(broken);
    await expect(guard.check('ops@example.com')).rejects.toBeInstanceOf(LoginGuardUnavailableError);
    await expect(guard.fail('ops@example.com')).rejects.toBeInstanceOf(LoginGuardUnavailableError);
    await expect(guard.succeed('ops@example.com')).rejects.toBeInstanceOf(LoginGuardUnavailableError);
  });

  it('fails closed: a store that does not answer in time is unavailable', async () => {
    const hanging: LoginGuardStore = {
      read: () => new Promise(() => {}),
      increment: () => new Promise(() => {}),
      clear: () => new Promise(() => {}),
    };
    const guard = new SuperAdminLoginGuard(hanging, 20);
    await expect(guard.check('ops@example.com')).rejects.toBeInstanceOf(LoginGuardUnavailableError);
    await expect(guard.fail('ops@example.com')).rejects.toBeInstanceOf(LoginGuardUnavailableError);
  });
});

describe('session and challenge tokens (SEC44, SEC47, SEC48)', () => {
  it('a session carries the token version and the sign-in time, for one hour', () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, expires_in } = signSession(SECRET, ADMIN, now);
    expect(expires_in).toBe(SESSION_TTL_SECONDS);
    expect(SESSION_TTL_SECONDS).toBe(3600);
    const claims = verifySession(token, SECRET)!;
    expect(claims).toMatchObject({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin', ver: 3, auth_time: now });
    expect((jwt.decode(token) as { exp: number; iat: number }).exp - (jwt.decode(token) as { iat: number }).iat).toBe(3600);
  });

  it('no session outlives 12 hours from the sign-in: near the end it is shorter than an hour', () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(12 * 3600);
    const now = Math.floor(Date.now() / 1000);
    const late = signSession(SECRET, ADMIN, now - SESSION_MAX_AGE_SECONDS + 600, now);
    expect(late.expires_in).toBe(600);
    expect((jwt.decode(late.token) as { exp: number }).exp).toBe(now + 600);
    expect(verifySession(late.token, SECRET)).not.toBeNull();
    const over = signSession(SECRET, ADMIN, now - SESSION_MAX_AGE_SECONDS - 1, now);
    expect(over.expires_in).toBe(0);
    expect(verifySession(over.token, SECRET)).toBeNull();
  });

  it('a challenge is no session, and a session is no challenge', () => {
    const challenge = signChallenge(SECRET, ADMIN, 'verify');
    expect(challenge.expires_in).toBe(CHALLENGE_TTL_SECONDS);
    expect(verifySession(challenge.token, SECRET)).toBeNull();
    expect(verifyChallenge(challenge.token, SECRET)).toMatchObject({ sub: ADMIN.id, stage: 'verify', ver: 3 });
    const session = signSession(SECRET, ADMIN, Math.floor(Date.now() / 1000));
    expect(verifySession(session.token, SECRET)).not.toBeNull();
    expect(verifyChallenge(session.token, SECRET)).toBeNull();
  });

  it('refuses a token signed before 0110 (no ver), another secret, another algorithm, or alg none', () => {
    const legacy = jwt.sign({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin' }, SECRET, { expiresIn: '4h' });
    expect(verifySession(legacy, SECRET)).toBeNull();
    const legacyWithAud = jwt.sign({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin' }, SECRET, { audience: SESSION_AUD });
    expect(verifySession(legacyWithAud, SECRET)).toBeNull();
    const other = signSession('another-secret-of-thirty-two-chars!!', ADMIN, Math.floor(Date.now() / 1000)).token;
    expect(verifySession(other, SECRET)).toBeNull();
    const hs512 = jwt.sign({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin', ver: 1, auth_time: 1 }, SECRET, { algorithm: 'HS512', audience: SESSION_AUD });
    expect(verifySession(hs512, SECRET)).toBeNull();
    const none = jwt.sign({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin', ver: 1, auth_time: 1 }, '', { algorithm: 'none', audience: SESSION_AUD });
    expect(verifySession(none, SECRET)).toBeNull();
  });

  it('refuses an expired session', () => {
    const expired = jwt.sign({ sub: ADMIN.id, email: ADMIN.email, type: 'super_admin', ver: 1, auth_time: 1 }, SECRET,
      { algorithm: 'HS256', audience: SESSION_AUD, expiresIn: -10 });
    expect(verifySession(expired, SECRET)).toBeNull();
  });
});

describe('boot problems (SEC50, SEC52, SEC53)', () => {
  const KEYRING = { keyring: `v1:${Buffer.alloc(32, 1).toString('base64')}` };
  const NO_KEY = { keyring: '' };
  const KMS_ONLY = { keyring: ' , ', kmsKeyId: 'arn:aws:kms:ap-south-1:123456789012:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0' };

  it('nothing when the super-admin tree is off', () => {
    expect(superAdminBootProblems({ superAdmin: undefined, telephonyCredentials: NO_KEY })).toEqual([]);
  });

  it('nothing with a 32-character secret and a keyring', () => {
    expect(superAdminBootProblems({ superAdmin: { jwtSecret: 'x'.repeat(32) }, telephonyCredentials: KEYRING })).toEqual([]);
  });

  it('nothing with a KMS key and no keyring: the secrets seal under KMS (SEC53)', () => {
    expect(superAdminBootProblems({ superAdmin: { jwtSecret: 'x'.repeat(32) }, telephonyCredentials: KMS_ONLY })).toEqual([]);
  });

  it('a secret of 16 to 31 characters is reported (boot goes on)', () => {
    const problems = superAdminBootProblems({ superAdmin: { jwtSecret: 'x'.repeat(31) }, telephonyCredentials: KEYRING });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/SUPER_ADMIN_JWT_SECRET is shorter than 32 characters/);
  });

  it('no key at all is reported: two-step sign-in cannot seal secrets', () => {
    for (const telephonyCredentials of [NO_KEY, { keyring: ' , ' }]) {
      const problems = superAdminBootProblems({ superAdmin: { jwtSecret: 'x'.repeat(48) }, telephonyCredentials });
      expect(problems).toEqual([expect.stringMatching(/Neither TELEPHONY_CREDENTIAL_KMS_KEY_ID nor TELEPHONY_CREDENTIAL_KEYS is set/)]);
    }
  });
});

describe('SUPER_ADMIN_JWT_SECRET at load (SEC50)', () => {
  it('still refuses fewer than 16 characters, and accepts 16 (shorter than 32 is a boot error line, not a refusal)', async () => {
    const { platformConfigSchema } = await import('../../../src/config/blocks/platform.js');
    expect(platformConfigSchema.safeParse({ superAdmin: { jwtSecret: 'x'.repeat(15) } }).success).toBe(false);
    expect(platformConfigSchema.safeParse({ superAdmin: { jwtSecret: 'x'.repeat(16) } }).success).toBe(true);
  });
});
