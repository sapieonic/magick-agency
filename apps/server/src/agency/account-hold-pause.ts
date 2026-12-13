import { createChildLogger } from '@magick-agency/observability';
import { agencyCampaignRepository } from '../db/repositories/agency.repository.js';
import { auditLogger } from '../audit/audit-logger.js';
import { getTenantAccessGate } from '../seams/tenant-access-gate.js';

const log = createChildLogger({ component: 'agency-account-hold-pause' });

/**
 * ─── PAUSE A CAMPAIGN WHOSE TENANT'S ACCOUNT IS ON HOLD ────────────────────
 *
 * docs/tenant-access.md TA7: when a super admin puts an organisation's account on hold, every
 * `running` campaign of the tenant is paused with `pause_reason = 'account_on_hold'`. A
 * `stopping` campaign drains as normal; restore resumes nothing.
 *
 * Two callers:
 *  - the hold hook (`setTenantHoldHook(pauseCampaignsForAccountHold)`, registered by
 *    `startAgency`), which the tenant access service calls once, on active → on hold, after the
 *    hold is applied (so the automation gate already reads "on hold" and no `campaign.paused`
 *    rule runs, TA10);
 *  - the pacing reconciler (`pacing-engine.ts` `superviseInner`), the backstop: a campaign found
 *    `running` for a held tenant (the hook failed, another host resumed it inside the refresh
 *    window) is paused within one supervise pass (TA8).
 *
 * Each pause first re-reads the gate (an in-memory read): a restore this process has already
 * applied stops the walk without a query. The gate alone is not enough: a restore can commit
 * between that read and the UPDATE (the hook still walking, a reconciler pass that read the
 * cache first), and a supervisor can resume straight after it. So the UPDATE itself requires
 * the hold: `pauseForAccountHold` matches only a `running` campaign whose tenant still has its
 * `tenant_access` row, in the same statement. A restore that has committed is never overwritten,
 * and no campaign of an active tenant is left `account_on_hold` by this walk.
 *
 * Written like the carrier account pause (`carrier-account-pause.ts`): the row
 * (`pauseForAccountHold`, running campaigns of a held tenant only, so a second caller racing the
 * first writes nothing), a WARN line, and an `agency_campaign.auto_paused` audit row whose
 * `reason` says why.
 * The agents are told by the pacing tick, which announces any pause it did not make from
 * `pause_reason` (`campaignChangeReasonFor`: `auto_paused`).
 *
 * Never throws.
 */

/** Pause one campaign of a held tenant. Answers whether this call paused it. */
export async function pauseCampaignForAccountHold(campaignId: string, tenantId: string): Promise<boolean> {
  try {
    // A restore this process has applied (the hook still walking the list): nothing more is
    // paused for the hold. One that committed but is not applied here yet is caught by the
    // UPDATE, which requires the hold row in the same statement.
    if (!getTenantAccessGate().refusesOutbound(tenantId)) return false;
    const paused = await agencyCampaignRepository.pauseForAccountHold(campaignId);
    if (!paused) return false;
    log.warn({ campaignId, tenantId, accountId: paused.account_id }, 'campaign auto-paused: account on hold');
    auditLogger.log({
      tenantId: paused.tenant_id,
      accountId: paused.account_id,
      eventType: 'agency_campaign.auto_paused',
      eventCategory: 'call',
      severity: 'warn',
      actor: 'system:tenant-access',
      eventData: { campaign_id: campaignId, reason: 'account_on_hold', tenant_id: tenantId },
    });
    return true;
  } catch (err) {
    log.error({ err, campaignId, tenantId }, 'Failed to auto-pause a campaign for an account hold');
    return false;
  }
}

/**
 * Pause every running campaign of a tenant whose account just went on hold (the hold hook).
 * Answers the ids this call paused, in the order listed. Never throws: a failed listing answers
 * none, and the pacing reconciler pauses what this missed.
 */
export async function pauseCampaignsForAccountHold(tenantId: string): Promise<string[]> {
  let ids: string[];
  try {
    ids = await agencyCampaignRepository.listRunningIdsForTenant(tenantId);
  } catch (err) {
    log.error({ err, tenantId }, 'Could not list running campaigns for an account hold; the pacing reconciler will pause them');
    return [];
  }
  const paused: string[] = [];
  for (const id of ids) {
    if (await pauseCampaignForAccountHold(id, tenantId)) paused.push(id);
  }
  return paused;
}
