import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

/**
 * Signing in with a mobile number on the console's sign-in page (docs/mobile-number-sign-in.md §4),
 * with the real `AuthProvider`: what matters is what somebody sees for each answer of
 * `POST /auth/session`, whether it follows a code or a reload.
 */

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  getMe: vi.fn(),
  getClientConfig: vi.fn(),
  trackAuthAttempted: vi.fn(),
  trackAuthSucceeded: vi.fn(),
  trackAuthFailed: vi.fn(),
}));

vi.mock('firebase/app', () => ({ initializeApp: () => ({}) }));
vi.mock('firebase/auth', async () => (await import('../helpers/phoneAuth')).firebaseAuthMock);
vi.mock('../../api/auth', () => ({ createSession: mocks.createSession, getMe: mocks.getMe }));
vi.mock('../../api/clientConfig', () => ({ getClientConfig: mocks.getClientConfig }));
vi.mock('../../analytics/events', () => ({
  trackAuthAttempted: mocks.trackAuthAttempted,
  trackAuthSucceeded: mocks.trackAuthSucceeded,
  trackAuthFailed: mocks.trackAuthFailed,
  trackEmailVerificationRequired: vi.fn(),
}));

import { AuthProvider } from '../../contexts/AuthContext';
import { ApiError } from '../../api/client';
import AgencyLoginPage from '../../pages/agency/AgencyLoginPage';
import { authError, enterCode, fb, NUMBER, phoneUser, resetPhoneAuth, sendCodeTo } from '../helpers/phoneAuth';

const SESSION = {
  user: { id: 'u1', email: null, phone_e164: NUMBER, display_name: 'Asha' },
  tenants: [{ id: 't1' }], memberships: [], is_new: false, settings: {}, access: {},
};
const refusal = (code: string, more: object = {}) =>
  new ApiError(403, { error: 'Forbidden', code, message: 'Refused.', ...more });
const ACME = { tenant_name: 'Acme', inviter_name: 'Ravi', role: 'agent' };
const pending = (...invitations: object[]) => refusal('invite_pending', { invitations });

async function renderLogin(persisted: unknown = null) {
  render(
    <MemoryRouter initialEntries={['/agency/login']}>
      <AuthProvider>
        <Routes>
          <Route path="/agency/login" element={<AgencyLoginPage />} />
          <Route path="*" element={<p>Signed in</p>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
  fb.auth.currentUser = persisted;
  await act(async () => { await fb.listener?.(persisted); });
}

/** The whole way in: the option, the number, the code. */
async function signInByNumber() {
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with mobile number' }));
  await sendCodeTo('9876544821');
  await enterCode('123456');
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  resetPhoneAuth();
  mocks.createSession.mockResolvedValue(SESSION);
  mocks.getClientConfig.mockResolvedValue({ mobile: {}, phone_sign_in: { enabled: true, calling_codes: ['91'] } });
});

describe('the option', () => {
  it.each([
    ['off', () => mocks.getClientConfig.mockResolvedValue({ mobile: {}, phone_sign_in: { enabled: false, calling_codes: ['91'] } })],
    ['absent', () => mocks.getClientConfig.mockResolvedValue({ mobile: {} })],
    ['unreadable', () => mocks.getClientConfig.mockRejectedValue(new Error('down'))],
    ['still loading', () => mocks.getClientConfig.mockReturnValue(new Promise(() => {}))],
  ])('is not offered when it is %s, and the page works without it (MN9)', async (_what, arrange) => {
    arrange();
    await renderLogin();
    expect(screen.getByRole('button', { name: /continue with google/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /mobile number/i })).toBeNull();
  });

  it('opens the number step and leads back to email and Google', async () => {
    await renderLogin();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with mobile number' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Mobile number'));
    expect(screen.queryByLabelText('Password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use email or Google' }));
    expect(screen.getByLabelText('Password')).toBeTruthy();
  });
});

describe('a right code', () => {
  it('opens the session and goes in, without the number in analytics (MN11)', async () => {
    await renderLogin();
    await signInByNumber();
    expect(await screen.findByText('Signed in')).toBeTruthy();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).toHaveBeenCalledWith('phone-token', undefined, { acceptInvitations: false });
    expect(mocks.trackAuthSucceeded).toHaveBeenCalledWith(expect.objectContaining({ provider: 'phone' }));
    const sent = JSON.stringify([mocks.trackAuthAttempted.mock.calls, mocks.trackAuthSucceeded.mock.calls]);
    expect(sent).not.toContain('4821');
  });

  it('a wrong code stays on the code step and asks the server nothing', async () => {
    fb.confirm.mockRejectedValueOnce(authError('auth/invalid-verification-code'));
    await renderLogin();
    await signInByNumber();
    expect(screen.getByRole('alert').textContent).toMatch(/code is not right/i);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});

describe('an open invitation (MN6)', () => {
  it('asks by the organisation’s name, and Accept sends the request again', async () => {
    mocks.createSession.mockRejectedValueOnce(pending(ACME));
    await renderLogin();
    await signInByNumber();

    const heading = screen.getByRole('heading', { name: 'Accept invitation from Acme?' });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByText('Ravi')).toBeTruthy();
    expect(screen.getByText('+91 98765 44821')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept' })); });

    expect(mocks.createSession).toHaveBeenLastCalledWith('phone-token', undefined, { acceptInvitations: true });
    expect(screen.getByText('Signed in')).toBeTruthy();
    expect(fb.confirm).toHaveBeenCalledTimes(1);
  });

  it('"Not now" signs out, accepts nothing and shows the number step again', async () => {
    mocks.createSession.mockRejectedValueOnce(pending(ACME));
    await renderLogin();
    await signInByNumber();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not now' })); });
    expect(fb.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Mobile number')).toBeTruthy();
  });

  it('names every organisation when there are several, and drops what it does not know', async () => {
    mocks.createSession.mockRejectedValueOnce(pending(ACME, { tenant_name: null, inviter_name: null, role: 'agent' }));
    await renderLogin();
    await signInByNumber();
    expect(screen.getByRole('heading', { name: 'Accept 2 invitations?' })).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Acme, as an agent (invited by Ravi)', 'An organisation, as an agent']);
  });

  it('a lost connection keeps the question on screen, with what to do', async () => {
    mocks.createSession.mockRejectedValueOnce(pending(ACME)).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await renderLogin();
    await signInByNumber();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept' })); });
    expect(screen.getByRole('heading', { name: 'Accept invitation from Acme?' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/check your internet/i);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept' })); });
    expect(screen.getByText('Signed in')).toBeTruthy();
  });

  it('asks again after a reload', async () => {
    mocks.createSession.mockRejectedValueOnce(pending(ACME));
    await renderLogin(phoneUser());
    expect(screen.getByRole('heading', { name: 'Accept invitation from Acme?' })).toBeTruthy();
  });
});

describe('the other answers', () => {
  it('an expired invitation: ask the supervisor, then check again (MN6)', async () => {
    mocks.createSession.mockRejectedValueOnce(refusal('invite_expired')).mockRejectedValueOnce(refusal('invite_expired'));
    await renderLogin();
    await signInByNumber();
    expect(screen.getByRole('heading', { name: 'Your invitation has expired' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('alert').textContent).toMatch(/no new invitation yet/i);

    mocks.createSession.mockRejectedValueOnce(pending(ACME));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('heading', { name: 'Accept invitation from Acme?' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a number nobody invited, kept off this tab’s storage', async () => {
    mocks.createSession.mockRejectedValueOnce(refusal('no_membership'));
    await renderLogin();
    await signInByNumber();
    expect(screen.getByRole('heading', { name: 'This number is not invited' })).toBeTruthy();
    expect(mocks.trackAuthFailed).toHaveBeenCalledWith(expect.objectContaining({ provider: 'phone', reason: 'unrecognised_account' }));
    expect(JSON.stringify(sessionStorage)).not.toContain('4821');

    mocks.createSession.mockRejectedValueOnce(refusal('no_membership'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('alert').textContent).toMatch(/still not invited/i);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use a different number' })); });
    expect(screen.getByLabelText('Mobile number')).toBeTruthy();
  });

  it('a number invited meanwhile is found by "Check again", with no new code', async () => {
    mocks.createSession.mockRejectedValueOnce(refusal('no_membership')).mockRejectedValueOnce(pending(ACME));
    await renderLogin();
    await signInByNumber();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('heading', { name: 'Accept invitation from Acme?' })).toBeTruthy();
    expect(fb.confirm).toHaveBeenCalledTimes(1);
  });

  it('a failure after a right code can be tried again without a new code', async () => {
    mocks.createSession.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await renderLogin();
    await signInByNumber();
    expect(screen.getByRole('heading', { name: 'We could not sign you in' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    await waitFor(() => expect(screen.getByText('Signed in')).toBeTruthy());
    expect(fb.confirm).toHaveBeenCalledTimes(1);
  });
});

/** A code typed too long ago to join with: `apiFetch` signs Firebase out, then the request fails. */
describe('401 session_too_old', () => {
  const tooOld = async () => {
    fb.auth.currentUser = null;
    await fb.listener?.(null);
    throw new ApiError(401, { error: 'Unauthorized', code: 'session_too_old', message: 'x' });
  };
  const asksForANewCode = () => {
    expect(screen.getByRole('alert').textContent).toBe('Your sign-in has ended. Please sign in again with a new code.');
    expect((screen.getByLabelText('Mobile number') as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(screen.getByLabelText('Mobile number'));
  };

  it.each([
    ['Accept', () => pending(ACME)],
    ['Check again', () => refusal('invite_expired')],
    ['Check again', () => refusal('no_membership')],
  ])('on "%s": back at the number, told to ask for a new code, which then works', async (button, first) => {
    mocks.createSession.mockRejectedValueOnce(first()).mockImplementationOnce(tooOld);
    await renderLogin();
    await signInByNumber();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: button })); });
    asksForANewCode();
    await sendCodeTo('9876544821');
    await enterCode('654321');
    expect(screen.getByText('Signed in')).toBeTruthy();
  });

  it('straight after the code: the form starts again from the number', async () => {
    mocks.createSession.mockImplementationOnce(tooOld);
    await renderLogin();
    await signInByNumber();
    asksForANewCode();
  });

  it.each([
    ['email_sign_in_required', 'Please sign in with your email address.', 'Email'],
    ['phone_sign_in_required', 'Please sign in with your mobile number.', 'Mobile number'],
  ])('%s: names the way in that works, and shows it', async (code, words, field) => {
    mocks.createSession.mockImplementationOnce(async () => {
      fb.auth.currentUser = null;
      await fb.listener?.(null);
      throw new ApiError(401, { error: 'Unauthorized', code, message: 'x' });
    });
    await renderLogin(phoneUser());
    expect(screen.getByRole('alert').textContent).toBe(words);
    expect(screen.getByLabelText(field)).toBeTruthy();
  });

  it('on a reload: the number’s form, and a wrong code keeps it', async () => {
    mocks.createSession.mockImplementationOnce(tooOld);
    await renderLogin(phoneUser());
    asksForANewCode();
    fb.confirm.mockRejectedValueOnce(authError('auth/invalid-verification-code'));
    await sendCodeTo('9876544821');
    await enterCode('000000');
    expect(screen.getByRole('alert').textContent).toMatch(/code is not right/i);
    await enterCode('123456');
    expect(screen.getByText('Signed in')).toBeTruthy();
  });
});
