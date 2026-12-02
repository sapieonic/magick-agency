/**
 * `AgencyCallStyleRepository`: what became of each dialler and soft-phone call for talking style,
 * and its reading (`agency_call_style`, 0090), plus "Not right?" (`agency_style_moment_feedback`,
 * 0092). docs/talking-style.md §4, §10.2, §10.3, TS13, TS18, TS22–TS27, D7, D8.
 *
 *  - **The subject** ({@link AgencyCallStyleRepository.findSubject}): a call leg's campaign, agent,
 *    attempt and the campaign's zone, read off the call tables. A dialler leg (`campaign`) through
 *    its attempt and the session that took it; a soft-phone leg (`manual`) through its manual call.
 *    An inbound leg, a leg with no campaign or no agent, or a campaign of another tenant is not a
 *    subject (D7): no row is ever written for it.
 *  - **The decision at enqueue** ({@link AgencyCallStyleRepository.decide}): `too_short` and
 *    `not_sampled` are plain inserts; a call in the sample is TAKEN (`queued`) or `capped` against
 *    the tenant's spread daily cap (TS25) under a transaction advisory lock on the tenant, so two
 *    enqueues at once can never both see the last free place and both take it: the count of the
 *    calls taken since local midnight and the insert are one critical section per tenant. The
 *    count reads `idx_agency_call_style_taken` (tenant, created_at) where the status is a taken one
 *    (`STYLE_CAP_TAKEN_STATUSES`). Every insert is `ON CONFLICT (call_id) DO NOTHING`: a duplicate
 *    finalisation keeps the first decision, and answers it with `inserted` false, so the gate counts
 *    each call's decision once.
 *  - **The reading** ({@link AgencyCallStyleRepository.recordReading}): on the analysis's completion
 *    transaction's client, only a `queued` row moves (to `scored`, `no_speakers` or `failed`), so a
 *    rerun is a no-op and an erased call (its row deleted, 0093) is never written again. It carries
 *    the checklist version the job was read with (its snapshot's), not this build's (TS34).
 *  - **Feedback**: one answer per call, facet and supervisor, the latest replacing the earlier
 *    (an upsert on `uq_agency_style_moment_feedback`); the demotion count per tenant and checklist
 *    version (TS24) on `idx_agency_style_moment_feedback_tenant`, and a facet's demotion recorded
 *    the first time its answers cross the threshold (`agency_style_facet_demotions`), so it lasts
 *    until the checklist version changes whatever becomes of the answers.
 *
 * Numbers and line pointers only, never text (TS26). Every read names the tenant and, where the
 * caller has one, the account.
 */
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import type { PoolClient } from 'pg';
import {
  STYLE_CAP_TAKEN_STATUSES,
  STYLE_DEMOTE_DISAGREE_SHARE,
  STYLE_DEMOTE_MIN_REVIEWED,
  STYLE_MEASURE_VERSION,
  STYLE_MOMENT_DISAGREEMENTS,
  STYLE_RUBRIC_VERSION,
  type AgencyCallStyleChecklist,
  type AgencyCallStyleMeasured,
  type AgencyStyleMoment,
  type StyleCallKind,
  type StyleCallStatus,
  type StyleMomentVerdict,
  type TalkingStyleModelFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';

/** A call leg in the talking style feature: a dialler or soft-phone conversation of a campaign (D7). */
export interface CallStyleSubject {
  call_id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  agent_user_id: string;
  call_kind: StyleCallKind;
  /** The dialler attempt and its number; null for a soft-phone call. */
  attempt_id: string | null;
  attempt_number: number | null;
  /** The leg's `created_at`: the style row's `call_started_at`, so it ages out with its call. */
  call_started_at: Date;
}

/** A decision taken at enqueue without the cap. */
export type StyleUncappedDecision = 'too_short' | 'not_sampled';

/**
 * A decision at enqueue as stored: the row's status, and whether THIS call wrote it. A repeated
 * finalisation of the same call finds the first decision's row (`inserted` false) and must count
 * nothing again (the gate's metrics).
 */
export interface StyleDecisionOutcome {
  status: StyleCallStatus;
  inserted: boolean;
}

/** The cap's terms at the moment of the enqueue (`styleCapAllowance`). */
export interface StyleCapTerms {
  /** Local midnight of today on the tenant's cap clock (`STYLE_CAP_TIMEZONE`): the calls taken since are counted. */
  dayStart: Date;
  /** How many may have been taken by now. */
  allowance: number;
}

/** A reading the runner writes (`analysis/style-reading.ts`). */
export interface CallStyleReading {
  status: 'scored' | 'no_speakers' | 'failed';
  detected_language: string | null;
  measured: AgencyCallStyleMeasured | null;
  checklist: AgencyCallStyleChecklist | null;
  mood_shift: number | null;
  moments: AgencyStyleMoment[];
}

/** The tokens of the analysis request the reading rode on (§10.4). */
export interface CallStyleTokens {
  prompt_tokens: number | null;
  completion_tokens: number | null;
}

/** One stored row, as the call page reads it. */
export interface CallStyleRecord {
  call_id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  agent_user_id: string;
  call_kind: StyleCallKind;
  attempt_id: string | null;
  status: StyleCallStatus;
  rubric_version: number;
  measure_version: number;
  detected_language: string | null;
  timing_ok: boolean | null;
  agent_talk_seconds: number | null;
  customer_talk_seconds: number | null;
  agent_words: number | null;
  customer_words: number | null;
  longest_stretch_seconds: number | null;
  longest_stretch_at: number | null;
  long_pauses: number | null;
  greeted: boolean | null;
  gave_name: boolean | null;
  gave_company: boolean | null;
  gave_reason: boolean | null;
  right_party: number | null;
  open_questions: number | null;
  closed_questions: number | null;
  open_question_early: boolean | null;
  acknowledged: boolean | null;
  hardship: boolean | null;
  empathy_shown: boolean | null;
  objections_raised: number | null;
  objections_answered: number | null;
  language_match: boolean | null;
  commitment_asked: boolean | null;
  next_step_confirmed: boolean | null;
  mood_shift: number | null;
  moments: AgencyStyleMoment[];
  created_at: Date;
  scored_at: Date | null;
  /** The call's transcript is still kept (`agency_calls.conversation_log` is not null). */
  transcript_kept: boolean;
}

/** One supervisor's answer on a call's moment. */
export interface StyleFeedbackRecord {
  facet: TalkingStyleModelFacetKey;
  turn_index: number;
  verdict: StyleMomentVerdict;
  created_at: Date;
}

/** A facet's answers in a tenant and checklist version (TS24). */
export interface StyleFeedbackCount {
  facet: TalkingStyleModelFacetKey;
  answers: number;
  disagreements: number;
}

const TAKEN_SQL = STYLE_CAP_TAKEN_STATUSES.map((s) => `'${s}'`).join(', ');
const DISAGREE_SQL = STYLE_MOMENT_DISAGREEMENTS.map((s) => `'${s}'`).join(', ');

const INSERT_DECISION_SQL = `
  INSERT INTO agency_call_style
    (call_id, tenant_id, account_id, campaign_id, agent_user_id, call_kind, attempt_id, attempt_number,
     call_started_at, talk_seconds, status, rubric_version, measure_version)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::uuid, $8, $9::timestamptz, $10, $11, $12, $13)
  ON CONFLICT (call_id) DO NOTHING
  RETURNING status`;

/**
 * The calls the tenant has TAKEN since `$2` (local midnight on the tenant's cap clock): the cap's
 * count, on `idx_agency_call_style_taken` (its predicate spelled exactly as 0090 writes it).
 */
export const STYLE_TAKEN_SINCE_SQL = `
  SELECT count(*)::int AS n
    FROM agency_call_style
   WHERE tenant_id = $1::uuid AND created_at >= $2::timestamptz
     AND status IN (${TAKEN_SQL})`;

/** The advisory lock key that serialises one tenant's cap decisions (a namespaced 64-bit hash). */
const CAP_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('agency_call_style_cap:' || $1::text, 0))`;

export class AgencyCallStyleRepository {
  /**
   * The leg's subject (module note), or null when it is not in the feature: inbound, no campaign,
   * no agent, a campaign of another tenant, or no such call.
   */
  async findSubject(callId: string): Promise<CallStyleSubject | null> {
    const { rows } = await getPool().query<{
      call_id: string; tenant_id: string; account_id: string; origin: string; created_at: Date;
      campaign_id: string | null; agent_user_id: string | null; attempt_id: string | null; attempt_number: number | null;
    }>(
      `SELECT c.id AS call_id, c.tenant_id, c.account_id, c.origin, c.created_at,
              camp.id AS campaign_id,
              CASE c.origin WHEN 'campaign' THEN s.agent_user_id WHEN 'manual' THEN m.agent_user_id END AS agent_user_id,
              a.id AS attempt_id, a.attempt_number
         FROM agency_calls c
         LEFT JOIN agency_call_attempts a
           ON c.origin = 'campaign' AND a.id = c.agency_attempt_id AND a.tenant_id = c.tenant_id
         LEFT JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id AND s.tenant_id = c.tenant_id
         LEFT JOIN agency_manual_calls m
           ON c.origin = 'manual' AND m.id = c.manual_call_id AND m.tenant_id = c.tenant_id
         LEFT JOIN agency_campaigns camp
           ON camp.id = CASE c.origin WHEN 'campaign' THEN a.campaign_id WHEN 'manual' THEN m.campaign_id END
          AND camp.tenant_id = c.tenant_id AND camp.account_id = c.account_id
        WHERE c.id = $1::uuid`,
      [callId],
    );
    const r = rows[0];
    if (!r || (r.origin !== 'campaign' && r.origin !== 'manual')) return null;
    if (r.campaign_id === null || r.agent_user_id === null) return null;
    if (r.origin === 'campaign' && (r.attempt_id === null || r.attempt_number === null)) return null;
    return {
      call_id: r.call_id,
      tenant_id: r.tenant_id,
      account_id: r.account_id,
      campaign_id: r.campaign_id,
      agent_user_id: r.agent_user_id,
      call_kind: r.origin,
      attempt_id: r.origin === 'campaign' ? r.attempt_id : null,
      attempt_number: r.origin === 'campaign' ? r.attempt_number : null,
      call_started_at: r.created_at,
    };
  }

  /** `too_short` or `not_sampled` (TS13, TS25): the row's status, the first decision's on a duplicate (`inserted` false). */
  async decide(subject: CallStyleSubject, talkSeconds: number, status: StyleUncappedDecision): Promise<StyleDecisionOutcome> {
    return this.insertDecision(getPool(), subject, talkSeconds, status);
  }

  /**
   * A call in the sample, taken (`queued`) or `capped` against the spread daily cap (module note).
   * The count and the insert run under the tenant's advisory lock in one transaction, so concurrent
   * enqueues cannot overshoot the allowance. Answers the row's status (the first decision's on a
   * duplicate, `inserted` false).
   */
  async takeOrCap(subject: CallStyleSubject, talkSeconds: number, cap: StyleCapTerms): Promise<StyleDecisionOutcome> {
    return withTransaction(async (client) => {
      await client.query(CAP_LOCK_SQL, [subject.tenant_id]);
      const existing = await this.statusOf(client, subject.call_id);
      if (existing !== null) return { status: existing, inserted: false };
      const { rows } = await client.query<{ n: number }>(STYLE_TAKEN_SINCE_SQL, [subject.tenant_id, cap.dayStart]);
      const taken = rows[0]?.n ?? 0;
      return this.insertDecision(client, subject, talkSeconds, taken < cap.allowance ? 'queued' : 'capped');
    }, { pool: getPool() });
  }

  /**
   * Gives a taken place back: a `queued` row whose analysis job could not be enqueued is deleted, so
   * it neither spends the cap nor waits for a reading that will never come. True when one was.
   */
  async release(callId: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `DELETE FROM agency_call_style WHERE call_id = $1::uuid AND status = 'queued'`,
      [callId],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Writes the reading on the completion transaction's `client` (module note): only a `queued` row
   * moves. True when it did. `rubricVersion` is the checklist the call was READ with, the job's
   * `style_rubric_version`, never this build's: a job enqueued before a version bump and read after
   * it keeps its own version, so a read never counts it with the new checklist's calls (TS34). The
   * measure version is this build's: `measureTalk` runs here, at write time.
   */
  async recordReading(client: PoolClient, callId: string, reading: CallStyleReading, tokens: CallStyleTokens, rubricVersion: number): Promise<boolean> {
    const m = reading.measured;
    const c = reading.checklist;
    const scored = reading.status === 'scored';
    const { rowCount } = await client.query(
      `UPDATE agency_call_style
          SET status = $2, rubric_version = $3, measure_version = $4, detected_language = $5,
              timing_ok = $6, agent_talk_seconds = $7, customer_talk_seconds = $8, agent_words = $9,
              customer_words = $10, longest_stretch_seconds = $11, longest_stretch_at = $12, long_pauses = $13,
              greeted = $14, gave_name = $15, gave_company = $16, gave_reason = $17, right_party = $18,
              open_questions = $19, closed_questions = $20, open_question_early = $21, acknowledged = $22,
              hardship = $23, empathy_shown = $24, objections_raised = $25, objections_answered = $26,
              language_match = $27, commitment_asked = $28, next_step_confirmed = $29, mood_shift = $30,
              moments = $31::jsonb, prompt_tokens = $32, completion_tokens = $33, scored_at = now()
        WHERE call_id = $1::uuid AND status = 'queued'`,
      [
        callId, reading.status, rubricVersion, STYLE_MEASURE_VERSION, reading.detected_language,
        scored ? m?.timing_ok ?? false : null,
        scored ? m?.agent_talk_seconds ?? null : null,
        scored ? m?.customer_talk_seconds ?? null : null,
        scored ? m?.agent_words ?? 0 : null,
        scored ? m?.customer_words ?? 0 : null,
        scored ? m?.longest_stretch_seconds ?? null : null,
        scored ? m?.longest_stretch_at ?? null : null,
        scored ? m?.long_pauses ?? null : null,
        c?.greeted ?? null, c?.gave_name ?? null, c?.gave_company ?? null, c?.gave_reason ?? null,
        c?.right_party === undefined || c.right_party === null ? null : c.right_party ? 1 : 0,
        c?.open_questions ?? null, c?.closed_questions ?? null, c?.open_question_early ?? null,
        c?.acknowledged ?? null, c?.hardship ?? null, c?.empathy_shown ?? null,
        c?.objections_raised ?? null, c?.objections_answered ?? null,
        c?.language_match ?? null, c?.commitment_asked ?? null, c?.next_step_confirmed ?? null,
        reading.mood_shift === null ? null : Math.max(-2, Math.min(2, reading.mood_shift)),
        JSON.stringify(scored ? reading.moments : []),
        tokens.prompt_tokens, tokens.completion_tokens,
      ],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * A call's row in the account, with whether its transcript is still kept; null when there is
   * none (or it is another account's: the uniform not-found).
   */
  async findForCall(scope: { tenantId: string; accountId: string }, callId: string): Promise<CallStyleRecord | null> {
    const { rows } = await getPool().query<CallStyleRecord>(
      `SELECT s.call_id, s.tenant_id, s.account_id, s.campaign_id, s.agent_user_id, s.call_kind, s.attempt_id,
              s.status, s.rubric_version, s.measure_version, s.detected_language, s.timing_ok,
              s.agent_talk_seconds, s.customer_talk_seconds, s.agent_words, s.customer_words,
              s.longest_stretch_seconds, s.longest_stretch_at, s.long_pauses,
              s.greeted, s.gave_name, s.gave_company, s.gave_reason, s.right_party,
              s.open_questions, s.closed_questions, s.open_question_early, s.acknowledged,
              s.hardship, s.empathy_shown, s.objections_raised, s.objections_answered,
              s.language_match, s.commitment_asked, s.next_step_confirmed, s.mood_shift, s.moments,
              s.created_at, s.scored_at,
              (c.conversation_log IS NOT NULL) AS transcript_kept
         FROM agency_call_style s
         LEFT JOIN agency_calls c ON c.id = s.call_id
        WHERE s.call_id = $1::uuid AND s.tenant_id = $2::uuid AND s.account_id = $3::uuid`,
      [callId, scope.tenantId, scope.accountId],
    );
    return rows[0] ?? null;
  }

  /** The caller's own answers on a call. */
  async myFeedback(scope: { tenantId: string }, callId: string, userId: string): Promise<StyleFeedbackRecord[]> {
    const { rows } = await getPool().query<StyleFeedbackRecord>(
      `SELECT facet, turn_index, verdict, created_at
         FROM agency_style_moment_feedback
        WHERE call_id = $1::uuid AND tenant_id = $2::uuid AND created_by = $3::uuid
        ORDER BY created_at, facet`,
      [callId, scope.tenantId, userId],
    );
    return rows;
  }

  /**
   * One answer per call, facet and supervisor: a second replaces the first (TS24). The row is
   * written only while the call's reading exists in the account and is of `rubricVersion`; false
   * otherwise.
   */
  async upsertFeedback(input: {
    tenantId: string;
    accountId: string;
    callId: string;
    facet: TalkingStyleModelFacetKey;
    turnIndex: number;
    verdict: StyleMomentVerdict;
    rubricVersion: number;
    createdBy: string;
  }): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `INSERT INTO agency_style_moment_feedback
         (tenant_id, account_id, call_id, facet, turn_index, verdict, rubric_version, created_by)
       SELECT s.tenant_id, s.account_id, s.call_id, $4, $5, $6, s.rubric_version, $8::uuid
         FROM agency_call_style s
        WHERE s.call_id = $3::uuid AND s.tenant_id = $1::uuid AND s.account_id = $2::uuid
          AND s.rubric_version = $7
       ON CONFLICT (call_id, facet, created_by)
       DO UPDATE SET turn_index = EXCLUDED.turn_index, verdict = EXCLUDED.verdict,
                     rubric_version = EXCLUDED.rubric_version, created_at = now()`,
      [input.tenantId, input.accountId, input.callId, input.facet, input.turnIndex, input.verdict, input.rubricVersion, input.createdBy],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Records `facet` as demoted for the tenant and checklist version when its answers have passed the
   * threshold (TS24: more than `STYLE_DEMOTE_DISAGREE_SHARE` of at least `STYLE_DEMOTE_MIN_REVIEWED`
   * disagree), once: the first crossing is kept (`demoted_at`) and later answers change nothing, so
   * the demotion outlives the answers (they go with their readings). True when it is demoted now.
   */
  async recordDemotionIfCrossed(tenantId: string, rubricVersion: number, facet: TalkingStyleModelFacetKey): Promise<boolean> {
    const { rows } = await getPool().query<{ demoted: boolean }>(
      `WITH crossed AS (
         INSERT INTO agency_style_facet_demotions (tenant_id, rubric_version, facet)
         SELECT $1::uuid, $2::smallint, $3::text
           FROM agency_style_moment_feedback
          WHERE tenant_id = $1::uuid AND rubric_version = $2::smallint AND facet = $3::text
         HAVING count(*) >= $4::int AND count(*) FILTER (WHERE verdict IN (${DISAGREE_SQL})) > $5::float8 * count(*)
         ON CONFLICT (tenant_id, rubric_version, facet) DO NOTHING
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM crossed)
           OR EXISTS (SELECT 1 FROM agency_style_facet_demotions WHERE tenant_id = $1::uuid AND rubric_version = $2::smallint AND facet = $3::text) AS demoted`,
      [tenantId, rubricVersion, facet, STYLE_DEMOTE_MIN_REVIEWED, STYLE_DEMOTE_DISAGREE_SHARE],
    );
    return rows[0]?.demoted === true;
  }

  /** The facets recorded as demoted for the tenant and checklist version (TS24), sticky until the version changes. */
  async demotions(tenantId: string, rubricVersion: number, db: Pick<PoolClient, 'query'> = getPool()): Promise<TalkingStyleModelFacetKey[]> {
    const { rows } = await db.query<{ facet: TalkingStyleModelFacetKey }>(
      `SELECT facet FROM agency_style_facet_demotions WHERE tenant_id = $1::uuid AND rubric_version = $2::smallint ORDER BY facet`,
      [tenantId, rubricVersion],
    );
    return rows.map((r) => r.facet);
  }

  /** The tenant's answers per facet for a checklist version, and how many disagree (TS24). */
  async feedbackCounts(tenantId: string, rubricVersion: number, db: Pick<PoolClient, 'query'> = getPool()): Promise<StyleFeedbackCount[]> {
    const { rows } = await db.query<{ facet: TalkingStyleModelFacetKey; answers: number; disagreements: number }>(
      `SELECT facet, count(*)::int AS answers,
              count(*) FILTER (WHERE verdict IN (${DISAGREE_SQL}))::int AS disagreements
         FROM agency_style_moment_feedback
        WHERE tenant_id = $1::uuid AND rubric_version = $2
        GROUP BY facet`,
      [tenantId, rubricVersion],
    );
    return rows;
  }

  /**
   * The calls the tenant has taken since `since` (Settings › Talking style's "used today"), and how
   * many of them are `accountId`'s, in one statement on `idx_agency_call_style_taken`: a day's taken
   * rows, never more than the day's cap. On the caller's client (the settings read's budget).
   */
  async takenSince(db: Pick<PoolClient, 'query'>, tenantId: string, accountId: string, since: Date): Promise<{ tenant: number; account: number }> {
    const { rows } = await db.query<{ n: number; mine: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE account_id = $3::uuid)::int AS mine
         FROM agency_call_style
        WHERE tenant_id = $1::uuid AND created_at >= $2::timestamptz
          AND status IN (${TAKEN_SQL})`,
      [tenantId, since, accountId],
    );
    return { tenant: rows[0]?.n ?? 0, account: rows[0]?.mine ?? 0 };
  }

  /**
   * When the campaign's first scored call was made (the Coaching page's "Talking style started on
   * …"); null before any. The campaign's own (one account's), read as the first row of
   * `idx_agency_call_style_campaign_scored`, never a scan of the tenant's rows. On the caller's client.
   */
  async firstScoredAt(db: Pick<PoolClient, 'query'>, scope: { tenantId: string; accountId: string; campaignId: string }): Promise<Date | null> {
    const { rows } = await db.query<{ at: Date }>(
      `SELECT call_started_at AS at FROM agency_call_style
        WHERE tenant_id = $1::uuid AND campaign_id = $2::uuid AND status = 'scored' AND account_id = $3::uuid
        ORDER BY call_started_at LIMIT 1`,
      [scope.tenantId, scope.campaignId, scope.accountId],
    );
    return rows[0]?.at ?? null;
  }

  private async statusOf(db: Pick<PoolClient, 'query'>, callId: string): Promise<StyleCallStatus | null> {
    const { rows } = await db.query<{ status: StyleCallStatus }>(`SELECT status FROM agency_call_style WHERE call_id = $1::uuid`, [callId]);
    return rows[0]?.status ?? null;
  }

  private async insertDecision(
    db: Pick<PoolClient, 'query'>,
    s: CallStyleSubject,
    talkSeconds: number,
    status: 'queued' | 'capped' | StyleUncappedDecision,
  ): Promise<StyleDecisionOutcome> {
    const { rows } = await db.query<{ status: StyleCallStatus }>(INSERT_DECISION_SQL, [
      s.call_id, s.tenant_id, s.account_id, s.campaign_id, s.agent_user_id, s.call_kind, s.attempt_id, s.attempt_number,
      s.call_started_at, Math.max(0, Math.round(talkSeconds)), status, STYLE_RUBRIC_VERSION, STYLE_MEASURE_VERSION,
    ]);
    // `ON CONFLICT DO NOTHING ... RETURNING` returns a row only when this statement inserted it.
    const mine = rows[0]?.status;
    if (mine !== undefined) return { status: mine, inserted: true };
    return { status: (await this.statusOf(db, s.call_id)) ?? status, inserted: false };
  }
}

export const agencyCallStyleRepository = new AgencyCallStyleRepository();
