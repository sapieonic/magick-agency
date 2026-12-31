// Predictive pacing live (docs/predictive.md §6, stage 5): a predictive campaign rings first through
// the `PooledDialer` at the brake's ratio, falls back to 1:1 by the power path where it cannot
// (PD9, PD10), cancels surplus ringing on a carrier that can, and shares its account with power
// campaigns by the same split (MC1–MC2). The mock set is `pacing-engine-strategy.test.ts`'s, with a
// fake pooled dialler; the engine clock is the test's, so the brake's cadence is driven by hand
// (`runPredictiveCadence`).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// The service caller-ID rule (AN2, AN5) reads the organisation's numbers; nothing here is
// dedicated elsewhere or missing from the inventory, so it refuses nothing.
vi.mock('../../../src/agency/service-caller-ids.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/agency/service-caller-ids.js')>()),
  serviceCallerIdsRefused: async () => new Map(),
}));
vi.mock('../../../src/agency/pacing/dial-scopes.js', async (importOriginal) =>
  (await import('../../helpers/pacing-scopes.js')).withUnboundedScopes(await importOriginal()));

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { repos, settings, dedications, flags, phoneNumbers } = vi.hoisted(() => ({
  dedications: { mapForCampaign: vi.fn() },
  repos: {
    campaign: {
      findById: vi.fn(),
      findActive: vi.fn().mockResolvedValue([]),
      countOutstanding: vi.fn().mockResolvedValue(1),
      transitionStatus: vi.fn(),
    },
    inboundRoutes: { listDefaultingTo: vi.fn().mockResolvedValue([]) },
    contact: {
      claimDialable: vi.fn(),
      countDialable: vi.fn(),
      unclaim: vi.fn().mockResolvedValue(undefined),
      unclaimMany: vi.fn().mockResolvedValue(undefined),
      markState: vi.fn().mockResolvedValue(undefined),
    },
    attempt: {
      countLive: vi.fn().mockResolvedValue(0),
      countLiveForAccount: vi.fn().mockResolvedValue(0),
      countLiveByCampaignForAccount: vi.fn().mockResolvedValue(new Map()),
      create: vi.fn(),
      createPooled: vi.fn(),
      setState: vi.fn().mockResolvedValue(null),
    },
    session: { findLiveForCampaign: vi.fn(), setState: vi.fn().mockResolvedValue(null) },
  },
  settings: { getMaxConcurrentCalls: vi.fn().mockResolvedValue(100) },
  flags: { isEnabled: vi.fn(), snapshot: vi.fn() },
  phoneNumbers: { findPinnedAmong: vi.fn() },
}));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyCampaignRepository: repos.campaign,
  agencyContactRepository: repos.contact,
  agencyAttemptRepository: repos.attempt,
  agencyAgentSessionRepository: repos.session,
  agencyAgentCallerIdRepository: dedications,
  agencyInboundRouteRepository: repos.inboundRoutes,
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({ accountSettingsRepository: settings }));
vi.mock('@magick-agency/db/repositories/tenant-phone-assignment.repository', () => ({
  tenantPhoneAssignmentRepository: { findCredentialNumbersForAccount: vi.fn() },
}));
vi.mock('@magick-agency/db/repositories/phone-number.repository', () => ({ phoneNumberRepository: phoneNumbers }));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: {
    agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean', default: false },
    agency_predictive_enabled: { key: 'agency_predictive_enabled', type: 'boolean', default: false },
  },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));

import { PacingEngine, PREDICTIVE_FLAG_TTL_MS, type PacingEngineOptions, type PacingTickObservation } from '../../../src/agency/pacing-engine.js';
import { InProcessPacingInvalidationBus } from '../../../src/agency/pacing/invalidation-bus.js';
import { invalidateDialableCallerIds } from '../../../src/agency/campaign-dialability.js';
import { UNBOUNDED_SCOPES } from '../../helpers/pacing-scopes.js';
import { setCallerIdHolds, type CallerIdHolds } from '../../../src/telephony/caller-id-hold.js';
import { BRAKE_ADJUST_MS, BRAKE_CHECK_MS, SURPLUS_CANCEL_HOLD_MS } from '../../../src/agency/pacing/predictive-pacing-state.js';
import type { PooledCandidates, PooledCandidateSource, PooledDialer } from '../../../src/agency/predictive/pooled-dialing.js';
import type { BrakeCounts } from '../../../src/db/repositories/agency.repository.js';
import { resetDiallingPolicyReader, setDiallingPolicyReader } from '../../../src/seams/dialling-policy.js';
import { agencyPredictiveSurplusDialsTotal, agencyTickIdleTotal } from '@magick-agency/observability/metrics/agency';

const ROTATION = ['+14155550100', '+14155550101'];
const OWNED_NUMBER = '+14155550199';

const PREDICTIVE = {
  id: 'camp-p', name: 'P', tenant_id: 't1', account_id: 'a1',
  status: 'running', caller_ids: [...ROTATION, OWNED_NUMBER],
  telephony_provider: 'plivo', telephony_credential_id: null,
  assignment_mode: 'pool',
  calling_window_start: '00:00:00', calling_window_end: '24:00:00',
  calling_days: [1, 2, 3, 4, 5, 6, 7], default_timezone: 'UTC',
  pause_reason: null, paused_at: null, pause_abandonment_rate_pct: null, abandonment_ceiling_pct: 3,
  dialling_mode: 'predictive', predictive_ceiling: 2, predictive_target_abandoned_pct: 2, predictive_min_agents: 4,
  no_agent_action: 'static_audio', machine_detection: false,
} as any;

const POWER = { ...PREDICTIVE, id: 'camp-w', name: 'W', dialling_mode: 'power' } as any;

function contact(id: string, owner: string | null = null) {
  return { id, phone_e164: '+919876543210', context: {}, attempt_count: 0, assigned_user_id: owner } as any;
}

/** The fake ring-first dialler: `ringing`, `placing` (of `ringing`) and `waiting` are the test's to set. */
function fakePooled() {
  const ringing = new Map<string, number>();
  const placing = new Map<string, number>();
  const waiting = new Map<string, number>();
  let source: PooledCandidateSource | null = null;
  const pooled = {
    dialPooled: vi.fn(async () => undefined),
    ringingPooled: vi.fn((id: string) => ringing.get(id) ?? 0),
    cancellablePooled: vi.fn((id: string) => Math.max(0, (ringing.get(id) ?? 0) - (placing.get(id) ?? 0))),
    cancelRingingPooled: vi.fn(async (_id: string, n: number) => n),
    takeNoAgentAnswers: vi.fn((id: string) => {
      const n = waiting.get(id) ?? 0;
      waiting.set(id, 0);
      return n;
    }),
    registerPooledCandidates: vi.fn((s: typeof source) => { source = s; }),
  } satisfies PooledDialer;
  return { pooled, ringing, placing, waiting, candidates: (id: string): PooledCandidates => source?.(id) ?? { sessionIds: [] } };
}

/** One engine over `floor`: each campaign's agents, all available unless set otherwise. */
function rig(floor: Array<{ row: any; agents: number }>, options: Partial<PacingEngineOptions> = {}) {
  const clock = { t: 10_000_000 };
  const rows: Record<string, any> = {};
  const states: Record<string, string> = {};
  const owned: Record<string, string> = {};
  const sessionsOf: Record<string, Array<{ id: string; agent_user_id: string }>> = {};
  let n = 0;
  for (const { row, agents } of floor) {
    rows[row.id] = row;
    sessionsOf[row.id] = [];
    for (let i = 0; i < agents; i++) {
      const id = `s${++n}`;
      states[id] = 'available';
      owned[id] = row.id;
      sessionsOf[row.id]!.push({ id, agent_user_id: `u-${id}` });
    }
  }
  repos.campaign.findById.mockImplementation(async (id: string) => rows[id] ?? null);
  repos.session.findLiveForCampaign.mockImplementation(async (id: string) => sessionsOf[id] ?? []);
  const get = vi.fn(async (id: string) => (states[id] ? { state: states[id], attemptId: null, since: 1 } : null));
  const agents = {
    get,
    getMany: vi.fn(async (ids: readonly string[]) => Promise.all(ids.map((id) => get(id)))),
    reserve: vi.fn(async (id: string) => {
      if (states[id] !== 'available') return 'lost';
      states[id] = 'reserved';
      return 'reserved';
    }),
    set: vi.fn(async (id: string, s: string) => { states[id] = s; return 'ok'; }),
  };
  const stations = {
    isLocallyOwned: vi.fn((id: string) => id in owned),
    ownerOf: vi.fn(async (id: string) => (id in owned ? 'r1' : null)),
    broadcast: vi.fn(() => 0),
    send: vi.fn(() => true),
    get: vi.fn((id: string) => (id in owned ? { campaignId: owned[id], caps: new Set<string>() } : undefined)),
  };
  const dispatch = vi.fn().mockResolvedValue(undefined);
  const fake = fakePooled();
  const counts = vi.fn(async (_campaigns: ReadonlyArray<{ id: string; timezone: string | null }>): Promise<Map<string, BrakeCounts>> => new Map());
  const e = new PacingEngine(
    null, '', 'r1', stations as any, agents as any, { dispatch } as any, { check: vi.fn().mockResolvedValue('clear') } as any,
    { bus: new InProcessPacingInvalidationBus(), now: () => clock.t, pooledDialer: fake.pooled, predictiveCounts: counts, ...options },
  );
  e.setAutoRounds(false);
  const ticks: PacingTickObservation[] = [];
  e.registerTickObserver((o) => ticks.push(o));
  engines.push(e);
  const lastPlan = (id: string) => {
    const t = ticks.filter((x) => x.campaignId === id && x.mode === 'full').at(-1);
    return t && t.mode === 'full' ? t.plan : undefined;
  };
  return { e, clock, rows, states, agents, stations, dispatch, counts, lastPlan, ...fake };
}

type Rig = ReturnType<typeof rig>;

/** `steps` brake adjustments, each after a tick that observed the floor (no dials during the climb). */
async function climb(r: Rig, campaignId: string, steps: number): Promise<void> {
  const claim = repos.contact.claimDialable.getMockImplementation();
  repos.contact.claimDialable.mockResolvedValue([]);
  for (let i = 0; i < steps; i++) {
    await r.e.tickOnce(campaignId);
    r.clock.t += BRAKE_ADJUST_MS;
    await r.e.runPredictiveCadence();
  }
  if (claim) repos.contact.claimDialable.mockImplementation(claim);
}

const ratioOf = (r: Rig, id: string) => r.e.predictive!.samples().find((s) => s.campaign_id === id);

const engines: PacingEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  resetDiallingPolicyReader();
});

beforeEach(() => {
  vi.clearAllMocks();
  dedications.mapForCampaign.mockResolvedValue(new Map());
  repos.campaign.countOutstanding.mockResolvedValue(1);
  repos.attempt.countLiveForAccount.mockResolvedValue(0);
  repos.attempt.countLiveByCampaignForAccount.mockResolvedValue(new Map());
  repos.contact.countDialable.mockImplementation(async (_id: string, limit: number) => limit);
  let k = 0;
  repos.contact.claimDialable.mockImplementation(async (_id: string, want: number) =>
    Array.from({ length: want }, () => contact(`c${++k}`)));
  const attempt = async (p: any) => ({
    id: `att-${p.contactId}`, caller_id: p.callerId, attempt_number: 1, bridge_grace_ms: 3000, agent_reopened: false,
  });
  repos.attempt.create.mockImplementation(attempt);
  repos.attempt.createPooled.mockImplementation(attempt);
  settings.getMaxConcurrentCalls.mockResolvedValue(100);
  flags.isEnabled.mockImplementation(async (flag: { key: string }) => flag.key === 'agency_dialer_enabled' || flag.key === 'agency_predictive_enabled');
  phoneNumbers.findPinnedAmong.mockResolvedValue([]);
  invalidateDialableCallerIds();
});

describe('ring first: a predictive campaign dials pooled at the brake\'s ratio', () => {
  it('starts at 1:1, pooled: one dial per free agent, no agent reserved, no attempt with an agent', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(4);
    expect(r.agents.reserve).not.toHaveBeenCalled();
    expect(r.dispatch).not.toHaveBeenCalled();
    expect(repos.attempt.create).not.toHaveBeenCalled();
    expect(repos.attempt.createPooled).toHaveBeenCalledTimes(4);
    expect(repos.attempt.createPooled.mock.calls[0]![0]).not.toHaveProperty('reservedAgentId');
    const cmd = (r.pooled.dialPooled.mock.calls[0] as unknown as [any, any]);
    expect(cmd[0]).toMatchObject({ pooled: true, campaignId: 'camp-p' });
    expect(cmd[0]).not.toHaveProperty('sessionId');
    expect(cmd[1].stillAuthorised()).toBe(true);
    expect(ratioOf(r, 'camp-p')).toMatchObject({ ratio: 1, oneToOneReason: null });
  });

  it('climbs by the 15 s rule and asks FLOOR(ratio × free) − ringing: the clamp is lifted (PR4) on this path', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 10); // 1.0 → 2.0 at 0.1 a step, nobody waiting, agents free
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(2);
    r.ringing.set('camp-p', 3);
    await r.e.tickOnce('camp-p');
    // 2 × 4 − 3 = 5 dials for 4 free agents: more than the agents, which only ring-first may do.
    expect(repos.contact.claimDialable).toHaveBeenLastCalledWith('camp-p', 5);
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(5);
    expect(r.lastPlan('camp-p')?.toDial).toBe(5);
  });

  it('counts the dials placed beyond the free agents as surplus `placed`', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 10);
    r.ringing.set('camp-p', 3);
    const inc = vi.spyOn(agencyPredictiveSurplusDialsTotal, 'inc');
    try {
      await r.e.tickOnce('camp-p');
      // 3 ringing + 5 placed = 8 in flight for 4 free: 4 above them, none above before the tick... 3 − 4 < 0.
      expect(inc).toHaveBeenCalledWith({ tenant_id: 't1', campaign_id: 'camp-p', event: 'placed' }, 4);
    } finally {
      inc.mockRestore();
    }
  });

  it('a power campaign with a pooled dialler present dials as ever: reserved, clamped to its agents', async () => {
    const r = rig([{ row: POWER, agents: 4 }], {
      strategyFor: () => ({ mode: 'power', demand: () => 9 }),
    });
    await r.e.tickOnce('camp-w');
    expect(r.agents.reserve).toHaveBeenCalledTimes(4);
    expect(r.dispatch).toHaveBeenCalledTimes(4);
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.lastPlan('camp-w')?.toDial).toBe(4);
    expect(r.e.predictive!.samples()).toEqual([]);
  });

  it('with enough already ringing it holds (`strategy_held`, PR15), not out of contacts', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    r.ringing.set('camp-p', 4);
    const idle = vi.spyOn(agencyTickIdleTotal, 'inc');
    try {
      await r.e.tickOnce('camp-p');
      expect(r.lastPlan('camp-p')).toMatchObject({ toDial: 0, idle: 'strategy_held' });
      expect(idle).toHaveBeenCalledWith({ campaign_id: 'camp-p', reason: 'strategy_held' });
      expect(repos.contact.claimDialable).not.toHaveBeenCalled();
    } finally {
      idle.mockRestore();
    }
  });

  it('never rings an owner\'s dedicated number: the rotation with no owner', async () => {
    dedications.mapForCampaign.mockResolvedValue(new Map([['u-owner', OWNED_NUMBER]]));
    repos.contact.claimDialable.mockImplementation(async (_id: string, want: number) =>
      Array.from({ length: want }, (_, i) => contact(`o${i}`, 'u-owner')));
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    const used = repos.attempt.createPooled.mock.calls.map((c: any[]) => c[0].callerId);
    expect(used).toHaveLength(4);
    for (const n of used) expect(ROTATION).toContain(n);
  });

  it('a pre-dial halt returns every claimed contact undialled (no agent to return)', async () => {
    const r = rig([{ row: { ...PREDICTIVE, predictive_min_agents: 1 }, agents: 2 }]);
    (r.e as any).dnc.check = vi.fn().mockResolvedValue('unavailable');
    let k = 0;
    repos.contact.claimDialable.mockImplementation(async (_id: string, want: number) =>
      Array.from({ length: want }, () => contact(`h${++k}`)));
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(repos.attempt.createPooled).not.toHaveBeenCalled();
    expect(repos.contact.unclaimMany).toHaveBeenCalledWith(['h1', 'h2'], expect.any(Date));
  });

  it('registers its candidates: the campaign\'s sessions, and no hold-back with no caller waiting', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.registerPooledCandidates).toHaveBeenCalledTimes(1);
    expect([...r.candidates('camp-p').sessionIds].sort()).toEqual(['s1', 's2', 's3', 's4']);
    expect(r.candidates('camp-p').hold).toBeUndefined();
    expect(r.candidates('nobody')).toEqual({ sessionIds: [] });
  });

  it('holds back the sessions waiting inbound callers are kept for (IQ2): the preferred one out, the n longest idle to the pick', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    vi.mocked(r.stations.get).mockImplementation((sid: string) =>
      (['s1', 's2', 's4'].includes(sid) ? { campaignId: 'camp-p', caps: new Set(['inbound']) } : sid === 's3'
        ? { campaignId: 'camp-p', caps: new Set() } : undefined) as any);
    await r.e.tickOnce('camp-p');
    (r.e as any).onInvalidation({
      type: 'inbound_waiting', tenantId: 't1', accountId: 'a1', n: 1,
      preferredSessionIds: ['s2', 's3'], poolCampaignIds: null, ttlMs: 60_000,
    });
    // s2 preferred by a caller: out. s3 preferred too, but its station cannot take the caller (IQ46):
    // kept, and never held. The one more for the queue is the pick's to pass over, on the agents'
    // state at the answer.
    const got = r.candidates('camp-p');
    const at = (id: string) => got.sessionIds.indexOf(id);
    expect([...got.sessionIds].sort()).toEqual(['s1', 's3', 's4']);
    expect(got.hold?.n).toBe(1);
    expect(got.hold?.holdable[at('s1')]).toBe(true);
    expect(got.hold?.holdable[at('s3')]).toBe(false);
    expect(got.hold?.holdable[at('s4')]).toBe(true);
  });

  it('never holds back by the last tick\'s order: an agent free then and on a call now is not held in place of one free now', async () => {
    // The review case: s1 was the longest idle at the last tick, then took a call; the tick has not
    // run since (a quiescent campaign). Holding back "the first n of the last tick's order" would
    // hold s1, who frees nobody, and hand s2 (whom the waiting caller should get) to a pooled answer.
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    vi.mocked(r.stations.get).mockImplementation((sid: string) =>
      (['s1', 's2', 's3', 's4'].includes(sid) ? { campaignId: 'camp-p', caps: new Set(['inbound']) } : undefined) as any);
    (r.stations as any).sessionIdsForCampaign = vi.fn((id: string) => (id === 'camp-p' ? ['s1', 's2', 's3', 's4'] : []));
    await r.e.tickOnce('camp-p');
    r.states['s1'] = 'on_call';
    (r.e as any).onInvalidation({
      type: 'inbound_waiting', tenantId: 't1', accountId: 'a1', n: 1,
      preferredSessionIds: [], poolCampaignIds: null, ttlMs: 60_000,
    });
    // Nobody is dropped by an order: every session goes to the pick, with the hold for its script.
    expect(r.candidates('camp-p')).toEqual({
      sessionIds: ['s1', 's2', 's3', 's4'], hold: { n: 1, holdable: [true, true, true, true] },
    });
    // The hold lapses: back to the cheap path.
    r.clock.t += 60_000;
    expect(r.candidates('camp-p')).toEqual({ sessionIds: ['s1', 's2', 's3', 's4'] });
  });

  it('answers from the stations held now, so a campaign paused (and no longer led) still has its ringing calls taken', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    (r.stations as any).sessionIdsForCampaign = vi.fn((id: string) => (id === 'camp-p' ? ['s1', 's2', 's3', 's4', 's9'] : []));
    r.rows['camp-p'] = { ...PREDICTIVE, status: 'paused' };
    await r.e.tickOnce('camp-p');
    await (r.e as any).relinquish('camp-p');
    // A station that attached since the last tick (s9) is a candidate too: the registry is read now.
    expect([...r.candidates('camp-p').sessionIds].sort()).toEqual(['s1', 's2', 's3', 's4', 's9']);
  });
});

describe('the brake, live', () => {
  it('trips to 1:1 when the day\'s rate is over the target, and climbs again once it recovers', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 10);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(2);
    // The first cadence ran the minute check with zeros (under 50 answered): not enforced.
    r.counts.mockResolvedValue(new Map([['camp-p', { today: { answered: 100, abandoned: 3 }, lastMinute: { answered: 2, abandoned: 0 } }]]));
    r.clock.t += BRAKE_CHECK_MS;
    await r.e.tickOnce('camp-p');
    await r.e.runPredictiveCadence();
    expect(r.e.predictive!.brakeOf('camp-p')).toMatchObject({ heldAtOne: true, reason: 'day_rate_over_target' });
    expect(ratioOf(r, 'camp-p')).toMatchObject({ ratio: 1, dayAbandonedPct: 3, targetAbandonedPct: 2 });
    vi.mocked(repos.contact.claimDialable).mockClear();
    await r.e.tickOnce('camp-p');
    expect(repos.contact.claimDialable).toHaveBeenLastCalledWith('camp-p', 4);

    // Recovered at the next minute check: the hold ends and the 15 s rule climbs from 1.
    r.counts.mockResolvedValue(new Map([['camp-p', { today: { answered: 200, abandoned: 3 }, lastMinute: { answered: 2, abandoned: 0 } }]]));
    r.clock.t += BRAKE_CHECK_MS;
    await r.e.tickOnce('camp-p');
    await r.e.runPredictiveCadence();
    expect(r.e.predictive!.brakeOf('camp-p')).toMatchObject({ heldAtOne: false, reason: 'day_rate_recovered' });
    await climb(r, 'camp-p', 1);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(1.1);
  });

  it('a tenant maximum that cannot be read, with none cached, holds the brake under the lowest limit, never the platform\'s 10% (SEC18)', async () => {
    // A tenant a super admin held to 1%, its policy unread: the campaign's own 2% target under its
    // 3% limit would be above it. Failing closed, the brake aims under 0.5% (two thirds of it).
    setDiallingPolicyReader({
      forTenant: () => Promise.reject(new Error('connection reset')),
      noteDialledCode: () => Promise.resolve(false),
    });
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(ratioOf(r, 'camp-p')!.targetAbandonedPct).toBeCloseTo(1 / 3, 10);
    // Read again: the campaign's own target.
    resetDiallingPolicyReader();
    await r.e.tickOnce('camp-p');
    expect(ratioOf(r, 'camp-p')!.targetAbandonedPct).toBe(2);
  });

  it('halves the ratio on a burst (more than half the last minute\'s answers abandoned, at least 20)', async () => {
    const r = rig([{ row: { ...PREDICTIVE, predictive_ceiling: 3 }, agents: 4 }]);
    await climb(r, 'camp-p', 20);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(3);
    r.counts.mockResolvedValue(new Map([['camp-p', { today: { answered: 2000, abandoned: 11 }, lastMinute: { answered: 20, abandoned: 11 } }]]));
    r.clock.t += BRAKE_CHECK_MS;
    await r.e.tickOnce('camp-p');
    await r.e.runPredictiveCadence();
    expect(r.e.predictive!.brakeOf('camp-p')!.reason).toBe('burst_halved');
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(1.5);
    vi.mocked(repos.contact.claimDialable).mockClear();
    await r.e.tickOnce('camp-p');
    expect(repos.contact.claimDialable).toHaveBeenLastCalledWith('camp-p', 6); // FLOOR(1.5 × 4)
  });

  it('a counts read that fails changes nothing: a 1:1 hold is not released', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    r.counts.mockResolvedValue(new Map([['camp-p', { today: { answered: 100, abandoned: 10 }, lastMinute: { answered: 0, abandoned: 0 } }]]));
    await climb(r, 'camp-p', 1);
    expect(r.e.predictive!.brakeOf('camp-p')!.heldAtOne).toBe(true);
    r.counts.mockRejectedValue(new Error('pool down'));
    r.clock.t += BRAKE_CHECK_MS;
    await r.e.tickOnce('camp-p');
    await r.e.runPredictiveCadence();
    expect(r.e.predictive!.brakeOf('camp-p')).toMatchObject({ heldAtOne: true, reason: 'counts_unreadable' });
    expect(ratioOf(r, 'camp-p')).toMatchObject({ ratio: 1, dayAbandonedPct: null });
  });

  it('reads every predictive campaign\'s counts in one statement, in its own zone', async () => {
    const other = { ...PREDICTIVE, id: 'camp-q', default_timezone: 'Asia/Kolkata' };
    const r = rig([{ row: PREDICTIVE, agents: 4 }, { row: other, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    await r.e.tickOnce('camp-q');
    await r.e.runPredictiveCadence();
    expect(r.counts).toHaveBeenCalledTimes(1);
    expect(r.counts.mock.calls[0]![0]).toEqual([{ id: 'camp-p', timezone: 'UTC' }, { id: 'camp-q', timezone: 'Asia/Kolkata' }]);
  });

  it('counts the customers who waited (answers that found no agent): the ratio comes down', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 10);
    r.waiting.set('camp-p', 1);
    await climb(r, 'camp-p', 1);
    expect(r.pooled.takeNoAgentAnswers).toHaveBeenCalledWith('camp-p');
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(1.8);
  });
});

describe('1:1 by the power path (PD9, PD10), and back', () => {
  it('under the minimum agents (PD9) it reserves before the dial, and rings first again when they are back', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 5 }]);
    r.states['s4'] = 'break';
    r.states['s5'] = 'offline';
    await r.e.tickOnce('camp-p');
    // 3 on the campaign (break and offline do not count) < 4: power.
    expect(r.agents.reserve).toHaveBeenCalledTimes(3);
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(ratioOf(r, 'camp-p')).toMatchObject({ ratio: 1, oneToOneReason: 'agents_below_minimum' });
    for (const id of ['s1', 's2', 's3']) r.states[id] = 'on_call';
    r.states['s4'] = 'available';
    vi.mocked(r.agents.reserve).mockClear();
    await r.e.tickOnce('camp-p');
    // 3 on a call + 1 available = 4: ring first, one pooled dial for the one free agent.
    expect(r.agents.reserve).not.toHaveBeenCalled();
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(1);
    expect(ratioOf(r, 'camp-p')!.oneToOneReason).toBeNull();
  });

  it('the flag turned off mid-run: the power path from the next reading, never paused', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(4);
    flags.isEnabled.mockImplementation(async (flag: { key: string }) => flag.key === 'agency_dialer_enabled');
    for (const id of ['s1', 's2', 's3', 's4']) r.states[id] = 'available';
    r.clock.t += PREDICTIVE_FLAG_TTL_MS;
    vi.mocked(r.pooled.dialPooled).mockClear();
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.agents.reserve).toHaveBeenCalledTimes(4);
    expect(r.dispatch).toHaveBeenCalledTimes(4);
    expect(repos.campaign.transitionStatus).not.toHaveBeenCalled();
    expect(ratioOf(r, 'camp-p')!.oneToOneReason).toBe('flag_off');
  });

  it('a lead given up while a tick reads the flag: the tick brings back neither the brake nor the candidates', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    r.clock.t += PREDICTIVE_FLAG_TTL_MS;
    let release!: (on: boolean) => void;
    flags.isEnabled.mockImplementation((flag: { key: string }) => (flag.key === 'agency_predictive_enabled'
      ? new Promise<boolean>((res) => { release = res; })
      : Promise.resolve(true)));
    vi.mocked(r.pooled.dialPooled).mockClear();
    const tick = r.e.tickOnce('camp-p');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await (r.e as any).relinquish('camp-p');
    release(true);
    await tick;
    expect((r.e as any).pooledSessions.has('camp-p')).toBe(false);
    expect((r.e as any).predictive.entries.has('camp-p')).toBe(false);
    // Nor the flag reading that was in flight (the cache's generation, bumped by the forget).
    expect((r.e as any).predictiveFlags.get('camp-p')).toBeUndefined();
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
  });

  it('the supervise pass reads a running predictive campaign\'s two flags from one snapshot, and keeps the predictive one for its ticks', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    const on = new Set(['agency_dialer_enabled', 'agency_predictive_enabled']);
    flags.snapshot.mockImplementation(async () => ({ isEnabled: (f: { key: string }) => on.has(f.key) }));
    flags.isEnabled.mockClear();
    repos.campaign.findActive.mockResolvedValueOnce([PREDICTIVE]);
    await (r.e as any).superviseOnce();
    expect(flags.snapshot).toHaveBeenCalledTimes(1);
    expect(flags.snapshot).toHaveBeenCalledWith({ tenantId: 't1', accountId: 'a1' });
    expect(flags.isEnabled).not.toHaveBeenCalled();
    expect((r.e as any).predictiveFlags.get('camp-p')).toBe(true);
    // The tick finds it fresh: no read of its own.
    await r.e.tickOnce('camp-p');
    expect(flags.isEnabled.mock.calls.filter((c: any[]) => c[0].key === 'agency_predictive_enabled')).toHaveLength(0);
    expect(r.pooled.dialPooled).toHaveBeenCalled();
    await (r.e as any).relinquish('camp-p');

    // The dialer flag off: not led, and the predictive reading not kept.
    on.delete('agency_dialer_enabled');
    repos.campaign.findActive.mockResolvedValueOnce([PREDICTIVE]);
    await (r.e as any).superviseOnce();
    expect(r.e.leading()).not.toContain('camp-p');
    expect((r.e as any).predictiveFlags.get('camp-p')).toBeUndefined();
  });

  it('the flag reading is cached: a tick within its TTL costs no flag read', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    await r.e.tickOnce('camp-p');
    const reads = flags.isEnabled.mock.calls.filter((c: any[]) => c[0].key === 'agency_predictive_enabled');
    expect(reads).toHaveLength(1);
  });

  it('with media workers (PD5) it dials 1:1 by power', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }], { mediaWorkers: 1 });
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.dispatch).toHaveBeenCalledTimes(4);
    expect(ratioOf(r, 'camp-p')!.oneToOneReason).toBe('media_workers');
  });

  it('switched to power while its pooled calls still ring: power holds a free agent for each until they have rung out (PR31)', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(4);
    // Paused, made power, resumed: the four pooled calls still ring.
    r.rows['camp-p'] = { ...PREDICTIVE, dialling_mode: 'power' };
    r.ringing.set('camp-p', 3);
    vi.mocked(r.pooled.dialPooled).mockClear();
    r.dispatch.mockClear();
    await r.e.tickOnce('camp-p');
    // Four free, three held for the ringing calls: one power dial.
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.dispatch).toHaveBeenCalledTimes(1);
    r.ringing.set('camp-p', 0);
    await r.e.tickOnce('camp-p');
    expect(r.dispatch).toHaveBeenCalledTimes(4);
  });

  it('a carrier that no longer cancels ringing calls: power from the next tick, and nothing ringing is cancelled', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(4);
    r.rows['camp-p'] = { ...PREDICTIVE, telephony_provider: 'voicelink' };
    for (const id of ['s1', 's2']) r.states[id] = 'available';
    for (const id of ['s3', 's4']) r.states[id] = 'on_call';
    r.ringing.set('camp-p', 8);
    vi.mocked(r.pooled.dialPooled).mockClear();
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
    // The 8 pooled calls still ringing each keep a free agent for their answer (PR31): power
    // places none while they ring, and the free agents stay `available` for the pick.
    expect(r.dispatch).not.toHaveBeenCalled();
    expect(r.states['s1']).toBe('available');
    expect(ratioOf(r, 'camp-p')!.oneToOneReason).toBe('carrier_not_capable');
    // Once they have rung out, the free agents are power's again.
    r.ringing.set('camp-p', 0);
    await r.e.tickOnce('camp-p');
    expect(r.dispatch).toHaveBeenCalledTimes(2);
  });

  it('agents falling under the minimum (PD9) with pooled calls ringing: the surplus at 1:1 is cancelled, an agent held for each call left ringing (PR31)', async () => {
    const r = rig([{ row: { ...PREDICTIVE, predictive_min_agents: 4 }, agents: 6 }]);
    await climb(r, 'camp-p', 10);
    // Three agents leave (a break): 3 on the campaign, under the minimum of 4, all free.
    for (const id of ['s4', 's5', 's6']) r.states[id] = 'break';
    for (const id of ['s1', 's2', 's3']) r.states[id] = 'available';
    r.ringing.set('camp-p', 10);
    vi.mocked(r.pooled.dialPooled).mockClear();
    r.dispatch.mockClear();
    await r.e.tickOnce('camp-p');
    expect(ratioOf(r, 'camp-p')?.oneToOneReason ?? 'agents_below_minimum').toBe('agents_below_minimum');
    // Every free agent is held for a ringing call: power reserves none of them.
    expect(r.dispatch).not.toHaveBeenCalled();
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    // At 1:1, FLOOR(1 × (3 + 1)) = 4 may ring: the other 6 are cancelled (the carrier can).
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledWith('camp-p', 6);
    expect(r.dispatch).not.toHaveBeenCalled();
  });

  it('a PD10 fall-back holds the brake at 1 and it climbs from 1 when predictive is back', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 10);
    r.rows['camp-p'] = { ...PREDICTIVE, telephony_provider: 'voicelink' };
    await climb(r, 'camp-p', 1);
    expect(r.e.predictive!.brakeOf('camp-p')!.ratio).toBe(1);
    r.rows['camp-p'] = PREDICTIVE;
    await climb(r, 'camp-p', 1);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(1.1);
  });

  it('a campaign paused, made power or given up forgets its brake: dialling again starts at 1:1', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 4 }]);
    await climb(r, 'camp-p', 5);
    expect(r.e.predictive!.brakeOf('camp-p')).not.toBeNull();
    r.rows['camp-p'] = { ...PREDICTIVE, status: 'paused' };
    await r.e.tickOnce('camp-p');
    expect(r.e.predictive!.brakeOf('camp-p')).toBeNull();
    r.rows['camp-p'] = PREDICTIVE;
    await r.e.tickOnce('camp-p');
    expect(r.e.predictive!.brakeOf('camp-p')!.ratio).toBe(1);
  });
});

describe('a switch of mode while paused reaches the agents (AS21)', () => {
  it('resumed as power: the resume\'s campaign_state names the mode, and the team\'s dial activity is told to forget the campaign', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 2 }]);
    const forgot: string[] = [];
    r.e.registerNotPredictive((id) => forgot.push(id));
    await r.e.tickOnce('camp-p');
    expect(forgot).toEqual([]);
    r.rows['camp-p'] = { ...PREDICTIVE, status: 'paused', pause_reason: 'supervisor' };
    await r.e.tickOnce('camp-p');
    expect(forgot).toEqual([]);
    r.rows['camp-p'] = { ...PREDICTIVE, dialling_mode: 'power' };
    await r.e.tickOnce('camp-p');
    expect(forgot).toEqual(['camp-p']);
    const frames = r.stations.broadcast.mock.calls.map((c: any[]) => c[1]);
    expect(frames.at(-1)).toMatchObject({ event: 'campaign_state', status: 'running', reason: 'resumed', dialling_mode: 'power' });
    expect(frames.at(-2)).toMatchObject({ event: 'campaign_state', status: 'paused', dialling_mode: 'predictive' });
  });

  it('a predictive campaign that stops is forgotten too: its team entry does not outlive it', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 2 }]);
    const forgot: string[] = [];
    r.e.registerNotPredictive((id) => forgot.push(id));
    await r.e.tickOnce('camp-p');
    expect(forgot).toEqual([]);
    // Stop pressed and nothing left live: the tick finalises it and gives up the lead.
    r.rows['camp-p'] = { ...PREDICTIVE, status: 'stopping' };
    repos.campaign.transitionStatus.mockResolvedValueOnce({ ...PREDICTIVE, status: 'stopped' });
    await r.e.tickOnce('camp-p');
    expect(forgot).toEqual(['camp-p']);
  });
});

describe('surplus ringing is cancelled when the brake allows fewer', () => {
  it('agents drop: what is ringing over FLOOR(ratio × (free + 1)) is cancelled after the hold', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 6 }]);
    await climb(r, 'camp-p', 10); // ratio 2
    r.ringing.set('camp-p', 12); // 2 × 6
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    await r.e.tickOnce('camp-p');
    // 1 free: allowed FLOOR(2 × 2) = 4, 8 over, but not before the excess has lasted the hold.
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    const inc = vi.spyOn(agencyPredictiveSurplusDialsTotal, 'inc');
    try {
      await r.e.tickOnce('camp-p');
      await (r.e as any).drainCancels();
      expect(r.pooled.cancelRingingPooled).toHaveBeenCalledWith('camp-p', 8);
      // The dialer counts each hangup it sends (`cancelRingingPooled`); pacing does not count them again.
      expect(inc).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'cancelled' }), expect.anything());
    } finally {
      inc.mockRestore();
    }
  });

  it('dials still being placed are never hung up, and the rest of the excess goes once they are placed, not after another hold (PR21)', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 6 }]);
    await climb(r, 'camp-p', 10); // ratio 2
    r.ringing.set('camp-p', 12);
    r.placing.set('camp-p', 6); // of the 12, 6 are still being placed
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    vi.mocked(r.pooled.dialPooled).mockClear();
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    // 1 free: allowed FLOOR(2 × 2) = 4, 8 over; only the 6 placed can be hung up.
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledTimes(1);
    expect(r.pooled.cancelRingingPooled).toHaveBeenLastCalledWith('camp-p', 6);
    // The dialler no longer counts the 6 it is cancelling; the 6 being placed are now placed,
    // still 2 over: they go on the next tick, with no second hold.
    r.ringing.set('camp-p', 6);
    r.placing.set('camp-p', 0);
    r.clock.t += 100;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledTimes(2);
    expect(r.pooled.cancelRingingPooled).toHaveBeenLastCalledWith('camp-p', 2);
    // Pacing counted the dials being placed as ringing throughout: none were dialled beside them.
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    // Within the allowance now; a fresh excess waits the full hold again.
    r.ringing.set('camp-p', 4);
    r.clock.t += 100;
    await r.e.tickOnce('camp-p');
    r.ringing.set('camp-p', 6);
    r.clock.t += 100;
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS - 1;
    await r.e.tickOnce('camp-p');
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledTimes(2);
    r.clock.t += 1;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledTimes(3);
    expect(r.pooled.cancelRingingPooled).toHaveBeenLastCalledWith('camp-p', 2);
  });

  it('a one-agent wobble cancels nothing', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 6 }]);
    await climb(r, 'camp-p', 10);
    r.ringing.set('camp-p', 12);
    r.states['s6'] = 'on_call'; // an answer took one agent: 5 free, allowed FLOOR(2 × 6) = 12
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS * 5;
    await r.e.tickOnce('camp-p');
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
  });

  it('a campaign that detects answering machines cancels nothing: a dial read as ringing may be answered (PR21 as amended for PR44)', async () => {
    const r = rig([{ row: { ...PREDICTIVE, machine_detection: true }, agents: 6 }]);
    await climb(r, 'camp-p', 10); // ratio 2
    r.ringing.set('camp-p', 12);
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS * 5;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
    // Detection turned off: the same excess is cancelled as ever.
    r.rows['camp-p'] = { ...PREDICTIVE, machine_detection: false };
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledWith('camp-p', 8);
  });

  it('nor on a fall back to 1:1 (PR31) when it detects machines', async () => {
    const r = rig([{ row: { ...PREDICTIVE, predictive_min_agents: 4, machine_detection: true }, agents: 6 }]);
    await climb(r, 'camp-p', 10);
    for (const id of ['s4', 's5', 's6']) r.states[id] = 'break';
    for (const id of ['s1', 's2', 's3']) r.states[id] = 'available';
    r.ringing.set('camp-p', 10);
    r.dispatch.mockClear();
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS * 5;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
    // Each free agent is still held for a ringing call.
    expect(r.dispatch).not.toHaveBeenCalled();
  });

  it('an excess that clears within the hold cancels nothing', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 6 }]);
    await climb(r, 'camp-p', 10);
    r.ringing.set('camp-p', 12);
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    await r.e.tickOnce('camp-p');
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'available';
    r.clock.t += SURPLUS_CANCEL_HOLD_MS - 1;
    await r.e.tickOnce('camp-p');
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    r.clock.t += 2;
    await r.e.tickOnce('camp-p');
    expect(r.pooled.cancelRingingPooled).not.toHaveBeenCalled();
  });
});

describe('the account\'s split with a power campaign (MC1–MC2)', () => {
  it('the power campaign keeps its share when a predictive one asks for more than its agents', async () => {
    settings.getMaxConcurrentCalls.mockResolvedValue(6);
    const r = rig([{ row: PREDICTIVE, agents: 4 }, { row: POWER, agents: 4 }]);
    await climb(r, 'camp-p', 10); // predictive at 2: asks 8
    vi.mocked(r.pooled.dialPooled).mockClear();
    r.dispatch.mockClear();
    for (const id of Object.keys(r.states)) r.states[id] = 'available';
    (r.e as any).beginLeading(PREDICTIVE);
    (r.e as any).beginLeading(POWER);
    await r.e.runRound();
    expect(r.lastPlan('camp-p')?.toDial).toBe(3);
    expect(r.lastPlan('camp-w')?.toDial).toBe(3);
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(3);
    expect(r.dispatch).toHaveBeenCalledTimes(3);
  });
});

describe('a carrier whose trunk fills up (docs/gossip.md GS9)', () => {
  const GOSSIP = { ...PREDICTIVE, telephony_provider: 'gossip', caller_ids: [...ROTATION] } as any;
  /** The campaign blamed for having no caller ID: never for a trunk that is only full. */
  const misconfigured = (r: Rig) => vi.spyOn(r.e as any, 'noteMisconfigured');
  /** The caller IDs held now, as another process sees them too. */
  const held = new Set<string>();
  beforeEach(() => {
    held.clear();
    setCallerIdHolds({
      hold: async (_p, id) => { held.add(id); },
      withoutHeld: async (_p, ids) => ids.filter((id) => !held.has(id)),
    } satisfies CallerIdHolds);
  });
  afterEach(() => setCallerIdHolds(null));

  it('one ring-first tick places ten dials at most; the next tick places the rest', async () => {
    const r = rig([{ row: GOSSIP, agents: 14 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(10);
    r.ringing.set('camp-p', 10);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(14);
  });

  it('no other carrier has that limit', async () => {
    const r = rig([{ row: PREDICTIVE, agents: 14 }]);
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(14);
  });

  it('the trunk fills up in the middle of a batch: the rest is handed back undialled', async () => {
    const r = rig([{ row: GOSSIP, agents: 6 }]);
    misconfigured(r);
    r.pooled.dialPooled.mockImplementation(async () => {
      if (r.pooled.dialPooled.mock.calls.length === 2) for (const id of ROTATION) held.add(id);
      return undefined;
    });
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(2);
    expect(repos.attempt.createPooled).toHaveBeenCalledTimes(2);
    expect(repos.contact.unclaimMany.mock.calls.flatMap(([ids]) => ids)).toHaveLength(4);
    expect(misconfigured(r)).not.toHaveBeenCalled();
  });

  it('one of its numbers fills up: the batch goes on with the other', async () => {
    const r = rig([{ row: GOSSIP, agents: 6 }]);
    r.pooled.dialPooled.mockImplementation(async () => { held.add(ROTATION[0]!); return undefined; });
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(6);
    expect(repos.attempt.createPooled.mock.calls.slice(1).map(([p]) => p.callerId)).toEqual(Array(5).fill(ROTATION[1]));
  });

  it('power, the same: the agents not dialled for are free again', async () => {
    const r = rig([{ row: { ...GOSSIP, id: 'camp-w', dialling_mode: 'power' }, agents: 4 }]);
    misconfigured(r);
    r.dispatch.mockImplementation(async () => { for (const id of ROTATION) held.add(id); });
    await r.e.tickOnce('camp-w');
    expect(r.dispatch).toHaveBeenCalledTimes(1);
    expect(Object.values(r.states).sort()).toEqual(['available', 'available', 'available', 'reserved']);
    expect(misconfigured(r)).not.toHaveBeenCalled();
  });

  it('every number at rest: nothing is dialled, and the surplus still ringing is cancelled all the same', async () => {
    const r = rig([{ row: GOSSIP, agents: 6 }]);
    await climb(r, 'camp-p', 10); // ratio 2
    r.pooled.dialPooled.mockClear();
    r.ringing.set('camp-p', 12);
    for (const id of ROTATION) held.add(id);
    for (const id of ['s2', 's3', 's4', 's5', 's6']) r.states[id] = 'on_call';
    await r.e.tickOnce('camp-p');
    r.clock.t += SURPLUS_CANCEL_HOLD_MS;
    await r.e.tickOnce('camp-p');
    await (r.e as any).drainCancels();
    expect(r.pooled.cancelRingingPooled).toHaveBeenCalledWith('camp-p', 8);
    // The answers still to come have their agents to pick from.
    expect(r.candidates('camp-p').sessionIds.length).toBeGreaterThan(0);
    r.ringing.set('camp-p', 0);
    repos.contact.claimDialable.mockClear();
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).not.toHaveBeenCalled();
    expect(repos.contact.claimDialable).not.toHaveBeenCalled();
    // It asks for no share of the account's calls either.
    expect(r.lastPlan('camp-p')).toMatchObject({ toDial: 0, idle: 'caller_ids_held' });
    held.clear();
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalled();
  });

  it('a slow trunk: a batch stops after a second, and the next tick looks at the agents again', async () => {
    const r = rig([{ row: GOSSIP, agents: 6 }]);
    r.pooled.dialPooled.mockImplementation(async () => { r.clock.t += 400; return undefined; });
    await r.e.tickOnce('camp-p');
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(3);
    expect(repos.contact.unclaimMany.mock.calls.flatMap(([ids]) => ids)).toHaveLength(3);
    r.rows['camp-p'] = PREDICTIVE;
    r.pooled.dialPooled.mockClear();
    await r.e.tickOnce('camp-p');
    // Another carrier's batch goes on to its end, as before.
    expect(r.pooled.dialPooled).toHaveBeenCalledTimes(6);
  });

  describe('counts the lines of the trunk', () => {
    const lines = (limit: number, live: number, trunks = 1) => ({
      ...UNBOUNDED_SCOPES,
      trunkLines: async () => Array.from({ length: trunks }, (_, i) => ({ trunkId: `t${i}`, limit, callerIds: trunks === 1 ? [...ROTATION] : [ROTATION[i]!] })),
      trunkLive: async (id: string) => (id === 't0' ? live : 0),
    });

    it('plans no more than are free', async () => {
      const r = rig([{ row: GOSSIP, agents: 6 }], { scopes: lines(8, 5) });
      await r.e.tickOnce('camp-p');
      expect(r.pooled.dialPooled).toHaveBeenCalledTimes(3);
    });

    it('none free: its numbers rest, nothing is dialled, and it looks again', async () => {
      const r = rig([{ row: GOSSIP, agents: 6 }], { scopes: lines(8, 8) });
      await r.e.tickOnce('camp-p');
      expect(r.pooled.dialPooled).not.toHaveBeenCalled();
      expect(repos.contact.claimDialable).not.toHaveBeenCalled();
      expect(r.lastPlan('camp-p')).toMatchObject({ idle: 'caller_ids_held' });
    });

    it('one of two trunks full: the numbers on the other are used', async () => {
      const r = rig([{ row: GOSSIP, agents: 6 }], { scopes: lines(8, 8, 2) });
      await r.e.tickOnce('camp-p');
      const used = repos.attempt.createPooled.mock.calls.map(([p]) => p.callerId);
      expect(used.length).toBe(6);
      expect(new Set(used)).toEqual(new Set([ROTATION[1]]));
    });
  });

  it('the brake does not climb while every number rests', async () => {
    const r = rig([{ row: GOSSIP, agents: 5 }]);
    for (const id of ROTATION) held.add(id);
    await climb(r, 'camp-p', 10);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(1);
    held.clear();
    await climb(r, 'camp-p', 10);
    expect(ratioOf(r, 'camp-p')!.ratio).toBe(2);
  });
});
