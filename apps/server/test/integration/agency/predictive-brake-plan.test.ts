import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { BRAKE_COUNTS_SQL } = await import('../../../src/db/repositories/agency/predictive-brake.repository.js');

/**
 * The brake's minute counts (`predictive-brake.repository.ts`, docs/predictive.md §11) read the
 * answered attempts of the last day on `idx_agency_attempts_answered`, by an index RANGE on
 * `answered_at`: the statement runs every minute on every process leading a predictive campaign,
 * and its per-campaign bound (`LEAST(day_start, …)`) depends on the joined campaign, so on its own
 * it is only a filter and the scan reads every answered attempt in the database (measured in the
 * final review: 161k rows read to keep 247, about half a second).
 *
 * Proven on a seeded table, `enable_seqscan` left on: {@link CAMPAIGNS} campaigns with
 * {@link ATTEMPTS_PER_CAMPAIGN} answered attempts each spread over 60 days, ANALYZEd. The assertion
 * is on the index's name AND its condition: the index scanned whole (no condition) would pass a
 * name-only assertion.
 *
 * Mutation-checked: without the constant `now() - interval '26 hours'` bound the scan has no
 * index condition and the first test fails; with the attempts joined directly (no CTE) the second
 * finds the nested loop that read each campaign's history on the keyset index (a BitmapAnd).
 */

const CAMPAIGNS = 20;
const ATTEMPTS_PER_CAMPAIGN = 2_000;

function indexScans(plan: unknown, out: Array<{ index: string; cond: string }> = []): Array<{ index: string; cond: string }> {
  if (Array.isArray(plan)) for (const p of plan) indexScans(p, out);
  else if (plan && typeof plan === 'object') {
    const node = plan as Record<string, unknown>;
    if (typeof node['Index Name'] === 'string') out.push({ index: node['Index Name'], cond: String(node['Index Cond'] ?? '') });
    for (const v of Object.values(node)) if (v && typeof v === 'object') indexScans(v, out);
  }
  return out;
}

/** Scans of the attempts table with a Nested Loop above them: read once per outer row. */
function attemptScansUnderLoop(plan: unknown, underLoop = false, out: string[] = []): string[] {
  if (Array.isArray(plan)) for (const p of plan) attemptScansUnderLoop(p, underLoop, out);
  else if (plan && typeof plan === 'object') {
    const node = plan as Record<string, unknown>;
    const loop = underLoop || node['Node Type'] === 'Nested Loop';
    if (node['Relation Name'] === 'agency_call_attempts' && loop) out.push(String(node['Index Name'] ?? node['Node Type']));
    for (const v of Object.values(node)) if (v && typeof v === 'object') attemptScansUnderLoop(v, loop, out);
  }
  return out;
}

describe('the brake\'s counts plan', () => {
  let campaigns: string[] = [];

  beforeAll(async () => {
    await truncateAll();
    const pool = getTestPool();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'c' || g, ARRAY['+15550000000']
         FROM generate_series(1, ${CAMPAIGNS}) g RETURNING id`, [DEFAULTS.tenantId, DEFAULTS.accountId]);
    campaigns = rows.map((r) => r.id);
    await pool.query(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164)
       SELECT c.id, c.tenant_id, c.account_id, '+1555' || lpad(g::text, 7, '0')
         FROM agency_campaigns c CROSS JOIN generate_series(1, ${ATTEMPTS_PER_CAMPAIGN}) g`);
    await pool.query(
      `INSERT INTO agency_call_attempts
         (campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id, state, outcome,
          answered_at, bridged_at, ended_at)
       SELECT campaign_id, id, tenant_id, account_id, 1, '+15550000000', 'ended', 'connected',
              now() - (random() * interval '60 days'), NULL, now()
         FROM agency_contacts`);
    await pool.query('UPDATE agency_call_attempts SET bridged_at = answered_at + interval \'1 second\'');
    await pool.query('ANALYZE agency_call_attempts');
  }, 120_000);

  afterAll(closeTestPool);

  it('reads the last day of answers by an index range on answered_at, never every answered attempt', async () => {
    const asked = campaigns.slice(0, 3);
    const { rows } = await getTestPool().query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON) ${BRAKE_COUNTS_SQL}`, [asked, asked.map(() => 'UTC')]);
    const scans = indexScans(rows[0]!['QUERY PLAN']);
    const answered = scans.filter((s) => s.index === 'idx_agency_attempts_answered');
    expect(answered.length, JSON.stringify(scans)).toBeGreaterThan(0);
    for (const s of answered) expect(s.cond).toMatch(/answered_at/);
  });

  it('reads the attempts once, never per campaign under a loop', async () => {
    // Hash and merge joins off: the plan the planner fell to on a large table (review D, 2M
    // attempts: a nested loop that read the attempts once per campaign asked, each campaign's
    // whole history on the keyset index). At this test's size it would pick a hash join on its
    // own and hide the shape; with them off, only a statement that reads the attempts before
    // the join (the CTE) keeps every attempts scan outside a loop.
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_hashjoin = off');
      await client.query('SET LOCAL enable_mergejoin = off');
      const asked = campaigns.slice(0, 10);
      const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON) ${BRAKE_COUNTS_SQL}`, [asked, asked.map(() => 'UTC')]);
      const looped = attemptScansUnderLoop(rows[0]!['QUERY PLAN']);
      expect(looped, JSON.stringify(rows[0]!['QUERY PLAN'])).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
