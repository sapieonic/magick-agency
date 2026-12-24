/**
 * The two-step sign-in page (docs/security.md §3, SEC40–SEC44): the password step, the code
 * step (and its recovery-code switch), forced set-up with the QR code and the key, the recovery
 * codes shown once, and the copy for each failure.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  completeSignIn: vi.fn(),
  startMfaEnrolment: vi.fn(),
  confirmMfaEnrolment: vi.fn(),
  verifyMfa: vi.fn(),
}));

vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({
    login: mocks.login,
    completeSignIn: mocks.completeSignIn,
    loading: false,
    error: null,
  }),
}));

vi.mock('../../api/super-admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/super-admin')>()),
  startMfaEnrolment: mocks.startMfaEnrolment,
  confirmMfaEnrolment: mocks.confirmMfaEnrolment,
  verifyMfa: mocks.verifyMfa,
}));

import SuperAdminLoginPage, { SIGN_IN_COPY } from '../../pages/auth/SuperAdminLoginPage';
import { SuperAdminApiError } from '../../api/super-admin';

const SESSION = { token: 'session-tok', expires_in: 3600, admin: { id: 'a1', email: 'a@b.c', name: 'A' } };
const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CCCC-DD${String(i).padStart(2, '0')}`);

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<SuperAdminLoginPage />} />
        <Route path="/" element={<div>Signed in home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function submitPassword(password = 'a-long-password') {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b.c' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign In as Admin' }));
}

const unauthorised = (code?: string) =>
  new SuperAdminApiError(401, { error: 'Unauthorized', message: 'Invalid credentials', ...(code ? { code } : {}) }, 'Invalid credentials');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.completeSignIn.mockResolvedValue(undefined);
});

describe('step one: password', () => {
  it('the eye shows the password without signing in', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('text');
    expect(mocks.login).not.toHaveBeenCalled();
  });

  it('a refused password shows one message for every reason, and stays on the step', async () => {
    mocks.login.mockRejectedValue(unauthorised());
    renderPage();
    submitPassword();
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_COPY.wrongPassword);
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(mocks.completeSignIn).not.toHaveBeenCalled();
  });

  it('a lockout or an outage shows the server\'s own message', async () => {
    mocks.login.mockRejectedValue(new SuperAdminApiError(429, { code: 'sign_in_locked' }, 'Too many failed sign-ins. Try again in 15 minutes.'));
    renderPage();
    submitPassword();
    expect((await screen.findByRole('alert')).textContent).toBe('Too many failed sign-ins. Try again in 15 minutes.');
  });
});

describe('step two: an enrolled admin', () => {
  beforeEach(() => {
    mocks.login.mockResolvedValue({ mfa: 'verify', challenge_token: 'ch', expires_in: 300 });
  });

  it('a right code signs in and goes home; the session is kept only now', async () => {
    mocks.verifyMfa.mockResolvedValue(SESSION);
    renderPage();
    submitPassword();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '123 456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Signed in home')).toBeTruthy();
    expect(mocks.verifyMfa).toHaveBeenCalledWith('ch', { code: '123456' });
    expect(mocks.completeSignIn).toHaveBeenCalledWith(SESSION);
  });

  it('a wrong or reused code says so and stays on the step', async () => {
    mocks.verifyMfa.mockRejectedValue(unauthorised());
    renderPage();
    submitPassword();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_COPY.wrongCode);
    expect(screen.getByLabelText('Code')).toBeTruthy();
    expect(mocks.completeSignIn).not.toHaveBeenCalled();
  });

  it('a lapsed challenge goes back to the password step and says why', async () => {
    mocks.verifyMfa.mockRejectedValue(unauthorised('mfa_challenge_expired'));
    renderPage();
    submitPassword();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_COPY.timedOut);
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
  });

  it('a recovery code signs in after saying how many are left', async () => {
    mocks.verifyMfa.mockResolvedValue({ ...SESSION, recovery_codes_left: 2 });
    renderPage();
    submitPassword();
    fireEvent.click(await screen.findByRole('button', { name: 'Use a recovery code' }));
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: ' abcd-efgh-ijkl-mnop ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/You have 2 recovery codes left/)).toBeTruthy();
    expect(mocks.verifyMfa).toHaveBeenCalledWith('ch', { recovery_code: 'abcd-efgh-ijkl-mnop' });
    expect(mocks.completeSignIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Signed in home')).toBeTruthy();
    expect(mocks.completeSignIn).toHaveBeenCalledWith({ ...SESSION, recovery_codes_left: 2 });
  });

  it('a wrong recovery code has its own message', async () => {
    mocks.verifyMfa.mockRejectedValue(unauthorised());
    renderPage();
    submitPassword();
    fireEvent.click(await screen.findByRole('button', { name: 'Use a recovery code' }));
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_COPY.wrongRecoveryCode);
  });
});

describe('step two: an admin without two-step sign-in sets it up first', () => {
  const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

  beforeEach(() => {
    mocks.login.mockResolvedValue({ mfa: 'enrol', challenge_token: 'ch', expires_in: 300 });
    mocks.startMfaEnrolment.mockResolvedValue({
      secret: SECRET,
      otpauth_uri: `otpauth://totp/Admin:a%40b.c?secret=${SECRET}&issuer=Admin&algorithm=SHA1&digits=6&period=30`,
    });
  });

  it('shows the QR code and the key, then the ten recovery codes once, and signs in only when they are saved', async () => {
    mocks.confirmMfaEnrolment.mockResolvedValue({ ...SESSION, recovery_codes: CODES });
    renderPage();
    submitPassword();

    expect(await screen.findByText('Set up two-step sign-in')).toBeTruthy();
    expect(mocks.startMfaEnrolment).toHaveBeenCalledWith('ch');
    expect(screen.getByTestId('mfa-qr').querySelector('path')?.getAttribute('d')).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(screen.getByTestId('mfa-secret').textContent).toBe('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));

    expect(await screen.findByText('Save your recovery codes')).toBeTruthy();
    expect(mocks.confirmMfaEnrolment).toHaveBeenCalledWith('ch', '654321');
    const shown = screen.getByRole('list', { name: 'Recovery codes' }).querySelectorAll('li');
    expect([...shown].map((li) => li.textContent)).toEqual(CODES);

    const go = screen.getByRole('button', { name: 'Continue' });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.completeSignIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('I have saved these codes somewhere safe'));
    expect((go as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(go);
    expect(await screen.findByText('Signed in home')).toBeTruthy();
    expect(mocks.completeSignIn).toHaveBeenCalledWith({ ...SESSION, recovery_codes: CODES });
  });

  it('a wrong first code keeps the set-up on screen', async () => {
    mocks.confirmMfaEnrolment.mockRejectedValue(unauthorised());
    renderPage();
    submitPassword();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_COPY.wrongCode);
    expect(screen.getByTestId('mfa-secret')).toBeTruthy();
  });
});
