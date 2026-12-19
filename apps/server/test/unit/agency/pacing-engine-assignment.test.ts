import { describe, it, expect, vi, beforeEach } from 'vitest';
// The dial scopes beyond the account cap (PL14, CR13) are not this file's subject: unbounded.
// CR9: a service-account campaign's dial pool drops the numbers pinned to a credential
// (`dialableCallerIds`); none of this file's numbers is.
// The service caller-ID rule (AN2, AN5) reads the organisation's numbers; nothing here is
// dedicated elsewhere or missing from the inventory, so it refuses nothing.
vi.mock('../../../src/agency/service-caller-ids.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/agency/service-caller-ids.js')>()),
  serviceCallerIdsRefused: async () => new Map(),
}));
vi.mock('@magick-agency/db/repositories/phone-number.repository', () => ({
  phoneNumberRepository: { findPinnedAmong: vi.fn(async () => []) },
}));
vi.mock('../../../src/agency/pacing/dial-scopes.js', async (importOriginal) =>
  (await import('../../helpers/pacing-scopes.js')).withUnboundedScopes(await importOriginal()));

// ---------------------------------------------------------------------------
// Contact assignment in the tick (CA1, CA3): on a `strict` or `preferred` campaign an agent
// with nothing due is not reserved, every reserved agent is paired with the contact claimed
// FOR them (never by position), and each available agent hears their `queue` frame when it
// changes. `pool` mode is the tick as it was: `claimDialable` with N, no probe, no frame.
//
// The SQL of the per-agent claim and of the queue probe is proven on real Postgres
// (`test/integration/agency/agency-contact-claim-owner.test.ts`,
// `agency-agent-queue.test.ts`); this file is the tick's use of them.
// ---------------------------------------------------------------------------

const { childLog } = vi.hoisted(() => ({
  // One logger for every child, so the engine's logs can be asserted.
  childLog: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => childLog,
}));

const { repos, settings } = vi.hoisted(() => ({
  repos: {
    campaign: {
      findById: vi.fn(),
      findActive: vi.fn().mockResolvedValue([]),
      countOutstanding: vi.fn().mockResolvedValue(1),
      transitionStatus: vi.fn(),
    },
    contact: {
      claimDialable: vi.fn().mockResolvedValue([]),
      claimForAgents: vi.fn().mockResolvedValue([]),
      probeAgentQueues: vi.fn(),
      probeCampaignQueue: vi.fn(),
      unclaim: vi.fn().mockResolvedValue(undefined),
      unclaimMany: vi.fn().mockResolvedValue(undefined),
      markState: vi.fn().mockResolvedValue(undefined),
    },
    attempt: {
      countLive: vi.fn().mockResolvedValue(0),
      countLiveForAccount: vi.fn().mockResolvedValue(0),
      create: vi.fn(),
      setState: vi.fn().mockResolvedValue(null),
    },
    session: { findLiveForCampaign: vi.fn().mockResolvedValue([]), setState: vi.fn().mockResolvedValue(null) },
    callerIds: { mapForCampaign: vi.fn() },
  },
  settings: { getMaxConcurrentCalls: vi.fn().mockResolvedValue(10) },
}));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyCampaignRepository: repos.campaign,
  agencyContactRepository: repos.contact,
  agencyAttemptRepository: repos.attempt,
  agencyAgentSessionRepository: repos.session,
  agencyAgentCallerIdRepository: repos.callerIds,
  // No inbound route files callers under the campaign (docs/call-log.md §5, CL8).
  agencyInboundRouteRepository: { listDefaultingTo: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: settings,
}));
const { flags } = vi.hoisted(() => ({ flags: { isEnabled: vi.fn().mockResolvedValue(true) } }));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: { agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean', default: false } },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
const { fallback } = vi.hoisted(() => ({
  fallback: { sweep: vi.fn().mockResolvedValue(0), unstaffed: vi.fn().mockResolvedValue(0) },
}));
vi.mock('../../../src/agency/pacing/callback-fallback.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/agency/pacing/callback-fallback.js')>()),
  CALLBACK_FALLBACK_SWEEP_MS: 30_000,
  sweepCallbackFallback: fallback.sweep,
  sweepUnstaffedOwners: fallback.unstaffed,
}));

import { DEDICATION_READ_FAILURE_LOG_MS, PacingEngine, type PacingTickObservation } from '../../../src/agency/pacing-engine.js';
import * as metrics from '@magick-agency/observability/metrics/agency';
import {
  getPacingInvalidationBus,
  InProcessPacingInvalidationBus,
  type PacingInvalidationEvent,
} from '../../../src/agency/pacing/invalidation-bus.js';

const CAMPAIGN = {
  id: 'camp-1', name: 'Q3', tenant_id: 't1', account_id: 'a1',
  status: 'running', caller_ids: ['+14155550100'],
  calling_window_start: '00:00:00', calling_window_end: '24:00:00',
  calling_days: [1, 2, 3, 4, 5, 6, 7], default_timezone: 'UTC',
  pause_reason: null, paused_at: null, pause_abandonment_rate_pct: null, abandonment_ceiling_pct: 3,
  disposition_catalog: [{ code: 'callback', label: 'Call back', requires_datetime: true }],
  assignment_mode: 'strict', callback_fallback: 'pool', callback_owner_grace_minutes: 30,
} as any;

/** Three agents, s1 longest idle; each session's agent is `u<n>`. */
const SESSIONS = [
  { id: 's1', agent_user_id: 'u1' },
  { id: 's2', agent_user_id: 'u2' },
  { id: 's3', agent_user_id: 'u3' },
];

function contact(id: string, owner: string | null) {
  return { id, phone_e164: '+919876543210', context: {}, attempt_count: 0, assigned_user_id: owner } as any;
}

function makeAgents(states: Record<string, string>) {
  const order = ['s1', 's2', 's3'];
  const get = vi.fn(async (id: string) => (
    states[id] ? { state: states[id], attemptId: null, since: 1_000 + order.indexOf(id) } : null));
  return {
    get,
    getMany: vi.fn(async (ids: readonly string[]) => Promise.all(ids.map((id) => get(id)))),
    reserve: vi.fn(async (id: string) => (states[id] === 'available' ? 'reserved' : 'lost')),
    set: vi.fn().mockResolvedValue(undefined),
  };
}

/** `withoutQueuePool`: stations that did not declare `queue_pool` (AS18: an older console or app). */
function makeStations(owned: string[], send = vi.fn((_id: string, _frame: unknown) => true), withoutQueuePool: string[] = []) {
  return {
    isLocallyOwned: vi.fn((id: string) => owned.includes(id)),
    ownerOf: vi.fn(async (id: string) => (owned.includes(id) ? 'r1' : null)),
    broadcast: vi.fn(() => owned.length),
    send,
    get: vi.fn((id: string) => (owned.includes(id)
      ? { campaignId: 'camp-1', caps: new Set(withoutQueuePool.includes(id) ? [] : ['queue_pool']) }
      : undefined)),
  };
}

/** A probe answer: `due` agents have an own contact due; the rest have one in an hour. */
const LATER = new Date(Date.now() + 3_600_000);
function probe(due: string[], opts: { all?: string[]; pool?: { dueCount: number } | null; callbacksOnly?: string[] } = {}) {
  const later = LATER;
  return {
    agents: (opts.all ?? ['u1', 'u2', 'u3']).map((u) => ({
      agentUserId: u,
      ownDue: due.includes(u),
      ownNextAt: due.includes(u) ? new Date(Date.now() - 1_000) : later,
      ownHasNonCallback: due.includes(u) ? null : !(opts.callbacksOnly ?? []).includes(u),
    })),
    pool: opts.pool === undefined ? null : opts.pool && { dueCount: opts.pool.dueCount, nextAt: null, hasNonCallback: null },
  };
}

function engine(stations: any, agents: any, dispatch = vi.fn().mockResolvedValue(undefined), now?: () => number) {
  const e = new PacingEngine(
    null, '', 'r1', stations, agents, { dispatch } as any, { check: vi.fn().mockResolvedValue('clear') } as any,
    now ? { now } : {},
  );
  const ticks: PacingTickObservation[] = [];
  e.registerTickObserver((o) => ticks.push(o));
  return { e, dispatch, ticks };
}

beforeEach(() => {
  vi.clearAllMocks();
  repos.campaign.findById.mockResolvedValue(CAMPAIGN);
  repos.campaign.countOutstanding.mockResolvedValue(1);
  repos.session.findLiveForCampaign.mockResolvedValue(SESSIONS);
  repos.contact.claimDialable.mockResolvedValue([]);
  repos.contact.claimForAgents.mockResolvedValue([]);
  repos.attempt.create.mockImplementation(async (p: any) => ({ id: `att-${p.contactId}`, caller_id: p.callerId, attempt_number: 1 }));
  repos.callerIds.mapForCampaign.mockResolvedValue(new Map());
  settings.getMaxConcurrentCalls.mockResolvedValue(10);
  fallback.sweep.mockResolvedValue(0);
  fallback.unstaffed.mockResolvedValue(0);
});

describe('strict / preferred: an agent with nothing due is not reserved (CA3)', () => {
  it('reserves only the agents with something due, in fairness order, and claims for them by user', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u3']));
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3']), agents);

    await e.tickOnce('camp-1');

    expect(repos.contact.probeAgentQueues).toHaveBeenCalledWith('camp-1', ['u1', 'u2', 'u3'], expect.objectContaining({
      callbackCodes: ['callback'],
    }));
    expect(agents.reserve.mock.calls.map((c) => c[0])).toEqual(['s1', 's3']);
    expect(repos.contact.claimForAgents).toHaveBeenCalledWith('camp-1', ['u1', 'u3'], 'strict');
    expect(repos.contact.claimDialable).not.toHaveBeenCalled();
  });

  it('nothing due for anyone: no reservation, no claim, idle `nothing_due`, and the tick is not quiescent', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe([]));
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e, ticks } = engine(makeStations(['s1', 's2', 's3']), agents);

    await e.tickOnce('camp-1');

    expect(agents.reserve).not.toHaveBeenCalled();
    expect(repos.contact.claimForAgents).not.toHaveBeenCalled();
    const full = ticks.find((t) => t.mode === 'full') as Extract<PacingTickObservation, { mode: 'full' }>;
    expect(full.plan).toMatchObject({ toDial: 0, idle: 'nothing_due' });
    // Retries fall due with time, and nothing announces that: the campaign keeps ticking.
    expect(full.quiescent).toBe(false);
    // The probe saw open contacts (every reading has a `next_due_at`), so completion cannot be
    // due and the roster is not counted this tick.
    expect(repos.campaign.countOutstanding).not.toHaveBeenCalled();
    expect(repos.campaign.transitionStatus).not.toHaveBeenCalled();
  });

  it('nothing due and every queue empty: completion is evaluated on the idle tick', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue({
      agents: ['u1', 'u2', 'u3'].map((u) => ({ agentUserId: u, ownDue: false, ownNextAt: null, ownHasNonCallback: null })),
      pool: null,
    });
    repos.campaign.countOutstanding.mockResolvedValueOnce(0);
    repos.campaign.transitionStatus.mockResolvedValueOnce(null);
    const { e, ticks } = engine(makeStations(['s1', 's2', 's3']), makeAgents({ s1: 'available', s2: 'available', s3: 'available' }));

    await e.tickOnce('camp-1');

    const full = ticks.find((t) => t.mode === 'full') as Extract<PacingTickObservation, { mode: 'full' }>;
    expect(full.plan).toMatchObject({ toDial: 0, idle: 'nothing_due' });
    expect(repos.campaign.countOutstanding).toHaveBeenCalledWith('camp-1');
    expect(repos.campaign.transitionStatus).toHaveBeenCalledWith('camp-1', ['running'], 'completed');
  });

  it('preferred: agents without own work are reserved only up to the due pool contacts', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'preferred' });
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u3'], { pool: { dueCount: 1 } }));
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3']), agents);

    await e.tickOnce('camp-1');

    // u3 has own work; of u1 and u2, only the longest idle takes the one pool contact.
    expect(agents.reserve.mock.calls.map((c) => c[0])).toEqual(['s1', 's3']);
    expect(repos.contact.claimForAgents).toHaveBeenCalledWith('camp-1', ['u1', 'u3'], 'preferred');
    expect(repos.contact.probeAgentQueues).toHaveBeenCalledWith('camp-1', ['u1', 'u2', 'u3'], expect.objectContaining({
      pool: { dueCap: 3 },
    }));
  });
});

describe('dedicated caller IDs: the contact\'s owner decides the number (DN2, DN4)', () => {
  const POOL = ['+14155550100', '+14155550101', '+14155550102'];

  it('an owned contact dials from its owner\'s number, the rest from the rotation; the map is read once per batch', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'preferred', caller_ids: POOL });
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2', 'u3']));
    // u1 owns theirs (dedicated); u2's is a pool contact; u3 owns theirs (no dedication).
    repos.contact.claimForAgents.mockResolvedValue([
      { agentUserId: 'u1', contact: contact('c-of-u1', 'u1') },
      { agentUserId: 'u2', contact: contact('c-pool', null) },
      { agentUserId: 'u3', contact: contact('c-of-u3', 'u3') },
    ]);
    repos.callerIds.mapForCampaign.mockResolvedValue(new Map([['u1', '+14155550101'], ['u9', '+14155550102']]));
    const { e } = engine(makeStations(['s1', 's2', 's3']), makeAgents({ s1: 'available', s2: 'available', s3: 'available' }));

    await e.tickOnce('camp-1');

    const byContact = new Map(repos.attempt.create.mock.calls.map((c: any[]) => [c[0].contactId, c[0].callerId]));
    expect(byContact.get('c-of-u1')).toBe('+14155550101');
    // The rotation is the pool minus every dedicated number: one number left.
    expect(byContact.get('c-pool')).toBe('+14155550100');
    expect(byContact.get('c-of-u3')).toBe('+14155550100');
    expect(repos.callerIds.mapForCampaign).toHaveBeenCalledTimes(1);
    expect(repos.callerIds.mapForCampaign).toHaveBeenCalledWith('camp-1');
  });

  it('pool mode: an owned contact still goes out from its owner\'s number, whoever takes the call', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool', caller_ids: POOL });
    // u2's contact, dialled to s1 (u1's session): pool mode ignores the owner when pairing.
    repos.contact.claimDialable.mockResolvedValue([contact('c-of-u2', 'u2')]);
    repos.callerIds.mapForCampaign.mockResolvedValue(new Map([['u1', '+14155550101'], ['u2', '+14155550102']]));
    const { e, dispatch } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));

    await e.tickOnce('camp-1');

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', contactId: 'c-of-u2', callerId: '+14155550102' });
  });

  it('the map is read once per dialling batch, BEFORE any agent is reserved or contact claimed', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1']));
    repos.contact.claimForAgents.mockResolvedValue([]);
    const agents = makeAgents({ s1: 'available' });
    const { e } = engine(makeStations(['s1']), agents);
    await e.tickOnce('camp-1');
    // Read even though the claim then finds nothing: the read comes first.
    expect(repos.callerIds.mapForCampaign).toHaveBeenCalledTimes(1);
    const readAt = repos.callerIds.mapForCampaign.mock.invocationCallOrder[0]!;
    expect(readAt).toBeLessThan(agents.reserve.mock.invocationCallOrder[0]!);
    expect(readAt).toBeLessThan(repos.contact.claimForAgents.mock.invocationCallOrder[0]!);
  });

  it('a tick that plans no dial never reads the map', async () => {
    // u1 has nothing due: `nothing_due`, no batch.
    repos.contact.probeAgentQueues.mockResolvedValue(probe([]));
    const { e, dispatch } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));
    await e.tickOnce('camp-1');
    expect(dispatch).not.toHaveBeenCalled();
    expect(repos.callerIds.mapForCampaign).not.toHaveBeenCalled();
  });

  it('a failed read dials nothing and takes nothing: no agent reserved, no contact claimed, `dedications_unavailable` recorded', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2']));
    repos.contact.claimForAgents.mockResolvedValue([
      { agentUserId: 'u1', contact: contact('c-of-u1', 'u1') },
      { agentUserId: 'u2', contact: contact('c-of-u2', 'u2') },
    ]);
    repos.callerIds.mapForCampaign.mockRejectedValue(new Error('connection reset'));
    const idleInc = vi.spyOn(metrics.agencyTickIdleTotal, 'inc');
    const agents = makeAgents({ s1: 'available', s2: 'available' });
    const { e, dispatch, ticks } = engine(makeStations(['s1', 's2']), agents);

    try {
      await e.tickOnce('camp-1');

      expect(agents.reserve).not.toHaveBeenCalled();
      expect(repos.contact.claimForAgents).not.toHaveBeenCalled();
      expect(repos.contact.claimDialable).not.toHaveBeenCalled();
      expect(repos.contact.unclaimMany).not.toHaveBeenCalled();
      expect(repos.attempt.create).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(idleInc).toHaveBeenCalledWith({ campaign_id: 'camp-1', reason: 'dedications_unavailable' });
      // Not quiescent: the next round ticks and reads again.
      expect(ticks.at(-1)).toMatchObject({ mode: 'full', quiescent: false });
      // Logged, with nothing to unwind first.
      expect(childLog.error.mock.calls.filter((c) => String(c[1]).includes('dedicated caller IDs'))).toHaveLength(1);
    } finally {
      idleInc.mockRestore();
    }
  });

  it('a read that keeps failing is logged once per interval, counted every tick; the recovery once', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1']));
    repos.contact.claimForAgents.mockResolvedValue([{ agentUserId: 'u1', contact: contact('c-of-u1', 'u1') }]);
    repos.callerIds.mapForCampaign.mockRejectedValue(new Error('connection reset'));
    const idleInc = vi.spyOn(metrics.agencyTickIdleTotal, 'inc');
    let clock = 1_000_000;
    const agents = makeAgents({ s1: 'available' });
    const { e, dispatch } = engine(makeStations(['s1']), agents, undefined, () => clock);
    const readErrors = () => childLog.error.mock.calls.filter((c) => String(c[1]).includes('dedicated caller IDs'));
    const unavailable = () => idleInc.mock.calls.filter((c) => (c[0] as { reason: string }).reason === 'dedications_unavailable');

    try {
      for (let tick = 0; tick < 5; tick++) {
        await e.tickOnce('camp-1');
        clock += 250;
      }
      expect(readErrors()).toHaveLength(1);
      expect(readErrors()[0]![0]).toMatchObject({ campaignId: 'camp-1', failedReads: 1, unloggedSinceLast: 0 });
      // Every failing tick is in the metric, and none took an agent or a contact.
      expect(unavailable()).toHaveLength(5);
      expect(agents.reserve).not.toHaveBeenCalled();
      expect(repos.contact.claimForAgents).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();

      clock += DEDICATION_READ_FAILURE_LOG_MS;
      await e.tickOnce('camp-1');
      expect(readErrors()).toHaveLength(2);
      expect(readErrors()[1]![0]).toMatchObject({ failedReads: 6, unloggedSinceLast: 4 });
      expect(String(readErrors()[1]![1])).toMatch(/^Still cannot/);

      repos.callerIds.mapForCampaign.mockResolvedValue(new Map());
      clock += 250;
      await e.tickOnce('camp-1');
      expect(dispatch).toHaveBeenCalledTimes(1);
      const recovered = childLog.info.mock.calls.filter((c) => String(c[1]).includes('can be read again'));
      expect(recovered).toHaveLength(1);
      expect(recovered[0]![0]).toMatchObject({ campaignId: 'camp-1', failedReads: 6 });

      // A later failure is a new run: logged at once.
      repos.callerIds.mapForCampaign.mockRejectedValue(new Error('connection reset'));
      clock += 250;
      await e.tickOnce('camp-1');
      expect(readErrors()).toHaveLength(3);
      expect(readErrors()[2]![0]).toMatchObject({ failedReads: 1 });
    } finally {
      idleInc.mockRestore();
    }
  });
});

describe('strict / preferred: pairing is by agent, never by position (CA1)', () => {
  it("dials each contact to the agent it was claimed for, whatever order the claim returned", async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2']));
    // Returned in the opposite order to the reservation.
    repos.contact.claimForAgents.mockResolvedValue([
      { agentUserId: 'u2', contact: contact('c-of-u2', 'u2') },
      { agentUserId: 'u1', contact: contact('c-of-u1', 'u1') },
    ]);
    const { e, dispatch } = engine(makeStations(['s1', 's2']), makeAgents({ s1: 'available', s2: 'available' }));

    await e.tickOnce('camp-1');

    const dialed = dispatch.mock.calls.map((c: any[]) => [c[0].sessionId, c[0].contactId]);
    expect(dialed).toEqual([['s1', 'c-of-u1'], ['s2', 'c-of-u2']]);
    expect(repos.attempt.create.mock.calls.map((c: any[]) => [c[0].reservedAgentId, c[0].contactId]))
      .toEqual([['s1', 'c-of-u1'], ['s2', 'c-of-u2']]);
  });

  it('a reserved agent the claim gave nothing goes straight back to the pool', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2']));
    repos.contact.claimForAgents.mockResolvedValue([{ agentUserId: 'u2', contact: contact('c-of-u2', 'u2') }]);
    const agents = makeAgents({ s1: 'available', s2: 'available' });
    const { e, dispatch } = engine(makeStations(['s1', 's2']), agents);

    await e.tickOnce('camp-1');

    expect(agents.set).toHaveBeenCalledWith('s1', 'available');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0].sessionId).toBe('s2');
  });

  it("never dials a contact to an agent who does not own it: a mis-paired row is returned undialled", async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2']));
    repos.contact.claimForAgents.mockResolvedValue([
      // Claimed "for u1" but owned by u2: a claim bug the tick must not act on.
      { agentUserId: 'u1', contact: contact('c-of-u2', 'u2') },
      // Strict mode: a pool contact is nobody's to dial.
      { agentUserId: 'u2', contact: contact('c-pool', null) },
    ]);
    const agents = makeAgents({ s1: 'available', s2: 'available' });
    const { e, dispatch } = engine(makeStations(['s1', 's2']), agents);

    await e.tickOnce('camp-1');

    expect(dispatch).not.toHaveBeenCalled();
    expect(repos.contact.unclaimMany).toHaveBeenCalledWith(['c-of-u2', 'c-pool'], expect.any(Date));
    expect(agents.set).toHaveBeenCalledWith('s1', 'available');
    expect(agents.set).toHaveBeenCalledWith('s2', 'available');
  });

  it('preferred: a pool contact is paired with the agent it was claimed for', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'preferred' });
    repos.contact.probeAgentQueues.mockResolvedValue(probe([], { pool: { dueCount: 1 } }));
    repos.contact.claimForAgents.mockResolvedValue([{ agentUserId: 'u1', contact: contact('c-pool', null) }]);
    const { e, dispatch } = engine(makeStations(['s1', 's2']), makeAgents({ s1: 'available', s2: 'available' }));

    await e.tickOnce('camp-1');

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', contactId: 'c-pool' });
  });

  it("a halted gate returns every pair it had not dialled, each agent with its own contact", async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2']));
    repos.contact.claimForAgents.mockResolvedValue([
      { agentUserId: 'u1', contact: contact('c-of-u1', 'u1') },
      { agentUserId: 'u2', contact: contact('c-of-u2', 'u2') },
    ]);
    const agents = makeAgents({ s1: 'available', s2: 'available' });
    const e = new PacingEngine(
      null, '', 'r1', makeStations(['s1', 's2']) as any, agents as any, { dispatch: vi.fn() } as any,
      { check: vi.fn().mockResolvedValue('unavailable') } as any,
    );

    await e.tickOnce('camp-1');

    expect(repos.contact.unclaimMany).toHaveBeenCalledWith(['c-of-u1', 'c-of-u2'], expect.any(Date));
    expect(agents.set.mock.calls.map((c) => c[0]).sort()).toEqual(['s1', 's2']);
  });
});

describe('the `queue` frame: sent to the agent only when it changes (CA3)', () => {
  function queueFrames(send: ReturnType<typeof vi.fn>) {
    return send.mock.calls.filter((c) => (c[1] as { event: string }).event === 'queue').map((c) => [c[0], c[1]]);
  }

  it('sends each available agent their state once, not again on an unchanged tick, and again on a change', async () => {
    const send = vi.fn((_id: string, _frame: unknown) => true);
    repos.contact.probeAgentQueues.mockResolvedValue(probe([], { all: ['u1', 'u2'], callbacksOnly: ['u2'] }));
    const { e } = engine(makeStations(['s1', 's2'], send), makeAgents({ s1: 'available', s2: 'available' }));

    await e.tickOnce('camp-1');
    const first = queueFrames(send);
    expect(first).toHaveLength(2);
    expect(first[0]).toEqual(['s1', expect.objectContaining({
      event: 'queue', campaign_id: 'camp-1', due: false, reason: 'waiting_for_retry',
    })]);
    expect(first[1]![1]).toMatchObject({ reason: 'callbacks_later' });

    // Unchanged: nothing more is sent.
    send.mockClear();
    await e.tickOnce('camp-1');
    expect(queueFrames(send)).toHaveLength(0);

    // u1's contact fell due: only u1 hears about it.
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1'], { all: ['u1', 'u2'], callbacksOnly: ['u2'] }));
    send.mockClear();
    await e.tickOnce('camp-1');
    expect(queueFrames(send)).toEqual([['s1', { event: 'queue', campaign_id: 'camp-1', due: true, reason: null, next_due_at: null }]]);
  });

  it('retries a frame that reached no station, and forgets a session once it is no longer live', async () => {
    const send = vi.fn((_id: string, _frame: unknown) => false);
    repos.contact.probeAgentQueues.mockResolvedValue(probe([], { all: ['u1'] }));
    repos.session.findLiveForCampaign.mockResolvedValue([SESSIONS[0]]);
    const { e } = engine(makeStations(['s1'], send), makeAgents({ s1: 'available' }));

    await e.tickOnce('camp-1');
    await e.tickOnce('camp-1');
    expect(queueFrames(send)).toHaveLength(2);

    send.mockImplementation(() => true);
    await e.tickOnce('camp-1');
    await e.tickOnce('camp-1');
    expect(queueFrames(send)).toHaveLength(3);

    // The session left (no longer live), then the same id came back: told again.
    repos.session.findLiveForCampaign.mockResolvedValueOnce([]);
    await e.tickOnce('camp-1');
    await e.tickOnce('camp-1');
    expect(queueFrames(send)).toHaveLength(4);
  });

  // FALSIFIED: with every agent reading the pool's due count (the reading before this fix:
  // `queueStateFrom` without `poolDueTaken`), s2 and s3 are told `due: true` and this reds.
  it('preferred: only the agents a due pool contact goes to are told due, longest idle first', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'preferred' });
    // One due pool contact, nothing of their own; the probe answers in its own order.
    repos.contact.probeAgentQueues.mockResolvedValue({
      agents: ['u3', 'u2', 'u1'].map((u) => ({ agentUserId: u, ownDue: false, ownNextAt: null, ownHasNonCallback: null })),
      pool: { dueCount: 1, nextAt: new Date(Date.now() - 5_000), hasNonCallback: null },
    });
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3'], send), agents);

    await e.tickOnce('camp-1');

    // The frames say what the tick did: s1 (longest idle) is reserved for the pool contact,
    // s2 and s3 are not, and are not told they are due.
    expect(agents.reserve.mock.calls.map((c) => c[0])).toEqual(['s1']);
    const notDue = { event: 'queue', campaign_id: 'camp-1', due: false, reason: 'waiting_for_retry', next_due_at: null };
    expect(queueFrames(send)).toEqual([
      ['s1', { event: 'queue', campaign_id: 'camp-1', due: true, reason: null, next_due_at: null }],
      ['s2', notDue],
      ['s3', notDue],
    ]);
  });

  // A reconnect's `ready` carries a queue read before it is sent: a frame this engine sent in
  // between is overwritten on the station by the older reading, and a failed read sends none
  // (the clients then clear their queue). The attach publishes `station_ready` after `ready`.
  // FALSIFIED: with the engine's `station_ready` case not dropping the entry, the resend reds.
  it("sends an agent's queue again after their station was sent `ready` (station_ready), and only theirs", async () => {
    const send = vi.fn((_id: string, _frame: unknown) => true);
    repos.contact.probeAgentQueues.mockResolvedValue(probe([], { all: ['u1', 'u2'] }));
    const bus = new InProcessPacingInvalidationBus();
    const e = new PacingEngine(
      null, '', 'r1', makeStations(['s1', 's2'], send) as any, makeAgents({ s1: 'available', s2: 'available' }) as any,
      { dispatch: vi.fn() } as any, { check: vi.fn().mockResolvedValue('clear') } as any, { bus },
    );
    e.setAutoRounds(false);
    const ticks: PacingTickObservation[] = [];
    e.registerTickObserver((o) => ticks.push(o));
    (e as any).beginLeading(CAMPAIGN);
    try {
      await e.runRound();
      expect(queueFrames(send)).toHaveLength(2);
      send.mockClear();
      await e.tickOnce('camp-1');
      expect(queueFrames(send)).toHaveLength(0);

      // s1's station reconnected and was sent `ready`: the reading is unchanged, but s1 is told
      // again on the next tick, and s2 is not.
      bus.publish({ type: 'station_ready', sessionId: 's1', campaignId: 'camp-1' });
      ticks.length = 0;
      await e.runRound();
      expect(ticks[0]).toMatchObject({ mode: 'full', cause: 'event' });
      expect(queueFrames(send)).toEqual([['s1', expect.objectContaining({ event: 'queue', reason: 'waiting_for_retry' })]]);

      // Once told, unchanged again.
      send.mockClear();
      await e.tickOnce('camp-1');
      expect(queueFrames(send)).toHaveLength(0);
    } finally {
      await e.stop();
    }
  });

  // Agent station BE-5: a pool campaign's agents hear the campaign's shared queue.
  // FALSIFIED: with the pool arm removed from `planTick` (no `sendPoolQueueFrames`) this reds.
  it('pool mode: one campaign probe, every available agent told the shared state on a change; the claim as it was', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 0, nextAt: LATER, hasNonCallback: false });
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3'], send), agents);

    await e.tickOnce('camp-1');
    await e.drainPoolQueueReads();

    const later = { event: 'queue', campaign_id: 'camp-1', due: false, reason: 'callbacks_later', next_due_at: LATER.toISOString() };
    expect(queueFrames(send)).toEqual([['s1', later], ['s2', later], ['s3', later]]);
    expect(repos.contact.probeCampaignQueue).toHaveBeenCalledTimes(1);
    expect(repos.contact.probeCampaignQueue).toHaveBeenCalledWith('camp-1', ['callback']);
    // Told, never decided on: the claim is the pool's own, for every available agent.
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 3);
    expect(repos.contact.probeAgentQueues).not.toHaveBeenCalled();
    expect(repos.contact.claimForAgents).not.toHaveBeenCalled();
    expect(fallback.sweep).not.toHaveBeenCalled();

    // Unchanged: nothing more. Due now: everyone hears it.
    send.mockClear();
    await e.tickOnce('camp-1');
    await e.drainPoolQueueReads();
    expect(queueFrames(send)).toHaveLength(0);
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 1, nextAt: new Date(Date.now() - 1_000), hasNonCallback: null });
    await e.tickOnce('camp-1');
    await e.drainPoolQueueReads();
    const due = { event: 'queue', campaign_id: 'camp-1', due: true, reason: null, next_due_at: null };
    expect(queueFrames(send)).toEqual([['s1', due], ['s2', due], ['s3', due]]);
  });

  // AS18: a station that did not declare `queue_pool` (a console or app built before the redesign)
  // hears nothing of a pool campaign's queue, as before BE-5; with none that declared it, no probe.
  // FALSIFIED: with the capability filter dropped from `sendPoolQueueFrames`, s2 is sent a frame and this reds.
  it('pool mode: only the stations that declared queue_pool are told; with none, nothing is read', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 0, nextAt: LATER, hasNonCallback: false });
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const { e } = engine(makeStations(['s1', 's2', 's3'], send, ['s2']), makeAgents({ s1: 'available', s2: 'available', s3: 'available' }));
    await e.tickOnce('camp-1');
    await e.drainPoolQueueReads();
    expect(queueFrames(send).map(([id]) => id)).toEqual(['s1', 's3']);
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 3);

    repos.contact.probeCampaignQueue.mockClear();
    const none = vi.fn((_id: string, _frame: unknown) => true);
    const old = engine(makeStations(['s1', 's2'], none, ['s1', 's2']), makeAgents({ s1: 'available', s2: 'available' }));
    await old.e.tickOnce('camp-1');
    expect(queueFrames(none)).toHaveLength(0);
    expect(repos.contact.probeCampaignQueue).not.toHaveBeenCalled();
  });

  it('pool mode: a failed probe sends nothing and costs the tick nothing', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    repos.contact.probeCampaignQueue.mockRejectedValue(new Error('db blip'));
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const { e } = engine(makeStations(['s1', 's2', 's3'], send), makeAgents({ s1: 'available', s2: 'available', s3: 'available' }));

    await e.tickOnce('camp-1');
    await e.drainPoolQueueReads();

    expect(queueFrames(send)).toHaveLength(0);
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 3);
  });

  // The frame is told, never decided on, so the probe is off the dial path: the tick claims
  // without waiting for it, and the frame follows when it answers. One read per campaign at a time.
  // FALSIFIED: with the pool arm awaiting the probe again (the read inline before the account
  // reads), the tick never reaches the claim and this times out.
  it('pool mode: the claim does not wait for the queue probe; the frames follow when it answers', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    const slow = deferred<{ dueCount: number; nextAt: Date | null; hasNonCallback: boolean | null }>();
    repos.contact.probeCampaignQueue.mockReturnValue(slow.promise);
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const { e } = engine(makeStations(['s1', 's2', 's3'], send), makeAgents({ s1: 'available', s2: 'available', s3: 'available' }));
    try {
      await e.tickOnce('camp-1');
      expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 3);
      expect(queueFrames(send)).toHaveLength(0);

      // A tick while the read is out claims again and starts no second probe.
      await e.tickOnce('camp-1');
      expect(repos.contact.claimDialable).toHaveBeenCalledTimes(2);
      expect(repos.contact.probeCampaignQueue).toHaveBeenCalledTimes(1);

      slow.resolve({ dueCount: 0, nextAt: LATER, hasNonCallback: false });
      await e.drainPoolQueueReads();
      const later = { event: 'queue', campaign_id: 'camp-1', due: false, reason: 'callbacks_later', next_due_at: LATER.toISOString() };
      expect(queueFrames(send)).toEqual([['s1', later], ['s2', later], ['s3', later]]);
    } finally {
      await e.stop();
    }
  });

  // `halt()` waits for a read in flight, bounded like the ticks and sweeps; one that outlives the
  // bound is abandoned, and when it answers after the stop it tells no one.
  // FALSIFIED: with the read left out of `halt()`'s drains, no error is logged; with the
  // `mayDial` check after the read dropped, the late answer is sent.
  it('pool mode: a queue probe that never answers does not hold up stop(), and a late answer sends nothing', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    const slow = deferred<{ dueCount: number; nextAt: Date | null; hasNonCallback: boolean | null }>();
    repos.contact.probeCampaignQueue.mockReturnValue(slow.promise);
    const send = vi.fn((_id: string, _frame: unknown) => true);
    const { e } = engine(makeStations(['s1'], send), makeAgents({ s1: 'available' }));
    e.tickDrainTimeoutMs = 20;

    await e.tickOnce('camp-1');
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 1);
    await e.stop();
    expect(childLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ pending: 1, timeoutMs: 20 }), expect.stringContaining('Pool queue reads did not settle'),
    );

    slow.resolve({ dueCount: 1, nextAt: new Date(Date.now() - 1_000), hasNonCallback: null });
    await e.drainPoolQueueReads();
    expect(queueFrames(send)).toHaveLength(0);
  });

  it('pool mode: scheduled ticks share one probe per campaign within the cache TTL', async () => {
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, assignment_mode: 'pool' });
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 0, nextAt: null, hasNonCallback: null });
    const clock = { t: 1_000_000 };
    const e = new PacingEngine(
      null, '', 'r1', makeStations(['s1']) as any, makeAgents({ s1: 'available' }) as any,
      { dispatch: vi.fn() } as any, { check: vi.fn().mockResolvedValue('clear') } as any,
      { bus: new InProcessPacingInvalidationBus(), now: () => clock.t },
    );
    e.setAutoRounds(false);
    const ticks: PacingTickObservation[] = [];
    e.registerTickObserver((o) => ticks.push(o));
    (e as any).beginLeading({ ...CAMPAIGN, assignment_mode: 'pool' });
    try {
      await e.runRound();
      clock.t += 500;
      ticks.length = 0;
      await e.runRound();
      // The second round ticked in full (not skipped), and read the cached state.
      expect(ticks).toEqual([expect.objectContaining({ mode: 'full' })]);
      expect(repos.contact.probeCampaignQueue).toHaveBeenCalledTimes(1);
      clock.t += 5_000;
      await e.runRound();
      expect(repos.contact.probeCampaignQueue).toHaveBeenCalledTimes(2);
    } finally {
      await e.stop();
    }
  });
});

/** A promise the test settles. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('the owner sweeps run from the leader, throttled, beside the tick (CA5, CA6)', () => {
  it('sweeps an owner-mode campaign at most every 30 s, and wakes it when callbacks moved', async () => {
    const clock = { t: 5_000_000 };
    repos.contact.probeAgentQueues.mockResolvedValue(probe([]));
    const events: PacingInvalidationEvent[] = [];
    const unsubscribe = getPacingInvalidationBus().subscribe((ev) => { events.push(ev); });
    try {
      const { e } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }), undefined, () => clock.t);

      await e.tickOnce('camp-1');
      await e.tickOnce('camp-1');
      await e.drainSweeps();
      expect(fallback.sweep).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);

      clock.t += 30_000;
      fallback.sweep.mockResolvedValueOnce(2);
      await e.tickOnce('camp-1');
      await e.drainSweeps();
      expect(fallback.sweep).toHaveBeenCalledTimes(2);
      expect(events).toContainEqual({ type: 'contacts_changed', campaignId: 'camp-1' });
    } finally {
      unsubscribe();
    }
  });

  // FALSIFIED: with the tick awaiting the sweep again, the dial waits on it and the first
  // expectation on `dispatch` reds; without the in-flight guard the second sweep starts and
  // `toHaveBeenCalledTimes(1)` reds.
  it('runs beside the tick: the tick dials without waiting, and one campaign never has two sweeps at once', async () => {
    const clock = { t: 5_000_000 };
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1'], { all: ['u1'] }));
    repos.contact.claimForAgents.mockResolvedValue([{ agentUserId: 'u1', contact: contact('c1', 'u1') }]);
    const held = deferred<number>();
    fallback.sweep.mockReturnValueOnce(held.promise);
    const events: PacingInvalidationEvent[] = [];
    const unsubscribe = getPacingInvalidationBus().subscribe((ev) => { events.push(ev); });
    const { e, dispatch } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }), undefined, () => clock.t);
    try {
      await e.tickOnce('camp-1');
      // The sweep is still running and the tick has already dialled.
      expect(fallback.sweep).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);

      // Past the throttle, with the first sweep still in flight: no second one.
      clock.t += 30_000;
      await e.tickOnce('camp-1');
      expect(fallback.sweep).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);

      // It finishes, having moved rows: the campaign is woken.
      held.resolve(2);
      await e.drainSweeps();
      expect(events).toEqual([{ type: 'contacts_changed', campaignId: 'camp-1' }]);

      // And the next tick past the throttle sweeps again.
      clock.t += 30_000;
      await e.tickOnce('camp-1');
      expect(fallback.sweep).toHaveBeenCalledTimes(2);
    } finally {
      held.resolve(0);
      unsubscribe();
      await e.stop();
    }
  });

  // FALSIFIED: with `halt()` not draining `inFlightSweeps`, `stop()` resolves while the sweep
  // runs and the first expectation reds.
  it('stop waits for a sweep in flight (bounded), and none starts once stopping', async () => {
    const clock = { t: 5_000_000 };
    repos.contact.probeAgentQueues.mockResolvedValue(probe([]));
    const held = deferred<number>();
    fallback.sweep.mockReturnValueOnce(held.promise);
    const { e } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }), undefined, () => clock.t);
    await e.tickOnce('camp-1');
    expect(fallback.sweep).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = e.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    held.resolve(0);
    await stopping;
    expect(stopped).toBe(true);

    // Stopped: a tick (a straggler, or a forced one) past the throttle starts no sweep.
    clock.t += 30_000;
    await e.tickOnce('camp-1');
    expect(fallback.sweep).toHaveBeenCalledTimes(1);

    // A sweep that never settles is abandoned at the bound.
    const second = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));
    second.e.tickDrainTimeoutMs = 20;
    fallback.sweep.mockReturnValueOnce(new Promise<number>(() => {}));
    await second.e.tickOnce('camp-1');
    expect(fallback.sweep).toHaveBeenCalledTimes(2);
    await second.e.stop();
  });

  it('does not sweep `wait`, and a failing sweep costs the tick nothing', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1'], { all: ['u1'] }));
    repos.contact.claimForAgents.mockResolvedValue([{ agentUserId: 'u1', contact: contact('c1', 'u1') }]);
    repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, callback_fallback: 'wait' });
    const first = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));
    await first.e.tickOnce('camp-1');
    expect(fallback.sweep).not.toHaveBeenCalled();

    repos.campaign.findById.mockResolvedValue(CAMPAIGN);
    fallback.sweep.mockRejectedValueOnce(new Error('db blip'));
    const second = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));
    await second.e.tickOnce('camp-1');
    await second.e.drainSweeps();
    expect(fallback.sweep).toHaveBeenCalledTimes(1);
    expect(second.dispatch).toHaveBeenCalledTimes(1);
  });

  it('with on_unstaff return_to_pool the unstaffed-owner return runs too (CA6); one failing does not skip the other', async () => {
    repos.contact.probeAgentQueues.mockResolvedValue(probe([]));
    const events: PacingInvalidationEvent[] = [];
    const unsubscribe = getPacingInvalidationBus().subscribe((ev) => { events.push(ev); });
    try {
      /** One tick on a fresh engine, its background sweeps settled. */
      const tickAndSweep = async () => {
        const { e } = engine(makeStations(['s1']), makeAgents({ s1: 'available' }));
        await e.tickOnce('camp-1');
        await e.drainSweeps();
      };
      repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, on_unstaff: 'keep' });
      await tickAndSweep();
      expect(fallback.unstaffed).not.toHaveBeenCalled();
      fallback.sweep.mockClear();

      repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, on_unstaff: 'return_to_pool', callback_fallback: 'wait' });
      fallback.unstaffed.mockResolvedValueOnce(3);
      await tickAndSweep();
      expect(fallback.unstaffed).toHaveBeenCalledTimes(1);
      expect(fallback.sweep).not.toHaveBeenCalled();
      expect(events).toContainEqual({ type: 'contacts_changed', campaignId: 'camp-1' });

      repos.campaign.findById.mockResolvedValue({ ...CAMPAIGN, on_unstaff: 'return_to_pool' });
      fallback.unstaffed.mockRejectedValueOnce(new Error('db blip'));
      await tickAndSweep();
      expect(fallback.unstaffed).toHaveBeenCalledTimes(2);
      expect(fallback.sweep).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});

describe('an agent signed out of every device is offered nothing (SEC34)', () => {
  it('skips a session whose agent was signed out since it began, from the next tick', async () => {
    repos.session.findLiveForCampaign.mockResolvedValue(
      SESSIONS.map((s: any) => ({ ...s, seat_active: true, signed_out: s.id === 's2' })),
    );
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2', 'u3']));
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3']), agents);

    await e.tickOnce('camp-1');

    expect(repos.contact.probeAgentQueues).toHaveBeenCalledWith('camp-1', ['u1', 'u3'], expect.anything());
    expect(agents.reserve.mock.calls.map((c) => c[0])).toEqual(['s1', 's3']);
  });
});

describe('an agent whose seat was removed is offered nothing (SEC30)', () => {
  it('skips a session whose agent no longer holds a seat reaching it, from the next tick', async () => {
    repos.session.findLiveForCampaign.mockResolvedValue(
      SESSIONS.map((s: any) => ({ ...s, seat_active: s.id !== 's2' })),
    );
    repos.contact.probeAgentQueues.mockResolvedValue(probe(['u1', 'u2', 'u3']));
    const agents = makeAgents({ s1: 'available', s2: 'available', s3: 'available' });
    const { e } = engine(makeStations(['s1', 's2', 's3']), agents);

    await e.tickOnce('camp-1');

    // u2 was removed: not probed, not reserved, nothing claimed for them.
    expect(repos.contact.probeAgentQueues).toHaveBeenCalledWith('camp-1', ['u1', 'u3'], expect.anything());
    expect(agents.reserve.mock.calls.map((c) => c[0])).toEqual(['s1', 's3']);
    expect(repos.contact.claimForAgents).toHaveBeenCalledWith('camp-1', ['u1', 'u3'], 'strict');
  });
});
