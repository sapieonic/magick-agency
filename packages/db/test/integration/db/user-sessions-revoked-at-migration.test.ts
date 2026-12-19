// Real Postgres: migrations/0109_user_sessions_revoked_at.sql (docs/security.md SEC21).
// globalSetup has applied every migration. Pins the column (type, nullability, comment), the Up's
// and Down's lock timeout, and down then up with rows in place: a revocation recorded before a down
// is gone after it (the column goes), and the row itself is untouched.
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

const FILE = '0109_user_sessions_revoked_at.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'sessions_revoked_at'`);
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

async function insertUser(): Promise<string> {
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO users (firebase_uid, email) VALUES ('uid-' || gen_random_uuid(), 'a@example.test') RETURNING id`);
  return rows[0]!.id;
}

describe('0109 — a person\'s sign-out everywhere', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds sessions_revoked_at, a nullable timestamptz with no default, commented', async () => {
    expect(await column()).toBe('timestamp with time zone');
    const id = await insertUser();
    const { rows } = await pool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [id]);
    expect(rows).toEqual([{ sessions_revoked_at: null }]);
    const c = await pool().query<{ c: string | null }>(
      `SELECT col_description('users'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'users'::regclass AND attname = 'sessions_revoked_at'`);
    expect(c.rows[0]!.c).toMatch(/SEC21/);
  });

  it('down drops it; up adds it back empty on the rows already there', async () => {
    const id = await insertUser();
    await pool().query('UPDATE users SET sessions_revoked_at = now() WHERE id = $1', [id]);
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [id]);
      expect(rows).toEqual([{ sessions_revoked_at: null }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe('timestamp with time zone');
  });
});
