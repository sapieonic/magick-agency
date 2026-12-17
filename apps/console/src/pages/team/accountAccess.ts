import { canManageRole } from '@magick-agency/contracts/rbac';
import type {
  AccessRole,
  MemberAccessErrorCode,
  MemberAccessResponse,
  UpdateMemberAccessBody,
} from '../../types/team';
import type { Membership, Role } from '../../types/auth';

/**
 * The Account access panel's rules on the console side (docs/decisions.md AC4–AC10). The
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
 * (AC5); everyone else gives the roles strictly below their own.
 */
export function assignableAccessRoles(callerRole: Role | undefined): AccessRole[] {
  if (!callerRole) return [];
  if (callerRole === 'account_admin') return ['agent'];
  return ACCESS_ROLES.filter((r) => canManageRole(callerRole, r));
}

/**
 * Whether the caller acts with their organisation-wide seat. The access routes are sent
 * without `X-Account-Id` then, so the server judges that seat and not a lower seat the
 * same person may hold in the account in view; otherwise with the account in view.
 */
export function actsOrganisationWide(
  memberships: ReadonlyArray<Pick<Membership, 'tenant_id' | 'account_id' | 'status'>>,
  tenantId: string | null,
): boolean {
  return memberships.some((m) => m.tenant_id === tenantId && m.account_id === null && m.status === 'active');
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
    accounts: Object.entries(draft.seats).map(([account_id, role]) => ({ account_id, role })),
  };
}

/**
 * The accounts the member will no longer open after the save, by name, for the warning
 * shown before it (AC9). Going from "All accounts" to a list loses every account not on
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

/** Why the panel cannot be changed, in words (the server's refusals, AC6–AC8). */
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
