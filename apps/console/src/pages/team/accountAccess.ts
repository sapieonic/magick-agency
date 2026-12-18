import { canManageRole, hasPermission } from '@magick-agency/contracts/rbac';
import type {
  AccessRole,
  MemberAccessErrorCode,
  MemberAccessResponse,
  UpdateMemberAccessBody,
} from '../../types/team';
import type { Membership, Role } from '../../types/auth';

/**
 * The Account access panel's rules on the console side (docs/decisions.md AX4–AX10). The
 * server decides; these only shape the form so it offers what the server allows and says
 * what a save will do before it is pressed.
 */

/** The form: "All accounts" with one role, or ticked accounts with a role each. */
export interface AccessDraft {
  scope: 'all' | 'accounts';
  allRole: AccessRole;
  /** Ticked accounts, by id, with their role. */
  seats: Record<string, AccessRole>;
}

/** Roles in the order the picker offers them, highest first. */
const ACCESS_ROLES: readonly AccessRole[] = ['tenant_admin', 'account_admin', 'operator', 'viewer', 'agent'];

/**
 * The roles `callerRole` may give. A supervisor (`account_admin`) gives `agent` only
 * (AX5); everyone else gives the roles strictly below their own.
 */
export function assignableAccessRoles(callerRole: Role | undefined): AccessRole[] {
  if (!callerRole) return [];
  if (callerRole === 'account_admin') return ['agent'];
  return ACCESS_ROLES.filter((r) => canManageRole(callerRole, r));
}

/**
 * The seat the access routes are judged on, and whether to send the account in view.
 *
 * An organisation-wide seat that may manage access (`user.manage_access`) is sent without
 * `X-Account-Id`, so the server judges it rather than a seat the same person holds in the
 * account in view. Otherwise the account in view is sent and its seat judged (the server picks
 * that account's seat, else the organisation-wide one). The roles offered in the panel are that
 * same seat's, so it never offers what the server will refuse.
 */
export function accessActingSeat(
  memberships: ReadonlyArray<Pick<Membership, 'tenant_id' | 'account_id' | 'status' | 'role'>>,
  tenantId: string | null,
  accountId: string | null,
): { orgWide: boolean; role: Role | undefined } {
  const mine = memberships.filter((m) => m.tenant_id === tenantId && m.status === 'active');
  const wide = mine.find((m) => m.account_id === null);
  if (wide && hasPermission(wide.role, 'user.manage_access')) return { orgWide: true, role: wide.role };
  const here = mine.find((m) => m.account_id === accountId) ?? wide;
  return { orgWide: false, role: here?.role };
}

/** The form as the server's access reads now. */
export function draftFrom(access: MemberAccessResponse, fallbackRole: AccessRole): AccessDraft {
  const seats: Record<string, AccessRole> = {};
  for (const seat of access.accounts) {
    if (seat.role !== 'tenant_owner') seats[seat.account_id] = seat.role;
  }
  const allRole = access.all_accounts && access.all_accounts.role !== 'tenant_owner'
    ? access.all_accounts.role
    : fallbackRole;
  return { scope: access.all_accounts ? 'all' : 'accounts', allRole, seats };
}

/** The request body for a draft. */
export function bodyFrom(draft: AccessDraft): UpdateMemberAccessBody {
  if (draft.scope === 'all') return { scope: 'all', role: draft.allRole };
  return {
    scope: 'accounts',
    // Sorted, so a draft that ticks the same accounts in another order reads as unchanged.
    accounts: Object.entries(draft.seats)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([account_id, role]) => ({ account_id, role })),
  };
}

/**
 * The accounts the member will no longer open after the save, by name, for the warning
 * shown before it (AX9). Going from "All accounts" to a list loses every account not on
 * it; a list to "All accounts" loses nothing.
 */
export function accountsLost(
  access: MemberAccessResponse,
  draft: AccessDraft,
  accounts: ReadonlyArray<{ id: string; name: string }>,
): string[] {
  if (draft.scope === 'all') return [];
  const reachBefore = access.all_accounts
    ? accounts.map((a) => a.id)
    : access.accounts.map((s) => s.account_id);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  for (const seat of access.accounts) names.set(seat.account_id, seat.account_name);
  return reachBefore.filter((id) => !(id in draft.seats)).map((id) => names.get(id) ?? 'an account');
}

/** Whether the draft differs from what the server holds. */
export function draftChanged(access: MemberAccessResponse, draft: AccessDraft, fallbackRole: AccessRole): boolean {
  return JSON.stringify(bodyFrom(draft)) !== JSON.stringify(bodyFrom(draftFrom(access, fallbackRole)));
}

/** "Collections North", "North and South", "North, South and West". */
export function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Why the panel cannot be changed, in words (the server's refusals, AX6–AX8). */
export const ACCESS_REFUSAL_WORDS: Record<MemberAccessErrorCode, string> = {
  own_access: 'You can’t change your own account access. Ask another admin.',
  owner_access_fixed: 'The organisation owner’s access can’t be changed.',
  role_not_manageable: 'You can only change people whose roles are below yours.',
  agents_only: 'Supervisors can add or remove agents only. Ask an organisation admin to change this person’s access.',
  outside_your_account: 'You can only change access to your own account.',
  account_not_found: 'One of these accounts is no longer in this organisation. Reload and try again.',
  no_accounts: 'Pick at least one account. To take someone out of the organisation, use Remove.',
  access_changed: 'This person’s access changed while you were editing it. Reload and try again.',
};
