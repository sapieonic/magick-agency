// Real Postgres: migrations/0110_super_admin_mfa.sql (docs/security.md §3, SEC40–SEC47).
// globalSetup has applied every migration. Pins the new super_admins columns (types, defaults,
// CHECKs), the recovery-code table (hash shape, one row per code, cascade with the admin), the
// Up's and Down's lock timeout, and down then up with an admin in place: the admin keeps their
// password, and comes back on token version 1, not enrolled.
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

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0110_super_admin_mfa.sql';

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

async function columns(): Promise<Record<string, string>> {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'super_admins'
        AND (column_name = 'token_version' OR column_name LIKE 'mfa\\_%')`);
  return Object.fromEntries(rows.map((r) => [r.column_name,
    `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`]));
}

async function insertAdmin(): Promise<string> {
  const id = randomUUID();
  await pool().query(`INSERT INTO super_admins (id, email, password_hash, name) VALUES ($1, $2, 'hash', 'Ops')`, [id, `${id}@example.com`]);
  return id;
}

describe('0110 — super-admin two-step sign-in and token version', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds the columns: token_version 1, not enrolled, nothing sealed', async () => {
    expect(await columns()).toEqual({
      token_version: 'integer not null default 1',
      mfa_kek_id: 'text',
      mfa_wrapped_dek: 'bytea',
      mfa_secret_ciphertext: 'bytea',
      mfa_secret_version: 'integer not null default 0',
      mfa_enabled_at: 'timestamp with time zone',
      mfa_last_used_step: 'bigint',
    });
    const id = await insertAdmin();
    const { rows } = await pool().query('SELECT token_version, mfa_enabled_at, mfa_secret_version FROM super_admins WHERE id = $1', [id]);
    expect(rows).toEqual([{ token_version: 1, mfa_enabled_at: null, mfa_secret_version: 0 }]);
  });

  it('the sealed columns go together, enabled needs a secret, versions stay in range', async () => {
    const id = await insertAdmin();
    await expect(pool().query(`UPDATE super_admins SET mfa_kek_id = 'env:v1' WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'chk_super_admins_mfa_sealed_together' });
    await expect(pool().query(`UPDATE super_admins SET mfa_enabled_at = NOW() WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'chk_super_admins_mfa_enabled_has_secret' });
    await expect(pool().query(`UPDATE super_admins SET token_version = 0 WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'chk_super_admins_token_version' });
    await expect(pool().query(`UPDATE super_admins SET mfa_secret_version = -1 WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'chk_super_admins_mfa_secret_version' });
    await pool().query(
      `UPDATE super_admins SET mfa_kek_id = 'env:v1', mfa_wrapped_dek = '\\x00', mfa_secret_ciphertext = '\\x00', mfa_enabled_at = NOW()
        WHERE id = $1`, [id]);
  });

  it('recovery codes: a SHA-256 hex hash, unique per admin, deleted with the admin', async () => {
    const id = await insertAdmin();
    const hash = 'a'.repeat(64);
    await pool().query('INSERT INTO super_admin_recovery_codes (admin_id, code_hash) VALUES ($1, $2)', [id, hash]);
    await expect(pool().query('INSERT INTO super_admin_recovery_codes (admin_id, code_hash) VALUES ($1, $2)', [id, hash]))
      .rejects.toMatchObject({ code: '23505', constraint: 'uq_sa_recovery_code' });
    await expect(pool().query('INSERT INTO super_admin_recovery_codes (admin_id, code_hash) VALUES ($1, $2)', [id, 'ABCD-EFGH-JKLM-NPQR']))
      .rejects.toMatchObject({ code: '23514', constraint: 'chk_sa_recovery_code_hash' });
    await pool().query('DELETE FROM super_admins WHERE id = $1', [id]);
    const { rows } = await pool().query('SELECT count(*)::int AS n FROM super_admin_recovery_codes');
    expect(rows[0].n).toBe(0);
  });

  it('down drops them; up adds them back with the admin on version 1, not enrolled', async () => {
    const id = await insertAdmin();
    await pool().query(
      `UPDATE super_admins SET token_version = 7, mfa_kek_id = 'env:v1', mfa_wrapped_dek = '\\x00', mfa_secret_ciphertext = '\\x00',
              mfa_secret_version = 2, mfa_enabled_at = NOW() WHERE id = $1`, [id]);
    await pool().query('INSERT INTO super_admin_recovery_codes (admin_id, code_hash) VALUES ($1, $2)', [id, 'b'.repeat(64)]);
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await columns()).toEqual({});
      const t = await pool().query(`SELECT to_regclass('public.super_admin_recovery_codes') AS t`);
      expect(t.rows[0].t).toBeNull();
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT password_hash, token_version, mfa_enabled_at FROM super_admins WHERE id = $1', [id]);
      expect(rows).toEqual([{ password_hash: 'hash', token_version: 1, mfa_enabled_at: null }]);
    } finally {
      await migrate('up');
    }
    expect(Object.keys(await columns())).toHaveLength(7);
  });
});
