import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { membershipAdded, membershipRevoked, signInsRevoked } from '../../rbac/membership-changed.js';
import { sendRevocationCacheUnavailable } from '../../cache/revocation-unavailable.js';
import { inviteUserSchema, updateRoleSchema } from '../validators/user.validator.js';
import { canManageRole, ROLE_HIERARCHY } from '@magick-agency/contracts/rbac';
import type { MembershipRecord, MembershipRole } from '@magick-agency/db/models/membership.model';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';
// The invite's write, the guarded invitation and the shared refusals
// (`src/invites/membership-provisioning.ts`, shared with the super-admin tree).
import {
  inviteMember,
  isDemotionFromAgent,
  issueInviteReportingFailure,
  unverifiedAddressHolderBody,
} from '../../invites/membership-provisioning.js';
import { settledValue } from './helpers/settled.js';
import { createChildLogger } from '@magick-agency/observability';
import { ADDRESS_REBOUND_DURING_INVITE } from '../../auth/firebase-identity.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { closeAgencyStaffing } from './helpers/close-agency-staffing.js';
import { registerUserAccessRoutes } from './user/access.js';
import { inviteToNumber, registerUserResumeRoute } from './user/phone.js';
import { ROLE_NEEDS_EMAIL } from '@magick-agency/contracts/api/platform/team';
import { ROLE_NEEDS_EMAIL_MESSAGE } from './helpers/phone-invite-refusal.js';
import { canManageExistingRole } from '../../rbac/account-access.js';
import { auditRepository } from '@magick-agency/db/repositories/platform/audit.repository';
import type { PlatformCreateAuditLogInput } from '../../audit/platform/audit-logger.js';
import { invalidateUserCacheForRevocation } from '../../auth/session.middleware.js';
import { isUuid } from '../../utils/uuid.js';
import { SIGN_OUT_SEATS_OUTSIDE_REACH, type SignOutEverywhereResponse } from '@magick-agency/contracts/api/platform/auth';

const log = createChildLogger({ component: 'user-routes' });

/**
 * The one membership `PUT /:id/role` and `DELETE /:id/membership` act on.
 *
 * A user can hold MORE than one membership in a tenant — a tenant-wide one
 * (`account_id = NULL`) and an account-scoped one — because invite's duplicate
 * check is per account context. `findByUserAndTenant` had no `ORDER BY` (it is
 * oldest-first now, for the middleware's sake), so taking `memberships[0]` let
 * Postgres row order decide two separate things:
 * which row got written, and which role the caller was checked against. A
 * tenant_admin aiming at a user who is `tenant_owner` tenant-wide and
 * `operator` on one account was refused or quietly allowed depending on which
 * row the heap happened to return first.
 *
 * Pick the STRONGEST role, so the manageability check is always made against
 * the most privileged thing the target holds, and break ties on the oldest row
 * so repeated calls agree with each other. Note this still acts on ONE
 * membership: a target with two of them keeps the other, which is the existing
 * behaviour of both routes and not something determinism changes.
 */
function primaryMembership(memberships: MembershipRecord[]): MembershipRecord | undefined {
  const createdAt = (m: MembershipRecord): number => {
    const t = m.created_at ? new Date(m.created_at).getTime() : 0;
    return Number.isFinite(t) ? t : 0;
  };
  return [...memberships].sort((a, b) => {
    const byRole = (ROLE_HIERARCHY[b.role] ?? 0) - (ROLE_HIERARCHY[a.role] ?? 0);
    if (byRole !== 0) return byRole;
    const byAge = createdAt(a) - createdAt(b);
    if (byAge !== 0) return byAge;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];
}

/**
 * Refuse when the caller's membership is account-scoped and disagrees with a
 * target account id.
 *
 * `requirePermission()` proves the caller's ROLE and never inspects which
 * account their membership is scoped to — nothing stops a `tenant_admin` or
 * `account_admin` membership from ALSO being account-scoped, since role and
 * `account_id` are independent columns. Mirrors `accountScopeMismatch` in
 * `account.routes.ts` and `credit.routes.ts`.
 *
 * A tenant-wide membership (`account_id === null`, or absent altogether) is
 * unrestricted, by design.
 */
function accountScopeMismatch(request: FastifyRequest, targetAccountId: string | null): boolean {
  const callerAccountId = request.membership?.account_id;
  return callerAccountId != null && callerAccountId !== targetAccountId;
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);

  // A member's account access: GET and PUT /users/:id/access (AX4–AX9).
  registerUserAccessRoutes(app);
  // Turning paused access back on: POST /users/:id/resume (docs/mobile-number-sign-in.md MN13).
  registerUserResumeRoute(app);

  /**
   * POST /users/invite — invite user by email (account_admin+), or an agent by mobile number
   * (`inviteToNumber`, docs/mobile-number-sign-in.md).
   * Creates a placeholder membership. User activates on first Firebase login.
   */
  app.post('/invite', {
    preHandler: [requirePermission('user.invite')],
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = parseOr400(inviteUserSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const { email, accounts } = parsed.data;
    /**
     * The seats this invitation writes (AX10): `accounts` lists several, each with its
     * role; otherwise one, in `account_id` or organisation-wide. The first seat is the
     * one the invitation (token, email) is issued on, so they are ordered strongest role
     * first: the invitation's role is what the mail and the join page show, and whether the
     * invited address is required is judged on that seat (AX13). The others are seats on
     * the same person, so one claim opens them all (a claim binds the user, not a seat).
     */
    const seats: Array<{ account_id: string | null; role: MembershipRole }> = accounts
      ? accounts
        .map((a) => ({ account_id: a.account_id, role: a.role as MembershipRole }))
        // Stable: seats of equal role keep the order they were given in.
        .sort((a, b) => (ROLE_HIERARCHY[b.role] ?? 0) - (ROLE_HIERARCHY[a.role] ?? 0))
      : [{ account_id: parsed.data.account_id ?? null, role: parsed.data.role as MembershipRole }];
    const { account_id, role } = seats[0]!;

    // Check that inviter can manage every role given.
    // Fails closed without a membership rather than relying on
    // `requirePermission` having run first.
    if (!request.membership || seats.some((s) => !canManageRole(request.membership!.role, s.role))) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Cannot invite with a role equal to or above your own' });
    }

    /**
     * An account-scoped inviter may only invite into THEIR OWN account.
     * Omitting `account_id` (⇒ a tenant-wide membership, reaching every
     * account) or naming a sibling account are both refused — the omission
     * case is the dangerous one: it would let an account-scoped
     * `account_admin` hand out access wider than their own, which
     * `canManageRole` alone cannot catch (it only compares ROLES).
     */
    if (seats.some((s) => accountScopeMismatch(request, s.account_id))) {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'account_id must match your account-scoped membership',
      });
    }

    // The schema holds a body to exactly one of the two, and a number to a name.
    if (email === undefined) {
      return inviteToNumber(request, reply, { phone: parsed.data.phone!, name: parsed.data.name! }, seats);
    }

    /**
     * `account_id` is caller-supplied and previously went straight into the
     * membership row with no check that it belongs to `request.tenantId`.
     * `memberships.account_id` is `REFERENCES accounts(id)`
     * with no composite FK back to the tenant, so nothing else in the schema
     * catches this — a tenant_admin of tenant A could invite a user against
     * an `account_id` that belongs to tenant B, and every reader downstream
     * (RBAC's account-scoped membership match, `GET /accounts/mine`, any
     * future account-scoped route) inherits a membership that quietly
     * crosses a tenant boundary.
     *
     * **`findByIdInTenant`, not `findById` plus a comparison.** This route is
     * tenant-facing, so it takes the scoped lookup the repository's contract
     * points every such caller at — the first version of this check used the
     * deliberately-unscoped `findById` and compared `tenant_id` here, which
     * refuses the same requests but materializes a foreign tenant's whole row
     * (`name`, `settings`, `status`) into this process first. That is the shape
     * the `update`/`softDelete`/`findByIds` fixes exist to remove: the boundary
     * belongs in the same statement as the lookup, not in an `if` downstream of
     * it, or the next reader adds a log line, an error message or a response
     * field over the row that was never theirs to see.
     *
     * Same error for "not found" and "wrong tenant" so this can't be used to
     * probe whether an id exists elsewhere — and with the scoped lookup that is
     * structural rather than a convention to maintain: both cases are one `null`
     * and there is no second branch that could drift apart from the first.
     *
     * The address lookup below is independent of this one, so both start together
     * and are answered in this order (`settledValue`): an account refusal still
     * comes before anything the address lookup found or threw.
     */
    const seatAccountIds = seats.map((s) => s.account_id).filter((id): id is string => id !== null);
    const [accountRead, resolvedRead] = await Promise.allSettled([
      Promise.all(seatAccountIds.map((id) => accountRepository.findByIdInTenant(id, request.tenantId!))),
      userRepository.resolveByProvenEmail(email),
    ]);
    if (seatAccountIds.length > 0) {
      const found = settledValue(accountRead);
      if (found.some((a) => !a)) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'account_id does not belong to this organisation.',
        });
      }
    }

    /**
     * Find or create the user stub.
     *
     * ── The reuse is deliberate, and it is ALSO the takeover surface ─────────
     * An address that is already known gets its existing `users` row, which is
     * what makes a person invited by two workspaces one person rather than two.
     * `users.email` carries only a non-unique index,
     * so minting a second row here instead would
     * not fail — it would silently split the address, and
     * `POST /auth/session` path 2 (`findByEmail`, "whichever row Postgres hands
     * back first") would then activate one of the two and leave the other
     * tenant's invitation permanently unclaimable. Path 2 is still an
     * activation mechanism for EVERY role — an invitee may ignore the mailed
     * link and simply sign in with the invited, verified address — so splitting
     * the row would break the ordinary multi-tenant invite outright.
     *
     * What the reuse costs is that the row this route aims a membership at may
     * be an unclaimed `pending_` stub another workspace is waiting on: a
     * super-admin-provisioned owner, or somebody else's pending invitee. Since
     * invites mint a token (for every role, now) and hand
     * the raw join link back to the INVITER, that let anybody with a tenant of
     * their own — which is everybody, `auth.routes.ts` path 4 — obtain a live
     * credential for a row they do not own, and claiming it returned every
     * membership on the row.
     *
     * That is closed at the BIND rather than here, and it has to be: the two
     * memberships can be written in either order, so an invite-time check would
     * be looking for a row that does not exist yet when the attacker moves
     * first and a super admin provisions onto the stub afterwards.
     * `AdoptIdentityOptions.confineStubToTenantId` is the guard; a claim may
     * activate only the tenant its token names, and a genuinely shared stub is
     * activated by proving the ADDRESS at `POST /auth/session` instead.
     *
     * ── The one row this route must NOT reuse, and why the check is here ────
     * `findByProvenEmail`, not `findByEmail`. A claim can bind an identity
     * without proving the address (an unverified Firebase token is accepted on
     * purpose), so a bound row can key under an address its owner does not
     * control — and this route is the payoff: it takes a typed-in address and
     * writes a membership against whatever row matches. An attacker who
     * self-invites `victim@corp.test` and claims it is then handed every later
     * invitation anybody sends to that address, including a super admin's
     * `tenant_owner`.
     *
     * Unlike the claim-side guard above, this one CAN live here: the poisoned
     * row already exists by the time anybody names the address again.
     *
     * ── A miss is TWO answers, and treating them as one stranded memberships ─
     * `none` writes a fresh stub, which is right: two principals sharing a
     * string, on a column that has never been unique, and the other person's
     * claim carries a different uid so it binds cleanly.
     * `unproven_conflict` — every row for this address is flagged — is a
     * REFUSAL. A flagged row is always bound, so the fresh stub would be a
     * second row for an identity that already has one, and `firebase_uid` is
     * UNIQUE: when that same person claims this invitation the bind raises
     * `23505` and they are told `identity_in_use`, with the membership left on
     * a row nothing can activate and nobody watching. Refusing names the
     * remedy instead, and it is a remedy the recipient can actually perform.
     */
    const resolved = settledValue(resolvedRead);
    if (resolved.status === 'unproven_conflict') {
      log.warn(
        { tenantId: request.tenantId },
        'Invite refused: every user row for this address is email_unverified',
      );
      return reply.code(409).send(unverifiedAddressHolderBody('send the invitation again'));
    }

    // Several seats: refuse before writing any if the person already holds one of them,
    // so a 409 never leaves half an invitation behind.
    if (seats.length > 1 && resolved.status === 'found') {
      const held = await membershipRepository.findByUserAndTenant(resolved.user.id, request.tenantId!);
      if (seats.some((s) => held.some((m) => m.account_id === s.account_id))) {
        return reply.code(409).send({ error: 'Conflict', message: 'User already has a membership in one of these accounts' });
      }
    }

    // The write itself — find-or-stub, then create or reactivate, each write guarded
    // against a concurrent claim (`requireProvenEmail`) — is `inviteMember`'s; it
    // carries the reasoning. Every refusal below means nothing was written.
    const invited = await inviteMember({
      tenantId: request.tenantId!,
      email,
      role: role as MembershipRole,
      accountId: account_id ?? null,
      invitedBy: request.user?.id,
      resolved,
    });
    if (invited.status === 'unproven_conflict') {
      return reply.code(409).send(unverifiedAddressHolderBody('send the invitation again'));
    }
    /**
     * The row this invite resolved no longer answers to this address. Retrying is the
     * remedy and it genuinely works. Deliberately NOT the `unverified_address_holder`
     * wording above — nothing here is waiting on somebody to verify an address, and
     * sending an admin to chase that would be advice about the wrong person.
     */
    if (invited.status === 'address_rebound') {
      return reply.code(409).send({
        error: 'Conflict',
        code: ADDRESS_REBOUND_DURING_INVITE,
        message:
          'That email address was claimed by someone signing in while this invitation '
          + 'was being created. Nothing was changed — please send the invitation again.',
      });
    }
    if (invited.status === 'already_member') {
      return reply.code(409).send({ error: 'Conflict', message: 'User already has a membership in this context' });
    }
    const { membership, user } = invited;

    /**
     * The other seats (AX10), on the person the first seat resolved or created, so a
     * fresh invitee gets one stub user and not one per account. Each is written as the
     * first was (`inviteMember`, guarded against a concurrent claim); one that lands on a
     * seat someone added meanwhile is skipped, and one refused for a rebound address
     * stops here: the seats already written stand, as the first one does, and the
     * invitation below still covers them.
     */
    const extraSeats = [];
    const seatsNotAdded: Array<string | null> = [];
    for (const seat of seats.slice(1)) {
      const more = await inviteMember({
        tenantId: request.tenantId!,
        email,
        role: seat.role,
        accountId: seat.account_id,
        invitedBy: request.user?.id,
        resolved: { status: 'found', user },
      });
      if (more.status === 'invited') extraSeats.push(more.membership);
      else if (more.status !== 'already_member') seatsNotAdded.push(seat.account_id);
    }
    if (seatsNotAdded.length > 0) {
      log.warn(
        { tenantId: request.tenantId, missing: seatsNotAdded.length },
        'Invite to several accounts: some seats were not written (the address changed hands meanwhile)',
      );
    }

    // A new account-scoped seat for someone already in the tenant (a tenant-wide admin invited as
    // an account's viewer) is the membership the tenant context now picks in that account: the
    // cached one is dropped and the subscribers told (their listens re-checked now, LS22 l, LS10).
    await membershipAdded(request.tenantId!, user.id);

    /**
     * The invite email — attempted AFTER the membership is written, and unable to
     * affect it.
     *
     * ── Ordering ───────────────────────────────────────────────────────────
     * The membership is the real outcome: it is what makes the invitee's first
     * Firebase sign-in adopt the stub user and land them in this workspace. The
     * email only tells them to go and do that. So it runs last and its result is
     * reported rather than acted on.
     *
     * `sendInviteEmail` is documented as TOTAL — it returns a reason for every
     * failure and never rejects — and it is still wrapped, because that totality is
     * a promise made in a docstring and this is the one place where breaking it
     * would be expensive: a membership written, and a 201 turned into a masked 500
     * telling the supervisor their invite failed. The transport this seam is waiting
     * for is exactly the kind of change that could break it. So the requirement
     * "must never fail the invite" is made structural here rather than left
     * depending on the callee keeping its word.
     *
     * ── EVERYTHING to do with the invitation IS INSIDE THE GUARD ──────────
     * (`issueInviteReportingFailure`, shared with the super-admin add.)
     * `issueInvite` mints a token, writes a `membership_invites` row, reads the
     * tenant and inviter names, resolves the join URL and sends the mail — five
     * things that can fail, and every one of them after the membership has
     * committed.
     *
     * The shape to watch for: anything that resolves config through a lazy
     * `import('../config/index.js')` (as the join URL does) must stay inside the
     * `try`. A config failure outside it escapes as a 500 on a request whose
     * membership has already been written — the supervisor is told the invite
     * failed, retries, and gets a 409 from the row the "failed" attempt created. A
     * lie about a durable write is worse than the cosmetic 500 it looks like. A
     * test file that mocks every config-touching module at its top does not see a
     * lazy `import()` inside a function, so this is easy to miss.
     *
     * `sign_in_url: null` is the right degraded value rather than an invention:
     * the response already documents `null` as "`CONSOLE_BASE_URL` is unset", and
     * "could not be resolved" is the same fact from the caller's side.
     *
     * ── What a failure here COSTS ─────────────────────────────────────────
     * The invitee's mail — and for somebody with no account yet that mail is
     * their only route in (neither `/agency/login` nor `/login` has a signup).
     * The recovery is `POST /invites/resend`,
     * which is the reason that route exists rather than being a convenience: the
     * membership is written, the response says `sent: false` with a reason, and a
     * supervisor can re-issue without deleting and re-inviting.
     */
    const { signInUrl, inviteEmail, inviteId } = await issueInviteReportingFailure({
      membershipId: membership.id,
      tenantId: request.tenantId!,
      email,
      role: role as MembershipRole,
      invitedBy: request.user?.id ?? null,
    }, user.id);

    /**
     * The audit row is written AFTER the guard and outside it, so it records
     * what actually happened — including a failed send.
     *
     * `auditLogger.log` is a buffered, non-throwing push, so it cannot itself
     * turn a written membership into a 500; that is why it does not need the
     * guard. Recording the failure rather than skipping the row is the point:
     * "an invitation was issued for this membership and the mail did not leave"
     * is the exact thing a supervisor's support ticket is about, and a row that
     * only exists on success cannot answer it.
     */
    platformAuditLogger.log({
      tenant_id: request.tenantId!,
      ...(membership.account_id ? { account_id: membership.account_id } : {}),
      ...requestAuditActor(request),
      action: 'user.invite_sent',
      resource_type: 'membership_invite',
      // Absent only when issuance threw before the row could be named
      // (`issueInviteReportingFailure` reports `inviteId: null` then): a
      // `resource_id` naming the membership instead would read as a membership
      // change on the audit screen.
      ...(inviteId ? { resource_id: inviteId } : {}),
      details: {
        membership_id: membership.id,
        role,
        ...(extraSeats.length > 0
          ? { seats: [membership, ...extraSeats].map((m) => ({ account_id: m.account_id, role: m.role })) }
          : {}),
        resend: false,
        email_sent: inviteEmail.sent,
        ...(inviteEmail.sent ? {} : { email_reason: inviteEmail.reason }),
      },
      ip_address: request.ip,
    });

    return reply.code(201).send({
      // ADDITIVE ONLY — `membership` and `user` keep their exact shapes and
      // meanings. Existing consumers (including the customer UI's invite modal,
      // which reads `user.email` and the role it sent) are unaffected; a client
      // that ignores the two new keys behaves exactly as it does today.
      membership,
      /** Every seat written, the first included (AX10). */
      memberships: [membership, ...extraSeats],
      /** Accounts asked for whose seat could not be written; absent when every seat was. */
      ...(seatsNotAdded.length > 0 ? { accounts_not_added: seatsNotAdded } : {}),
      user: { id: user.id, email: user.email },
      /**
       * Whether the invitee was actually told. This is the field the customer UI
       * needs before it can stop instructing supervisors to send the link
       * themselves — `sent: false` means keep showing the hand-off panel.
       *
       * `reason` is present only on a failure, and it is not decoration:
       * `not_configured` is an operator's problem and `failed` is the mail
       * provider's. A bare boolean would send both to the same place.
       * (`not_implemented` — "this role has no invitation" — was the third, and no
       * role produces it now that every role has a claim page.)
       */
      invite_email: inviteEmail.sent
        ? { sent: true }
        : { sent: false, reason: inviteEmail.reason },
      /**
       * The link the invitee needs, so the hand-off panel can eventually stop
       * deriving it from `window.location.origin` (the console's `inviteSignInUrl`;
       * see the mailer's docstring for why the duplication is accepted for now).
       * `null` when `CONSOLE_BASE_URL` is unset — the KEY is always present, because
       * a sometimes-absent key is indistinguishable from one a client forgot to
       * read.
       */
      sign_in_url: signInUrl,
      channel: 'email',
    });
  });

  /**
   * PUT /users/:id/role — update role (tenant_admin+)
   */
  app.put<{ Params: { id: string } }>('/:id/role', {
    preHandler: [requirePermission('user.update_role')],
  }, async (request, reply) => {
    const parsed = parseOr400(updateRoleSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const { role } = parsed.data;
    const targetUserId = request.params.id;

    // Find the target's membership
    const memberships = await membershipRepository.findByUserAndTenant(targetUserId, request.tenantId!);

    /**
     * An account-scoped caller may only manage a membership scoped to THEIR
     * OWN account — never a tenant-wide membership (which reaches every
     * account) nor a sibling account's. This MUST filter before
     * `primaryMembership` picks, not after: a target can hold one membership
     * per account (invite's own duplicate check), so a user who is
     * `operator` on account A and `account_admin` on account B has TWO rows
     * here. `primaryMembership` picks by ROLE STRENGTH across all of them —
     * picking the strongest row first and THEN checking it against the
     * caller's scope means A's own admin is refused for a user who plainly
     * has a membership in A, because the B row outranked it and got picked
     * instead. Filtering to the caller's account first, then picking primary
     * among the survivors, is what makes "the row in my account" the actual
     * subject rather than "the target's single strongest row, wherever it is".
     * A tenant-wide caller (`callerAccountId === null`) is unrestricted, so
     * every row is a candidate — unchanged from before this fix.
     */
    const callerAccountId = request.membership?.account_id ?? null;
    const targetMembership = primaryMembership(
      callerAccountId !== null
        ? memberships.filter((m) => m.account_id === callerAccountId)
        : memberships,
    );
    if (!targetMembership) {
      // Covers both "no membership at all" and "none in the caller's own
      // account" — indistinguishable on purpose, same reasoning as
      // `account.routes.ts`'s cross-account 404.
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }

    // `canManageRole` on the NEW role alone is not enough: a tenant_admin
    // assigning `viewer` passes that check while the target is a tenant_owner.
    // Require the caller to outrank the CURRENT role too (co-owners allowed;
    // last-owner is refused below).
    // Fails closed without a membership rather than relying on
    // `requirePermission` having run first.
    if (!request.membership || !canManageExistingRole(request.membership.role, targetMembership.role)) {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'Cannot manage a user with a role equal to or above your own',
      });
    }

    // Can only assign roles below own level
    // Fails closed without a membership rather than relying on
    // `requirePermission` having run first.
    if (!request.membership || !canManageRole(request.membership.role, role as MembershipRole)) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Cannot assign a role equal to or above your own' });
    }

    // `role` cannot be `tenant_owner` (the schema forbids assigning it), so any
    // PUT against an owner membership is a demotion — and a demotion that
    // leaves zero owners cannot be undone through this API. The last-owner
    // check therefore happens inside the write's transaction, not here: read
    // the count then write and two concurrent demotions both see two owners.
    // The role read above is re-asserted there too, so a promotion racing this
    // request cannot land on a stale `canManageExistingRole` verdict.
    // SEC27: the change's audit row is written in its own transaction, so a role change is never
    // without its row (a buffered row is lost with the process) nor a row without its change.
    const result = await membershipRepository.updateRoleGuardingLastOwner(
      targetMembership.id,
      request.tenantId!,
      targetMembership.role,
      role as MembershipRole,
      async (client, before, after) => {
        await auditRepository.insertBatch([{
          tenant_id: request.tenantId!,
          ...(before.account_id ? { account_id: before.account_id } : {}),
          ...requestAuditActor(request),
          action: 'user.role_changed',
          resource_type: 'membership',
          resource_id: targetUserId,
          details: {
            user_id: targetUserId,
            membership_id: before.id,
            from: before.role,
            to: after.role,
            account_id: before.account_id,
          },
          ip_address: request.ip,
        } satisfies PlatformCreateAuditLogInput], client);
      },
    );
    if (!result.ok) {
      if (result.reason === 'last_owner') {
        return reply.code(400).send({ error: 'Bad Request', message: 'Cannot demote the last organisation owner' });
      }
      if (result.reason === 'role_changed') {
        return reply.code(409).send({
          error: 'Conflict',
          message: 'This member\u2019s role changed while the request was in flight. Reload and try again.',
        });
      }
      if (result.reason === 'email_required') {
        return reply.code(409).send({ error: 'Conflict', code: ROLE_NEEDS_EMAIL, message: ROLE_NEEDS_EMAIL_MESSAGE });
      }
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }

    // Q5 (Manas, 2026-10-09): a role change can REDUCE access, so the cache delete is
    // retried and its failure answered 503 — but only after every other effect below, because
    // the retry must be able to finish the job: re-sent, this route re-applies the same role
    // (the guard reads the now-current role), deletes the key again, and has nothing left to
    // close (the staffing step keys on the demotion, which has already happened).
    // The subscribers are told too (live call listening, LS10: their open listens re-checked now).
    const membershipCacheCleared = await membershipRevoked(request.tenantId!, targetUserId);

    /**
     * A demotion out of `agent` closes their agency staffing — last, and unable to
     * fail this request.
     *
     * ── Ordering, and why it is this way round ─────────────────────────────
     * The role write is the authoritative change and the cache `del` is what makes
     * it take effect across instances at once (see the header of
     * `cache/local-cache.ts` — that broadcast is why `PUT /:id/role` deletes the key at all).
     * Staffing is neither: closing a row revokes nothing. So the order is
     * authoritative write → invalidation → tidy-up, and a failure in the tidy-up
     * leaves a stale navigation entry rather than a stale permission.
     *
     * ── The two reads it decides from ─────────────────────────────────────
     * `targetMembership.role` is the role that was actually replaced —
     * re-asserted inside `updateRoleGuardingLastOwner`'s transaction, so this is
     * not a stale value racing a concurrent promotion.
     *
     * The second condition is the one worth spelling out: a user may hold SEVERAL
     * memberships in one tenant (one per account, plus possibly a tenant-level
     * one), and this route changes exactly one of them. `agent` is the lowest rung
     * of the hierarchy, so `primaryMembership` picking an `agent` row means every
     * membership they hold here is `agent` — but demoting one still leaves the
     * others, and those still make them an agent in this tenant. Closing staffing
     * then would take a working agent off their campaigns. The surviving
     * memberships are read from the list already in hand, so this costs no query;
     * it is a decision about staffing rather than about access, which is why a
     * sibling membership racing this request is acceptable here and would not be
     * on a permission check.
     */
    const stillAgentElsewhere = memberships.some(
      (m) => m.id !== targetMembership.id && m.role === 'agent',
    );
    if (isDemotionFromAgent(targetMembership.role, role as MembershipRole) && !stillAgentElsewhere) {
      await closeAgencyStaffing(request, targetUserId, 'role_changed_from_agent');
    }

    if (!membershipCacheCleared) return sendRevocationCacheUnavailable(request, reply);
    return reply.send({ membership: result.value });
  });

  /**
   * DELETE /users/:id/membership — remove a person (SEC25, SEC26, SEC28).
   *
   * ── Which seats ─────────────────────────────────────────────────────────────
   * A person can hold several seats here: an organisation-wide one and one per account (invite's
   * duplicate check is per account). The console promises an organisation admin that the person
   * "will lose access to this organisation", so:
   *  - **an organisation-wide caller** (`account_id` null) revokes EVERY active seat the person
   *    holds in the organisation, in one transaction. The caller must be able to manage each one
   *    (`canManageExistingRole`): if any seat is at or above the caller's role, nothing is removed
   *    and the answer is 403, as Change role answers it;
   *  - **an account-scoped caller** revokes the person's seat in the caller's own account only,
   *    as before; their seats elsewhere are not the caller's to see or take. The console says
   *    exactly that ("They will lose access to this account").
   * Before SEC25 one seat was picked (the strongest) and any other survived, so a person "removed"
   * by an organisation admin could keep working through an account seat.
   *
   * ── One transaction ─────────────────────────────────────────────────────────
   * `revokeSeatsGuardingLastOwner` locks the tenant's owner rows and the seats, re-checks the roles
   * the route judged (409 when one moved meanwhile), refuses to leave no owner (400), revokes the
   * seats, writes one audit row per seat (`user.membership_removed`, SEC27) and, when the person is
   * left with no seat in any organisation, revokes their sign-ins (`users.sessions_revoked_at`,
   * SEC21): all or nothing.
   *
   * ── Then, outside it ────────────────────────────────────────────────────────
   * The cached membership is dropped with retries and the membership-change subscribers told
   * (`membershipRevoked`): live listens are re-checked (LS10) and the person's live agent session
   * in this organisation is ended (SEC29: their station closed once any live call has finished);
   * the cached user row is dropped too when their sign-ins were revoked; then their staffing is
   * closed (never fails the request).
   *
   * ── A cache that cannot be cleared answers 503 (SEC28, finding F32) ─────────
   * As Change role answers it (Q5): a 2xx while the cached membership still grants access for up
   * to 30 minutes would tell the admin the person was out when they were not. Unlike before, the
   * retry can finish the job: re-sent, a removal whose seats are already revoked (in the caller's
   * reach, manageable by the caller) drops the caches again and answers 200 `already_removed`
   * rather than 404.
   */
  app.delete<{ Params: { id: string } }>('/:id/membership', {
    preHandler: [requirePermission('user.remove')],
  }, async (request, reply) => {
    const targetUserId = request.params.id;
    // A non-uuid id would reach a `uuid` cast as 22P02 (a masked 500): not found, at the edge.
    if (!isUuid(targetUserId)) {
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }

    // Prevent removing yourself
    if (request.user && request.user.id === targetUserId) {
      return reply.code(400).send({ error: 'Bad Request', message: 'Cannot remove yourself' });
    }
    // Fails closed without a membership rather than relying on `requirePermission` having run first.
    if (!request.membership) {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'Cannot manage a user with a role equal to or above your own',
      });
    }
    const caller = request.membership;
    const callerAccountId = caller.account_id ?? null;
    const inReach = (m: MembershipRecord): boolean => callerAccountId === null || m.account_id === callerAccountId;

    // Paused seats too (docs/mobile-number-sign-in.md MN12): they could be turned back on.
    const targets = (await membershipRepository.findByUserAndTenant(targetUserId, request.tenantId!, { includePaused: true }))
      .filter(inReach);
    if (targets.length === 0) return removeAgain(request, reply, targetUserId, inReach);

    // The caller must outrank EVERY seat removed (co-owners allowed; last owner refused below).
    // Without it a tenant_admin could revoke a co-owner or a peer admin through a weaker seat.
    if (targets.some((m) => !canManageExistingRole(caller.role, m.role))) {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'Cannot manage a user with a role equal to or above your own',
      });
    }

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(
      request.tenantId!,
      targetUserId,
      targets.map((m) => ({ id: m.id, role: m.role })),
      async (client, removed) => {
        await auditRepository.insertBatch(removed.map((m) => ({
          tenant_id: request.tenantId!,
          ...(m.account_id ? { account_id: m.account_id } : {}),
          ...requestAuditActor(request),
          action: 'user.membership_removed',
          resource_type: 'membership',
          resource_id: targetUserId,
          details: {
            user_id: targetUserId,
            membership_id: m.id,
            role: m.role,
            account_id: m.account_id,
          },
          ip_address: request.ip,
        } satisfies PlatformCreateAuditLogInput)), client);
      },
    );
    if (!result.ok) {
      if (result.reason === 'last_owner') {
        return reply.code(400).send({ error: 'Bad Request', message: 'Cannot remove the last organisation owner' });
      }
      if (result.reason === 'role_changed') {
        return reply.code(409).send({
          error: 'Conflict',
          message: 'This member\u2019s role changed while the request was in flight. Reload and try again.',
        });
      }
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }

    const { sessionsRevoked } = result.value;
    if (sessionsRevoked) {
      log.info({ userId: targetUserId, tenantId: request.tenantId }, 'Removed from their last seat: sign-ins revoked (SEC21)');
    }
    const cachesCleared = await clearRevokedAccess(request.tenantId!, targetUserId, sessionsRevoked?.firebase_uid);

    /**
     * Close their agency staffing — last, and unable to fail this request.
     *
     * The membership removal is the authoritative change and it has already committed; the cache
     * drop is what makes it take effect at once. Staffing is not access: a closed row revokes
     * nothing (see `closeAgencyStaffing`), so it goes last and its failure is swallowed there.
     * Unconditional (no `agent`-role predicate): a removal takes away `agency.station.connect` in
     * the seats removed, whatever the role, and supervisors and admins can be staffed too. An
     * account-scoped removal of someone who keeps a seat elsewhere still closes their staffing,
     * which is the safe direction: a supervisor can restaff in one click.
     */
    await closeAgencyStaffing(request, targetUserId, 'membership_removed');

    if (!cachesCleared) return sendRevocationCacheUnavailable(request, reply);
    return reply.send({ message: 'Membership removed', removed: result.value.removed.length });
  });

  /**
   * POST /users/:id/sign-out-everywhere — an admin signs a person they manage out of every device
   * (SEC22): every sign-in that began until now is refused (`session_revoked`), in every organisation
   * (a sign-in is the person's, not the organisation's). The person keeps their seats and signs in
   * again. Remove's permission and reach: the caller holds `user.remove`, sees at least one active
   * seat of the person (account-scoped callers: in their own account) and outranks every one of
   * them. And, because the sign-out reaches every organisation, the person holds no seat the caller
   * does not manage (SEC22a): none in another organisation, none (account-scoped callers) in another
   * account of this one. Otherwise 403 `seats_outside_reach`: an admin of one organisation cannot
   * keep the owner of another signed out of it. The person can sign themselves out.
   *
   * Allowed on an organisation on hold (`write-allow-list.ts`): it takes access away and writes no
   * organisation data, as a departing employee's sign-in must be endable whatever the account's
   * standing. A cache that cannot be cleared answers 503; re-sending records a later instant and
   * drops it again.
   */
  app.post<{ Params: { id: string } }>('/:id/sign-out-everywhere', {
    preHandler: [requirePermission('user.remove')],
  }, async (request, reply) => {
    const targetUserId = request.params.id;
    if (!isUuid(targetUserId)) {
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }
    if (!request.membership) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Cannot manage a user with a role equal to or above your own' });
    }
    const caller = request.membership;
    const callerAccountId = caller.account_id ?? null;
    const seats = (await membershipRepository.findByUserAndTenant(targetUserId, request.tenantId!))
      .filter((m) => callerAccountId === null || m.account_id === callerAccountId);
    if (seats.length === 0) {
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }
    // Yourself included: the self-service route is `POST /auth/sign-out-everywhere`, and an admin
    // cannot manage their own role (their seat is not below itself).
    if (request.user?.id === targetUserId || seats.some((m) => !canManageExistingRole(caller.role, m.role))) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Cannot manage a user with a role equal to or above your own' });
    }
    // The reach check (SEC22a), the revocation and its audit row in one transaction (SEC34, SEC104):
    // both or neither. Filed in the caller's organisation, which the row names again with the
    // caller's account.
    const revoked = await withTransaction(async (client) => {
      if (await membershipRepository.hasActiveSeatOutside(targetUserId, request.tenantId!, callerAccountId, client)) {
        return 'outside_reach' as const;
      }
      const row = await userRepository.revokeSessions(targetUserId, client);
      if (!row) return null;
      await platformAuditLogger.logInTransaction(client, {
        tenant_id: request.tenantId!,
        ...requestAuditActor(request),
        action: 'user.signed_out_everywhere',
        resource_type: 'membership',
        resource_id: targetUserId,
        details: {
          user_id: targetUserId,
          signed_out_at: new Date(row.sessions_revoked_at).toISOString(),
          actor_tenant_id: request.tenantId!,
          actor_account_id: callerAccountId,
        },
        ip_address: request.ip,
      });
      return row;
    }, { pool: getPool() });
    if (revoked === 'outside_reach') {
      return reply.code(403).send({
        error: 'Forbidden',
        code: SIGN_OUT_SEATS_OUTSIDE_REACH,
        message: 'This person also works in an organisation or account that you do not manage, so you cannot sign them out of all devices. They can sign themselves out of all devices from their profile menu.',
      });
    }
    if (!revoked) {
      return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
    }
    // Their open stations and listens end too (SEC34): a socket is not a request the session check sees.
    await signInsRevoked(targetUserId);
    const cleared = await invalidateUserCacheForRevocation(revoked.id, revoked.firebase_uid);
    if (!cleared) return sendRevocationCacheUnavailable(request, reply);
    const body: SignOutEverywhereResponse = { signed_out_at: new Date(revoked.sessions_revoked_at).toISOString() };
    return reply.send(body);
  });
}

/**
 * Drop what still grants a removed person access from the caches (SEC28): the cached membership
 * (retried, `membershipRevoked`, which also tells the subscribers: listens re-checked, the agent
 * session ended, SEC29) and, when their sign-ins were revoked, the cached user row (retried).
 * True when both were cleared.
 */
async function clearRevokedAccess(tenantId: string, userId: string, firebaseUid: string | undefined): Promise<boolean> {
  const membershipCleared = await membershipRevoked(tenantId, userId);
  const userCleared = firebaseUid === undefined ? true : await invalidateUserCacheForRevocation(userId, firebaseUid);
  return membershipCleared && userCleared;
}

/**
 * A removal re-sent after a 503 (SEC28): the person holds no active seat in the caller's reach.
 * When they held one (revoked now) that the caller could manage, the caches are dropped again and
 * the answer is 200 with `already_removed`, so the admin's retry finishes what the first request
 * could not; otherwise 404, as before. Nothing is written.
 */
async function removeAgain(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
  targetUserId: string,
  inReach: (m: MembershipRecord) => boolean,
): Promise<FastifyReply> {
  const caller = request.membership!;
  const revoked = (await membershipRepository.findAnyByUserAndTenant(targetUserId, request.tenantId!))
    .filter((m) => m.status === 'revoked' && inReach(m));
  if (revoked.length === 0 || revoked.some((m) => !canManageExistingRole(caller.role, m.role))) {
    return reply.code(404).send({ error: 'Not Found', message: 'User membership not found' });
  }
  // The user row is dropped too, whatever it holds: a cached copy from before a revocation of their
  // sign-ins would carry none.
  const user = await userRepository.findById(targetUserId);
  const cleared = await clearRevokedAccess(request.tenantId!, targetUserId, user?.firebase_uid);
  if (!cleared) return sendRevocationCacheUnavailable(request, reply);
  return reply.send({ message: 'Membership removed', removed: 0, already_removed: true });
}
