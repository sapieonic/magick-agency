import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

/**
 * An invitation to a mobile number, `/agency/join/:token` (docs/mobile-number-sign-in.md MN5), with
 * the real `AuthProvider`. Invitations to an email address are `AgencyJoinPage.test.tsx`.
 */

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  getInvite: vi.fn(),
  claimInvite: vi.fn(),
  events: vi.fn(),
  getClientConfig: vi.fn(),
}));

vi.mock('firebase/app', () => ({ initializeApp: () => ({}) }));
vi.mock('firebase/auth', async () => (await import('../helpers/phoneAuth')).firebaseAuthMock);
vi.mock('../../api/auth', () => ({ createSession: mocks.createSession, getMe: vi.fn() }));
vi.mock('../../api/clientConfig', () => ({ getClientConfig: mocks.getClientConfig }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: () => ({ setActiveTenantId: vi.fn() }) }));
vi.mock('../../api/invites', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/invites')>()),
  getInvite: mocks.getInvite,
  claimInvite: mocks.claimInvite,
}));
vi.mock('../../analytics/events', () => ({
  trackAgencyInviteViewed: mocks.events,
  trackAgencyInviteClaimAttempted: mocks.events,
  trackAgencyInviteClaimSucceeded: mocks.events,
  trackAgencyInviteClaimFailed: mocks.events,
  trackAgencyInviteAddressMismatch: mocks.events,
}));

import { ApiError } from '../../api/client';
import { AuthProvider } from '../../contexts/AuthContext';
import { InvitePhoneRequiredError, InviteSignInEndedError, InviteUnavailableError } from '../../api/invites';
import AgencyJoinPage from '../../pages/agency/AgencyJoinPage';
import type { AgencyInvite } from '../../types/invite';
import { authError, enterCode, fb, NUMBER, phoneUser, resetPhoneAuth, sendCodeTo } from '../helpers/phoneAuth';

const INVITE: AgencyInvite = {
  email: null,
  phone_last4: '4821',
  role: 'agent',
  tenant_name: 'Acme',
  inviter_name: 'Ravi',
  product_name: 'Magick Agency Dialer',
  expires_at: '2026-12-29T09:00:00.000Z',
  requires_matching_address: false,
};
const SESSION = {
  user: { id: 'u1', email: null, phone_e164: NUMBER, display_name: 'Asha' },
  tenants: [], memberships: [], is_new: false, settings: {}, access: {},
};

const Where = () => <p>{`At ${useLocation().pathname}`}</p>;
const Leave = () => <Link to="/elsewhere">Leave</Link>;

async function renderJoin(signedIn: unknown = null) {
  render(
    <MemoryRouter initialEntries={['/agency/join/tok_1']}>
      <Leave />
      <AuthProvider>
        <Routes>
          <Route path="/agency/join/:token" element={<AgencyJoinPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
  fb.auth.currentUser = signedIn;
  await act(async () => { await fb.listener?.(signedIn); });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetPhoneAuth();
  // Unreadable: an invitation to a number still has to work.
  mocks.getClientConfig.mockRejectedValue(new Error('down'));
  mocks.getInvite.mockResolvedValue({ status: 'pending', invite: INVITE });
  mocks.claimInvite.mockResolvedValue(SESSION);
  mocks.createSession.mockResolvedValue({ ...SESSION, user: { ...SESSION.user, id: 'u2' } });
});

it('shows who invited them and only the ending of the number, and offers no other way in', async () => {
  await renderJoin();
  expect(screen.getByText('Acme')).toBeTruthy();
  expect(screen.getByText('Ravi')).toBeTruthy();
  expect(screen.getByText('Mobile number ending 4821')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /google/i })).toBeNull();
  expect(screen.queryByText(/google account or a password/i)).toBeNull();
  // Opened from a link: the invitation is read first, not a keyboard over it.
  expect(document.activeElement).not.toBe(screen.getByLabelText('Mobile number'));
});

it('the code claims the seat, with no session opened on the side', async () => {
  await renderJoin();
  await sendCodeTo('9876544821');
  await enterCode('123456');
  expect(mocks.claimInvite).toHaveBeenCalledWith('tok_1', 'phone-token');
  expect(mocks.createSession).not.toHaveBeenCalled();
  expect(screen.getByText('At /dialer')).toBeTruthy();
  expect(JSON.stringify(mocks.events.mock.calls)).not.toContain('4821');
});

it('another number is stopped before a code is sent', async () => {
  await renderJoin();
  await sendCodeTo('9876512345');
  expect(screen.getByRole('alert').textContent).toMatch(/number ending 4821/);
  expect(fb.signInWithPhoneNumber).not.toHaveBeenCalled();
});

it('a wrong code is said under the code and claims nothing', async () => {
  fb.confirm.mockRejectedValueOnce(authError('auth/invalid-verification-code'));
  await renderJoin();
  await sendCodeTo('9876544821');
  await enterCode('000000');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toMatch(/code is not right/i);
  expect(mocks.claimInvite).not.toHaveBeenCalled();
});

it('409 phone_required: signed out, told why, and back at an empty number field', async () => {
  mocks.claimInvite.mockRejectedValueOnce(new InvitePhoneRequiredError());
  await renderJoin();
  await sendCodeTo('9876544821');
  await enterCode('123456');
  expect(fb.signOut).toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/different mobile number, also ending 4821/);
  expect((screen.getByLabelText('Mobile number') as HTMLInputElement).value).toBe('');
});

it('a claim that failed after a right code is tried again without a new code', async () => {
  mocks.claimInvite.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await renderJoin();
  await sendCodeTo('9876544821');
  await enterCode('123456');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(fb.confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByText('At /dialer')).toBeTruthy();
});

it('an invitation withdrawn meanwhile gets its own screen', async () => {
  mocks.claimInvite.mockRejectedValueOnce(new InviteUnavailableError('revoked'));
  await renderJoin();
  await sendCodeTo('9876544821');
  await enterCode('123456');
  expect(screen.getByRole('heading', { name: 'This invitation is no longer valid' })).toBeTruthy();
});

it('says so, and asks for no number, when the option was switched off after the invitation (MN9)', async () => {
  mocks.getClientConfig.mockResolvedValue({ phone_sign_in: { enabled: false, calling_codes: [] } });
  await renderJoin();
  expect((await screen.findByText(/not available right now/i)).textContent).toMatch(/ask your supervisor/i);
  expect(screen.queryByLabelText('Mobile number')).toBeNull();
});

describe('somebody is already signed in', () => {
  const google = {
    email: 'ravi@acme.test', emailVerified: true, phoneNumber: null,
    providerData: [{ providerId: 'google.com' }], getIdToken: vi.fn().mockResolvedValue('g'),
  };

  it('with another account: says which, and the one way on signs them out', async () => {
    await renderJoin(google);
    expect(screen.getByText('ravi@acme.test')).toBeTruthy();
    expect(screen.queryByLabelText('Mobile number')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out and use that number' })); });
    expect(fb.signOut).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByLabelText('Mobile number'));
  });

  it('with the invited number: accepts at once', async () => {
    await renderJoin(phoneUser());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' })); });
    expect(fb.signInWithPhoneNumber).not.toHaveBeenCalled();
    expect(mocks.claimInvite).toHaveBeenCalledWith('tok_1', 'phone-token');
    expect(screen.getByText('At /dialer')).toBeTruthy();
  });
});

describe('the page is left while the claim is out, and the claim then fails', () => {
  let fail: () => void;
  beforeEach(() => {
    mocks.claimInvite.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')); }));
  });
  const leaveAndFail = async () => {
    fireEvent.click(screen.getByText('Leave'));
    expect(screen.getByText('At /elsewhere')).toBeTruthy();
    expect(fb.signOut).not.toHaveBeenCalled();
    await act(async () => { fail(); });
  };

  it('somebody already signed in with the number stays signed in', async () => {
    await renderJoin(phoneUser());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' })); });
    await leaveAndFail();
    expect(fb.signOut).not.toHaveBeenCalled();
  });

  it('a number proved on the page is signed out', async () => {
    await renderJoin();
    await sendCodeTo('9876544821');
    await enterCode('123456');
    await leaveAndFail();
    expect(fb.signOut).toHaveBeenCalledTimes(1);
  });
});

describe('a sign-in too old to join with (401 session_too_old)', () => {
  const asksForANewCode = () => {
    expect(fb.signOut).toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Your sign-in has ended. Please sign in again with a new code.');
    expect(document.activeElement).toBe(screen.getByLabelText('Mobile number'));
  };

  it('as the number already signed in: the same invitation asks for a new code, and takes it', async () => {
    mocks.claimInvite.mockRejectedValueOnce(new InviteSignInEndedError());
    await renderJoin(phoneUser());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' })); });
    asksForANewCode();
    await sendCodeTo('9876544821');
    await enterCode('123456');
    expect(mocks.claimInvite).toHaveBeenLastCalledWith('tok_1', 'phone-token');
    expect(screen.getByText('At /dialer')).toBeTruthy();
  });

  it('on "Try again" after a lost connection', async () => {
    mocks.claimInvite.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new InviteSignInEndedError());
    await renderJoin();
    await sendCodeTo('9876544821');
    await enterCode('123456');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    asksForANewCode();
  });

  it('found while the page opens: the invitation stays, with the number’s form', async () => {
    mocks.createSession.mockImplementationOnce(async () => {
      fb.auth.currentUser = null;
      await fb.listener?.(null);
      throw new ApiError(401, { error: 'Unauthorized', code: 'session_too_old', message: 'x' });
    });
    await renderJoin(phoneUser());
    expect(screen.getByText('Mobile number ending 4821')).toBeTruthy();
    expect(screen.queryByText(/You are signed in with/)).toBeNull();
    expect(screen.getByLabelText('Mobile number')).toBeTruthy();
  });
});
