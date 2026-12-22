/**
 * The fake identity service against the real SDK on the server side: a token it issues for a
 * password sign-in is accepted by firebase-admin in emulator mode (which also looks the user up
 * on the emulator host), and a token for an unknown user is refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Simulator } from '../src/sim/index.js';
import { RECAPTCHA_TOKEN } from '../src/sim/recaptcha.js';

const PROJECT = 'demo-e2e-selftest';
let sim: Simulator;

beforeAll(async () => {
  sim = new Simulator({ port: 0, projectId: PROJECT, voicelink: { username: 'u', password: 'p' }, serverOrigin: 'http://127.0.0.1:1' });
  await sim.start();
  process.env['FIREBASE_AUTH_EMULATOR_HOST'] = sim.origin.replace('http://', '');
});
afterAll(async () => {
  delete process.env['FIREBASE_AUTH_EMULATOR_HOST'];
  await sim.stop();
});

async function rest(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${sim.origin}/identitytoolkit.googleapis.com/v1/${path}?key=k`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

describe('fake Firebase Auth', () => {
  it('signs up, signs in and refuses a wrong password', async () => {
    const up = await rest('accounts:signUp', { email: 'Ana@E2E.test', password: 'secret-123', returnSecureToken: true });
    expect(up.status).toBe(200);
    expect(up.json['email']).toBe('ana@e2e.test');
    const ok = await rest('accounts:signInWithPassword', { email: 'ana@e2e.test', password: 'secret-123' });
    expect(ok.status).toBe(200);
    expect(typeof ok.json['idToken']).toBe('string');
    const bad = await rest('accounts:signInWithPassword', { email: 'ana@e2e.test', password: 'nope' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).toContain('INVALID_PASSWORD');
  });

  it('a refreshed token keeps when the person signed in', async () => {
    const up = await rest('accounts:signUp', { email: 'refresh@e2e.test', password: 'secret-123' });
    const authTime = (token: unknown) => (JSON.parse(Buffer.from(String(token).split('.')[1]!, 'base64url').toString()) as { auth_time: number }).auth_time;
    await new Promise((r) => setTimeout(r, 1_600));
    const r = await fetch(`${sim.origin}/securetoken.googleapis.com/v1/token?key=k`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: up.json['refreshToken'] }),
    });
    const fresh = (await r.json()) as Record<string, unknown>;
    expect(Math.abs(authTime(fresh['id_token']) - authTime(up.json['idToken']))).toBeLessThanOrEqual(1);
  });

  it('sends a reset link only to an address somebody has', async () => {
    expect((await rest('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email: 'Ana@E2E.test' })).status).toBe(200);
    const nobody = await rest('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email: 'nobody@e2e.test' });
    expect(nobody.status).toBe(400);
    expect(JSON.stringify(nobody.json)).toContain('EMAIL_NOT_FOUND');
  });

  it('signs a mobile number in with the code texted to it, to one account for good', async () => {
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const app = initializeApp({ projectId: PROJECT }, 'selftest-phone');
    const phoneNumber = '+919876500001';
    const enter = async (code: (sent: string) => string) => {
      const asked = await rest('accounts:sendVerificationCode', { phoneNumber, recaptchaToken: RECAPTCHA_TOKEN });
      return rest('accounts:signInWithPhoneNumber', { sessionInfo: asked.json['sessionInfo'], code: code(sim.firebase.smsCode(phoneNumber)!) });
    };
    try {
      expect(JSON.stringify((await rest('accounts:sendVerificationCode', { phoneNumber })).json)).toContain('CAPTCHA_CHECK_FAILED');
      expect(JSON.stringify((await enter(() => 'nope')).json)).toContain('INVALID_CODE');
      const first = await enter((sent) => sent);
      const again = await enter((sent) => sent);
      expect([first.json['isNewUser'], again.json['isNewUser']]).toEqual([true, false]);
      expect(again.json['localId']).toBe(first.json['localId']);

      const decoded = await getAuth(app).verifyIdToken(String(first.json['idToken']));
      expect(decoded).toMatchObject({ uid: first.json['localId'], phone_number: phoneNumber, firebase: { sign_in_provider: 'phone' } });
      expect(decoded.email).toBeUndefined();
    } finally {
      await deleteApp(app);
    }
  });

  it("issues tokens firebase-admin's emulator mode verifies", async () => {
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const app = initializeApp({ projectId: PROJECT }, 'selftest');
    try {
      const signIn = await rest('accounts:signUp', { email: 'verify@e2e.test', password: 'secret-123' });
      const decoded = await getAuth(app).verifyIdToken(String(signIn.json['idToken']));
      expect(decoded.email).toBe('verify@e2e.test');
      expect(decoded.email_verified).toBe(true);
      expect(decoded.uid).toBe(signIn.json['localId']);

      // A token naming a user the service never had fails the emulator-mode lookup.
      const forged = sim.firebase.idToken({ localId: 'ghost', email: 'ghost@e2e.test', password: '', createdAt: Date.now() });
      await expect(getAuth(app).verifyIdToken(forged)).rejects.toThrow();
    } finally {
      await deleteApp(app);
    }
  });
});
