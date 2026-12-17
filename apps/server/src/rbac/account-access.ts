import { canManageRole } from '@magick-agency/contracts/rbac';
import type { MemberAccessErrorCode, UpdateMemberAccessBody } from '@magick-agency/contracts/api/platform/team';
import type { MembershipRole } from '@magick-agency/db/models/membership.model';

/**
 * Who may change which accounts a member opens, and to what (docs/decisions.md AC4–AC9).
 *
 * A pure function over the caller's seat, the member's active seats and the request, so
 * every guard is one place and unit-tested without a database. The route reads the seats,
 * asks here, then writes with `membershipRepository.replaceAccess`, which refuses if the
 * seats changed meanwhile (the judgement below is only good for the seats it saw).
 */

export interface Seat {
  account_id: string | null;
  role: MembershipRole;
}

export interface AccessCaller {
  userId: string;
  /** The seat the request runs under (`request.membership`). */
  seat: Seat;
}

export type AccessJudgement =
  | { ok: true; seats: Seat[] }
  | { ok: false; status: 400 | 403; code: MemberAccessErrorCode };

/**
 * Whether `caller` may act on a seat currently holding `role`: strictly above it, or an
 * owner over another owner (the same rule as Change role and Remove).
 */
function canManageExisting(caller: MembershipRole, role: MembershipRole): boolean {
  return canManageRole(caller, role) || (caller === 'tenant_owner' && role === 'tenant_owner');
}

const key = (s: Seat): string => `${s.account_id ?? '*'}=${s.role}`;

/**
 * The seats the member should hold after the request, before any rule is applied.
 * A caller whose seat is in one account edits that account's part only: the member's
 * seats elsewhere are carried over untouched (AC5).
 */
function wantedSeats(caller: AccessCaller, current: readonly Seat[], body: UpdateMemberAccessBody): Seat[] {
  if (body.scope === 'all') return [{ account_id: null, role: body.role }];
  const asked = body.accounts.map((a) => ({ account_id: a.account_id, role: a.role as MembershipRole }));
  const callerAccount = caller.seat.account_id;
  if (callerAccount === null) return asked;
  return [...current.filter((s) => s.account_id !== callerAccount), ...asked];
}

/**
 * Judge a change. `current` is the member's active seats; `tenantAccountIds` the
 * organisation's live accounts.
 *
 * In order, the first that applies wins:
 *  1. your own access: `own_access` (403). Nobody changes their own seats, which also
 *     means nobody removes their own last account (AC6);
 *  2. the organisation owner: `owner_access_fixed` (403, AC6);
 *  3. a caller with one account's seat asking for "All accounts" or for another account:
 *     `outside_your_account` (403, AC5);
 *  4. an account that is not the organisation's: `account_not_found` (400);
 *  5. nothing left: `no_accounts` (400). Remove takes someone out of the organisation
 *     (AC7);
 *  6. a supervisor (`account_admin`) touching anything but an agent seat, or a member who
 *     is more than an agent: `agents_only` (403, AC5);
 *  7. every seat that changes or goes, and every role given, must be one the caller can
 *     manage: `role_not_manageable` (403).
 */
export function judgeAccessChange(input: {
  caller: AccessCaller;
  targetUserId: string;
  current: readonly Seat[];
  body: UpdateMemberAccessBody;
  tenantAccountIds: ReadonlySet<string>;
}): AccessJudgement {
  const { caller, targetUserId, current, body, tenantAccountIds } = input;
  const refuse = (status: 400 | 403, code: MemberAccessErrorCode): AccessJudgement => ({ ok: false, status, code });

  if (caller.userId === targetUserId) return refuse(403, 'own_access');
  if (current.some((s) => s.role === 'tenant_owner')) return refuse(403, 'owner_access_fixed');

  const callerAccount = caller.seat.account_id;
  if (callerAccount !== null) {
    if (body.scope === 'all') return refuse(403, 'outside_your_account');
    if (body.accounts.some((a) => a.account_id !== callerAccount)) return refuse(403, 'outside_your_account');
  }

  if (body.scope === 'accounts' && body.accounts.some((a) => !tenantAccountIds.has(a.account_id))) {
    return refuse(400, 'account_not_found');
  }

  const seats = wantedSeats(caller, current, body);
  if (seats.length === 0) return refuse(400, 'no_accounts');

  const before = new Set(current.map(key));
  const after = new Set(seats.map(key));
  const touchedBefore = current.filter((s) => !after.has(key(s)));
  const touchedAfter = seats.filter((s) => !before.has(key(s)));

  if (caller.seat.role === 'account_admin') {
    if (current.some((s) => s.role !== 'agent')) return refuse(403, 'agents_only');
    if (touchedAfter.some((s) => s.role !== 'agent')) return refuse(403, 'agents_only');
  }

  if (touchedBefore.some((s) => !canManageExisting(caller.seat.role, s.role))) {
    return refuse(403, 'role_not_manageable');
  }
  if (touchedAfter.some((s) => !canManageRole(caller.seat.role, s.role))) {
    return refuse(403, 'role_not_manageable');
  }

  return { ok: true, seats };
}

/**
 * What the caller may see of a member's seats (AC8): a caller with one account's seat
 * sees that account only, and a count of the rest.
 */
export function visibleSeats(callerSeat: Seat, current: readonly Seat[]): { seats: Seat[]; hidden: number } {
  if (callerSeat.account_id === null) return { seats: [...current], hidden: 0 };
  const seats = current.filter((s) => s.account_id === callerSeat.account_id);
  return { seats, hidden: current.length - seats.length };
}

/**
 * Whether the caller could change anything at all: the refusal a PUT would get for
 * reasons that do not depend on the body (own access, the owner, a supervisor and a
 * member who is more than an agent, a seat above the caller).
 */
export function accessEditRefusal(caller: AccessCaller, targetUserId: string, current: readonly Seat[]): MemberAccessErrorCode | null {
  if (caller.userId === targetUserId) return 'own_access';
  if (current.some((s) => s.role === 'tenant_owner')) return 'owner_access_fixed';
  if (caller.seat.role === 'account_admin' && current.some((s) => s.role !== 'agent')) return 'agents_only';
  const visible = visibleSeats(caller.seat, current).seats;
  if (visible.some((s) => !canManageExisting(caller.seat.role, s.role))) return 'role_not_manageable';
  return null;
}
