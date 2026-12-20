// Real Postgres: migrations/0106_dnc_entry_origin_campaign.sql (docs/security.md §1.1, SEC5).
// globalSetup has applied every migration. Pins the column (type, nullable, no default, comment),
// the Up's and Down's lock timeout, that the column is no part of a row's scope (`uq_dnc_scope`
// ignores it), and down then up with rows in place.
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

const FILE = '0106_dnc_entry_origin_campaign.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'dnc_entries' AND column_name = 'origin_campaign_id'`);
  const r = rows[0];
  return r && `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`;
}

function section(file: string, which: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const part = which === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return part.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** An account row for the tenant, as `dnc_entries.account_id`'s foreign key needs. */
async function account(tenant: string): Promise<string> {
  const id = randomUUID();
  await pool().query(
    `INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT DO NOTHING`, [tenant, `t-${tenant.slice(0, 8)}`]);
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'A', $3)`, [id, tenant, `a-${id.slice(0, 8)}`]);
  return id;
}

describe('0106 — the campaign an account-wide agent mark came from', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds origin_campaign_id, a nullable uuid with no default, commented', async () => {
    expect(await column()).toBe('uuid');
    const { rows: [c] } = await pool().query<{ c: string | null }>(
      `SELECT col_description('dnc_entries'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'dnc_entries'::regclass AND attname = 'origin_campaign_id'`);
    expect(c!.c).toMatch(/SEC5/);
  });

  it('is no part of the scope: a second mark of the account from another campaign conflicts on uq_dnc_scope', async () => {
    const tenant = randomUUID();
    const acc = await account(tenant);
    const insert = (origin: string) => pool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, added_by, origin_campaign_id)
       VALUES ($1, $2, NULL, '+919820000001', 'agent', 'u', $3)`, [tenant, acc, origin]);
    await insert(randomUUID());
    await expect(insert(randomUUID())).rejects.toMatchObject({ code: '23505' });
  });

  it('down drops it; up adds it back, NULL on the rows already there', async () => {
    const tenant = randomUUID();
    const acc = await account(tenant);
    await pool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, phone_e164, source, added_by, origin_campaign_id)
       VALUES ($1, $2, '+919820000002', 'agent', 'u', $3)`, [tenant, acc, randomUUID()]);
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT origin_campaign_id FROM dnc_entries WHERE tenant_id = $1', [tenant]);
      expect(rows).toEqual([{ origin_campaign_id: null }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe('uuid');
  });
});
