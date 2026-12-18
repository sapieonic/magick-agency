import { createHash } from 'node:crypto';
import { canManageRole } from '@magick-agency/contracts/rbac';
import type { MemberAccessErrorCode, UpdateMemberAccessBody } from '@magick-agency/contracts/api/platform/team';
import type { MembershipRole } from '@magick-agency/db/models/membership.model';

/**
 * Who may change which accounts a member opens, and to what (docs/decisions.md AX4–AX9).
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
 * seats elsewhere are carried over untouched (AX5).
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
 *     means nobody removes their own last account (AX6);
 *  2. the organisation owner: `owner_access_fixed` (403, AX6);
 *  3. a caller with one account's seat asking for "All accounts" or for another account:
 *     `outside_your_account` (403, AX5);
 *  4. an account that is not the organisation's: `account_not_found` (400);
 *  5. nothing left: `no_accounts` (400). Remove takes someone out of the organisation
 *     (AX7);
 *  6. a supervisor (`account_admin`) giving anything but an agent seat, or a member who is more
 *     than an agent in the seats the supervisor can see: `agents_only` (403, AX5);
 *  7. a member holding, where the caller can see, a seat the caller cannot manage, and every
 *     role given: `role_not_manageable` (403).
 *
 * Checks 6 and 7 on existing seats read only the seats the caller can see (AX8), so a refusal
 * never tells a supervisor what the member holds in another account.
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
  // Judged on the seats the caller can see (AX8): a caller with one account's seat edits that
  // account's part only, and its refusals must not reveal what the member holds elsewhere.
  const seen = visibleSeats(caller.seat, current).seats;
  if (caller.seat.role === 'account_admin' && seen.some((s) => s.role !== 'agent')) return refuse(403, 'agents_only');
  // Someone who holds a seat at or above the caller's (where the caller can see) is theirs to
  // change only through someone senior: as Change role and Remove judge their strongest seat.
  if (seen.some((s) => !canManageExisting(caller.seat.role, s.role))) return refuse(403, 'role_not_manageable');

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

  if (caller.seat.role === 'account_admin' && touchedAfter.some((s) => s.role !== 'agent')) {
    return refuse(403, 'agents_only');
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
 * What the caller may see of a member's seats (AX8): a caller with one account's seat
 * sees that account only, and a count of the rest.
 */
export function visibleSeats(callerSeat: Seat, current: readonly Seat[]): { seats: Seat[]; hidden: number } {
  if (callerSeat.account_id === null) return { seats: [...current], hidden: 0 };
  const seats = current.filter((s) => s.account_id === callerSeat.account_id);
  return { seats, hidden: current.length - seats.length };
}

/**
 * A short tag of what the caller is shown of the member's seats (their visible seats and
 * the count of the rest), the `version` the `GET` answers with. A save that sends it back
 * is refused when it no longer matches, so an admin who read the panel before another
 * admin saved cannot overwrite that change unseen. Built from what the caller sees only,
 * so it tells a supervisor nothing about the member's other accounts.
 */
export function accessVersion(callerSeat: Seat, current: readonly Seat[]): string {
  const { seats, hidden } = visibleSeats(callerSeat, current);
  const shown = seats
    .map((s) => `${s.account_id ?? '*'}:${s.role}`)
    .sort()
    .join(',');
  return createHash('sha256').update(`${shown}|${hidden}`).digest('hex').slice(0, 32);
}

/**
 * Whether the caller could change anything at all: the refusal a PUT would get for
 * reasons that do not depend on the body (own access, the owner, a supervisor and a
 * member who is more than an agent, a seat above the caller).
 */
export function accessEditRefusal(caller: AccessCaller, targetUserId: string, current: readonly Seat[]): MemberAccessErrorCode | null {
  if (caller.userId === targetUserId) return 'own_access';
  if (current.some((s) => s.role === 'tenant_owner')) return 'owner_access_fixed';
  const visible = visibleSeats(caller.seat, current).seats;
  if (caller.seat.role === 'account_admin' && visible.some((s) => s.role !== 'agent')) return 'agents_only';
  if (visible.some((s) => !canManageExisting(caller.seat.role, s.role))) return 'role_not_manageable';
  return null;
}
