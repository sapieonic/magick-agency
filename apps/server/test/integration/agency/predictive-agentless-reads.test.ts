import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, insertAccount, insertTenant, insertUser } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';
import { insertInboundCall } from '../../helpers/call-log-seed.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const {
  agencyAttemptRepository, agencyCampaignRepository, agencyAbandonmentRepository, agencyInsightsRollupRepository,
  agencyFloorRepository, agencyCustomerHistoryRepository, campaignAttemptsStatement, rosterAttemptTotals,
} = await import('../../../src/db/repositories/agency.repository.js');
const { agentGroupedStats } = await import('../../../src/db/repositories/agency/agent-grouped-stats.js');
const { UUID_MAX } = await import('../../../src/db/repositories/agency/customer-history.repository.js');

/**
 * The reads that join an attempt to its agent's session, on one campaign that holds what a
 * predictive campaign writes (docs/predictive.md §7, "Reports and the rollup must accept an
 * abandoned call with no agent"), beside an ordinary power call:
 *
 *  - `power`: a power conversation, reserved to Ravi's session before the dial.
 *  - `abandoned`: a pooled dial answered when no agent was free (PD7): `abandoned`,
 *    `no_agent_available`, answered, never bridged, `reserved_agent_id` NULL for good.
 *  - `canceled`: a surplus pooled dial cancelled while it rang: `canceled`, no agent.
 *  - `lateBound`: a pooled dial bound at the answer to Meera, whose FIRST session in the account
 *    joined while it rang, so the attempt was created before any session of hers here. Inserted
 *    with no agent, then the agent written by an UPDATE, as the ring-first dialler writes it.
 *
 * Campaign figures count all four; per-agent figures attribute only `power` and `lateBound`, and
 * never a null agent; the lists show the agent-less rows with a null agent; My calls shows Meera
 * her late-bound call (the one read this file changed: the first-session bound in
 * `scopedAttemptConditions`). The triggers on the attempt table take the NULL agent.
 */

const T = DEFAULTS.tenantId;
const A = DEFAULTS.accountId;
const MIN = 60_000;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms);
const FROM = ago(3 * 60 * MIN);
const TO = new Date(NOW + MIN);

type Id = { id: string };
let campaign: Id;
let ravi: string;
let meera: string;
let raviSession: string;
let meeraSession: string;
const ids: Record<'power' | 'abandoned' | 'canceled' | 'lateBound', string> = { power: '', abandoned: '', canceled: '', lateBound: '' };
const phones: Record<keyof typeof ids, string> = {
  power: '+919811100001', abandoned: '+919811100002', canceled: '+919811100003', lateBound: '+919811100004',
};
let missedFromAbandoned: string;

async function attempt(key: keyof typeof ids, at: Date, over: Record<string, unknown>): Promise<string> {
  const contact = await insertAgencyContact(campaign.id, { phone_e164: phones[key], state: 'completed' }) as Id;
  const row = await insertAgencyAttempt(campaign.id, contact.id, {
    state: 'ended', created_at: at, dialed_at: at, ended_at: new Date(at.getTime() + 2 * MIN), ...over,
  }) as Id;
  ids[key] = row.id;
  return row.id;
}

beforeAll(async () => {
  await truncateAll();
  await insertTenant({ id: T });
  await insertAccount({ id: A, tenant_id: T });
  ravi = (await insertUser() as Id).id;
  meera = (await insertUser() as Id).id;
  campaign = await insertAgencyCampaign({ status: 'running', name: 'Predictive renewals' }) as Id;
  raviSession = (await insertAgentSession(campaign.id, { agent_user_id: ravi, joined_at: ago(2 * 60 * MIN) }) as Id).id;

  // An open Missed row from the abandoned customer's number, before the call: the 0028/0030
  // trigger must not close it (no conversation reached anybody).
  missedFromAbandoned = await insertInboundCall('agentless-missed', {
    tenantId: T, accountId: A, campaign: campaign.id, from: phones.abandoned, to: '+919000000001',
    arrived: ago(100 * MIN), outcome: 'abandoned_in_queue', followUp: { status: 'open', reason: 'abandoned_in_queue' },
  });

  const p = ago(60 * MIN);
  await attempt('power', p, {
    reserved_agent_id: raviSession, outcome: 'connected', answered_at: new Date(p.getTime() + 10_000),
    bridged_at: new Date(p.getTime() + 11_000),
  });
  const a = ago(50 * MIN);
  await attempt('abandoned', a, {
    reserved_agent_id: null, outcome: 'abandoned', abandon_reason: 'no_agent_available',
    answered_at: new Date(a.getTime() + 8_000), ended_at: new Date(a.getTime() + 20_000),
  });
  const c = ago(45 * MIN);
  await attempt('canceled', c, { reserved_agent_id: null, outcome: 'canceled', ended_at: new Date(c.getTime() + 6_000) });

  // Meera's dial: placed at L with no agent, her first session joins 20 s later while it rings,
  // the customer answers at L + 25 s and she is written onto it at the join.
  const l = ago(40 * MIN);
  await attempt('lateBound', l, { reserved_agent_id: null, state: 'ringing', ended_at: null });
  meeraSession = (await insertAgentSession(campaign.id, { agent_user_id: meera, joined_at: new Date(l.getTime() + 20_000) }) as Id).id;
  await getTestPool().query(
    `UPDATE agency_call_attempts
        SET reserved_agent_id = $2, answered_at = $3, bridged_at = $4, state = 'ended', outcome = 'connected', ended_at = $5
      WHERE id = $1`,
    [ids.lateBound, meeraSession, new Date(l.getTime() + 25_000), new Date(l.getTime() + 26_000), new Date(l.getTime() + 3 * MIN)]);

  // An outcome saved on the abandoned row (a supervisor's write-up, or the automatic outcome):
  // fires the disposition trigger's WHEN, which an unbridged row with no redial does not pass.
  await getTestPool().query(`UPDATE agency_call_attempts SET disposition_code = 'callback_requested' WHERE id = $1`, [ids.abandoned]);
});

afterAll(closeTestPool);

const AGENTLESS = () => [ids.abandoned, ids.canceled];

describe('campaign figures count the calls no agent took', () => {
  it('/stats: dials, answered, abandoned and the 24 h rate', async () => {
    const stats = await agencyCampaignRepository.stats(campaign.id);
    expect(stats.attempts_total).toBe(4);
    expect(stats.answered_24h).toBe(3);
    expect(stats.abandoned_24h).toBe(1);
    expect(stats.abandonment_rate_24h_pct).toBeCloseTo(100 / 3, 5);
    // The floor is sessions: two agents, each with their own conversation, none with the others.
    const handled = Object.fromEntries(stats.agents.map((r) => [r.agent_user_id, r.calls_handled]));
    expect(handled).toEqual({ [ravi]: 1, [meera]: 1 });
  });

  it('the 24 h guardrail\'s window', async () => {
    const row = (await agencyAbandonmentRepository.window24h()).find((r) => r.campaign_id === campaign.id);
    expect(row).toMatchObject({ answered: 3, abandoned: 1 });
  });

  it('the Insights rollup: totals, and the agent-less calls on the null agent\'s row', async () => {
    while ((await agencyInsightsRollupRepository.recomputeBatch(1000)).claimed > 0) { /* drain */ }
    const got = (await agencyInsightsRollupRepository.activity({
      campaignId: campaign.id, tenantId: T, from: FROM, to: TO, successCodes: [], overrideCodes: [],
    }))!;
    expect(got.calls.dials).toBe(4);
    expect(got.calls.by_outcome.abandoned).toBe(1);
    expect(got.calls.by_outcome.canceled).toBe(1);
    const byAgent = Object.fromEntries(got.agents.map((r) => [String(r.agent_user_id), r.dials]));
    expect(byAgent).toEqual({ [ravi]: 1, [meera]: 1, null: 2 });
    expect(got.reconciliation.filter((r) => !r.ok)).toEqual([]);
  });

  it('the grouped stats by campaign count them; by agent they belong to nobody', async () => {
    const byCampaign = await agentGroupedStats({ tenantId: T, accountId: A }, {
      from: FROM, to: TO, groupBy: ['campaign'], sort: 'key', order: 'asc', limit: 100,
    });
    expect(byCampaign.rows.map((r) => [r.key.campaign_id, r.attempts])).toEqual([[campaign.id, 4]]);
    const byAgent = await agentGroupedStats({ tenantId: T, accountId: A }, {
      from: FROM, to: TO, groupBy: ['agent'], sort: 'key', order: 'asc', limit: 100,
    });
    expect(Object.fromEntries(byAgent.rows.map((r) => [r.key.agent_user_id, r.attempts]))).toEqual({ [ravi]: 1, [meera]: 1 });
  });
});

describe('per-agent figures never attribute them', () => {
  it('the roster: one dial each, no null agent', async () => {
    const rows = await rosterAttemptTotals({ tenantId: T, accountId: A }, {
      from: FROM, to: TO, sort: 'attempts', order: 'desc', limit: 100,
    });
    expect(Object.fromEntries(rows.map((r) => [r.agent_user_id, Number(r.attempts)]))).toEqual({ [ravi]: 1, [meera]: 1 });
  });

  it('the Live floor\'s calls today', async () => {
    expect(await agencyFloorRepository.callsToday(T, A, FROM, TO)).toEqual(new Map([[ravi, 1], [meera, 1]]));
  });

  it('an agent\'s attempt spine', async () => {
    const page = await agencyAttemptRepository.listForAgent({ tenantId: T, accountId: A, agentUserId: ravi, filters: {}, limit: 50 });
    expect(page.rows.map((r) => r.id)).toEqual([ids.power]);
  });
});

describe('lists show them, with no agent', () => {
  it('the campaign attempt spine', async () => {
    const page = await agencyAttemptRepository.listForCampaign({ campaignId: campaign.id, filters: {}, limit: 50 });
    const agentOf = Object.fromEntries(page.rows.map((r) => [r.id, r.agent_user_id]));
    expect(agentOf).toEqual({ [ids.power]: ravi, [ids.abandoned]: null, [ids.canceled]: null, [ids.lateBound]: meera });
  });

  it('the campaign Call log and All calls', async () => {
    for (const scope of [
      { kind: 'campaign' as const, campaignId: campaign.id, tenantId: T },
      { kind: 'account' as const, tenantId: T, accountId: A },
    ]) {
      const page = await agencyAttemptRepository.listCallLog({ scope, filters: {}, source: 'dialler', limit: 50 });
      const agentOf = Object.fromEntries(page.rows.map((r) => [r.id, r.agent_user_id]));
      expect(agentOf).toEqual({ [ids.power]: ravi, [ids.abandoned]: null, [ids.canceled]: null, [ids.lateBound]: meera });
    }
  });

  it('My calls: Ravi\'s own call only; Meera\'s call bound after it was placed, before her first session', async () => {
    const mine = async (agentUserId: string) => (await agencyAttemptRepository.listCallLog({
      scope: { kind: 'agent', tenantId: T, accountId: A, agentUserId }, filters: {}, source: 'dialler', limit: 50,
    })).rows.map((r) => r.id);
    expect(await mine(ravi)).toEqual([ids.power]);
    expect(await mine(meera)).toEqual([ids.lateBound]);
    // And the account's list filtered to her (the same bound).
    const filtered = await agencyAttemptRepository.listCallLog({
      scope: { kind: 'account', tenantId: T, accountId: A }, filters: { agentUserId: meera }, source: 'dialler', limit: 50,
    });
    expect(filtered.rows.map((r) => r.id)).toEqual([ids.lateBound]);
  });

  it('the campaign report\'s call attempts sheet', async () => {
    const { text, values } = campaignAttemptsStatement({ campaignIds: [campaign.id], tenantId: T, from: FROM, to: TO });
    const { rows } = await getTestPool().query<{ id: string; agent_user_id: string | null }>(text, values);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.agent_user_id])))
      .toEqual({ [ids.power]: ravi, [ids.abandoned]: null, [ids.canceled]: null, [ids.lateBound]: meera });
  });

  it('customer history: the abandoned call on its number, with no agent', async () => {
    const rows = await agencyCustomerHistoryRepository.pageAttempts({ tenantId: T, accountIds: [A] }, phones.abandoned, {
      cursorAt: 'infinity', cursorId: UUID_MAX, limit: 50, from: null, to: null, campaignRoots: null,
      outcomes: null, dispositionCodes: null, agentUserIds: null, connectedOnly: false,
    });
    expect(rows.map((r) => [r.id, r.agent_user_id])).toEqual([[ids.abandoned, null]]);
    // An agent filter does not match a call no agent took.
    const filtered = await agencyCustomerHistoryRepository.pageAttempts({ tenantId: T, accountIds: [A] }, phones.abandoned, {
      cursorAt: 'infinity', cursorId: UUID_MAX, limit: 50, from: null, to: null, campaignRoots: null,
      outcomes: null, dispositionCodes: null, agentUserIds: [ravi], connectedOnly: false,
    });
    expect(filtered).toEqual([]);
  });
});

describe('the triggers on the attempt table', () => {
  it('took the NULL agent on insert, on the bind\'s UPDATE and on an outcome; the Missed row stays open', async () => {
    const { rows } = await getTestPool().query<{ follow_up_status: string }>(
      'SELECT follow_up_status FROM agency_inbound_calls WHERE id = $1', [missedFromAbandoned]);
    expect(rows[0]!.follow_up_status).toBe('open');
    expect(AGENTLESS().every(Boolean)).toBe(true);
  });
});
