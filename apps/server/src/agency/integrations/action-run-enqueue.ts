/**
 * The automation rules' enqueue (`docs/integrations.md` §7, MV30–MV33): what phase 2 calls when a
 * call's outcome is saved (a person's, or the automatic `no_disposition` close; an unanswered call
 * settled) and when a campaign pauses, stops or completes (`transitionStatus`). Phase 1 ships the
 * two functions and their tests; nothing calls them yet (§9).
 *
 * Each reads the campaign's rules where they are stored (the campaign row, not a cache), asks the
 * domain's {@link ruleFires} of every rule, renders the action of each that fires
 * ({@link renderRuleAction}) and inserts one run per firing rule, `ON CONFLICT DO NOTHING` on the
 * de-dup keys, so calling either twice for one call or one transition writes once (MV31).
 *
 *  - **A rule whose trigger or conditions do not hold writes nothing (MV30).** Conditions are a
 *    filter, and every call of a busy campaign is judged against every rule: a row per miss would be
 *    a row per call per rule, saying nothing.
 *  - **A firing rule that cannot be rendered is written `skipped`**, with its reason
 *    (`variable_unavailable`: a variable whose source has no value for this call), because the
 *    operator asked for a send and must be able to see why none was made.
 *  - With `client`, on the caller's transaction: a save site that writes the outcome and its runs in
 *    one transaction has a true outbox (the run exists if and only if the outcome does).
 *
 * The call type (MV21): every `agency_call_attempts` row is a paced call of its campaign, so its
 * runs are `campaign`. The soft phone's and inbound calls get their own entry points when the call
 * type list grows; the run log's column and the rule's `call_types` already carry it.
 */
import { createChildLogger } from '@magick-agency/observability';
import { trackActionRunEnqueued } from '@magick-agency/observability/metrics/agency';
import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  AGENCY_AUTOMATION_ACTION_KINDS,
  type AgencyAutomationCampaignTriggerKind,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import {
  renderRuleAction,
  ruleFires,
  type AutomationCallFacts,
  type AutomationEvent,
} from '@magick-agency/domain/automation-rules';
import type { PoolClient } from 'pg';
import { actionRunRepository, type ActionRunInsert } from '../../db/repositories/agency.repository.js';
import type { IntegrationSendRequest } from './integration-transport.js';
import type { RenderedAutomationAction } from '@magick-agency/domain/automation-rules';

const log = createChildLogger({ component: 'agency-action-run-enqueue' });

// The domain renders exactly the port's action (one shape for the outbox's payload and the send).
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const _renderedIsThePortsAction: Equals<RenderedAutomationAction, IntegrationSendRequest['action']> = true;
void _renderedIsThePortsAction;

type Queryable = Pick<PoolClient, 'query'>;

/** What one enqueue did: runs to send, runs written skipped, and firing rules a run already held. */
export interface ActionRunEnqueueSummary {
  pending: number;
  skipped: number;
  duplicates: number;
}

/** The campaign statuses whose transition fires a rule, and their triggers. */
export type AutomationTransitionStatus = 'paused' | 'stopped' | 'completed';

const TRANSITION_TRIGGER: Record<AutomationTransitionStatus, AgencyAutomationCampaignTriggerKind> = {
  paused: 'campaign.paused',
  stopped: 'campaign.stopped',
  completed: 'campaign.completed',
};

const UNANSWERED: ReadonlySet<string> = new Set(AGENCY_AUTO_DISPOSITION_OUTCOMES);
const ACTION_KINDS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_ACTION_KINDS);

interface Subject {
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  attempt_id: string | null;
  transition_at: Date | string | null;
}

/** Judge every rule against every event, insert a run per firing rule. */
async function enqueue(
  rules: unknown,
  events: readonly AutomationEvent[],
  subject: Subject,
  client: Queryable | undefined,
): Promise<ActionRunEnqueueSummary> {
  const summary: ActionRunEnqueueSummary = { pending: 0, skipped: 0, duplicates: 0 };
  if (!Array.isArray(rules) || rules.length === 0 || events.length === 0) return summary;
  for (const event of events) {
    for (const rule of rules as AgencyAutomationRule[]) {
      if (!ruleFires(rule, event)) continue;
      const rendered = renderRuleAction(rule, event);
      const actionKind = rule.action?.kind;
      if (!ACTION_KINDS.has(actionKind)) {
        // A stored rule the save would refuse (a hand fix): nothing to record it as.
        log.warn({ campaignId: subject.campaign_id, ruleId: rule.id }, 'An automation rule with no known action fired; nothing was enqueued');
        continue;
      }
      const run: ActionRunInsert = {
        ...subject,
        rule,
        trigger: event.kind,
        call_type: 'call' in event ? event.call.call_type : 'campaign',
        action_kind: actionKind,
        payload: rendered.ok ? rendered.action : {},
        status: rendered.ok ? 'pending' : 'skipped',
        reason: rendered.ok ? null : rendered.reason,
        detail: rendered.ok ? null : rendered.detail,
      };
      const inserted = await actionRunRepository.insert(run, client ? { client } : {});
      const result = inserted === null ? 'duplicate' : run.status;
      if (result === 'duplicate') summary.duplicates += 1;
      else summary[result] += 1;
      trackActionRunEnqueued(event.kind, result);
    }
  }
  return summary;
}

/**
 * The runs of the call `attemptId` (MV30): its campaign's rules judged against the call as it
 * stands. A call with an outcome code (a person's, or `no_disposition`) is a `call.dispositioned`
 * event; one that ended with an unanswered outcome (`AGENCY_AUTO_DISPOSITION_OUTCOMES`) a
 * `call.unanswered` event. A call that is neither (still live, connected with no code yet) fires
 * nothing. Unknown attempt: nothing. `attemptId` is a UUID (validated by the caller).
 */
export async function enqueueRunsForAttempt(
  attemptId: string,
  opts: { client?: Queryable } = {},
): Promise<ActionRunEnqueueSummary> {
  const facts = await actionRunRepository.readAttemptFacts(attemptId, opts);
  if (!facts) return { pending: 0, skipped: 0, duplicates: 0 };
  const call: AutomationCallFacts = {
    call_type: 'campaign',
    campaign_name: facts.campaign_name,
    outcome: facts.outcome,
    disposition_code: facts.disposition_code,
    auto_disposition_code: facts.auto_disposition_code,
    attempt_number: facts.attempt_number,
    talk_seconds: facts.talk_seconds,
    agent_name: facts.agent_name,
    customer_number: facts.phone_e164,
    contact: facts.context ?? {},
  };
  const events: AutomationEvent[] = [];
  if (facts.disposition_code !== null) events.push({ kind: 'call.dispositioned', call });
  if (facts.state === 'ended' && facts.outcome !== null && UNANSWERED.has(facts.outcome)) events.push({ kind: 'call.unanswered', call });
  return enqueue(facts.automation_rules, events, {
    tenant_id: facts.tenant_id,
    account_id: facts.account_id,
    campaign_id: facts.campaign_id,
    attempt_id: facts.attempt_id,
    transition_at: null,
  }, opts.client);
}

/**
 * The runs of campaign `campaignId` reaching `status` at `transitionAt` (MV30): a
 * `campaign.paused`, `.stopped` or `.completed` event. `transitionAt` is the transition's own
 * instant as the campaign row records it (`paused_at`, `ended_at`, `completed_at`; a `Date` read from
 * the row, or its text), so a second call for the same transition names the same instant and the
 * de-dup key holds it to one run per rule. The instant is stored to the millisecond (MV31): the row's
 * microseconds and a `Date`'s milliseconds name one transition. Never `new Date()`: a call made later
 * for the same transition would be another run.
 * Unknown campaign: nothing.
 */
export async function enqueueRunsForTransition(
  input: { campaignId: string; status: AutomationTransitionStatus; transitionAt: Date | string },
  opts: { client?: Queryable } = {},
): Promise<ActionRunEnqueueSummary> {
  const facts = await actionRunRepository.readCampaignFacts(input.campaignId, opts);
  if (!facts) return { pending: 0, skipped: 0, duplicates: 0 };
  const event: AutomationEvent = { kind: TRANSITION_TRIGGER[input.status], campaign_name: facts.campaign_name, transition: input.status };
  return enqueue(facts.automation_rules, [event], {
    tenant_id: facts.tenant_id,
    account_id: facts.account_id,
    campaign_id: facts.campaign_id,
    attempt_id: null,
    transition_at: input.transitionAt,
  }, opts.client);
}
