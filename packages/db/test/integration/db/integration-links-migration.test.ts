// Real Postgres: migrations/0078_integration_links.sql (docs/integrations.md §2; wire shape
// AgencyIntegrationLink in packages/contracts/src/api/agency/integrations.ts). globalSetup has applied
// every migration. Pins agency_integration_links (columns, every CHECK both ways, the one-live-link
// unique index and the plan that reads it, the cascade from tenants), the lock timeout on Up and
// Down, then down and up again.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const FILE = '0078_integration_links.sql';
const TABLE = 'agency_integration_links';

let tenantId: string;
beforeEach(async () => {
  await truncateAll();
  tenantId = (await insertTenant()).id as string;
});
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const SEALED = { key_ciphertext: Buffer.from('ct'), key_wrapped_dek: Buffer.from('dek'), key_kek_id: 'env:v1' };

/** A valid live link of the account. */
function link(o: Record<string, unknown> = {}) {
  return insertRow(TABLE, {
    tenant_id: tenantId,
    account_id: ACCOUNT,
    provider: 'magickvoice',
    external_integration_id: 'int_1',
    external_integration_name: 'Agency link',
    external_account_id: 'acc_1',
    external_account_name: 'Collections',
    external_tenant_id: 'ten_1',
    external_tenant_name: 'Acme',
    external_key_id: 'key_1',
    key_prefix: 'mvk_live_3fa9c1',
    created_by: randomUUID(),
    updated_by: randomUUID(),
    ...SEALED,
    ...o,
  });
}

const DISCONNECTED = { status: 'disconnected', key_ciphertext: null, key_wrapped_dek: null, key_kek_id: null, disconnected_at: new Date() };

const refused = (constraint: string) => ({ code: '23514', constraint });

async function columns(table: string) {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return rows.map((r) => `${r.column_name} ${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`);
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await pool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef;
}

async function planOf(sql: string, params: unknown[]): Promise<string> {
  const client: PoolClient = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${sql}`, params);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

function statements(file: string, part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

describe('0078 — the MagickVoice integration link', () => {
  it('Up and Down start with the lock timeout (the tenant FK locks tenants)', () => {
    expect(statements(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns, and a valid link takes its defaults', async () => {
    // 0086 adds the signing secret's columns (`webhook_*`) and 0088 the events sweep's (`events_*`): each pinned by its own test.
    expect((await columns(TABLE)).filter((c) => !c.startsWith('webhook_') && !c.startsWith('events_'))).toEqual([
      'id uuid not null default gen_random_uuid()',
      'tenant_id uuid not null',
      'account_id uuid not null',
      'provider character varying not null',
      "status character varying not null default 'connected'::character varying",
      'external_integration_id text not null',
      'external_integration_name text not null',
      'external_account_id text not null',
      'external_account_name text not null',
      'external_tenant_id text not null',
      'external_tenant_name text not null',
      'external_key_id text not null',
      'key_prefix character varying not null',
      'key_version integer not null default 1',
      'key_ciphertext bytea',
      'key_wrapped_dek bytea',
      'key_kek_id character varying',
      "scopes jsonb not null default '[]'::jsonb",
      "capabilities jsonb not null default '{}'::jsonb",
      'last_verified_at timestamp with time zone',
      'last_checked_at timestamp with time zone not null default now()',
      'last_error_code character varying',
      'created_by uuid not null',
      'updated_by uuid not null',
      'created_at timestamp with time zone not null default now()',
      'updated_at timestamp with time zone not null default now()',
      'disconnected_at timestamp with time zone',
      'disconnected_by uuid',
    ]);
    expect(await link()).toMatchObject({ status: 'connected', key_version: 1, scopes: [], capabilities: {}, last_error_code: null });
  });

  it('provider, status and key version: closed and bounded', async () => {
    await expect(link({ provider: 'other' })).rejects.toMatchObject(refused('ck_agency_integration_links_provider'));
    await expect(link({ status: 'pending' })).rejects.toMatchObject(refused('ck_agency_integration_links_status'));
    await expect(link({ key_version: 0 })).rejects.toMatchObject(refused('ck_agency_integration_links_key_version'));
    await link({ status: 'failed', last_error_code: 'unauthenticated', key_version: 3 });
  });

  it('a live link holds all three sealed parts; a disconnected one none', async () => {
    for (const missing of ['key_ciphertext', 'key_wrapped_dek', 'key_kek_id']) {
      await expect(link({ [missing]: null })).rejects.toMatchObject(refused('ck_agency_integration_links_sealed'));
    }
    await expect(link({ ...DISCONNECTED, key_ciphertext: Buffer.from('ct') })).rejects.toMatchObject(refused('ck_agency_integration_links_sealed'));
    await expect(link({ ...DISCONNECTED, key_kek_id: 'env:v1' })).rejects.toMatchObject(refused('ck_agency_integration_links_sealed'));
    await link(DISCONNECTED);
  });

  it('disconnected_at is set exactly when disconnected, and disconnected_by only with it', async () => {
    await expect(link({ ...DISCONNECTED, disconnected_at: null })).rejects.toMatchObject(refused('ck_agency_integration_links_disconnected'));
    await expect(link({ disconnected_at: new Date() })).rejects.toMatchObject(refused('ck_agency_integration_links_disconnected'));
    await expect(link({ disconnected_by: randomUUID() })).rejects.toMatchObject(refused('ck_agency_integration_links_disconnected'));
    await link({ ...DISCONNECTED, disconnected_by: randomUUID() });
  });

  it('scopes is an array and capabilities an object', async () => {
    await expect(link({ scopes: '{}' })).rejects.toMatchObject(refused('ck_agency_integration_links_scopes'));
    await expect(link({ capabilities: '[]' })).rejects.toMatchObject(refused('ck_agency_integration_links_capabilities'));
    await link({ scopes: JSON.stringify(['messaging.send']), capabilities: JSON.stringify({ integrations: true }) });
  });

  it('one live link per account and provider; ended links do not count', async () => {
    await link();
    await expect(link()).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_integration_links_live' });
    await expect(link({ status: 'failed' })).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_integration_links_live' });
    await link(DISCONNECTED);
    await link(DISCONNECTED);
    // Another account of the tenant, and the same account id in another tenant.
    await link({ account_id: randomUUID() });
    const other = (await insertTenant()).id as string;
    await link({ tenant_id: other });
    expect(await indexDef('uq_agency_integration_links_live')).toBe(
      'CREATE UNIQUE INDEX uq_agency_integration_links_live ON public.agency_integration_links USING btree (tenant_id, account_id, provider) '
      + "WHERE ((status)::text <> 'disconnected'::text)");
    const plan = await planOf(
      `SELECT id FROM agency_integration_links WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND provider = 'magickvoice'
          AND status <> 'disconnected'`, [tenantId, ACCOUNT]);
    expect(plan).toMatch(/uq_agency_integration_links_live/);
  });

  it('deleting the tenant deletes its links', async () => {
    await link();
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    const { rows } = await pool().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${TABLE}`);
    expect(rows[0]!.n).toBe(0);
  });

  it('down drops the table; up re-applies', async () => {
    await link();
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      const { rows } = await pool().query(`SELECT 1 FROM pg_tables WHERE tablename = '${TABLE}'`);
      expect(rows).toEqual([]);
    } finally {
      await migrate('up');
    }
    expect((await columns(TABLE)).filter((c) => !c.startsWith('webhook_') && !c.startsWith('events_')).length).toBe(28);
    expect(await indexDef('uq_agency_integration_links_live')).toBeDefined();
  });
});
