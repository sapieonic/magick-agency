/**
 * The super-admin's two-step sign-in, driven the way the console drives it (docs/security.md §3),
 * for integration tests that need a real session: `POST /super-admin/login`, then enrolment
 * (`/login/mfa/enrol` + `/confirm`) the first time, or `/login/mfa/verify` with a code.
 *
 * The TOTP secret of each admin it enrols is kept here (by email), so a later sign-in of the same
 * admin in the same file can answer the second step. A code's step may be used once (SEC41): the
 * next sign-in uses the next step, which the ±1 window accepts, and waits for the clock only when
 * even that one is spent.
 *
 * Two-step sign-in needs the credential keyring to seal secrets with; a test env without
 * `TELEPHONY_CREDENTIAL_KEYS` gets a fixed test keyring through `setMfaSealerForTests`.
 */
import type { FastifyInstance } from 'fastify';
import { CredentialSealer, EnvKeyringWrapper } from '../../src/telephony/credentials/credential-sealer.js';
import { getMfaSealer, setMfaSealerForTests } from '../../src/auth/super-admin-mfa-secret.js';
import { base32Decode, hotp, totpStep } from '../../src/auth/totp.js';

export const TEST_MFA_KEYRING = `satest:${Buffer.alloc(32, 7).toString('base64')}`;

export function testMfaSealer(): CredentialSealer {
  return new CredentialSealer(new EnvKeyringWrapper(TEST_MFA_KEYRING, 'satest'));
}

/** Installs the test sealer when the configured env has no keyring. */
export function ensureTestMfaSealer(): void {
  if (!getMfaSealer()) setMfaSealerForTests(testMfaSealer());
}

const enrolled = new Map<string, { secret: Buffer; lastStep: number }>();

/** The secret this helper enrolled for an email (base32), if it did. */
export function enrolledSecret(email: string): Buffer | undefined {
  return enrolled.get(email)?.secret;
}

/** Forget an email's secret (after its MFA was reset). */
export function forgetEnrolment(email: string): void {
  enrolled.delete(email);
}

/** A code for a step later than `lastStep`, within the ±1 window of now; waits when needed. */
export async function nextCode(secret: Buffer, lastStep: number): Promise<{ code: string; step: number }> {
  for (;;) {
    const now = totpStep(Date.now());
    const step = Math.max(now, lastStep + 1);
    if (step <= now + 1) return { code: hotp(secret, step), step };
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export interface SignInResult {
  token: string;
  recoveryCodes?: string[];
}

type Injector = Pick<FastifyInstance, 'inject'>;

/**
 * Signs in through both steps; throws with the answer when a step is refused. `prefix` is where
 * the super-admin routes are mounted (`/super-admin`).
 */
export async function signInSuperAdmin(app: Injector, email: string, password: string, prefix = '/super-admin'): Promise<SignInResult> {
  ensureTestMfaSealer();
  const login = await app.inject({ method: 'POST', url: `${prefix}/login`, payload: { email, password } });
  if (login.statusCode !== 200) throw new Error(`super-admin login -> ${login.statusCode}: ${login.body}`);
  const { mfa, challenge_token } = login.json() as { mfa: 'verify' | 'enrol'; challenge_token: string };

  if (mfa === 'enrol') {
    const start = await app.inject({ method: 'POST', url: `${prefix}/login/mfa/enrol`, payload: { challenge_token } });
    if (start.statusCode !== 200) throw new Error(`super-admin enrol -> ${start.statusCode}: ${start.body}`);
    const secret = base32Decode((start.json() as { secret: string }).secret);
    const { code, step } = await nextCode(secret, -1);
    const confirm = await app.inject({ method: 'POST', url: `${prefix}/login/mfa/enrol/confirm`, payload: { challenge_token, code } });
    if (confirm.statusCode !== 200) throw new Error(`super-admin enrol confirm -> ${confirm.statusCode}: ${confirm.body}`);
    enrolled.set(email, { secret, lastStep: step });
    const body = confirm.json() as { token: string; recovery_codes: string[] };
    return { token: body.token, recoveryCodes: body.recovery_codes };
  }

  const known = enrolled.get(email);
  if (!known) throw new Error(`super-admin ${email} is enrolled, but not by this helper: no secret to answer with`);
  const { code, step } = await nextCode(known.secret, known.lastStep);
  const verify = await app.inject({ method: 'POST', url: `${prefix}/login/mfa/verify`, payload: { challenge_token, code } });
  if (verify.statusCode !== 200) throw new Error(`super-admin verify -> ${verify.statusCode}: ${verify.body}`);
  known.lastStep = step;
  return { token: (verify.json() as { token: string }).token };
}

/** Just the session token. */
export async function superAdminSessionToken(app: Injector, email: string, password: string, prefix = '/super-admin'): Promise<string> {
  return (await signInSuperAdmin(app, email, password, prefix)).token;
}
