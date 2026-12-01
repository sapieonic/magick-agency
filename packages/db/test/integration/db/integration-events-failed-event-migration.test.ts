// Real Postgres: migrations/0089_integration_link_events_failed_event.sql (docs/integrations.md
// MV121 amended, MV157). globalSetup has applied every migration. Pins the two columns, their
// CHECKs both ways, the lock timeout on Up and Down, then down and up again.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const FILE = '0089_integration_link_events_failed_event.sql';
const COLUMNS = ['events_apply_failed_event_id', 'events_apply_passed_event_ids'];

let tenantId: string;
beforeEach(async () => {
  await truncateAll();
  tenantId = (await insertTenant()).id as string;
});
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

function link(o: Record<string, unknown> = {}) {
  return insertRow('agency_integration_links', {
    tenant_id: tenantId, account_id: ACCOUNT, provider: 'magickvoice',
    external_integration_id: 'int_1', external_integration_name: 'Agency link', external_account_id: 'acc_1',
    external_account_name: 'Collections', external_tenant_id: 'ten_1', external_tenant_name: 'Acme', external_key_id: 'key_1',
    key_prefix: 'mvk_live_3fa9c1', created_by: randomUUID(), updated_by: randomUUID(),
    key_ciphertext: Buffer.from('ct'), key_wrapped_dek: Buffer.from('dek'), key_kek_id: 'env:v1', ...o,
  });
}

async function columns() {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agency_integration_links' AND column_name = ANY($1::text[])
      ORDER BY ordinal_position`, [COLUMNS]);
  return rows.map((r) => `${r.column_name} ${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`);
}

function statements(part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

describe('0089 — which event the sweep\'s apply failures are of, and the events gone past', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns: the event nullable, the list empty by default; NULL and empty on a new link', async () => {
    expect(await columns()).toEqual([
      'events_apply_failed_event_id text',
      "events_apply_passed_event_ids ARRAY not null default '{}'::text[]",
    ]);
    expect(await link()).toMatchObject({ events_apply_failed_event_id: null, events_apply_passed_event_ids: [] });
  });

  it('the event is 1 to 128 characters, or none; at most 100 events gone past', async () => {
    await expect(link({ events_apply_failed_event_id: 'e'.repeat(128), events_apply_passed_event_ids: Array.from({ length: 100 }, (_, i) => `evt_${i}`) }))
      .resolves.toBeDefined();
    await truncateAll();
    tenantId = (await insertTenant()).id as string;
    await expect(link({ events_apply_failed_event_id: '' })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_apply_failed' });
    await expect(link({ events_apply_failed_event_id: 'e'.repeat(129) })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_apply_failed' });
    await expect(link({ events_apply_passed_event_ids: Array.from({ length: 101 }, (_, i) => `evt_${i}`) }))
      .rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_apply_passed' });
  });
});

describe('0089 down, then up', () => {
  it('down drops the columns and the CHECKs, and puts 0088\'s comment back; up re-applies', async () => {
    await link({ events_apply_failed_event_id: 'evt_1', events_apply_passed_event_ids: ['evt_0'] });
    const comment = async () => (await pool().query(
      `SELECT col_description('agency_integration_links'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'agency_integration_links'::regclass AND attname = 'events_apply_failures'`)).rows[0]!.c as string;
    expect(await comment()).toContain('MV157');
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await columns()).toEqual([]);
      const { rows } = await pool().query(`SELECT 1 FROM pg_constraint WHERE conname IN ('ck_agency_integration_links_events_apply_failed', 'ck_agency_integration_links_events_apply_passed')`);
      expect(rows).toEqual([]);
      expect(await comment()).not.toContain('MV157');
    } finally {
      await migrate('up');
    }
    expect(await columns()).toHaveLength(2);
  });
});
