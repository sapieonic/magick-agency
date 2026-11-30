// Real Postgres: migrations/0086_integration_link_signing_secret.sql and 0087_integration_events.sql
// (docs/integrations.md MV106–MV114). globalSetup has applied every migration. Pins the link's
// signing-secret columns and their CHECKs both ways, the events table (its de-dup key, its CHECKs,
// the purge's index and the cascade from the link), the lock timeout on Up and Down, then down and
// up again.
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
const SECRET_FILE = '0086_integration_link_signing_secret.sql';
const EVENTS_FILE = '0087_integration_events.sql';

let tenantId: string;
beforeEach(async () => {
  await truncateAll();
  tenantId = (await insertTenant()).id as string;
});
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const SEALED = { key_ciphertext: Buffer.from('ct'), key_wrapped_dek: Buffer.from('dek'), key_kek_id: 'env:v1' };
const SECRET = {
  webhook_secret_ciphertext: Buffer.from('sct'), webhook_secret_wrapped_dek: Buffer.from('sdek'), webhook_secret_kek_id: 'env:v1',
  webhook_secret_fingerprint: '3fa9c1d2e4b5', webhook_secret_set_at: new Date(), webhook_secret_version: 2,
};
const PREVIOUS = {
  webhook_previous_secret_ciphertext: Buffer.from('pct'), webhook_previous_secret_wrapped_dek: Buffer.from('pdek'),
  webhook_previous_secret_kek_id: 'env:v1', webhook_previous_secret_version: 1, webhook_previous_secret_until: new Date(Date.now() + 3600_000),
};

function link(o: Record<string, unknown> = {}) {
  return insertRow('agency_integration_links', {
    tenant_id: tenantId, account_id: ACCOUNT, provider: 'magickvoice',
    external_integration_id: 'int_1', external_integration_name: 'Agency link', external_account_id: 'acc_1',
    external_account_name: 'Collections', external_tenant_id: 'ten_1', external_tenant_name: 'Acme', external_key_id: 'key_1',
    key_prefix: 'mvk_live_3fa9c1', created_by: randomUUID(), updated_by: randomUUID(), ...SEALED, ...o,
  });
}

const refused = (constraint: string) => ({ code: '23514', constraint });

async function columns(table: string, prefix = '') {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return rows.filter((r) => r.column_name.startsWith(prefix))
    .map((r) => `${r.column_name} ${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`);
}

function statements(file: string, part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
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

describe('0086 — the link\'s signing secret', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements(SECRET_FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements(SECRET_FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns: all nullable but the version, 0 by default', async () => {
    expect(await columns('agency_integration_links', 'webhook_')).toEqual([
      'webhook_secret_ciphertext bytea',
      'webhook_secret_wrapped_dek bytea',
      'webhook_secret_kek_id character varying',
      'webhook_secret_fingerprint character varying',
      'webhook_secret_set_at timestamp with time zone',
      'webhook_secret_version integer not null default 0',
      'webhook_previous_secret_ciphertext bytea',
      'webhook_previous_secret_wrapped_dek bytea',
      'webhook_previous_secret_kek_id character varying',
      'webhook_previous_secret_version integer',
      'webhook_previous_secret_until timestamp with time zone',
    ]);
    const row = await link();
    expect(row).toMatchObject({ webhook_secret_version: 0, webhook_secret_ciphertext: null });
  });

  it('takes a current secret, and a previous one beside it', async () => {
    await expect(link({ ...SECRET })).resolves.toBeDefined();
    await truncateAll();
    tenantId = (await insertTenant()).id as string;
    await expect(link({ ...SECRET, ...PREVIOUS })).resolves.toBeDefined();
  });

  it('the current secret is all five columns or none, and at version 1 or more', async () => {
    for (const [key, value] of [['webhook_secret_wrapped_dek', null], ['webhook_secret_kek_id', null], ['webhook_secret_fingerprint', null], ['webhook_secret_set_at', null]] as const) {
      await expect(link({ ...SECRET, [key]: value }), key).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_secret'));
    }
    await expect(link({ webhook_secret_fingerprint: 'abc' })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_secret'));
    await expect(link({ ...SECRET, webhook_secret_version: 0 })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_secret'));
  });

  it('the previous secret is all five or none, only beside a current one, at an older version', async () => {
    await expect(link({ ...SECRET, ...PREVIOUS, webhook_previous_secret_until: null })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_previous'));
    await expect(link({ ...PREVIOUS, webhook_secret_version: 2 })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_previous'));
    await expect(link({ ...SECRET, ...PREVIOUS, webhook_previous_secret_version: 2 })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_version'));
    await expect(link({ webhook_secret_version: -1 })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_version'));
  });

  it('a disconnected link holds no secret', async () => {
    const DISCONNECTED = { status: 'disconnected', key_ciphertext: null, key_wrapped_dek: null, key_kek_id: null, disconnected_at: new Date() };
    await expect(link({ ...DISCONNECTED, ...SECRET })).rejects.toMatchObject(refused('ck_agency_integration_links_webhook_disconnected'));
    await expect(link(DISCONNECTED)).resolves.toBeDefined();
  });
});

describe('0087 — the receiver\'s events', () => {
  it('Up and Down start with the lock timeout (the FK locks the links)', () => {
    expect(statements(EVENTS_FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements(EVENTS_FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns; one row per link and event id (the de-dup key)', async () => {
    expect(await columns('agency_integration_events')).toEqual([
      'link_id uuid not null',
      'event_id text not null',
      'tenant_id uuid not null',
      'account_id uuid not null',
      'event_type character varying not null',
      'result character varying not null',
      'received_at timestamp with time zone not null default now()',
    ]);
    const l = await link();
    const row = { link_id: l.id, event_id: 'evt_1', tenant_id: tenantId, account_id: ACCOUNT, event_type: 'message.read', result: 'applied' };
    await insertRow('agency_integration_events', row);
    await expect(insertRow('agency_integration_events', row)).rejects.toMatchObject({ code: '23505', constraint: 'pk_agency_integration_events' });
    const again = await pool().query(
      `INSERT INTO agency_integration_events (link_id, event_id, tenant_id, account_id, event_type, result)
       VALUES ($1, 'evt_1', $2, $3, 'message.read', 'applied') ON CONFLICT (link_id, event_id) DO NOTHING`, [l.id, tenantId, ACCOUNT]);
    expect(again.rowCount).toBe(0);
    // Another link may hold the same event id.
    const other = await link({ account_id: randomUUID() });
    await expect(insertRow('agency_integration_events', { ...row, link_id: other.id })).resolves.toBeDefined();
  });

  it('CHECKs: an empty or over-long event id, a result off the list', async () => {
    const l = await link();
    const row = { link_id: l.id, tenant_id: tenantId, account_id: ACCOUNT, event_type: 'message.read' };
    await expect(insertRow('agency_integration_events', { ...row, event_id: '', result: 'applied' })).rejects.toMatchObject(refused('ck_agency_integration_events_event_id'));
    await expect(insertRow('agency_integration_events', { ...row, event_id: 'x'.repeat(129), result: 'applied' })).rejects.toMatchObject(refused('ck_agency_integration_events_event_id'));
    await expect(insertRow('agency_integration_events', { ...row, event_id: 'e', result: 'duplicate' })).rejects.toMatchObject(refused('ck_agency_integration_events_result'));
  });

  it('the purge reads idx_agency_integration_events_received; a link\'s rows go with it', async () => {
    expect(await planOf('SELECT link_id FROM agency_integration_events WHERE received_at < $1 ORDER BY received_at LIMIT 10', [new Date()]))
      .toContain('idx_agency_integration_events_received');
    const l = await link();
    await insertRow('agency_integration_events', { link_id: l.id, event_id: 'e', tenant_id: tenantId, account_id: ACCOUNT, event_type: 't', result: 'ignored' });
    await pool().query('DELETE FROM agency_integration_links WHERE id = $1', [l.id]);
    const { rows } = await pool().query('SELECT count(*)::int AS n FROM agency_integration_events');
    expect(rows[0]!.n).toBe(0);
  });
});

describe('0086 and 0087 down, then up', () => {
  it('down drops the events table and the secret\'s columns; up re-applies', async () => {
    await link({ ...SECRET });
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(SECRET_FILE));
    try {
      const { rows } = await pool().query(`SELECT 1 FROM pg_tables WHERE tablename = 'agency_integration_events'`);
      expect(rows).toEqual([]);
      expect(await columns('agency_integration_links', 'webhook_')).toEqual([]);
    } finally {
      await migrate('up');
    }
    expect(await columns('agency_integration_links', 'webhook_')).toHaveLength(11);
    expect((await columns('agency_integration_events')).length).toBe(7);
  });
});
