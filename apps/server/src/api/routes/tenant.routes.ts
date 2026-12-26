import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { hasPermission } from '@magick-agency/contracts/rbac';
import { personLabel } from '@magick-agency/domain/sign-in-number';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { deriveMembershipInviteState } from '../../invites/membership-invite-state.js';

export async function tenantRoutes(app: FastifyInstance): Promise<void> {
  // All routes require session auth
  app.addHook('preHandler', sessionMiddleware);

  /*
   * No `GET /tenants` (the session payload already carries `tenants`) and no
   * `PUT /tenants/:id`: `tenant.update` is not in the contract (decision Q3 (e)).
   * Super-admins edit tenants.
   */

  /**
   * GET /tenants/:id/members — list tenant members
   *
   * The path names a tenant, and the proven `request.tenantId` is the
   * authority: `findByTenantId(params.id)` alone would return every membership
   * in B (emails, display names) to a `viewer` of A who named B in the URL.
   * Scoped to the proven `request.tenantId`; mismatch is 404, not 403.
   *
   * Each item is the membership row, a nested `user` (or `null`), and
   * `invite_state` — `'active' | 'pending'`: whether that person has completed
   * Firebase sign-in at all, read off `users.firebase_uid`.
   *
   * ── Account scope is a second axis ──────────────────────────────────────
   * `tenant.read` floors at `viewer`, and `requirePermission` proves the
   * caller's ROLE without looking at which ACCOUNT their membership is scoped
   * to — so without a second check an account-scoped viewer of account A would
   * be handed every active member of the tenant: sibling accounts' emails,
   * display names, roles and `account_id`s. The roster is confined to the
   * caller's own account, read from `request.membership.account_id` — never
   * `request.accountId` / `X-Account-Id`, which is an unauthenticated, optional
   * header an account-scoped caller can simply omit. Tenant-wide members
   * (`account_id IS NULL`) are left out for such a caller too (see
   * `findByTenantIdWithUser`). A tenant-wide membership (`account_id` null)
   * still sees the whole roster. A caller with no membership at all never
   * reaches this handler — `requirePermission` 403s it first.
   *
   * ── Paused seats only when asked for ────────────────────────────────────
   * `?include=paused` adds the seats paused because their person stopped using their mobile number
   * (docs/mobile-number-sign-in.md MN12), for the Team page. Every other reader of this list picks
   * people to work with, and a paused one cannot sign in.
   */
  app.get<{ Params: { id: string }; Querystring: { include?: unknown } }>('/:id/members', {
    preHandler: [tenantContextMiddleware, requirePermission('tenant.read')],
  }, async (request, reply) => {
    if (request.params.id !== request.tenantId) {
      return reply.code(404).send({ error: 'Not Found', message: 'Organisation not found' });
    }

    /**
     * One query, not N+1.
     *
     * The `LEFT JOIN` inside `findByTenantIdWithUser` replaces a round trip
     * per member on a page a supervisor opens to see their whole floor, and
     * preserves this route's `status = 'active'` filter and `created_at DESC`
     * ordering. `invite_state` needs no further I/O: it is read off the joined
     * `users` row.
     */
    const callerAccountId = request.membership?.account_id ?? undefined;
    const rows = await membershipRepository.findByTenantIdWithUser(
      request.tenantId!,
      callerAccountId,
      { includePaused: request.query.include === 'paused' },
    );

    // MN11: the whole number is for those who manage the team. Others get what to call the person.
    const managesPeople = request.membership !== undefined && hasPermission(request.membership.role, 'user.invite');

    // `resumed_at` (MN13), `phone_invite_id` (MN6) and `invited_name` (MN19, already in the user's name
    // below) are the server's own bookkeeping and stay here;
    // `paused_at` is a paused seat's.
    const members = rows.map(({ membership: { resumed_at: _resumedAt, phone_invite_id: _inviteId, invited_name: _invitedName, paused_at, ...membership }, user }) => ({
      ...membership,
      ...(membership.status === 'inactive' ? { paused_at } : {}),
      /**
       * The five user fields this route serves, named one by one.
       *
       * NOT a spread of `user`, which also carries `firebase_uid` for the
       * derivation below. That column holds `pending_<uuid>` for an invitee who
       * has never signed in, and neither it nor a real uid may reach the
       * browser — naming the fields is what makes that structural instead of a
       * rule somebody has to remember.
       */
      user: user
        ? {
          id: user.id,
          email: user.email,
          phone_e164: managesPeople ? user.phone_e164 : null,
          display_name: managesPeople || user.email !== null ? user.display_name : personLabel(user),
          avatar_url: user.avatar_url,
        }
        : null,
      /**
       * `invite_state`.
       *
       * Two values — a supervisor's question is "has this person turned up
       * yet", and their next action is the same for every way the answer is
       * no. One rule for every role, applied here rather than in SQL so it
       * stays a pure function that can be tested without this route; the
       * argument for that rule is on `deriveMembershipInviteState`.
       */
      invite_state: deriveMembershipInviteState({
        firebaseUid: user?.firebase_uid ?? null,
      }),
    }));

    return reply.send({ members });
  });
}
