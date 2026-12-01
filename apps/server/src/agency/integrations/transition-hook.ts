/**
 * The automation hook at a campaign's status change (`docs/integrations.md` §9, rulings
 * MV130–MV135): what the campaign repository calls, inside the transaction that moves the status,
 * to enqueue the runs of the campaign's `campaign.paused`, `campaign.stopped` and
 * `campaign.completed` rules (`enqueueRunsForTransition`). The outcome hook's two halves
 * (`outcome-hook.ts`, MV42–MV47), for a transition:
 *
 *  - {@link transitionGateFor}, BEFORE the status change's transaction: false at once, with no flag
 *    read, when none of the campaign's rules (as the repository's read before the change found them)
 *    could fire on reaching that status (`rulesMayFireOnTransition`); else the
 *    `agency_automations_enabled` flag, failing open (MV47: the worker reads it again before any
 *    send and cancels the run when it is off).
 *  - {@link enqueueTransitionRuns}, inside the transaction, after the status change landed: the
 *    enqueue between `SAVEPOINT` and `RELEASE`, keyed on the transition's own instant as the row
 *    just written records it (MV131), carrying the row's pause reason (MV132). When it throws the
 *    transaction rolls back to the savepoint, the failure is logged and counted
 *    (`agency_action_run_hook_failures_total{site}`) and the status change commits without its
 *    runs: a supervisor's Pause or Stop, the guardrail's pause, the leader's completion is never
 *    refused for an automation.
 *
 * Registered with the campaign repository at boot ({@link campaignTransitionHook}, set by
 * `bootstrap/agency.ts`'s `startAgency`): the repository holds a slot, not an import, so its module
 * graph does not take in the enqueue's (which reads the repository barrel back).
 */
import { createChildLogger } from '@magick-agency/observability';
import { trackActionRunHookFailure, type ActionRunHookSite } from '@magick-agency/observability/metrics/agency';
import { rulesMayFireOnTransition } from '@magick-agency/domain/automation-rules';
import type { PoolClient } from 'pg';
import { safeEmit } from '../../utils/safe-emit.js';
import { enqueueRunsForTransition, underSavepoint, type ActionRunEnqueueSummary, type AutomationTransitionStatus } from './action-run-enqueue.js';
import { readAutomationGate } from './outcome-hook.js';
import type { CampaignTransitionHook } from '../../db/repositories/agency/campaign.repository.js';
import type { ActionRunCampaignFacts } from '../../db/repositories/agency.repository.js';

const log = createChildLogger({ component: 'agency-automation-transition-hook' });

/** The statuses whose arrival fires a campaign trigger (MV130), and their hook sites. */
const TRANSITION_SITE: Record<AutomationTransitionStatus, ActionRunHookSite> = {
  paused: 'campaign_paused',
  stopped: 'campaign_stopped',
  completed: 'campaign_completed',
};

/** Whether reaching `status` fires a campaign trigger: `paused`, `stopped`, `completed` (never `stopping`, MV133). */
export function isAutomationTransition(status: string): status is AutomationTransitionStatus {
  return Object.hasOwn(TRANSITION_SITE, status);
}

/**
 * Whether the status change runs the hook (module note): false with no flag read when no enabled
 * rule of the campaign's is `campaign.<status>`; else the flag for its tenant and account, failing
 * open. Never throws.
 */
export async function transitionGateFor(
  campaign: { tenant_id: string; account_id: string | null; automation_rules?: unknown } | null | undefined,
  status: AutomationTransitionStatus,
): Promise<boolean> {
  if (!campaign || campaign.account_id === null || !rulesMayFireOnTransition(campaign.automation_rules, status)) return false;
  return readAutomationGate(campaign.tenant_id, campaign.account_id, 'campaign_transition');
}

/** The read of the campaign's rules before a change failed: logged; the hook runs anyway (fail open, MV130). */
export function noteTransitionGateReadFailed(err: unknown, campaignId: string, status: AutomationTransitionStatus): void {
  log.warn({ err, campaignId, status }, "Could not read the campaign's automation rules before a transition; enqueuing anyway (the enqueue reads them again, and the worker checks the flag before any send)");
}

/**
 * The hook the campaign repository asks at every status change (MV130), registered at boot
 * (`setCampaignTransitionHook`). The gate: a status that fires no trigger, none; the rules' read
 * failed, the hook runs (fail open, logged); else {@link transitionGateFor}. A gate that throws is
 * logged and counted on the transition's site, and the change goes ahead without its runs.
 */
export const campaignTransitionHook: CampaignTransitionHook = {
  fires: isAutomationTransition,
  async gate(id, to, campaign, readFailed) {
    if (!isAutomationTransition(to)) return false;
    if (readFailed !== undefined) {
      noteTransitionGateReadFailed(readFailed, id, to);
      return true;
    }
    return transitionGateFor(campaign, to);
  },
  enqueue: (client, row, to) => (isAutomationTransition(to) ? enqueueTransitionRuns(client, row, to) : Promise.resolve(null)),
  failed(err, id, to) {
    log.error({ err, campaignId: id, status: to }, 'The automation hook could not be gated at a campaign transition; the transition goes ahead without its runs');
    if (isAutomationTransition(to)) safeEmit('agency-automation-transition-hook', () => trackActionRunHookFailure(TRANSITION_SITE[to]));
  },
};

/** The row the status change just wrote, as the hook reads it. */
export interface TransitionedCampaignRow {
  id: string;
  paused_at?: Date | string | null;
  ended_at?: Date | string | null;
  pause_reason?: string | null;
  /** The campaign's own columns, as the change's `RETURNING *` holds them: the enqueue's facts, no second read. */
  tenant_id?: string | null;
  account_id?: string | null;
  name?: string | null;
  automation_rules?: unknown;
}

/** The enqueue's campaign facts from the row the change wrote, or undefined (the enqueue then reads them). */
function factsOfRow(row: TransitionedCampaignRow): ActionRunCampaignFacts | undefined {
  if (typeof row.tenant_id !== 'string' || typeof row.account_id !== 'string' || typeof row.name !== 'string'
    || row.automation_rules === undefined) return undefined;
  return { campaign_id: row.id, tenant_id: row.tenant_id, account_id: row.account_id, campaign_name: row.name, automation_rules: row.automation_rules };
}

/**
 * The transition's own instant (MV131): `paused_at` for a pause, `ended_at` for a stop or a
 * completion, as the row the status change wrote holds it, so the same transition always names the
 * same instant and a later pause another. Null when the row has none (never, for a row the change
 * wrote: each is stamped by the same statement).
 */
export function transitionInstantOf(row: TransitionedCampaignRow, status: AutomationTransitionStatus): Date | string | null {
  return (status === 'paused' ? row.paused_at : row.ended_at) ?? null;
}

/**
 * Enqueue the runs of `row` reaching `status` on `client`'s open transaction, behind a savepoint
 * (module note): called only where {@link transitionGateFor} said yes and the change landed.
 * Answers the enqueue's summary, or null when it failed (rolled back to the savepoint, logged and
 * counted) or the row names no instant.
 */
export async function enqueueTransitionRuns(
  client: Pick<PoolClient, 'query'>,
  row: TransitionedCampaignRow,
  status: AutomationTransitionStatus,
): Promise<ActionRunEnqueueSummary | null> {
  const site = TRANSITION_SITE[status];
  const transitionAt = transitionInstantOf(row, status);
  if (transitionAt === null) {
    log.error({ campaignId: row.id, status }, 'A campaign transition carried no instant; its automation runs were not written');
    safeEmit('agency-automation-transition-hook', () => trackActionRunHookFailure(site));
    return null;
  }
  try {
    return await underSavepoint(client, 'automation_transition', () => enqueueRunsForTransition({
      campaignId: row.id, status, transitionAt, pauseReason: status === 'paused' ? (row.pause_reason ?? null) : null,
    }, { client, facts: factsOfRow(row) }));
  } catch (err) {
    log.error({ err, campaignId: row.id, status }, 'Automation enqueue failed at a campaign transition; the transition is kept, its runs are not written');
    safeEmit('agency-automation-transition-hook', () => trackActionRunHookFailure(site));
    return null;
  }
}
