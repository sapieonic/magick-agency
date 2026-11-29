/**
 * The automation hook at a campaign call's outcome save (`docs/integrations.md` §9, rulings
 * MV42–MV47): what each save site calls, inside the transaction that writes the outcome, to enqueue
 * the runs of the campaign's rules for that call (`enqueueRunsForAttempt`).
 *
 * Two halves, because they belong at different moments:
 *
 *  - {@link readAutomationGate}, BEFORE the site opens its transaction: the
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
import type { PoolClient } from 'pg';
import { safeEmit } from '../../utils/safe-emit.js';
import { enqueueRunsForAttempt, type ActionRunEnqueueSummary } from './action-run-enqueue.js';
import { automationsEnabled } from './gate.js';

const log = createChildLogger({ component: 'agency-automation-hook' });

/**
 * Whether `campaign` has any automation rules (the row as the site read it). A site whose campaign
 * has none skips the hook entirely: no flag read, no transaction or savepoint, its write the one
 * statement it always was (MV42–MV45). A rule saved after the site read the row reaches the next
 * call.
 */
export function campaignHasRules(campaign: { automation_rules?: unknown } | null | undefined): boolean {
  return Array.isArray(campaign?.automation_rules) && campaign.automation_rules.length > 0;
}

/** The flag for the call's account, failing open (module note). Never throws. */
export async function readAutomationGate(tenantId: string, accountId: string): Promise<boolean> {
  try {
    return await automationsEnabled(tenantId, accountId);
  } catch (err) {
    log.warn({ err, tenantId, accountId }, 'Could not read agency_automations_enabled at an outcome save; enqueuing anyway (the worker checks it again before any send)');
    return true;
  }
}

/**
 * Enqueue the runs of `attemptId` on `client`'s open transaction, behind a savepoint (module note).
 * `gate` is {@link readAutomationGate}'s answer: false enqueues nothing. Answers the enqueue's
 * summary, or null when gated off or when the enqueue failed (rolled back to the savepoint). Never
 * throws but for a failure of the savepoint statements themselves (the connection is gone, and the
 * outcome's own transaction with it).
 */
export async function enqueueOutcomeRuns(
  client: Pick<PoolClient, 'query'>,
  attemptId: string,
  gate: boolean,
  site: ActionRunHookSite,
): Promise<ActionRunEnqueueSummary | null> {
  if (!gate) return null;
  await client.query('SAVEPOINT automation_enqueue');
  try {
    const summary = await enqueueRunsForAttempt(attemptId, { client });
    await client.query('RELEASE SAVEPOINT automation_enqueue');
    return summary;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT automation_enqueue');
    await client.query('RELEASE SAVEPOINT automation_enqueue');
    log.error({ err, attemptId, site }, 'Automation enqueue failed at an outcome save; the outcome is kept, its runs are not written');
    safeEmit('agency-automation-hook', () => trackActionRunHookFailure(site));
    return null;
  }
}
