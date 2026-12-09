import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AgencyCampaignStats, AgencyPredictiveStats } from '@magick-agency/contracts/agency';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';

/*
 * The campaign stats' `predictive` block (`AgencyPredictiveStats`, docs/insights.md "Predictive
 * dialling") through the real stats route on real Postgres: each of today's figures, the day cut in
 * the campaign's zone as the brake cuts it (PR19) and equal to the brake's own counts, a power
 * campaign with none, nulls where nothing can be measured yet, the stall's evidence, and the ratio
 * from a real brake (`PredictivePacingState`) of the process that leads the campaign, null where it
 * does not. The harness is `predictive-health-stall.test.ts`'s.
 */

vi.mock('@magick-agency/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../src/audit/audit-logger.js', () => ({
  auditLogger: { log: vi.fn() },
}));

const { flags } = vi.hoisted(() => ({
  flags: { isEnabled: vi.fn(), predictive: true },
}));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: {
    agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean' },
    agency_predictive_enabled: { key: 'agency_predictive_enabled', type: 'boolean' },
  },
}));

const { agencyCampaignRoutes } = await import('../../../src/api/routes/agency-campaigns.routes.js');
type AgencyCampaignRouteDeps = import('../../../src/api/routes/agency-campaigns.routes.js').AgencyCampaignRouteDeps;
const { PredictivePacingState } = await import('../../../src/agency/pacing/predictive-pacing-state.js');
const { agencyPredictiveBrakeRepository } = await import('../../../src/db/repositories/agency/predictive-brake.repository.js');

const TENANT = DEFAULTS.tenantId;
const ACCOUNT = DEFAULTS.accountId;
const headers = { 'x-mgkvc-tenant': TENANT, 'x-mgkvc-account': ACCOUNT };

/** The brake the route reads (`deps.runtime.predictive`); each test sets what it leads. */
let brake: { ratioNow(campaignId: string): number | null; holdReasonNow?(campaignId: string): 'day_over_target' | 'burst' | null } | undefined;

function statsDeps(): AgencyCampaignRouteDeps {
  return {
    runtime: {
      dnc: { appliedVersion: async () => 7 },
      stations: {
        connectedBySession: async (ids: readonly string[]) => new Map(ids.map((id) => [id, true])),
        inboundCapabilityBySession: (ids: readonly string[]) => new Map(ids.map((id) => [id, true])),
      },
      // Read per request, so a test can swap the brake after the app is built.
      predictive: {
        ratioNow: (id: string) => (brake ? brake.ratioNow(id) : null),
        holdReasonNow: (id: string) => brake?.holdReasonNow?.(id) ?? null,
      },
    },
    callManager: { accountConcurrencyGuard: { getDistributedAccountCount: async () => ({ status: 'available', count: 1 }) } },
    statsCacheMs: 0,
  } as AgencyCampaignRouteDeps;
}

let app: FastifyInstance;

async function stats(campaignId: string): Promise<AgencyCampaignStats> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/agency-campaigns/${campaignId}/stats`, headers });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function predictive(campaignId: string): Promise<AgencyPredictiveStats> {
  const block = (await stats(campaignId)).predictive;
  expect(block).toBeTruthy();
  return block!;
}

const PREDICTIVE = {
  status: 'running', dialling_mode: 'predictive', assignment_mode: 'pool', telephony_provider: 'plivo',
  predictive_min_agents: 2, predictive_ceiling: 2.5, predictive_target_abandoned_pct: 2, abandonment_ceiling_pct: 3,
};

/** Midnight today in `zone`, cut as the brake's statement cuts it. */
async function dayStart(zone: string): Promise<Date> {
  const { rows } = await getTestPool().query<{ start: Date }>(
    `SELECT date_trunc('day', now() AT TIME ZONE $1::text) AT TIME ZONE $1::text AS start`, [zone]);
  return rows[0]!.start;
}

const sec = (n: number) => n * 1000;

/** One attempt on a contact of its own (one live attempt per contact). */
async function attempt(campaignId: string, row: Record<string, unknown>) {
  const contact = await insertAgencyContact(campaignId);
  return insertAgencyAttempt(campaignId, contact.id as string, { bridge_grace_ms: 3000, ...row });
}

/** An answered call: ended, joined to an agent after `waitMs` unless `bridged` is false. */
function answered(at: Date, opts: { waitMs?: number; pooled?: boolean; outcome?: string; reason?: string | null; live?: boolean } = {}) {
  const bridged = opts.waitMs === undefined ? null : new Date(at.getTime() + opts.waitMs);
  return {
    created_at: new Date(at.getTime() - sec(20)),
    dialed_at: new Date(at.getTime() - sec(15)),
    answered_at: at,
    bridged_at: bridged,
    state: opts.live ? 'bridged' : 'ended',
    ended_at: opts.live ? null : new Date(at.getTime() + sec(30)),
    outcome: opts.live ? null : (opts.outcome ?? (bridged ? 'connected' : 'abandoned')),
    abandon_reason: opts.reason ?? null,
    pooled: opts.pooled ?? true,
  };
}

/** A dial that rang out or was cancelled, placed at `at`. */
function rang(at: Date, opts: { pooled?: boolean; surplus?: boolean } = {}) {
  return {
    created_at: new Date(at.getTime() - sec(1)), dialed_at: at, state: 'ended', ended_at: new Date(at.getTime() + sec(20)),
    outcome: opts.surplus ? 'canceled' : 'no_answer', pooled: opts.pooled ?? true, surplus_cancelled: opts.surplus ?? false,
  };
}

/** `percentile_cont` over `values` (sorted copy), as Postgres computes it. */
function percentileCont(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const pos = p * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

describe('the campaign stats\' predictive block (integration)', () => {
  beforeEach(async () => {
    await truncateAll();
    flags.predictive = true;
    flags.isEnabled.mockReset();
    flags.isEnabled.mockImplementation(async (flag: { key: string }) =>
      flag.key === 'agency_predictive_enabled' ? flags.predictive : true);
    brake = undefined;
    app = Fastify({ logger: false });
    await app.register(async (scope) => agencyCampaignRoutes(scope, statsDeps()), { prefix: '/api/v1/agency-campaigns' });
    await app.ready();
  });
  afterEach(async () => { await app?.close(); });
  afterAll(closeTestPool);

  it('is null for a power campaign, and reads nothing predictive for it', async () => {
    const campaign = await insertAgencyCampaign({ status: 'running' });
    const contact = await insertAgencyContact(campaign.id as string);
    await insertAgencyAttempt(campaign.id as string, contact.id as string, answered(new Date(Date.now() - sec(60)), { waitMs: 300, pooled: false }));
    const body = await stats(campaign.id as string);
    expect(body).toHaveProperty('predictive', null);
  });

  it('counts each of today\'s figures, the rate and the wait, and agrees with the brake\'s own counts', async () => {
    const campaign = await insertAgencyCampaign({ ...PREDICTIVE, default_timezone: 'UTC' });
    const id = campaign.id as string;
    const start = await dayStart('UTC');
    const now = Date.now();
    // Today, spread over the last few minutes (never before midnight, however early the run).
    const t = (i: number) => new Date(Math.max(start.getTime() + sec(60), now - sec(300)) + i * 100);

    const waits: number[] = [];
    let i = 0;
    // 40 ring-first calls joined to an agent, waits 50 ms apart; the last still in conversation.
    for (let k = 0; k < 40; k++) {
      const wait = 200 + k * 50;
      waits.push(wait);
      await attempt(id, answered(t(i++), { waitMs: wait, live: k === 39 }));
    }
    // 3 answered with nobody free, 2 lost at the picked agent's station: 5 abandoned, 3 of them no agent.
    for (let k = 0; k < 3; k++) await attempt(id, answered(t(i++), { reason: 'no_agent_available' }));
    for (let k = 0; k < 2; k++) await attempt(id, answered(t(i++), { reason: 'station_lost' }));
    // 15 power calls (an agent reserved before the dial): answered, never ring first.
    for (let k = 0; k < 15; k++) await attempt(id, answered(t(i++), { waitMs: 100, pooled: false }));
    // One joined after its grace: abandoned by the predicate, though an agent took it.
    await attempt(id, answered(t(i++), { waitMs: 4000, outcome: 'connected' }));
    waits.push(4000);
    // Ring-first dials that rang out (10) or were cancelled as surplus (4); one power dial that rang out.
    for (let k = 0; k < 10; k++) await attempt(id, rang(t(i++)));
    for (let k = 0; k < 4; k++) await attempt(id, rang(t(i++), { surplus: true }));
    await attempt(id, rang(t(i++), { pooled: false }));
    // Yesterday (in the campaign's zone): none of these is today's.
    const y = new Date(start.getTime() - sec(3600));
    await attempt(id, answered(y, { reason: 'no_agent_available' }));
    await attempt(id, answered(y, { waitMs: 700 }));
    await attempt(id, rang(y, { surplus: true }));

    const block = await predictive(id);
    const today = block.today!;
    expect(today).toMatchObject({
      timezone: 'UTC',
      day_started_at: start.toISOString(),
      answered: 61,
      abandoned: 6,
      judged_from_answered: 50,
      no_agent_abandoned: 3,
      rings_cancelled: 4,
      // 40 joined + 5 abandoned + 1 late + 10 rang out + 4 cancelled.
      pooled_dials: 60,
      pooled_bound: 41,
    });
    expect(today.abandoned_pct).toBeCloseTo((6 / 61) * 100, 10);
    expect(today.answer_to_agent_ms).toEqual({
      p50: Math.round(percentileCont(waits, 0.5)),
      p90: Math.round(percentileCont(waits, 0.9)),
    });

    // The brake reads the same day: its answered and abandoned are these.
    const brakeCounts = await agencyPredictiveBrakeRepository.counts([{ id, timezone: 'UTC' }]);
    expect(brakeCounts.get(id)!.today).toEqual({ answered: today.answered, abandoned: today.abandoned });

    // The campaign's own figures are unchanged by any of it: a cancelled ring is a placed dial (PR21).
    const body = await stats(id);
    expect(body.first_dials_placed).toBe(61 + 10 + 4 + 1 + 3);
  });

  it('has nulls, not zeros, where nothing can be measured yet; withholds the rate under 50 answered', async () => {
    const campaign = await insertAgencyCampaign({ ...PREDICTIVE, default_timezone: 'UTC' });
    const id = campaign.id as string;
    await insertAgentSession(id, { state: 'available' });
    await insertAgentSession(id, { state: 'break' });

    const empty = await predictive(id);
    expect(empty).toMatchObject({
      ratio: null, ceiling: 2.5, target_abandoned_pct: 2, min_agents: 2, agents_on_campaign: 1,
      one_to_one_reason: 'agents_below_minimum',
    });
    expect(empty.today).toMatchObject({
      answered: 0, abandoned: 0, abandoned_pct: null, no_agent_abandoned: 0, rings_cancelled: 0,
      pooled_dials: 0, pooled_bound: 0, answer_to_agent_ms: null,
    });

    // 49 answered with 10 abandoned: still not judged.
    const at = new Date(Date.now() - sec(120));
    for (let k = 0; k < 39; k++) await attempt(id, answered(at, { waitMs: 300 }));
    for (let k = 0; k < 10; k++) await attempt(id, answered(at, { reason: 'no_agent_available' }));
    const under = (await predictive(id)).today!;
    expect(under).toMatchObject({ answered: 49, abandoned: 10, abandoned_pct: null });
    await attempt(id, answered(at, { waitMs: 300 }));
    expect((await predictive(id)).today!.abandoned_pct).toBe(20);
  });

  it('cuts today at midnight in the campaign\'s zone, the brake\'s day; an unusable zone in UTC', async () => {
    const zones = ['Asia/Kolkata', 'America/New_York'];
    for (const zone of zones) {
      const campaign = await insertAgencyCampaign({ ...PREDICTIVE, default_timezone: zone });
      const id = campaign.id as string;
      const start = await dayStart(zone);
      // Answered a second before midnight: yesterday's. Placed before midnight and answered after:
      // today's (the read's range runs from an hour before the day, by when the row was created).
      await attempt(id, { ...answered(new Date(start.getTime() - sec(1)), { reason: 'no_agent_available' }) });
      await attempt(id, { ...answered(new Date(start.getTime() + sec(1)), { reason: 'no_agent_available' }), created_at: new Date(start.getTime() - sec(40)) });
      // A ring cancelled a second before midnight, and one a second after.
      await attempt(id, rang(new Date(start.getTime() - sec(1)), { surplus: true }));
      await attempt(id, rang(new Date(start.getTime() + sec(1)), { surplus: true }));

      const today = (await predictive(id)).today!;
      expect(today, zone).toMatchObject({
        timezone: zone, day_started_at: start.toISOString(),
        // Dials by when they were placed: the call answered after midnight was dialled before it.
        answered: 1, abandoned: 1, no_agent_abandoned: 1, rings_cancelled: 1, pooled_dials: 1,
      });
      const brakeToday = (await agencyPredictiveBrakeRepository.counts([{ id, timezone: zone }])).get(id)!.today;
      expect(brakeToday, zone).toEqual({ answered: 1, abandoned: 1 });
    }

    const odd = await insertAgencyCampaign({ ...PREDICTIVE, default_timezone: 'Not/AZone' });
    const today = (await predictive(odd.id as string)).today!;
    expect(today.timezone).toBe('UTC');
    expect(today.day_started_at).toBe((await dayStart('UTC')).toISOString());
  });

  it('reports the ratio of the brake of the process that leads the campaign; null where none leads it or it is not running', async () => {
    const campaign = await insertAgencyCampaign({ ...PREDICTIVE });
    const id = campaign.id as string;
    for (let k = 0; k < 3; k++) await insertAgentSession(id, { state: 'available' });

    // Not led here: no brake tracks it.
    let clock = 0;
    const state = new PredictivePacingState({ now: () => clock, counts: async () => new Map(), takeWaiting: () => 0 });
    brake = state;
    expect((await predictive(id)).ratio).toBeNull();

    // Led: the brake climbs from 1:1 with free agents and nobody waiting (PD8).
    const { rows: [row] } = await getTestPool().query('SELECT * FROM agency_campaigns WHERE id = $1', [id]);
    state.track(row);
    expect((await predictive(id)).ratio).toBe(1);
    for (let k = 1; k <= 4; k++) {
      state.observe(id, { oneToOne: null, freeAgents: 3, agents: 3 });
      clock = k * 15_000;
      await state.cadence();
    }
    const climbed = state.ratioNow(id)!;
    expect(climbed).toBeGreaterThan(1);
    const block = await predictive(id);
    expect(block.ratio).toBe(climbed);
    expect(block.one_to_one_reason).toBeNull();

    // A 1:1 path is published at 1 (PD10).
    state.observe(id, { oneToOne: 'flag_off', freeAgents: 3, agents: 3 });
    expect((await predictive(id)).ratio).toBe(1);

    // Paused: no ratio, and no 1:1 reason, whatever a stale brake says.
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'paused' WHERE id = $1`, [id]);
    expect(await predictive(id)).toMatchObject({ ratio: null, one_to_one_reason: null });
  });

  it('says when the brake itself holds the campaign back: the day over its target; null when not led or not running', async () => {
    const campaign = await insertAgencyCampaign({ ...PREDICTIVE });
    const id = campaign.id as string;
    for (let k = 0; k < 3; k++) await insertAgentSession(id, { state: 'available' });
    const state = new PredictivePacingState({
      now: () => 0,
      counts: async () => new Map([[id, { today: { answered: 100, abandoned: 5 }, lastMinute: { answered: 1, abandoned: 0 } }]]),
      takeWaiting: () => 0,
    });
    brake = state;
    expect((await predictive(id)).hold_reason).toBeNull();
    const { rows: [row] } = await getTestPool().query('SELECT * FROM agency_campaigns WHERE id = $1', [id]);
    state.track(row);
    state.observe(id, { oneToOne: null, freeAgents: 3, agents: 3 });
    await state.cadence();
    expect(await predictive(id)).toMatchObject({ ratio: 1, one_to_one_reason: null, hold_reason: 'day_over_target' });
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'paused' WHERE id = $1`, [id]);
    expect((await predictive(id)).hold_reason).toBeNull();
  });

  it('carries the agents and the minimum on the stall, so the strip can name them', async () => {
    const campaign = await insertAgencyCampaign({ ...PREDICTIVE, predictive_min_agents: 10 });
    const id = campaign.id as string;
    for (const state of ['available', 'on_call', 'wrapup', 'reserved', 'break', 'available']) {
      await insertAgentSession(id, { state });
    }
    const body = await stats(id);
    expect(body.stall).toEqual({ code: 'predictive_one_to_one', reason: 'agents_below_minimum', agents_on_campaign: 5, min_agents: 10 });
    expect(body.predictive).toMatchObject({ agents_on_campaign: 5, min_agents: 10, one_to_one_reason: 'agents_below_minimum' });

    flags.predictive = false;
    expect((await stats(id)).stall).toEqual({ code: 'predictive_one_to_one', reason: 'flag_off', agents_on_campaign: 5, min_agents: 10 });
  });
});
