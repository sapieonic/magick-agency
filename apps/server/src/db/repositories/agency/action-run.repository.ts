/**
 * The automation rules' run log and outbox (`agency_action_runs`, 0080; `docs/integrations.md`
 * §7–§8, MV30–MV39). Every write the enqueue and the worker make to a run is one statement here.
 *
 * ── Lifecycle ────────────────────────────────────────────────────────────────
 *   insert ──► pending ──claimDue──► sending ──markSent──► sent
 *                 ▲                     │ ──scheduleRetry──► pending (next_attempt_at moved on)
 *                 └─────────────────────┘ ──markFailed──► failed ; ──markCancelled──► cancelled
 *   insert ──► skipped (a variable had no value; never claimed)
 *   `delivered` and `read` are phase 3's (MagickVoice's delivery events), never written here.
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
 * `ON CONFLICT DO NOTHING` on every unique key, the two de-dup keys among them
 * (`uq_agency_action_runs_attempt`, `uq_agency_action_runs_transition`): a second enqueue of the
 * same rule for the same call or transition writes nothing and says so (`null`).
 *
 * Every id is bound as a parameter and cast once; callers validate ids at the edge (`22P02`).
 */
import { getPool } from '@magick-agency/db';
import type { PoolClient } from 'pg';
import type {
  AgencyActionRunStatus,
  AgencyAutomationActionKind,
  AgencyAutomationCallType,
  AgencyAutomationRule,
  AgencyAutomationTriggerKind,
} from '@magick-agency/contracts/agency';

type Queryable = Pick<PoolClient, 'query'>;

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
}

/** A claimed run, with how long after it was due the claim took it. */
export interface ClaimedActionRun extends ActionRunRecord {
  due_lag_seconds: number;
}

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
}

/** `reason` / `detail` as the columns hold them (64 and 500 characters). */
function clip(value: string | null | undefined, max: number): string | null {
  return value == null ? null : value.slice(0, max);
}

/** The row as {@link ActionRunRecord}, from alias `r`. */
export const ACTION_RUN_COLUMNS = `r.id::text AS id, r.tenant_id::text AS tenant_id, r.account_id::text AS account_id,
  r.campaign_id::text AS campaign_id, r.rule_id, r.rule, r.trigger, r.call_type, r.action_kind,
  r.attempt_id::text AS attempt_id, r.transition_at, r.payload, r.status, r.reason, r.detail, r.tries,
  r.next_attempt_at, r.claimed_at, r.external_id, r.idempotency_key, r.sent_at, r.finished_at, r.created_at,
  r.updated_at`;

/**
 * The claim (module note). `$1` the batch, `$2` the lease in milliseconds. Due pending rows and
 * lapsed leases, oldest due first.
 */
export const ACTION_RUN_CLAIM_SQL = `
  WITH picked AS MATERIALIZED (
    SELECT id FROM agency_action_runs
     WHERE (status = 'pending' AND next_attempt_at <= now())
        OR (status = 'sending' AND claimed_at < now() - make_interval(secs => $2::double precision / 1000))
     ORDER BY next_attempt_at, id
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )
  UPDATE agency_action_runs r
     SET status = 'sending', claimed_at = now(), tries = r.tries + 1, updated_at = now()
    FROM picked
   WHERE r.id = picked.id
  RETURNING ${ACTION_RUN_COLUMNS},
            GREATEST(0, EXTRACT(EPOCH FROM (now() - r.next_attempt_at)))::float8 AS due_lag_seconds`;

/** The fence every write after a claim carries: the run is still `sending` under the claimed `tries`. */
const FENCE = `id = $1::uuid AND status = 'sending' AND tries = $2::smallint`;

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
}

/** What the enqueue reads of one campaign for a transition. */
export interface ActionRunCampaignFacts {
  campaign_id: string;
  tenant_id: string;
  account_id: string;
  campaign_name: string;
  automation_rules: unknown;
}

export class ActionRunRepository {
  /**
   * One attempt with what its rules read (MV27): its contact's number and roster row, its campaign's
   * name and rules, and the name of the agent whose call it was (the session's agent: display name
   * trimmed, else email; none for a deleted user). Talk seconds are the column, else the agent's leg
   * (`ended_at - bridged_at`), else 0. Null when there is no such attempt.
   */
  async readAttemptFacts(attemptId: string, opts: { client?: Queryable } = {}): Promise<ActionRunAttemptFacts | null> {
    const { rows } = await (opts.client ?? getPool()).query<ActionRunAttemptFacts>(
      `SELECT a.id::text AS attempt_id, a.tenant_id::text AS tenant_id, a.account_id::text AS account_id,
              a.campaign_id::text AS campaign_id, k.name AS campaign_name, k.automation_rules,
              a.state, a.outcome, a.disposition_code, a.auto_disposition_code, a.attempt_number,
              COALESCE(a.talk_seconds,
                       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (a.ended_at - a.bridged_at))))::int,
                       0) AS talk_seconds,
              c.phone_e164, c.context,
              (SELECT COALESCE(NULLIF(btrim(u.display_name, E' \\t\\n\\r\\f'), ''), u.email)
                 FROM agency_agent_sessions s JOIN users u ON u.id = s.agent_user_id
                WHERE s.id = a.reserved_agent_id AND u.status <> 'deleted') AS agent_name
         FROM agency_call_attempts a
         JOIN agency_contacts c ON c.id = a.contact_id
         JOIN agency_campaigns k ON k.id = a.campaign_id
        WHERE a.id = $1::uuid`,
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
   * Insert one run, or nothing when a de-dup key already holds one (`null`). With `client`, on the
   * caller's transaction (phase 2's save sites write the run with the outcome).
   */
  async insert(run: ActionRunInsert, opts: { client?: Queryable } = {}): Promise<ActionRunRecord | null> {
    const { rows } = await (opts.client ?? getPool()).query<ActionRunRecord>(
      `INSERT INTO agency_action_runs AS r
         (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
          attempt_id, transition_at, payload, status, reason, detail, finished_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7, $8,
               $9::uuid, date_trunc('milliseconds', $10::timestamptz), $11::jsonb, $12::varchar, $13, $14,
               CASE WHEN $12::varchar = 'skipped' THEN now() END)
       ON CONFLICT DO NOTHING
       RETURNING ${ACTION_RUN_COLUMNS}`,
      [
        run.tenant_id, run.account_id, run.campaign_id, run.rule.id, JSON.stringify(run.rule), run.trigger,
        run.call_type, run.action_kind, run.attempt_id, run.transition_at, JSON.stringify(run.payload),
        run.status, clip(run.reason, 64), clip(run.detail, 500),
      ],
    );
    return rows[0] ?? null;
  }

  /** Claim up to `limit` due runs (module note): each comes back `sending`, its `tries` bumped. */
  async claimDue(limit: number, leaseMs: number, opts: { client?: Queryable } = {}): Promise<ClaimedActionRun[]> {
    const { rows } = await (opts.client ?? getPool()).query<ClaimedActionRun>(ACTION_RUN_CLAIM_SQL, [limit, leaseMs]);
    return rows;
  }

  /** Renew the claim's lease right before a send (MV36). False when fenced. */
  async renewLease(id: string, tries: number): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs SET claimed_at = now(), updated_at = now() WHERE ${FENCE}`,
      [id, tries],
    );
    return (rowCount ?? 0) > 0;
  }

  /** MagickVoice accepted it. False when the claim was lost (fenced). */
  async markSent(id: string, tries: number, externalId: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = 'sent', external_id = $3, reason = NULL, detail = NULL,
              sent_at = now(), finished_at = now(), updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, externalId.slice(0, 128)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** A retryable failure: back to `pending`, due at `nextAttemptAt`. False when fenced. */
  async scheduleRetry(id: string, tries: number, nextAttemptAt: Date, reason: string, detail: string | null): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = 'pending', next_attempt_at = $3::timestamptz, reason = $4, detail = $5, updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, nextAttemptAt, clip(reason, 64), clip(detail, 500)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Failed for good. False when fenced. */
  async markFailed(id: string, tries: number, reason: string, detail: string | null): Promise<boolean> {
    return this.finish(id, tries, 'failed', reason, detail);
  }

  /** Dropped before a send. False when fenced. */
  async markCancelled(id: string, tries: number, reason: string, detail: string | null): Promise<boolean> {
    return this.finish(id, tries, 'cancelled', reason, detail);
  }

  async findById(id: string): Promise<ActionRunRecord | null> {
    const { rows } = await getPool().query<ActionRunRecord>(
      `SELECT ${ACTION_RUN_COLUMNS} FROM agency_action_runs r WHERE r.id = $1::uuid`,
      [id],
    );
    return rows[0] ?? null;
  }

  private async finish(id: string, tries: number, status: 'failed' | 'cancelled', reason: string, detail: string | null): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE agency_action_runs
          SET status = $3, reason = $4, detail = $5, finished_at = now(), updated_at = now()
        WHERE ${FENCE}`,
      [id, tries, status, clip(reason, 64), clip(detail, 500)],
    );
    return (rowCount ?? 0) > 0;
  }
}

export const actionRunRepository = new ActionRunRepository();
