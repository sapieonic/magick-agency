/**
 * What the steps a started automation reported say of its run, in SQL (`agency_action_runs.steps`, 0126;
 * docs/integrations.md MV163, MV184), so the contact's turn, the run log's badge and its filter read one
 * definition. `alias` is the runs table's, with its dot. The run's line (`automationRunLine`) is built
 * from the same steps; the run log's integration test holds the two together.
 */
import type { AgencyAutomationRunResult } from '@magick-agency/contracts/api/agency/automation-runs';
import { STEPS_KEPT } from '../../../agency/integrations/automation-run-line.js';

/**
 * The codes of a message that certainly never left MagickVoice. `delivery_failed` is not one (it was
 * handed over first), nor is `step_failed` or a code this build does not know (nobody can say).
 */
export const NEVER_SENT_STEP_CODES = [
  'connection_inactive', 'connection_missing', 'template_missing', 'template_not_approved', 'recipient_missing',
  'recipient_invalid', 'unfilled_blank', 'insufficient_credits', 'capability_disabled', 'provider_rejected',
] as const;

const anyStep = (alias: string, test: string): string => `jsonb_path_exists(${alias}steps, '$[*] ? (${test})')`;
const NEVER_SENT = `@.kind == "send" && @.status == "failed" && (${NEVER_SENT_STEP_CODES.map((c) => `@.error_code == "${c}"`).join(' || ')})`;

/**
 * Whether the automation finished and certainly did nothing for the customer (MV163): every step it
 * reported was skipped, or is a message that never left. False where that is not certain: no step
 * reported (an older MagickVoice), a list that was cut, a message handed over whatever became of it, a
 * step still to come, or a web address, which may have been reached even when it failed.
 */
export const automationDidNothingSql = (alias: string): string =>
  `COALESCE(${alias}status IN ('delivered', 'read', 'failed', 'cancelled')
     AND jsonb_array_length(${alias}steps) BETWEEN 1 AND ${STEPS_KEPT - 1}
     AND NOT ${anyStep(alias, `!(@.status == "skipped" || (${NEVER_SENT}))`)}, false)`;

const SENT = '@.kind == "send" && @.status == "sent"';
const FAILED = '@.kind == "send" && @.status == "failed"';
const SKIPPED = '@.kind == "send" && @.status == "skipped"';

/**
 * What a `run_automation` run came to for the customer (MV184), an {@link AgencyAutomationRunResult} or
 * NULL when the steps do not say: an older MagickVoice, no message step, a run still going and at no
 * wait, or one cancelled before any message.
 */
export const automationResultSql = (alias: string): string => `CASE
    WHEN ${alias}action_kind <> 'run_automation' THEN NULL
    WHEN ${alias}status = 'sent' THEN CASE WHEN ${alias}waiting_until > now() THEN ${word('waiting')} END
    WHEN ${alias}status NOT IN ('delivered', 'read', 'failed', 'cancelled') THEN NULL
    WHEN ${anyStep(alias, SENT)} THEN CASE
      WHEN ${anyStep(alias, FAILED)} OR (${alias}status IN ('failed', 'cancelled') AND ${anyStep(alias, SKIPPED)}) THEN ${word('partly_sent')}
      ELSE ${word('sent')} END
    WHEN ${alias}status = 'failed' THEN ${word('failed')}
    WHEN ${alias}status = 'cancelled' THEN NULL
    WHEN ${anyStep(alias, FAILED)} THEN ${word('not_sent')}
    WHEN ${anyStep(alias, SKIPPED)} AND NOT ${anyStep(alias, '@.status != "skipped"')} THEN ${word('not_sent')}
  END`;

/**
 * The one Status filter value a run is listed under (MV184): its result where that is not what its
 * stored status already says, else the stored status.
 */
export const automationListedAsSql = (alias: string): string =>
  `CASE WHEN ${automationResultSql(alias)} IN (${word('partly_sent')}, ${word('not_sent')}, ${word('waiting')})
     THEN ${automationResultSql(alias)} ELSE ${alias}status END`;

/** A result as an SQL literal, checked against the contract's list. */
function word(result: AgencyAutomationRunResult): string {
  return `'${result}'`;
}
