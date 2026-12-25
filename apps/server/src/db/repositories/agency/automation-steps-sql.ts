/**
 * What the steps a started automation reported say of its run, in SQL (`agency_action_runs.steps`, 0126;
 * docs/integrations.md MV163, MV184), so the contact's turn, the run log's badge and its filter read one
 * definition. `alias` is the runs table's, with its dot. The run's line (`automationRunLine`) is built
 * from the same steps; the run log's integration test holds the two together.
 */
import type { AgencyAutomationRunResult } from '@magick-agency/contracts/api/agency/automation-runs';
import { STEPS_KEPT } from '../../../agency/integrations/automation-run-line.js';

/**
 * The codes of a message that did not reach the customer, so the contact's turn is given back (MV163).
 *  - Most say it was refused before it went.
 *  - `connection_inactive`, `connection_missing`, `template_missing` and `template_not_approved` can also
 *    follow a message that was accepted and failed later: MagickVoice puts them in place of
 *    `delivery_failed` when the sender or the template is wrong at that moment. The turn is then given
 *    back because the provider reported that the message failed.
 * `delivery_failed` itself is not one, nor is `step_failed` or a code this build does not know: a send
 * MagickVoice tried and never heard back on is `step_failed`, so nobody can say whether it went.
 */
export const NEVER_SENT_STEP_CODES = [
  'connection_inactive', 'connection_missing', 'template_missing', 'template_not_approved', 'recipient_missing',
  'recipient_invalid', 'unfilled_blank', 'insufficient_credits', 'capability_disabled', 'provider_rejected',
] as const;

const anyStep = (alias: string, test: string): string => `jsonb_path_exists(${alias}steps, '$[*] ? (${test})')`;
const NEVER_SENT = `@.kind == "send" && @.status == "failed" && (${NEVER_SENT_STEP_CODES.map((c) => `@.error_code == "${c}"`).join(' || ')})`;

/**
 * Whether the automation finished and did nothing for the customer (MV163): every step it reported was
 * skipped, or is a message that did not reach the customer ({@link NEVER_SENT_STEP_CODES}). False where
 * that is not certain: no step reported (an older MagickVoice), a list that was cut, a message handed over
 * that failed with no reason named (`delivery_failed`), one nobody can say was sent or not (`step_failed`),
 * a step still to come, or a web address, which may have been reached even when it failed.
 */
export const automationDidNothingSql = (alias: string): string =>
  `COALESCE(${alias}status IN ('delivered', 'read', 'failed', 'cancelled')
     AND jsonb_array_length(${alias}steps) BETWEEN 1 AND ${STEPS_KEPT - 1}
     AND NOT ${anyStep(alias, `!(@.status == "skipped" || (${NEVER_SENT}))`)}, false)`;

/** Nobody can say whether the message went, or the web address was called: the line says "we could not confirm". */
const UNCONFIRMED = `@.status == "failed" && (@.kind == "webhook" || @.kind == "send" && !(${[...NEVER_SENT_STEP_CODES, 'delivery_failed'].map((c) => `@.error_code == "${c}"`).join(' || ')}))`;
const SENT = '@.kind == "send" && @.status == "sent"';
const FAILED = '@.kind == "send" && @.status == "failed"';
const SKIPPED = '@.kind == "send" && @.status == "skipped"';

/**
 * What a `run_automation` run came to for the customer (MV184), an {@link AgencyAutomationRunResult} or
 * NULL when the steps do not say: an older MagickVoice, no message step, a run still going and at no
 * wait, or one cancelled before any message. What nobody can confirm is never counted as not sent: with
 * no message known to be sent the run is `not_confirmed`, whatever became of the others.
 */
export const automationResultSql = (alias: string): string => `CASE
    WHEN ${alias}status = 'sent' THEN CASE WHEN ${alias}waiting_until > now() THEN ${word('waiting')} END
    WHEN ${alias}status NOT IN ('delivered', 'read', 'failed', 'cancelled') THEN NULL
    WHEN ${anyStep(alias, SENT)} THEN CASE
      WHEN ${anyStep(alias, FAILED)} OR (${alias}status IN ('failed', 'cancelled') AND ${anyStep(alias, SKIPPED)}) THEN ${word('partly_sent')}
      ELSE ${word('sent')} END
    WHEN ${alias}status = 'failed' THEN ${word('failed')}
    WHEN ${alias}status = 'cancelled' THEN NULL
    WHEN ${anyStep(alias, UNCONFIRMED)} THEN ${word('not_confirmed')}
    WHEN ${anyStep(alias, FAILED)} THEN ${word('not_sent')}
    WHEN ${anyStep(alias, SKIPPED)} AND NOT ${anyStep(alias, '@.status != "skipped"')} THEN ${word('not_sent')}
  END`;

/**
 * The one Status filter value a run is listed under (MV184): its result where that is not what its
 * stored status already says, else the stored status.
 */
export const automationListedAsSql = (alias: string): string =>
  `CASE WHEN ${automationResultSql(alias)} IN (${word('partly_sent')}, ${word('not_sent')}, ${word('not_confirmed')}, ${word('waiting')})
     THEN ${automationResultSql(alias)} ELSE ${alias}status END`;

/** A result as an SQL literal, checked against the contract's list. */
function word(result: AgencyAutomationRunResult): string {
  return `'${result}'`;
}
