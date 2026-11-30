// Real Postgres: migrations/0085_action_run_unclear_index.sql (docs/integrations.md MV98).
// globalSetup has applied every migration. Pins the index the automation worker's sweep after a
// Stop reads, by its definition, that a pick of the sweep's shape can use it (the server's own
// statement, `ACTION_RUN_UNCLEAR_SWEEP_SQL`, lives in apps/server, B12, and its plan on this index is
// pinned there, in `test/integration/agency/action-run-unclear-after-stop.test.ts`), the
// invalid-index refusal, the lock timeout, and down then up.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool } from '../setup/test-utils.js';

afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0085_action_run_unclear_index.sql';
const INDEX = 'idx_agency_action_runs_unclear';

function statements(part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await getTestPool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef;
}

async function plan(sql: string, values: unknown[]): Promise<string> {
  const client = await getTestPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, values);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('0085 — the index of the runs whose send is unclear', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('keyed by campaign, partial on an unfinished run whose send is unclear', async () => {
    expect(await indexDef(INDEX)).toBe(
      `CREATE INDEX ${INDEX} ON public.agency_action_runs USING btree (campaign_id) `
      + "WHERE (send_unclear AND ((status)::text = ANY ((ARRAY['pending'::character varying, 'sending'::character varying])::text[])))");
  });

  it("a pick of the sweep's shape can use it", async () => {
    expect(await plan(
      `SELECT r.id FROM agency_action_runs r JOIN agency_campaigns k ON k.id = r.campaign_id
        WHERE r.send_unclear AND r.status IN ('pending', 'sending') AND r.attempt_id IS NOT NULL
          AND k.status IN ('stopping', 'stopped')
          AND COALESCE(k.stopping_at, k.ended_at) <= now() - make_interval(hours => $1::int)
        ORDER BY r.id LIMIT 500`,
      [24],
    )).toContain(INDEX);
  });

  it('fails on an invalid index left under its name by a failed CREATE INDEX CONCURRENTLY', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const pool = getTestPool();
    const before = await indexDef(INDEX);
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      await pool.query(`CREATE INDEX ${INDEX} ON agency_action_runs (campaign_id) WHERE send_unclear AND status IN ('pending', 'sending')`);
      await pool.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEX}'::regclass`);
      await expect(migrate('up')).rejects.toThrow(new RegExp(`invalid index.*${INDEX}`));
      const { rows } = await pool.query(`SELECT name FROM pgmigrations WHERE name = $1`, [FILE.replace(/\.sql$/, '')]);
      expect(rows).toEqual([]);
    } finally {
      await pool.query(`DROP INDEX IF EXISTS ${INDEX}`);
      await migrate('up');
    }
    expect(await indexDef(INDEX)).toBe(before);
  });

  it('down drops it; up restores it', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await indexDef(INDEX)).toBeUndefined();
    } finally {
      await migrate('up');
    }
    expect(await indexDef(INDEX)).toBeDefined();
  });
});
