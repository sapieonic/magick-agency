/**
 * The brake's minute counts (docs/predictive.md PD8, `checkBrake`): per predictive campaign the
 * process leads, its answered and abandoned calls TODAY and in the LAST MINUTE, in one statement
 * for all of them (`pacing/predictive-pacing-state.ts` asks once a minute).
 *
 * Abandoned is the guardrail's (`ABANDONED_ATTEMPT_PREDICATE_SQL`, the single definition, PD7,
 * which judges a call once it has ended). Answered is every attempt with `answered_at`, ended or
 * not: a call answered in the last minute and still in conversation is an answer that minute, and
 * counting only ended ones (as the 24-hour guardrail does, where it makes no difference) would leave
 * the minute's calls still talking out while its abandoned calls, which end in seconds, are all in,
 * and PR9's burst rule would halve the ratio early. The period is bounded on `answered_at` (the
 * customer picked up in it).
 *
 * "Today" is the campaign's calendar day in its `default_timezone` (the zone its calling window
 * is read in), from that zone's midnight; a campaign with no usable zone counts the UTC day (PR19).
 * The zone is checked here before it reaches Postgres, so one campaign's bad zone cannot fail the
 * statement for every campaign: first by this process's `Intl` (`isUsableTimezone`, which refuses
 * an abbreviation such as `EST`), then against Postgres's own zone database (`postgresZoneName`,
 * `agency/zone.ts`), because the statement cuts the day with `AT TIME ZONE` and Postgres's tzdata
 * can lack a zone ICU knows (a newly added zone, an older server image): such a zone raises
 * `22023`, and every led campaign would read NaN counts. The statement gets Postgres's own name
 * for the zone (a legacy name it lacks, such as `Asia/Calcutta`, resolves to the current one),
 * else UTC for that campaign alone.
 *
 * No round trip a minute for it: a zone Postgres knows is remembered for the process's life (by
 * `postgresZoneName`), one it does not know here for {@link UNKNOWN_ZONE_RETRY_MS} (a `TtlCache`). Reading
 * `pg_timezone_names` inside the statement instead would add about 10 ms to every minute's
 * statement (the view reads every zone file; about 300 ms on a connection's first read; measured
 * on Postgres 16).
 */
import { getPool } from '@magick-agency/db';
import { ABANDONED_ATTEMPT_PREDICATE_SQL } from '@magick-agency/domain/abandonment-predicate';
import { isUsableTimezone } from '@magick-agency/domain/zone-clock';
import { TtlCache } from '@magick-agency/db/utils/ttl-cache';
import { postgresZoneName } from '../../../agency/zone.js';

/** Answered and abandoned calls over one period. */
export interface BrakePeriodCounts {
  readonly answered: number;
  readonly abandoned: number;
}

/** One campaign's counts for `checkBrake`. */
export interface BrakeCounts {
  readonly today: BrakePeriodCounts;
  readonly lastMinute: BrakePeriodCounts;
}

/** The zone "today" is cut in for a campaign, by `Intl` alone: its own when usable, else UTC. */
export function brakeDayZone(timezone: string | null | undefined): string {
  return isUsableTimezone(timezone) ? timezone!.trim() : 'UTC';
}

/** How long a zone Postgres did not know is cut in UTC before Postgres is asked again. */
export const UNKNOWN_ZONE_RETRY_MS = 60 * 60_000;

/**
 * Postgres's name for each zone asked (lower-cased key), or null for one it did not know, for
 * {@link UNKNOWN_ZONE_RETRY_MS}; single-flight, so two overlapping reads ask once. A known zone
 * found again after the hour costs no round trip (`postgresZoneName` keeps it for the process's life).
 */
const brakeZones = new TtlCache<string | null>({ ttlMs: UNKNOWN_ZONE_RETRY_MS, name: 'brake-day-zone' });

/**
 * The zone the statement cuts "today" in for each campaign, in order: {@link brakeDayZone}'s, as
 * Postgres names it, else UTC. Throws when Postgres cannot be asked (the caller reads that as
 * counts it cannot read, as it does a failed statement).
 */
export async function brakeDayZones(timezones: ReadonlyArray<string | null>): Promise<string[]> {
  const intl = timezones.map((tz) => brakeDayZone(tz));
  const resolved = new Map<string, string>();
  await Promise.all([...new Set(intl)].map(async (zone) => {
    const name = zone === 'UTC' ? zone : await brakeZones.getOrLoad(zone.toLowerCase(), () => postgresZoneName(zone));
    resolved.set(zone, name ?? 'UTC');
  }));
  return intl.map((zone) => resolved.get(zone)!);
}

/** Forget every zone asked (tests). */
export function resetBrakeUnknownZonesForTests(): void {
  brakeZones.clear();
}

/**
 * The counts statement (exported for its plan test, `predictive-brake-plan.test.ts`): $1 the
 * campaigns, $2 their zones, one row per campaign.
 */
export const BRAKE_COUNTS_SQL = `WITH a AS MATERIALIZED (
  -- The asked campaigns' answers of the last 26 hours, read ONCE by an index range on
  -- \`idx_agency_attempts_answered\` and filtered to the campaigns asked. Joined directly instead,
  -- the planner looped per campaign and walked each one's whole history on
  -- \`idx_agency_attempts_keyset\` every minute (a million-call campaign: about 90 ms; review D).
  -- Today's midnight in any zone is at most 26 hours ago (a fall-back day included), so the
  -- bound drops nothing the period reads.
  SELECT campaign_id, answered_at, (${ABANDONED_ATTEMPT_PREDICATE_SQL}) AS abandoned
    FROM agency_call_attempts
   WHERE answered_at IS NOT NULL
     AND answered_at >= now() - interval '26 hours'
     AND campaign_id = ANY($1::uuid[])
)
SELECT z.campaign_id::text AS campaign_id,
        COUNT(a.campaign_id) FILTER (WHERE a.answered_at >= z.day_start)::int AS answered_today,
        COUNT(a.campaign_id) FILTER (WHERE a.answered_at >= z.day_start AND a.abandoned)::int AS abandoned_today,
        COUNT(a.campaign_id) FILTER (WHERE a.answered_at > now() - interval '1 minute')::int AS answered_minute,
        COUNT(a.campaign_id) FILTER (WHERE a.answered_at > now() - interval '1 minute' AND a.abandoned)::int AS abandoned_minute
   FROM (SELECT c.id AS campaign_id,
                date_trunc('day', now() AT TIME ZONE c.tz) AT TIME ZONE c.tz AS day_start
           FROM unnest($1::uuid[], $2::text[]) AS c(id, tz)) z
   LEFT JOIN a
     ON a.campaign_id = z.campaign_id
    AND a.answered_at >= LEAST(z.day_start, now() - interval '1 minute')
  GROUP BY z.campaign_id`;

export class AgencyPredictiveBrakeRepository {
  /**
   * Counts for every campaign asked, one row each (a campaign with no answered call has zeros:
   * the `LEFT JOIN`). Throws when the statement or a zone's lookup ({@link brakeDayZones}) fails;
   * the caller reads that as counts it cannot read (NaN), which `checkBrake` turns into no change.
   *
   * The predicate's columns are unqualified (it is written for the attempts table alone): it is
   * evaluated inside the CTE, where that table is the only relation.
   */
  async counts(campaigns: ReadonlyArray<{ id: string; timezone: string | null }>): Promise<Map<string, BrakeCounts>> {
    const out = new Map<string, BrakeCounts>();
    if (campaigns.length === 0) return out;
    const { rows } = await getPool().query<{
      campaign_id: string;
      answered_today: number; abandoned_today: number;
      answered_minute: number; abandoned_minute: number;
    }>(
      BRAKE_COUNTS_SQL,
      [campaigns.map((c) => c.id), await brakeDayZones(campaigns.map((c) => c.timezone))],
    );
    for (const r of rows) {
      out.set(r.campaign_id, {
        today: { answered: Number(r.answered_today), abandoned: Number(r.abandoned_today) },
        lastMinute: { answered: Number(r.answered_minute), abandoned: Number(r.abandoned_minute) },
      });
    }
    return out;
  }
}

export const agencyPredictiveBrakeRepository = new AgencyPredictiveBrakeRepository();
