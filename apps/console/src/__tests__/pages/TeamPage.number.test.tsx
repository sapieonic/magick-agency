import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { TenantMember } from '../../types/team';

/**
 * Team, for people who sign in with a mobile number (docs/mobile-number-sign-in.md §4): the number
 * under the name, the search, a paused person and the way back (MN12, MN13), a new link, and why
 * the role stops at Agent (MN3).
 */

const mocks = vi.hoisted(() => ({
  useTeam: vi.fn(),
  reload: vi.fn(),
  resumeMember: vi.fn(),
  resendInvite: vi.fn(),
  updateUserRole: vi.fn(),
  tenant: {} as Record<string, unknown>,
  denied: [] as string[],
}));

vi.mock('../../hooks/useTeam', () => ({ useTeam: mocks.useTeam }));
vi.mock('../../hooks/usePermission', () => ({ usePermission: (p: string) => !mocks.denied.includes(p) }));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: () => ({ accounts: [] }) }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: () => mocks.tenant }));
vi.mock('../../api/users', () => ({ resumeMember: mocks.resumeMember, updateUserRole: mocks.updateUserRole }));
vi.mock('../../api/invites', () => ({ resendInvite: mocks.resendInvite }));
vi.mock('../../components/common', () => ({ PageDescription: () => null }));

import TeamPage from '../../pages/team/TeamPage';

function member(
  id: string,
  user: Partial<TenantMember['user']>,
  membership: Partial<TenantMember['membership']> = {},
): TenantMember {
  const at = '2026-12-01T00:00:00Z';
  return {
    membership: {
      id: `m-${id}`, tenant_id: 't-1', user_id: id, account_id: null, role: 'agent', status: 'active',
      invited_by: null, invite_state: 'active', created_at: at, updated_at: at, ...membership,
    },
    user: {
      id, firebase_uid: '', email: null, phone_e164: null, display_name: null, avatar_url: null, status: 'active',
      created_at: at, updated_at: at, ...user,
    },
  };
}

const PAUSED = { status: 'inactive', paused_at: '2026-12-20T00:00:00Z' } as const;
const RAVI = member('ravi', { display_name: 'Ravi Kumar', phone_e164: '+919876544821' });
const SUNITA = member('sunita', { display_name: 'Sunita Rao', phone_e164: '+919812300777' }, PAUSED);
const ASHA = member('asha', { email: 'asha@example.com' });

function show(members: TenantMember[]) {
  mocks.useTeam.mockReturnValue({ members, loading: false, loaded: true, error: null, reload: mocks.reload });
  render(<MemoryRouter><TeamPage /></MemoryRouter>);
}
const row = (name: string) => screen.getByText(name).closest('tr')!;
const openMenu = (name: string) => fireEvent.click(within(row(name)).getByRole('button', { name: 'Member actions' }));
const menuItems = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent);

beforeEach(() => {
  mocks.denied = [];
  mocks.tenant = { tenantId: 't-1', accountId: 'a-1', role: 'tenant_admin', organisationRole: 'tenant_admin', accounts: [] };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the list', () => {
  it('asks for paused people, and shows the number under the name', () => {
    show([RAVI, ASHA]);
    expect(mocks.useTeam).toHaveBeenCalledWith({ includePaused: true });
    expect(row('Ravi Kumar').textContent).toContain('+91 98765 44821');
    expect(row('asha').textContent).toContain('asha@example.com');
  });

  it('names somebody with no name by the ending of their number', () => {
    show([member('x', { phone_e164: '+919876544821' })]);
    expect(screen.getByText('Mobile ending 4821')).toBeTruthy();
  });

  it('is searched by name, email and number', () => {
    show([RAVI, ASHA, SUNITA, ...Array.from({ length: 6 }, (_, i) => member(`p${i}`, { email: `p${i}@example.com` }))]);
    const search = screen.getByLabelText('Search the team by name, email or mobile number');
    fireEvent.change(search, { target: { value: '098765-44821' } });
    expect(screen.getAllByRole('row')).toHaveLength(2);
    expect(row('Ravi Kumar')).toBeTruthy();
    expect(screen.getByText('1 of 9 people')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'nobody' } });
    expect(screen.getByRole('status').textContent).toBe('Nobody matches “nobody”.');
    expect(search.closest('.ph-no-capture')).toBeTruthy();
  });
});

describe('a paused person (MN12, MN13)', () => {
  const turnOn = () => fireEvent.click(within(row('Sunita Rao')).getByRole('button', { name: /Turn access back on/ }));

  it('is marked Paused, and has only Remove in the menu', () => {
    show([SUNITA, RAVI]);
    expect(within(row('Sunita Rao')).getByText('Paused')).toBeTruthy();
    expect(within(row('Ravi Kumar')).queryByText('Paused')).toBeNull();
    openMenu('Sunita Rao');
    expect(menuItems()).toEqual(['Remove']);
  });

  it('comes back after the supervisor says the number is still theirs', async () => {
    mocks.resumeMember.mockResolvedValue({ resumed: 1 });
    show([SUNITA]);
    turnOn();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(
      'Sunita Rao’s access is paused. Check that +91 98123 00777 is still theirs before you turn it back on.',
    );
    expect(mocks.resumeMember).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, turn it on' }));
    await waitFor(() => expect(mocks.resumeMember).toHaveBeenCalledWith('t-1', 'sunita', undefined));
    expect((await screen.findByTestId('team-notice')).textContent).toBe(
      'Sunita Rao has access again. They can sign in with their mobile number.',
    );
    expect(mocks.reload).toHaveBeenCalled();
  });

  it('is judged on the account in view for a supervisor of one account', async () => {
    mocks.tenant = { ...mocks.tenant, role: 'account_admin', organisationRole: undefined };
    mocks.resumeMember.mockResolvedValue({ resumed: 1 });
    show([SUNITA]);
    turnOn();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, turn it on' }));
    await waitFor(() => expect(mocks.resumeMember).toHaveBeenCalledWith('t-1', 'sunita', 'a-1'));
  });

  it('says to invite them again when the number was given up (phone_released, MN14)', async () => {
    mocks.resumeMember.mockRejectedValue(Object.assign(new Error('x'), { details: { code: 'phone_released' } }));
    show([SUNITA]);
    turnOn();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, turn it on' }));
    expect((await screen.findByTestId('team-action-error')).textContent).toMatch(/Remove them from the team, then invite them again/);
  });

  it('is not offered back when the number is already gone', () => {
    show([member('gone', { display_name: 'Gone Person' }, PAUSED)]);
    expect(screen.queryByRole('button', { name: /Turn access back on/ })).toBeNull();
    expect(row('Gone Person').textContent).toContain('This mobile number is no longer theirs.');
  });

  it('is not said to have lost the number to somebody who is not sent numbers (MN11)', () => {
    mocks.denied = ['user.invite'];
    show([member('sunita', { display_name: 'Sunita Rao' }, PAUSED), member('ravi', { display_name: 'Ravi Kumar' })]);
    expect(within(row('Sunita Rao')).getByText('Paused')).toBeTruthy();
    expect(within(row('Ravi Kumar')).getByText('Joined')).toBeTruthy();
    expect(screen.queryByText(/no longer theirs/)).toBeNull();
  });
});

describe('an invitation whose number went to somebody else (MN14)', () => {
  it('has no new link, and says to remove them and invite them again', () => {
    show([member('gone', { display_name: 'Gone Person' }, { invite_state: 'pending' })]);
    expect(within(row('Gone Person')).getByText('This mobile number is no longer theirs. Remove them and invite them again.')).toBeTruthy();
    openMenu('Gone Person');
    expect(menuItems()).toContain('Remove');
    expect(menuItems()).not.toContain('New invitation link');
  });
});

describe('what a number changes in the menu', () => {
  it('says why another role is not on offer', () => {
    show([RAVI]);
    openMenu('Ravi Kumar');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change role' }));
    expect(within(screen.getByRole('menu')).getByText(/so they can only be an agent/)).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Viewer/ })).toBeNull();
  });

  it('puts email_required in words', async () => {
    mocks.updateUserRole.mockRejectedValue(Object.assign(new Error('x'), { details: { code: 'email_required' } }));
    show([ASHA]);
    openMenu('asha');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change role' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Viewer' }));
    expect((await screen.findByTestId('team-action-error')).textContent).toMatch(/so they can only be an agent/);
  });

  it('cannot be closed while the new link is being made: the old one is dead already', async () => {
    let answer!: (result: unknown) => void;
    mocks.resendInvite.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    show([member('ravi', { display_name: 'Ravi Kumar', phone_e164: '+919876544821' }, { invite_state: 'pending' })]);
    openMenu('Ravi Kumar');
    fireEvent.click(screen.getByRole('menuitem', { name: 'New invitation link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make new link' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    answer({ channel: 'phone', sign_in_url: 'https://app.example.com/agency/join/tok-9' });
    expect((await screen.findByTestId('phone-handoff')).textContent).toContain('/agency/join/tok-9');
  });

  it('makes a new link for somebody who has not joined, and hands it over', async () => {
    mocks.resendInvite.mockResolvedValue({ channel: 'phone', sign_in_url: 'https://app.example.com/agency/join/tok-9' });
    show([member('ravi', { display_name: 'Ravi Kumar', phone_e164: '+919876544821' }, { invite_state: 'pending' })]);
    openMenu('Ravi Kumar');
    fireEvent.click(screen.getByRole('menuitem', { name: 'New invitation link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make new link' }));
    const panel = await screen.findByTestId('phone-handoff');
    expect(mocks.resendInvite).toHaveBeenCalledWith('t-1', 'm-ravi');
    expect(panel.textContent).toContain('We have not sent anything to Ravi Kumar');
    expect(panel.textContent).toContain('/agency/join/tok-9');
  });
});
