import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { PhoneSignInConfig } from '@magick-agency/contracts/api/platform/client-config';
import { PHONE_INVITE_ERROR_CODES } from '@magick-agency/contracts/api/platform/team';

/**
 * Inviting an agent by mobile number (docs/mobile-number-sign-in.md MN3, MN7, MN8, MN10): the one
 * field, what a number changes in the form, each refusal in words, and the hand-off, where the
 * supervisor passes on the link because nothing was sent.
 */

const mocks = vi.hoisted(() => ({
  phoneSignIn: null as PhoneSignInConfig | null,
  inviteUser: vi.fn(),
  dialerOn: true,
  accounts: [{ id: 'acct-1', name: 'North' }, { id: 'acct-2', name: 'South' }],
}));

vi.mock('../../hooks/usePhoneSignInConfig', () => ({ usePhoneSignInConfig: () => mocks.phoneSignIn }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ memberships: [{ tenant_id: 't-1', account_id: null, role: 'tenant_admin', status: 'active' }] }),
}));
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'acct-1', accounts: mocks.accounts, activeTenant: { name: 'Acme Collections' } }),
}));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: () => ({ accounts: mocks.accounts }) }));
vi.mock('../../api/users', () => ({ inviteUser: mocks.inviteUser }));
vi.mock('../../analytics/events', () => ({ trackSetupEvent: vi.fn() }));
vi.mock('../../contexts/GovernanceContext', () => ({ useGovernance: () => ({ isEnabled: () => true, loading: false }) }));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: () => mocks.dialerOn, status: 'ready' }),
}));

import { ApiError } from '../../api/client';
import { InviteModal } from '../../pages/team/InviteModal';
import { SEVERAL_ACCOUNTS } from '../../pages/team/inviteScope';

const LINK = 'https://app.example.com/agency/join/tok-123';
const FIELD = 'Email or mobile number';

const contact = () => screen.getByLabelText(FIELD) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const create = () => screen.getByRole('button', { name: 'Create invite' }) as HTMLButtonElement;

function fill(number = '98765 44821', name = 'Ravi Kumar') {
  type(FIELD, number);
  type('Name', name);
  type('Account', 'acct-2');
}

const onCreated = vi.fn();
const onInvited = vi.fn();

beforeEach(() => {
  mocks.phoneSignIn = { enabled: true, calling_codes: ['91'] };
  mocks.dialerOn = true;
  mocks.inviteUser.mockResolvedValue({ channel: 'phone', sign_in_url: LINK });
  render(<InviteModal onClose={vi.fn()} onInvited={onInvited} onCreated={onCreated} />);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the form', () => {
  it('is the email form while numbers are off (MN9)', () => {
    cleanup();
    mocks.phoneSignIn = null;
    render(<InviteModal onClose={vi.fn()} onInvited={vi.fn()} onCreated={vi.fn()} />);
    const email = screen.getByLabelText('Email') as HTMLInputElement;
    expect(email.type).toBe('email');
    expect(screen.queryByText(/mobile number/i)).toBeNull();
    fireEvent.change(email, { target: { value: '9876544821' } });
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('asks for a name and holds the role at Agent for a number, and gives the picked role back for an email', async () => {
    type('Role', 'account_admin');
    type(FIELD, '9876544821');
    expect((screen.getByLabelText('Role') as HTMLInputElement).value).toBe('Agent');
    expect(screen.getByText(/can only be an agent/)).toBeTruthy();
    expect(screen.getByText('They will sign in with +91 98765 44821.')).toBeTruthy();
    expect(screen.queryByLabelText('Country')).toBeNull();
    type('Account', 'acct-2');
    expect(create().disabled).toBe(true); // no name yet (MN7)

    type(FIELD, 'asha@example.com');
    expect(screen.queryByLabelText('Name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    await waitFor(() => expect(mocks.inviteUser).toHaveBeenCalledWith('t-1', {
      email: 'asha@example.com', role: 'account_admin', account_id: 'acct-2',
    }));
  });

  it('sends the number in E.164 with the name and role agent', async () => {
    type('Role', 'account_admin');
    fill('098765-44821', '  Ravi Kumar ');
    fireEvent.click(create());
    await waitFor(() => expect(mocks.inviteUser).toHaveBeenCalledWith('t-1', {
      phone: '+919876544821', name: 'Ravi Kumar', role: 'agent', account_id: 'acct-2',
    }));
    expect(onCreated).toHaveBeenCalled();
  });

  it('makes every one of several accounts an agent seat', async () => {
    type('Role', 'account_admin');
    type('Account', SEVERAL_ACCOUNTS);
    fireEvent.click(screen.getByLabelText('North'));
    type(FIELD, '9876544821');
    type('Name', 'Ravi');
    fireEvent.click(screen.getByLabelText('South'));
    fireEvent.click(create());
    await waitFor(() => expect(mocks.inviteUser).toHaveBeenCalledWith('t-1', {
      phone: '+919876544821', name: 'Ravi', role: 'agent',
      accounts: [{ account_id: 'acct-1', role: 'agent' }, { account_id: 'acct-2', role: 'agent' }],
    }));
  });

  it.each([
    ['98765', /too short/],
    ['2234567890', /landline/],
    ['+1 415 555 2671', /cannot send a code to numbers in this country/],
    ['asha@', /Enter an email address like/],
  ])('says what is wrong with "%s" when the field is left, and sends nothing', (typed, words) => {
    fireEvent.change(contact(), { target: { value: typed } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(contact());
    expect(screen.getByRole('alert').textContent).toMatch(words);
    expect(contact().getAttribute('aria-invalid')).toBe('true');

    fireEvent.submit(contact().closest('form')!);
    expect(mocks.inviteUser).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(contact());
  });

  it('asks for the country only when there is more than one', () => {
    cleanup();
    mocks.phoneSignIn = { enabled: true, calling_codes: ['91', '971'] };
    render(<InviteModal onClose={vi.fn()} onInvited={vi.fn()} onCreated={vi.fn()} />);
    expect(screen.queryByLabelText('Country')).toBeNull();
    type(FIELD, '50 123 4567');
    type('Country', '971');
    expect(screen.getByText('They will sign in with +971 50 123 4567.')).toBeTruthy();
  });

  it.each(PHONE_INVITE_ERROR_CODES.filter((code: string) => code !== 'phone_already_member'))('puts the refusal %s in words, and keeps what was typed', async (code) => {
    mocks.inviteUser.mockRejectedValue(Object.assign(new Error('server words'), { details: { code } }));
    fill();
    fireEvent.click(create());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toBe('server words');
    expect(alert.textContent!.length).toBeGreaterThan(40);
    expect(contact().value).toBe('98765 44821');
    await waitFor(() => expect(document.activeElement).toBe(contact()));
  });

  it('shows the server’s own words for a number already on the team, which say who has it', async () => {
    const message = 'This number is already on your team, as Ravi. To send a new link, open their menu on the Team page and choose New invitation link.';
    mocks.inviteUser.mockRejectedValue(new ApiError(409, { error: 'Conflict', code: 'phone_already_member', message }));
    fill();
    fireEvent.click(create());
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(contact().value).toBe('98765 44821');
  });
});

describe('the hand-off', () => {
  it('says nothing was sent, and gives the link and WhatsApp', async () => {
    fill();
    fireEvent.click(create());
    const panel = await screen.findByTestId('phone-handoff');
    expect(screen.getByText('Now send them the link')).toBeTruthy();
    expect(panel.textContent).toContain('We have not sent anything to Ravi Kumar (+91 98765 44821)');
    expect(panel.textContent).toContain(LINK);
    expect(panel.textContent).toContain('They can also open the app and sign in with this number');
    expect(screen.getByRole('button', { name: 'Copy Invitation link' })).toBeTruthy();

    const share = screen.getByRole('link', { name: 'Share on WhatsApp' }) as HTMLAnchorElement;
    const url = new URL(share.href);
    expect(url.origin + url.pathname).toBe('https://wa.me/919876544821');
    const text = url.searchParams.get('text')!;
    expect(text).toContain('Hello Ravi Kumar, you are invited to join Acme Collections');
    expect(text).toContain('ending 4821');
    expect(text).toContain(LINK);
    expect(text).not.toContain('98765');
    expect(share.target).toBe('_blank');
    expect(share.rel).toContain('noopener');
    // The link holds the full number and the token: autocapture must not see the click (MN11).
    expect(share.closest('.ph-no-capture')).toBeTruthy();
    expect(screen.queryByTestId('agent-dialer-gated-note')).toBeNull();
  });

  it('says nothing about the name when the number is new', async () => {
    mocks.inviteUser.mockResolvedValue({ channel: 'phone', sign_in_url: LINK, user: { id: 'u-1', email: null, display_name: 'Ravi Kumar' } });
    fill();
    fireEvent.click(create());
    await screen.findByTestId('phone-handoff');
    expect(screen.queryByTestId('number-already-known')).toBeNull();
  });

  it('says whose number it was when that is another name, and greets them by it', async () => {
    mocks.inviteUser.mockResolvedValue({ channel: 'phone', sign_in_url: LINK, user: { id: 'u-1', email: null, display_name: 'R. K. Rao' } });
    fill();
    fireEvent.click(create());
    expect((await screen.findByTestId('number-already-known')).textContent)
      .toBe('This number already has an account in the name of R. K. Rao, so your team sees that name.');
    const share = screen.getByRole('link', { name: 'Share on WhatsApp' }) as HTMLAnchorElement;
    expect(new URL(share.href).searchParams.get('text')).toContain('Hello R. K. Rao,');
  });

  it('says that paused access is on again, and what to do if the number has a new owner (MN13)', async () => {
    mocks.inviteUser.mockResolvedValue({
      channel: 'phone', sign_in_url: LINK, access_resumed: true, user: { id: 'u-1', email: null, display_name: 'Ravi Kumar' },
    });
    fill();
    fireEvent.click(create());
    const note = (await screen.findByTestId('number-already-known')).textContent;
    expect(note).toContain('already on your team as Ravi Kumar. Their access was paused, and it is on again now.');
    expect(note).toContain('remove Ravi Kumar from the team and invite the number again');
  });

  it('offers the sign-in page when the server has no link to give', async () => {
    mocks.inviteUser.mockResolvedValue({ channel: 'phone', sign_in_url: null });
    fill();
    fireEvent.click(create());
    const panel = await screen.findByTestId('phone-handoff');
    expect(panel.textContent).toContain('/agency/login');
    expect(panel.textContent).not.toContain('It works once');
  });

  it('warns when the dialler is off for the organisation', async () => {
    mocks.dialerOn = false;
    fill();
    fireEvent.click(create());
    expect(await screen.findByTestId('agent-dialer-gated-note')).toBeTruthy();
  });

  it('goes straight on to the next agent, in the same account, with the cursor in the field', async () => {
    fill();
    fireEvent.click(create());
    fireEvent.click(await screen.findByRole('button', { name: 'Invite another' }));
    expect(contact().value).toBe('');
    expect((screen.getByLabelText('Account') as HTMLSelectElement).value).toBe('acct-2');
    await waitFor(() => expect(document.activeElement).toBe(contact()));
    type(FIELD, '9876500000');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
    expect(onInvited).not.toHaveBeenCalled();
  });
});
