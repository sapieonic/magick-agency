import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, insertAccount, insertTenant, insertUser } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

// The shared package's repositories (the Agents tab's staffing read) take the package's own pool.
initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

const {
  agencyAgentStatsRepository, agencyCampaignRepository, agencyInsightsRollupRepository, agencyMyDayRepository,
  agencyReportDatasetRepository, rosterAttemptTotals,
} = await import('../../../src/db/repositories/agency.repository.js');
const { agentGroupedStats } = await import('../../../src/db/repositories/agency/agent-grouped-stats.js');
const { insightsCallsTaken, INSIGHTS_CALLS_TAKEN_SQL } = await import('../../../src/db/repositories/agency/insights-calls-taken.js');
const { computeActivity } = await import('../../../src/agency/insights/activity.js');
const { agentSessionsStatement } = await import('../../../src/db/repositories/agency/report-dataset-reads.js');

/**
 * Per-agent figures on predictive work (docs/compare-agents.md CP19, team-performance.md TP21,
 * reports.md RP17, insights.md IN15): a pooled call (0097) is a call the agent TOOK, never a dial
 * placed for them, so it is in no agent's dials or connect rate and is counted as `calls_taken`;
 * their conversations, successes and talk still count it. Per call, not per campaign.
 *
 * Two campaigns of one account:
 *  - `predictive` (rings first): Asha takes three pooled calls (two people reached, one
 *    voicemail); Meera takes one (a person reached); three pooled rings nobody took (one
 *    cancelled as surplus, one unanswered, one answered with no agent free).
 *  - `power`: Ravi's four dials (one person reached), Meera's two (one reached).
 *
 * Asha: 0 dials, 3 taken, 3 connected, no connect rate (never 100%). Ravi: 4 dials, 25%. Meera:
 * 2 dials, 1 taken, 2 connected, 50% over her two dials. The campaign still counts 7 dials.
 */

const T = DEFAULTS.tenantId;
const A = DEFAULTS.accountId;
const MIN = 60_000;
// Bucket-aligned (15 min) so the Insights range is a served one.
const BASE = Math.floor(Date.now() / (15 * MIN)) * 15 * MIN;
const FROM = new Date(BASE - 4 * 60 * MIN);
const TO = new Date(BASE + 15 * MIN);
const at = (minAfterFrom: number) => new Date(FROM.getTime() + minAfterFrom * MIN);
const CATALOG = [
  { code: 'sale', label: 'Sale', is_success: true },
  { code: 'not_interested', label: 'Not interested' },
  { code: 'voicemail', label: 'Voicemail' },
];

type Id = { id: string };
let predictive: Id;
let power: Id;
let asha: string;
let ravi: string;
let meera: string;
let phone = 0;

async function call(campaignId: string, session: string | null, minute: number, over: Record<string, unknown>): Promise<string> {
  phone += 1;
  const contact = await insertAgencyContact(campaignId, { phone_e164: `+91981120${String(phone).padStart(4, '0')}`, state: 'completed' }) as Id;
  const d = at(minute);
  const row = await insertAgencyAttempt(campaignId, contact.id, {
    state: 'ended', created_at: d, dialed_at: d, ended_at: new Date(d.getTime() + 3 * MIN), reserved_agent_id: session, ...over,
  }) as Id;
  return row.id;
}

/** A conversation the agent spoke on: answered, bridged, written up. */
const spoken = (minute: number, code: string) => {
  const d = at(minute).getTime();
  return {
    outcome: 'connected', answered_at: new Date(d + 10_000), bridged_at: new Date(d + 11_000), disposition_code: code,
    wrapup_started_at: new Date(d + 3 * MIN), wrapup_ended_at: new Date(d + 3 * MIN + 20_000), wrapup_resolution: 'disposition_submitted',
  };
};

beforeAll(async () => {
  await truncateAll();
  await insertTenant({ id: T });
  await insertAccount({ id: A, tenant_id: T });
  asha = (await insertUser() as Id).id;
  ravi = (await insertUser() as Id).id;
  meera = (await insertUser() as Id).id;
  predictive = await insertAgencyCampaign({
    status: 'running', name: 'Predictive renewals', dialling_mode: 'predictive', assignment_mode: 'pool',
    disposition_catalog: JSON.stringify(CATALOG),
  }) as Id;
  power = await insertAgencyCampaign({ status: 'running', name: 'Power renewals', disposition_catalog: JSON.stringify(CATALOG) }) as Id;
  const joined = at(0);
  const ashaP = (await insertAgentSession(predictive.id, { agent_user_id: asha, joined_at: joined }) as Id).id;
  // One live station per agent: Meera worked the predictive campaign, then moved to the power one.
  const meeraP = (await insertAgentSession(predictive.id, { agent_user_id: meera, joined_at: joined, left_at: at(45), state: 'offline' }) as Id).id;
  const raviW = (await insertAgentSession(power.id, { agent_user_id: ravi, joined_at: joined }) as Id).id;
  const meeraW = (await insertAgentSession(power.id, { agent_user_id: meera, joined_at: at(46) }) as Id).id;

  // Predictive: three taken by Asha, one by Meera, three nobody took.
  await call(predictive.id, ashaP, 10, { pooled: true, ...spoken(10, 'sale') });
  await call(predictive.id, ashaP, 20, { pooled: true, ...spoken(20, 'not_interested') });
  await call(predictive.id, ashaP, 30, { pooled: true, ...spoken(30, 'voicemail') });
  await call(predictive.id, meeraP, 40, { pooled: true, ...spoken(40, 'sale') });
  await call(predictive.id, null, 11, { pooled: true, outcome: 'canceled', surplus_cancelled: true });
  await call(predictive.id, null, 12, { pooled: true, outcome: 'no_answer' });
  await call(predictive.id, null, 13, {
    pooled: true, outcome: 'abandoned', abandon_reason: 'no_agent_available', answered_at: new Date(at(13).getTime() + 8_000),
  });

  // Power: Ravi four (one reached), Meera two (one reached).
  await call(power.id, raviW, 50, spoken(50, 'sale'));
  for (const m of [51, 52, 53]) await call(power.id, raviW, m, { outcome: 'no_answer' });
  await call(power.id, meeraW, 60, spoken(60, 'not_interested'));
  await call(power.id, meeraW, 61, { outcome: 'no_answer' });
});

afterAll(async () => {
  await closePool();
  await closeTestPool();
});

const scope = { tenantId: T, accountId: A };

describe('the agent record (scorecard, the agent\'s own My performance)', () => {
  it('an agent who only took predictive calls: 0 dials, 3 taken, 3 conversations, no connect rate', async () => {
    const s = await agencyAgentStatsRepository.stats({ ...scope, agentUserId: asha }, { from: FROM, to: TO, bucket: 'day' });
    expect(s.totals).toMatchObject({ attempts: 0, calls_taken: 3, connected: 3, successes: 1, connect_rate_pct: null });
    expect(s.totals.success_rate_pct).toBeCloseTo(100 / 3, 5);
    expect(s.by_campaign).toEqual([expect.objectContaining({
      campaign_id: predictive.id, attempts: 0, calls_taken: 3, first_dials: 0, human_connects: 0, connect_rate_pct: null, rates_reportable: false,
    })]);
    expect(s.buckets.reduce((n, b) => n + (b.calls_taken ?? 0), 0)).toBe(3);
  });

  it('an agent on both: the connect rate is over the dials placed for her only (per call, not per campaign)', async () => {
    const s = await agencyAgentStatsRepository.stats({ ...scope, agentUserId: meera }, { from: FROM, to: TO, bucket: 'day' });
    expect(s.totals).toMatchObject({ attempts: 2, calls_taken: 1, connected: 2, connect_rate_pct: 50 });
    const byCampaign = Object.fromEntries(s.by_campaign.map((c) => [c.campaign_id, c]));
    expect(byCampaign[predictive.id]).toMatchObject({ attempts: 0, calls_taken: 1, connected: 1, connect_rate_pct: null });
    expect(byCampaign[power.id]).toMatchObject({ attempts: 2, calls_taken: 0, connected: 1, connect_rate_pct: 50 });
  });

  it('a power-only agent is unchanged', async () => {
    const s = await agencyAgentStatsRepository.stats({ ...scope, agentUserId: ravi }, { from: FROM, to: TO, bucket: 'day' });
    expect(s.totals).toMatchObject({ attempts: 4, calls_taken: 0, connected: 1, connect_rate_pct: 25 });
  });
});

describe('the roster (Analytics by agent, the account report, Compare and Team performance read its totals)', () => {
  it('rosterAttemptTotals: the cohort keeps the agent who only took calls; dials and the rate\'s counts leave them out', async () => {
    const rows = await rosterAttemptTotals(scope, { from: FROM, to: TO, sort: 'attempts', order: 'desc', limit: 100 });
    const by = Object.fromEntries(rows.map((r) => [r.agent_user_id, r]));
    expect(Object.keys(by).sort()).toEqual([asha, meera, ravi].sort());
    expect(by[asha]).toMatchObject({ attempts: 0, calls_taken: 3, connected: 3, first_dials: 0, human_connects: 0, measured_wrapups: 3 });
    expect(by[meera]).toMatchObject({ attempts: 2, calls_taken: 1, connected: 2, first_dials: 2, human_connects: 1 });
    expect(by[ravi]).toMatchObject({ attempts: 4, calls_taken: 0, connected: 1, first_dials: 4, human_connects: 1 });
  });

  it('the roster page: rates per row, the benchmark sums dials and calls taken apart', async () => {
    const page = await agencyAgentStatsRepository.roster(scope, { from: FROM, to: TO, sort: 'attempts', order: 'desc', limit: 100 });
    const by = Object.fromEntries(page.rows.map((r) => [r.agent_user_id, r]));
    expect(by[asha]).toMatchObject({ attempts: 0, calls_taken: 3, connect_rate_pct: null, rates_reportable: false });
    expect(by[meera]!.connect_rate_pct).toBe(50);
    expect(page.benchmark).toMatchObject({ attempts: 6, calls_taken: 4, connected: 6, });
    expect(page.benchmark.connect_rate_pct).toBeCloseTo(100 * 2 / 6, 9);
  });

  it('one campaign: the predictive campaign\'s agents have no dials and no connect rate', async () => {
    const rows = await rosterAttemptTotals(scope, { from: FROM, to: TO, campaignId: predictive.id, sort: 'attempts', order: 'desc', limit: 100 });
    for (const r of rows) {
      expect(r).toMatchObject({ attempts: 0, first_dials: 0, human_connects: 0 });
      expect(r.calls_taken).toBe(r.connected);
    }
  });
});

describe('the grouped read', () => {
  it('by agent: the per-agent figures; by campaign: every dial of the campaign is a dial', async () => {
    const byAgent = await agentGroupedStats(scope, { from: FROM, to: TO, groupBy: ['agent', 'campaign'], sort: 'key', order: 'asc', limit: 100 });
    const cell = (agent: string, campaign: string) => byAgent.rows.find((r) => r.key.agent_user_id === agent && r.key.campaign_id === campaign)!;
    expect(cell(asha, predictive.id)).toMatchObject({ attempts: 0, calls_taken: 3, connected: 3, connect_rate_pct: null });
    expect(cell(meera, power.id)).toMatchObject({ attempts: 2, calls_taken: 0, connect_rate_pct: 50 });
    const byCampaign = await agentGroupedStats(scope, { from: FROM, to: TO, groupBy: ['campaign'], sort: 'key', order: 'asc', limit: 100 });
    const p = byCampaign.rows.find((r) => r.key.campaign_id === predictive.id)!;
    expect(p.attempts).toBe(7);
    expect(p.calls_taken).toBeUndefined();
  });
});

describe('My day', () => {
  it('numbers dialled for the agent and calls taken apart; calls (conversations) counts both', async () => {
    const counts = await agencyMyDayRepository.counts({ agentUserId: meera, ...scope, campaignId: predictive.id, from: FROM, to: TO });
    expect(counts).toMatchObject({ dialed: 0, calls_taken: 1, calls: 1 });
    const w = await agencyMyDayRepository.counts({ agentUserId: meera, ...scope, campaignId: power.id, from: FROM, to: TO });
    expect(w).toMatchObject({ dialed: 2, calls_taken: 0, calls: 1 });
  });
});

describe('the agent report', () => {
  it('the day rows and the sessions sheet carry calls taken apart from dials', async () => {
    const days = await agencyReportDatasetRepository.agentAttemptDays({ agentUserId: meera, ...scope, from: FROM, to: TO, timezone: 'UTC' });
    expect(days.reduce((n, d) => n + d.attempts, 0)).toBe(2);
    expect(days.reduce((n, d) => n + d.calls_taken, 0)).toBe(1);
    expect(days.reduce((n, d) => n + d.first_dials, 0)).toBe(2);
    expect(days.reduce((n, d) => n + d.connected, 0)).toBe(2);
    const { text, values } = agentSessionsStatement({ agentUserId: meera, ...scope, from: FROM, to: TO });
    const { rows } = await getTestPool().query<{ campaign_name: string; dials: string | null; calls_taken: string | null }>(text, values);
    const byName = Object.fromEntries(rows.map((r) => [r.campaign_name, [Number(r.dials ?? 0), Number(r.calls_taken ?? 0)]]));
    expect(byName).toEqual({ 'Predictive renewals': [0, 1], 'Power renewals': [2, 0] });
  });
});

describe('the campaign Agents tab (Insights activity)', () => {
  it('the read of calls taken, per agent, with the people they reached (over the buckets the rollup holds)', async () => {
    // Pending buckets are skipped: nothing is counted before the rollup has folded the calls in.
    expect(await insightsCallsTaken({ campaignId: predictive.id, tenantId: T, from: FROM, to: TO })).toEqual([]);
    while ((await agencyInsightsRollupRepository.recomputeBatch(1000)).claimed > 0) { /* drain */ }
    const rows = await insightsCallsTaken({ campaignId: predictive.id, tenantId: T, from: FROM, to: TO });
    expect(Object.fromEntries(rows.map((r) => [r.agent_user_id, [r.calls_taken, r.human_connects]])))
      .toEqual({ [asha]: [3, 2], [meera]: [1, 1] });
    expect(await insightsCallsTaken({ campaignId: power.id, tenantId: T, from: FROM, to: TO })).toEqual([]);
  });

  it('the agents\' rows: calls taken out of the dials and the rate\'s numerator; the campaign\'s dials are all of them', async () => {
    while ((await agencyInsightsRollupRepository.recomputeBatch(1000)).claimed > 0) { /* drain */ }
    const campaign = (await agencyCampaignRepository.findById(predictive.id))!;
    const activity = await computeActivity(campaign, { from: FROM, to: TO, lifetime: false, clamped: false, bucket: null });
    expect(activity.calls.dials).toBe(7);
    const by = Object.fromEntries(activity.agents.map((r) => [String(r.agent_user_id), r]));
    expect(by[asha]).toMatchObject({ dials: 0, calls_taken: 3, conversations: 3, human_connects: 0, successes: 1 });
    expect(by[meera]).toMatchObject({ dials: 0, calls_taken: 1, human_connects: 0 });
    expect(by['null']).toMatchObject({ dials: 3, calls_taken: 0 });
    expect(activity.agents.reduce((n, r) => n + r.dials + (r.calls_taken ?? 0), 0)).toBe(activity.calls.dials);
    expect(activity.reconciliation.filter((r) => !r.ok)).toEqual([]);
  });

  it('a lagging rollup: pooled calls in a pending bucket leave the agent\'s rolled-up dials unchanged', async () => {
    // Kiran's two own dials (a 1:1 fall back) are rolled up; then two predictive calls he took land
    // in buckets the rollup has not rebuilt yet: one beside his dials (that bucket marked again),
    // one in a bucket never rolled up.
    const kiran = (await insertUser() as Id).id;
    const lagging = await insertAgencyCampaign({
      status: 'running', name: 'Predictive lagging', dialling_mode: 'predictive', assignment_mode: 'pool',
      disposition_catalog: JSON.stringify(CATALOG),
    }) as Id;
    const session = (await insertAgentSession(lagging.id, { agent_user_id: kiran, joined_at: at(0), left_at: at(200), state: 'offline' }) as Id).id;
    await call(lagging.id, session, 100, { outcome: 'no_answer' });
    await call(lagging.id, session, 101, { outcome: 'no_answer' });
    while ((await agencyInsightsRollupRepository.recomputeBatch(1000)).claimed > 0) { /* drain */ }
    await call(lagging.id, session, 102, { pooled: true, ...spoken(102, 'sale') });
    await call(lagging.id, session, 150, { pooled: true, ...spoken(150, 'sale') });
    const campaign = (await agencyCampaignRepository.findById(lagging.id))!;
    const range = { from: FROM, to: TO, lifetime: false, clamped: false, bucket: null } as const;
    const before = await computeActivity(campaign, range);
    expect(before.agents.find((r) => r.agent_user_id === kiran)).toMatchObject({ dials: 2, calls_taken: 0, human_connects: 0 });
    // Rebuilt: both calls taken are in his row as calls taken, his own dials unchanged.
    while ((await agencyInsightsRollupRepository.recomputeBatch(1000)).claimed > 0) { /* drain */ }
    const after = await computeActivity(campaign, range);
    expect(after.agents.find((r) => r.agent_user_id === kiran)).toMatchObject({ dials: 2, calls_taken: 2, human_connects: 0, conversations: 2 });
    expect(after.calls.dials).toBe(4);
  });

  it('a power campaign never runs the read, and its rows are as before', async () => {
    const campaign = (await agencyCampaignRepository.findById(power.id))!;
    const activity = await computeActivity(campaign, { from: FROM, to: TO, lifetime: false, clamped: false, bucket: null });
    const by = Object.fromEntries(activity.agents.map((r) => [String(r.agent_user_id), r]));
    expect(by[ravi]).toMatchObject({ dials: 4, calls_taken: 0, human_connects: 1 });
    expect(by[meera]).toMatchObject({ dials: 2, calls_taken: 0, human_connects: 1 });
  });

  it('the read\'s plan: the campaign\'s sessions, then each session\'s attempts on the agent dial index', async () => {
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN ${INSIGHTS_CALLS_TAKEN_SQL}`, [predictive.id, T, FROM, TO]);
      const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/idx_agency_attempts_agent_dialed/);
      expect(plan).not.toMatch(/idx_agency_attempts_campaign_dialed/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
