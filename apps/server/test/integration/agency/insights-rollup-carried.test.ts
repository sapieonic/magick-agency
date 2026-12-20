// Real Postgres: the Insights rollup keeps the counts of attempts the retention purge or an erasure
// deleted, through every later rebuild of their buckets (docs/security.md SEC107, migration 0121).
// End to end through the real services and the real rebuild: build the rollup, erase (or purge),
// mark every bucket dirty as any later write would, rebuild, and the rollup's four tables hold what
// they held before. Pinned besides: the reviewer's mixed bucket (one customer erased, then the
// other's call in the same 15 minutes ends) counts both, the erased one as it was.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';
import { seedWorld } from './insights-rollup-world.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { agencyInsightsRollupRepository: repo } = await import('../../../src/db/repositories/agency.repository.js');
const { eraseCustomerNumber } = await import('../../../src/agency/customer-erasure.js');
const { purgeTenantRows } = await import('../../../src/maintenance/retention-tenant-rows.js');

const pool = () => getTestPool();
const SCOPE = { tenantId: DEFAULTS.tenantId, accountIds: [DEFAULTS.accountId], tenantWide: false };
const erase = (phone: string) => eraseCustomerNumber(SCOPE, phone, { userId: null }, async () => {});

async function drain(): Promise<void> {
  while ((await repo.recomputeBatch(500)).claimed > 0) { /* drain */ }
}

/** Every rollup bucket marked dirty, as any later attempt write in it (or a migration's backfill) would. */
async function markEveryBucket(): Promise<void> {
  await pool().query(
    `INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
     SELECT campaign_id, bucket_start FROM agency_insights_rollup_buckets`);
}

/** The rollup's four tables, each row as JSON without when it was computed. */
async function rollup(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of ['buckets', 'agents', 'codes', 'facets']) {
    const { rows } = await pool().query<{ r: unknown[] | null }>(
      `SELECT jsonb_agg(j ORDER BY j::text) AS r
         FROM (SELECT to_jsonb(t) - 'computed_at' - 'source_updated_at' AS j FROM agency_insights_rollup_${table} t) x`);
    out[table] = rows[0]!.r ?? [];
  }
  return out;
}

const count = async (sql: string, params: unknown[] = []) => (await pool().query<{ n: number }>(sql, params)).rows[0]!.n;

beforeEach(async () => {
  await truncateAll();
  // The erasure writes its Do Not Call entry, whose tenant and account must exist.
  await pool().query(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', 't-insights-carried', '{}', 'active') ON CONFLICT DO NOTHING`, [DEFAULTS.tenantId]);
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'A', 'a-insights-carried') ON CONFLICT DO NOTHING`, [DEFAULTS.accountId, DEFAULTS.tenantId]);
});
afterAll(closeTestPool);

describe('the rollup keeps the counts of attempts an erasure deleted (SEC107)', () => {
  it('a mixed bucket: one customer erased, then the other\'s call in the same 15 minutes ends: both count', async () => {
    const { campaigns } = await seedWorld(pool(), { campaigns: 1, contactsPer: 0 });
    const campaign = campaigns[0]!;
    const agent = campaign.agents[0]!;
    const bucket = new Date('2026-10-01T10:00:00.000Z');
    const contact = async (phone: string) => (await pool().query<{ id: string }>(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, context, state)
       VALUES ($1, $2, $3, $4, '{}', 'completed') RETURNING id`, [campaign.id, DEFAULTS.tenantId, DEFAULTS.accountId, phone])).rows[0]!.id;
    const erased = await contact('+919800000001');
    const other = await contact('+919800000002');
    const at = (seconds: number) => new Date(bucket.getTime() + seconds * 1000);
    // The customer to be erased: a connected call, closed as a sale.
    await pool().query(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id, reserved_agent_id,
              state, outcome, disposition_code, dialed_at, answered_at, bridged_at, ended_at)
       VALUES ($1, $2, $3, $4, 1, '+919000000001', $5, 'ended', 'connected', 'sale', $6, $7, $8, $9)`,
      [campaign.id, erased, DEFAULTS.tenantId, DEFAULTS.accountId, agent.sessionId, at(60), at(65), at(65.5), at(185)]);
    // The other customer, on the line in the same bucket.
    const live = (await pool().query<{ id: string }>(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id, reserved_agent_id,
              state, dialed_at, answered_at, bridged_at)
       VALUES ($1, $2, $3, $4, 1, '+919000000001', $5, 'bridged', $6, $7, $8) RETURNING id`,
      [campaign.id, other, DEFAULTS.tenantId, DEFAULTS.accountId, agent.sessionId, at(120), at(124), at(124.5)])).rows[0]!.id;
    await drain();
    const before = (await pool().query('SELECT dials, connected, human_connects FROM agency_insights_rollup_buckets WHERE campaign_id = $1', [campaign.id])).rows;
    expect(before).toEqual([{ dials: '2', connected: '1', human_connects: '1' }]);

    expect((await erase('+919800000001')).erased.attempts).toBe(1);
    // The other call ends and is written up: its bucket is marked and rebuilt.
    await pool().query(
      `UPDATE agency_call_attempts SET state = 'ended', outcome = 'connected', disposition_code = 'sale', ended_at = $2 WHERE id = $1`,
      [live, at(300)]);
    await drain();

    expect((await pool().query(
      'SELECT dials, connected, conversations, human_connects, bridged FROM agency_insights_rollup_buckets WHERE campaign_id = $1', [campaign.id])).rows)
      .toEqual([{ dials: '2', connected: '2', conversations: '2', human_connects: '2', bridged: '2' }]);
    expect((await pool().query(
      'SELECT agent_user_id, dials, connected FROM agency_insights_rollup_agents WHERE campaign_id = $1', [campaign.id])).rows)
      .toEqual([{ agent_user_id: agent.userId, dials: '2', connected: '2' }]);
    expect((await pool().query(
      'SELECT disposition_code, dials, conversations FROM agency_insights_rollup_codes WHERE campaign_id = $1', [campaign.id])).rows)
      .toEqual([{ disposition_code: 'sale', dials: '2', conversations: '2' }]);
    expect((await pool().query(
      `SELECT key, n FROM agency_insights_rollup_facets WHERE campaign_id = $1 AND facet = 'outcome'`, [campaign.id])).rows)
      .toEqual([{ key: 'connected', n: '2' }]);
    // What was carried holds no customer: counts by agent, code and facet only.
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_carried_agents WHERE campaign_id = $1', [campaign.id])).toBe(1);
  });

  it('a mark already waiting when the erasure ran: the rebuild still counts the erased attempt', async () => {
    const { campaigns } = await seedWorld(pool(), { campaigns: 1, contactsPer: 0 });
    const campaign = campaigns[0]!;
    const contact = (await pool().query<{ id: string }>(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, context, state)
       VALUES ($1, $2, $3, '+919800000003', '{}', 'completed') RETURNING id`, [campaign.id, DEFAULTS.tenantId, DEFAULTS.accountId])).rows[0]!.id;
    // Inserted and never rebuilt: its mark waits.
    await pool().query(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id,
              state, outcome, dialed_at, ended_at)
       VALUES ($1, $2, $3, $4, 1, '+919000000002', 'ended', 'no_answer', '2026-10-01T11:01:00Z', '2026-10-01T11:01:30Z')`,
      [campaign.id, contact, DEFAULTS.tenantId, DEFAULTS.accountId]);
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_rollup_dirty')).toBe(1);

    await erase('+919800000003');
    await drain();

    expect((await pool().query('SELECT bucket_start, dials FROM agency_insights_rollup_buckets WHERE campaign_id = $1', [campaign.id])).rows)
      .toEqual([{ bucket_start: new Date('2026-10-01T11:00:00Z'), dials: '1' }]);
    expect((await pool().query(
      `SELECT key, n, first_dials FROM agency_insights_rollup_facets WHERE campaign_id = $1 AND facet = 'caller_id'`, [campaign.id])).rows)
      .toEqual([{ key: '+919000000002', n: '1', first_dials: '1' }]);
  });

  it('a whole dialling history: erase a third of its customers, rebuild every bucket, every rollup table is as it was', async () => {
    const { campaigns } = await seedWorld(pool(), { campaigns: 2, contactsPer: 40, seed: 0x5107 });
    await drain();
    const before = await rollup();

    // Customers with no live call (a live one refuses the erasure): every third such.
    const { rows } = await pool().query<{ phone_e164: string }>(
      `SELECT k.phone_e164 FROM agency_contacts k
        WHERE k.campaign_id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM agency_call_attempts a WHERE a.contact_id = k.id AND a.state <> 'ended')
          AND EXISTS (SELECT 1 FROM agency_call_attempts a WHERE a.contact_id = k.id)
        ORDER BY k.id`, [campaigns.map((c) => c.id)]);
    const phones = rows.filter((_, i) => i % 3 === 0).map((r) => r.phone_e164);
    let attempts = 0;
    for (const phone of phones) attempts += (await erase(phone)).erased.attempts;
    expect(attempts).toBeGreaterThan(30);

    await markEveryBucket();
    await drain();

    expect(await rollup()).toEqual(before);
  });
});

describe('the rollup keeps the counts of attempts the retention purge deleted (SEC107)', () => {
  it('a whole dialling history purged: rebuild every bucket, every rollup table is as it was', async () => {
    await seedWorld(pool(), { campaigns: 2, contactsPer: 40, seed: 0x5108 });
    await drain();
    const before = await rollup();
    const attemptsBefore = await count('SELECT count(*)::int AS n FROM agency_call_attempts');
    // Not vacuous: counts read through the call rows (recording, carrier error) and the contacts' zones.
    expect(await count('SELECT sum(recorded_connected)::int AS n FROM agency_insights_rollup_buckets')).toBeGreaterThan(0);
    expect(await count(`SELECT count(*)::int AS n FROM agency_insights_rollup_facets WHERE facet = 'carrier_error' AND key IS NOT NULL`)).toBeGreaterThan(0);

    // Every row is past a period that ended tomorrow: the purge takes every ended call and attempt.
    await purgeTenantRows(DEFAULTS.tenantId, new Date(Date.now() + 86_400_000), false, () => {});
    const left = await count('SELECT count(*)::int AS n FROM agency_call_attempts');
    expect(left).toBeLessThan(attemptsBefore / 5);
    expect(await count(`SELECT count(*)::int AS n FROM agency_call_attempts WHERE state = 'ended'`)).toBe(0);

    await markEveryBucket();
    await drain();

    expect(await rollup()).toEqual(before);
  });

  it('contacts purged before their attempts: the attempts their delete takes are carried too', async () => {
    await seedWorld(pool(), { campaigns: 1, contactsPer: 40, seed: 0x510a });
    await drain();
    const before = await rollup();
    // Roster rows untouched for 200 days, their attempts newer than the period: the attempts' own
    // walk leaves them, and the contacts' delete takes them (ON DELETE CASCADE).
    // Triggers off for the backdating (the contacts' own trigger stamps `updated_at`).
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL session_replication_role = replica`);
      await client.query(
        `UPDATE agency_contacts k SET created_at = now() - interval '200 days', updated_at = now() - interval '200 days', state = 'completed'
          WHERE NOT EXISTS (SELECT 1 FROM agency_call_attempts a WHERE a.contact_id = k.id AND a.state <> 'ended')`);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const attemptsBefore = await count('SELECT count(*)::int AS n FROM agency_call_attempts');

    await purgeTenantRows(DEFAULTS.tenantId, new Date(Date.now() - 100 * 86_400_000), false, () => {});
    expect(await count('SELECT count(*)::int AS n FROM agency_call_attempts')).toBeLessThan(attemptsBefore / 5);

    await markEveryBucket();
    await drain();

    expect(await rollup()).toEqual(before);
  });

  it('a campaign deleted takes its carried counts with it', async () => {
    const { campaigns } = await seedWorld(pool(), { campaigns: 1, contactsPer: 5, seed: 0x5109 });
    await purgeTenantRows(DEFAULTS.tenantId, new Date(Date.now() + 86_400_000), false, () => {});
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_carried_agents')).toBeGreaterThan(0);

    await pool().query('DELETE FROM agency_campaigns WHERE id = $1', [campaigns[0]!.id]);

    for (const table of ['agents', 'codes', 'facets']) {
      expect(await count(`SELECT count(*)::int AS n FROM agency_insights_carried_${table}`)).toBe(0);
    }
  });
});
