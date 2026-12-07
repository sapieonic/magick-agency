import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

/**
 * The brake's minute counts and a zone Postgres does not know (`predictive-brake.repository.ts`,
 * docs/predictive.md PR19), on real Postgres: the statement cuts "today" with `AT TIME ZONE`, and
 * a zone this process's `Intl` accepts but Postgres's tzdata lacks would raise `22023` and fail the
 * statement for every campaign the process leads (all NaN, `counts_unreadable`, no day rate, no
 * near-target alert). Such a zone is cut in UTC for its campaign alone.
 *
 * No zone is known to `Intl` and unknown to this Postgres on every machine, so `Intl` is made to
 * accept one that neither knows (`Mars/Olympus`): Postgres then refuses it for real.
 *
 * Mutation-checked: with the statement given the `Intl` zone alone (`brakeDayZone`), the first
 * test fails with Postgres's `time zone "Mars/Olympus" not recognized`.
 */

const FAKE_ZONE = 'Mars/Olympus';
vi.mock('@magick-agency/domain/zone-clock', async (orig) => {
  const real = await orig<typeof import('@magick-agency/domain/zone-clock')>();
  return {
    ...real,
    isUsableTimezone: (tz: string | null | undefined) => tz?.trim() === FAKE_ZONE || real.isUsableTimezone(tz),
  };
});
vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact } = await import('./agency-factories.js');
const { DEFAULTS, insertTenant } = await import('../../../../../packages/db/test/integration/setup/factories.js');
const {
  agencyPredictiveBrakeRepository, brakeDayZones, resetBrakeUnknownZonesForTests, UNKNOWN_ZONE_RETRY_MS,
} = await import('../../../src/db/repositories/agency/predictive-brake.repository.js');
const { POSTGRES_ZONE_SQL, setZoneLookupForTests } = await import('../../../src/agency/zone.js');

/** The database's zone lookup, counting what it is asked; `lacks` plays a Postgres without those zones. */
function countingLookup(lacks: string[] = []) {
  const asked: string[] = [];
  setZoneLookupForTests(async (zone) => {
    asked.push(zone);
    if (lacks.includes(zone)) return null;
    const { rows } = await getTestPool().query<{ name: string }>(POSTGRES_ZONE_SQL, [zone]);
    return rows[0]?.name ?? null;
  });
  return asked;
}

beforeEach(async () => {
  await truncateAll();
  resetBrakeUnknownZonesForTests();
  setZoneLookupForTests(null);
});
afterEach(() => setZoneLookupForTests(null));
afterAll(closeTestPool);

let seq = 0;
async function answeredNow(campaignId: string, outcome: 'completed' | 'abandoned') {
  const contact = await insertAgencyContact(campaignId, { phone_e164: `+9198764${String(++seq).padStart(5, '0')}` });
  const at = new Date(Date.now() - 10_000);
  await insertAgencyAttempt(campaignId, contact.id as string, {
    state: 'ended', answered_at: at, bridged_at: outcome === 'completed' ? new Date(at.getTime() + 500) : null,
    bridge_grace_ms: 3000, outcome, ended_at: new Date(at.getTime() + 5_000),
  });
}

describe('the brake\'s counts with a zone Intl accepts and Postgres does not know', () => {
  it('cuts that campaign\'s day in UTC, and every other campaign still reads its counts', async () => {
    await insertTenant({ id: DEFAULTS.tenantId });
    const odd = await insertAgencyCampaign({ status: 'running', default_timezone: FAKE_ZONE }) as { id: string };
    const india = await insertAgencyCampaign({ status: 'running', default_timezone: 'Asia/Kolkata' }) as { id: string };
    await answeredNow(odd.id, 'abandoned');
    await answeredNow(india.id, 'completed');
    await answeredNow(india.id, 'abandoned');

    const counts = await agencyPredictiveBrakeRepository.counts([
      { id: odd.id, timezone: FAKE_ZONE }, { id: india.id, timezone: 'Asia/Kolkata' },
    ]);
    // The answers are 10 s old: in the last minute, and today (unless the test straddles a midnight).
    expect(counts.get(odd.id)!.lastMinute).toEqual({ answered: 1, abandoned: 1 });
    expect(counts.get(india.id)!.lastMinute).toEqual({ answered: 2, abandoned: 1 });
    expect(counts.get(india.id)!.today.answered).toBeGreaterThanOrEqual(0);
    expect(await brakeDayZones([FAKE_ZONE, 'Asia/Kolkata', null])).toEqual(['UTC', 'Asia/Kolkata', 'UTC']);
  });

  it('asks Postgres once per zone, not every minute; an unknown zone again only after the retry interval', async () => {
    const asked = countingLookup();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      expect(await brakeDayZones([FAKE_ZONE, 'Asia/Kolkata', ' Asia/Kolkata ', 'EST']))
        .toEqual(['UTC', 'Asia/Kolkata', 'Asia/Kolkata', 'UTC']);
      // One question per distinct zone; an abbreviation is refused by Intl before Postgres is asked.
      expect(asked.sort()).toEqual(['Asia/Kolkata', FAKE_ZONE].sort());
      asked.length = 0;
      vi.setSystemTime(t0 + 60_000);
      await brakeDayZones([FAKE_ZONE, 'Asia/Kolkata']);
      expect(asked).toEqual([]);
      vi.setSystemTime(t0 + UNKNOWN_ZONE_RETRY_MS);
      await brakeDayZones([FAKE_ZONE, 'Asia/Kolkata']);
      expect(asked).toEqual([FAKE_ZONE]);
      // Two reads at once on a zone not asked yet: one question.
      asked.length = 0;
      resetBrakeUnknownZonesForTests();
      await Promise.all([brakeDayZones([FAKE_ZONE]), brakeDayZones([FAKE_ZONE])]);
      expect(asked).toEqual([FAKE_ZONE]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cuts a legacy name Postgres lacks in its current name', async () => {
    countingLookup(['Asia/Calcutta']);
    expect(await brakeDayZones(['Asia/Calcutta'])).toEqual(['Asia/Kolkata']);
  });
});
