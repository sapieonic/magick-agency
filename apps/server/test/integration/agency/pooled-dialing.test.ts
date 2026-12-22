import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { getTestPool, truncateAll } from '../setup/test-utils.js';
import { TEST_REDIS_URL } from '../../helpers/test-redis.js';
import { insertAgencyCampaign, insertAgencyContacts, insertAgentSession } from './agency-factories.js';

/*
 * Ring first, pick the agent at the answer (docs/predictive.md §6, stages 4 and 6): the real
 * `AgencyRuntime` (dialer, station registry, agent state machine, wrap-up) over REAL Postgres and
 * REAL Redis, with a fake carrier that models the bridge verbs a pooled dial uses:
 * `createUnboundBridgedCall`, `bindBorrowedBrowserLeg` (which emits `bridged` synchronously, as
 * the real bridge's `emitBridgedIfLive` does, so the dialer re-enters inside the bind),
 * `forceEndWithOutcome` and `playClipToCarrierThenHangUp`. Lifecycle listeners are called
 * synchronously and not awaited, as the real bridge calls them; assertions wait on Postgres and
 * Redis, never on logs.
 */

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('../../../src/config/index.js', () => ({
  config: { redis: { keyPrefix: '' }, telephony: {} },
}));
// The campaign's clip, resolved: the no-agent action's `static_audio` plays it (the abandon clip
// path) rather than hanging up bare.
vi.mock('../../../src/agency/abandon-clip.js', () => ({
  resolveAbandonClip: async () => ({ hash: 'abandon-clip-hash' }),
}));

const { FakeStationSocket } = await import('./chaos/harness.js');
const { AgencyRuntime } = await import('../../../src/agency/runtime.js');
const { agencyAttemptRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { pooledPickCandidates } = await import('../../../src/agency/pacing/inbound-hold-back.js');
const { agencyPredictiveBrakeRepository } = await import('../../../src/db/repositories/agency/predictive-brake.repository.js');
const { agencyAbandonmentRepository } = await import('../../../src/db/repositories/agency.repository.js');
import type { PooledCandidateSource } from '../../../src/agency/predictive/pooled-dialing.js';
const { DIAL_LOCK_TTL_MS } = await import('../../../src/agency/dial-lock.js');
const metrics = await import('@magick-agency/observability/metrics/agency');

type Listener = (ev: unknown) => void;

interface FakeCall {
  attemptId: string;
  callId: string;
  answeredAt: Date | null;
  bound: boolean;
  ended: boolean;
}

/** The carrier and the bridge, as a pooled dial sees them. */
class PooledBridge {
  private readonly listeners: Listener[] = [];
  readonly calls = new Map<string, FakeCall>();
  readonly clips: string[] = [];
  readonly forcedEnds: Array<{ attemptId: string; outcome: string }> = [];
  /** What each dial asked the bridge for, as the dialer passed it. */
  readonly dialParams: Array<Record<string, unknown>> = [];
  /** Attempts whose bind the bridge refuses (a socket it will not take). */
  readonly refuseBind = new Set<string>();

  onLifecycle(l: Listener): () => void {
    this.listeners.push(l);
    return () => { this.listeners.splice(this.listeners.indexOf(l), 1); };
  }

  private emit(ev: Record<string, unknown>): void {
    for (const l of [...this.listeners]) l(ev);
  }

  async createBridgedCall(): Promise<never> {
    throw new Error('a pooled dial is never early-bound');
  }

  async createUnboundBridgedCall(params: { correlation: { agencyAttemptId: string } }): Promise<{ id: string }> {
    this.dialParams.push(params as unknown as Record<string, unknown>);
    const call: FakeCall = { attemptId: params.correlation.agencyAttemptId, callId: randomUUID(), answeredAt: null, bound: false, ended: false };
    this.calls.set(call.attemptId, call);
    // The carrier's handle: the dial was sent (`dialWasSent`), as a real carrier's create answers.
    return { id: call.callId, provider_call_id: `carrier-${call.callId}` } as { id: string };
  }

  /** The carrier answers: `answered`, then the dialer picks and binds (or not). */
  answer(attemptId: string): void {
    const call = this.calls.get(attemptId)!;
    call.answeredAt = new Date();
    this.emit({ callId: call.callId, correlationId: attemptId, phase: 'answered', answered: true, answeredAt: call.answeredAt });
  }

  bindBorrowedBrowserLeg(attemptId: string, ws: { readyState: number }): boolean {
    const call = this.calls.get(attemptId);
    if (!call || call.ended || call.bound || ws.readyState !== 1 || this.refuseBind.has(attemptId)) return false;
    call.bound = true;
    // Synchronous, as the real bridge emits it from inside the bind.
    this.emit({ callId: call.callId, correlationId: attemptId, phase: 'bridged', status: 'in_progress', answered: true, answeredAt: call.answeredAt });
    return true;
  }

  reattachBorrowedBrowserLeg(): boolean {
    return false;
  }

  /** The call ends at the carrier (a hangup, a ring-out). */
  end(attemptId: string, status: string, outcome?: string): void {
    const call = this.calls.get(attemptId);
    if (!call || call.ended) return;
    call.ended = true;
    this.emit({
      callId: call.callId, correlationId: attemptId, phase: 'ended', status,
      answered: call.bound, talkTimeSeconds: call.bound ? 30 : 0,
      ...(outcome === undefined ? {} : { outcome }),
    });
  }

  async forceEndWithOutcome(attemptId: string, outcome: string): Promise<boolean> {
    const call = this.calls.get(attemptId);
    if (!call || call.ended) return false;
    this.forcedEnds.push({ attemptId, outcome });
    this.end(attemptId, call.answeredAt ? 'completed' : 'canceled', outcome);
    return true;
  }

  async playClipToCarrierThenHangUp(attemptId: string, opts: { clipHash: string; outcome: string }): Promise<boolean> {
    const call = this.calls.get(attemptId);
    if (!call || call.ended) return false;
    this.clips.push(`${attemptId}:${opts.clipHash}`);
    this.end(attemptId, 'completed', opts.outcome);
    return true;
  }
}

interface Agent { sessionId: string; agentUserId: string; socket: InstanceType<typeof FakeStationSocket> }

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

async function attemptRow(id: string) {
  const { rows } = await getTestPool().query(
    `SELECT a.*, c.state AS contact_state, c.attempt_count, c.our_fault_attempts
       FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id WHERE a.id = $1`, [id]);
  return rows[0] as Record<string, unknown>;
}

async function makeWorld(opts: {
  agents: number; contacts: number; campaign?: Record<string, unknown>; teamDialActivityIntervalMs?: number;
}) {
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  await redis.flushdb();
  const campaign = await insertAgencyCampaign({
    status: 'running', dialling_mode: 'predictive', assignment_mode: 'pool', wrapup_seconds: 0, ...opts.campaign,
  });
  const campaignId = campaign.id as string;
  const contacts = await insertAgencyContacts(campaignId, opts.contacts);
  const bridge = new PooledBridge();
  const rt = new AgencyRuntime(bridge as never, redis, '', {
    ...(opts.teamDialActivityIntervalMs ? { teamDialActivityIntervalMs: opts.teamDialActivityIntervalMs } : {}),
  });
  rt.dialer.start();

  const agents: Agent[] = [];
  const now = Date.now();
  for (let i = 0; i < opts.agents; i++) {
    const agentUserId = randomUUID();
    const session = await insertAgentSession(campaignId, { agent_user_id: agentUserId, state: 'available' });
    const agent = { sessionId: session.id as string, agentUserId, socket: new FakeStationSocket() };
    await rt.stations.attach({
      sessionId: agent.sessionId, campaignId, tenantId: campaign.tenant_id as string,
      accountId: campaign.account_id as string, agentUserId, ws: agent.socket as never,
    });
    // Agent 0 has waited longest, then 1, and so on.
    await rt.agents.set(agent.sessionId, 'available', { sinceMs: now - (opts.agents - i) * 1_000 });
    agents.push(agent);
  }
  // Pacing's source: every local station on the campaign, no inbound hold-back (the hold-back is
  // pacing's; a test sets it with `setCandidates`).
  let candidates: PooledCandidateSource = (cid) => ({ sessionIds: rt.stations.sessionIdsForCampaign(cid) });
  rt.dialer.registerPooledCandidates((cid) => candidates(cid));

  let nextContact = 0;
  return {
    redis, rt, bridge, agents, campaignId, campaign,
    setCandidates(fn: PooledCandidateSource) { candidates = fn; },
    /** Claim the next contact, insert its pooled attempt as pacing does, and dial it. */
    async dial(): Promise<string> {
      const contact = contacts[nextContact++]!;
      await getTestPool().query(`UPDATE agency_contacts SET state = 'in_flight' WHERE id = $1`, [contact.id]);
      const attempt = await agencyAttemptRepository.createPooled({
        campaignId, contactId: contact.id as string, tenantId: campaign.tenant_id as string,
        accountId: campaign.account_id as string, callerId: '+919000000001', consumeAgentReopen: true,
      });
      expect(attempt?.reserved_agent_id).toBeNull();
      const { rows: [c] } = await getTestPool().query('SELECT * FROM agency_campaigns WHERE id = $1', [campaignId]);
      const { rows: [k] } = await getTestPool().query('SELECT * FROM agency_contacts WHERE id = $1', [contact.id]);
      await rt.dialer.dialPooled({
        attemptId: attempt!.id, campaignId, contactId: contact.id as string,
        tenantId: c.tenant_id, accountId: c.account_id, callerId: attempt!.caller_id,
        attemptNumber: attempt!.attempt_number, bridgeGraceMs: attempt!.bridge_grace_ms,
        campaign: c, contact: k, pooled: true,
        clearance: { contactId: contact.id, checkedAt: new Date() } as never,
      });
      return attempt!.id;
    },
    /**
     * The frames an agent was sent, less the team's dial activity (AS21), which every available
     * agent of a predictive campaign is sent while its dials ring: these suites pin what is said
     * to ONE agent; the team's frames are pinned in their own group below.
     */
    framesOf(agent: Agent, from = 0): string[] {
      return agent.socket.sent.slice(from).map((f) => f['event'] as string).filter((e) => e !== 'team_dial_activity');
    },
    async teardown() {
      rt.teamDialActivity.stop();
      rt.dialer.stop();
      rt.wrapup.stop();
      rt.reaper.stop();
      await rt.pacing.stop().catch(() => { /* never started */ });
      await redis.flushdb().catch(() => {});
      redis.disconnect();
    },
  };
}

type World = Awaited<ReturnType<typeof makeWorld>>;

describe('pooled dialling: ring first, pick the agent at the answer (integration)', () => {
  let world: World | undefined;
  beforeEach(truncateAll);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world?.teardown();
    world = undefined;
  });

  it('rings with no agent and no frame to anyone; at the answer the longest-waiting agent is reserved, bound and taken through wrap-up', async () => {
    world = await makeWorld({
      agents: 3, contacts: 2,
      campaign: {
        wrapup_seconds: 30,
        disposition_catalog: JSON.stringify([
          { code: 'sale', label: 'Sale', is_success: true },
          { code: 'callback', label: 'Call back', requires_datetime: true },
        ]),
      },
    });
    const { rt, bridge, agents, campaignId } = world;
    // Every contact is a call-later the agent who will be picked booked: a panel built for that
    // agent would say `booked_by_me`; the pooled panel is built before anyone is picked, so never.
    await getTestPool().query(
      `UPDATE agency_contacts SET last_outcome = 'connected', last_disposition = 'callback',
              callback_booked_by_user_id = $2, callback_booked_at = now(), next_attempt_at = now()
        WHERE campaign_id = $1`, [campaignId, agents[0]!.agentUserId]);
    const baselines = agents.map((a) => a.socket.sent.length);
    const attemptId = await world.dial();

    // Ringing: no agent reserved, nobody told, every agent still available.
    let row = await attemptRow(attemptId);
    expect(row['state']).toBe('dialing');
    expect(row['reserved_agent_id']).toBeNull();
    expect(rt.dialer.ringingPooled(campaignId)).toBe(1);
    expect(rt.dialer.hasLiveAttempt(agents[0]!.sessionId)).toBe(false);
    for (const [i, a] of agents.entries()) {
      expect(world.framesOf(a, baselines[i])).toEqual([]);
      expect((await rt.agents.get(a.sessionId))?.state).toBe('available');
    }

    bridge.answer(attemptId);
    row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'bridged' && r['reserved_agent_id'] !== null, 'the bind');
    const picked = agents[0]!;
    expect(row['reserved_agent_id']).toBe(picked.sessionId);
    expect(row['answered_at']).not.toBeNull();
    expect(world.framesOf(picked, baselines[0])).toEqual(['reserved', 'bridged']);
    const reserved = picked.socket.ofType('reserved')[0]!['attempt'] as Record<string, unknown>;
    expect(reserved['attempt_id']).toBe(attemptId);
    expect(reserved['callback']).toMatchObject({ source: 'outcome', booked_by_me: false });
    await waitFor(() => rt.agents.get(picked.sessionId), (s) => s?.state === 'on_call', 'on_call');
    expect((await rt.agents.get(picked.sessionId))?.attemptId).toBe(attemptId);
    expect(rt.dialer.hasLiveAttempt(picked.sessionId)).toBe(true);
    expect(rt.dialer.ringingPooled(campaignId)).toBe(0);
    for (const [i, a] of agents.slice(1).entries()) {
      expect(world.framesOf(a, baselines[i + 1])).toEqual([]);
      expect((await rt.agents.get(a.sessionId))?.state).toBe('available');
    }

    // The call ends: a connected call, wrap-up with an outcome owed, as a reserved call.
    bridge.end(attemptId, 'completed');
    row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the end');
    expect(row['outcome']).toBe('connected');
    expect(row['abandon_reason']).toBeNull();
    await waitFor(() => rt.agents.get(picked.sessionId), (s) => s?.state === 'wrapup', 'wrap-up');
    expect(picked.socket.ofType('released').at(-1)).toMatchObject({ attempt_id: attemptId, requires_disposition: true });
    expect(row['contact_state']).toBe('connected');

    // The outcome saved: back to the pool.
    expect(await rt.wrapup.noteDisposition(picked.sessionId, attemptId)).toBe(true);
    await waitFor(() => rt.agents.get(picked.sessionId), (s) => s?.state === 'available', 'back to available');
  });

  it('no agent free: the static audio is played, the attempt ends abandoned with no_agent_available, the answer counted', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, agents, campaignId } = world;
    await rt.agents.set(agents[0]!.sessionId, 'break', { breakReason: 'lunch' });
    const answered = vi.spyOn(metrics.agencyAnsweredTotal, 'inc');
    const reasons = vi.spyOn(metrics.agencyAbandonedReasonTotal, 'inc');
    const picks = vi.spyOn(metrics.agencyPooledReserveTotal, 'inc');
    const baseline = agents[0]!.socket.sent.length;

    const attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the abandon');
    expect(bridge.clips).toEqual([`${attemptId}:abandon-clip-hash`]);
    expect(row['outcome']).toBe('abandoned');
    expect(row['abandon_reason']).toBe('no_agent_available');
    expect(row['answered_at']).not.toBeNull();
    expect(row['bridged_at']).toBeNull();
    expect(row['reserved_agent_id']).toBeNull();
    expect(answered).toHaveBeenCalledWith({ tenant_id: row['tenant_id'], campaign_id: campaignId });
    expect(reasons).toHaveBeenCalledWith(expect.objectContaining({ reason: 'no_agent_available' }));
    expect(picks).toHaveBeenCalledWith(expect.objectContaining({ result: 'none_free' }));
    expect(rt.dialer.takeNoAgentAnswers(campaignId)).toBe(1);
    expect(rt.dialer.takeNoAgentAnswers(campaignId)).toBe(0);
    // The agent on a break was never touched or told.
    expect(world.framesOf(agents[0]!, baseline)).toEqual([]);
    expect((await rt.agents.get(agents[0]!.sessionId))?.state).toBe('break');
    expect(rt.dialer.activeAttemptIds()).toEqual([]);
  });

  it('a machine answer (answering-machine detection): nobody picked or told, `machine`, never answered or abandoned (stage 8)', async () => {
    world = await makeWorld({
      agents: 2, contacts: 1,
      campaign: {
        machine_detection: true,
        disposition_catalog: JSON.stringify([{ code: 'retry_later', label: 'Retry later' }]),
        outcome_dispositions: JSON.stringify({ machine: 'retry_later' }),
      },
    });
    const { rt, bridge, agents, campaignId } = world;
    const answered = vi.spyOn(metrics.agencyAnsweredTotal, 'inc');
    const picks = vi.spyOn(metrics.agencyPooledReserveTotal, 'inc');
    const baselines = agents.map((a) => a.socket.sent.length);

    const attemptId = await world.dial();
    // The dial asked the bridge for detection (a paced dial on a campaign with it on).
    expect(bridge.dialParams.at(-1)).toMatchObject({ machineDetection: true });

    // The carrier's verdict, as the real bridge acts on it (`endMachineAnswer`): the call ends
    // `completed`/`machine` with no `answered` before it, so the answer's pick never runs.
    bridge.end(attemptId, 'completed', 'machine');
    // The contact is settled (and the label stamped) after the row is ended: wait for both.
    const row = await waitFor(() => attemptRow(attemptId),
      (r) => r['state'] === 'ended' && r['contact_state'] !== 'in_flight' && r['auto_disposition_code'] !== null, 'the machine end');
    expect(row).toMatchObject({
      outcome: 'machine', answered_at: null, bridged_at: null, reserved_agent_id: null, abandon_reason: null,
      // The customer's own ledger, the default retry (two hours, three calls), and the mapped label (OD2 amended).
      contact_state: 'pending', attempt_count: 1, our_fault_attempts: 0, auto_disposition_code: 'retry_later',
    });
    const { rows: [contact] } = await getTestPool().query<{ wait_min: number }>(
      `SELECT EXTRACT(EPOCH FROM (next_attempt_at - now())) / 60 AS wait_min FROM agency_contacts WHERE id = $1`, [row['contact_id']]);
    expect(Number(contact!.wait_min)).toBeGreaterThan(115);
    expect(Number(contact!.wait_min)).toBeLessThanOrEqual(120);

    // Nobody was picked, reserved or told; every agent is still free.
    expect(picks).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    for (const [i, a] of agents.entries()) {
      expect(world.framesOf(a, baselines[i])).toEqual([]);
      expect((await rt.agents.get(a.sessionId))?.state).toBe('available');
    }
    // Not a customer who waited: the brake hears nothing of it.
    expect(rt.dialer.takeNoAgentAnswers(campaignId)).toBe(0);
    expect(rt.dialer.activeAttemptIds()).toEqual([]);

    // Out of every answered count and the abandonment predicate: the brake's day and minute, and
    // the 24-hour guardrail's window, count it in neither.
    const brake = await agencyPredictiveBrakeRepository.counts([{ id: campaignId, timezone: 'Asia/Kolkata' }]);
    expect(brake.get(campaignId)).toEqual({ today: { answered: 0, abandoned: 0 }, lastMinute: { answered: 0, abandoned: 0 } });
    expect((await agencyAbandonmentRepository.window24h()).filter((w) => w.campaign_id === campaignId)).toEqual([]);
  });

  it('a campaign without the machine check never asks for it', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    await world.dial();
    expect(world.bridge.dialParams.at(-1)).toMatchObject({ machineDetection: false });
  });

  it('two answers racing for one free agent: exactly one gets them, the other gets the no-agent action', async () => {
    world = await makeWorld({ agents: 1, contacts: 2 });
    const { rt, bridge, agents } = world;
    const a1 = await world.dial();
    const a2 = await world.dial();
    bridge.answer(a1);
    bridge.answer(a2);
    // The row names its agent a moment after it reads `bridged` (the bind comes first).
    const rows = await waitFor(
      async () => [await attemptRow(a1), await attemptRow(a2)],
      (rs) => rs.some((r) => r['state'] === 'bridged' && r['reserved_agent_id'] !== null) && rs.some((r) => r['state'] === 'ended'),
      'one bridged, one abandoned',
    );
    const won = rows.find((r) => r['state'] === 'bridged')!;
    const lost = rows.find((r) => r['state'] === 'ended')!;
    expect(won['reserved_agent_id']).toBe(agents[0]!.sessionId);
    expect(lost['reserved_agent_id']).toBeNull();
    expect(lost['outcome']).toBe('abandoned');
    expect(lost['abandon_reason']).toBe('no_agent_available');
    expect(bridge.clips).toEqual([`${lost['id']}:abandon-clip-hash`]);
    expect(agents[0]!.socket.ofType('reserved')).toHaveLength(1);
    expect((await rt.agents.get(agents[0]!.sessionId))?.attemptId).toBe(won['id']);
  });

  it('bound: counted on late binding\'s series, and the row\'s agent written on a second try when the first fails', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { bridge, agents, campaignId } = world;
    const binds = vi.spyOn(metrics.agencyBindTotal, 'inc');
    const picks = vi.spyOn(metrics.agencyPooledReserveTotal, 'inc');
    const original = agencyAttemptRepository.bindPooledAgent.bind(agencyAttemptRepository);
    const write = vi.spyOn(agencyAttemptRepository, 'bindPooledAgent')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(original);
    const attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['reserved_agent_id'] !== null, 'the agent written');
    expect(row['reserved_agent_id']).toBe(agents[0]!.sessionId);
    expect(write).toHaveBeenCalledTimes(2);
    expect(binds).toHaveBeenCalledWith(expect.objectContaining({ campaign_id: campaignId, result: 'bound' }));
    expect(picks).toHaveBeenCalledWith(expect.objectContaining({ result: 'reserved' }));
    // A retry after a write that landed (its reply lost) reads as landed, not as another agent's.
    expect(await agencyAttemptRepository.bindPooledAgent(attemptId, agents[0]!.sessionId)).toBe(true);
    expect(await agencyAttemptRepository.bindPooledAgent(attemptId, randomUUID())).toBe(false);
  });

  it('the customer hangs up during the pick: nobody is bound or counted as picked, and the agent goes straight back', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, agents } = world;
    const agent = agents[0]!;
    const binds = vi.spyOn(metrics.agencyBindTotal, 'inc');
    const picks = vi.spyOn(metrics.agencyPooledReserveTotal, 'inc');
    const original = rt.agents.reservePooled.bind(rt.agents);
    let attemptId = '';
    vi.spyOn(rt.agents, 'reservePooled').mockImplementation(async (ids, id, hold) => {
      const res = await original(ids, id, hold);
      bridge.end(attemptId, 'completed');
      return res;
    });
    // The answer's own row write held back until the end has been written: the order a loaded
    // process can produce (its write is issued before the pick but not awaited). The ended row
    // must carry the answer itself, not rely on that write landing first.
    const setState = agencyAttemptRepository.setState.bind(agencyAttemptRepository);
    let releaseAnswered!: () => void;
    const answeredHeld = new Promise<void>((resolve) => { releaseAnswered = resolve; });
    vi.spyOn(agencyAttemptRepository, 'setState').mockImplementation(async (id, state, patch) => {
      if (state === 'answered') await answeredHeld;
      return setState(id, state, patch);
    });
    const baseline = agent.socket.sent.length;
    attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the end');
    expect(row['reserved_agent_id']).toBeNull();
    expect(row['answered_at']).not.toBeNull();
    releaseAnswered();
    await waitFor(() => rt.agents.get(agent.sessionId), (s) => s?.state === 'available', 'back to available');
    expect(picks).not.toHaveBeenCalled();
    expect(binds).not.toHaveBeenCalled();
    // Never shown the call: no panel and nothing to clear (only their state's own frame).
    expect(world.framesOf(agent, baseline).filter((f) => f === 'reserved' || f === 'released')).toEqual([]);
    expect(rt.dialer.activeAttemptIds()).toEqual([]);
  });

  it('the picked agent\'s station goes between the pick and the bind: the agent is released, the customer gets the static audio', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, agents } = world;
    const agent = agents[0]!;
    const original = rt.agents.reservePooled.bind(rt.agents);
    vi.spyOn(rt.agents, 'reservePooled').mockImplementation(async (ids, attemptId, hold) => {
      const res = await original(ids, attemptId, hold);
      // The socket dies with the pick in flight: closed, and its station detached.
      agent.socket.close();
      void rt.stations.detach(agent.sessionId);
      return res;
    });
    const attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the abandon');
    expect(row['outcome']).toBe('abandoned');
    expect(row['abandon_reason']).toBe('station_lost');
    expect(row['reserved_agent_id']).toBeNull();
    expect(bridge.clips).toEqual([`${attemptId}:abandon-clip-hash`]);
    // Released, never left reserved: their station is gone, so `offline`, as any release writes it.
    const state = await waitFor(() => rt.agents.get(agent.sessionId), (s) => s?.state !== 'reserved', 'the release');
    expect(state?.state).toBe('offline');
    expect(rt.dialer.activeAttemptIds()).toEqual([]);
    expect(rt.dialer.takeNoAgentAnswers(world.campaignId)).toBe(1);
  });

  it('the bridge refuses the bind: the agent is told and released to available, the customer gets the static audio', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, agents } = world;
    const agent = agents[0]!;
    const attemptId = await world.dial();
    bridge.refuseBind.add(attemptId);
    const binds = vi.spyOn(metrics.agencyBindTotal, 'inc');
    const baseline = agent.socket.sent.length;
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the abandon');
    expect(row['outcome']).toBe('abandoned');
    expect(row['abandon_reason']).toBe('bind_failed');
    expect(bridge.clips).toEqual([`${attemptId}:abandon-clip-hash`]);
    await waitFor(() => rt.agents.get(agent.sessionId), (s) => s?.state === 'available', 'back to available');
    const frames = world.framesOf(agent, baseline);
    // Shown the panel, then told it was cleared, then back in the pool: one `released`, never two.
    expect(frames.filter((f) => f === 'reserved')).toHaveLength(1);
    expect(frames.filter((f) => f === 'released')).toHaveLength(1);
    expect(frames.indexOf('released')).toBeGreaterThan(frames.indexOf('reserved'));
    expect(binds).toHaveBeenCalledWith(expect.objectContaining({ result: 'bind_failed' }));
    expect(agent.socket.ofType('released')[0]).toMatchObject({ attempt_id: attemptId, reason: 'abandoned', requires_disposition: false });
  });

  it('answered and bound while its own dial is in flight, then ended outcome-unknown: the agent is released and told', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, agents } = world;
    const agent = agents[0]!;
    // The carrier answers before its create-call returns, and the create-call then fails with an
    // outcome it cannot tell (a timeout, an unreadable body): the bridge ends the call first.
    let attemptOf!: (id: string) => void;
    const placed = new Promise<string>((resolve) => { attemptOf = resolve; });
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => { fail = resolve; });
    const original = bridge.createUnboundBridgedCall.bind(bridge);
    bridge.createUnboundBridgedCall = async (params: { correlation: { agencyAttemptId: string } }) => {
      await original(params);
      attemptOf(params.correlation.agencyAttemptId);
      await failed;
      const call = bridge.calls.get(params.correlation.agencyAttemptId)!;
      call.ended = true;
      (bridge as unknown as { emit(ev: Record<string, unknown>): void }).emit({
        callId: call.callId, correlationId: call.attemptId, phase: 'ended', status: 'failed',
        answered: true, errorCode: 'TELEPHONY_INIT_OUTCOME_UNKNOWN',
      });
      throw Object.assign(new Error('dial outcome unknown'), { dialOutcomeUnknown: true });
    };
    const baseline = agent.socket.sent.length;
    const dialing = world.dial();
    const attemptId = await placed;
    bridge.answer(attemptId);
    await waitFor(() => attemptRow(attemptId), (r) => r['reserved_agent_id'] === agent.sessionId, 'the bind');
    expect(world.framesOf(agent, baseline)).toContain('bridged');
    fail();
    await dialing;
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the settle');
    expect(row['outcome']).toBe('failed');
    // Not left on a dead call: released, and told the call it was shown has gone.
    await waitFor(() => rt.agents.get(agent.sessionId), (st) => st?.state !== 'on_call' && st?.state !== 'reserved', 'the release');
    expect(rt.dialer.hasLiveAttempt(agent.sessionId)).toBe(false);
    expect(world.framesOf(agent, baseline)).toContain('released');
  });

  it('never picks an agent with a guard field or on a break, nor one the candidate source holds back', async () => {
    world = await makeWorld({ agents: 6, contacts: 1 });
    const { rt, redis, bridge, agents } = world;
    // Agents 0-4 waited longer than agent 5; each is out of the pick for its own reason.
    const key = (s: string) => `agency:agent:${s}:state`;
    await rt.agents.set(agents[0]!.sessionId, 'break', { breakReason: 'lunch' });
    await redis.hset(key(agents[1]!.sessionId), 'manual', 'manual-call');
    await redis.hset(key(agents[2]!.sessionId), 'softphone', '1');
    await redis.hset(key(agents[3]!.sessionId), 'inbound', 'inbound-call');
    // Agent 4 is available and clean, but held back for a waiting inbound caller (IQ2).
    const heldBack = agents[4]!.sessionId;
    world.setCandidates((cid) => ({ sessionIds: rt.stations.sessionIdsForCampaign(cid).filter((s) => s !== heldBack) }));
    const attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'bridged' && !!r['reserved_agent_id'], 'the bind');
    expect(row['reserved_agent_id']).toBe(agents[5]!.sessionId);
    for (const a of agents.slice(0, 5)) expect(a.socket.ofType('reserved')).toHaveLength(0);
  });

  it('holds back for a waiting inbound caller on the agents\' state at the answer, never an earlier order (IQ2)', async () => {
    // The review case: agent 0 was the longest idle when pacing last looked, then took a call, and
    // no tick has run since. One caller waits. The agent the caller should get is the longest idle
    // free NOW (agent 1): the answer must pass over them and take agent 2, not hold agent 0 (who
    // frees nobody) and take agent 1.
    world = await makeWorld({ agents: 4, contacts: 1 });
    const { rt, bridge, agents, campaignId } = world;
    // Its `since` kept the oldest: only its state, never an order, may keep it out of the hold.
    await rt.agents.set(agents[0]!.sessionId, 'on_call', { attemptId: 'another-call', leaseMs: 30_000, sinceMs: Date.now() - 60_000 });
    const hold = {
      n: 1, preferredSessionIds: new Set<string>(), poolCampaignIds: null, expiresAt: Date.now() + 60_000,
    };
    // Pacing's own rule (`pooledPickCandidates`), every station able to take a caller.
    world.setCandidates((cid) => pooledPickCandidates(rt.stations.sessionIdsForCampaign(cid), hold, campaignId, Date.now(), () => true));
    const attemptId = await world.dial();
    bridge.answer(attemptId);
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'bridged' && !!r['reserved_agent_id'], 'the bind');
    expect(row['reserved_agent_id']).toBe(agents[2]!.sessionId);
    // The agent kept for the caller is still free for them, and was never shown the call.
    expect((await rt.agents.get(agents[1]!.sessionId))?.state).toBe('available');
    expect(agents[1]!.socket.ofType('reserved')).toHaveLength(0);
  });

  it('cancels ringing pooled dials newest first, settled canceled with the contact back uncharged; an answered dial is never cancelled', async () => {
    world = await makeWorld({ agents: 1, contacts: 4 });
    const { rt, bridge, campaignId } = world;
    const answeredId = await world.dial();
    bridge.answer(answeredId);
    await waitFor(() => attemptRow(answeredId), (r) => r['state'] === 'bridged', 'the bind');
    const ringing: string[] = [];
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
      ringing.push(await world.dial());
    }
    expect(rt.dialer.ringingPooled(campaignId)).toBe(3);
    const cancelled = vi.spyOn(metrics.agencyPredictiveSurplusDialsTotal, 'inc');
    const abandoned = vi.spyOn(metrics.agencyAbandonedTotal, 'inc');

    expect(await rt.dialer.cancelRingingPooled(campaignId, 2)).toBe(2);
    expect(bridge.forcedEnds.map((e) => e.attemptId)).toEqual([ringing[2], ringing[1]]);
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ campaign_id: campaignId, event: 'cancelled' }));
    for (const id of [ringing[2]!, ringing[1]!]) {
      const row = await waitFor(() => attemptRow(id), (r) => r['state'] === 'ended' && r['contact_state'] !== 'in_flight', 'the cancel');
      expect(row['outcome']).toBe('canceled');
      expect(row['abandon_reason']).toBeNull();
      // 0097: a ring first dial, hung up as surplus.
      expect(row['pooled']).toBe(true);
      expect(row['surplus_cancelled']).toBe(true);
      expect(row['contact_state']).toBe('pending');
      expect(row['attempt_count']).toBe(0);
      expect(row['our_fault_attempts']).toBe(0);
    }
    expect(abandoned).not.toHaveBeenCalled();
    expect(rt.dialer.ringingPooled(campaignId)).toBe(1);

    // Asked for more than ring: only the ringing one goes; the answered call is untouched.
    expect(await rt.dialer.cancelRingingPooled(campaignId, 5)).toBe(1);
    await waitFor(() => attemptRow(ringing[0]!), (r) => r['state'] === 'ended', 'the last cancel');
    const answeredRow = await attemptRow(answeredId);
    expect(answeredRow['state']).toBe('bridged');
    expect(answeredRow['pooled']).toBe(true);
    expect(answeredRow['surplus_cancelled']).toBe(false);
    expect(rt.dialer.ringingPooled(campaignId)).toBe(0);
    expect(await rt.dialer.cancelRingingPooled(campaignId, 5)).toBe(0);
  });

  it('a dial still being placed counts as ringing but not as cancellable, and a cancel never hangs it up (PR21)', async () => {
    world = await makeWorld({ agents: 1, contacts: 2 });
    const { rt, bridge, campaignId } = world;
    const placedId = await world.dial();
    // The next dial's create-call is held: it is being placed.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let attemptOf!: (id: string) => void;
    const placing = new Promise<string>((r) => { attemptOf = r; });
    const original = bridge.createUnboundBridgedCall.bind(bridge);
    bridge.createUnboundBridgedCall = async (params: { correlation: { agencyAttemptId: string } }) => {
      attemptOf(params.correlation.agencyAttemptId);
      await held;
      return original(params);
    };
    const dialing = world.dial();
    const placingId = await placing;
    expect(rt.dialer.ringingPooled(campaignId)).toBe(2);
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(1);

    // Asked for both: only the placed one is hung up.
    expect(await rt.dialer.cancelRingingPooled(campaignId, 2)).toBe(1);
    expect(bridge.forcedEnds.map((e) => e.attemptId)).toEqual([placedId]);
    expect(rt.dialer.ringingPooled(campaignId)).toBe(1);
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(0);

    // Once placed it is cancellable, and the next cancel takes it.
    release();
    await dialing;
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(1);
    expect(await rt.dialer.cancelRingingPooled(campaignId, 1)).toBe(1);
    expect(bridge.forcedEnds.map((e) => e.attemptId)).toEqual([placedId, placingId]);
    await waitFor(() => attemptRow(placingId), (r) => r['state'] === 'ended', 'the second cancel');
    expect(rt.dialer.ringingPooled(campaignId)).toBe(0);
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(0);
  });

  it('a dial placed with machine detection is never cancellable: it may be answered while it reads as ringing (PR21 as amended for PR44)', async () => {
    world = await makeWorld({ agents: 1, contacts: 3, campaign: { machine_detection: true } });
    const { rt, bridge, campaignId } = world;
    const first = await world.dial();
    const second = await world.dial();
    expect(bridge.dialParams.at(-1)).toMatchObject({ machineDetection: true });
    expect(rt.dialer.ringingPooled(campaignId)).toBe(2);
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(0);
    expect(await rt.dialer.cancelRingingPooled(campaignId, 2)).toBe(0);
    expect(bridge.forcedEnds).toEqual([]);
    // Both answered with one agent: one is taken, the over-dial gets the no-agent action and is
    // counted abandoned, which the brake hears.
    bridge.answer(first);
    await waitFor(() => attemptRow(first), (r) => r['state'] === 'bridged', 'the bind');
    bridge.answer(second);
    const over = await waitFor(() => attemptRow(second), (r) => r['state'] === 'ended', 'the no-agent end');
    expect(over['outcome']).toBe('abandoned');
    expect(over['surplus_cancelled']).toBe(false);
    expect(rt.dialer.takeNoAgentAnswers(campaignId)).toBe(1);
  });

  it('a cancel whose hangup throws leaves the call counted as ringing, and it ends as an ordinary ring-out', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt, bridge, campaignId } = world;
    const attemptId = await world.dial();
    vi.spyOn(bridge, 'forceEndWithOutcome').mockRejectedValueOnce(new Error('carrier timeout'));
    expect(await rt.dialer.cancelRingingPooled(campaignId, 1)).toBe(0);
    // Still counted: pacing must not dial a replacement beside a call that may ring on.
    expect(rt.dialer.ringingPooled(campaignId)).toBe(1);
    bridge.end(attemptId, 'no-answer');
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'ended', 'the ring-out');
    expect(row['outcome']).not.toBe('canceled');
    expect(rt.dialer.ringingPooled(campaignId)).toBe(0);
  });

  it('a pooled attempt ringing or answered awaiting its pick is the dialer\'s own: the reaper\'s sweep leaves it, however old', async () => {
    world = await makeWorld({ agents: 1, contacts: 1 });
    const { rt } = world;
    const attemptId = await world.dial();
    await getTestPool().query(`UPDATE agency_call_attempts SET created_at = now() - interval '1 hour' WHERE id = $1`, [attemptId]);
    expect(rt.dialer.activeAttemptIds()).toContain(attemptId);
    await rt.reaper.sweepOnce();
    expect((await attemptRow(attemptId))['state']).toBe('dialing');

    // Answered, with the pick still in flight: still the dialer's, still not reaped.
    let releasePick!: () => void;
    const pickHeld = new Promise<void>((r) => { releasePick = r; });
    const original = rt.agents.reservePooled.bind(rt.agents);
    vi.spyOn(rt.agents, 'reservePooled').mockImplementation(async (ids, id, hold) => {
      await pickHeld;
      return original(ids, id, hold);
    });
    world.bridge.answer(attemptId);
    // The answer is written before the pick (final review), so the row reads `answered` while the
    // pick is out; waited for, so the sweep below runs against that state every time.
    await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'answered', 'the answer written before the pick');
    expect(rt.dialer.activeAttemptIds()).toContain(attemptId);
    await rt.reaper.sweepOnce();
    expect((await attemptRow(attemptId))['state']).toBe('answered');
    releasePick();
    const row = await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'bridged', 'the bind after the sweep');
    expect(row['reserved_agent_id']).toBe(world.agents[0]!.sessionId);
  });

  it('answer to bound on a warm process: p99 under 150 ms', async () => {
    const agentsN = 20;
    const rounds = 11;
    world = await makeWorld({ agents: agentsN, contacts: agentsN * rounds });
    const { rt, bridge, agents } = world;
    const observed: number[] = [];
    const observe = vi.spyOn(metrics.agencyPooledBindLatencySeconds, 'observe');
    for (let round = 0; round < rounds; round++) {
      const ids: string[] = [];
      for (let i = 0; i < agentsN; i++) ids.push(await world.dial());
      for (const id of ids) bridge.answer(id);
      await waitFor(
        async () => (await getTestPool().query(`SELECT count(*)::int AS n FROM agency_call_attempts WHERE id = ANY($1::uuid[]) AND state = 'bridged'`, [ids])).rows[0].n as number,
        (n) => n === agentsN, `round ${round}'s binds`,
      );
      // The first round warms the process (JIT, the script's first load); it is not measured.
      if (round > 0) observed.push(...observe.mock.calls.map((c) => c[1] as number));
      observe.mockClear();
      for (const id of ids) bridge.end(id, 'completed');
      for (const a of agents) await waitFor(() => rt.agents.get(a.sessionId), (s) => s?.state === 'available', 'the release');
    }
    observed.sort((x, y) => x - y);
    const q = (p: number) => observed[Math.min(observed.length - 1, Math.ceil(p * observed.length) - 1)]!;
    const p50 = q(0.5) * 1000;
    const p99 = q(0.99) * 1000;
    // Printed so the run is evidence (the report quotes it).
    process.stderr.write(`pooled answer → bound over ${observed.length} answers: p50 ${p50.toFixed(2)} ms, p99 ${p99.toFixed(2)} ms, max ${(observed.at(-1)! * 1000).toFixed(2)} ms\n`);
    expect(observed).toHaveLength(agentsN * (rounds - 1));
    expect(p99).toBeLessThan(150);
  }, 60_000);
});

describe('the team\'s dial activity on ring first (AS21, integration)', () => {
  let world: World | undefined;
  beforeEach(truncateAll);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world?.teardown();
    world = undefined;
  });

  /** Each team frame an agent got, with when it arrived (ms). */
  function recordTeamFrames(agent: Agent): Array<{ at: number; frame: Record<string, unknown> }> {
    const got: Array<{ at: number; frame: Record<string, unknown> }> = [];
    const send = agent.socket.send.bind(agent.socket);
    agent.socket.send = (raw: string) => {
      send(raw);
      const frame = JSON.parse(raw) as Record<string, unknown>;
      if (frame['event'] === 'team_dial_activity') got.push({ at: Date.now(), frame });
    };
    return got;
  }

  const until = (ok: () => boolean, what: string, ms = 5_000) => waitFor(async () => ok(), (v) => v, what, ms);

  it('ring start and end reach the campaign\'s available agents, never one on a call or on a break, nor a power campaign\'s', async () => {
    world = await makeWorld({ agents: 3, contacts: 2, teamDialActivityIntervalMs: 200 });
    const { rt, bridge, agents, campaignId, campaign } = world;
    // A power campaign on the same account, with an available agent whose station is held here.
    const power = await insertAgencyCampaign({
      status: 'running', dialling_mode: 'power', assignment_mode: 'pool', wrapup_seconds: 0,
      tenant_id: campaign.tenant_id, account_id: campaign.account_id,
    });
    const powerUser = randomUUID();
    const powerSession = await insertAgentSession(power.id as string, { agent_user_id: powerUser, state: 'available' });
    const powerAgent: Agent = { sessionId: powerSession.id as string, agentUserId: powerUser, socket: new FakeStationSocket() };
    await rt.stations.attach({
      sessionId: powerAgent.sessionId, campaignId: power.id as string, tenantId: campaign.tenant_id as string,
      accountId: campaign.account_id as string, agentUserId: powerUser, ws: powerAgent.socket as never,
    });
    await rt.agents.set(powerAgent.sessionId, 'available');
    // Agent 2 is on a break: not waiting, not told.
    await rt.agents.set(agents[2]!.sessionId, 'break', { breakReason: 'lunch' });
    const got = agents.map(recordTeamFrames);
    const gotPower = recordTeamFrames(powerAgent);
    expect(rt.teamDialActivity.stateFor(campaignId)).toEqual({ ringing: false });

    const attemptId = await world.dial();
    await until(() => got[0]!.length === 1 && got[1]!.length === 1, 'ringing to the waiting agents');
    for (const g of [got[0]!, got[1]!]) {
      // No contact, number or attempt id: the event, the campaign and the yes or no.
      expect(g[0]!.frame).toEqual({ event: 'team_dial_activity', campaign_id: campaignId, ringing: true });
    }
    expect(rt.teamDialActivity.stateFor(campaignId)).toEqual({ ringing: true });

    // Answered: agent 0 (longest waiting) is picked and goes on the call; the others are told it
    // stopped ringing at the next check, the agent on the call is not.
    bridge.answer(attemptId);
    await waitFor(() => attemptRow(attemptId), (r) => r['state'] === 'bridged', 'the bind');
    await until(() => got[1]!.length === 2, 'not ringing to the agent still waiting');
    expect(got[1]![1]!.frame).toEqual({ event: 'team_dial_activity', campaign_id: campaignId, ringing: false });
    expect(got[0]!).toHaveLength(1);
    expect(got[2]!).toEqual([]);
    expect(gotPower).toEqual([]);
    expect(rt.teamDialActivity.stateFor(campaignId)).toEqual({ ringing: false });
    expect(rt.teamDialActivity.stateFor(power.id as string)).toEqual({ ringing: false });
  });

  it('a campaign that detects answering machines still rings for the team, though none of its dials may be cancelled (PR55)', async () => {
    world = await makeWorld({ agents: 2, contacts: 1, teamDialActivityIntervalMs: 150, campaign: { machine_detection: true } });
    const { rt, bridge, agents, campaignId } = world;
    const got = agents.map(recordTeamFrames);
    const attemptId = await world.dial();
    await until(() => got[0]!.length === 1 && got[1]!.length === 1, 'ringing to the waiting agents');
    expect(got[0]![0]!.frame).toEqual({ event: 'team_dial_activity', campaign_id: campaignId, ringing: true });
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(0);
    expect(rt.dialer.placedRingingPooled(campaignId)).toBe(1);
    bridge.end(attemptId, 'no_answer');
    await until(() => got[0]!.length === 2, 'not ringing');
    expect(got[0]![1]!.frame).toEqual({ event: 'team_dial_activity', campaign_id: campaignId, ringing: false });
  });

  it('coalesced: one frame a change, at most one check an interval; a dial that ends unanswered turns it off', async () => {
    const interval = 300;
    world = await makeWorld({ agents: 2, contacts: 4, teamDialActivityIntervalMs: interval });
    const { rt, bridge, agents, campaignId } = world;
    const got = recordTeamFrames(agents[0]!);

    const first = await world.dial();
    await until(() => got.length === 1, 'the first ringing');
    // Three more dials ring beside it: still ringing, nothing more to say.
    const more = [await world.dial(), await world.dial(), await world.dial()];
    await new Promise((r) => setTimeout(r, interval * 3));
    expect(got.map((g) => g.frame['ringing'])).toEqual([true]);
    // All four ring out unanswered: one `false`, no sooner than an interval after the `true`.
    for (const id of [first, ...more]) bridge.end(id, 'no_answer');
    await until(() => got.length === 2, 'not ringing');
    expect(got[1]!.frame['ringing']).toBe(false);
    expect(got[1]!.at - got[0]!.at).toBeGreaterThanOrEqual(interval - 5);
    expect(rt.dialer.cancellablePooled(campaignId)).toBe(0);
    // Nothing rings: nothing more is sent.
    await new Promise((r) => setTimeout(r, interval * 3));
    expect(got).toHaveLength(2);
  });

  it('a campaign switched to power while paused is forgotten at its next tick: one closing `false` to every station, then nothing more', async () => {
    world = await makeWorld({ agents: 2, contacts: 1, teamDialActivityIntervalMs: 150 });
    const { rt, bridge, agents, campaignId } = world;
    const got = agents.map(recordTeamFrames);
    const attemptId = await world.dial();
    await until(() => got[1]!.length === 1, 'ringing');
    await rt.agents.set(agents[1]!.sessionId, 'break', { breakReason: 'lunch' });
    // Paused and made power (PR31: the ring-first call still rings); the tick reads the row.
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'paused', dialling_mode = 'power' WHERE id = $1`, [campaignId]);
    await rt.pacing.tickOnce(campaignId);
    // The closing `false` at once, to the agent on a break too (AS21, amended 2026-12-09).
    expect(got[0]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
    expect(got[1]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
    bridge.end(attemptId, 'no_answer');
    await new Promise((r) => setTimeout(r, 600));
    // Nothing more, and nothing to an agent entering available.
    await rt.agents.set(agents[1]!.sessionId, 'available');
    expect(got[0]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
    expect(got[1]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
  });

  it('a predictive campaign paused while a call rings: pacing lets it go and its agents are told it stopped ringing, so the resume starts quiet', async () => {
    world = await makeWorld({ agents: 2, contacts: 2, teamDialActivityIntervalMs: 150 });
    const { rt, bridge, agents, campaignId } = world;
    const got = agents.map(recordTeamFrames);
    const attemptId = await world.dial();
    await until(() => got[0]!.length === 1 && got[1]!.length === 1, 'ringing');
    await rt.agents.set(agents[1]!.sessionId, 'break', { breakReason: 'lunch' });
    // Paused, still predictive: the supervise pass finds it gone from `findActive` and gives it up
    // while the ring-first call still rings (the relinquish it runs, called as it calls it).
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'paused' WHERE id = $1`, [campaignId]);
    expect(rt.dialer.placedRingingPooled(campaignId)).toBe(1);
    await (rt.pacing as unknown as { relinquish(id: string): Promise<void> }).relinquish(campaignId);
    expect(got[0]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
    expect(got[1]!.map((g) => g.frame['ringing'])).toEqual([true, false]);
    expect(rt.teamDialActivity.stateFor(campaignId)).toEqual({ ringing: false });
    bridge.end(attemptId, 'no_answer');
    await new Promise((r) => setTimeout(r, 450));
    expect(got[0]!).toHaveLength(2);
    // Resumed: a new ring-first dial starts afresh, `true` then `false` as ever.
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'running' WHERE id = $1`, [campaignId]);
    const next = await world.dial();
    await until(() => got[0]!.length === 3, 'ringing again');
    expect(got[0]![2]!.frame).toEqual({ event: 'team_dial_activity', campaign_id: campaignId, ringing: true });
    bridge.end(next, 'no_answer');
    await until(() => got[0]!.length === 4, 'not ringing again');
    expect(got[0]![3]!.frame['ringing']).toBe(false);
  });

  it('an agent who comes back to `available` is told the campaign\'s value they missed while busy', async () => {
    world = await makeWorld({ agents: 2, contacts: 1, teamDialActivityIntervalMs: 150 });
    const { rt, bridge, agents, campaignId } = world;
    const got = agents.map(recordTeamFrames);

    const attemptId = await world.dial();
    await until(() => got[0]!.length === 1 && got[1]!.length === 1, 'ringing to both');
    // Agent 1 takes a break while it rings, and it stops ringing meanwhile.
    await rt.agents.set(agents[1]!.sessionId, 'break', { breakReason: 'lunch' });
    bridge.end(attemptId, 'no_answer');
    await until(() => got[0]!.length === 2, 'not ringing to the waiting agent');
    expect(got[1]!).toHaveLength(1);
    // Back from the break: told at once, without waiting for a change.
    await rt.agents.set(agents[1]!.sessionId, 'available');
    expect(got[1]!.map((g) => g.frame)).toEqual([
      { event: 'team_dial_activity', campaign_id: campaignId, ringing: true },
      { event: 'team_dial_activity', campaign_id: campaignId, ringing: false },
    ]);
  });
});

describe('one number, one dial at a time: a pooled dial and the number lock (SEC7, real Redis)', () => {
  let world: World | undefined;
  beforeEach(truncateAll);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world?.teardown();
    world = undefined;
  });

  it('a number another call holds is not dialled: ended unplaced, the contact back after a minute, uncharged; a placed dial holds its number until it ends', async () => {
    world = await makeWorld({ agents: 1, contacts: 2 });
    const { rt, bridge, campaignId, campaign, redis } = world;
    const scope = (phone: string) => ({ tenantId: campaign.tenant_id as string, accountId: campaign.account_id as string, phone });
    const { rows: phones } = await getTestPool().query<{ id: string; phone_e164: string }>(
      'SELECT id, phone_e164 FROM agency_contacts WHERE campaign_id = $1', [campaignId]);
    // Another call (a soft-phone call, say) is on every number of the roster.
    const held = await Promise.all(phones.map((p) => rt.dialLocks.acquire(scope(p.phone_e164), 'manual:other-agent')));
    expect(held.every((h) => h.ok)).toBe(true);

    const refused = await world.dial();
    const row = await attemptRow(refused);
    expect(row['state']).toBe('ended');
    expect(row['outcome']).toBe('orphaned');
    expect(row['dialed_at']).toBeNull();
    expect(bridge.dialParams).toEqual([]);
    expect(row['contact_state']).toBe('pending');
    expect(row['attempt_count']).toBe(0);
    const { rows: [back] } = await getTestPool().query<{ wait_s: number }>(
      `SELECT EXTRACT(EPOCH FROM (next_attempt_at - now()))::float AS wait_s FROM agency_contacts WHERE id = $1`, [row['contact_id']]);
    expect(back!.wait_s).toBeGreaterThan(50);
    expect(rt.dialer.activeAttemptIds()).toEqual([]);

    // The other call ends; the next dial goes out and holds its number while it rings.
    for (const h of held) if (h.ok) await h.handle.release();
    const placed = await world.dial();
    expect(bridge.dialParams).toHaveLength(1);
    const placedPhone = (await attemptRow(placed))['contact_id'] as string;
    const phone = phones.find((p) => p.id === placedPhone)!.phone_e164;
    expect(await rt.dialLocks.acquire(scope(phone), 'manual:other-agent')).toEqual({ ok: false, heldBy: `attempt:${placed}` });
    const ttl = await redis.pttl(rt.dialLocks.key(scope(phone)));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(DIAL_LOCK_TTL_MS);

    // It ends unanswered: the number is free again.
    bridge.end(placed, 'no_answer');
    await waitFor(() => attemptRow(placed), (r) => r['state'] === 'ended', 'the end');
    await waitFor(async () => redis.exists(rt.dialLocks.key(scope(phone))), (n) => n === 0, 'the number freed');
    const after = await rt.dialLocks.acquire(scope(phone), 'manual:other-agent');
    expect(after.ok).toBe(true);
    if (after.ok) await after.handle.release();
  });
});
