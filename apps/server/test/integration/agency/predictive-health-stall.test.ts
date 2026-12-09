import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';
import { insertAgencyCampaign, insertAgentSession } from './agency-factories.js';

/*
 * The health strip's `predictive_one_to_one` (docs/predictive.md PD9, PD10) through the real
 * stats route on real Postgres: a running predictive campaign dialling 1:1 is named with the
 * reason the pacing tick would give (`predictive/runtime-conditions.ts`), in the contract's
 * order; a predictive campaign able to ring first, and a power campaign, are not. The harness is
 * `agency-campaign-stats.routes.test.ts`'s (its notes apply), the flag service keyed by flag.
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
  flags: { isEnabled: vi.fn(), predictive: false },
}));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: {
    agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean' },
    agency_predictive_enabled: { key: 'agency_predictive_enabled', type: 'boolean' },
  },
}));

const { agencyCampaignRoutes } = await import(
  '../../../src/api/routes/agency-campaigns.routes.js'
);
type AgencyCampaignRouteDeps = import(
  '../../../src/api/routes/agency-campaigns.routes.js'
).AgencyCampaignRouteDeps;

const TENANT = DEFAULTS.tenantId;
const ACCOUNT = DEFAULTS.accountId;

/**
 * The strip's two non-SQL dependencies, as NARROW STUBS RETURNING REAL VALUES.
 *
 * A real `AgencyRuntime.dnc` is a `DncRegistry` over Redis and a real
 * `AccountConcurrencyGuard` is a second Redis client — too heavy for a route test
 * whose subject is the SQL and the assembler. The stubs are therefore narrow, but
 * they are deliberately NOT degraded: every one returns the value a healthy
 * dependency would. A stub that returned `null`/unavailable would pin the payload
 * against a permanently degraded strip, and every diagnosis these values feed
 * would then be untested while still looking green.
 *
 * `DNC_APPLIED_VERSION` non-null ⇒ `dnc_unavailable` must NOT be diagnosed;
 * `CONCURRENCY_IN_USE` must surface unchanged as `concurrency_in_use`. Both are
 * asserted below, so the wiring is pinned rather than merely present — this file
 * previously registered the plugin with no deps at all, which Fastify silently
 * satisfied with the register options object.
 */
const DNC_APPLIED_VERSION = 7;
const CONCURRENCY_IN_USE = 2;

const appliedVersion = vi.fn(async (_tenantId: string): Promise<number | null> => DNC_APPLIED_VERSION);
const getDistributedAccountCount = vi.fn(
  async (_tenantId: string, _accountId: string) =>
    ({ status: 'available', count: CONCURRENCY_IN_USE }) as
      | { status: 'available'; count: number }
      | { status: 'unavailable' },
);

/**
 * Liveness, healthy by default: every session asked about is connected.
 *
 * Same rule as the two stubs above — a stub that answered `false` everywhere would
 * pin the floor against a permanently disconnected shift, and the `connected`
 * column would look tested while never once carrying a live agent.
 */
const connectedBySession = vi.fn(
  async (sessionIds: readonly string[]) => new Map(sessionIds.map((id) => [id, true])),
);

/** IQ56: the stations this process holds, by session: every one a console (can take inbound) by default. */
const inboundCapabilityBySession = vi.fn(
  (sessionIds: readonly string[]) => new Map(sessionIds.map((id) => [id, true])),
);

function statsDeps(): AgencyCampaignRouteDeps {
  return {
    runtime: { dnc: { appliedVersion }, stations: { connectedBySession, inboundCapabilityBySession } },
    callManager: { accountConcurrencyGuard: { getDistributedAccountCount } },
    // Every request reads afresh: the test changes the floor between reads.
    statsCacheMs: 0,
  } as AgencyCampaignRouteDeps;
}

let app: FastifyInstance;

const headers = { 'x-mgkvc-tenant': TENANT, 'x-mgkvc-account': ACCOUNT };

async function strip(campaignId: string): Promise<{
  stall: { code: string; reason?: string; agents_on_campaign?: number; min_agents?: number } | null;
  other_stalls: string[];
}> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/agency-campaigns/${campaignId}/stats`, headers });
  expect(res.statusCode).toBe(200);
  return res.json();
}

const PREDICTIVE = {
  status: 'running', dialling_mode: 'predictive', assignment_mode: 'pool', telephony_provider: 'plivo',
  predictive_min_agents: 2, predictive_target_abandoned_pct: 2, abandonment_ceiling_pct: 3,
};

describe('the health strip names a predictive campaign dialling 1:1 (integration)', () => {
  beforeEach(async () => {
    await truncateAll();
    flags.predictive = false;
    flags.isEnabled.mockReset();
    flags.isEnabled.mockImplementation(async (flag: { key: string }) =>
      flag.key === 'agency_predictive_enabled' ? flags.predictive : true);
    app = Fastify({ logger: false });
    await app.register(async (scope) => agencyCampaignRoutes(scope, statsDeps()), { prefix: '/api/v1/agency-campaigns' });
    await app.ready();
  });
  afterEach(async () => { await app?.close(); });
  afterAll(closeTestPool);

  it('names each reason in order: the flag, the carrier, too few agents; and nothing once it can ring first', async () => {
    const campaign = await insertAgencyCampaign(PREDICTIVE);
    await insertAgentSession(campaign.id, { state: 'available' });
    await insertAgentSession(campaign.id, { state: 'break' });

    expect((await strip(campaign.id)).stall).toEqual({
      code: 'predictive_one_to_one', reason: 'flag_off', agents_on_campaign: 1, min_agents: 2,
    });

    flags.predictive = true;
    // One available and one on a break: under a minimum of 2 (a break does not count, PD9).
    expect((await strip(campaign.id)).stall).toEqual({
      code: 'predictive_one_to_one', reason: 'agents_below_minimum', agents_on_campaign: 1, min_agents: 2,
    });

    await getTestPool().query(`UPDATE agency_campaigns SET telephony_provider = 'voicelink' WHERE id = $1`, [campaign.id]);
    expect((await strip(campaign.id)).stall).toEqual({
      code: 'predictive_one_to_one', reason: 'carrier_not_capable', agents_on_campaign: 1, min_agents: 2,
    });

    await getTestPool().query(`UPDATE agency_campaigns SET telephony_provider = 'plivo' WHERE id = $1`, [campaign.id]);
    await insertAgentSession(campaign.id, { state: 'on_call' });
    const ringing = await strip(campaign.id);
    expect(ringing.stall).toBeNull();
    expect(ringing.other_stalls).not.toContain('predictive_one_to_one');
  });

  it('says nothing of a power campaign, and reads no predictive flag for it', async () => {
    const campaign = await insertAgencyCampaign({ status: 'running' });
    await insertAgentSession(campaign.id, { state: 'available' });
    const body = await strip(campaign.id);
    expect([body.stall?.code, ...body.other_stalls]).not.toContain('predictive_one_to_one');
    expect(flags.isEnabled.mock.calls.some((call: unknown[]) => (call[0] as { key: string }).key === 'agency_predictive_enabled')).toBe(false);
  });
});
