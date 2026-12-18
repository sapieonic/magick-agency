import type { FastifyRequest } from 'fastify';
import { agencyCampaignAgentRepository } from '@magick-agency/db/repositories/agency-campaign-agent.repository';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { returnContactsOnUnstaff } from '../../../agency/assignment/unstaff.js';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'user-routes' });

/**
 * Why an offboarding closes someone's agency staffing, and why it may fail.
 *
 * ── The leak ───────────────────────────────────────────────────────────────
 * Removing a membership and dropping a cache key does not touch
 * `agency_campaign_agents`, and nothing else calls a bulk unassign, so without
 * this a departed agent would stay on every supervisor's staffing list forever,
 * still resolving to a name and an email through
 * `GET /proxy/agency/campaigns/:id/agents` (which reads `users`, a table the
 * membership removal does not touch either). A role change away from `agent`
 * would leave the same residue.
 *
 * ── Closing a staffing row REVOKES NOTHING, which is what makes this safe to do
 *    automatically ─────────────────────────────────────────────────────────
 * Staffing is not authorization. The module header of
 * `proxy-agency-staffing.routes.ts` says so at length: whether a station join is
 * allowed at all is `agency.station.connect`'s, and the membership change is what
 * takes that away. A row here decides where an agent is SENT by default and narrows
 * which campaigns they may START a session on (`not_staffed`); it grants nothing, so
 * closing it takes nothing away. So this is tidying a staffing list on a
 * decision somebody already made, not an access change of its own, and it needs no
 * confirmation and no separate permission.
 *
 * Read the other way, that is also why the failure is survivable: a stale staffing
 * row cannot let anybody dial anything.
 *
 * ── Never throws ───────────────────────────────────────────────────────────
 * Every caller has already made the authoritative change. See the ordering
 * comments at each call site.
 */
export async function closeAgencyStaffing(
  request: FastifyRequest,
  targetUserId: string,
  reason: 'membership_removed' | 'role_changed_from_agent',
  /**
   * An access change (AX9): the campaigns of these accounts (by the CAMPAIGN's account, so a
   * row made by an organisation-wide member, NULL account, is closed too), or `null` for every
   * campaign in the organisation. Absent: the caller's reach, as below.
   */
  accountIds?: readonly string[] | null,
): Promise<void> {
  try {
    /**
     * Scoped to the CALLER's account when they are account-scoped, so the side
     * effect of an offboarding cannot reach further than the offboarding itself
     * was allowed to. `PUT /:id/role` and `DELETE /:id/membership` already confine
     * WHICH membership an account-scoped caller may change (filter-then-pick on
     * `request.membership.account_id`, above); without this, the confinement was
     * undermined by its own tidy-up — an account_admin scoped to account A could
     * remove a user from A and, as a side effect nobody asked for, close that
     * user's staffing on every campaign in sibling accounts B and C too. A
     * tenant-wide caller (`callerAccountId === null`) is unrestricted, exactly as
     * before this fix.
     */
    const callerAccountId = request.membership?.account_id ?? null;
    const closed = accountIds === null
      ? await agencyCampaignAgentRepository.closeAllForUser(request.tenantId!, targetUserId)
      : accountIds !== undefined
      ? await agencyCampaignAgentRepository.closeForUserOnAccountsCampaigns(request.tenantId!, targetUserId, accountIds)
      : callerAccountId !== null
        ? await agencyCampaignAgentRepository.closeAllForUser(
          request.tenantId!,
          targetUserId,
          callerAccountId,
        )
        : await agencyCampaignAgentRepository.closeAllForUser(
          request.tenantId!,
          targetUserId,
        );
    if (closed.length === 0) return;

    log.info(
      {
        tenantId: request.tenantId,
        targetUserId,
        actingUserId: request.user?.id,
        closed: closed.length,
        reason,
      },
      'Closed agency campaign staffing on offboarding',
    );

    for (const row of closed) {
      /**
       * The SAME action a supervisor's manual unassign writes
       * (`agency_campaign_agent.unassigned`), one row per closed assignment, so a
       * staffing change has one shape in the trail however it was caused — and so
       * the merged campaign activity view (`agency-activity.ts`) picks these up
       * with no new vocabulary entry and no client change.
       *
       * `reason` in `details` is what distinguishes them. Without it a supervisor
       * reading the trail sees their whole roster quietly unstaffed by an admin
       * who was, as far as that screen could say, editing staffing — when in fact
       * somebody left the workspace. The trail has to explain WHY staffing changed
       * or it invites exactly the wrong conclusion.
       *
       * `resource_id` is the ASSIGNMENT id, not the campaign id — the mistake
       * `unassign`'s docstring records, and the reason `closeAllForUser` returns
       * rows rather than a count. `user_id` is the ACTOR (who offboarded them),
       * matching every other audit row on this feature; the person unstaffed is in
       * `details`.
       *
       * ── `account_id` is the ASSIGNMENT's, not the actor's ─────────────────
       * A tenant-wide caller's close reaches assignments across EVERY account in
       * the tenant (an account-scoped caller's close is narrowed above, but the
       * closed row's OWN account is still what gets stamped, never the caller's),
       * and `GET /audit-log` is account-scoped: `auditAccountScope` confines an
       * account-scoped membership to rows stamped with its own account. Stamping
       * `request.accountId` put a whole tenant's worth of rows under whichever
       * account the offboarding admin happened to have selected, so the
       * `account_admin` whose roster had just changed saw nothing — and this route
       * floors at `tenant_admin`, for whom omitting `X-Account-Id` is entirely
       * legal, in which case every row was account-less and no account-scoped
       * admin saw any of it. The account travels back with each closed row so the
       * trail lands where the change actually happened.
       *
       * A NULL is left NULL rather than back-filled from the actor. The column
       * records the account context the assignment was MADE in and a tenant-level
       * member writes NULL, so there is no account to file such a row under —
       * inventing one would be the same wrong answer this fixes, one row at a time.
       */
      platformAuditLogger.log({
        tenant_id: request.tenantId!,
        ...(row.account_id ? { account_id: row.account_id } : {}),
        ...requestAuditActor(request),
        action: 'agency_campaign_agent.unassigned',
        resource_type: 'agency_campaign_agent',
        resource_id: row.id,
        campaign_id: row.campaign_id,
        details: { campaign_id: row.campaign_id, user_id: targetUserId, reason },
      });
    }

    // CA6: their open contacts on those campaigns follow each campaign's `on_unstaff`, in one
    // statement over every campaign closed above (so the same tenant/account scope). The
    // history rows' actor is NULL (a membership change, not a supervisor's move); the audit
    // rows name the admin. Never throws.
    await returnContactsOnUnstaff({
      tenantId: request.tenantId!,
      userId: targetUserId,
      campaignIds: closed.map((r) => r.campaign_id),
      eventActorUserId: null,
      actor: requestAuditActor(request),
      cause: reason,
    });
  } catch (err) {
    // Logged at ERROR — it is a real fault and leaves rows to clean up — but
    // swallowed, because the caller's authoritative change has already committed
    // and re-raising would report a failure for work that succeeded.
    log.error(
      {
        tenantId: request.tenantId,
        targetUserId,
        reason,
        err: err instanceof Error ? err.message : String(err),
      },
      'Could not close agency campaign staffing after an offboarding; membership change stands',
    );
  }
}
