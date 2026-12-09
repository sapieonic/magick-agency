/**
 * The zone a predictive campaign's "today" is cut in (docs/predictive.md PR19): its own
 * `default_timezone` as Postgres names it, else UTC. A leaf module shared by the brake's minute
 * counts (`predictive-brake.repository.ts`) and the health read's today figures
 * (`predictive-today.repository.ts`), so the two cut the same day and neither repository file
 * imports the other (`agency-repository-sibling-imports.test.ts`). Why the zone is checked here,
 * by `Intl` and then against Postgres's zone database, is in the brake repository's header.
 */
import { isUsableTimezone } from '@magick-agency/domain/zone-clock';
import { TtlCache } from '@magick-agency/db/utils/ttl-cache';
import { postgresZoneName } from '../../../agency/zone.js';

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
