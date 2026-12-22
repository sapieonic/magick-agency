import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AccessRole,
  MemberAccessErrorCode,
  MemberAccessResponse,
} from '@magick-agency/contracts/api/platform/team';
import { membershipRepository, accessFingerprint, seatKey } from '@magick-agency/db/repositories/membership.repository';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import type { AccountRecord } from '@magick-agency/db/models/account.model';
import type { MembershipRecord } from '@magick-agency/db/models/membership.model';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { membershipRevoked } from '../../../rbac/membership-changed.js';
import { invalidateUserCacheForRevocation } from '../../../auth/session.middleware.js';
import { sendRevocationCacheUnavailable } from '../../../cache/revocation-unavailable.js';
import { accessEditRefusal, accessVersion, judgeAccessChange, visibleSeats, type Seat } from '../../../rbac/account-access.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { updateAccessSchema } from '../../validators/user.validator.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { sendRefusal } from '../helpers/refusal.js';
import { ROLE_NEEDS_EMAIL_MESSAGE } from '../helpers/phone-invite-refusal.js';
import { closeAgencyStaffing } from '../helpers/close-agency-staffing.js';
import { isUuid } from '../../../utils/uuid.js';
import { selectMembership } from '../../../rbac/select-membership.js';
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import { createChildLogger } from '@magick-agency/observability';
import { ROLE_HIERARCHY } from '@magick-agency/contracts/rbac';

const log = createChildLogger({ component: 'user-access-routes' });

/**
 * A member's account access (docs/decisions.md AX4–AX9): which accounts they open, and
 * their role in each. The rules are `rbac/account-access.ts`; the write is
 * `membershipRepository.replaceAccess`, one transaction that refuses when the seats
 * changed since they were judged.
 *
 * Removal takes effect on the member's next request: the membership cache is cleared
 * (`membershipRevoked`), so the tenant context reads the new seats and refuses an
 * account they lost (403); their station in an account they lost ends once any live call has
 * finished (SEC29). Should a save ever leave them no seat in any organisation, their sign-ins
 * are revoked in the write's transaction and the cached user row dropped, as Remove does
 * (SEC21, SEC33); the route refuses an empty save (`no_accounts`), so today it cannot.
 */

const MESSAGES: Record<MemberAccessErrorCode, string> = {
  own_access: "You can't change your own account access. Ask another admin.",
  owner_access_fixed: "The organisation owner's access can't be changed.",
  role_not_manageable: 'You can only give or change roles below your own.',
  agents_only: 'Supervisors can add or remove agents only.',
  outside_your_account: 'You can only change access to your own account.',
  account_not_found: 'One of these accounts is not in this organisation.',
  no_accounts: 'Pick at least one account. To take someone out of the organisation, use Remove.',
  email_required: ROLE_NEEDS_EMAIL_MESSAGE,
  access_changed: "This person's access changed while you were editing it. Reload and try again.",
};

function refuse(reply: FastifyReply, status: number, code: MemberAccessErrorCode): FastifyReply {
  return sendRefusal<MemberAccessErrorCode>(reply, status, code, MESSAGES[code]);
}

/** Seats ordered strongest role first (`ROLE_HIERARCHY`); stable, so equal roles keep their order. */
function strongestFirst<T extends Seat>(seats: readonly T[]): T[] {
  return [...seats].sort((a, b) => (ROLE_HIERARCHY[b.role] ?? 0) - (ROLE_HIERARCHY[a.role] ?? 0));
}

function seatsOf(rows: readonly MembershipRecord[]): Seat[] {
  return rows.map((m) => ({ account_id: m.account_id, role: m.role }));
}

/** The response both routes answer with: the seats the caller may see, named. */
function accessView(
  request: FastifyRequest,
  userId: string,
  rows: readonly MembershipRecord[],
  accounts: readonly AccountRecord[],
): MemberAccessResponse {
  const callerSeat = request.membership!;
  const current = seatsOf(rows);
  const { seats, hidden } = visibleSeats(callerSeat, current);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const wide = seats.find((s) => s.account_id === null);
  const refusal = accessEditRefusal({ userId: request.user!.id, seat: callerSeat }, userId, current);
  return {
    user_id: userId,
    all_accounts: wide ? { role: wide.role as AccessRole | 'tenant_owner' } : null,
    accounts: seats
      .filter((s): s is Seat & { account_id: string } => s.account_id !== null && names.has(s.account_id))
      .map((s) => ({
        account_id: s.account_id,
        account_name: names.get(s.account_id)!,
        role: s.role as AccessRole | 'tenant_owner',
      })),
    other_accounts: hidden,
    editable: refusal === null,
    ...(refusal ? { reason: refusal } : {}),
    version: accessVersion(callerSeat, current),
  };
}

/** One audit entry per affected account, and one for an organisation-wide seat (AX9). */
function auditAccessChange(
  request: FastifyRequest,
  userId: string,
  before: readonly Seat[],
  after: readonly Seat[],
  accounts: readonly AccountRecord[],
): void {
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const describe = (seats: readonly Seat[]) => seats.map((s) => ({
    account_id: s.account_id,
    account_name: s.account_id === null ? 'All accounts' : names.get(s.account_id) ?? null,
    role: s.role,
  }));
  const from = describe(before);
  const to = describe(after);
  const beforeKeys = new Set(before.map(seatKey));
  const afterKeys = new Set(after.map(seatKey));
  const affected = new Set<string | null>([
    ...before.filter((s) => !afterKeys.has(seatKey(s))).map((s) => s.account_id),
    ...after.filter((s) => !beforeKeys.has(seatKey(s))).map((s) => s.account_id),
  ]);
  // A row filed under one account names that account's seat only, so an account's own trail
  // (which its supervisor reads) never lists the member's other accounts or an organisation-wide
  // seat the access panel hides from them (AX8, AX9); the row with no account (an
  // organisation-wide change) names every seat.
  const forAccount = (seats: ReturnType<typeof describe>, accountId: string | null) => (accountId === null
    ? seats
    : seats.filter((s) => s.account_id === accountId));
  for (const accountId of affected) {
    platformAuditLogger.log({
      tenant_id: request.tenantId!,
      ...(accountId ? { account_id: accountId } : {}),
      ...requestAuditActor(request),
      action: 'user.access_changed',
      resource_type: 'membership',
      resource_id: userId,
      details: { user_id: userId, from: forAccount(from, accountId), to: forAccount(to, accountId) },
      ip_address: request.ip,
    });
  }
}

/** A member who is not there, or whom the caller cannot see at all: the same 404 either way. */
function memberNotFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({ error: 'Not Found', message: 'Member not found' });
}

/**
 * The member's rows and the organisation's accounts, or `null` (404 sent) when the id is not
 * a uuid or the caller can see none of the member's seats (AX8).
 */
async function loadMember(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<{ rows: MembershipRecord[]; accounts: AccountRecord[] } | null> {
  const userId = request.params.id;
  if (!isUuid(userId)) {
    memberNotFound(reply);
    return null;
  }
  const [rows, accounts] = await Promise.all([
    membershipRepository.findByUserAndTenant(userId, request.tenantId!),
    accountRepository.findByTenantId(request.tenantId!),
  ]);
  if (visibleSeats(request.membership!, seatsOf(rows)).seats.length === 0) {
    memberNotFound(reply);
    return null;
  }
  return { rows, accounts };
}

export function registerUserAccessRoutes(app: FastifyInstance): void {
  /**
   * GET /users/:id/access — the member's seats as the caller may see them (AX8), and
   * whether the caller may change them.
   */
  app.get<{ Params: { id: string } }>('/:id/access', {
    preHandler: [requirePermission('user.manage_access')],
  }, async (request, reply) => {
    const member = await loadMember(request, reply);
    if (!member) return reply;
    return reply.send(accessView(request, request.params.id, member.rows, member.accounts));
  });

  /**
   * PUT /users/:id/access — replace the member's seats (AX4). Body
   * `UpdateMemberAccessBody`; 200 with the access as `GET` reads it afterwards.
   *
   * A member the caller cannot see at all (no seat in a supervisor's account) is a 404,
   * as `GET` answers, so a supervisor cannot add a stranger to their account by id: new
   * people come in by invite.
   */
  app.put<{ Params: { id: string } }>('/:id/access', {
    preHandler: [requirePermission('user.manage_access')],
  }, async (request, reply) => {
    const userId = request.params.id;
    if (!isUuid(userId)) return memberNotFound(reply);
    const parsed = parseOr400(updateAccessSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const tenantId = request.tenantId!;
    const member = await loadMember(request, reply);
    if (!member) return reply;
    const { rows, accounts } = member;
    const current = seatsOf(rows);

    // Saved over a panel read before someone else's change: refused, as the write below
    // refuses a change between this read and its lock.
    if (parsed.data.version !== undefined && parsed.data.version !== accessVersion(request.membership!, current)) {
      return refuse(reply, 409, 'access_changed');
    }

    const judged = judgeAccessChange({
      caller: { userId: request.user!.id, seat: request.membership! },
      targetUserId: userId,
      current,
      body: parsed.data,
      tenantAccountIds: new Set(accounts.map((a) => a.id)),
    });
    if (!judged.ok) return refuse(reply, judged.status, judged.code);

    let result;
    try {
      result = await membershipRepository.replaceAccess(
        tenantId,
        userId,
        // Strongest first: a revoked seat's outstanding invitation moves to the first (AX15),
        // as an invitation to several accounts is issued on its strongest seat (AX14).
        strongestFirst(judged.seats),
        accessFingerprint(rows),
        request.user!.id,
      );
    } catch (err) {
      // A seat written for this person meanwhile by a path that does not take the user's lock:
      // the same answer as any other change in flight.
      if (isUniqueViolation(err)) return refuse(reply, 409, 'access_changed');
      throw err;
    }
    if (!result.ok) {
      if (result.reason === 'owner') return refuse(reply, 403, 'owner_access_fixed');
      if (result.reason === 'not_member') return memberNotFound(reply);
      // Judged under the write's lock, not by `judgeAccessChange`: it is about the person, not their seats.
      if (result.reason === 'email_required') return refuse(reply, 409, 'email_required');
      return refuse(reply, 409, 'access_changed');
    }

    const membershipCacheCleared = await membershipRevoked(tenantId, userId);
    const userCacheCleared = result.sessionsRevoked
      ? await invalidateUserCacheForRevocation(userId, result.sessionsRevoked.firebase_uid)
      : true;
    const cacheCleared = membershipCacheCleared && userCacheCleared;
    if (result.sessionsRevoked) {
      log.info({ tenantId, userId }, 'Access save left no seat anywhere: sign-ins revoked (SEC21, SEC33)');
    }
    auditAccessChange(request, userId, seatsOf(result.before), seatsOf(result.after), accounts);
    log.info({ tenantId, userId, removed: result.removed.length }, 'Member account access changed');

    // Staffing (AX9), as Remove and Change role tidy it. No agent seat left at all closes
    // every staffing row of theirs in the organisation (whatever account it was made in, NULL
    // included). Otherwise the rows on campaigns of each account where they no longer work as
    // an agent close: an account they lost, or one where their seat (the account's own, else
    // the organisation-wide one, as `selectMembership` picks) is no longer an agent's.
    const stillAgent = result.after.some((m) => m.role === 'agent');
    if (result.before.some((m) => m.role === 'agent') && !stillAgent) {
      await closeAgencyStaffing(request, userId, 'role_changed_from_agent', null);
    } else {
      const removed: string[] = [];
      const reRoled: string[] = [];
      for (const { id } of accounts) {
        if (selectMembership(result.before, id)?.role !== 'agent') continue;
        const now = selectMembership(result.after, id);
        if (!now) removed.push(id);
        else if (now.role !== 'agent') reRoled.push(id);
      }
      if (removed.length > 0) await closeAgencyStaffing(request, userId, 'membership_removed', removed);
      if (reRoled.length > 0) await closeAgencyStaffing(request, userId, 'role_changed_from_agent', reRoled);
    }

    if (!cacheCleared) return sendRevocationCacheUnavailable(request, reply);
    return reply.send(accessView(request, userId, result.after, accounts));
  });
}
