import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { TenantMember } from '../../types/team';

/**
 * TeamPage — Remove says what it takes away, as the server does it (SEC26), and acts through the
 * seat the server judges; Sign out of all devices (SEC22) asks, sends, and says what happened.
 */
const mocks = vi.hoisted(() => ({
  useTeam: vi.fn(),
  useAccounts: vi.fn(),
  usePermission: vi.fn(),
  useTenant: vi.fn(),
  inviteUser: vi.fn(),
  updateUserRole: vi.fn(),
  removeUserMembership: vi.fn(),
  signOutMemberEverywhere: vi.fn(),
  reload: vi.fn(),
}));

vi.mock('../../hooks/useTeam', () => ({ useTeam: mocks.useTeam }));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: mocks.useAccounts }));
vi.mock('../../hooks/usePermission', () => ({ usePermission: mocks.usePermission }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../api/users', () => ({
  inviteUser: mocks.inviteUser,
  updateUserRole: mocks.updateUserRole,
  removeUserMembership: mocks.removeUserMembership,
  signOutMemberEverywhere: mocks.signOutMemberEverywhere,
}));
vi.mock('../../analytics/events', () => ({ trackSetupEvent: vi.fn() }));

import TeamPage, { removalConsequence } from '../../pages/team/TeamPage';
import { ApiError } from '../../api/client';

function member(): TenantMember {
  return {
    membership: {
      id: 'mem-1',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      account_id: 'acc-north',
      role: 'agent',
      status: 'active',
      invited_by: null,
      created_at: '2026-06-07T00:00:00.000Z',
      updated_at: '2026-06-07T00:00:00.000Z',
      invite_state: 'active',
    },
    user: {
      id: 'user-1',
      firebase_uid: 'fb-1',
      email: 'priya@example.com',
      display_name: 'Priya',
      avatar_url: null,
      status: 'active',
      created_at: '2026-06-07T00:00:00.000Z',
      updated_at: '2026-06-07T00:00:00.000Z',
    },
  };
}

function renderAs(tenant: Record<string, unknown>) {
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'acc-north', accounts: [], ...tenant });
  return render(
    <MemoryRouter>
      <TeamPage />
    </MemoryRouter>,
  );
}

function openItem(name: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: 'Member actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name }));
}

beforeEach(() => {
  mocks.useTeam.mockReturnValue({ members: [member()], loading: false, loaded: true, error: null, reload: mocks.reload });
  mocks.useAccounts.mockReturnValue({ accounts: [] });
  mocks.usePermission.mockReturnValue(true);
  mocks.removeUserMembership.mockResolvedValue(undefined);
  mocks.signOutMemberEverywhere.mockResolvedValue({ signed_out_at: '2026-12-01T10:00:00.000Z' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('removalConsequence (SEC26)', () => {
  it('says every account for an organisation-wide remover, and this account only otherwise', () => {
    expect(removalConsequence(true)).toBe('They will lose access to this organisation, in every account.');
    expect(removalConsequence(false)).toBe(
      'They will lose access to this account. Their access to other accounts does not change.',
    );
  });
});

describe('TeamPage — Remove', () => {
  it('an organisation admin is told the person leaves every account, and removes with no account', async () => {
    renderAs({ role: 'tenant_admin', organisationRole: 'tenant_admin' });
    openItem(/^Remove$/i);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('They will lose access to this organisation, in every account.');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocks.removeUserMembership).toHaveBeenCalledWith('tenant-1', 'user-1', undefined));
  });

  it('an admin whose seat is scoped to an account is told only this account changes, and removes through the account in view', async () => {
    renderAs({ role: 'tenant_admin', organisationRole: undefined });
    openItem(/^Remove$/i);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(
      'They will lose access to this account. Their access to other accounts does not change.',
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocks.removeUserMembership).toHaveBeenCalledWith('tenant-1', 'user-1', 'acc-north'));
  });

  it('an organisation-wide seat that may not remove (a viewer) acts through the account seat', async () => {
    renderAs({ role: 'tenant_admin', organisationRole: 'viewer' });
    openItem(/^Remove$/i);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('They will lose access to this account.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocks.removeUserMembership).toHaveBeenCalledWith('tenant-1', 'user-1', 'acc-north'));
  });
});

describe('TeamPage — Sign out of all devices (SEC22)', () => {
  it('asks, signs the member out and says so', async () => {
    renderAs({ role: 'tenant_admin', organisationRole: 'tenant_admin' });
    openItem(/Sign out of all devices/i);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Sign Priya out on every device');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutMemberEverywhere).toHaveBeenCalledWith('tenant-1', 'user-1', undefined));
    const notice = await screen.findByTestId('team-notice');
    expect(notice.textContent).toBe('Priya has been signed out on every device. They can sign in again.');
    expect(mocks.removeUserMembership).not.toHaveBeenCalled();
  });

  it('says why when it is refused', async () => {
    mocks.signOutMemberEverywhere.mockRejectedValue(new Error('Cannot manage a user with a role equal to or above your own'));
    renderAs({ role: 'tenant_admin', organisationRole: undefined });
    openItem(/Sign out of all devices/i);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sign out' }));

    const alert = await screen.findByTestId('team-action-error');
    expect(alert.textContent).toContain('Could not sign Priya out');
    expect(mocks.signOutMemberEverywhere).toHaveBeenCalledWith('tenant-1', 'user-1', 'acc-north');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says plainly why when the member also works somewhere the admin does not manage (SEC22a)', async () => {
    mocks.signOutMemberEverywhere.mockRejectedValue(new ApiError(403, {
      error: 'Forbidden',
      code: 'seats_outside_reach',
      message: 'This person also works in an organisation or account that you do not manage, so you cannot sign them out of all devices.',
    }));
    renderAs({ role: 'tenant_admin', organisationRole: 'tenant_admin' });
    openItem(/Sign out of all devices/i);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sign out' }));

    const alert = await screen.findByTestId('team-action-error');
    expect(alert.textContent).toBe(
      'You cannot sign Priya out of all devices: they also work in an organisation or account that you do not manage. '
        + 'They can sign themselves out of all devices from their profile menu.',
    );
    expect(screen.queryByTestId('team-notice')).toBeNull();
  });

  it('is not offered without the permission to remove', () => {
    mocks.usePermission.mockImplementation((p: string) => p !== 'user.remove');
    renderAs({ role: 'tenant_admin', organisationRole: 'tenant_admin' });
    fireEvent.click(screen.getByRole('button', { name: 'Member actions' }));
    expect(screen.queryByRole('menuitem', { name: /Sign out of all devices/i })).toBeNull();
  });
});
