// Real Postgres: migrations/0099_analysis_bulk_retry.sql (docs/call-log.md §11, CL56: a job a
// supervisor's bulk retry requeued is claimed after every other due job) and
// 0100_analysis_retry_index.sql (the index the retry's count and pick read). globalSetup has
// applied every migration. Pins the column (nullable, no default, so the ADD COLUMN rewrites
// nothing and every row already there reads null) and its comment, the lock timeout, no index in
// 0099, the index 0100 builds and the plan that reads it, and down then up.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { failedRetryWhere } from '../../../src/repositories/dialer-analysis-job.repository.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertWebrtcCall } from '../setup/factories.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0099_analysis_bulk_retry.sql';

async function column(): Promise<string | null> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'dialer_analysis_jobs' AND column_name = 'bulk_retry_at'`);
  const r = rows[0];
  return r ? `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}` : null;
}

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

function upStatements(file: string): string[] {
  const up = readFileSync(join(MIGRATIONS_DIR, file), 'utf8').split('-- Down Migration')[0]!.split('-- Up Migration')[1]!;
  return up.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

describe('0099 — dialer_analysis_jobs.bulk_retry_at', () => {
  it('is a nullable TIMESTAMPTZ with no default and a comment; a new job has none', async () => {
    expect(await column()).toBe('timestamp with time zone');
    const call = await insertWebrtcCall();
    const { rows } = await pool().query(
      `INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id) VALUES ($1, $2, $3) RETURNING bulk_retry_at`,
      [call.id, call.tenant_id, call.account_id]);
    expect(rows).toEqual([{ bulk_retry_at: null }]);
    const { rows: comment } = await pool().query<{ description: string | null }>(
      `SELECT col_description('dialer_analysis_jobs'::regclass, attnum) AS description
         FROM pg_attribute WHERE attrelid = 'dialer_analysis_jobs'::regclass AND attname = 'bulk_retry_at'`);
    expect(comment[0]!.description).toMatch(/CL56/);
  });

  it('starts its Up with a lock timeout, adds the column without a default, and builds no index', () => {
    expect(upStatements(FILE)).toEqual([
      "SET LOCAL lock_timeout = '10s'",
      'ALTER TABLE dialer_analysis_jobs ADD COLUMN IF NOT EXISTS bulk_retry_at TIMESTAMPTZ',
      expect.stringMatching(/^COMMENT ON COLUMN dialer_analysis_jobs\.bulk_retry_at IS/),
    ]);
  });

  it('down drops the column; up adds it back null on the rows already there', async () => {
    const call = await insertWebrtcCall();
    await pool().query(
      `INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status, bulk_retry_at)
       VALUES ($1, $2, $3, 'queued', now())`, [call.id, call.tenant_id, call.account_id]);
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeNull();
      await migrate('up', 1);
      expect(await column()).toBe('timestamp with time zone');
      const { rows } = await pool().query('SELECT status, bulk_retry_at FROM dialer_analysis_jobs WHERE call_id = $1', [call.id]);
      expect(rows).toEqual([{ status: 'queued', bulk_retry_at: null }]);
    } finally {
      await migrate('up');
    }
  });
});

const INDEX_FILE = '0100_analysis_retry_index.sql';
const INDEX = 'idx_dialer_analysis_jobs_retryable';
const INDEX_DEF =
  `CREATE INDEX ${INDEX} ON public.dialer_analysis_jobs USING btree (account_id, updated_at) `
  + "WHERE ((status)::text = ANY ((ARRAY['failed'::character varying, 'expired'::character varying])::text[]))";

async function indexDef(): Promise<string | null> {
  const { rows } = await pool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [INDEX]);
  return rows[0]?.indexdef ?? null;
}

describe('0100 — the summary retry\'s index of an account\'s failed and expired jobs', () => {
  it('defines the index exactly, in a file of its own after a lock timeout', async () => {
    expect(await indexDef()).toBe(INDEX_DEF);
    expect(upStatements(INDEX_FILE)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the retry\'s count reads the index on a seeded history, not a scan of the jobs', async () => {
    // An account's history: mostly completed jobs, a few failed ones.
    const call = await insertWebrtcCall();
    await pool().query(
      `INSERT INTO agency_calls (id, tenant_id, account_id, caller_id, destination_phone, provider, status, metadata, campaign_id)
       SELECT gen_random_uuid(), tenant_id, account_id, caller_id, destination_phone, provider, status, metadata, campaign_id
         FROM agency_calls, generate_series(1, 3000) WHERE id = $1`,
      [call.id]);
    await pool().query(
      `INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status)
       SELECT c.id, c.tenant_id, c.account_id, CASE WHEN n % 50 = 0 THEN 'failed' ELSE 'completed' END
         FROM (SELECT id, tenant_id, account_id, row_number() OVER (ORDER BY id) AS n FROM agency_calls) c`);
    await pool().query('ANALYZE dialer_analysis_jobs');
    await pool().query('ANALYZE agency_calls');
    const { where, params } = failedRetryWhere({
      tenantId: call.tenant_id, accountId: call.account_id, since: new Date(Date.now() - 86_400_000), attemptsTotalCeiling: 8,
    });
    const { rows } = await pool().query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT count(*) FROM dialer_analysis_jobs j JOIN agency_calls c ON c.id = j.call_id WHERE ${where}`, params);
    const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).toContain(INDEX);
    expect(plan).not.toMatch(/Seq Scan on dialer_analysis_jobs/);
  });

  it('fails on an invalid index left under its name by a failed CREATE INDEX CONCURRENTLY', async () => {
    await migrate('down', stepsDownTo(INDEX_FILE));
    try {
      await pool().query(`CREATE INDEX ${INDEX} ON dialer_analysis_jobs (account_id, updated_at) WHERE status IN ('failed', 'expired')`);
      await pool().query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEX}'::regclass`);
      await expect(migrate('up')).rejects.toThrow(new RegExp(`invalid index.*${INDEX}`));
      const { rows } = await pool().query(`SELECT name FROM pgmigrations WHERE name = $1`, [INDEX_FILE.replace(/\.sql$/, '')]);
      expect(rows).toEqual([]);
    } finally {
      await pool().query(`DROP INDEX IF EXISTS ${INDEX}`);
      await migrate('up');
    }
    expect(await indexDef()).toBe(INDEX_DEF);
  });

  it('down drops the index; up builds it again', async () => {
    await migrate('down', stepsDownTo(INDEX_FILE));
    try {
      expect(await indexDef()).toBeNull();
      expect(await column()).toBe('timestamp with time zone');
    } finally {
      await migrate('up');
    }
    expect(await indexDef()).toBe(INDEX_DEF);
  });
});
