// Real Postgres: migrations/0120_dnc_erasure_hold.sql (docs/security.md §6, SEC9a, SEC113).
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

const FILE = '0120_dnc_erasure_hold.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'dnc_entries' AND column_name = 'erasure_held_at'`);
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

async function tenant(): Promise<string> {
  const id = randomUUID();
  await pool().query(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [id, `t-${id.slice(0, 8)}`]);
  return id;
}

describe('0120 — an erasure holds an entry already there', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds erasure_held_at, a nullable timestamptz with no default, commented', async () => {
    expect(await column()).toBe('timestamp with time zone');
    const { rows: [c] } = await pool().query<{ c: string | null }>(
      `SELECT col_description('dnc_entries'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'dnc_entries'::regclass AND attname = 'erasure_held_at'`);
    expect(c!.c).toMatch(/SEC9a/);
  });

  it('is no part of the scope: a second row of the scope conflicts on uq_dnc_scope, held or not', async () => {
    const t = await tenant();
    const insert = (held: Date | null) => pool().query(
      `INSERT INTO dnc_entries (tenant_id, phone_e164, source, erasure_held_at) VALUES ($1, '+919820000001', 'agent', $2)`, [t, held]);
    await insert(new Date());
    await expect(insert(null)).rejects.toMatchObject({ code: '23505' });
  });

  it('down drops it; up adds it back, NULL on the rows already there', async () => {
    const t = await tenant();
    await pool().query(
      `INSERT INTO dnc_entries (tenant_id, phone_e164, source, erasure_held_at) VALUES ($1, '+919820000002', 'agent', now())`, [t]);
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT erasure_held_at FROM dnc_entries WHERE tenant_id = $1', [t]);
      expect(rows).toEqual([{ erasure_held_at: null }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe('timestamp with time zone');
  });
});
