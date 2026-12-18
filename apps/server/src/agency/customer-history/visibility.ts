/**
 * Who sees what in a customer-history answer (`docs/customer-history.md` CH2, CH8). A LEAF: no I/O.
 *
 *  - **Visible accounts (CH2).** A caller with a tenant-level membership (`account_id IS NULL`)
 *    sees every account of the tenant that is not deleted; otherwise the accounts of their active
 *    account memberships. The caller's role in an account is the higher of their tenant-level role
 *    and their role in that account.
 *  - **The dialer flag is a data boundary (CH2).** Of those, only the accounts where
 *    `agency_dialer_enabled` is on are read ({@link narrowViewer}; the routes resolve the flag).
 *  - **Notes and call fields (CH8)** need `agency.campaigns.read` in the call's account, or the
 *    call is the caller's own.
 *  - **The call page** (recording, transcript, analysis) needs `agency.supervise` in the call's account.
 *  - **Who added a DNC entry and why** need `agency.dnc.read` in the entry's account; for a
 *    tenant-wide entry, in the caller's highest role.
 *  - **What agents can see (AV).** A caller who cannot read the call's account's campaigns (an
 *    agent, CH8's line) is also judged by the campaign's policy ({@link agentPolicyFor}): each call
 *    by the campaign it belongs to. "Search a number" may hide a campaign's data from them
 *    ({@link campaignHiddenFrom}); past outcomes and notes, customer details and recordings follow
 *    it per entry. A call with no campaign has no policy: as before.
 */
import { hasPermission, ROLE_HIERARCHY, type MembershipRole } from '@magick-agency/contracts/rbac';
import { numberSearchAllows, resolveAgentVisibility, type AgentVisibilityCampaign, type AgentVisibilityPolicy } from '../visibility/policy.js';

interface VisibilityMembership {
  account_id: string | null;
  role: MembershipRole;
  status?: string;
}

interface VisibleAccount {
  id: string;
  name: string | null;
  role: MembershipRole;
}

export interface CustomerHistoryViewer {
  userId: string;
  /** Visible accounts, keyed by id, with the caller's effective role in each. */
  accounts: ReadonlyMap<string, VisibleAccount>;
  /**
   * The caller's highest role in the tenant (a tenant-wide DNC entry's role, the audit's `role`):
   * the higher of `tenantRole` and their role in each visible account.
   */
  highestRole: MembershipRole;
  /** The caller's tenant-level role, null without a tenant-level membership. */
  tenantRole: MembershipRole | null;
  /**
   * The campaigns the caller is staffed on now (AV7, AV9: "This campaign's customers" and "All
   * calls with this customer" are judged by it). Absent: none.
   */
  staffedCampaignIds?: ReadonlySet<string>;
}

const higher = (a: MembershipRole | null, b: MembershipRole | null): MembershipRole | null => {
  if (!a) return b;
  if (!b) return a;
  return ROLE_HIERARCHY[a] >= ROLE_HIERARCHY[b] ? a : b;
};

/** A membership that counts: active, or read without a status. */
const isActive = (m: VisibilityMembership): boolean => m.status === undefined || m.status === 'active';

/** Whether the memberships hold a tenant-level (all accounts) one. */
export function isTenantWide(memberships: readonly VisibilityMembership[]): boolean {
  return memberships.some((m) => m.account_id === null && isActive(m));
}

/** The account ids the caller's account-scoped memberships name (when not tenant-wide). */
export function membershipAccountIds(memberships: readonly VisibilityMembership[]): string[] {
  return [...new Set(memberships
    .filter((m) => m.account_id !== null && isActive(m))
    .map((m) => m.account_id as string))];
}

/**
 * The viewer: each visible account with the caller's effective role there. `accounts` is what the
 * account lookup returned (every account of the tenant for a tenant-wide caller, else the
 * membership's accounts in this tenant, deleted ones already dropped); an account with no role
 * (unreachable: the lookup was driven by the memberships) is left out.
 */
export function buildViewer(
  userId: string,
  memberships: readonly VisibilityMembership[],
  accounts: ReadonlyArray<{ id: string; name: string | null }>,
): CustomerHistoryViewer {
  const active = memberships.filter(isActive);
  let tenantRole: MembershipRole | null = null;
  const byAccount = new Map<string, MembershipRole>();
  for (const m of active) {
    if (m.account_id === null) tenantRole = higher(tenantRole, m.role);
    else byAccount.set(m.account_id, higher(byAccount.get(m.account_id) ?? null, m.role)!);
  }
  const visible = new Map<string, VisibleAccount>();
  let highest: MembershipRole | null = tenantRole;
  for (const a of accounts) {
    const role = higher(tenantRole, byAccount.get(a.id) ?? null);
    if (!role) continue;
    visible.set(a.id, { id: a.id, name: a.name, role });
    highest = higher(highest, role);
  }
  return { userId, accounts: visible, highestRole: highest ?? 'agent', tenantRole };
}

/**
 * The viewer narrowed to the accounts `keep` holds (the accounts where the dialer flag is on,
 * CH2): every other account is dropped as if it were not visible, and the highest role is worked
 * out again from the tenant-level role and the accounts kept, so a role held only in a dropped
 * account grants nothing (not a tenant-wide DNC entry's detail, not the audit's `role`).
 */
export function narrowViewer(viewer: CustomerHistoryViewer, keep: ReadonlySet<string>): CustomerHistoryViewer {
  const accounts = new Map<string, VisibleAccount>();
  let highest: MembershipRole | null = viewer.tenantRole;
  for (const [id, account] of viewer.accounts) {
    if (!keep.has(id)) continue;
    accounts.set(id, account);
    highest = higher(highest, account.role);
  }
  return { ...viewer, accounts, highestRole: highest ?? 'agent' };
}

/** The caller's role for a row of `accountId`; a tenant-wide row (null) takes the highest role. */
function roleFor(viewer: CustomerHistoryViewer, accountId: string | null): MembershipRole | null {
  if (accountId === null) return viewer.highestRole;
  return viewer.accounts.get(accountId)?.role ?? null;
}

/** Notes and call fields: `agency.campaigns.read` in the call's account, or the caller's own call. */
export function canSeeCallNotes(viewer: CustomerHistoryViewer, accountId: string, agentUserId: string | null): boolean {
  if (agentUserId !== null && agentUserId === viewer.userId) return true;
  return hasPermission(roleFor(viewer, accountId), 'agency.campaigns.read');
}

/** The call page (recording, transcript, analysis): `agency.supervise` in the call's account. */
export function canOpenCallPage(viewer: CustomerHistoryViewer, accountId: string): boolean {
  return hasPermission(roleFor(viewer, accountId), 'agency.supervise');
}

/** Who added a DNC entry and why: `agency.dnc.read` at the entry's level. */
export function canSeeDncDetail(viewer: CustomerHistoryViewer, accountId: string | null): boolean {
  return hasPermission(roleFor(viewer, accountId), 'agency.dnc.read');
}

/**
 * AV: the policy the caller is judged by for a row of `accountId` on `campaign`, or null when the
 * caller is not judged by one (they read the account's campaigns: a supervisor or a viewer) or the
 * row names no campaign.
 */
export function agentPolicyFor(
  viewer: CustomerHistoryViewer,
  accountId: string,
  campaign: AgentVisibilityCampaign | null | undefined,
): AgentVisibilityPolicy | null {
  if (!campaign) return null;
  if (hasPermission(roleFor(viewer, accountId), 'agency.campaigns.read')) return null;
  return resolveAgentVisibility(campaign);
}

/**
 * AV9: whether "Search a number" keeps `campaign`'s data from the caller: an agent, on a campaign
 * whose setting is `off`, or `campaign` and they are not staffed on it now.
 */
export function campaignHiddenFrom(
  viewer: CustomerHistoryViewer,
  campaign: (AgentVisibilityCampaign & { id: string; account_id: string }) | null | undefined,
): boolean {
  if (!campaign) return false;
  const policy = agentPolicyFor(viewer, campaign.account_id, campaign);
  if (!policy) return false;
  return !numberSearchAllows(policy, viewer.staffedCampaignIds?.has(campaign.id) ?? false);
}

/** Whether the caller reads the campaigns of `accountId` (a tenant-wide row, null: their highest role): not judged by AV. */
export function readsCampaigns(viewer: CustomerHistoryViewer, accountId: string | null): boolean {
  return hasPermission(roleFor(viewer, accountId), 'agency.campaigns.read');
}

/**
 * AV9 for a row that names `campaignId` (null: no campaign, no policy): whether its campaign keeps
 * it from the caller. A campaign the read did not return (gone, or not readable) cannot be judged,
 * so an agent is not shown the row (fail closed, review fix 2026-12-18); a caller who reads the
 * account's campaigns is.
 */
export function rowHiddenFrom(
  viewer: CustomerHistoryViewer,
  accountId: string | null,
  campaignId: string | null | undefined,
  campaigns: ReadonlyMap<string, AgentVisibilityCampaign & { id: string; account_id: string }>,
): boolean {
  if (!campaignId) return false;
  const campaign = campaigns.get(campaignId);
  if (!campaign) return !readsCampaigns(viewer, accountId);
  return campaignHiddenFrom(viewer, campaign);
}
