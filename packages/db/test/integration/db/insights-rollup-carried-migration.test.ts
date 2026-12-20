// Real Postgres: migrations/0120_insights_rollup_carried.sql (docs/security.md SEC107). globalSetup
// has applied every migration. Pins: each carried table has its rollup table's key and measure
// columns (so the recompute can add one to the other); its key treats NULLs as equal, so a carry
// into an existing row adds to it; a campaign's carried rows go with it; the bucket CHECK; the Up's
// and Down's lock timeout; down drops them, up brings them back.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0120_insights_rollup_carried.sql';
const TABLES = ['agents', 'codes', 'facets'] as const;

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

function section(file: string, which: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const part = which === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return part.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function columns(table: string): Promise<string[]> {
  const { rows } = await pool().query<{ c: string }>(
    `SELECT column_name || ' ' || data_type AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`, [table]);
  return rows.map((r) => r.c);
}

async function campaign(): Promise<string> {
  const tenant = randomUUID();
  const account = randomUUID();
  const id = randomUUID();
  await pool().query(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [tenant, `t-${tenant.slice(0, 8)}`]);
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'A', $3)`, [account, tenant, `a-${account.slice(0, 8)}`]);
  await pool().query(
    `INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, $3, 'C', '{+14155550100}', 'draft')`,
    [id, tenant, account]);
  return id;
}

describe('0120 — what the purge and erasures carry out of the Insights rollup', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it.each(TABLES)('carried %s has the rollup table\'s key and measure columns, nothing more', async (t) => {
    expect(await columns(`agency_insights_carried_${t}`)).toEqual(await columns(`agency_insights_rollup_${t}`));
  });

  it('a second carry into the same key, NULL agent and NULL key included, conflicts on the unique index (and so adds)', async () => {
    const id = await campaign();
    const add = (n: number) => pool().query(
      `INSERT INTO agency_insights_carried_facets AS t (campaign_id, bucket_start, facet, key, agent_user_id, n)
       VALUES ($1, '2026-10-01T10:00:00Z', 'outcome', NULL, NULL, $2)
       ON CONFLICT (campaign_id, bucket_start, facet, key, agent_user_id) DO UPDATE SET n = t.n + EXCLUDED.n`, [id, n]);
    await add(2);
    await add(3);
    expect((await pool().query('SELECT n FROM agency_insights_carried_facets WHERE campaign_id = $1', [id])).rows).toEqual([{ n: '5' }]);
  });

  it('refuses a bucket that is not a 15-minute boundary', async () => {
    const id = await campaign();
    await expect(pool().query(
      `INSERT INTO agency_insights_carried_agents (campaign_id, bucket_start) VALUES ($1, '2026-10-01T10:07:00Z')`, [id]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('a campaign deleted takes its carried rows', async () => {
    const id = await campaign();
    await pool().query(`INSERT INTO agency_insights_carried_agents (campaign_id, bucket_start, dials) VALUES ($1, '2026-10-01T10:00:00Z', 1)`, [id]);
    await pool().query(`INSERT INTO agency_insights_carried_codes (campaign_id, bucket_start, dials) VALUES ($1, '2026-10-01T10:00:00Z', 1)`, [id]);
    await pool().query('DELETE FROM agency_campaigns WHERE id = $1', [id]);
    for (const t of TABLES) {
      expect((await pool().query(`SELECT count(*)::int AS n FROM agency_insights_carried_${t}`)).rows[0]).toEqual({ n: 0 });
    }
  });

  it('down drops the tables; up brings them back', async () => {
    await migrate('down', stepsDownTo(FILE));
    try {
      for (const t of TABLES) expect(await columns(`agency_insights_carried_${t}`)).toEqual([]);
      await migrate('up', 1);
      for (const t of TABLES) expect(await columns(`agency_insights_carried_${t}`)).toEqual(await columns(`agency_insights_rollup_${t}`));
    } finally {
      await migrate('up');
    }
  });
});
