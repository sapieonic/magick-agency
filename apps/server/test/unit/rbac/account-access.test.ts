import { describe, it, expect } from 'vitest';
import {
  accessEditRefusal,
  judgeAccessChange,
  visibleSeats,
  type AccessCaller,
  type Seat,
} from '../../../src/rbac/account-access.js';
import { accessVersion } from '../../../src/rbac/account-access.js';

/**
 * The account access rule (docs/decisions.md AX4–AX9), one guard per test, each a
 * guard the route relies on: break the rule and the named test goes red.
 */

const A = 'acct-a';
const B = 'acct-b';
const C = 'acct-c';
const ACCOUNTS = new Set([A, B, C]);
const TARGET = 'target-user';

const admin: AccessCaller = { userId: 'admin', seat: { account_id: null, role: 'tenant_admin' } };
const owner: AccessCaller = { userId: 'owner', seat: { account_id: null, role: 'tenant_owner' } };
const supervisorOfA: AccessCaller = { userId: 'sup', seat: { account_id: A, role: 'account_admin' } };

function judge(caller: AccessCaller, current: Seat[], body: Parameters<typeof judgeAccessChange>[0]['body'], target = TARGET) {
  return judgeAccessChange({ caller, targetUserId: target, current, body, tenantAccountIds: ACCOUNTS });
}

describe('judgeAccessChange — organisation admins', () => {
  it('lets an organisation admin move a viewer from one account to two, each with its role', () => {
    const result = judge(admin, [{ account_id: A, role: 'viewer' }], {
      scope: 'accounts',
      accounts: [{ account_id: A, role: 'account_admin' }, { account_id: B, role: 'viewer' }],
    });
    expect(result).toEqual({ ok: true, seats: [{ account_id: A, role: 'account_admin' }, { account_id: B, role: 'viewer' }] });
  });

  it('turns "All accounts" into one organisation-wide seat', () => {
    const result = judge(admin, [{ account_id: A, role: 'operator' }, { account_id: B, role: 'viewer' }], {
      scope: 'all',
      role: 'viewer',
    });
    expect(result).toEqual({ ok: true, seats: [{ account_id: null, role: 'viewer' }] });
  });

  it('refuses your own access: nobody removes their own last account (own_access)', () => {
    const result = judge(admin, [{ account_id: null, role: 'tenant_admin' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'viewer' }] }, 'admin');
    expect(result).toEqual({ ok: false, status: 403, code: 'own_access' });
  });

  it('refuses any change to the organisation owner, even by another owner (owner_access_fixed)', () => {
    const result = judge(owner, [{ account_id: null, role: 'tenant_owner' }], { scope: 'all', role: 'tenant_admin' });
    expect(result).toEqual({ ok: false, status: 403, code: 'owner_access_fixed' });
  });

  it('refuses giving a role equal to the caller\'s (role_not_manageable)', () => {
    const result = judge(admin, [{ account_id: A, role: 'viewer' }], { scope: 'all', role: 'tenant_admin' });
    expect(result).toEqual({ ok: false, status: 403, code: 'role_not_manageable' });
  });

  it('refuses changing a peer organisation admin (role_not_manageable)', () => {
    const result = judge(admin, [{ account_id: null, role: 'tenant_admin' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'viewer' }] });
    expect(result).toEqual({ ok: false, status: 403, code: 'role_not_manageable' });
  });

  it('refuses touching a member who holds a seat at the caller\'s rank, even to change a lower seat (role_not_manageable)', () => {
    const current: Seat[] = [{ account_id: A, role: 'viewer' }, { account_id: B, role: 'tenant_admin' }];
    const result = judge(admin, current, { scope: 'accounts', accounts: [{ account_id: A, role: 'operator' }, { account_id: B, role: 'tenant_admin' }] });
    expect(result).toEqual({ ok: false, status: 403, code: 'role_not_manageable' });
    expect(accessEditRefusal(admin, TARGET, current)).toBe('role_not_manageable');
  });

  it('lets an owner change an organisation admin', () => {
    const result = judge(owner, [{ account_id: null, role: 'tenant_admin' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'account_admin' }] });
    expect(result.ok).toBe(true);
  });

  it('refuses an account that is not the organisation\'s (account_not_found, 400)', () => {
    const result = judge(admin, [{ account_id: A, role: 'viewer' }], { scope: 'accounts', accounts: [{ account_id: 'elsewhere', role: 'viewer' }] });
    expect(result).toEqual({ ok: false, status: 400, code: 'account_not_found' });
  });

  it('refuses leaving the member with no account: Remove does that (no_accounts, 400)', () => {
    const result = judge(admin, [{ account_id: A, role: 'viewer' }], { scope: 'accounts', accounts: [] });
    expect(result).toEqual({ ok: false, status: 400, code: 'no_accounts' });
  });
});

describe('judgeAccessChange — a supervisor (AX5)', () => {
  it('adds an agent from another account to their own account, keeping the other seat', () => {
    const result = judge(supervisorOfA, [{ account_id: B, role: 'agent' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'agent' }] });
    expect(result).toEqual({ ok: true, seats: [{ account_id: B, role: 'agent' }, { account_id: A, role: 'agent' }] });
  });

  it('removes an agent from their own account and leaves the agent\'s other accounts alone', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'agent' }, { account_id: B, role: 'agent' }], { scope: 'accounts', accounts: [] });
    expect(result).toEqual({ ok: true, seats: [{ account_id: B, role: 'agent' }] });
  });

  it('refuses another account (outside_your_account)', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'agent' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'agent' }, { account_id: C, role: 'agent' }] });
    expect(result).toEqual({ ok: false, status: 403, code: 'outside_your_account' });
  });

  it('refuses "All accounts" (outside_your_account)', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'agent' }], { scope: 'all', role: 'agent' });
    expect(result).toEqual({ ok: false, status: 403, code: 'outside_your_account' });
  });

  it('refuses giving any role but agent (agents_only)', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'agent' }], { scope: 'accounts', accounts: [{ account_id: A, role: 'viewer' }] });
    expect(result).toEqual({ ok: false, status: 403, code: 'agents_only' });
  });

  it('refuses a member who is more than an agent in their account (agents_only)', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'viewer' }], { scope: 'accounts', accounts: [] });
    expect(result).toEqual({ ok: false, status: 403, code: 'agents_only' });
  });

  it('judges only the seats the supervisor can see: an agent here who is an admin elsewhere may be removed from here, and nothing says what they hold there (AX8)', () => {
    const current: Seat[] = [{ account_id: A, role: 'agent' }, { account_id: B, role: 'tenant_admin' }];
    expect(judge(supervisorOfA, current, { scope: 'accounts', accounts: [] })).toEqual({ ok: true, seats: [{ account_id: B, role: 'tenant_admin' }] });
    expect(accessEditRefusal(supervisorOfA, TARGET, current)).toBeNull();
  });

  it('refuses removing an agent whose only account is theirs: that is Remove (no_accounts)', () => {
    const result = judge(supervisorOfA, [{ account_id: A, role: 'agent' }], { scope: 'accounts', accounts: [] });
    expect(result).toEqual({ ok: false, status: 400, code: 'no_accounts' });
  });
});

describe('visibleSeats and accessEditRefusal (AX8)', () => {
  it('shows a supervisor only their own account\'s seat, and counts the rest', () => {
    expect(visibleSeats(supervisorOfA.seat, [{ account_id: A, role: 'agent' }, { account_id: B, role: 'agent' }, { account_id: C, role: 'agent' }]))
      .toEqual({ seats: [{ account_id: A, role: 'agent' }], hidden: 2 });
  });

  it('shows an organisation admin everything', () => {
    const seats: Seat[] = [{ account_id: A, role: 'agent' }, { account_id: null, role: 'viewer' }];
    expect(visibleSeats(admin.seat, seats)).toEqual({ seats, hidden: 0 });
  });

  it.each([
    ['own', admin, 'admin', [{ account_id: null, role: 'tenant_admin' }], 'own_access'],
    ['owner', admin, TARGET, [{ account_id: null, role: 'tenant_owner' }], 'owner_access_fixed'],
    ['not an agent, for a supervisor', supervisorOfA, TARGET, [{ account_id: A, role: 'viewer' }], 'agents_only'],
    ['a peer', admin, TARGET, [{ account_id: null, role: 'tenant_admin' }], 'role_not_manageable'],
    ['editable', admin, TARGET, [{ account_id: A, role: 'viewer' }], null],
  ] as const)('says up front when nothing can be changed: %s', (_label, caller, target, seats, expected) => {
    expect(accessEditRefusal(caller, target, seats as unknown as Seat[])).toBe(expected);
  });
});

describe('accessVersion', () => {
  const admin = { account_id: null, role: 'tenant_admin' as const };
  const supervisor = { account_id: 'north', role: 'account_admin' as const };

  it('does not depend on the order the seats were read in', () => {
    const a = [{ account_id: 'north', role: 'viewer' as const }, { account_id: 'south', role: 'agent' as const }];
    expect(accessVersion(admin, a)).toBe(accessVersion(admin, [...a].reverse()));
  });

  it('changes when a seat the caller sees changes', () => {
    expect(accessVersion(admin, [{ account_id: 'north', role: 'viewer' }]))
      .not.toBe(accessVersion(admin, [{ account_id: 'north', role: 'operator' }]));
  });

  it('tells a supervisor nothing about a role held in another account', () => {
    const seats = (south: 'agent' | 'operator') => [
      { account_id: 'north', role: 'agent' as const },
      { account_id: 'south', role: south },
    ];
    expect(accessVersion(supervisor, seats('agent'))).toBe(accessVersion(supervisor, seats('operator')));
  });
});
