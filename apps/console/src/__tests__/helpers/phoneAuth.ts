import { vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';

/**
 * Firebase's half of signing in with a mobile number, for the suites that render it. Use:
 * `vi.mock('firebase/auth', async () => (await import('../helpers/phoneAuth')).firebaseAuthMock)`.
 */
export const fb = {
  auth: { currentUser: null as unknown },
  /** `onAuthStateChanged`'s callback, which `AuthProvider` registers. */
  listener: null as ((user: unknown) => Promise<void> | void) | null,
  signInWithPhoneNumber: vi.fn(),
  confirm: vi.fn(),
  signOut: vi.fn(),
  verifiers: [] as { cleared: boolean; element: HTMLElement }[],
};

class FakeVerifier {
  cleared = false;
  constructor(_auth: unknown, public element: HTMLElement, public options: { size?: string }) {
    if (options.size !== 'invisible') throw new Error('the reCAPTCHA must be invisible');
    fb.verifiers.push(this);
  }
  clear() { this.cleared = true; }
}

export const firebaseAuthMock = {
  getAuth: () => fb.auth,
  onAuthStateChanged: (_auth: unknown, cb: typeof fb.listener) => { fb.listener = cb; return () => {}; },
  RecaptchaVerifier: FakeVerifier,
  signInWithPhoneNumber: fb.signInWithPhoneNumber,
  signOut: fb.signOut,
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  sendEmailVerification: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  GoogleAuthProvider: class {},
};

export const NUMBER = '+919876544821';

export const authError = (code: string) => Object.assign(new Error(`Firebase: Error (${code}).`), { code });

export const phoneUser = (phoneNumber = NUMBER) => ({
  email: null,
  emailVerified: false,
  phoneNumber,
  providerData: [{ providerId: 'phone' }],
  getIdToken: vi.fn().mockResolvedValue('phone-token'),
});

/** A code is sent, and any code entered is right. */
export function resetPhoneAuth(): void {
  fb.auth.currentUser = null;
  fb.listener = null;
  fb.verifiers.length = 0;
  fb.confirm.mockReset().mockImplementation(async () => {
    fb.auth.currentUser = phoneUser();
    return { user: fb.auth.currentUser };
  });
  fb.signInWithPhoneNumber.mockReset().mockResolvedValue({ confirm: fb.confirm });
  fb.signOut.mockReset().mockImplementation(async () => { fb.auth.currentUser = null; });
}

export async function sendCodeTo(number: string): Promise<void> {
  fireEvent.change(await screen.findByLabelText('Mobile number'), { target: { value: number } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send code' })); });
}

export async function enterCode(code: string): Promise<void> {
  await act(async () => { fireEvent.change(screen.getByLabelText('Code from the SMS'), { target: { value: code } }); });
}
