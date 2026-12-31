/**
 * The automation rules' enqueue (`docs/integrations.md` §7, MV30–MV33): what phase 2 calls when a
 * call's outcome is saved (a person's, or the automatic `no_disposition` close; an unanswered call
 * settled) and when a campaign pauses, stops or completes (`transitionStatus` and the two automatic
 * pauses, through `transition-hook.ts`, MV130–MV135).
 *
 * Each reads the campaign's rules where they are stored (the campaign row, not a cache), asks the
 * domain's {@link ruleFires} of every rule, renders the action of each that fires
 * ({@link renderRuleAction}) and inserts one run per firing rule, in one statement, `ON CONFLICT DO
 * NOTHING` on the de-dup keys, so calling either twice for one call or one transition writes once (MV31).
 *
 *  - **A rule whose trigger or conditions do not hold writes nothing (MV30).** Conditions are a
 *    filter, and every call of a busy campaign is judged against every rule: a row per miss would be
 *    a row per call per rule, saying nothing.
 *  - **A `run_automation` run is written `pending` too (MV117, MV75 amended 2026-11-30)**, its
 *    payload the rendered action with the event's `data` ({@link AutomationRunData}).
 *  - **A firing rule that cannot be rendered is written `skipped`**, with its reason
 *    (`variable_unavailable`: a variable whose source has no value for this call), because the
 *    operator asked for a send and must be able to see why none was made.
 *  - With `client`, on the caller's transaction: a save site that writes the outcome and its runs in
 *    one transaction has a true outbox (the run exists if and only if the outcome does). Phase 2's
 *    save sites call it through `outcome-hook.ts` (MV42–MV47), gated on the flag.
 *  - **The safety checks (MV49–MV55, `action-run-safety.ts`)** judge each call's run that would be
 *    written `pending`: the campaign stopped, a suppress outcome, Do Not Call, the per-contact cap
 *    write it `skipped` with their reason and line; outside the contact's calling hours it is written
 *    `pending`, due at the window's next opening. The worker judges it again before the send. Their
 *    reads run on `client` too, so a DNC entry the same transaction wrote is seen.
 *  - **How often (MV162):** a pending run of a rule that runs once per contact, or once in so many
 *    hours, takes the contact's turn as it is written; one that finds the turn held is written
 *    `skipped` (`already_ran_for_contact`). A run the checks above skipped never asks for one.
 *
 * The call type (MV21): every `agency_call_attempts` row is a paced call of its campaign, so its
 * runs are `campaign`. The soft phone's and inbound calls get their own entry points when the call
 * type list grows; the run log's column and the rule's `call_types` already carry it (MV46).
 */
import { createChildLogger } from '@magick-agency/observability';
import { trackActionRunEnqueued } from '@magick-agency/observability/metrics/agency';
import {
  AGENCY_AUTOMATION_ACTION_KINDS,
  type AgencyAutomationCampaignTriggerKind,
  type AgencyAutomationRule,
  type AgencyAutomationTriggerKind,
} from '@magick-agency/contracts/agency';
import {
  callEventKinds,
  renderRuleAction,
  ruleFires,
  type AutomationCallFacts,
  type AutomationEvent,
} from '@magick-agency/domain/automation-rules';
import { automationZone } from '@magick-agency/domain/automation-values';
import { outcomeLabel } from '@magick-agency/domain/auto-disposition';
import type { PoolClient } from 'pg';
import {
  trackActionRunDeferred,
  trackActionRunSkipped,
  type ActionRunDeferReason,
  type ActionRunSkipReason,
} from '@magick-agency/observability/metrics/agency';
import {
  actionRunRepository,
  type ActionRunAttemptFacts,
  type ActionRunCampaignFacts,
  type ActionRunInsert,
} from '../../db/repositories/agency.repository.js';
import { dncRepository } from '../../dnc/dnc.repository.js';
import { DncRegistry, type DncCheck } from '../dnc-registry.js';
import { safeEmit } from '../../utils/safe-emit.js';
import {
  actionRunSafetyLimits,
  judgeActionRun,
  safetySubjectOf,
  type ActionRunSafetyReads,
} from './action-run-safety.js';

const log = createChildLogger({ component: 'agency-action-run-enqueue' });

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

const ACTION_KINDS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_ACTION_KINDS);

interface Subject {
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  attempt_id: string | null;
  transition_at: Date | string | null;
}

/**
 * MV162: the contact's turn a rule's run needs, or none: a rule with no `frequency` (every rule saved
 * before it) or `every_call` runs after every call. A stored frequency this build cannot read is held
 * to once per contact, the choice that sends less.
 */
function turnOf(rule: AgencyAutomationRule, contactId: string | null): ActionRunInsert['turn'] {
  const frequency = rule.frequency as { mode?: unknown; hours?: unknown } | null | undefined;
  if (contactId === null || frequency === undefined || frequency === null || frequency.mode === 'every_call') return undefined;
  const { hours } = frequency;
  return { contact_id: contactId, hours: frequency.mode === 'once_in_hours' && typeof hours === 'number' && Number.isInteger(hours) && hours > 0 ? hours : null };
}

/** A safety verdict on a run about to be written, counted once its row is (a duplicate writes nothing). */
type Verdict = { kind: 'skip'; reason: ActionRunSkipReason } | { kind: 'defer'; reason: ActionRunDeferReason };

/** A run's key within one enqueue: a rule fires at most once per event. */
const runKey = (run: { rule_id: string; trigger: string }) => `${run.rule_id}\u0000${run.trigger}`;

/** Rewrites the runs about to be written (the safety checks), noting each verdict, or leaves them. */
type Screen = (runs: ActionRunInsert[], verdicts: Map<string, Verdict>) => Promise<void>;

/**
 * The `data` a `run_automation` run sends with its event (MV117): a small object about the event,
 * ids and names only, never a secret, and nothing its variables could not already say. A call's:
 * the campaign, the call and its contact (Agency's ids), the outcome; a transition's: the campaign,
 * the status reached and when, and a pause's reason. `trigger` is the run's event name. Stored in
 * the payload at the enqueue, so every try sends the same bytes (MV32). A rule that leaves out what
 * has no value (`missing_values`, MV165) sends the ids alone ({@link dataFor}).
 */
export type AutomationRunData = Record<string, string | null>;

/** The names of `data` that leave with a rule made for an automation that says what it needs (MV165). */
const NEEDED_DATA = ['campaign_id', 'attempt_id', 'contact_id'] as const;

/**
 * What of `data` leaves with `rule`'s run (MV165): only what is needed. A `missing_values: 'leave_out'`
 * rule is one made for an automation that says which values it uses, so whatever it needs is in
 * `variables`, and `data` carries the ids that tell the runs apart. Every other rule's is unchanged: a
 * MagickVoice automation it starts may read a name from it.
 */
function dataFor(rule: AgencyAutomationRule, data: AutomationRunData, trigger: AgencyAutomationTriggerKind): AutomationRunData {
  const leaveOut = rule.action.kind === 'run_automation' && rule.action.missing_values === 'leave_out';
  const kept = leaveOut ? Object.fromEntries(NEEDED_DATA.flatMap((name) => (data[name] === undefined ? [] : [[name, data[name]]]))) : data;
  return { ...kept, trigger };
}

/** An instant as ISO-8601, or the text as given when it does not parse here (a row's own spelling). */
function isoOrText(at: Date | string): string {
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? String(at) : d.toISOString();
}

/** Judge every rule against every event, insert a run per firing rule (one statement). */
async function enqueue(
  rules: unknown,
  events: readonly AutomationEvent[],
  subject: Subject,
  client: Queryable | undefined,
  screen?: Screen,
  automationData: AutomationRunData = {},
  contactId: string | null = null,
): Promise<ActionRunEnqueueSummary> {
  const summary: ActionRunEnqueueSummary = { pending: 0, skipped: 0, duplicates: 0 };
  if (!Array.isArray(rules) || rules.length === 0 || events.length === 0) return summary;
  const runs: ActionRunInsert[] = [];
  const verdicts = new Map<string, Verdict>();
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
      // MV75 amended (2026-11-30, MV117): a `run_automation` run is written `pending` like a message,
      // judged by the same safety checks (a campaign trigger's meets the pace only, MV49), its
      // payload the rendered action and the event's `data`.
      const payload = !rendered.ok ? {}
        : rendered.action.kind === 'run_automation' ? { ...rendered.action, data: dataFor(rule, automationData, event.kind) }
        : rendered.action;
      runs.push({
        ...subject,
        rule,
        trigger: event.kind,
        call_type: 'call' in event ? event.call.call_type : 'campaign',
        action_kind: actionKind,
        payload,
        status: rendered.ok ? 'pending' : 'skipped',
        reason: rendered.ok ? null : rendered.reason,
        detail: rendered.ok ? null : rendered.detail,
        turn: turnOf(rule, contactId),
      });
    }
  }
  if (screen && runs.some((run) => run.status === 'pending')) await screen(runs, verdicts);
  const inserted = await actionRunRepository.insertMany(runs, client ? { client } : {});
  // Per trigger: the rows written, by status; every firing rule not written was a duplicate.
  const asked = new Map<AgencyAutomationTriggerKind, number>();
  for (const run of runs) asked.set(run.trigger, (asked.get(run.trigger) ?? 0) + 1);
  for (const row of inserted) {
    summary[row.status] += 1;
    asked.set(row.trigger, (asked.get(row.trigger) ?? 0) - 1);
    trackActionRunEnqueued(row.trigger, row.status);
    // A safety check's verdict, counted once the row is written (a duplicate wrote nothing).
    const verdict = verdicts.get(runKey(row));
    if (row.reason === 'already_ran_for_contact') safeEmit('agency-action-run-enqueue', () => trackActionRunSkipped('enqueue', 'already_ran_for_contact'));
    else if (verdict?.kind === 'skip') safeEmit('agency-action-run-enqueue', () => trackActionRunSkipped('enqueue', verdict.reason));
    else if (verdict?.kind === 'defer') safeEmit('agency-action-run-enqueue', () => trackActionRunDeferred('enqueue', verdict.reason));
  }
  for (const [trigger, duplicates] of asked) {
    summary.duplicates += duplicates;
    for (let i = 0; i < duplicates; i++) trackActionRunEnqueued(trigger, 'duplicate');
  }
  return summary;
}

/**
 * The runs of the call `attemptId` (MV30): its campaign's rules judged against the call as it
 * stands, as the events the domain's `callEventKinds` says it is: `call.dispositioned` with an
 * outcome code (a person's, or `no_disposition`), `call.unanswered` ended with an unanswered
 * outcome, and beside either, once the call has ended, `call.finished` (MV160), except for a call
 * our side ended or that went on elsewhere. A call that is none of them (still live with no code,
 * connected with no code yet) fires nothing; a live call whose outcome is already saved is
 * `call.dispositioned` only, and `call.finished` waits for the settle of that end.
 * Unknown attempt: nothing. `attemptId` is a UUID (validated by the caller).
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
    // The variable catalogue's call facts (MV64), written in the customer's zone (the contact's, else the campaign's).
    disposition_label: outcomeLabel(facts.disposition_catalog, facts.disposition_code ?? facts.auto_disposition_code),
    notes: facts.notes,
    callback_at: facts.callback_at,
    promise_date: facts.promise_date,
    promise_amount: facts.promise_amount,
    ended_at: facts.ended_at,
    timezone: automationZone(facts.contact_timezone, facts.default_timezone),
  };
  const events: AutomationEvent[] = callEventKinds({ outcome: facts.outcome, disposition_code: facts.disposition_code, ended: facts.state === 'ended' })
    .map((kind) => ({ kind, call }));
  return enqueue(facts.automation_rules, events, {
    tenant_id: facts.tenant_id,
    account_id: facts.account_id,
    campaign_id: facts.campaign_id,
    attempt_id: facts.attempt_id,
    transition_at: null,
  }, opts.client, (runs, verdicts) => screenAttemptRuns(runs, verdicts, facts, opts.client), {
    campaign_id: facts.campaign_id, campaign_name: facts.campaign_name, attempt_id: facts.attempt_id, contact_id: facts.contact_id,
    outcome: facts.outcome, disposition_code: facts.disposition_code ?? facts.auto_disposition_code,
  }, facts.contact_id);
}

/**
 * `read` on `client` behind `SAVEPOINT name`: rolled back to it when it throws (and rethrown),
 * released when not. The one SAVEPOINT sequence: the DNC read here and the outcome hook's enqueue.
 */
export async function underSavepoint<T>(client: Queryable, name: string, read: () => Promise<T>): Promise<T> {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const out = await read();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return out;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await client.query(`RELEASE SAVEPOINT ${name}`);
    throw err;
  }
}

/**
 * The safety checks at the enqueue (MV49–MV55): each run that would be written `pending` is judged
 * as the worker will judge it before the send, in the order the rules fired, and rewritten in
 * place: `skipped` with its reason and line, or `pending` due at the calling window's next opening.
 * One DNC read per enqueue (one number), on `client` when given. Two runs of one call that name the
 * same template count each other against the cap, in order.
 */
async function screenAttemptRuns(
  runs: ActionRunInsert[],
  verdicts: Map<string, Verdict>,
  facts: ActionRunAttemptFacts,
  client: Queryable | undefined,
): Promise<void> {
  const limits = actionRunSafetyLimits();
  // On the save's transaction the read runs under its own savepoint (MV50): a Postgres error there
  // aborts the transaction, so without one the registry's `unavailable` answer would be followed
  // by an insert that fails 25P02, the hook's savepoint would drop the run, and the fail-closed
  // `dnc_unavailable` row would never be written. Rolled back to it, the transaction goes on and
  // the run is written `skipped`.
  const registry = client
    ? new DncRegistry({ findSuppressed: (scope, phones) => underSavepoint(client, 'automation_dnc', () => dncRepository.findSuppressed(scope, phones, { client })) })
    : new DncRegistry();
  let dnc: Promise<DncCheck> | null = null;
  const reads: ActionRunSafetyReads = {
    dnc: (tenantId, phone, scope) => (dnc ??= registry.check(tenantId, phone, scope)),
    capCount: (subject, windowHours) => actionRunRepository.countContactCap({
      tenantId: subject.tenantId, accountId: subject.accountId, to: subject.cap.to, templateName: subject.cap.templateName,
      windowHours, stage: 'enqueue',
    }, client ? { client } : {}),
  };
  const written = new Map<string, number>();
  // The database's clock (MV52): the claim compares `next_attempt_at` with `now()` there, so a window
  // judged by an app clock that runs behind would defer to an opening the claim already sees as past.
  const now = facts.db_now instanceof Date ? facts.db_now : new Date();
  for (const run of runs) {
    if (run.status !== 'pending') continue;
    const payload = run.payload as { kind?: unknown; to?: unknown; templateName?: unknown };
    const cap = run.action_kind === 'whatsapp_template' && typeof payload.to === 'string' && typeof payload.templateName === 'string'
      ? { to: payload.to, templateName: payload.templateName }
      : null;
    const subject = safetySubjectOf(facts, cap);
    const capKey = cap ? `${cap.to}\u0000${cap.templateName}` : null;
    const verdict = await judgeActionRun('enqueue', subject, reads, limits, now, capKey ? (written.get(capKey) ?? 0) : 0);
    if (verdict.kind === 'skip' || verdict.kind === 'defer') verdicts.set(runKey({ rule_id: run.rule.id, trigger: run.trigger }), verdict);
    if (verdict.kind === 'skip') {
      run.status = 'skipped';
      run.payload = {};
      run.reason = verdict.reason;
      run.detail = verdict.detail;
      continue;
    }
    if (verdict.kind === 'defer') {
      run.next_attempt_at = verdict.until;
      run.reason = verdict.reason;
      run.detail = verdict.detail;
    }
    // `cancel` and `retry` are the send's verdicts only; the enqueue never answers them.
    if (capKey) written.set(capKey, (written.get(capKey) ?? 0) + 1);
  }
}

/**
 * The runs of campaign `campaignId` reaching `status` at `transitionAt` (MV30): a
 * `campaign.paused`, `.stopped` or `.completed` event. `transitionAt` is the transition's own
 * instant as the campaign row records it (`paused_at`, `ended_at`, `completed_at`; a `Date` read from
 * the row, or its text), so a second call for the same transition names the same instant and the
 * de-dup key holds it to one run per rule. The instant is stored to the millisecond (MV31): the row's
 * microseconds and a `Date`'s milliseconds name one transition. Never `new Date()`: a call made later
 * for the same transition would be another run.
 * `pauseReason`: why it paused (the row's `pause_reason`, MV132), the `pause_reason` fact of a
 * `campaign.paused` run; ignored on the other two.
 * `facts`: the campaign as the caller already holds it (the status change's own `RETURNING *` row,
 * on the same transaction); left out, it is read here. Unknown campaign: nothing. Called by the
 * status change itself (`transition-hook.ts`, MV130).
 */
export async function enqueueRunsForTransition(
  input: { campaignId: string; status: AutomationTransitionStatus; transitionAt: Date | string; pauseReason?: string | null },
  opts: { client?: Queryable; facts?: ActionRunCampaignFacts } = {},
): Promise<ActionRunEnqueueSummary> {
  const facts = opts.facts ?? await actionRunRepository.readCampaignFacts(input.campaignId, opts);
  if (!facts) return { pending: 0, skipped: 0, duplicates: 0 };
  // A pause's reason, as the `pause_reason` fact carries it (MV117 amended, MV132).
  const pause: { pause_reason?: string | null } = input.status === 'paused' ? { pause_reason: input.pauseReason ?? null } : {};
  const event: AutomationEvent = {
    kind: TRANSITION_TRIGGER[input.status], campaign_name: facts.campaign_name, transition: input.status, ...pause,
  };
  return enqueue(facts.automation_rules, [event], {
    tenant_id: facts.tenant_id,
    account_id: facts.account_id,
    campaign_id: facts.campaign_id,
    attempt_id: null,
    transition_at: input.transitionAt,
  }, opts.client, undefined, {
    campaign_id: facts.campaign_id, campaign_name: facts.campaign_name, transition: input.status,
    transition_at: isoOrText(input.transitionAt), ...pause,
  });
}
