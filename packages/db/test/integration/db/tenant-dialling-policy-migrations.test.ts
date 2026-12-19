// Real Postgres: migrations/0109_tenant_dialling_policy.sql and 0110_account_calling_window.sql
// (docs/security.md §1.2, SEC10–SEC19), 0138_tenant_dialling_nanp_areas.sql (SEC14a: a NANP area
// outside the US and Canada, `1-876`, in the allow-list and the dialled list) and the repository
// over 0109. globalSetup has applied every
// migration. Pins the table and columns (types, defaults, CHECKs), the Up's and Down's lock
// timeout, down then up with rows in place, and the repository's upsert and first-dial note.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TenantDiallingPolicyRepository } from '../../../src/repositories/tenant-dialling-policy.repository.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAccount, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const repo = () => new TenantDiallingPolicyRepository(pool());

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const POLICY = '0109_tenant_dialling_policy.sql';
const WINDOW = '0110_account_calling_window.sql';
const NANP_AREAS = '0138_tenant_dialling_nanp_areas.sql';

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

async function columns(table: string): Promise<Record<string, string>> {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`, [table]);
  return Object.fromEntries(rows.map((r) => [r.column_name,
    `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`]));
}

async function refused(sql: string, params: unknown[], constraint: string): Promise<void> {
  await expect(pool().query(sql, params)).rejects.toMatchObject({ code: '23514', constraint });
}

describe('0109 — the tenant\'s dialling policy', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(POLICY, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(POLICY, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('has nullable policy columns (NULL = the platform default) and a not-null dialled list', async () => {
    expect(await columns('tenant_dialling_policy')).toMatchObject({
      calling_ceiling_start: 'time without time zone',
      calling_ceiling_end: 'time without time zone',
      allowed_calling_codes: 'ARRAY',
      max_abandonment_ceiling_pct: 'double precision',
      dialled_calling_codes: "ARRAY not null default '{}'::text[]",
    });
  });

  it('refuses a ceiling that is not start < end, or only half set', async () => {
    const t = await insertTenant();
    const sql = 'INSERT INTO tenant_dialling_policy (tenant_id, calling_ceiling_start, calling_ceiling_end) VALUES ($1, $2, $3)';
    await refused(sql, [t.id, '19:00', '08:00'], 'ck_tenant_dialling_policy_ceiling');
    await refused(sql, [t.id, '08:00', '08:00'], 'ck_tenant_dialling_policy_ceiling');
    await refused(sql, [t.id, '08:00', null], 'ck_tenant_dialling_policy_ceiling');
    await pool().query(sql, [t.id, '07:00', '24:00']);
  });

  it('refuses calling codes that are not 1–3 digits, or an empty list', async () => {
    const t = await insertTenant();
    const sql = 'INSERT INTO tenant_dialling_policy (tenant_id, allowed_calling_codes) VALUES ($1, $2::text[])';
    for (const bad of [[], ['+91'], ['0'], ['1234'], ['91', 'x']]) {
      await refused(sql, [t.id, bad], 'ck_tenant_dialling_policy_codes');
    }
    await pool().query(sql, [t.id, ['91', '1', '44']]);
  });

  it('refuses an abandonment maximum outside (0, 100]', async () => {
    const t = await insertTenant();
    const sql = 'INSERT INTO tenant_dialling_policy (tenant_id, max_abandonment_ceiling_pct) VALUES ($1, $2)';
    await refused(sql, [t.id, 0], 'ck_tenant_dialling_policy_abandonment');
    await refused(sql, [t.id, 100.5], 'ck_tenant_dialling_policy_abandonment');
    await pool().query(sql, [t.id, 15]);
  });

  it('goes with its tenant', async () => {
    const t = await insertTenant();
    await insertRow('tenant_dialling_policy', { tenant_id: t.id, allowed_calling_codes: ['91'] });
    await pool().query('DELETE FROM tenants WHERE id = $1', [t.id]);
    expect((await pool().query('SELECT 1 FROM tenant_dialling_policy')).rowCount).toBe(0);
  });

  it('down drops it (every tenant reads the defaults); up brings it back empty', async () => {
    const t = await insertTenant();
    await insertRow('tenant_dialling_policy', { tenant_id: t.id, allowed_calling_codes: ['91', '44'] });
    await migrate('down', stepsDownTo(POLICY));
    try {
      expect(await columns('tenant_dialling_policy')).toEqual({});
      await migrate('up', 1);
      expect((await pool().query('SELECT 1 FROM tenant_dialling_policy')).rowCount).toBe(0);
    } finally {
      await migrate('up');
    }
  });
});

describe('0110 — the account\'s own calling window', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(WINDOW, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(WINDOW, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds the window, all day every day in India by default, so the ceiling alone holds an account that never set it', async () => {
    const t = await insertTenant();
    const a = await insertAccount(t.id);
    const row = await insertRow('agency_call_settings', { tenant_id: t.id, account_id: a.id });
    expect(row).toMatchObject({
      calling_window_start: '00:00:00', calling_window_end: '24:00:00', calling_days: [1, 2, 3, 4, 5, 6, 7],
      default_timezone: 'Asia/Kolkata',
    });
  });

  it('refuses a day outside ISO 1–7, and a blank zone', async () => {
    const t = await insertTenant();
    const a = await insertAccount(t.id);
    const row = await insertRow('agency_call_settings', { tenant_id: t.id, account_id: a.id });
    await refused('UPDATE agency_call_settings SET calling_days = $2 WHERE id = $1', [row.id, [0, 1]], 'ck_agency_call_settings_calling_days');
    await refused('UPDATE agency_call_settings SET default_timezone = $2 WHERE id = $1', [row.id, '  '], 'ck_agency_call_settings_timezone');
  });

  it('down drops the four columns; up adds them back with the defaults on the rows there', async () => {
    const t = await insertTenant();
    const a = await insertAccount(t.id);
    const row = await insertRow('agency_call_settings', {
      tenant_id: t.id, account_id: a.id, calling_window_start: '09:00', calling_window_end: '18:00',
    });
    await migrate('down', stepsDownTo(WINDOW));
    try {
      expect(Object.keys(await columns('agency_call_settings'))).not.toContain('calling_window_start');
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT calling_window_start, calling_window_end FROM agency_call_settings WHERE id = $1', [row.id]);
      expect(rows).toEqual([{ calling_window_start: '00:00:00', calling_window_end: '24:00:00' }]);
    } finally {
      await migrate('up');
    }
  });
});

describe('0138 — a NANP area outside the US and Canada is its own entry (SEC14a)', () => {
  const allowSql = 'INSERT INTO tenant_dialling_policy (tenant_id, allowed_calling_codes) VALUES ($1, $2::text[])';
  const dialledSql = 'INSERT INTO tenant_dialling_policy (tenant_id, dialled_calling_codes) VALUES ($1, $2::text[])';

  it('Up and Down each start with a lock timeout', () => {
    expect(section(NANP_AREAS, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(NANP_AREAS, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('takes `1-876` beside country codes in both lists', async () => {
    const a = await insertTenant();
    await pool().query(allowSql, [a.id, ['1', '1-876', '1-242', '91']]);
    const b = await insertTenant();
    await pool().query(dialledSql, [b.id, ['44', '1-809']]);
  });

  it('still refuses anything else', async () => {
    const t = await insertTenant();
    for (const bad of [['1-87'], ['1-8766'], ['2-876'], ['1876'], ['1-076'], ['1-'], ['+1-876'], ['1 876']]) {
      await refused(allowSql, [t.id, bad], 'ck_tenant_dialling_policy_codes');
      await refused(dialledSql, [t.id, bad], 'ck_tenant_dialling_policy_dialled');
    }
  });

  it('down keeps a row that names an area and checks later writes as before; up takes it again', async () => {
    const t = await insertTenant();
    await pool().query(allowSql, [t.id, ['1', '1-876']]);
    await migrate('down', stepsDownTo(NANP_AREAS));
    try {
      const { rows } = await pool().query('SELECT allowed_calling_codes FROM tenant_dialling_policy WHERE tenant_id = $1', [t.id]);
      expect(rows).toEqual([{ allowed_calling_codes: ['1', '1-876'] }]);
      const other = await insertTenant();
      await refused(allowSql, [other.id, ['1-242']], 'ck_tenant_dialling_policy_codes');
      await migrate('up', 1);
      await pool().query(allowSql, [other.id, ['1-242']]);
    } finally {
      await migrate('up');
    }
  });
});

describe('TenantDiallingPolicyRepository', () => {
  it('reads null for a tenant with no row', async () => {
    const t = await insertTenant();
    expect(await repo().findByTenant(t.id)).toBeNull();
  });

  it('upserts only the keys a patch names; null puts one back to the default', async () => {
    const t = await insertTenant();
    const first = await repo().upsert(t.id, { calling_ceiling: { start: '07:30', end: '20:00' } }, null);
    expect(first).toMatchObject({ calling_ceiling_start: '07:30:00', calling_ceiling_end: '20:00:00', allowed_calling_codes: null });
    const second = await repo().upsert(t.id, { allowed_calling_codes: ['91', '44'], max_abandonment_ceiling_pct: 12 }, null);
    expect(second).toMatchObject({
      calling_ceiling_start: '07:30:00', allowed_calling_codes: ['91', '44'], max_abandonment_ceiling_pct: 12,
    });
    const reset = await repo().upsert(t.id, { calling_ceiling: null }, null);
    expect(reset).toMatchObject({ calling_ceiling_start: null, calling_ceiling_end: null, allowed_calling_codes: ['91', '44'] });
  });

  it('notes a dialled code once: true for the call that added it, false after', async () => {
    const t = await insertTenant();
    expect(await repo().recordDialledCode(t.id, '44')).toBe(true);
    expect(await repo().recordDialledCode(t.id, '44')).toBe(false);
    expect(await repo().recordDialledCode(t.id, '1')).toBe(true);
    const row = await repo().findByTenant(t.id);
    expect(row).toMatchObject({ dialled_calling_codes: ['44', '1'], allowed_calling_codes: null, calling_ceiling_start: null });
  });

  it('notes it once across concurrent first calls', async () => {
    const t = await insertTenant();
    const answers = await Promise.all(Array.from({ length: 6 }, () => repo().recordDialledCode(t.id, '971')));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect((await repo().findByTenant(t.id))?.dialled_calling_codes).toEqual(['971']);
  });

  it('notes a NANP area as its own destination (SEC14a)', async () => {
    const t = await insertTenant();
    expect(await repo().recordDialledCode(t.id, '1')).toBe(true);
    expect(await repo().recordDialledCode(t.id, '1-876')).toBe(true);
    expect((await repo().findByTenant(t.id))?.dialled_calling_codes).toEqual(['1', '1-876']);
  });
});
