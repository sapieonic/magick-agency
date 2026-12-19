// Real Postgres: migrations/0129_calls_destination_index.sql (docs/security.md SEC112): a tenant's
// call records to one number, which an erasure deletes. globalSetup has applied every migration.
// Pins the index by its definition, that a tenant's lookup of one number is planned on it, the
// invalid-index refusal, and down then up. That the server's own statement is planned on it is
// held in apps/server/test/integration/maintenance/customer-erasure.test.ts.
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool } from '../setup/test-utils.js';

afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0129_calls_destination_index.sql';
const NAME = 'idx_agency_calls_destination';
const DEFINITION = 'CREATE INDEX idx_agency_calls_destination ON public.agency_calls USING btree (tenant_id, destination_phone)';

async function indexDef(): Promise<string | undefined> {
  const { rows } = await getTestPool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [NAME]);
  return rows[0]?.indexdef;
}

describe('0129 — a tenant\'s call records to one number', () => {
  it('defines the index exactly', async () => {
    expect(await indexDef()).toBe(DEFINITION);
  });

  it('serves a tenant\'s lookup of one number', async () => {
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL session_replication_role = replica`);
      const tenant = randomUUID();
      await client.query(
        `INSERT INTO agency_calls (tenant_id, account_id, caller_id, destination_phone, provider, status)
         SELECT $1, $1, '+912200000000', '+91' || (7000000000 + n)::text, 'voicelink', 'completed'
           FROM generate_series(1, 20000) n`,
        [tenant],
      );
      await client.query('ANALYZE agency_calls');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT c.id FROM agency_calls c WHERE c.tenant_id = $1::uuid AND c.destination_phone = $2`,
        [tenant, '+917000000042'],
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(NAME);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('fails on an invalid index left under its name by a failed CREATE INDEX CONCURRENTLY', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const pool = getTestPool();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      await pool.query(`CREATE INDEX ${NAME} ON agency_calls (tenant_id, destination_phone)`);
      await pool.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${NAME}'::regclass`);
      await expect(migrate('up')).rejects.toThrow(new RegExp(`invalid index.*${NAME}`));
      const { rows } = await pool.query(`SELECT name FROM pgmigrations WHERE name = $1`, [FILE.replace(/\.sql$/, '')]);
      expect(rows).toEqual([]);
    } finally {
      await pool.query(`DROP INDEX IF EXISTS ${NAME}`);
      await migrate('up');
    }
    expect(await indexDef()).toBe(DEFINITION);
  });

  it('down drops it; up restores it', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await indexDef()).toBeUndefined();
    } finally {
      await migrate('up');
    }
    expect(await indexDef()).toBe(DEFINITION);
  });
});
