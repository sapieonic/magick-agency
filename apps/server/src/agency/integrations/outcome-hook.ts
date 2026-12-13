/**
 * The automation hook at a campaign call's outcome save (`docs/integrations.md` §9, rulings
 * MV42–MV47): what each save site calls, inside the transaction that writes the outcome, to enqueue
 * the runs of the campaign's rules for that call (`enqueueRunsForAttempt`).
 *
 * Two halves, because they belong at different moments:
 *
 *  - {@link automationGateFor}, BEFORE the site opens its transaction: nothing when no rule could
 *    fire on the outcome; else the
 *    `agency_automations_enabled` flag for the call's tenant and account, read as the worker reads it
 *    (`automationsEnabled`, `index.ts`). **Fail open (MV47):** a read that throws answers `true` and is
 *    logged, so a flag blip never loses a customer's message; the worker reads the flag again just
 *    before each send and cancels the run when it is off (MV39), so failing open can never send while
 *    the flag is off. A flag read never fails the outcome save.
 *  - {@link enqueueOutcomeRuns}, inside the site's transaction, after the outcome is written (and,
 *    with a DNC mark, after the mark, so the run is judged against it). **A savepoint (MV47):** the
 *    enqueue runs between `SAVEPOINT` and `RELEASE`; when it throws (a bad stored rule, a read that
 *    failed) the transaction rolls back to the savepoint, the failure is logged and counted
 *    (`agency_action_run_hook_failures_total{site}`), and the outcome commits without its runs. The
 *    outcome is the record of what was said to a customer; an automation must never be the reason it
 *    is lost or refused. When it succeeds, the runs commit if and only if the outcome does.
 *
 * Campaign calls only (MV21, MV46): inbound and soft-phone outcome saves do not call this.
 */
import { createChildLogger } from '@magick-agency/observability';
import { trackActionRunHookFailure, type ActionRunHookSite } from '@magick-agency/observability/metrics/agency';
import { rulesMayFire } from '@magick-agency/domain/automation-rules';
import type { PoolClient } from 'pg';
import { safeEmit } from '../../utils/safe-emit.js';
import { enqueueRunsForAttempt, underSavepoint, type ActionRunEnqueueSummary } from './action-run-enqueue.js';
import { automationsEnabled } from './gate.js';
import { getTenantAccessGate } from '../../seams/tenant-access-gate.js';

const log = createChildLogger({ component: 'agency-automation-hook' });

/**
 * The flag for the account, failing open (module note), and false for a tenant whose account is on
 * hold. Never throws. `at` names where it was read
 * for the log: an outcome save (the default) or a campaign transition (`transition-hook.ts`).
 */
export async function readAutomationGate(tenantId: string, accountId: string, at: 'outcome_save' | 'campaign_transition' = 'outcome_save'): Promise<boolean> {
  // The tenant's account on hold (docs/tenant-access.md TA10): no new runs, at an outcome save or a
  // campaign transition (the hold's own auto-pause included). Not failing open: an in-memory read
  // through the seam that cannot throw. The worker cancels any run already queued.
  if (!getTenantAccessGate().allowsBackground(tenantId)) return false;
  try {
    return await automationsEnabled(tenantId, accountId);
  } catch (err) {
    const where = at === 'campaign_transition' ? 'at a campaign transition' : 'at an outcome save';
    log.warn({ err, tenantId, accountId, at }, `Could not read agency_automations_enabled ${where}; enqueuing anyway (the worker checks it again before any send)`);
    return true;
  }
}

/**
 * Whether a save site runs the hook (MV42–MV45): false at once, with no flag read, when none of the
 * campaign's rules (the row as the site read it) could fire on this outcome (`rulesMayFire`: an
 * enabled rule whose trigger names the code or the unanswered outcome, conditions left out), so a
 * campaign with no rule for it keeps its write the one statement it always was; else the flag,
 * failing open ({@link readAutomationGate}). A rule saved after the site read the row reaches the
 * next call.
 */
export async function automationGateFor(
  campaign: { automation_rules?: unknown } | null | undefined,
  tenantId: string,
  accountId: string,
  event: { code?: string | null; outcome?: string | null },
): Promise<boolean> {
  if (!rulesMayFire(campaign?.automation_rules, event)) return false;
  return readAutomationGate(tenantId, accountId);
}

/**
 * Enqueue the runs of `attemptId` on `client`'s open transaction, behind a savepoint (module note):
 * called only where {@link automationGateFor} said yes. Answers the enqueue's summary, or null when
 * the enqueue failed (rolled back to the savepoint, logged and counted).
 */
export async function enqueueOutcomeRuns(
  client: Pick<PoolClient, 'query'>,
  attemptId: string,
  site: ActionRunHookSite,
): Promise<ActionRunEnqueueSummary | null> {
  try {
    return await underSavepoint(client, 'automation_enqueue', () => enqueueRunsForAttempt(attemptId, { client }));
  } catch (err) {
    log.error({ err, attemptId, site }, 'Automation enqueue failed at an outcome save; the outcome is kept, its runs are not written');
    safeEmit('agency-automation-hook', () => trackActionRunHookFailure(site));
    return null;
  }
}
