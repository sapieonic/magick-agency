import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

/**
 * Predictive pacing live (docs/predictive.md §6, stage 5), on real Postgres and Redis:
 *
 *  1. The brake's minute counts (`agencyPredictiveBrakeRepository.counts`): today in the campaign's
 *     own zone (UTC when it has none usable), the last minute, answered as every attempt with
 *     `answered_at` (a call still talking included), abandoned by `ABANDONED_ATTEMPT_PREDICATE_SQL`; one statement for
 *     every campaign asked.
 *  2. MC4 across a predictive and a power campaign of one account sharing numbers: the real engine
 *     (claims, attempt inserts, the account claim lock) never has two live calls to one number.
 *  3. `getMany` against a Redis that cannot answer: the batch is marked failed, and the estimates
 *     refresher then publishes no busy agents rather than 0.
 */

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
const { flags } = vi.hoisted(() => ({ flags: { isEnabled: vi.fn(async () => true) } }));
vi.mock('../../../src/feature-flags/index.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/feature-flags/index.js')>()),
  getFeatureFlagService: () => flags,
}));

const { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } = await import('./agency-factories.js');
const { DEFAULTS, insertTenant } = await import('../../../../../packages/db/test/integration/setup/factories.js');
const { agencyContactRepository, agencyPredictiveBrakeRepository, brakeDayZone } = await import('../../../src/db/repositories/agency.repository.js');
const { PacingEngine } = await import('../../../src/agency/pacing-engine.js');
const { PacingHistoryAccumulator } = await import('../../../src/agency/pacing/pacing-history.js');
const { InProcessPacingInvalidationBus } = await import('../../../src/agency/pacing/invalidation-bus.js');
const { AgentStateMachine, AGENT_LEASE_MS, batchReadFailed } = await import('../../../src/agency/agent-state-machine.js');
const { refreshPredictiveEstimates } = await import('../../../src/agency/predictive-estimates-metrics.js');
const metrics = await import('@magick-agency/observability/metrics/agency');
const { TEST_REDIS_URL } = await import('../../helpers/test-redis.js');

beforeEach(truncateAll);
afterAll(closeTestPool);

let seq = 0;
const phone = () => `+9198765${String(++seq).padStart(5, '0')}`;

/** Midnight today in `zone`, as an instant (the statement's `day_start`). */
async function dayStart(zone: string): Promise<Date> {
  const { rows } = await getTestPool().query<{ d: Date }>(
    `SELECT date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1 AS d`, [zone]);
  return rows[0]!.d;
}

/** One ended, answered attempt on its own contact, `msAgo` before now. */
async function answered(campaignId: string, at: Date, kind: 'bridged' | 'abandoned' | 'late' | 'unbridged' | 'live') {
  const contact = await insertAgencyContact(campaignId, { phone_e164: phone() });
  const bridged = kind === 'bridged' ? new Date(at.getTime() + 500)
    : kind === 'late' ? new Date(at.getTime() + 10_000) : null;
  await insertAgencyAttempt(campaignId, contact.id as string, {
    state: kind === 'live' ? 'bridged' : 'ended',
    answered_at: at, bridged_at: bridged, bridge_grace_ms: 3000,
    outcome: kind === 'live' ? null : kind === 'abandoned' ? 'abandoned' : 'completed',
    ended_at: kind === 'live' ? null : new Date(at.getTime() + 20_000),
  });
}

describe('the brake\'s minute counts (one statement, today in the campaign\'s zone)', () => {
  it('counts today from the zone\'s midnight and the last minute, by the abandonment predicate', async () => {
    await insertTenant({ id: DEFAULTS.tenantId });
    const zone = 'Asia/Kolkata';
    const camp = await insertAgencyCampaign({ status: 'running', default_timezone: zone }) as { id: string };
    const other = await insertAgencyCampaign({ status: 'running' }) as { id: string };
    const start = await dayStart(zone);
    const now = Date.now();
    // Before the zone's midnight: not today. (Skipped if the test runs in the zone's first two seconds.)
    await answered(camp.id, new Date(start.getTime() - 60_000), 'abandoned');
    // Today, earlier than the last minute: two answered, one bridged in the grace, one bridged late.
    const earlier = new Date(Math.max(start.getTime() + 1_000, now - 5 * 60_000));
    await answered(camp.id, earlier, 'bridged');
    await answered(camp.id, earlier, 'late');
    // The last minute: one abandoned outright, one never bridged, one bridged in the grace.
    const recent = new Date(now - 10_000);
    await answered(camp.id, recent, 'abandoned');
    await answered(camp.id, recent, 'unbridged');
    await answered(camp.id, recent, 'bridged');
    // A call still in conversation is an answer of its minute (else the minute's abandoned calls,
    // which end in seconds, would outweigh its answers still talking, and PR9 would halve early),
    // and is not abandoned (the predicate judges an ended call).
    await answered(camp.id, recent, 'live');
    // Another campaign's calls are its own.
    await answered(other.id, recent, 'abandoned');

    const counts = await agencyPredictiveBrakeRepository.counts([
      { id: camp.id, timezone: zone }, { id: other.id, timezone: null },
    ]);
    const recentIsToday = recent.getTime() >= start.getTime();
    const earlierIsToday = earlier.getTime() >= start.getTime();
    expect(counts.get(camp.id)).toEqual({
      today: {
        answered: (earlierIsToday ? 2 : 0) + (recentIsToday ? 4 : 0),
        abandoned: (earlierIsToday ? 1 : 0) + (recentIsToday ? 2 : 0),
      },
      lastMinute: { answered: 4, abandoned: 2 },
    });
    expect(counts.get(other.id)).toEqual({ today: { answered: 1, abandoned: 1 }, lastMinute: { answered: 1, abandoned: 1 } });
  });

  it('cuts "today" in UTC for a campaign with no usable zone, and answers zeros for one with no calls', async () => {
    await insertTenant({ id: DEFAULTS.tenantId });
    const camp = await insertAgencyCampaign({ status: 'running' }) as { id: string };
    const quiet = await insertAgencyCampaign({ status: 'running' }) as { id: string };
    const utcStart = await dayStart('UTC');
    await answered(camp.id, new Date(utcStart.getTime() - 1_000), 'bridged');
    const counts = await agencyPredictiveBrakeRepository.counts([
      { id: camp.id, timezone: 'EST' }, { id: quiet.id, timezone: 'Not/AZone' },
    ]);
    expect(brakeDayZone('EST')).toBe('UTC');
    expect(brakeDayZone(' Asia/Kolkata ')).toBe('Asia/Kolkata');
    expect(counts.get(camp.id)!.today).toEqual({ answered: 0, abandoned: 0 });
    expect(counts.get(quiet.id)).toEqual({ today: { answered: 0, abandoned: 0 }, lastMinute: { answered: 0, abandoned: 0 } });
    expect((await agencyPredictiveBrakeRepository.counts([])).size).toBe(0);
  });
});

describe('MC4 across a predictive and a power campaign of one account', () => {
  it('two campaigns sharing numbers never hold two live calls to one number', async () => {
    await insertTenant({ id: DEFAULTS.tenantId });
    const predictive = await insertAgencyCampaign({
      status: 'running', telephony_provider: 'plivo', assignment_mode: 'pool', caller_ids: ['+918041000001'],
      dialling_mode: 'predictive', predictive_min_agents: 1, predictive_ceiling: 3, abandonment_ceiling_pct: 3,
      predictive_target_abandoned_pct: 2,
    }) as { id: string };
    const power = await insertAgencyCampaign({ status: 'running', caller_ids: ['+918041000002'] }) as { id: string };
    const numbers = Array.from({ length: 6 }, () => phone());
    for (const n of numbers) {
      await insertAgencyContact(predictive.id, { phone_e164: n, next_attempt_at: new Date(Date.now() - 1_000) });
      await insertAgencyContact(power.id, { phone_e164: n, next_attempt_at: new Date(Date.now() - 1_000) });
    }
    const pSessions = [];
    const wSessions = [];
    for (let i = 0; i < 4; i++) pSessions.push((await insertAgentSession(predictive.id)).id as string);
    for (let i = 0; i < 4; i++) wSessions.push((await insertAgentSession(power.id)).id as string);
    const all = [...pSessions, ...wSessions];
    const agents = {
      getMany: vi.fn(async (ids: readonly string[]) => ids.map((id) => (all.includes(id) ? { state: 'available', attemptId: null, since: 1 } : null))),
      get: vi.fn(async () => null),
      reserve: vi.fn(async () => 'reserved'),
      set: vi.fn(async () => 'ok'),
    };
    const stations = {
      isLocallyOwned: (id: string) => all.includes(id),
      ownerOf: async (id: string) => (all.includes(id) ? 'r1' : null),
      get: () => undefined,
      broadcast: () => 0,
      send: () => true,
    };
    const pooled = {
      dialPooled: vi.fn(async () => undefined),
      ringingPooled: () => 0,
      cancellablePooled: () => 0,
      cancelRingingPooled: vi.fn(async () => 0),
      takeNoAgentAnswers: () => 0,
      registerPooledCandidates: vi.fn(),
    };
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const engine = new PacingEngine(
      null, '', 'r1', stations as never, agents as never, { dispatch } as never,
      { check: vi.fn(async () => 'clear') } as never,
      {
        bus: new InProcessPacingInvalidationBus(), pooledDialer: pooled,
        history: new PacingHistoryAccumulator({ sink: { upsertMinutes: async () => 0 } }),
      },
    );
    engine.setAutoRounds(false);
    // Each claim waits (up to 300 ms) for the other campaign's, so without the account claim lock
    // the two statements run at the same instant, each reading the other's numbers as idle. With
    // it the second cannot start until the first has finished, and the wait simply lapses.
    const original = agencyContactRepository.claimDialable.bind(agencyContactRepository);
    let waiting: (() => void) | null = null;
    const claim = vi.spyOn(agencyContactRepository, 'claimDialable').mockImplementation(async (...args) => {
      if (waiting) {
        waiting();
        waiting = null;
      } else {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { waiting = null; resolve(); }, 300);
          waiting = () => { clearTimeout(timer); resolve(); };
        });
      }
      return original(...args);
    });
    try {
      // Both campaigns' ticks at once, several times: the claims race for the shared numbers.
      for (let i = 0; i < 3; i++) {
        await Promise.all([engine.tickOnce(predictive.id), engine.tickOnce(power.id)]);
      }
    } finally {
      claim.mockRestore();
      await engine.stop();
    }
    expect(pooled.dialPooled.mock.calls.length).toBeGreaterThan(0);
    expect(dispatch.mock.calls.length).toBeGreaterThan(0);
    const { rows } = await getTestPool().query<{ phone_e164: string; live: number }>(
      `SELECT c.phone_e164, count(*)::int AS live
         FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id
        WHERE a.state <> 'ended'
        GROUP BY c.phone_e164`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.live, r.phone_e164).toBe(1);
    // The predictive campaign's attempts carry no agent; the power campaign's do.
    const { rows: byCampaign } = await getTestPool().query<{ campaign_id: string; with_agent: number; without: number }>(
      `SELECT campaign_id::text, count(reserved_agent_id)::int AS with_agent, count(*) FILTER (WHERE reserved_agent_id IS NULL)::int AS without
         FROM agency_call_attempts GROUP BY campaign_id`);
    const p = byCampaign.find((r) => r.campaign_id === predictive.id)!;
    const w = byCampaign.find((r) => r.campaign_id === power.id)!;
    expect(p.with_agent).toBe(0);
    expect(w.without).toBe(0);
  });
});

describe('a state read that fails as a whole publishes no busy agents', () => {
  it('marks the batch failed against a Redis that cannot answer, and the refresher publishes no 0', async () => {
    await insertTenant({ id: DEFAULTS.tenantId });
    const live = new Redis(TEST_REDIS_URL);
    const sm = new AgentStateMachine(live, 'p:');
    const camp = await insertAgencyCampaign({ status: 'running' }) as { id: string };
    const session = (await insertAgentSession(camp.id)).id as string;
    await sm.set(session, 'on_call', { attemptId: 'x', leaseMs: AGENT_LEASE_MS.on_call });
    const ok = await sm.getMany([session]);
    expect(batchReadFailed(ok)).toBe(false);
    expect(ok[0]!.state).toBe('on_call');
    await live.flushdb();
    // Lapsed keys are a reading (unknown agents), not a failed read.
    expect(batchReadFailed(await sm.getMany([session]))).toBe(false);
    await live.quit();

    const dead = new AgentStateMachine(live, 'p:');
    const failed = await dead.getMany([session]);
    expect(failed).toEqual([null]);
    expect(batchReadFailed(failed)).toBe(true);

    const set = vi.spyOn(metrics, 'setAgencyPredictiveEstimates');
    try {
      await refreshPredictiveEstimates(dead);
      const samples = set.mock.calls.at(-1)![0];
      const own = samples.find((s) => s.campaign_id === camp.id)!;
      expect(Number.isFinite(own.busyAgents)).toBe(false);
      expect(own.agentsFreeWithinSec).toBeNull();
      expect(own.nextFreeSec).toBeNull();
    } finally {
      set.mockRestore();
    }
  });
});
