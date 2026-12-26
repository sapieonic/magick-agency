/**
 * The automation rules' run log and outbox (`agency_action_runs`, 0080; `docs/integrations.md`
 * §7–§8, MV30–MV39). Every write the enqueue and the worker make to a run is one statement here.
 *
 * ── Lifecycle ────────────────────────────────────────────────────────────────
 *   insert ──► pending ──claimDue──► sending ──markSent──► sent
 *                 ▲                     │ ──scheduleRetry──► pending (next_attempt_at moved on)
 *                 └─────────────────────┘ ──markFailed──► failed ; ──markCancelled──► cancelled
 *                 │                     │ ──defer──► pending (a safety check held it: calling hours,
 *                 │                     │            the pace; `tries` given back, MV52, MV54)
 *                 │                     │ ──markSkipped──► skipped (a safety check said never, MV49)
 *   insert ──► skipped (a variable had no value, or a safety check said never; never claimed)
 *   pending ──cancelWaitingRunsForCampaign (the campaign's status change)──► cancelled (the campaign stopped, MV48)
 *   pending / lapsed sending, its last send unclear ──cancelUnclearAfterStop (the worker's sweep)──►
 *        cancelled (the campaign stopped longer ago than MV98's limit; `renewLease` refuses such a send too)
 *   sent ──claimStatusChecks / recordStatusCheck──► delivered ──► read ; sent ──► failed
 *        (the status check, MV70–MV75: MagickVoice's word for the message, forward only)
 *   sent ──applyMessageEvent──► delivered ──► read ; sent ──► failed
 *        (MagickVoice's signed `message.*` events, MV112: the same rule, {@link movesForwardSql})
 *   sent ──applyAutomationRunEvent──► delivered (completed) ; ──► failed ; ──► cancelled
 *        (a `run_automation` run's `automation_run.finished`, MV116)
 *
 * ── The claim and its fence ─────────────────────────────────────────────────
 * {@link ActionRunRepository.claimDue} picks with `WITH picked AS MATERIALIZED (SELECT … FOR UPDATE
 * SKIP LOCKED LIMIT n)` (packages/db CLAUDE.md), so concurrent claimers take disjoint rows and never
 * more than `n`: the pending rows that are due, and the `sending` rows whose lease (`claimed_at`)
 * is older than `leaseMs` (their worker died mid-send). The claim bumps `tries`, and every write
 * after it names the `tries` it claimed (`WHERE status = 'sending' AND tries = $n`): a worker that
 * stalled past its lease, and whose run was claimed again, finds its writes refused (`false`).
 *
 * ── The insert ───────────────────────────────────────────────────────────────
 * One multi-row statement per enqueue (`jsonb_to_recordset`), `ON CONFLICT DO NOTHING` on every
 * unique key, the two de-dup keys among them (`uq_agency_action_runs_attempt`,
 * `uq_agency_action_runs_transition`): a second enqueue of the same rule for the same call or
 * transition writes nothing, and the answer leaves it out. A run of a rule that runs once per contact
 * then takes the contact's turn in the same transaction (`automation-turn-sql.ts`, MV162).
 *
 * Every id is bound as a parameter and cast once; callers validate ids at the edge (`22P02`).
 */
import { getPool } from '@magick-agency/db';
import { personOutsideNameSql } from '@magick-agency/db/utils/person-label';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { takeTurns } from './automation-turn-sql.js';
import { ACTION_RUN_LEASE_MS, leaseHeldSql, leaseLapsedSql } from './action-run-cancel-sql.js';
import type { PoolClient } from 'pg';
import type { StoredRunStep } from '../../../agency/integrations/automation-run-line.js';
import type {
  AgencyActionRunStatus,
  AgencyAutomationActionKind,
  AgencyAutomationCallType,
  AgencyAutomationRule,
  AgencyAutomationTriggerKind,
} from '@magick-agency/contracts/agency';

type Queryable = Pick<PoolClient, 'query'>;

/** How long a claim holds a run (MV36): the Stop's leaf module's, re-exported. */
export { ACTION_RUN_LEASE_MS };

/** One row of `agency_action_runs`. */
export interface ActionRunRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  rule_id: string;
  rule: AgencyAutomationRule;
  trigger: AgencyAutomationTriggerKind;
  call_type: AgencyAutomationCallType;
  action_kind: AgencyAutomationActionKind;
  attempt_id: string | null;
  transition_at: Date | null;
  /** The rendered action, the domain's `RenderedAutomationAction` (the port's send request's `action`); `{}` on a skipped run. */
  payload: Record<string, unknown>;
  status: AgencyActionRunStatus;
  reason: string | null;
  detail: string | null;
  tries: number;
  next_attempt_at: Date;
  claimed_at: Date | null;
  external_id: string | null;
  idempotency_key: string;
  sent_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  updated_at: Date;
  /** The send's last answer (0083, MV69). */
  request_id: string | null;
  error_code: string | null;
  retryable: boolean | null;
  /** When MagickVoice says the message was delivered and read, and the status check's schedule (MV70–MV74). */
  delivered_at: Date | null;
  read_at: Date | null;
  next_check_at: Date | null;
  checks: number;
  /** The key the last send went under, `<link id>:<key version>`, and whether its outcome is unclear (MV81). */
  key_ref: string | null;
  send_unclear: boolean;
  /** What a started automation last reported (0126, MV169, MV170): its steps, the wait it is at, and the looks a wait gave it. */
  steps: StoredRunStep[] | null;
  waiting_until: Date | null;
  wait_looks: number;
}

/**
 * A claimed run: what the worker reads of it (not the stored rule, nor the timestamps), with how
 * long after it was due the claim took it.
 */
export type ClaimedActionRun = Pick<
  ActionRunRecord,
  'id' | 'tenant_id' | 'account_id' | 'action_kind' | 'payload' | 'status' | 'reason' | 'tries' | 'idempotency_key'
  | 'key_ref' | 'send_unclear'
> & { due_lag_seconds: number };

/** What one try's answer from MagickVoice leaves on a run (0083, MV69): kept so support can name it. */
export interface ActionRunTransportAnswer {
  requestId: string | null;
  /** The transport's code of the failure (`validation_failed`, `timeout`, ...). */
  code: string | null;
  retryable: boolean | null;
  /**
   * Whether MagickVoice may have sent the message all the same (MV81): a timeout, no connection, a
   * 5xx, a 409 `conflict`. Absent: false, a definite answer. Kept as `send_unclear`.
   */
  unclear?: boolean;
  /** MagickVoice's id for a message it accepted and then failed (MV71): kept as `external_id`. */
  externalId?: string | null;
}

/** A send MagickVoice accepted (MV70): the run's status for the message's, and when to look at it next. */
export interface ActionRunAccepted {
  requestId: string | null;
  status: 'sent' | 'delivered' | 'read';
  /** When the status check first reads it; null: not followed (read already). */
  nextCheckAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  /** A started automation's steps and wait, when its answer says them (MV169, MV170). */
  progress?: AutomationRunProgress;
}

/** What a started automation reports of itself (MV169, MV170), and the looks its waits have used. */
export interface AutomationRunProgress {
  /** Null: not reported; what the run already holds is kept. */
  steps: StoredRunStep[] | null;
  waitingUntil: Date | null;
  waitLooks: number;
}

/** A run the status check claimed (MV74): what it reads to ask MagickVoice and to fence its write. */
export interface ClaimedStatusCheck {
  id: string;
  tenant_id: string;
  account_id: string;
  external_id: string;
  /** A message's (MV73) or a started automation's (MV127): which read the look makes. */
  action_kind: AgencyAutomationActionKind;
  status: 'sent' | 'delivered';
  sent_at: Date;
  /** The status reads made, this one included: the fence. */
  checks: number;
  /** The looks a wait gave it beyond the schedule's, and when the wait it last said it is at ends (MV170). */
  wait_looks: number;
  waiting_until: Date | null;
}

/** What one status check writes (MV72, MV73): never a move backwards (the SQL holds it too). */
export interface ActionRunStatusMove {
  status: 'sent' | 'delivered' | 'read' | 'failed';
  reason: string | null;
  detail: string | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  /** Null: the checks stop (a final status, or the ceiling). */
  nextCheckAt: Date | null;
  /** The answer's request id, when MagickVoice was asked. */
  requestId: string | null;
}

/**
 * MV72's rule in SQL, the one definition the status check's write and the event receiver's share:
 * may a run whose `status` is `sent` or `delivered` take the status `to` (a parameter reference)?
 * Staying put, or `read`, or `delivered` from `sent`, or `failed` from `sent` only: a message
 * MagickVoice has said was delivered reached the customer. The caller also holds `status IN ('sent',
 * 'delivered')`.
 */
export const movesForwardSql = (to: string): string =>
  `(${to} = status OR ${to} = 'read' OR (${to} = 'delivered' AND status = 'sent') OR (${to} = 'failed' AND status = 'sent'))`;

/** What applying one event to a run did (MV112, MV116). */
export type ActionRunEventResult =
  /** The run moved. */
  | 'applied'
  /** The run is there but the event moves nothing (behind it, the same status, or a run already final). */
  | 'unchanged'
  /**
   * No run of this tenant and account, of this action, with this id and (when it has one) this
   * MagickVoice id; or a run no send was ever begun for (MV113 amended: no genuine event names it).
   */
  | 'unknown_run'
  /** The run's send is in flight (`sending` inside its lease): the event is early, and asked again later (MV113). */
  | 'not_ready';

/** {@link ClaimedActionRun}'s columns, from alias `r`. */
const CLAIMED_COLUMNS = `r.id::text AS id, r.tenant_id::text AS tenant_id, r.account_id::text AS account_id,
  r.action_kind, r.payload, r.status, r.reason, r.tries, r.idempotency_key, r.key_ref, r.send_unclear`;

/** What an enqueue inserts: a run to send (`pending`) or one never sendable (`skipped`). */
export interface ActionRunInsert {
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  rule: AgencyAutomationRule;
  trigger: AgencyAutomationTriggerKind;
  call_type: AgencyAutomationCallType;
  action_kind: AgencyAutomationActionKind;
  attempt_id: string | null;
  /**
   * The transition's instant, stored to the millisecond (MV31): the campaign row's timestamp holds
   * microseconds, a JS `Date` only milliseconds, so the two spellings of one transition are one key.
   */
  transition_at: Date | string | null;
  payload: Record<string, unknown>;
  status: 'pending' | 'skipped';
  reason?: string | null;
  detail?: string | null;
  /**
   * When a pending run is first due; absent or null: now. A run written outside the contact's
   * calling hours is due at the window's next opening (MV52).
   */
  next_attempt_at?: Date | null;
  /**
   * The contact whose turn a pending run needs, on a rule that runs once per contact (`hours` null)
   * or once in so many hours (MV162); absent: the rule runs after every call.
   */
  turn?: { contact_id: string; hours: number | null };
}

/** A run {@link ActionRunRepository.insertMany} wrote. */
export interface InsertedActionRun {
  id: string;
  rule_id: string;
  trigger: AgencyAutomationTriggerKind;
  status: 'pending' | 'skipped';
  /** A skip's reason, or a deferred run's (MV49); null for a run due now. */
  reason: string | null;
}

/** `steps` as the JSONB parameter takes it: text, since `pg` would send a JS array as a Postgres one. */
const stepsParam = (steps: StoredRunStep[] | null | undefined): string | null => (steps ? JSON.stringify(steps) : null);
/** {@link AutomationRunProgress}'s three parameters: `steps`, `waiting_until`, `wait_looks`. */
const progressParams = (p: AutomationRunProgress | undefined): [string | null, Date | null, number] =>
  [stepsParam(p?.steps), p?.waitingUntil ?? null, p?.waitLooks ?? 0];

/** `reason` / `detail` as the columns hold them (64 and 500 characters). */
function clip(value: string | null | undefined, max: number): string | null {
  return value == null ? null : value.slice(0, max);
}

/** The row as {@link ActionRunRecord}, from alias `r`. */
export const ACTION_RUN_COLUMNS = `r.id::text AS id, r.tenant_id::text AS tenant_id, r.account_id::text AS account_id,
  r.campaign_id::text AS campaign_id, r.rule_id, r.rule, r.trigger, r.call_type, r.action_kind,
  r.attempt_id::text AS attempt_id, r.transition_at, r.payload, r.status, r.reason, r.detail, r.tries,
  r.next_attempt_at, r.claimed_at, r.external_id, r.idempotency_key, r.sent_at, r.finished_at, r.created_at,
  r.updated_at, r.request_id, r.error_code, r.retryable, r.delivered_at, r.read_at, r.next_check_at,
  r.checks, r.key_ref, r.send_unclear, r.steps, r.waiting_until, r.wait_looks`;

/**
 * The most claims a followed run takes (the `checks` column's CHECK, 0083). The status check stops
 * following a run at {@link ACTION_RUN_CHECKS_STOP_AT} (`next_check_at` NULL), and the claim itself
 * stops one that reaches this cap, so `checks` always moves on a claim and the fence on it always
 * changes: two claims never share a value.
 */
export const ACTION_RUN_CHECKS_CAP = 1000;
/** Where the status check stops following a run, one claim before the cap. */
export const ACTION_RUN_CHECKS_STOP_AT = ACTION_RUN_CHECKS_CAP - 1;

/**
 * The status check's claim (MV74, MV82). `$1` the batch, `$2` at most this many runs of one linked
 * account (tenant and account) in a pass, its own pace, `$3` the lease in milliseconds.
 *
 * Per account over ALL its due runs, never inside a global window: `accounts` walks the distinct
 * accounts with followed runs by a loose index scan of `idx_agency_action_runs_check_due`
 * (tenant_id, account_id, next_check_at, id) — one index probe per account, whatever each holds —
 * and `picked` takes each account's `$2` oldest due runs from the same index (a LATERAL range read
 * per account, `FOR UPDATE SKIP LOCKED`), then the batch's `$1` oldest of those. So one account's
 * backlog, however large, costs `$2` rows and never hides another account's due run.
 *
 * The claim moves `next_check_at` on by the lease (a check whose process died is picked again once
 * it lapses) and bumps `checks`, which fences the check's write.
 */
export const ACTION_RUN_STATUS_CLAIM_SQL = `
  WITH RECURSIVE accounts AS (
    (SELECT r.tenant_id, r.account_id FROM agency_action_runs r
      WHERE r.next_check_at IS NOT NULL AND r.status IN ('sent', 'delivered')
      ORDER BY r.tenant_id, r.account_id
      LIMIT 1)
    UNION ALL
    SELECT n.tenant_id, n.account_id FROM accounts a
     CROSS JOIN LATERAL (
       SELECT r.tenant_id, r.account_id FROM agency_action_runs r
        WHERE r.next_check_at IS NOT NULL AND r.status IN ('sent', 'delivered')
          AND (r.tenant_id, r.account_id) > (a.tenant_id, a.account_id)
        ORDER BY r.tenant_id, r.account_id
        LIMIT 1) n
  ), per_account AS MATERIALIZED (
    SELECT p.id, p.next_check_at FROM accounts a
     CROSS JOIN LATERAL (
       SELECT r.id, r.next_check_at FROM agency_action_runs r
        WHERE r.tenant_id = a.tenant_id AND r.account_id = a.account_id
          AND r.next_check_at IS NOT NULL AND r.status IN ('sent', 'delivered') AND r.next_check_at <= now()
        ORDER BY r.next_check_at, r.id
        LIMIT $2::int
        FOR UPDATE OF r SKIP LOCKED) p
  ), picked AS MATERIALIZED (
    SELECT id FROM per_account ORDER BY next_check_at, id LIMIT $1::int
  )
  UPDATE agency_action_runs r
     SET next_check_at = CASE WHEN r.checks + 1 >= ${ACTION_RUN_CHECKS_CAP} THEN NULL
                              ELSE now() + make_interval(secs => $3::double precision / 1000) END,
         checks = r.checks + 1, updated_at = now()
    FROM picked
   WHERE r.id = picked.id
  RETURNING r.id::text AS id, r.tenant_id::text AS tenant_id, r.account_id::text AS account_id, r.external_id, r.action_kind,
            r.status, r.sent_at, r.checks, r.wait_looks, r.waiting_until`;

/**
 * "A send in the last minute" (MV54), the one definition the claim's room and the pace's read
 * (`recentSends`) share: a run MagickVoice accepted (`sent_at`) less than a minute ago,
 * `idx_agency_action_runs_pace`. `alias` the table's, with its dot.
 */
const sentInTheLastMinute = (alias = '') => `${alias}sent_at > now() - interval '1 minute'`;
const SENT_IN_THE_LAST_MINUTE = sentInTheLastMinute();

/** What a pass claims, and how much of it (`claimDue`). */
export interface ActionRunClaimOptions {
  /** The WhatsApp sends per linked account per minute (MV54); null or absent: no pace. */
  sendsPerMinute?: number | null;
  /** The automations started per linked account per minute, counted apart (MV164); null or absent: no pace. */
  startsPerMinute?: number | null;
  /** Only runs of this kind; absent: both. */
  actionKind?: AgencyAutomationActionKind;
  /** At most this many runs of one account and kind in the pass; absent: the batch. */
  perAccount?: number | null;
}

/** A run the claim may take: due `pending`, or `sending` whose lease (`$2`, ms) lapsed. */
const CLAIMABLE = (alias: string) => `((${alias}.status = 'pending' AND ${alias}.next_attempt_at <= now())
        OR (${alias}.status = 'sending' AND ${leaseLapsedSql(`${alias}.`, '$2')}))`;

/**
 * MV98's limit in SQL: the campaign (`alias`, with its dot) was stopped `param` hours or more ago,
 * by its Stop time (`stopping_at`, else `ended_at`); neither on record counts as passed.
 * `unclearAfterStopPassed` (`action-run-safety.ts`) is the same rule for the send's judge.
 */
const stoppedPastSql = (alias: string, param: string): string =>
  `(COALESCE(${alias}stopping_at, ${alias}ended_at) IS NULL
                 OR COALESCE(${alias}stopping_at, ${alias}ended_at) <= now() - make_interval(hours => ${param}::int))`;

/**
 * The claim (module note). `$1` the batch, `$2` the lease in milliseconds, `$3` the pace of the
 * WhatsApp sends and `$4` of the automation starts (each per linked account per minute, MV54, MV164;
 * null: no pace), `$5` the one kind of run to claim (null: both), `$6` the most runs of one account and
 * kind (null: the batch). Per account AND KIND with work due, as the status check's claim is per
 * account: at most its room, its kind's pace less its runs of that kind sent in the last minute
 * (`sentInTheLastMinute`, the pace's own definition), of its due `pending` rows and lapsed leases,
 * oldest due first; then the batch's oldest of those. An account at one pace has none of that kind
 * claimed and the other kind goes on, and one busy account never takes another's turn (no claim, no
 * deferral written back, every pass). The worker's own pace check before each send stays a backstop:
 * a second process claiming at the same moment.
 */
export const ACTION_RUN_CLAIM_SQL = `
  WITH due_accounts AS MATERIALIZED (
    SELECT DISTINCT r.tenant_id, r.account_id, r.action_kind,
           CASE WHEN r.action_kind = 'run_automation' THEN $4::int ELSE $3::int END AS pace
      FROM agency_action_runs r
     WHERE ${CLAIMABLE('r')} AND ($5::varchar IS NULL OR r.action_kind = $5::varchar)
  ), per_account AS MATERIALIZED (
    SELECT p.id, p.next_attempt_at FROM due_accounts a
     CROSS JOIN LATERAL (
       SELECT LEAST($6::int, CASE WHEN a.pace IS NULL THEN $1::int
                   ELSE GREATEST(0, a.pace - (SELECT count(*)::int FROM agency_action_runs s
                                               WHERE s.tenant_id = a.tenant_id AND s.account_id = a.account_id
                                                 AND s.action_kind = a.action_kind AND ${sentInTheLastMinute('s.')}))
              END) AS room) room
     CROSS JOIN LATERAL (
       SELECT r.id, r.next_attempt_at FROM agency_action_runs r
        WHERE r.tenant_id = a.tenant_id AND r.account_id = a.account_id AND r.action_kind = a.action_kind AND ${CLAIMABLE('r')}
        ORDER BY r.next_attempt_at, r.id
        LIMIT room.room
        FOR UPDATE OF r SKIP LOCKED) p
  ), picked AS MATERIALIZED (
    SELECT id FROM per_account ORDER BY next_attempt_at, id LIMIT $1::int
  )
  UPDATE agency_action_runs r
     SET status = 'sending', claimed_at = now(), tries = r.tries + 1, updated_at = now()
    FROM picked
   WHERE r.id = picked.id
  RETURNING ${CLAIMED_COLUMNS},
            GREATEST(0, EXTRACT(EPOCH FROM (now() - r.next_attempt_at)))::float8 AS due_lag_seconds`;

/** The fence every write after a claim carries: the run is still `sending` under the claimed `tries`. */
const FENCE = `id = $1::uuid AND status = 'sending' AND tries = $2::smallint`;

/**
 * The send's answer columns (0083, MV69, MV81), parameters `$6`–`$11` of a fenced write: `$6` whether
 * an answer was given (else the columns keep what they hold), then its request id, code,
 * `retryable`, whether the send's outcome is still unclear (`send_unclear`), and MagickVoice's id for
 * a message it accepted and then failed (`external_id`, kept when absent).
 */
const ANSWER_SET = `request_id = CASE WHEN $6::boolean THEN $7 ELSE request_id END,
              error_code = CASE WHEN $6::boolean THEN $8 ELSE error_code END,
              retryable = CASE WHEN $6::boolean THEN $9::boolean ELSE retryable END,
              send_unclear = CASE WHEN $6::boolean THEN $10::boolean ELSE send_unclear END,
              external_id = COALESCE($11, external_id)`;

function answerParams(answer: ActionRunTransportAnswer | undefined): unknown[] {
  return answer
    ? [true, clip(answer.requestId, 128), clip(answer.code, 64), answer.retryable, answer.unclear === true, clip(answer.externalId, 128)]
    : [false, null, null, null, null, null];
}

/** What the enqueue reads of one attempt, its contact, its campaign and its agent. */
export interface ActionRunAttemptFacts {
  attempt_id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  campaign_name: string;
  automation_rules: unknown;
  state: string;
  outcome: string | null;
  disposition_code: string | null;
  auto_disposition_code: string | null;
  attempt_number: number;
  talk_seconds: number;
  phone_e164: string;
  context: Record<string, unknown> | null;
  agent_name: string | null;
  /** The variable catalogue's call facts (MV64): the outcome's notes, call-back and promise, and the call's end. */
  notes: string | null;
  callback_at: Date | null;
  ended_at: Date | null;
  /** `YYYY-MM-DD` and a decimal string, as the columns' text. */
  promise_date: string | null;
  promise_amount: string | null;
  /** The safety checks' inputs (MV49): the contact, its zone, the campaign's status, catalogue and calling window. */
  contact_id: string;
  contact_timezone: string | null;
  campaign_status: string;
  disposition_catalog: unknown;
  calling_window_start: string;
  calling_window_end: string;
  calling_days: number[];
  default_timezone: string;
  /** The database's `now()`: the clock the claim compares `next_attempt_at` with, so the checks judge by it too (MV52). */
  db_now: Date;
}

/**
 * What the worker's safety checks read of one run just before its send (MV49): the run's subject,
 * its campaign's status, catalogue and calling window, and the call's contact and outcome. A
 * campaign trigger's run has no call: the call's fields are null. A call's run whose attempt row is
 * gone (the call data's retention purge) has no contact either.
 */
export interface ActionRunSendFacts {
  run_id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  trigger: AgencyAutomationTriggerKind;
  action_kind: AgencyAutomationActionKind;
  attempt_id: string | null;
  payload_to: string | null;
  payload_template: string | null;
  campaign_status: string;
  disposition_catalog: unknown;
  calling_window_start: string;
  calling_window_end: string;
  calling_days: number[];
  default_timezone: string;
  /** Null when the run has no call, or its call (or contact) row is gone. */
  contact_id: string | null;
  phone_e164: string | null;
  contact_timezone: string | null;
  disposition_code: string | null;
  auto_disposition_code: string | null;
  /** When Stop was pressed (`stopping_at`, else `ended_at`); null while the campaign was never stopped (MV98). */
  campaign_stopped_at: Date | null;
  /** The database's `now()` (MV52). */
  db_now: Date;
}

/** The statuses a run that may still be sent, or was sent, holds: what the per-contact cap counts (MV53). */
const CAP_COUNTED_AT_ENQUEUE = ['pending', 'sending', 'sent', 'delivered', 'read'] as const;
/**
 * Just before a send, what MagickVoice accepted counts in the window, and a `sending` run ahead of
 * this one (it may have been accepted, its `markSent` lost); a pending run never does, so two never
 * block each other.
 */
const CAP_COUNTED_AT_SEND = ['sent', 'delivered', 'read'] as const;

/** What the enqueue reads of one campaign for a transition. */
export interface ActionRunCampaignFacts {
  campaign_id: string;
  tenant_id: string;
  account_id: string;
  campaign_name: string;
  automation_rules: unknown;
}

/** A started automation's look, as {@link ActionRunRepository.recordAutomationRunCheck} writes it (MV127). */
export interface AutomationRunCheckWrite {
  status: 'sent' | 'delivered' | 'failed' | 'cancelled';
  reason: string | null;
  detail: string | null;
  nextCheckAt: Date | null;
  requestId: string | null;
  progress: AutomationRunProgress;
}

/**
 * MV98's sweep ({@link ActionRunRepository.cancelUnclearAfterStop}), exported so its plan on
 * `idx_agency_action_runs_unclear` (0085) is pinned against this very statement. `$1` the hours,
 * `$2` a message's line, `$3` the lease in ms, `$4` the batch, `$5` an automation's line.
 */
export const ACTION_RUN_UNCLEAR_SWEEP_SQL = `WITH picked AS MATERIALIZED (
         SELECT r.id
           FROM agency_action_runs r
           JOIN agency_campaigns k ON k.id = r.campaign_id
          WHERE r.send_unclear AND r.status IN ('pending', 'sending') AND r.attempt_id IS NOT NULL
            AND (r.status = 'pending'
                 OR ${leaseLapsedSql('r.', '$3')})
            AND k.status IN ('stopping', 'stopped')
            AND ${stoppedPastSql('k.', '$1')}
          ORDER BY r.id
          LIMIT $4::int
          FOR UPDATE OF r SKIP LOCKED
       )
       UPDATE agency_action_runs t
          SET status = 'cancelled', reason = 'unclear_send_after_stop',
              detail = CASE WHEN t.action_kind = 'run_automation' THEN $5 ELSE $2 END,
              finished_at = now(), updated_at = now()
         FROM picked
        WHERE t.id = picked.id AND t.send_unclear
          AND (t.status = 'pending'
               OR (t.status = 'sending' AND ${leaseLapsedSql('t.', '$3')}))`;

/**
 * When a send a verified event proves landed happened (MV113 amended): the event's `occurred_at`
 * (`$4` of {@link ActionRunRepository.recordLanded}), never later than the database's now; now when
 * the event gave none.
 */
const LANDED_AT = 'LEAST(COALESCE($4::timestamptz, now()), now())';

export class ActionRunRepository {
  /**
   * One attempt with what its rules read (MV27): its contact's number and roster row, its campaign's
   * name and rules, and the name of the agent whose call it was (the session's agent: display name
   * trimmed, else email, never their number's ending, as it may go to the customer; none for a
   * deleted user). Talk seconds are the column, else the agent's leg
   * (`ended_at - bridged_at`), else 0. Null when there is no such attempt, or its campaign has no
   * rules (nothing can fire, so the contact and the agent are not read).
   */
  async readAttemptFacts(attemptId: string, opts: { client?: Queryable } = {}): Promise<ActionRunAttemptFacts | null> {
    const { rows } = await (opts.client ?? getPool()).query<ActionRunAttemptFacts>(
      `SELECT a.id::text AS attempt_id, a.tenant_id::text AS tenant_id, a.account_id::text AS account_id,
              a.campaign_id::text AS campaign_id, k.name AS campaign_name, k.automation_rules,
              a.state, a.outcome, a.disposition_code, a.auto_disposition_code, a.attempt_number,
              a.notes, a.callback_at, a.ended_at, a.promise_date::text AS promise_date, a.promise_amount::text AS promise_amount,
              COALESCE(a.talk_seconds,
                       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (a.ended_at - a.bridged_at))))::int,
                       0) AS talk_seconds,
              c.phone_e164, c.context,
              c.id::text AS contact_id, c.timezone AS contact_timezone,
              k.status AS campaign_status, k.disposition_catalog, k.calling_window_start::text AS calling_window_start,
              k.calling_window_end::text AS calling_window_end, k.calling_days, k.default_timezone,
              now() AS db_now,
              (SELECT ${personOutsideNameSql('u', 'a.tenant_id')}
                 FROM agency_agent_sessions s JOIN users u ON u.id = s.agent_user_id
                WHERE s.id = a.reserved_agent_id AND u.status <> 'deleted') AS agent_name
         FROM agency_call_attempts a
         JOIN agency_contacts c ON c.id = a.contact_id
         JOIN agency_campaigns k ON k.id = a.campaign_id
        WHERE a.id = $1::uuid AND jsonb_array_length(k.automation_rules) > 0`,
      [attemptId],
    );
    return rows[0] ?? null;
  }

  /** One campaign's name and rules, for a transition. Null when there is no such campaign. */
  async readCampaignFacts(campaignId: string, opts: { client?: Queryable } = {}): Promise<ActionRunCampaignFacts | null> {
    const { rows } = await (opts.client ?? getPool()).query<ActionRunCampaignFacts>(
      `SELECT id::text AS campaign_id, tenant_id::text AS tenant_id, account_id::text AS account_id,
              name AS campaign_name, automation_rules
         FROM agency_campaigns WHERE id = $1::uuid`,
      [campaignId],
    );
    return rows[0] ?? null;
  }

  /**
   * Insert the runs in one statement, each `ON CONFLICT DO NOTHING`: a run a de-dup key already
   * holds (or a repeat within `runs`) writes nothing and is missing from the answer, so the
   * duplicates are `runs.length` less the rows answered. With `client`, on the caller's
   * transaction (phase 2's save sites write the runs with the outcome).
   *
   * A pending run with a `turn` (MV162) then takes its contact's turn of the rule, in the same
   * transaction; one that finds it held is written `skipped` (`already_ran_for_contact`) and answered
   * so. Without `client` such an insert opens a transaction of its own.
   */
  async insertMany(runs: readonly ActionRunInsert[], opts: { client?: Queryable } = {}): Promise<InsertedActionRun[]> {
    const turns = new Map(runs.flatMap((run) => (run.turn && run.status === 'pending' ? [[run.rule.id, run]] : [])));
    if (turns.size === 0) return this.insertRows(runs, opts.client ?? getPool());
    const { client } = opts;
    if (!client) return withTransaction((tx) => this.insertMany(runs, { client: tx }), { pool: getPool() });
    const inserted = await this.insertRows(runs, client);
    // Only a run this call wrote asks for a turn: a duplicate's was asked for when it was written.
    const held = await takeTurns(client, inserted.flatMap((row) => {
      const run = row.status === 'pending' ? turns.get(row.rule_id) : undefined;
      return run?.turn ? [{
        runId: row.id, ruleId: row.rule_id, contactId: run.turn.contact_id, hours: run.turn.hours,
        campaignId: run.campaign_id, tenantId: run.tenant_id, accountId: run.account_id,
      }] : [];
    }));
    return inserted.map((row) => (held.has(row.id) ? { ...row, status: 'skipped', reason: 'already_ran_for_contact' } : row));
  }

  /** {@link insertMany}'s one insert, on `db`. */
  private async insertRows(runs: readonly ActionRunInsert[], db: Queryable): Promise<InsertedActionRun[]> {
    if (runs.length === 0) return [];
    const rows = runs.map((run) => ({
      tenant_id: run.tenant_id, account_id: run.account_id, campaign_id: run.campaign_id, rule_id: run.rule.id, rule: run.rule,
      trigger: run.trigger, call_type: run.call_type, action_kind: run.action_kind, attempt_id: run.attempt_id,
      transition_at: run.transition_at instanceof Date ? run.transition_at.toISOString() : run.transition_at,
      payload: run.payload, status: run.status, reason: clip(run.reason, 64), detail: clip(run.detail, 500),
      next_attempt_at: run.next_attempt_at ? run.next_attempt_at.toISOString() : null,
    }));
    const { rows: inserted } = await db.query<InsertedActionRun>(
      `INSERT INTO agency_action_runs AS r
         (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
          attempt_id, transition_at, payload, status, reason, detail, finished_at, next_attempt_at)
       SELECT x.tenant_id, x.account_id, x.campaign_id, x.rule_id, x.rule, x.trigger, x.call_type, x.action_kind,
              x.attempt_id, date_trunc('milliseconds', x.transition_at), x.payload, x.status, x.reason, x.detail,
              CASE WHEN x.status = 'skipped' THEN now() END, COALESCE(x.next_attempt_at, now())
         FROM jsonb_to_recordset($1::jsonb) AS x(
                tenant_id uuid, account_id uuid, campaign_id uuid, rule_id varchar, rule jsonb, trigger varchar,
                call_type varchar, action_kind varchar, attempt_id uuid, transition_at timestamptz, payload jsonb,
                status varchar, reason varchar, detail varchar, next_attempt_at timestamptz)
       ON CONFLICT DO NOTHING
       RETURNING r.id::text AS id, r.rule_id, r.trigger, r.status, r.reason`,
      [JSON.stringify(rows)],
    );
    return inserted;
  }

  /**
   * Claim up to `limit` due runs (module note): each comes back `sending`, its `tries` bumped. An
   * account at a kind's pace has none of that kind claimed (MV54, MV164).
   */
  async claimDue(limit: number, leaseMs: number, opts: ActionRunClaimOptions & { client?: Queryable } = {}): Promise<ClaimedActionRun[]> {
    const { rows } = await (opts.client ?? getPool()).query<ClaimedActionRun>(ACTION_RUN_CLAIM_SQL,
      [limit, leaseMs, opts.sendsPerMinute ?? null, opts.startsPerMinute ?? null, opts.actionKind ?? null, opts.perAccount ?? null]);
    return rows;
  }

  /**
   * Renew the claim's lease right before a send (MV36), and record the key it goes under (MV81):
   * `key_ref`, and `send_unclear` set until MagickVoice's answer clears it. `fenced` when the run
   * was claimed again.
   *
   * With `afterStop` (MV98), the last write before the send is also the time limit's last word, by
   * the database's clock and in the same statement: a call's run whose last send is unclear, on a
   * campaign stopped `afterStop.hours` or more ago (`stopping_at`, else `ended_at`; neither on
   * record counts as passed), is `cancelled` (`unclear_send_after_stop`, `afterStop.detail`)
   * instead of renewed, and the answer says so: the worker sends nothing. So however long a pass
   * takes after its safety read, no such run is sent past the limit.
   */
  async renewLease(
    id: string, tries: number, keyRef: string, afterStop?: { hours: number; detail: string },
  ): Promise<'renewed' | 'fenced' | 'unclear_send_after_stop'> {
    const { rows } = await getPool().query<{ past: boolean }>(
      `WITH target AS (
         SELECT r.id,
                ($4::int IS NOT NULL AND r.send_unclear AND r.attempt_id IS NOT NULL
                 AND k.status IN ('stopping', 'stopped')
                 AND ${stoppedPastSql('k.', '$4')}) AS past
           FROM agency_action_runs r
           JOIN agency_campaigns k ON k.id = r.campaign_id
          WHERE r.id = $1::uuid AND r.status = 'sending' AND r.tries = $2::smallint
       )
       UPDATE agency_action_runs t
          SET status = CASE WHEN target.past THEN 'cancelled' ELSE t.status END,
              reason = CASE WHEN target.past THEN 'unclear_send_after_stop' ELSE t.reason END,
              detail = CASE WHEN target.past THEN $5 ELSE t.detail END,
              finished_at = CASE WHEN target.past THEN now() ELSE t.finished_at END,
              claimed_at = CASE WHEN target.past THEN t.claimed_at ELSE now() END,
              key_ref = CASE WHEN target.past THEN t.key_ref ELSE $3 END,
              send_unclear = CASE WHEN target.past THEN t.send_unclear ELSE true END,
              updated_at = now()
         FROM target
        WHERE t.id = target.id AND t.status = 'sending' AND t.tries = $2::smallint
      RETURNING target.past`,
      [id, tries, keyRef.slice(0, 80), afterStop?.hours ?? null, clip(afterStop?.detail ?? null, 500)],
    );
    if (rows.length === 0) return 'fenced';
    return rows[0]!.past ? 'unclear_send_after_stop' : 'renewed';
  }

  /**
   * MV98's sweep: cancel the call runs whose last send is unclear (`send_unclear`) and whose
   * campaign was stopped `hours` or more ago (`stopping_at`, else `ended_at`; neither on record
   * counts as passed), while they wait: `pending` (due now or later, waiting out a backoff or a
   * deferral) or `sending` with a lapsed lease (no send in flight, MV36); never a `sending` run
   * inside its lease. `cancelled`, `unclear_send_after_stop`, `detail`. At most `limit` a call,
   * picked `FOR UPDATE SKIP LOCKED` (a run the worker holds is left to its fenced writes).
   * Reads `idx_agency_action_runs_unclear` (0085), which holds only the runs whose send is unclear
   * and not finished. A lease is `leaseMs`, the claim's (the worker passes its own, as to
   * {@link claimDue}). Answers how many were cancelled.
   */
  async cancelUnclearAfterStop(
    hours: number, detail: Record<AgencyAutomationActionKind, string>, leaseMs: number, limit = 500,
  ): Promise<number> {
    const { rowCount } = await getPool().query(ACTION_RUN_UNCLEAR_SWEEP_SQL,
      [hours, clip(detail.whatsapp_template, 500), leaseMs, limit, clip(detail.run_automation, 500)]);
    return rowCount ?? 0;
  }

  /**
   * MagickVoice accepted it (MV70): `sent` (or the message's `delivered` / `read`), its id, the
   * answer's request id and when the status check first reads it; the
   * last failure's code cleared. Without `accepted`: `sent`, not followed. False when fenced.
   */
  async markSent(id: string, tries: number, externalId: string, accepted?: ActionRunAccepted): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = $4, external_id = $3, reason = NULL, detail = NULL, error_code = NULL, retryable = NULL, send_unclear = false,
              request_id = $5, next_check_at = $6::timestamptz, delivered_at = $7::timestamptz,
              read_at = $8::timestamptz, steps = $9::jsonb, waiting_until = $10::timestamptz, wait_looks = $11::smallint, checks = 0, sent_at = now(), finished_at = now(), updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, externalId.slice(0, 128), accepted?.status ?? 'sent', clip(accepted?.requestId, 128),
        accepted?.nextCheckAt ?? null, accepted?.deliveredAt ?? null, accepted?.readAt ?? null,
        ...progressParams(accepted?.progress)],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * A started automation's first look brought forward to `at` (MV172), when it is still to come:
   * nothing has looked at the run, it is at no known wait, and the look is due later than `at`.
   */
  async bringFirstLookForward(id: string, at: Date): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs SET next_check_at = $2::timestamptz, updated_at = now()
        WHERE id = $1::uuid AND action_kind = 'run_automation' AND status = 'sent'
          AND checks = 0 AND waiting_until IS NULL AND next_check_at > $2::timestamptz`,
      [id, at],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * MagickVoice accepted the send but no try could read its answer (MV96): `sent`, its id unknown
   * (`external_id` NULL), not followed (`next_check_at` NULL), `reason` `unexpected_response` with
   * the server's line, the answer's request id kept. Counted sent for the pace and the cap
   * (`sent_at`). False when fenced.
   */
  async markAcceptedUnread(id: string, tries: number, requestId: string | null, detail: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = 'sent', external_id = NULL, reason = 'unexpected_response', detail = $3, error_code = 'unexpected_response',
              retryable = false, send_unclear = false, request_id = COALESCE($4, request_id),
              next_check_at = NULL, checks = 0, sent_at = now(), finished_at = now(), updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, clip(detail, 500), clip(requestId, 128)],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * A retryable failure: back to `pending`, due at `nextAttemptAt`. With `answer`, MagickVoice's
   * request id, the transport's code and `retryable` are kept on the run (MV69). False when fenced.
   */
  async scheduleRetry(id: string, tries: number, nextAttemptAt: Date, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = 'pending', next_attempt_at = $3::timestamptz, reason = $4, detail = $5,
              ${ANSWER_SET}, updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, nextAttemptAt, clip(reason, 64), clip(detail, 500), ...answerParams(answer)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Failed for good; with `answer`, MagickVoice's request id, code and `retryable` kept (MV69). False when fenced. */
  async markFailed(id: string, tries: number, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean> {
    return this.finish(id, tries, 'failed', reason, detail, answer);
  }

  /** The status check's claim ({@link ACTION_RUN_STATUS_CLAIM_SQL}, MV74). */
  async claimStatusChecks(limit: number, perAccount: number, leaseMs: number): Promise<ClaimedStatusCheck[]> {
    const { rows } = await getPool().query<ClaimedStatusCheck>(ACTION_RUN_STATUS_CLAIM_SQL, [limit, perAccount, leaseMs]);
    return rows;
  }

  /**
   * One status check's write (MV72–MV74), fenced on its claim's `checks` and on the run still being
   * followed, and never backwards in SQL as well as in the caller: the status may stay, or go
   * `sent → delivered`, `→ read`, or `sent → failed` (a failure sets `finished_at`). A delivered or
   * read time is kept once known. False when fenced or refused.
   */
  async recordStatusCheck(id: string, checks: number, move: ActionRunStatusMove): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = $3, reason = $4, detail = $5,
              delivered_at = COALESCE(delivered_at, $6::timestamptz), read_at = COALESCE(read_at, $7::timestamptz),
              next_check_at = $8::timestamptz, request_id = COALESCE($9, request_id),
              finished_at = CASE WHEN $3 = 'failed' THEN now() ELSE finished_at END, updated_at = now()
        WHERE id = $1::uuid AND checks = $2::smallint AND next_check_at IS NOT NULL AND status IN ('sent', 'delivered')
          AND ${movesForwardSql('$3')}`,
      [id, checks, move.status, clip(move.reason, 64), clip(move.detail, 500), move.deliveredAt,
        move.readAt, move.nextCheckAt, clip(move.requestId, 128)],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * A started automation's look (MV127), fenced as {@link recordStatusCheck} is on its claim's
   * `checks` and on the run still followed: still running, `sent` looked at again at `nextCheckAt`
   * (null: the checks stop, the run left "Started"); finished, its outcome as its
   * `automation_run.finished` would write it (MV116), from `sent` only. The one look after it finished
   * (MV170) writes `delivered` over `delivered`: its steps move, its times and its outcome do not.
   * Steps not reported leave those kept. False when fenced or refused.
   */
  async recordAutomationRunCheck(id: string, checks: number, look: AutomationRunCheckWrite): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = $3::varchar, reason = $4, detail = $5,
              delivered_at = CASE WHEN $3::varchar = 'delivered' THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
              next_check_at = $6::timestamptz, request_id = COALESCE($7, request_id),
              steps = COALESCE($8::jsonb, steps), waiting_until = $9::timestamptz, wait_looks = $10::smallint,
              finished_at = CASE WHEN $3::varchar = 'sent' OR status = 'delivered' THEN finished_at ELSE now() END, updated_at = now()
        WHERE id = $1::uuid AND checks = $2::smallint AND next_check_at IS NOT NULL
          AND (status = 'sent' OR (status = 'delivered' AND $3::varchar = 'delivered'))
          AND action_kind = 'run_automation'`,
      [id, checks, look.status, clip(look.reason, 64), clip(look.detail, 500), look.nextCheckAt, clip(look.requestId, 128),
        ...progressParams(look.progress)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Dropped before a send, or (with `answer`) cancelled on MagickVoice at once (MV116). False when fenced. */
  async markCancelled(id: string, tries: number, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean> {
    return this.finish(id, tries, 'cancelled', reason, detail, answer);
  }

  /**
   * The run an event names, locked for the event's transaction (MV112, MV116): by its id (the event's
   * `idempotency_key` is `run_<id>`), the link's tenant and account, and the action, so a link of
   * another account can never reach it. A run with MagickVoice's id set must carry the event's.
   * The lock also keeps the worker's claim (`SKIP LOCKED`) off it while the event is applied.
   *
   * `stage` (MV113 amended): `recorded`, the run was recorded sent (`sent_at` set; the event moves it
   * forward by the usual rule); `in_flight`, a `sending` run inside its lease (its worker's write is
   * coming: the event is early); `landed`, a send under its key was begun (`key_ref` set) and the run
   * was never recorded sent: waiting again (`pending`), its worker gone (`sending`, its lease
   * lapsed), or closed without MagickVoice's answer (MV81's key replaced, the tries used, MV98's limit,
   * a later check), so the signed event is the proof the send landed and records it; `never_sent`,
   * no send was ever begun, so no genuine event can name it.
   */
  private async lockEventRun(
    client: Queryable,
    input: { tenantId: string; accountId: string; runId: string; actionKind: AgencyAutomationActionKind; externalId: string },
  ): Promise<{ status: AgencyActionRunStatus; stage: 'recorded' | 'in_flight' | 'landed' | 'never_sent' } | null> {
    const { rows } = await client.query<{ status: AgencyActionRunStatus; external_id: string | null; stage: 'recorded' | 'in_flight' | 'landed' | 'never_sent' }>(
      `SELECT status, external_id,
              CASE WHEN sent_at IS NOT NULL THEN 'recorded'
                   WHEN status = 'sending' AND ${leaseHeldSql('', '$5')} THEN 'in_flight'
                   WHEN key_ref IS NOT NULL THEN 'landed'
                   ELSE 'never_sent' END AS stage
         FROM agency_action_runs
        WHERE id = $1::uuid AND tenant_id = $2::uuid AND account_id = $3::uuid AND action_kind = $4
        FOR UPDATE`,
      [input.runId, input.tenantId, input.accountId, input.actionKind, ACTION_RUN_LEASE_MS],
    );
    const row = rows[0];
    if (!row || (row.external_id !== null && row.external_id !== input.externalId)) return null;
    return { status: row.status, stage: row.stage };
  }

  /**
   * The send a verified event proves landed (MV113 amended), recorded on the receiver's transaction
   * as the worker's `markSent` would have, at the event's status: MagickVoice's id, `sent_at` and
   * `finished_at`, `send_unclear` cleared and the transport's answer columns reset, out of the
   * worker's queue (no longer `pending` or `sending`). `set` carries the status's own columns, its
   * parameters from `$5`, and may write {@link LANDED_AT}. `sent_at` (and the delivered and read
   * times `set` writes) is the event's `occurred_at`, never later than now: a late event, or one
   * read back by the sweep, does not move the send into the pace's minute, the contact cap's
   * window, the 48-hour ceiling or the run log's order as if it had just happened (MV113 amended).
   * Guarded on the stage it was locked at (never recorded sent, a send begun, not in flight).
   */
  private async recordLanded(
    client: Queryable, runId: string, externalId: string, occurredAt: string | null | undefined, set: string, values: unknown[],
  ): Promise<boolean> {
    const at = occurredAt && !Number.isNaN(Date.parse(occurredAt)) ? new Date(occurredAt) : null;
    const { rowCount } = await client.query(
      `UPDATE agency_action_runs
          SET external_id = $2, send_unclear = false, error_code = NULL, retryable = NULL,
              sent_at = ${LANDED_AT}, finished_at = now(), checks = 0, updated_at = now(), ${set}
        WHERE id = $1::uuid AND sent_at IS NULL AND key_ref IS NOT NULL
          AND NOT (status = 'sending' AND ${leaseHeldSql('', '$3')})`,
      [runId, externalId.slice(0, 128), ACTION_RUN_LEASE_MS, at, ...values],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * A `message.*` event's move (MV112), on the receiver's transaction: forward only by
   * {@link movesForwardSql} (the status check's own rule), `read` and `failed` ending the status
   * check (`next_check_at` NULL), `delivered` leaving it to look for `read`. A failure takes its
   * reason and line; a run accepted with its answer unread (MV96) takes MagickVoice's id here.
   */
  async applyMessageEvent(client: Queryable, input: {
    tenantId: string; accountId: string; runId: string; messageId: string;
    status: 'sent' | 'delivered' | 'read' | 'failed'; reason: string | null; detail: string | null;
    /** The event's `occurred_at`: a landed send's times (MV113 amended). */
    occurredAt?: string | null;
  }): Promise<ActionRunEventResult> {
    const run = await this.lockEventRun(client, { ...input, actionKind: 'whatsapp_template', externalId: input.messageId });
    if (!run || run.stage === 'never_sent') return 'unknown_run';
    if (run.stage === 'in_flight') return 'not_ready';
    if (run.stage === 'landed') {
      // The message landed at the event's status: `sent` and `delivered` are followed by the status
      // check from now (`read` and `failed` are final), a failure takes its reason and line.
      const landed = await this.recordLanded(client, input.runId, input.messageId, input.occurredAt,
        `status = $5::varchar, reason = CASE WHEN $5::varchar = 'failed' THEN $6 ELSE NULL END,
              detail = CASE WHEN $5::varchar = 'failed' THEN $7 ELSE NULL END,
              delivered_at = CASE WHEN $5::varchar IN ('delivered', 'read') THEN ${LANDED_AT} ELSE NULL END,
              read_at = CASE WHEN $5::varchar = 'read' THEN ${LANDED_AT} ELSE NULL END,
              next_check_at = CASE WHEN $5::varchar IN ('sent', 'delivered') THEN now() ELSE NULL END`,
        [input.status, clip(input.reason, 64), clip(input.detail, 500)]);
      return landed ? 'applied' : 'unchanged';
    }
    const { rowCount } = await client.query(
      `UPDATE agency_action_runs
          SET status = $2::varchar, external_id = COALESCE(external_id, $3),
              reason = CASE WHEN $2::varchar = 'failed' THEN $4 ELSE NULL END,
              detail = CASE WHEN $2::varchar = 'failed' THEN $5 ELSE NULL END,
              delivered_at = CASE WHEN $2::varchar IN ('delivered', 'read') THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
              read_at = CASE WHEN $2::varchar = 'read' THEN COALESCE(read_at, now()) ELSE read_at END,
              next_check_at = CASE WHEN $2::varchar IN ('read', 'failed') THEN NULL ELSE next_check_at END,
              finished_at = CASE WHEN $2::varchar = 'failed' THEN now() ELSE finished_at END,
              updated_at = now()
        WHERE id = $1::uuid AND status IN ('sent', 'delivered') AND $2::varchar <> status AND ${movesForwardSql('$2::varchar')}`,
      [input.runId, input.status, input.messageId.slice(0, 128), clip(input.reason, 64), clip(input.detail, 500)],
    );
    return (rowCount ?? 0) > 0 ? 'applied' : 'unchanged';
  }

  /**
   * An `automation_run.finished` event (MV116), on the receiver's transaction: a `run_automation`
   * run `sent` (started) becomes `delivered` (the console's "Completed") on `succeeded`, `failed`
   * (`automation_failed`) or `cancelled` (`automation_cancelled`) with its line; from `sent` only,
   * so a second event never moves it again. It takes the steps the event carries (MV169), is at no
   * wait any more, and is looked at once more at `lateLookAt` when that is set (MV170, a
   * `delivered` run only).
   */
  async applyAutomationRunEvent(client: Queryable, input: {
    tenantId: string; accountId: string; runId: string; automationRunId: string;
    status: 'delivered' | 'failed' | 'cancelled'; reason: string | null; detail: string | null;
    /** The event's `occurred_at`: a landed start's times (MV113 amended). */
    occurredAt?: string | null;
    steps?: StoredRunStep[] | null;
    lateLookAt?: Date | null;
  }): Promise<ActionRunEventResult> {
    const steps = stepsParam(input.steps);
    const lateLook = input.status === 'delivered' ? input.lateLookAt ?? null : null;
    const run = await this.lockEventRun(client, { ...input, actionKind: 'run_automation', externalId: input.automationRunId });
    if (!run || run.stage === 'never_sent') return 'unknown_run';
    if (run.stage === 'in_flight') return 'not_ready';
    if (run.stage === 'landed') {
      // The automation started under the run's key and has finished: its outcome, directly.
      const landed = await this.recordLanded(client, input.runId, input.automationRunId, input.occurredAt,
        `status = $5::varchar, reason = $6, detail = $7,
              delivered_at = CASE WHEN $5::varchar = 'delivered' THEN ${LANDED_AT} ELSE NULL END, read_at = NULL,
              steps = $8::jsonb, waiting_until = NULL, next_check_at = $9::timestamptz`,
        [input.status, clip(input.reason, 64), clip(input.detail, 500), steps, lateLook]);
      return landed ? 'applied' : 'unchanged';
    }
    const { rowCount } = await client.query(
      `UPDATE agency_action_runs
          SET status = $2::varchar, external_id = COALESCE(external_id, $3), reason = $4, detail = $5,
              delivered_at = CASE WHEN $2::varchar = 'delivered' THEN now() ELSE delivered_at END,
              steps = COALESCE($6::jsonb, steps), waiting_until = NULL, next_check_at = $7::timestamptz,
              finished_at = now(), updated_at = now()
        WHERE id = $1::uuid AND status = 'sent'`,
      [input.runId, input.status, input.automationRunId.slice(0, 128), clip(input.reason, 64), clip(input.detail, 500), steps, lateLook],
    );
    return (rowCount ?? 0) > 0 ? 'applied' : 'unchanged';
  }

  /**
   * The per-contact cap's count (MV53): the account's WhatsApp runs of `templateName` to `to`,
   * `idx_agency_action_runs_contact_cap`. At the enqueue every run that may still be sent counts
   * (pending, sending) with those sent, by when it was sent, else written, in the last
   * `windowHours`. Just before a send (`excludeRunId` the run itself): those MagickVoice accepted
   * in the window, and every `sending` run ahead of this one in the claim's order (`next_attempt_at`,
   * `id`), whatever its age: a send MagickVoice accepted whose `markSent` never landed (the worker
   * died) stays `sending`, and must block a second message as a sent one does. Two runs of one key
   * claimed in one pass: the first is sent, the second then counts it sent; a `pending` run never
   * counts here, so two never block each other.
   */
  async countContactCap(input: {
    tenantId: string;
    accountId: string;
    to: string;
    templateName: string;
    windowHours: number;
    stage: 'enqueue' | 'send';
    excludeRunId?: string;
  }, opts: { client?: Queryable } = {}): Promise<number> {
    const key = `r.tenant_id = $1::uuid AND r.account_id = $2::uuid AND r.action_kind = 'whatsapp_template'
          AND r.payload->>'to' = $3 AND r.payload->>'templateName' = $4`;
    const sql = input.stage === 'enqueue'
      ? `SELECT count(*)::int AS n FROM agency_action_runs r
          WHERE ${key}
            AND r.status = ANY($5::varchar[])
            AND COALESCE(r.sent_at, r.created_at) > now() - make_interval(hours => $6::int)
            AND ($7::uuid IS NULL OR r.id <> $7::uuid)`
      : `SELECT count(*)::int AS n FROM agency_action_runs r
          WHERE ${key}
            AND ($7::uuid IS NULL OR r.id <> $7::uuid)
            AND ((r.status = ANY($5::varchar[]) AND r.sent_at > now() - make_interval(hours => $6::int))
                 OR (r.status = 'sending'
                     AND ($7::uuid IS NULL
                          OR (r.next_attempt_at, r.id) < (SELECT s.next_attempt_at, s.id FROM agency_action_runs s WHERE s.id = $7::uuid))))`;
    const statuses = input.stage === 'enqueue' ? CAP_COUNTED_AT_ENQUEUE : CAP_COUNTED_AT_SEND;
    const { rows } = await (opts.client ?? getPool()).query<{ n: number }>(sql,
      [input.tenantId, input.accountId, input.to, input.templateName, statuses as unknown as string[],
        input.windowHours, input.excludeRunId ?? null]);
    return rows[0]?.n ?? 0;
  }

  /**
   * The account's runs of one kind sent in the last minute and the oldest of them (MV54, MV164),
   * `idx_agency_action_runs_pace`: at the pace, the next slot opens a minute after the oldest.
   */
  async recentSends(tenantId: string, accountId: string, actionKind: AgencyAutomationActionKind): Promise<{ sent: number; oldest: Date | null }> {
    const { rows } = await getPool().query<{ sent: number; oldest: Date | null }>(
      `SELECT count(*)::int AS sent, min(sent_at) AS oldest FROM agency_action_runs
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND action_kind = $3::varchar AND ${SENT_IN_THE_LAST_MINUTE}`,
      [tenantId, accountId, actionKind],
    );
    return { sent: rows[0]?.sent ?? 0, oldest: rows[0]?.oldest ?? null };
  }

  /** {@link ActionRunSendFacts} of the runs `runIds`, in one read, by run id; a run that is gone is missing. */
  async readSendFactsMany(runIds: readonly string[]): Promise<Map<string, ActionRunSendFacts>> {
    if (runIds.length === 0) return new Map();
    const { rows } = await getPool().query<ActionRunSendFacts>(
      `SELECT r.id::text AS run_id, r.tenant_id::text AS tenant_id, r.account_id::text AS account_id,
              r.campaign_id::text AS campaign_id, r.trigger, r.action_kind, r.attempt_id::text AS attempt_id,
              r.payload->>'to' AS payload_to, r.payload->>'templateName' AS payload_template,
              k.status AS campaign_status, k.disposition_catalog, k.calling_window_start::text AS calling_window_start,
              k.calling_window_end::text AS calling_window_end, k.calling_days, k.default_timezone,
              c.id::text AS contact_id, c.phone_e164, c.timezone AS contact_timezone,
              a.disposition_code, a.auto_disposition_code,
              COALESCE(k.stopping_at, k.ended_at) AS campaign_stopped_at, now() AS db_now
         FROM agency_action_runs r
         JOIN agency_campaigns k ON k.id = r.campaign_id
         LEFT JOIN agency_call_attempts a ON a.id = r.attempt_id
         LEFT JOIN agency_contacts c ON c.id = a.contact_id
        WHERE r.id = ANY($1::uuid[])`,
      [runIds],
    );
    return new Map(rows.map((row) => [row.run_id, row]));
  }

  /**
   * Hold a claimed run for later without counting the claim as a try (MV52, MV54): back to
   * `pending`, due at `until`, `tries` given back, for every run, one whose last send is unclear
   * (`send_unclear`) included: a deferral never sends, so it never spends a try. The tries stay
   * bounded all the same (MV37): only a claim adds one, and every claim that is not deferred ends
   * in a send begun (its try kept), a final status or a retry with the backoff (a try kept); a
   * worker that dies mid-send leaves its claim's try counted, and the claim that takes the lapsed
   * lease adds another. False when fenced.
   */
  async defer(id: string, tries: number, until: Date, reason: string, detail: string | null): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = 'pending', tries = tries - 1,
              next_attempt_at = $3::timestamptz, reason = $4, detail = $5,
              updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, until, clip(reason, 64), clip(detail, 500)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** A safety check said never to send it (MV49): `skipped`. False when fenced. */
  async markSkipped(id: string, tries: number, reason: string, detail: string | null): Promise<boolean> {
    return this.finish(id, tries, 'skipped', reason, detail);
  }

  async findById(id: string): Promise<ActionRunRecord | null> {
    const { rows } = await getPool().query<ActionRunRecord>(
      `SELECT ${ACTION_RUN_COLUMNS} FROM agency_action_runs r WHERE r.id = $1::uuid`,
      [id],
    );
    return rows[0] ?? null;
  }

  private async finish(
    id: string, tries: number, status: 'failed' | 'cancelled' | 'skipped', reason: string, detail: string | null, answer?: ActionRunTransportAnswer,
  ): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = $3, reason = $4, detail = $5, finished_at = now(), ${ANSWER_SET},
              updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, status, clip(reason, 64), clip(detail, 500), ...answerParams(answer)],
    );
    return (rowCount ?? 0) > 0;
  }
}

export const actionRunRepository = new ActionRunRepository();
