import { describe, expect, it, vi } from 'vitest';

/**
 * Which mobile number a sign-in proved (docs/mobile-number-sign-in.md MN4), from the claims Firebase
 * signs to the answer everything uses.
 */

const verify = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/app', () => ({ initializeApp: () => ({}), getApps: () => [] }));
vi.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: verify }) }));

import type { AppConfig } from '../../../src/config/schema.js';
import { initFirebase, verifyIdToken } from '../../../src/auth/firebase.js';
import { provenPhoneNumber } from '../../../src/auth/session-phone.js';

const NUMBER = '+919876543210';

async function decode(claims: Record<string, unknown>) {
  verify.mockResolvedValue({ uid: 'fb-1', auth_time: 1_766_000_000, ...claims });
  await initFirebase({ server: { env: 'test' }, firebase: { projectId: 'p' } } as unknown as AppConfig);
  return verifyIdToken('token');
}

describe('provenPhoneNumber', () => {
  it('is the number of a sign-in made with it', async () => {
    const token = await decode({ phone_number: NUMBER, firebase: { sign_in_provider: 'phone' } });
    expect(token).toMatchObject({ phone_number: NUMBER, sign_in_provider: 'phone' });
    expect(provenPhoneNumber(token)).toBe(NUMBER);
  });

  it.each([
    ['linked to an email account', { phone_number: NUMBER, email: 'a@example.com', firebase: { sign_in_provider: 'password' } }],
    ['linked to a Google account', { phone_number: NUMBER, firebase: { sign_in_provider: 'google.com' } }],
    ['on a token that does not name its provider', { phone_number: NUMBER }],
    ['missing from a phone sign-in', { firebase: { sign_in_provider: 'phone' } }],
    ['not a string', { phone_number: 9876543210, firebase: { sign_in_provider: 'phone' } }],
  ])('is null for a number %s', async (_what, claims) => {
    expect(provenPhoneNumber(await decode(claims))).toBeNull();
  });
});
