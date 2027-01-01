// Real Postgres: migrations/0121_contacts_source_contact_index.sql (docs/security.md SEC112): the
// retries made from a contact, which the foreign key looks up for each contact deleted. globalSetup
// has applied every migration. Pins the index by its definition, that the foreign key's own
// statement is planned on it (custom and generic plans), that deleting contacts never scans the
// roster, that every foreign key an erasure or the purge sets off has an index, the invalid-index
// refusal, and down then up.
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import type { PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool } from '../setup/test-utils.js';

afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0121_contacts_source_contact_index.sql';
const NAME = 'idx_agency_contacts_source_contact';
const DEFINITION = 'CREATE INDEX idx_agency_contacts_source_contact ON public.agency_contacts USING btree (source_contact_id) WHERE (source_contact_id IS NOT NULL)';

async function indexDef(): Promise<string | undefined> {
  const { rows } = await getTestPool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [NAME]);
  return rows[0]?.indexdef;
}

/** A campaign's 20,000 contacts and a retry campaign's copies of 200 of them, rolled back after. */
async function withRoster(run: (client: PoolClient, sources: string[]) => Promise<void>): Promise<void> {
  const client = await getTestPool().connect();
  try {
    await client.query('BEGIN');
    const tenant = randomUUID();
    const account = randomUUID();
    await client.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'T', $2)`, [tenant, `t-${tenant}`]);
    await client.query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'A', $3)`, [account, tenant, `a-${account}`]);
    const [first, retry] = [randomUUID(), randomUUID()];
    for (const id of [first, retry]) {
      await client.query(
        `INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids) VALUES ($1, $2, $3, $4, ARRAY['+912200000000'])`,
        [id, tenant, account, `C ${id}`]);
    }
    await client.query(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164)
       SELECT $1, $2, $3, '+91' || (7000000000 + n)::text FROM generate_series(1, 20000) n`, [first, tenant, account]);
    const { rows } = await client.query<{ source_contact_id: string }>(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, source_contact_id)
       SELECT $1, tenant_id, account_id, phone_e164, id FROM agency_contacts WHERE campaign_id = $2 ORDER BY id LIMIT 200
       RETURNING source_contact_id`, [retry, first]);
    await client.query('ANALYZE agency_contacts');
    await run(client, rows.map((r) => r.source_contact_id));
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('0121 — the retries made from a contact', () => {
  it('defines the index exactly', async () => {
    expect(await indexDef()).toBe(DEFINITION);
  });

  it.each(['force_custom_plan', 'force_generic_plan'])('serves the foreign key\'s own statement (%s)', async (mode) => {
    await withRoster(async (client, sources) => {
      await client.query(`SET LOCAL plan_cache_mode = ${mode}`);
      // As the ON DELETE SET NULL trigger writes it.
      await client.query(`PREPARE retries_of(uuid) AS UPDATE ONLY agency_contacts SET source_contact_id = NULL WHERE $1 = source_contact_id`);
      try {
        const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN EXECUTE retries_of('${sources[0]}')`);
        expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(NAME);
      } finally {
        await client.query('DEALLOCATE retries_of');
      }
    });
  });

  it('deletes contacts without a scan of the roster, and their retries stay with no source', async () => {
    await withRoster(async (client, sources) => {
      const scans = async () => Number((await client.query<{ n: string }>(
        `SELECT seq_scan AS n FROM pg_stat_xact_user_tables WHERE relname = 'agency_contacts'`)).rows[0]!.n);
      const doomed = sources.slice(0, 50);
      const before = await scans();
      const { rowCount } = await client.query('DELETE FROM agency_contacts WHERE id = ANY($1::uuid[])', [doomed]);
      expect(rowCount).toBe(50);
      expect(await scans() - before).toBe(0);
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agency_contacts WHERE source_contact_id IS NOT NULL');
      expect(rows[0]!.n).toBe(150);
    });
  });

  it('every foreign key to a table an erasure or the purge deletes from has an index led by its column', async () => {
    // A partial index counts only where it leaves out nothing but NULLs, which a key never looks for.
    const { rows } = await getTestPool().query<{ fk: string }>(
      `SELECT c.conrelid::regclass || '.' || a.attname AS fk
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f'
          AND c.confrelid IN ('agency_contacts'::regclass, 'agency_call_attempts'::regclass, 'agency_manual_calls'::regclass,
                              'agency_inbound_calls'::regclass, 'agency_calls'::regclass, 'agency_call_style'::regclass,
                              'agency_action_runs'::regclass)
          AND NOT EXISTS (
            SELECT 1 FROM pg_index i
             WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1] AND i.indisvalid
               AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = '(' || quote_ident(a.attname) || ' IS NOT NULL)'))
        ORDER BY 1`);
    expect(rows).toEqual([]);
  });

  it('fails on an invalid index left under its name by a failed CREATE INDEX CONCURRENTLY', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const pool = getTestPool();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      await pool.query(`CREATE INDEX ${NAME} ON agency_contacts (source_contact_id) WHERE source_contact_id IS NOT NULL`);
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
