/**
 * The predictive estimates' read (docs/predictive.md §6, stage 1): each running campaign's
 * recent dials and handled calls, and its live agent sessions, in one statement.
 *
 * Fleet-wide and unscoped, as `fleet-metrics.repository.ts`'s reads are: a metrics refresher
 * reads it on a timer (`src/agency/predictive-estimates-metrics.ts`) and labels the result per
 * tenant. Nothing on the dial path may come to depend on it.
 */
import { getPool } from '@magick-agency/db';
import {
  ESTIMATE_SETTLE_SEC,
  ESTIMATE_WINDOW_SEC,
  HANDLE_LOOKBACK_SEC,
  type WindowOptions,
  type WindowSamples,
} from '@magick-agency/domain/predictive/estimates';
import { AGENT_LEG_TALK_ATTEMPT_SQL, MEASURED_WRAPUP_ATTEMPT_SQL, PACED_ATTEMPT_SQL } from './sql-fragments.js';

/** One running campaign's window: {@link WindowSamples} with its labels and its live sessions. */
export interface PredictiveWindowRow extends WindowSamples {
  readonly tenant_id: string;
  readonly campaign_id: string;
  /**
   * The sessions still on the campaign (`left_at IS NULL`), the set the pacing tick reads agents
   * from (`findLiveForCampaign`). Their states are Redis's (`AgentStateMachine.getMany`), never
   * this table's mirror.
   */
  readonly session_ids: readonly string[];
}

/**
 * When the agent was freed: the wrap-up's end, or the call's end when the call had no wrap-up.
 * The handle half's clock (`windowSamples` in the domain module is the reference definition).
 */
const FREED_AT_SQL = `CASE WHEN a.wrapup_started_at IS NULL THEN a.ended_at ELSE a.wrapup_ended_at END`;

/**
 * A handle sample: bridged, ended, not orphaned, and either no wrap-up or a finished one whose
 * resolution measures the work (the supervisor's average wrap-up's own list).
 */
const HANDLED_SQL = `${AGENT_LEG_TALK_ATTEMPT_SQL}
             AND (a.wrapup_started_at IS NULL OR (${MEASURED_WRAPUP_ATTEMPT_SQL}))`;

/**
 * One statement for every running campaign. The window's instant is `$4` when a test pins it,
 * else `now()`; `t.at` names it once so every bound below reads the same instant.
 *
 * - **The join bound is an index's range.** `a.campaign_id = c.id AND a.dialed_at > at −
 *   GREATEST(window, lookback)` can be a range on `idx_agency_attempts_campaign_dialed (campaign_id, dialed_at)` per running
 *   campaign. On the measured seed (docs/predictive.md §8, "Its cost") the planner chose a bitmap
 *   scan of `idx_agency_attempts_billing (dialed_at, campaign_id)` over the last hour's dials of
 *   EVERY campaign, joined to the running ones: either way the read is bounded by the last hour of
 *   dials, never by history, but with that plan it grows with the whole fleet's last hour.
 *   The bound is the wider of the two halves' own: the dial half reaches back `window`, the handle
 *   half (dialled within the lookback) `lookback`, each half keeping its own condition inside, so
 *   a window wider than the lookback still counts every paced dial `windowSamples` counts. At the
 *   defaults (600 s, 3600 s) it is the lookback, as it always was.
 * - **LEFT JOIN**, so a running campaign with no dial in the hour is a row of zeros: the
 *   refresher learns the running campaigns from this read alone, and still publishes their
 *   busy agents.
 * - The seconds are `GREATEST(0, …)`, as the domain's: a clock step never mints a negative sample.
 * - **The live sessions ride along** (`session_ids`, a sub-select per running campaign on
 *   `idx_agency_agent_sessions_live (campaign_id, state)`), so the refresher makes one
 *   statement per interval, then one pipelined Redis read.
 */
const WINDOW_SQL = `
  WITH t AS (SELECT COALESCE($4::timestamptz, now()) AS at)
  SELECT c.tenant_id,
         c.id AS campaign_id,
         COUNT(a.id) FILTER (WHERE dial_half AND (a.answered_at IS NOT NULL OR a.ended_at IS NOT NULL))::int AS resolved_dials,
         COUNT(a.id) FILTER (WHERE dial_half AND a.answered_at IS NOT NULL)::int AS answered_dials,
         COUNT(a.id) FILTER (WHERE dial_half AND a.answered_at IS NULL AND a.ended_at IS NULL)::int AS unresolved_dials,
         COALESCE(array_agg(GREATEST(0, EXTRACT(EPOCH FROM (a.answered_at - a.dialed_at)))::float8)
                    FILTER (WHERE dial_half AND a.answered_at IS NOT NULL), '{}') AS time_to_answer_sec,
         -- Paired by ORDER BY a.id: handle_sec[i] and wrapup_sec[i] are the same call.
         COALESCE(array_agg((a.talk_s + a.wrap_s)::float8 ORDER BY a.id) FILTER (WHERE handle_half), '{}') AS handle_sec,
         COALESCE(array_agg(a.wrap_s::float8 ORDER BY a.id) FILTER (WHERE handle_half), '{}') AS wrapup_sec,
         ARRAY(SELECT s.id::text FROM agency_agent_sessions s
                WHERE s.campaign_id = c.id AND s.left_at IS NULL) AS session_ids
    FROM t
    JOIN agency_campaigns c ON c.status = 'running'
    LEFT JOIN LATERAL (
      SELECT a.*,
             GREATEST(0, EXTRACT(EPOCH FROM (a.ended_at - a.bridged_at))) AS talk_s,
             GREATEST(0, COALESCE(EXTRACT(EPOCH FROM (a.wrapup_ended_at - a.wrapup_started_at)), 0)) AS wrap_s,
             (a.dialed_at > t.at - make_interval(secs => $1::int)
              AND a.dialed_at <= t.at - make_interval(secs => $2::int)
              -- Paced dials only; the handle half keeps the others: any call keeps its agent busy.
              AND ${PACED_ATTEMPT_SQL}) AS dial_half,
             (${HANDLED_SQL}
              AND a.dialed_at > t.at - make_interval(secs => $3::int)
              AND ${FREED_AT_SQL} > t.at - make_interval(secs => $1::int)
              AND ${FREED_AT_SQL} <= t.at) AS handle_half
        FROM agency_call_attempts a
       WHERE a.campaign_id = c.id
         AND a.dialed_at > t.at - make_interval(secs => GREATEST($1::int, $3::int))
    ) a ON true
   GROUP BY c.tenant_id, c.id`;

export class AgencyPredictiveWindowRepository {
  /**
   * Every running campaign's window (`docs/predictive.md` §6, stage 1): the dial half and the
   * handle half of `windowSamples` (`@magick-agency/domain/predictive/estimates`), computed in
   * SQL. The integration test holds the two equal on the same rows.
   *
   * `at` pins the window's instant (tests); the refresher reads at `now()`. No `ORDER BY`: the
   * consumer publishes a set of gauge samples.
   */
  async windows(opts: WindowOptions & { at?: Date } = {}): Promise<PredictiveWindowRow[]> {
    const { rows } = await getPool().query<{
      tenant_id: string; campaign_id: string;
      resolved_dials: number; answered_dials: number; unresolved_dials: number;
      time_to_answer_sec: number[]; handle_sec: number[]; wrapup_sec: number[]; session_ids: string[];
    }>(WINDOW_SQL, [
      opts.windowSec ?? ESTIMATE_WINDOW_SEC,
      opts.settleSec ?? ESTIMATE_SETTLE_SEC,
      opts.handleLookbackSec ?? HANDLE_LOOKBACK_SEC,
      opts.at ?? null,
    ]);
    return rows.map((r) => ({
      tenant_id: r.tenant_id,
      campaign_id: r.campaign_id,
      resolvedDials: r.resolved_dials,
      answeredDials: r.answered_dials,
      unresolvedDials: r.unresolved_dials,
      // `float8[]` arrives as numbers; `Number` guards a driver that hands back strings.
      timeToAnswerSec: r.time_to_answer_sec.map(Number),
      handleSec: r.handle_sec.map(Number),
      wrapupSec: r.wrapup_sec.map(Number),
      session_ids: r.session_ids,
    }));
  }
}

export const agencyPredictiveWindowRepository = new AgencyPredictiveWindowRepository();
