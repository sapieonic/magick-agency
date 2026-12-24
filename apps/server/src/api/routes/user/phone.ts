import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { canManageRole, roleAllowsPhoneOnly } from '@magick-agency/contracts/rbac';
import type { ResumeMemberResponse } from '@magick-agency/contracts/api/platform/team';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { auditRepository } from '@magick-agency/db/repositories/platform/audit.repository';
import type { MembershipRecord, MembershipRole } from '@magick-agency/db/models/membership.model';
import { isPausedSeat } from '@magick-agency/db/utils/seat-status';
import { parseSignInNumber, signInNumberLast4 } from '@magick-agency/domain/sign-in-number';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { platformAuditLogger, type PlatformCreateAuditLogInput } from '../../../audit/platform/audit-logger.js';
import { phoneSignInRules } from '../../../auth/phone-sign-in-rules.js';
import { invalidateUserCache } from '../../../auth/session.middleware.js';
import { inviteByPhone, resendPhoneInvite, type OnResumed } from '../../../invites/phone-invite.js';
import { membershipAdded } from '../../../rbac/membership-changed.js';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { isUuid } from '../../../utils/uuid.js';
import { sendAlreadyOnTeam, sendPhoneInviteRefusal } from '../helpers/phone-invite-refusal.js';

/*
 * Managing people who sign in with a mobile number (docs/mobile-number-sign-in.md): the invitation to
 * a number (`POST /users/invite` with `phone`), a new link for it (`POST /invites/resend`) and
 * turning paused access back on (`POST /users/:id/resume`). The two invitation handlers run after
 * their routes' own checks of who the caller is and what they may give.
 */

/**
 * `POST /users/invite` with a number. `seats` are the ones the route judged (role below the
 * caller's, in the caller's account). Refusals: `PHONE_INVITE_ERROR_CODES`.
 */
export async function inviteToNumber(
  request: FastifyRequest,
  reply: FastifyReply,
  body: { phone: string; name: string },
  seats: ReadonlyArray<{ account_id: string | null; role: MembershipRole }>,
): Promise<FastifyReply> {
  const { enabled, callingCodes } = phoneSignInRules();
  if (!enabled) return sendPhoneInviteRefusal(reply, 'phone_sign_in_off');
  if (seats.some((s) => !roleAllowsPhoneOnly(s.role))) return sendPhoneInviteRefusal(reply, 'phone_agents_only');

  // Parsed again whatever the client did: what is stored must be the string Firebase will prove (MN4).
  const number = parseSignInNumber(body.phone, callingCodes[0]!, callingCodes);
  if (!number.ok) {
    return number.code === 'country_not_allowed'
      ? sendPhoneInviteRefusal(reply, 'phone_country_not_allowed')
      : reply.code(400).send({ error: 'Bad Request', message: number.message });
  }

  const tenantId = request.tenantId!;
  const accountIds = seats.map((s) => s.account_id);
  const accounts = await Promise.all(accountIds
    .filter((id): id is string => id !== null)
    .map((id) => accountRepository.findByIdInTenant(id, tenantId)));
  if (accounts.some((a) => !a)) {
    return reply.code(400).send({ error: 'Bad Request', message: 'account_id does not belong to this organisation.' });
  }

  const result = await inviteByPhone({
    tenantId, phone: number.e164, name: body.name, accountIds, invitedBy: request.user?.id ?? null,
    onResumed: auditResumed(request),
  });
  switch (result.status) {
    case 'limit':
      return sendPhoneInviteRefusal(reply, 'phone_invite_limit', { retryAfterSeconds: result.retryAfterSeconds });
    case 'agents_only':
      return sendPhoneInviteRefusal(reply, 'phone_agents_only');
    case 'already_member':
      return sendAlreadyOnTeam(reply, result.user);
    case 'invited':
      break;
  }

  const { memberships, user } = result;
  auditSent(request, memberships[0]!, result.inviteId, number.e164, {
    ...(memberships.length > 1
      ? { seats: memberships.map((m) => ({ account_id: m.account_id, role: m.role })) }
      : {}),
    resend: false,
  });
  return reply.code(201).send({
    membership: memberships[0],
    memberships,
    // The name they go by, which is not the one typed when the number was already somebody's (MN1).
    user: { id: user.id, email: user.email, phone_e164: user.phone_e164, display_name: user.display_name },
    ...(result.resumed ? { access_resumed: true as const } : {}),
    channel: 'phone',
    sign_in_url: result.signInUrl,
  });
}

/** `POST /invites/resend` for a person without an email address. The route found and judged the seat. */
export async function resendToNumber(
  request: FastifyRequest,
  reply: FastifyReply,
  membership: MembershipRecord,
): Promise<FastifyReply> {
  if (!phoneSignInRules().enabled) return sendPhoneInviteRefusal(reply, 'phone_sign_in_off');
  const result = await resendPhoneInvite({
    tenantId: request.tenantId!,
    userId: membership.user_id,
    membershipId: membership.id,
    // The route has refused a caller without a seat.
    callerAccountId: request.membership!.account_id,
    invitedBy: request.user?.id ?? null,
    onResumed: auditResumed(request),
  });
  switch (result.status) {
    case 'limit':
      return sendPhoneInviteRefusal(reply, 'phone_invite_limit', { retryAfterSeconds: result.retryAfterSeconds });
    case 'released':
      return sendPhoneInviteRefusal(reply, 'phone_released');
    case 'not_found':
      return reply.code(404).send({ error: 'Not Found', message: 'Membership not found' });
    case 'sent':
      break;
  }
  auditSent(request, membership, result.inviteId, result.phone, { resend: true });
  return reply.send({ channel: 'phone', sign_in_url: result.signInUrl });
}

/** `user.invite_sent`, with the number's last four digits (MN11). */
function auditSent(
  request: FastifyRequest,
  membership: MembershipRecord,
  inviteId: string,
  phone: string,
  details: Record<string, unknown>,
): void {
  platformAuditLogger.log({
    tenant_id: request.tenantId!,
    ...(membership.account_id ? { account_id: membership.account_id } : {}),
    ...requestAuditActor(request),
    action: 'user.invite_sent',
    resource_type: 'membership_invite',
    resource_id: inviteId,
    details: {
      membership_id: membership.id,
      role: membership.role,
      channel: 'phone',
      phone_last4: signInNumberLast4(phone),
      ...details,
    },
    ip_address: request.ip,
  });
}

/** `user.access_resumed` for each seat turned back on (MN13), in the transaction that does it. */
function auditResumed(request: FastifyRequest): OnResumed {
  return (client, seats) => auditRepository.insertBatch(seats.map((m) => ({
    tenant_id: m.tenant_id,
    ...(m.account_id ? { account_id: m.account_id } : {}),
    ...requestAuditActor(request),
    action: 'user.access_resumed',
    resource_type: 'membership',
    resource_id: m.user_id,
    details: { user_id: m.user_id, membership_id: m.id, account_id: m.account_id },
    ip_address: request.ip,
  } satisfies PlatformCreateAuditLogInput)), client);
}

export function registerUserResumeRoute(app: FastifyInstance): void {
  /**
   * POST /users/:id/resume — turn a member's paused seats back on (MN13).
   *
   * Whoever may invite the person may resume them: `user.invite`, in the caller's own account when
   * their seat is in one (paused seats elsewhere are neither resumed nor mentioned), and every seat
   * below the caller's role. It works with the switch off, as signing in does (MN9). Refused 423 on
   * an organisation on hold, as every write that gives access is.
   */
  app.post<{ Params: { id: string } }>('/:id/resume', {
    preHandler: [requirePermission('user.invite')],
  }, async (request, reply) => {
    const userId = request.params.id;
    const tenantId = request.tenantId!;
    const notFound = () => reply.code(404).send({ error: 'Not Found', message: 'This person has no paused access here.' });
    if (!isUuid(userId)) return notFound();

    const callerAccountId = request.membership?.account_id ?? null;
    const paused = (await membershipRepository.findByUserAndTenant(userId, tenantId, { includePaused: true }))
      .filter((m) => isPausedSeat(m) && (callerAccountId === null || m.account_id === callerAccountId));
    if (paused.length === 0) return notFound();
    // Fails closed without a membership rather than relying on `requirePermission` having run first.
    if (!request.membership || paused.some((m) => !canManageRole(request.membership!.role, m.role))) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Cannot manage a user with a role equal to or above your own' });
    }

    const result = await membershipRepository.resumeSeats(
      tenantId,
      userId,
      paused.map((m) => ({ id: m.id, role: m.role })),
      auditResumed(request),
    );
    if (!result.ok) {
      if (result.reason === 'phone_released') return sendPhoneInviteRefusal(reply, 'phone_released');
      if (result.reason === 'not_found') return notFound();
      return reply.code(409).send({
        error: 'Conflict',
        message: 'This member’s role changed while the request was in flight. Reload and try again.',
      });
    }
    await membershipAdded(tenantId, userId);
    await invalidateUserCache(userId, result.firebaseUid);
    const body: ResumeMemberResponse = { resumed: result.seats.length };
    return reply.send(body);
  });
}
