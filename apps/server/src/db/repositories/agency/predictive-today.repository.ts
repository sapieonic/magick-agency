/**
 * A predictive campaign's calls TODAY, for its health screens (`AgencyPredictiveToday`, the
 * `predictive` block of the campaign stats; docs/insights.md "Predictive dialling").
 *
 * ── The brake's day and the brake's counts ─────────────────────────────────
 * "Today" is cut exactly as the brake cuts it (PR19, `predictive-brake.repository.ts`): from
 * midnight in the campaign's `default_timezone` as Postgres names it (`brakeDayZones`), UTC when
 * the zone is unusable. Answered is every attempt with `answered_at` since then (a call still in
 * conversation included) and abandoned the guardrail's predicate over those
 * (`ABANDONED_ATTEMPT_PREDICATE_SQL`, PD7), so the rate the console draws is the rate the brake
 * judges. Its integration test holds the two counts equal to the brake's statement on the same rows.
 *
 * ── One statement, one index range ─────────────────────────────────────────
 * Polled with the stats every 10 s, so it must never walk a campaign's history. It reads one
 * campaign's attempts created since an hour before the day started, by an index range on
 * `idx_agency_attempts_keyset (campaign_id, created_at DESC, id DESC)`, and filters by the day
 * after. The hour's slack is for a call placed before midnight and answered after it: an attempt
 * row is written just before its dial (a pooled one at the dial, a power one when its agent is
 * reserved) and a dial rings for seconds, so an hour bounds what the day's answers can have been
 * created before it with a wide margin. Its cost follows the campaign's dials of the day, never its
 * history (`predictive-today-plan.test.ts`).
 *
 * Dials (ring first, cancelled as surplus) are counted by when they were placed (`dialed_at`);
 * answers, abandons and the answer-to-agent wait by when the customer answered (`answered_at`).
 */
import { getPool } from '@magick-agency/db';
import { ABANDONED_ATTEMPT_PREDICATE_SQL, abandonmentRatePct } from '@magick-agency/domain/abandonment-predicate';
import type { AgencyPredictiveToday } from '@magick-agency/contracts/agency';
import { brakeDayZones } from './predictive-brake.repository.js';

/**
 * The statement (exported for its plan test): $1 the campaign, $2 the zone the day is cut in (a
 * name Postgres knows). One row, whatever the campaign holds.
 */
export const PREDICTIVE_TODAY_SQL = `WITH day AS (
  SELECT date_trunc('day', now() AT TIME ZONE $2::text) AT TIME ZONE $2::text AS start
), a AS MATERIALIZED (
  -- One campaign's attempts created since an hour before the day began: an index range on
  -- \`idx_agency_attempts_keyset\`. The predicate's columns are the attempts table's alone here.
  SELECT answered_at, bridged_at, dialed_at, pooled, surplus_cancelled, abandon_reason,
         (${ABANDONED_ATTEMPT_PREDICATE_SQL}) AS abandoned
    FROM agency_call_attempts
   WHERE campaign_id = $1::uuid
     AND created_at >= (SELECT start FROM day) - interval '1 hour'
)
SELECT d.start AS day_started_at,
       COUNT(a.answered_at) FILTER (WHERE a.answered_at >= d.start)::int AS answered,
       COUNT(a.answered_at) FILTER (WHERE a.answered_at >= d.start AND a.abandoned)::int AS abandoned,
       COUNT(a.answered_at) FILTER (
         WHERE a.answered_at >= d.start AND a.abandoned AND a.abandon_reason = 'no_agent_available'
       )::int AS no_agent_abandoned,
       COUNT(a.dialed_at) FILTER (WHERE a.dialed_at >= d.start AND a.surplus_cancelled)::int AS rings_cancelled,
       COUNT(a.dialed_at) FILTER (WHERE a.dialed_at >= d.start AND a.pooled)::int AS pooled_dials,
       COUNT(a.bridged_at) FILTER (WHERE a.answered_at >= d.start AND a.pooled)::int AS pooled_bound,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM a.bridged_at - a.answered_at) * 1000)
         FILTER (WHERE a.answered_at >= d.start AND a.pooled AND a.bridged_at IS NOT NULL) AS wait_p50_ms,
       percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM a.bridged_at - a.answered_at) * 1000)
         FILTER (WHERE a.answered_at >= d.start AND a.pooled AND a.bridged_at IS NOT NULL) AS wait_p90_ms
  FROM day d
  LEFT JOIN a ON true
 GROUP BY d.start`;

interface Row {
  day_started_at: Date;
  answered: number;
  abandoned: number;
  no_agent_abandoned: number;
  rings_cancelled: number;
  pooled_dials: number;
  pooled_bound: number;
  wait_p50_ms: number | string | null;
  wait_p90_ms: number | string | null;
}

/** A wait in whole milliseconds (`percentile_cont` answers a double, pg may hand it as a string). */
function ms(v: number | string | null): number | null {
  if (v === null) return null;
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isFinite(n) ? Math.round(n) : null;
}

export class AgencyPredictiveTodayRepository {
  /**
   * Today's figures for one campaign. `judgedFromAnswered` is the brake's gate (PD8, 50): the rate
   * is withheld (`null`) under it, as the brake's gauge is. Throws when the statement or the
   * zone's lookup fails; the stats route reads that as `today: null`.
   */
  async today(
    campaign: { id: string; timezone: string | null },
    judgedFromAnswered: number,
  ): Promise<AgencyPredictiveToday> {
    const [zone] = await brakeDayZones([campaign.timezone]);
    const { rows } = await getPool().query<Row>(PREDICTIVE_TODAY_SQL, [campaign.id, zone]);
    const r = rows[0]!;
    const answered = Number(r.answered);
    const abandoned = Number(r.abandoned);
    const p50 = ms(r.wait_p50_ms);
    const p90 = ms(r.wait_p90_ms);
    return {
      day_started_at: new Date(r.day_started_at).toISOString(),
      timezone: zone!,
      answered,
      abandoned,
      abandoned_pct: answered >= Math.max(1, judgedFromAnswered) ? abandonmentRatePct({ answered, abandoned }) : null,
      judged_from_answered: judgedFromAnswered,
      no_agent_abandoned: Number(r.no_agent_abandoned),
      rings_cancelled: Number(r.rings_cancelled),
      pooled_dials: Number(r.pooled_dials),
      pooled_bound: Number(r.pooled_bound),
      answer_to_agent_ms: p50 === null || p90 === null ? null : { p50, p90 },
    };
  }
}

export const agencyPredictiveTodayRepository = new AgencyPredictiveTodayRepository();
