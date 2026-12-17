import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Renaming an account in place on Settings › Accounts (docs/decisions.md AC1, AC2):
 * offered to an organisation admin with an organisation-wide seat only, the name rule
 * said before a save, the server's 409 read, and the switcher's list read again after.
 */
const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useTenant: vi.fn(),
  useAccounts: vi.fn(),
  renameAccount: vi.fn(),
  reload: vi.fn(),
  reloadAccounts: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: mocks.useAuth }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: mocks.useAccounts }));
vi.mock('../../api/accounts', () => ({ createAccount: vi.fn(), renameAccount: mocks.renameAccount }));
vi.mock('../../analytics/events', () => ({ trackSetupEvent: vi.fn() }));
vi.mock('../../api/users', () => ({ inviteUser: vi.fn() }));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: () => true, loading: false }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: () => true, status: 'ready' }),
}));

import AccountsPage from '../../pages/accounts/AccountsPage';
import { renameProblem } from '../../pages/accounts/RenameAccountRow';
import { ApiError } from '../../api/client';
import type { Membership, Role } from '../../types/auth';

const TENANT = 'tenant-1';

function account(id: string, name: string) {
  return {
    id, tenant_id: TENANT, name, slug: name.toLowerCase(), settings: {}, status: 'active' as const,
    created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  };
}

function membership(role: Role, accountId: string | null): Membership {
  return {
    id: `m-${role}-${accountId}`, user_id: 'u-1', tenant_id: TENANT, account_id: accountId, role,
    status: 'active', invited_by: null, created_at: '', updated_at: '',
  };
}

function setup(role: Role = 'tenant_admin', accountId: string | null = null) {
  mocks.useAuth.mockReturnValue({ memberships: [membership(role, accountId)], settings: {}, refreshSession: vi.fn() });
  mocks.useTenant.mockReturnValue({
    tenantId: TENANT,
    accountId: 'acct-1',
    role,
    setActiveAccountId: vi.fn(),
    reloadAccounts: mocks.reloadAccounts,
  });
  mocks.useAccounts.mockReturnValue({
    accounts: [account('acct-1', 'Collections North'), account('acct-2', 'Sales West')],
    loading: false,
    error: null,
    reload: mocks.reload,
  });
  return render(<MemoryRouter><AccountsPage /></MemoryRouter>);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

describe('AccountsPage — Rename', () => {
  it('offers Rename on every row to an organisation admin', () => {
    setup('tenant_admin');
    expect(screen.getByRole('button', { name: 'Rename Collections North' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rename Sales West' })).toBeTruthy();
  });

  it.each([
    ['a supervisor', 'account_admin' as Role, null],
    ['an admin whose seat is one account', 'tenant_admin' as Role, 'acct-1'],
  ])('does not offer Rename to %s', (_label, role, accountId) => {
    setup(role, accountId);
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull();
  });

  it('opens the box in place with the name, the rule, and Save off until the name changes', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Collections North' }));

    const row = screen.getByTestId('account-rename-acct-1');
    const input = within(row).getByLabelText('New name for Collections North') as HTMLInputElement;
    expect(input.value).toBe('Collections North');
    expect(within(row).getByText(/Two accounts can’t share a name\. Reports already made keep the old name\./)).toBeTruthy();
    expect((within(row).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says another account has the name before saving, ignoring capitals and spaces', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Collections North' }));
    fireEvent.change(screen.getByLabelText('New name for Collections North'), { target: { value: '  sales   WEST' } });

    expect(screen.getByText('Another account already has this name.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.renameAccount).not.toHaveBeenCalled();
  });

  it('saves the trimmed name, then reads the page and the switcher again', async () => {
    mocks.renameAccount.mockResolvedValue(account('acct-1', 'Collections South'));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Collections North' }));
    fireEvent.change(screen.getByLabelText('New name for Collections North'), { target: { value: ' Collections South ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mocks.reloadAccounts).toHaveBeenCalled());
    expect(mocks.renameAccount).toHaveBeenCalledWith(TENANT, 'acct-1', 'Collections South');
    expect(mocks.reload).toHaveBeenCalled();
    expect(screen.queryByTestId('account-rename-acct-1')).toBeNull();
  });

  it('keeps the box open with plain words when the server says the name is taken', async () => {
    mocks.renameAccount.mockRejectedValue(new ApiError(409, { error: 'Conflict', code: 'account_name_taken', message: 'x' }));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Collections North' }));
    fireEvent.change(screen.getByLabelText('New name for Collections North'), { target: { value: 'Renewals' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Another account already has this name.')).toBeTruthy();
    expect(screen.getByTestId('account-rename-acct-1')).toBeTruthy();
    expect(mocks.reloadAccounts).not.toHaveBeenCalled();
  });

  it('Cancel puts the row back as it was', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Collections North' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('account-rename-acct-1')).toBeNull();
    expect(within(screen.getByTestId('account-row-acct-1')).getByText('Collections North')).toBeTruthy();
  });
});

describe('renameProblem', () => {
  it.each([
    ['   ', 'Type a name.'],
    ['a'.repeat(101), 'Use 100 characters or fewer.'],
    ['SALES west', 'Another account already has this name.'],
    ['Collections East', null],
    ['COLLECTIONS NORTH', null],
  ])('%s → %s', (name, expected) => {
    expect(renameProblem(name, 'Collections North', ['Sales West'])).toBe(expected);
  });
});
