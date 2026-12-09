/**
 * The predictive calls each agent of a campaign TOOK in a range (docs/insights.md IN15): the
 * `pooled` attempts (0097) bound to one of the agent's sessions on the campaign at the answer,
 * with how many of them reached a person (`HUMAN_CONNECT_ATTEMPT_SQL`).
 *
 * The Insights rollup attributes an attempt to its reserved session's agent, so a pooled call an
 * agent took sits in their rollup row as a dial. The Agents tab's per-agent figures take these
 * counts back out (`agency/insights/activity.ts`): a pooled call is a call the agent took, never a
 * dial placed for them, so it is not in their dials or their connect rate (CP19). The rollup has
 * no measure for it (a measure is a migration; until one is added this live read stands in).
 *
 * ── Plan ────────────────────────────────────────────────────────────────────
 * Driven from the campaign's sessions that overlap the range (found as the Agents tab's own state
 * seconds find them, `occupancyIntervalsCtes('campaign')`), then each session's attempts on
 * `idx_agency_attempts_agent_dialed` (`reserved_agent_id, dialed_at`), filtered to `pooled`. So it
 * reads the attempts bound to an agent (the answered ones on a predictive campaign), never the
 * campaign's unanswered rings. On a power campaign every attempt is bound, which is why the caller
 * runs it only where a pooled dial can be in the range (see `campaignMayHavePooledDials`).
 *
 * A session binds a pooled call while it is live, and the call was placed at most a ring and a
 * grace before the bind: the session overlaps `[from − 0, to + 1 hour)`, the hour My calls allows
 * for the same reason (PR22).
 *
 * ── Only what the rollup holds ──────────────────────────────────────────────────
 * The counts are taken back out of the rollup's dials, so they cover only the attempts the rollup
 * has folded in: an attempt whose 15-minute bucket is marked dirty (`agency_insights_rollup_dirty`,
 * written by every attempt write in its own transaction) is skipped, as the rollup has not counted
 * it yet. Read in the rollup read's own `REPEATABLE READ` snapshot (`insightsActivity`), so a
 * batch the job commits between the two cannot make them disagree. While the rollup lags, a pooled
 * call in a pending bucket is in neither the agent's dials nor their calls taken; once its bucket
 * is rebuilt it is in both, and moved from one to the other here. (A bucket the rollup had already
 * built and that a later write marked again keeps its old pooled calls in the agent's dials until
 * it is rebuilt: a few seconds of lag shown as dials, never a dial of theirs taken away.)
 */
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { HUMAN_CONNECT_ATTEMPT_SQL, POOLED_ATTEMPT_SQL } from './sql-fragments.js';

/** $1 campaign, $2 tenant, $3 from (inclusive), $4 to (exclusive). Exported for its plan test. */
export const INSIGHTS_CALLS_TAKEN_SQL = `
  WITH sess AS MATERIALIZED (
    SELECT s.id, s.agent_user_id
      FROM agency_agent_sessions s
     WHERE s.campaign_id = $1::uuid
       AND s.tenant_id = $2::uuid
       AND s.joined_at < $4::timestamptz + interval '1 hour'
       AND (s.left_at IS NULL OR s.left_at >= $3::timestamptz)
  )
  SELECT sess.agent_user_id,
         COUNT(*)::int AS calls_taken,
         COUNT(*) FILTER (WHERE ${HUMAN_CONNECT_ATTEMPT_SQL})::int AS human_connects
    FROM sess
    -- Per session, on the agent's dial index: an attempt reserved to a session of the campaign
    -- is the campaign's, so no campaign predicate is needed here, and with none the planner
    -- cannot walk the campaign's every ring instead (a predictive campaign's unanswered ones).
    CROSS JOIN LATERAL (
      SELECT a.disposition_code, a.bridged_at, a.redial_number
        FROM agency_call_attempts a
       WHERE a.reserved_agent_id = sess.id
         AND a.dialed_at IS NOT NULL
         AND a.dialed_at >= $3::timestamptz
         AND a.dialed_at < $4::timestamptz
         AND ${POOLED_ATTEMPT_SQL}
         -- Only buckets the rollup has folded in (no pending mark), so the counts are taken back
         -- out of dials the rollup holds, never out of an agent's own rolled-up dials.
         AND NOT EXISTS (
           SELECT 1 FROM agency_insights_rollup_dirty d
            WHERE d.campaign_id = $1::uuid AND d.bucket_start = agency_insights_bucket(a.dialed_at)
         )
      -- OFFSET 0 keeps the subquery per session: pulled up, the planner can range every
      -- campaign's attempts on the billing index and join the sessions after.
      OFFSET 0
    ) a
   GROUP BY sess.agent_user_id`;

export interface InsightsCallsTakenRow {
  agent_user_id: string;
  /** Pooled attempts bound to the agent, `dialed_at` in range. */
  calls_taken: number;
  /** Of those, the ones that reached a person (the connect rate's numerator). */
  human_connects: number;
}

/**
 * Whether a campaign can hold pooled dials in a range, decided without reading its attempts: it
 * dials predictively now, or the rollup holds dials with no agent in the range (a ring-first dial
 * nobody took). A campaign switched back to power keeps its pooled history; every predictive run
 * leaves unanswered rings with no agent, so the second test finds it. The one case missed, a
 * range in which a switched-back campaign's every pooled dial was answered, is stated in IN15.
 */
export function campaignMayHavePooledDials(
  campaign: { dialling_mode?: string | null },
  noAgentDials: number,
): boolean {
  return campaign.dialling_mode === 'predictive' || noAgentDials > 0;
}

/** `db` joins a caller's transaction: the rollup read's snapshot (`insightsActivity`). */
export async function insightsCallsTaken(q: {
  campaignId: string; tenantId: string; from: Date; to: Date;
}, db: Pick<PoolClient, 'query'> = getPool()): Promise<InsightsCallsTakenRow[]> {
  const { rows } = await db.query<InsightsCallsTakenRow>(
    INSIGHTS_CALLS_TAKEN_SQL,
    [q.campaignId, q.tenantId, q.from, q.to],
  );
  return rows;
}
