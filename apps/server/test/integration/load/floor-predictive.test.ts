import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

// A real meter provider before any product module creates its instruments (the answered
// counter is checked against the table), and a quiet log, as the other floor suites.
await vi.hoisted(async () => {
  process.env['LOG_LEVEL'] ??= 'warn';
  const { installMetricReader } = await import('../../helpers/otel-metric-reader.js');
  installMetricReader();
});

vi.mock('@magick-agency/db', async () => {
  const { floorPool } = await import('./floor-pool.js');
  return { getPool: () => floorPool() };
});
vi.mock('@magick-agency/db/connection', async () => {
  const { floorPool } = await import('./floor-pool.js');
  return { getPool: () => floorPool() };
});
// `processes.mediaWorkers` is what the runtime hands the engine (PD5): one scenario sets it to 1
// before building its world, as a server started with `MEDIA_WORKERS=1` would.
const cfg = vi.hoisted(() => ({
  config: {
    redis: { keyPrefix: '' }, telephony: {}, processes: { mediaWorkers: 0 },
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
  },
}));
vi.mock('../../../src/config/index.js', () => cfg);
// The campaign's clip, resolved from its `abandon_announcement_id` as the real lookup does (no id,
// no clip): the no-agent action's `static_audio` then plays it (`playClipToCarrierThenHangUp`)
// rather than hanging up bare. The clip store itself is the abandonment suites'.
vi.mock('../../../src/agency/abandon-clip.js', () => ({
  resolveAbandonClip: async (announcementId: string | null | undefined) =>
    (announcementId ? { hash: `clip-${announcementId}` } : { hash: null, reason: 'not_configured' }),
}));

const { createFloorWorld, closeFloorPool, contactStateCounts } = await import('./floor-harness.js');
const { metricValue } = await import('../agency/chaos/harness.js');
const { ABANDONED_ATTEMPT_PREDICATE_SQL } = await import('@magick-agency/domain/abandonment-predicate');
const { getFeatureFlagService } = await import('../../../src/feature-flags/index.js');
const { PREDICTIVE_FLAG_TTL_MS } = await import('../../../src/agency/pacing-engine.js');
const { SURPLUS_CANCEL_HOLD_MS } = await import('../../../src/agency/pacing/predictive-pacing-state.js');
const { readPredictiveOneToOne } = await import('../../../src/agency/predictive/one-to-one-read.js');
const { agencyCampaignRepository, agencyPredictiveBrakeRepository } = await import('../../../src/db/repositories/agency.repository.js');

type World = Awaited<ReturnType<typeof createFloorWorld>>;
type RoundReport = Awaited<ReturnType<World['round']>>;

/**
 * ─── PREDICTIVE DIALLING ON THE FLOOR, THROUGH THE REAL RUNTIME ─────────────
 *
 * Phase 2's engine end to end (docs/predictive.md §6, stages 4–6): one real `AgencyRuntime` over
 * real Postgres and Redis, the floor carrier, and a campaign made predictive by its row
 * (`dialling_mode = 'predictive'`, the shared list, a carrier that declares `cancelsRinging`, the
 * abandon clip) with `agency_predictive_enabled` on for its account by a real override row. The
 * pacing engine rings first by the brake's ratio (PR14), the dialler picks the agent at the answer
 * with one Lua script, and the no-agent action plays the clip.
 *
 * The brake's cadence (the 15 s adjustment, the minute check) runs on the engine's clock, which the
 * floor moves itself (`FloorClock`, `world.brakeCadence`): a round here is followed by one cadence,
 * 15 s of engine time, so the brake climbs, falls, trips and recovers deterministically, with no
 * wall-clock interval. Every assertion reads Postgres, Redis, the carrier's record or the brake's
 * published snapshot; every message carries the seed (`LOAD_SEED`).
 *
 * Power's floor suites (`floor-run`, `floor-morning-rush`, `multi-campaign-share`, `burst-answers`,
 * `station-floor*`) run unchanged on the same harness.
 */

/** A predictive campaign's columns (§5), as the settings API will write them. */
function predictive(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dialling_mode: 'predictive',
    assignment_mode: 'pool',
    telephony_provider: 'plivo',
    abandon_announcement_id: randomUUID(),
    predictive_ceiling: 2,
    predictive_target_abandoned_pct: 2,
    abandonment_ceiling_pct: 3,
    predictive_min_agents: 10,
    ...over,
  };
}

/** A low answer mix: about one dial in six is answered, as staging's campaigns (§9). */
const LOW_ANSWER = {
  connected_short: 8, connected_long: 6, voicemail: 2, no_answer: 42, busy: 14, failed: 4, ring_hangup: 24,
} as const;

/** Every dial rings until a scenario answers it, and talks until a scenario ends it. */
const RING_UNTIL_ANSWERED = () => ({ kind: 'connected_long' as const, ringRounds: 100_000, talkRounds: 100_000, talkSeconds: 60 });

const db = () => getTestPool();

/** A run's summary: console, and a file when `FLOOR_NOTES_FILE` is set (for comparing seeds). */
function note(msg: string): void {
  console.info(msg);
  const file = process.env['FLOOR_NOTES_FILE'];
  if (file) appendFileSync(file, `${msg}\n`);
}

/** `agency_predictive_enabled` for a campaign's account, by a real override row (PR1: account scope). */
async function setPredictiveFlag(world: World, label: string, on: boolean): Promise<void> {
  const c = world.campaign(label);
  await db().query(
    `DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_predictive_enabled' AND scope_type = 'account' AND account_id = $1`,
    [c.accountId]);
  await db().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
     VALUES ('agency_predictive_enabled', 'account', $1, $2, $3::jsonb)`,
    [c.tenantId, c.accountId, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: c.tenantId });
  // The engine re-reads a campaign's flag once its last reading is this old (PD10, within seconds).
  world.clock.advance(PREDICTIVE_FLAG_TTL_MS + 1);
}

/** The campaign's caller IDs as numbers on a trunk, which GosSIP dials from alone (docs/gossip.md GS2). */
async function numbersOnTrunk(world: World, label: string): Promise<void> {
  const c = world.campaign(label);
  const trunk = randomUUID();
  await db().query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('gossip', 'GosSIP', 'active') ON CONFLICT (name) DO NOTHING`);
  await db().query(`INSERT INTO gossip_trunks (id, label, enabled, config, created_by, updated_by) VALUES ($1, 'Floor', true, '{"max_channels": 28}', $1, $1)`, [trunk]);
  await db().query(
    `WITH n AS (
       INSERT INTO phone_numbers (phone_number, provider_id, status, gossip_trunk_id)
       SELECT unnest(g.caller_ids), p.id, 'active', $2 FROM agency_campaigns g, telephony_providers p WHERE g.id = $1 AND p.name = 'gossip'
       RETURNING id)
     INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) SELECT $3, id FROM n`, [c.id, trunk, c.tenantId]);
}

/** One round of the floor, its invariants, then one brake cadence (15 s of engine time). */
async function predictiveRound(world: World, violations: string[]): Promise<RoundReport> {
  const r = await world.round();
  violations.push(...await world.checkInvariants());
  await world.brakeCadence();
  if (violations.length > 0) throw new Error(violations.slice(0, 10).join('\n'));
  return r;
}

interface AttemptRow {
  id: string; contact_id: string; state: string; outcome: string | null; abandon_reason: string | null;
  reserved_agent_id: string | null; answered_at: Date | null; bridged_at: Date | null; created_at: Date;
  attempt_count: number; our_fault_attempts: number; contact_state: string;
}

async function attemptsOf(campaignId: string): Promise<AttemptRow[]> {
  const { rows } = await db().query<AttemptRow>(
    `SELECT a.id, a.contact_id, a.state, a.outcome, a.abandon_reason, a.reserved_agent_id, a.answered_at, a.bridged_at,
            a.created_at, c.attempt_count, c.our_fault_attempts, c.state AS contact_state
       FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id
      WHERE a.campaign_id = $1 ORDER BY a.created_at, a.id`, [campaignId]);
  return rows;
}

/** Answered and abandoned (the compliance predicate) for a campaign, from the table. */
async function abandonment(campaignId: string): Promise<{ answered: number; abandoned: number }> {
  const { rows } = await db().query<{ answered: number; abandoned: number }>(
    `SELECT count(*) FILTER (WHERE answered_at IS NOT NULL AND state = 'ended')::int AS answered,
            count(*) FILTER (WHERE state = 'ended' AND (${ABANDONED_ATTEMPT_PREDICATE_SQL}))::int AS abandoned
       FROM agency_call_attempts WHERE campaign_id = $1`, [campaignId]);
  return rows[0]!;
}

/** A campaign's agents in one state, from Redis. */
async function agentsIn(world: World, label: string, state: string) {
  const agents = world.agentsOf(label);
  const states = await world.runtime.agents.getMany(agents.map((a) => a.sessionId));
  return agents.filter((_, i) => states[i]?.state === state);
}

/** The health strip's reading (`readPredictiveOneToOne`) from the campaign row and the sessions' mirror. */
async function healthOneToOne(world: World, label: string, mediaWorkers = 0) {
  const c = world.campaign(label);
  const row = await agencyCampaignRepository.findById(c.id);
  const { rows } = await db().query<{ state: string; n: number }>(
    'SELECT state, count(*)::int AS n FROM agency_agent_sessions WHERE campaign_id = $1 GROUP BY state', [c.id]);
  return readPredictiveOneToOne(row!, Object.fromEntries(rows.map((r) => [r.state, r.n])), mediaWorkers);
}

/** The carrier's pooled calls of a campaign still ringing. */
function ringingPooled(world: World, label: string) {
  const id = world.campaign(label).id;
  return world.carrier.liveCalls().filter((c) => c.pooled && c.phase === 'ringing' && c.campaignId === id);
}

/** The carrier's dials of a campaign from the `from`th on. */
function dialsOf(world: World, label: string, from = 0) {
  const id = world.campaign(label).id;
  return world.carrier.dials.slice(from).filter((d) => d.campaignId === id);
}

/**
 * What every answered call came to, as violations: bound to exactly one agent (the row names
 * them, `bridged_at` set) or abandoned with a reason and no agent on the row.
 */
function answeredViolations(rows: AttemptRow[], seed: number): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.answered_at === null || r.state !== 'ended') continue;
    if (r.outcome === 'abandoned') {
      if (r.reserved_agent_id !== null || r.bridged_at !== null) {
        out.push(`[seed ${seed}] abandoned ${r.id} names agent ${r.reserved_agent_id} / bridged ${String(r.bridged_at)}`);
      }
      if (!['no_agent_available', 'station_lost', 'bind_failed'].includes(r.abandon_reason ?? '')) {
        out.push(`[seed ${seed}] abandoned ${r.id} with reason ${r.abandon_reason}`);
      }
    } else if (r.reserved_agent_id === null || r.bridged_at === null) {
      out.push(`[seed ${seed}] answered ${r.id} (${r.outcome}) has agent ${r.reserved_agent_id}, bridged ${String(r.bridged_at)}`);
    }
  }
  return out;
}

/** Live attempts per number across an account (MC4): violations for any number with two. */
async function numbersLiveTwice(tenantId: string, accountId: string, tag: string): Promise<string[]> {
  const { rows } = await db().query<{ phone_e164: string; n: number }>(
    `SELECT c.phone_e164, count(*)::int AS n FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id
      WHERE a.tenant_id = $1 AND a.account_id = $2 AND a.state <> 'ended'
      GROUP BY c.phone_e164 HAVING count(*) > 1`, [tenantId, accountId]);
  return rows.map((r) => `${tag} number ${r.phone_e164} has ${r.n} live calls across the account`);
}

describe('predictive dialling on the floor (load)', () => {
  let world: World;

  beforeEach(async () => {
    cfg.config.processes.mediaWorkers = 0;
    await truncateAll();
  });
  afterEach(async () => {
    await world?.teardown();
    world = undefined as never;
    cfg.config.processes.mediaWorkers = 0;
  });
  afterAll(async () => {
    await closeFloorPool();
    await closeTestPool();
  });

  // ── 1 ────────────────────────────────────────────────────────────────────
  it.each(['plivo', 'gossip'])('rings first at scale on %s: the ratio climbs above 1, every answer is bound once or abandoned with a reason, under the target', async (carrier) => {
    world = await createFloorWorld({
      campaigns: [{
        label: 'P', tenant: 't1', account: 'a1', agents: 14, contacts: 500, maxConcurrentCalls: 60,
        campaign: predictive({ telephony_provider: carrier }), mix: LOW_ANSWER,
      }],
    });
    if (carrier === 'gossip') await numbersOnTrunk(world, 'P');
    await setPredictiveFlag(world, 'P', true);
    const seed = world.seed;
    const p = world.campaign('P');
    const violations: string[] = [];
    let maxRatio = 1;
    let maxOverFree = 0;
    const rounds = await world.runUntilDrained({
      maxRounds: 600,
      onRound: async () => {
        violations.push(...await world.checkInvariants());
        await world.brakeCadence();
        maxRatio = Math.max(maxRatio, world.brakeSample('P')?.ratio ?? 1);
        maxOverFree = Math.max(maxOverFree, ringingPooled(world, 'P').length - (await agentsIn(world, 'P', 'available')).length);
        if (violations.length > 0) throw new Error(violations.slice(0, 10).join('\n'));
      },
    });
    expect(violations).toEqual([]);
    const audit = await world.finalAudit();
    expect(audit, audit.slice(0, 20).join('\n')).toEqual([]);

    const rows = await attemptsOf(p.id);
    // It rang first: pooled dials, the ratio above 1, more calls ringing than free agents.
    const pooled = dialsOf(world, 'P').filter((d) => d.pooled).length;
    expect(pooled, `seed ${seed}`).toBe(dialsOf(world, 'P').length);
    expect(maxRatio, `seed ${seed}`).toBeGreaterThan(1);
    expect(maxOverFree, `seed ${seed}`).toBeGreaterThan(0);
    // Every answer bound to exactly one agent (the per-round invariants: never two calls on one
    // agent) or abandoned with a reason and no agent.
    expect(answeredViolations(rows, seed)).toEqual([]);
    const bound = rows.filter((r) => r.bridged_at !== null);
    expect(bound.length, `seed ${seed}`).toBeGreaterThan(20);
    // A bound pooled call's agent is the one the carrier bridged it to.
    for (const d of dialsOf(world, 'P')) {
      const r = rows.find((x) => x.id === d.attemptId)!;
      if (r.bridged_at !== null) expect(r.reserved_agent_id, `seed ${seed}`).toBe(d.sessionId);
      else expect(d.sessionId, `seed ${seed}`).toBe('');
    }
    // Every answer counted, as the table has them.
    const answered = rows.filter((r) => r.answered_at !== null).length;
    expect(await metricValue('agency_answered_total', { campaign_id: p.id }) ?? 0, `seed ${seed}`).toBe(answered);
    // The day's abandoned rate stayed under the campaign's target (2%).
    const day = await abandonment(p.id);
    expect(day.abandoned * 100, `seed ${seed}: ${day.abandoned} of ${day.answered} abandoned`).toBeLessThan(2 * day.answered);
    for (const clip of world.carrier.clips) {
      expect(clip, `seed ${seed}`).toMatchObject({ outcome: 'abandoned', answered: true });
    }
    expect(await world.status('P')).toBe('completed');
    expect((await contactStateCounts(p.id))['pending'] ?? 0).toBe(0);
    note(`[floor-predictive 1] ${carrier} seed=${seed} rounds=${rounds} attempts=${rows.length} answered=${answered} `
      + `bound=${bound.length} abandoned=${day.abandoned} maxRatio=${maxRatio} maxOverFree=${maxOverFree}`);
  }, 300_000);

  // ── 2 ────────────────────────────────────────────────────────────────────
  it('two answers racing for one free agent: exactly one is bound, the other gets the no-agent action', async () => {
    world = await createFloorWorld({
      campaigns: [{
        label: 'R', tenant: 't1', account: 'a1', agents: 2, contacts: 20, maxConcurrentCalls: 10,
        campaign: predictive({ predictive_min_agents: 1 }),
      }],
    });
    await setPredictiveFlag(world, 'R', true);
    world.carrier.scriptOverride = RING_UNTIL_ANSWERED;
    const seed = world.seed;
    const violations: string[] = [];
    // Two free agents at 1:1: two pooled dials, ringing.
    await predictiveRound(world, violations);
    const ringing = ringingPooled(world, 'R');
    expect(ringing.length, `seed ${seed}`).toBe(2);
    // One agent leaves for a break while both ring: one free agent for two customers.
    const [free, away] = world.agentsOf('R');
    expect(await world.goBreak(away!)).toBe('applied');

    await world.carrier.answerNow(ringing.map((c) => c.attemptId));
    expect(await world.checkInvariants()).toEqual([]);

    const rows = await attemptsOf(world.campaign('R').id);
    const winners = rows.filter((r) => r.state === 'bridged');
    const losers = rows.filter((r) => r.state === 'ended');
    expect(winners.length, `seed ${seed}`).toBe(1);
    expect(losers.length, `seed ${seed}`).toBe(1);
    expect(winners[0]!.reserved_agent_id).toBe(free!.sessionId);
    expect(winners[0]!.bridged_at).not.toBeNull();
    expect(losers[0]).toMatchObject({ outcome: 'abandoned', abandon_reason: 'no_agent_available', reserved_agent_id: null, bridged_at: null });
    expect(losers[0]!.answered_at).not.toBeNull();
    // The no-agent action: the campaign's clip, then the hangup, `abandoned`.
    expect(world.carrier.clips).toEqual([
      { attemptId: losers[0]!.id, clipHash: expect.stringMatching(/^clip-/), outcome: 'abandoned', answered: true },
    ]);
    const live = await world.runtime.agents.get(free!.sessionId);
    expect(live).toMatchObject({ state: 'on_call', attemptId: winners[0]!.id });
    expect((await world.runtime.agents.get(away!.sessionId))?.state).toBe('break');
    // The brake hears of the customer who found nobody (PD8's waiting customer), once.
    expect(world.runtime.dialer.takeNoAgentAnswers(world.campaign('R').id)).toBe(1);
    // The losing customer goes back for a retry; the winner's call ends normally.
    expect(losers[0]!.contact_state).toBe('pending');
    await world.carrier.endNow(winners[0]!.id);
    expect(await world.checkInvariants()).toEqual([]);
    expect((await world.runtime.agents.get(free!.sessionId))?.state).not.toBe('on_call');
  }, 60_000);

  // ── 3 ────────────────────────────────────────────────────────────────────
  it('the picked agent\'s station closes between the answer and the bind: released, the customer gets the clip, abandoned', async () => {
    world = await createFloorWorld({
      campaigns: [{
        label: 'S', tenant: 't1', account: 'a1', agents: 1, contacts: 10, maxConcurrentCalls: 10,
        campaign: predictive({ predictive_min_agents: 1 }),
      }],
    });
    await setPredictiveFlag(world, 'S', true);
    world.carrier.scriptOverride = RING_UNTIL_ANSWERED;
    const seed = world.seed;
    const violations: string[] = [];
    await predictiveRound(world, violations);
    const [call] = ringingPooled(world, 'S');
    expect(call, `seed ${seed}`).toBeDefined();
    const [agent] = world.agentsOf('S');
    // The socket closes while the pick is in its Redis round trip: the script reserves the agent,
    // and the bind then finds no open socket.
    world.carrier.afterPooledAnswer = () => agent!.socket.close();
    await world.carrier.answerNow([call!.attemptId]);
    world.carrier.afterPooledAnswer = null;

    const [row] = await attemptsOf(world.campaign('S').id);
    expect(row, `seed ${seed}`).toMatchObject({
      state: 'ended', outcome: 'abandoned', abandon_reason: 'station_lost', reserved_agent_id: null, bridged_at: null,
    });
    expect(world.carrier.clips).toEqual([
      { attemptId: call!.attemptId, clipHash: expect.stringMatching(/^clip-/), outcome: 'abandoned', answered: true },
    ]);
    // Not left reserved: released back (their station is still registered here until its close
    // handler runs), never holding the attempt.
    const st = await world.runtime.agents.get(agent!.sessionId);
    expect(st?.state, `seed ${seed}`).toBe('available');
    expect(st?.attemptId ?? null).toBeNull();
    // The station's own close handlers then run: offline, nothing held.
    await world.dropStation(agent!);
    expect(await world.checkInvariants()).toEqual([]);
    expect(['offline', undefined]).toContain((await world.runtime.agents.get(agent!.sessionId))?.state);
  }, 60_000);

  // ── 4 ────────────────────────────────────────────────────────────────────
  describe('surplus ringing calls when agents fill up', () => {
    /**
     * Twelve agents, every dial ringing until answered: the ratio climbs to its ceiling (2) and 24
     * calls ring. Then the eight placed last are answered (eight agents on calls that go on): 4 free, 16 ringing,
     * against an allowance of FLOOR(2 × (4 + 1)) = 10.
     */
    async function fillUp(provider: string) {
      world = await createFloorWorld({
        campaigns: [{
          label: 'C', tenant: 't1', account: 'a1', agents: 12, contacts: 200, maxConcurrentCalls: 100,
          campaign: predictive({ telephony_provider: provider }),
        }],
      });
      await setPredictiveFlag(world, 'C', true);
      world.carrier.scriptOverride = RING_UNTIL_ANSWERED;
      const violations: string[] = [];
      for (let i = 0; i < 14; i++) await predictiveRound(world, violations);
      expect(world.brakeSample('C')?.ratio, `seed ${world.seed}`).toBe(2);
      const ringing = ringingPooled(world, 'C');
      expect(ringing.length, `seed ${world.seed}`).toBe(24);
      // The most recently placed eight: the ones a cancel takes first were it to take answered calls.
      await world.carrier.answerNow(ringing.slice(-8).map((c) => c.attemptId));
      expect(await world.checkInvariants()).toEqual([]);
      expect((await agentsIn(world, 'C', 'on_call')).length).toBe(8);
      expect(ringingPooled(world, 'C').length).toBe(16);
    }

    it('cancels the ringing calls over the allowance after the hold: canceled, contacts back pending and uncharged', async () => {
      await fillUp('plivo');
      const seed = world.seed;
      const c = world.campaign('C');
      const before = await attemptsOf(c.id);
      // The first tick over the allowance only starts the hold's clock.
      await world.runtime.pacing.tickOnce(c.id);
      await world.carrier.endBarrier();
      expect(world.carrier.forcedEnds, `seed ${seed}`).toEqual([]);
      expect(ringingPooled(world, 'C').length).toBe(16);
      // Over the allowance for the hold: everything over it is hung up.
      world.clock.advance(SURPLUS_CANCEL_HOLD_MS);
      await world.runtime.pacing.tickOnce(c.id);
      await world.carrier.endBarrier();
      expect(await world.checkInvariants()).toEqual([]);

      expect(world.carrier.forcedEnds.length, `seed ${seed}`).toBe(6);
      // Never an answered call: every hangup was of a call still ringing, and pooled.
      for (const f of world.carrier.forcedEnds) expect(f).toMatchObject({ outcome: 'canceled', answered: false, pooled: true });
      expect(ringingPooled(world, 'C').length).toBe(10);
      expect((await agentsIn(world, 'C', 'on_call')).length).toBe(8);
      const after = await attemptsOf(c.id);
      // No new dial: ratio × free is under what rings.
      expect(after.length).toBe(before.length);
      const cancelled = after.filter((r) => r.outcome === 'canceled');
      expect(cancelled.map((r) => r.id).sort()).toEqual(world.carrier.forcedEnds.map((f) => f.attemptId).sort());
      for (const r of cancelled) {
        expect(r, `seed ${seed}`).toMatchObject({
          state: 'ended', reserved_agent_id: null, answered_at: null, contact_state: 'pending', attempt_count: 0, our_fault_attempts: 0,
        });
      }
      // The answered calls are untouched.
      expect(after.filter((r) => r.state === 'bridged').length).toBe(8);
    }, 120_000);

    it('cancels nothing on a carrier that cannot cancel ringing: the campaign dials 1:1 there, and says why', async () => {
      await fillUp('plivo');
      const seed = world.seed;
      const c = world.campaign('C');
      // The campaign's carrier changes to one without `cancelsRinging` (VoiceLink).
      await db().query(`UPDATE agency_campaigns SET telephony_provider = 'voicelink' WHERE id = $1`, [c.id]);
      const dialsBefore = world.carrier.dials.length;
      await world.runtime.pacing.tickOnce(c.id);
      world.clock.advance(SURPLUS_CANCEL_HOLD_MS * 5);
      await world.runtime.pacing.tickOnce(c.id);
      await world.carrier.endBarrier();
      expect(await world.checkInvariants()).toEqual([]);
      expect(world.carrier.forcedEnds, `seed ${seed}`).toEqual([]);
      expect(ringingPooled(world, 'C').length).toBe(16);
      expect(world.brakeSample('C')?.oneToOneReason).toBe('carrier_not_capable');
      expect(await healthOneToOne(world, 'C')).toBe('carrier_not_capable');
      // 1:1 by power, but with 16 pooled calls still ringing every free agent is held for their
      // answers (PR31): power places nothing yet, and the four stay `available` for the pick.
      expect(world.carrier.dials.length - dialsBefore, `seed ${seed}`).toBe(0);
      expect((await agentsIn(world, 'C', 'available')).length).toBe(4);
      // Once the pooled calls have rung out, power dials one reserved agent per call.
      for (const call of ringingPooled(world, 'C')) await world.carrier.endNow(call.attemptId, 'no-answer');
      await world.carrier.endBarrier();
      await world.runtime.pacing.tickOnce(c.id);
      await world.carrier.endBarrier();
      expect(await world.checkInvariants()).toEqual([]);
      const placed = world.carrier.dials.slice(dialsBefore);
      expect(placed.length, `seed ${seed}`).toBe(4);
      for (const d of placed) expect(d.pooled).toBe(false);
      expect((await agentsIn(world, 'C', 'available')).length).toBe(0);
    }, 120_000);
  });

  // ── 5 ────────────────────────────────────────────────────────────────────
  it('the brake trips to 1:1 when the day passes the target after 50 answers, and recovers once it is back under', async () => {
    world = await createFloorWorld({
      campaigns: [{
        label: 'B', tenant: 't1', account: 'a1', agents: 12, contacts: 2_500, maxConcurrentCalls: 100,
        // Every dial answered: the ratio's climb soon brings two answers for one free agent.
        campaign: predictive({ predictive_ceiling: 3 }), mix: { connected_long: 1 },
      }],
    });
    await setPredictiveFlag(world, 'B', true);
    const seed = world.seed;
    const b = world.campaign('B');
    const violations: string[] = [];
    // Null until the first tick starts the campaign's brake.
    const brake = () => world.runtime.pacing.predictive!.brakeOf(b.id) ?? { heldAtOne: false, reason: 'start' };
    const counts = async () => (await agencyPredictiveBrakeRepository.counts([{ id: b.id, timezone: 'UTC' }])).get(b.id)!.today;

    let rounds = 0;
    while (!brake().heldAtOne) {
      if (++rounds > 300) throw new Error(`[seed ${seed}] the brake never tripped: ${JSON.stringify(await counts())}`);
      await predictiveRound(world, violations);
    }
    const atTrip = await counts();
    expect(atTrip.answered, `seed ${seed}`).toBeGreaterThanOrEqual(50);
    expect(atTrip.abandoned * 100, `seed ${seed}: ${JSON.stringify(atTrip)}`).toBeGreaterThan(2 * atTrip.answered);
    expect(world.brakeSample('B')?.ratio).toBe(1);
    expect(brake().reason).toBe('day_rate_over_target');

    // From here every answer reaches an agent: short calls, and at 1:1 nobody is over-dialled.
    world.carrier.mixByCampaign.set(b.id, { connected_short: 1 });
    const abandonedAtTrip = (await abandonment(b.id)).abandoned;
    // Calls placed above 1:1 before the trip still ring; their answers may yet find nobody.
    const ringingAtTrip = ringingPooled(world, 'B').length;
    let held = 0;
    while (brake().heldAtOne) {
      if (++held > 400) throw new Error(`[seed ${seed}] the brake never recovered: ${JSON.stringify(await counts())}`);
      const r = await predictiveRound(world, violations);
      // Held at 1:1: never more ringing than free agents.
      const s = r.campaigns['B']!;
      expect(s.attemptsCreated, `seed ${seed}, round ${r.round}`).toBeLessThanOrEqual(s.availableBefore);
    }
    const atRecovery = await counts();
    expect(atRecovery.abandoned * 100, `seed ${seed}: ${JSON.stringify(atRecovery)}`).toBeLessThanOrEqual(2 * atRecovery.answered);
    // Nothing dialled at 1:1 was abandoned: only calls already ringing at the trip could be.
    expect((await abandonment(b.id)).abandoned, `seed ${seed}`).toBeLessThanOrEqual(abandonedAtTrip + ringingAtTrip);
    expect(brake().reason).toBe('day_rate_recovered');
    // Every answer of the run, the over-dialled ones included, bound once or abandoned with a reason.
    expect(answeredViolations(await attemptsOf(b.id), seed)).toEqual([]);
    // And it climbs again from 1.
    for (let i = 0; i < 4; i++) await predictiveRound(world, violations);
    expect(world.brakeSample('B')!.ratio, `seed ${seed}`).toBeGreaterThan(1);
    note(`[floor-predictive 5] seed=${seed} trippedAfter=${rounds} at=${JSON.stringify(atTrip)} heldFor=${held} recoveredAt=${JSON.stringify(atRecovery)}`);
  }, 300_000);

  // ── 6 ────────────────────────────────────────────────────────────────────
  it('PD9: under the minimum agents it dials by power (an agent reserved before each dial), and rings first again above it', async () => {
    world = await createFloorWorld({
      campaigns: [{
        label: 'M', tenant: 't1', account: 'a1', agents: 12, contacts: 400, maxConcurrentCalls: 100,
        campaign: predictive(), mix: LOW_ANSWER,
      }],
    });
    await setPredictiveFlag(world, 'M', true);
    const seed = world.seed;
    const violations: string[] = [];
    for (let i = 0; i < 4; i++) await predictiveRound(world, violations);
    expect(dialsOf(world, 'M').every((d) => d.pooled), `seed ${seed}`).toBe(true);
    expect(world.brakeSample('M')?.oneToOneReason).toBeNull();

    // Three free agents go on a break: 9 on the campaign, under the minimum of 10.
    const free = await agentsIn(world, 'M', 'available');
    expect(free.length, `seed ${seed}`).toBeGreaterThanOrEqual(3);
    const away = free.slice(0, 3);
    for (const a of away) expect(await world.goBreak(a)).toBe('applied');
    const from = world.carrier.dials.length;
    for (let i = 0; i < 4; i++) {
      const r = await predictiveRound(world, violations);
      expect(world.brakeSample('M')?.oneToOneReason, `seed ${seed}, round ${r.round}`).toBe('agents_below_minimum');
      expect(world.brakeSample('M')?.ratio).toBe(1);
    }
    expect(await healthOneToOne(world, 'M')).toBe('agents_below_minimum');
    const byPower = dialsOf(world, 'M', from);
    expect(byPower.length, `seed ${seed}`).toBeGreaterThan(0);
    // An agent reserved before each dial: the carrier was told the agent at the dial, and the row
    // named them from its insert.
    for (const d of byPower) {
      expect(d.pooled, `seed ${seed}`).toBe(false);
      expect(d.sessionId).not.toBe('');
    }
    const rowsByPower = (await attemptsOf(world.campaign('M').id)).filter((r) => byPower.some((d) => d.attemptId === r.id));
    for (const r of rowsByPower) expect(r.reserved_agent_id, `seed ${seed}`).not.toBeNull();

    // Back from the break: 12 again, ring first.
    for (const a of away) expect(await world.goAvailable(a)).toBe(true);
    const back = world.carrier.dials.length;
    for (let i = 0; i < 4; i++) await predictiveRound(world, violations);
    expect(world.brakeSample('M')?.oneToOneReason).toBeNull();
    expect(await healthOneToOne(world, 'M')).toBeNull();
    const rangFirst = dialsOf(world, 'M', back);
    expect(rangFirst.length, `seed ${seed}`).toBeGreaterThan(0);
    expect(rangFirst.every((d) => d.pooled), `seed ${seed}`).toBe(true);

    await world.runUntilDrained({ maxRounds: 600, onRound: async () => { violations.push(...await world.checkInvariants()); } });
    expect(violations).toEqual([]);
    const audit = await world.finalAudit();
    expect(audit, audit.slice(0, 20).join('\n')).toEqual([]);
  }, 300_000);

  // ── 7 ────────────────────────────────────────────────────────────────────
  describe('PD10: where it cannot ring first it dials 1:1, keeps its mode and is not paused', () => {
    async function ringingFloor(label: string) {
      world = await createFloorWorld({
        campaigns: [{
          label, tenant: 't1', account: 'a1', agents: 12, contacts: 200, maxConcurrentCalls: 100,
          campaign: predictive(), mix: LOW_ANSWER,
        }],
      });
      await setPredictiveFlag(world, label, true);
    }

    async function onePerAgentFromHere(label: string, reason: string, mediaWorkers = 0) {
      const seed = world.seed;
      const violations: string[] = [];
      const from = world.carrier.dials.length;
      for (let i = 0; i < 4; i++) {
        await predictiveRound(world, violations);
        expect(world.brakeSample(label)?.oneToOneReason, `seed ${seed}`).toBe(reason);
      }
      expect(await healthOneToOne(world, label, mediaWorkers)).toBe(reason);
      const placed = dialsOf(world, label, from);
      expect(placed.length, `seed ${seed}`).toBeGreaterThan(0);
      for (const d of placed) expect(d.pooled, `seed ${seed}`).toBe(false);
      // Mode kept, never paused.
      const row = await agencyCampaignRepository.findById(world.campaign(label).id);
      expect(row).toMatchObject({ status: 'running', dialling_mode: 'predictive' });
      // The pooled calls placed before still finish normally.
      await world.runUntilDrained({ maxRounds: 600, onRound: async () => { violations.push(...await world.checkInvariants()); } });
      expect(violations).toEqual([]);
      const audit = await world.finalAudit();
      expect(audit, audit.slice(0, 20).join('\n')).toEqual([]);
      expect(await world.status(label)).toBe('completed');
    }

    it('the flag turned off after it started: flag_off', async () => {
      await ringingFloor('F');
      const violations: string[] = [];
      for (let i = 0; i < 4; i++) await predictiveRound(world, violations);
      expect(ringingPooled(world, 'F').length, `seed ${world.seed}`).toBeGreaterThan(0);
      await setPredictiveFlag(world, 'F', false);
      await onePerAgentFromHere('F', 'flag_off');
    }, 300_000);

    it('the carrier no longer declares cancelsRinging: carrier_not_capable', async () => {
      await ringingFloor('K');
      const violations: string[] = [];
      for (let i = 0; i < 4; i++) await predictiveRound(world, violations);
      expect(ringingPooled(world, 'K').length, `seed ${world.seed}`).toBeGreaterThan(0);
      await db().query(`UPDATE agency_campaigns SET telephony_provider = 'voicelink' WHERE id = $1`, [world.campaign('K').id]);
      await onePerAgentFromHere('K', 'carrier_not_capable');
    }, 300_000);

    it('media workers on (the runtime built as the wiring builds it with MEDIA_WORKERS=1): media_workers', async () => {
      cfg.config.processes.mediaWorkers = 1;
      await ringingFloor('W');
      await onePerAgentFromHere('W', 'media_workers', 1);
      expect(dialsOf(world, 'W').some((d) => d.pooled)).toBe(false);
    }, 300_000);
  });

  // ── 8 ────────────────────────────────────────────────────────────────────
  it('MC4 and the split: a predictive and a power campaign of one account sharing numbers, the account limit binding', async () => {
    const LIMIT = 12;
    const shared = (i: number) => `+9198100${String(i).padStart(5, '0')}`;
    world = await createFloorWorld({
      scheduled: true,
      campaigns: [
        {
          label: 'P', tenant: 't1', account: 'm1', agents: 12, contacts: 240, maxConcurrentCalls: LIMIT,
          campaign: predictive(), mix: LOW_ANSWER,
          phoneFor: (i) => (i < 160 ? shared(i) : `+9198200${String(i).padStart(5, '0')}`),
        },
        {
          label: 'W', tenant: 't1', account: 'm1', agents: 6, contacts: 200, maxConcurrentCalls: LIMIT, mix: LOW_ANSWER,
          phoneFor: (i) => (i < 160 ? shared(i) : `+9198300${String(i).padStart(5, '0')}`),
        },
      ],
    });
    // The split waits for both reports (as `multi-campaign-share` does): a slow read on a loaded
    // runner must not turn into a lone split.
    (world.runtime.pacing as unknown as { shareWaitMs: number }).shareWaitMs = 10_000;
    await setPredictiveFlag(world, 'P', true);
    const seed = world.seed;
    const p = world.campaign('P');
    const violations: string[] = [];
    const starved: string[] = [];
    let wDialRounds = 0;
    let maxRatio = 1;
    await world.runUntilDrained({
      maxRounds: 800,
      onRound: async (r) => {
        const tag = `[seed ${seed}, round ${r.round}]`;
        violations.push(...await world.checkInvariants());
        violations.push(...await numbersLiveTwice(p.tenantId, p.accountId, tag));
        const ps = r.campaigns['P']!;
        const ws = r.campaigns['W']!;
        const { rows: [acc] } = await db().query<{ n: number }>(
          `SELECT count(*)::int AS n FROM agency_call_attempts WHERE tenant_id = $1 AND account_id = $2 AND state <> 'ended'`,
          [p.tenantId, p.accountId]);
        if (acc!.n > LIMIT) violations.push(`${tag} ${acc!.n} live calls on the account, over its limit ${LIMIT}`);
        if (ws.attemptsCreated > 0) wDialRounds++;
        // MC1: a free slot goes to the campaign with fewer live calls that can use it. With power
        // behind, free agents, contacts due and headroom on the account, power is never left out.
        const headroom = LIMIT - ps.liveBefore - ws.liveBefore;
        if (ws.status === 'running' && ws.liveBefore < ps.liveBefore && headroom > 0
          && ws.availableBefore > 0 && ws.claimableBefore > ws.liveBefore + ps.liveBefore && ws.attemptsCreated === 0) {
          starved.push(`${tag} power placed nothing with ${ws.liveBefore} live against ${ps.liveBefore}, headroom ${headroom}, `
            + `${ws.availableBefore} free, ${ws.claimableBefore} due`);
        }
        await world.brakeCadence();
        maxRatio = Math.max(maxRatio, world.brakeSample('P')?.ratio ?? 1);
        if (violations.length > 0) throw new Error(violations.slice(0, 10).join('\n'));
      },
    });
    expect(violations).toEqual([]);
    expect(starved, starved.slice(0, 10).join('\n')).toEqual([]);
    const audit = await world.finalAudit();
    expect(audit, audit.slice(0, 20).join('\n')).toEqual([]);
    // The predictive campaign rang first, the power one reserved before every dial.
    expect(dialsOf(world, 'P').every((d) => d.pooled), `seed ${seed}`).toBe(true);
    expect(dialsOf(world, 'W').some((d) => d.pooled), `seed ${seed}`).toBe(false);
    expect(maxRatio, `seed ${seed}`).toBeGreaterThan(1);
    expect(wDialRounds, `seed ${seed}`).toBeGreaterThan(5);
    note(`[floor-predictive 8] seed=${seed} pDials=${dialsOf(world, 'P').length} wDials=${dialsOf(world, 'W').length} `
      + `wDialRounds=${wDialRounds} maxRatio=${maxRatio}`);
  }, 300_000);
});
