import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { PREDICTIVE_TODAY_SQL } = await import('../../../src/db/repositories/agency/predictive-today.repository.js');

/**
 * A predictive campaign's figures today (`predictive-today.repository.ts`) are read with the
 * campaign stats, every 10 s per open campaign page, so the statement must read one campaign's
 * attempts of the day by an index RANGE, never its history nor other campaigns'.
 *
 * Proven on a seeded table, `enable_seqscan` left on: {@link CAMPAIGNS} campaigns with
 * {@link ATTEMPTS_PER_CAMPAIGN} attempts each spread over 30 days, ANALYZEd. The assertion is on the
 * index's name AND its condition (the campaign and `created_at`): the keyset index scanned on the
 * campaign alone would read the campaign's whole history and pass a name-only assertion. Then the
 * rows the scan actually read are held to the day's (EXPLAIN ANALYZE).
 *
 * Mutation-checked: without the `created_at` bound the index condition holds the campaign alone
 * and both tests fail (the second reads the campaign's 30 days).
 */

const CAMPAIGNS = 10;
const ATTEMPTS_PER_CAMPAIGN = 3_000;

interface Scan { node: string; index: string | null; cond: string; rows: number | null }

/**
 * The nodes reading `agency_call_attempts`: a scan of the table (its index, or a Seq Scan), and the
 * Bitmap Index Scans under a Bitmap Heap Scan of it (which carry the index and its condition).
 */
function attemptScans(plan: unknown, out: Scan[] = [], underAttempts = false): Scan[] {
  if (Array.isArray(plan)) for (const p of plan) attemptScans(p, out, underAttempts);
  else if (plan && typeof plan === 'object') {
    const node = plan as Record<string, unknown>;
    const onAttempts = node['Relation Name'] === 'agency_call_attempts';
    if (onAttempts || (underAttempts && node['Node Type'] === 'Bitmap Index Scan')) {
      out.push({
        node: String(node['Node Type']),
        index: typeof node['Index Name'] === 'string' ? node['Index Name'] : null,
        cond: String(node['Index Cond'] ?? ''),
        rows: typeof node['Actual Rows'] === 'number' ? (node['Actual Rows'] as number) * Number(node['Actual Loops'] ?? 1) : null,
      });
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') attemptScans(v, out, onAttempts || underAttempts);
  }
  return out;
}

describe('the predictive today read\'s plan', () => {
  let campaign = '';
  let todayRows = 0;

  beforeAll(async () => {
    await truncateAll();
    const pool = getTestPool();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'c' || g, ARRAY['+15550000000']
         FROM generate_series(1, ${CAMPAIGNS}) g RETURNING id`, [DEFAULTS.tenantId, DEFAULTS.accountId]);
    campaign = rows[0]!.id;
    await pool.query(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164)
       SELECT c.id, c.tenant_id, c.account_id, '+1555' || lpad(g::text, 7, '0')
         FROM agency_campaigns c CROSS JOIN generate_series(1, ${ATTEMPTS_PER_CAMPAIGN}) g`);
    await pool.query(
      `INSERT INTO agency_call_attempts
         (campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id, state, outcome,
          created_at, dialed_at, answered_at, bridged_at, ended_at, pooled)
       SELECT campaign_id, id, tenant_id, account_id, 1, '+15550000000', 'ended', 'connected',
              t, t, t + interval '10 seconds', t + interval '11 seconds', t + interval '2 minutes', true
         FROM (SELECT *, now() - (random() * interval '30 days') AS t FROM agency_contacts) s`);
    await pool.query('ANALYZE agency_call_attempts');
    const { rows: [n] } = await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM agency_call_attempts
        WHERE campaign_id = $1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 hour'`,
      [campaign]);
    todayRows = n!.n;
  }, 120_000);
  afterAll(closeTestPool);

  it('reads one campaign\'s attempts by an index range on its keyset index: the campaign and when they were created', async () => {
    const { rows } = await getTestPool().query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON) ${PREDICTIVE_TODAY_SQL}`, [campaign, 'UTC']);
    const scans = attemptScans(rows[0]!['QUERY PLAN']);
    expect(scans.some((s) => s.node === 'Seq Scan'), JSON.stringify(scans)).toBe(false);
    const indexed = scans.filter((s) => s.index !== null);
    expect(indexed.length, JSON.stringify(scans)).toBeGreaterThan(0);
    for (const s of indexed) {
      expect(s.index, JSON.stringify(scans)).toBe('idx_agency_attempts_keyset');
      expect(s.cond).toMatch(/campaign_id/);
      expect(s.cond).toMatch(/created_at/);
    }
  });

  it('reads the day\'s attempts (and the hour before it), never the campaign\'s history', async () => {
    const { rows } = await getTestPool().query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${PREDICTIVE_TODAY_SQL}`, [campaign, 'UTC']);
    // The heap rows the table's scan returned (a Bitmap Heap Scan's, or an Index Scan's).
    const scans = attemptScans(rows[0]!['QUERY PLAN']).filter((s) => s.node !== 'Bitmap Index Scan');
    const read = scans.reduce((n, s) => n + (s.rows ?? 0), 0);
    expect(read, JSON.stringify(scans)).toBe(todayRows);
    // The day is a fraction of the 30 days seeded (at most two of them, with the hour before).
    expect(read).toBeLessThan(ATTEMPTS_PER_CAMPAIGN / 10);
  });
});
