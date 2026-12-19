// Real Postgres: migrations/0105_softphone_dnc_override_policy.sql (docs/security.md §1.1, SEC1–SEC4).
// globalSetup has applied every migration. Pins the settings column (type, nullability, default,
// comment), the partial index (columns, predicate), the Up's and Down's lock timeout, and down then
// up with rows in place: an account's choice goes with the column and reads false (supervisors only)
// after a down and up.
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

const FILE = '0105_softphone_dnc_override_policy.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agency_softphone_settings' AND column_name = 'agents_may_override_dnc'`);
  const r = rows[0];
  return r && `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`;
}

async function indexDef(): Promise<string | undefined> {
  const { rows } = await pool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_agency_manual_calls_dnc_override'`);
  return rows[0]?.indexdef;
}

function section(file: string, which: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const part = which === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return part.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function insertSettings(tenantId: string, accountId: string, extra = ''): Promise<void> {
  await pool().query(
    `INSERT INTO agency_softphone_settings (tenant_id, account_id${extra ? ', agents_may_override_dnc' : ''})
     VALUES ($1, $2${extra ? `, ${extra}` : ''})`, [tenantId, accountId]);
}

describe('0105 — the soft phone\'s DNC override policy', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds agents_may_override_dnc, boolean not null default false, commented', async () => {
    expect(await column()).toBe('boolean not null default false');
    const tenant = randomUUID();
    const off = randomUUID();
    const on = randomUUID();
    await insertSettings(tenant, off);
    await insertSettings(tenant, on, 'true');
    const { rows } = await pool().query<{ account_id: string; agents_may_override_dnc: boolean }>(
      'SELECT account_id, agents_may_override_dnc FROM agency_softphone_settings WHERE tenant_id = $1', [tenant]);
    expect(Object.fromEntries(rows.map((r) => [r.account_id, r.agents_may_override_dnc]))).toEqual({ [off]: false, [on]: true });
    await expect(pool().query('UPDATE agency_softphone_settings SET agents_may_override_dnc = NULL'))
      .rejects.toMatchObject({ code: '23502' });
    const { rows: [c] } = await pool().query<{ c: string | null }>(
      `SELECT col_description('agency_softphone_settings'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'agency_softphone_settings'::regclass AND attname = 'agents_may_override_dnc'`);
    expect(c!.c).toMatch(/SEC1/);
  });

  it('adds the partial index of an account\'s DNC overrides, newest first', async () => {
    expect(await indexDef()).toBe(
      'CREATE INDEX idx_agency_manual_calls_dnc_override ON public.agency_manual_calls USING btree '
      + '(tenant_id, account_id, created_at DESC) WHERE (dnc_override_entry_id IS NOT NULL)',
    );
  });

  it('down drops both; up adds them back, the column false on the rows already there', async () => {
    const tenant = randomUUID();
    const account = randomUUID();
    await insertSettings(tenant, account, 'true');
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      expect(await indexDef()).toBeUndefined();
      await migrate('up', 1);
      const { rows } = await pool().query(
        'SELECT agents_may_override_dnc FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2', [tenant, account]);
      expect(rows).toEqual([{ agents_may_override_dnc: false }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe('boolean not null default false');
    expect(await indexDef()).toMatch(/idx_agency_manual_calls_dnc_override/);
  });
});
