import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

/**
 * The Account access panel (docs/decisions.md AX4–AX10): what it offers an organisation
 * admin and a supervisor, the warning before a save that loses accounts, the body it
 * sends, and the server's refusals in words.
 */
const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useTenant: vi.fn(),
  useAccounts: vi.fn(),
  getMemberAccess: vi.fn(),
  updateMemberAccess: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: mocks.useAuth }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: mocks.useAccounts }));
vi.mock('../../api/users', () => ({
  getMemberAccess: mocks.getMemberAccess,
  updateMemberAccess: mocks.updateMemberAccess,
  updateUserRole: vi.fn(),
}));

import { MemberAccessModal } from '../../pages/team/MemberAccessModal';
import { accessActingSeat, accountsLost, assignableAccessRoles, bodyFrom, draftFrom } from '../../pages/team/accountAccess';
import { joinAnd } from '../../utils/agencyCampaignConfigForm';
import { ApiError } from '../../api/client';
import type { MemberAccessResponse, TenantMember } from '../../types/team';
import type { Role } from '../../types/auth';

const TENANT = 'tenant-1';
const ACCOUNTS = [
  { id: 'north', name: 'Collections North' },
  { id: 'south', name: 'Collections South' },
  { id: 'west', name: 'Sales West' },
];

const ravi = {
  membership: { id: 'm1', user_id: 'ravi', tenant_id: TENANT, account_id: 'north', role: 'account_admin', status: 'active' },
  user: { id: 'ravi', email: 'ravi@example.test', display_name: 'Ravi Kumar', avatar_url: null },
} as unknown as TenantMember;

function access(overrides: Partial<MemberAccessResponse> = {}): MemberAccessResponse {
  return {
    user_id: 'ravi',
    all_accounts: null,
    accounts: [
      { account_id: 'north', account_name: 'Collections North', role: 'account_admin' },
      { account_id: 'west', account_name: 'Sales West', role: 'viewer' },
    ],
    other_accounts: 0,
    editable: true,
    version: 'v1',
    ...overrides,
  };
}

function setup({ role = 'tenant_admin' as Role, orgWide = true, res = access(), member = ravi } = {}) {
  mocks.useAuth.mockReturnValue({
    memberships: [{ tenant_id: TENANT, account_id: orgWide ? null : 'north', status: 'active', role }],
  });
  mocks.useTenant.mockReturnValue({ tenantId: TENANT, accountId: 'north', accounts: ACCOUNTS });
  mocks.useAccounts.mockReturnValue({ accounts: ACCOUNTS, loading: false });
  mocks.getMemberAccess.mockResolvedValue(res);
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<MemberAccessModal member={member} currentRole={role} onClose={onClose} onSaved={onSaved} />);
  return { onSaved, onClose };
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('MemberAccessModal — an organisation admin', () => {
  it('shows both choices and every account, ticking the ones held with their roles', async () => {
    setup();
    expect(await screen.findByLabelText('All accounts, now and future')).toBeTruthy();
    expect((screen.getByLabelText('Only these accounts') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Collections North') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Collections South') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Role in Sales West') as HTMLSelectElement).value).toBe('viewer');
    // Sent without X-Account-Id: the organisation-wide seat is judged.
    expect(mocks.getMemberAccess).toHaveBeenCalledWith(TENANT, null, 'ravi');
  });

  it('Save is off until something changes', async () => {
    setup();
    await screen.findByLabelText('Collections North');
    expect((screen.getByTestId('access-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('warns, naming the account, before a save that takes one away', async () => {
    setup();
    fireEvent.click(await screen.findByLabelText('Sales West'));

    expect(screen.getByTestId('access-loss-warning').textContent).toMatch(/Ravi Kumar will lose Sales West when you save/);
    expect(screen.getByTestId('access-loss-warning').textContent).toMatch(/A call already in progress finishes first/);
  });

  it('sends the whole set in one save and reports back', async () => {
    mocks.updateMemberAccess.mockResolvedValue(access());
    const { onSaved } = setup();
    fireEvent.click(await screen.findByLabelText('Collections South'));
    fireEvent.change(screen.getByLabelText('Role in Collections South'), { target: { value: 'operator' } });
    fireEvent.click(screen.getByTestId('access-save'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('Saved Ravi Kumar’s account access.'));
    // With the version read with the panel, so a change made meanwhile is refused (409).
    expect(mocks.updateMemberAccess).toHaveBeenCalledWith(TENANT, null, 'ravi', {
      scope: 'accounts',
      accounts: [
        { account_id: 'north', role: 'account_admin' },
        { account_id: 'south', role: 'operator' },
        { account_id: 'west', role: 'viewer' },
      ],
      version: 'v1',
    });
  });

  it('says so, with Retry, when the organisation\'s accounts cannot be read', async () => {
    const reload = vi.fn();
    setup();
    mocks.useAccounts.mockReturnValue({ accounts: [], loading: false, error: 'Failed to load accounts', reload });
    cleanup();
    render(<MemberAccessModal member={ravi} currentRole="tenant_admin" onClose={vi.fn()} onSaved={vi.fn()} />);

    expect(await screen.findByText('Could not load the organisation’s accounts.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(reload).toHaveBeenCalled();
  });

  it('reads ticking an account off and on again as no change (order does not matter)', async () => {
    setup({ res: access({ accounts: [
      { account_id: 'north', account_name: 'Collections North', role: 'viewer' },
      { account_id: 'west', account_name: 'Sales West', role: 'viewer' },
    ] }) });
    fireEvent.click(await screen.findByLabelText('Collections North'));
    fireEvent.click(screen.getByLabelText('Collections North'));
    expect((screen.getByTestId('access-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('"All accounts" sends one role for every account and warns of no loss', async () => {
    mocks.updateMemberAccess.mockResolvedValue(access());
    setup();
    fireEvent.click(await screen.findByLabelText('All accounts, now and future'));
    fireEvent.change(screen.getByLabelText('Role in every account'), { target: { value: 'operator' } });
    expect(screen.queryByTestId('access-loss-warning')).toBeNull();
    fireEvent.click(screen.getByTestId('access-save'));

    await waitFor(() => expect(mocks.updateMemberAccess).toHaveBeenCalledWith(TENANT, null, 'ravi', { scope: 'all', role: 'operator', version: 'v1' }));
  });

  it('will not save someone into no accounts, and says Remove is the way', async () => {
    setup();
    fireEvent.click(await screen.findByLabelText('Collections North'));
    fireEvent.click(screen.getByLabelText('Sales West'));

    expect(screen.getByTestId('access-empty').textContent).toMatch(/To take someone out of the organisation, use Remove/);
    expect((screen.getByTestId('access-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the server\'s refusal in words and stays open', async () => {
    mocks.updateMemberAccess.mockRejectedValue(new ApiError(409, { error: 'Conflict', code: 'access_changed', message: 'x' }));
    const { onSaved } = setup();
    fireEvent.click(await screen.findByLabelText('Collections South'));
    fireEvent.click(screen.getByTestId('access-save'));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/access changed while you were editing it/);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('says why when nothing can be changed, and offers only Close', async () => {
    setup({ res: access({ editable: false, reason: 'owner_access_fixed', all_accounts: { role: 'tenant_owner' }, accounts: [] }) });

    expect(await screen.findByTestId('access-readonly-reason')).toBeTruthy();
    expect(screen.getByTestId('access-readonly-reason').textContent).toBe('The organisation owner’s access can’t be changed.');
    expect(screen.queryByTestId('access-save')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('shows the error with Retry when the access cannot be read', async () => {
    mocks.useAuth.mockReturnValue({ memberships: [{ tenant_id: TENANT, account_id: null, status: 'active', role: 'tenant_admin' }] });
    mocks.useTenant.mockReturnValue({ tenantId: TENANT, accountId: 'north', accounts: ACCOUNTS });
    mocks.useAccounts.mockReturnValue({ accounts: ACCOUNTS, loading: false });
    mocks.getMemberAccess.mockRejectedValue(new Error('Network down'));
    render(<MemberAccessModal member={ravi} currentRole="tenant_admin" onClose={vi.fn()} onSaved={vi.fn()} />);

    expect(await screen.findByText('Network down')).toBeTruthy();
  });
});

describe('MemberAccessModal — a supervisor', () => {
  it('offers their own account only, as Agent, with no "All accounts", and says the other accounts stay', async () => {
    setup({
      role: 'account_admin',
      orgWide: false,
      res: access({ accounts: [{ account_id: 'north', account_name: 'Collections North', role: 'agent' }], other_accounts: 2 }),
    });

    await screen.findByLabelText('Collections North');
    expect(screen.queryByLabelText('All accounts, now and future')).toBeNull();
    expect(screen.queryByLabelText('Sales West')).toBeNull();
    const roleSelect = within(screen.getByTestId('seat-row-north')).getByLabelText('Role in Collections North') as HTMLSelectElement;
    expect([...roleSelect.options].map((o) => o.value)).toEqual(['agent']);
    expect(screen.getByTestId('access-other-accounts').textContent).toBe('Ravi Kumar also works in 2 other accounts. That stays as it is.');
    // Sent with the account in view: the supervisor's seat there is judged.
    expect(mocks.getMemberAccess).toHaveBeenCalledWith(TENANT, 'north', 'ravi');
  });

  it('may untick their account for an agent who works elsewhere too', async () => {
    mocks.updateMemberAccess.mockResolvedValue(access());
    setup({
      role: 'account_admin',
      orgWide: false,
      res: access({ accounts: [{ account_id: 'north', account_name: 'Collections North', role: 'agent' }], other_accounts: 1 }),
    });
    fireEvent.click(await screen.findByLabelText('Collections North'));
    expect(screen.queryByTestId('access-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('access-save'));

    await waitFor(() => expect(mocks.updateMemberAccess).toHaveBeenCalledWith(TENANT, 'north', 'ravi', { scope: 'accounts', accounts: [], version: 'v1' }));
  });
});

describe('accountAccess helpers', () => {
  it('gives a supervisor Agent only, and an admin the roles below theirs', () => {
    expect(assignableAccessRoles('account_admin')).toEqual(['agent']);
    expect(assignableAccessRoles('tenant_admin')).toEqual(['account_admin', 'operator', 'viewer', 'agent']);
    expect(assignableAccessRoles('tenant_owner')).toEqual(['tenant_admin', 'account_admin', 'operator', 'viewer', 'agent']);
    expect(assignableAccessRoles(undefined)).toEqual([]);
  });

  it('counts every account as lost when "All accounts" narrows to a list', () => {
    const res = access({ all_accounts: { role: 'viewer' }, accounts: [] });
    const draft = { ...draftFrom(res, 'viewer'), scope: 'accounts' as const, seats: { north: 'viewer' as const } };
    expect(accountsLost(res, draft, ACCOUNTS)).toEqual(['Collections South', 'Sales West']);
    expect(bodyFrom(draft)).toEqual({ scope: 'accounts', accounts: [{ account_id: 'north', role: 'viewer' }] });
  });

  it('joins names in plain English', () => {
    expect(joinAnd(['A'])).toBe('A');
    expect(joinAnd(['A', 'B'])).toBe('A and B');
    expect(joinAnd(['A', 'B', 'C'])).toBe('A, B and C');
  });
});

describe('accessActingSeat — the seat the access routes are judged on', () => {
  const seat = (account_id: string | null, role: string) => ({ tenant_id: TENANT, account_id, role, status: 'active' }) as never;

  it('an organisation-wide admin seat is judged organisation-wide, with its own roles', () => {
    expect(accessActingSeat([seat(null, 'tenant_admin'), seat('north', 'agent')], TENANT, 'north')).toEqual({ orgWide: true, role: 'tenant_admin' });
  });

  it('an organisation-wide VIEWER seat beside a supervisor seat is not: the account in view is sent and its seat judged', () => {
    expect(accessActingSeat([seat(null, 'viewer'), seat('north', 'account_admin')], TENANT, 'north')).toEqual({ orgWide: false, role: 'account_admin' });
  });

  it('an organisation-wide supervisor seat beside an admin seat in the account is judged as itself', () => {
    expect(accessActingSeat([seat(null, 'account_admin'), seat('north', 'tenant_admin')], TENANT, 'north')).toEqual({ orgWide: true, role: 'account_admin' });
  });
});

describe('MemberAccessModal: somebody who signs in with a mobile number (MN3)', () => {
  const sunita = {
    ...ravi, user: { id: 'ravi', email: null, phone_e164: '+919876544821', display_name: 'Sunita Rao', avatar_url: null },
  } as unknown as TenantMember;
  const agentSeat = access({ accounts: [{ account_id: 'north', account_name: 'Collections North', role: 'agent' }] });

  it('offers Agent alone in every account, and says why', async () => {
    setup({ res: agentSeat, member: sunita });
    fireEvent.click(await screen.findByLabelText('Collections South'));
    const role = screen.getByLabelText('Role in Collections South') as HTMLSelectElement;
    expect([...role.options].map((o) => o.value)).toEqual(['agent']);
    expect(screen.getByText(/so they can only be an agent/)).toBeTruthy();
  });

  it('puts email_required in words', async () => {
    mocks.updateMemberAccess.mockRejectedValue(new ApiError(409, { code: 'email_required', message: 'x' }));
    setup();
    fireEvent.click(await screen.findByLabelText('Collections South'));
    fireEvent.click(screen.getByTestId('access-save'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/so they can only be an agent/);
  });
});
