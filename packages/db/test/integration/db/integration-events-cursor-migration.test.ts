// Real Postgres: migrations/0088_integration_link_events_cursor.sql (docs/integrations.md
// MV120–MV125). globalSetup has applied every migration. Pins the link's events-sweep columns, the
// cursor's CHECK both ways, the lock timeout on Up and Down, then down and up again.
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
const FILE = '0088_integration_link_events_cursor.sql';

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

/** 0089 adds two `events_apply_` columns of its own (`integration-events-failed-event-migration.test.ts`). */
const LATER = new Set(['events_apply_failed_event_id', 'events_apply_passed_event_ids']);

async function columns(prefix: string) {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agency_integration_links' ORDER BY ordinal_position`);
  return rows.filter((r) => r.column_name.startsWith(prefix) && !LATER.has(r.column_name))
    .map((r) => `${r.column_name} ${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`);
}

function statements(part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

describe('0088 — the events sweep\'s place on a link', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns: nullable but the failures, 0 by default; NULL and 0 on a new link', async () => {
    expect(await columns('events_')).toEqual([
      'events_cursor text',
      'events_claimed_at timestamp with time zone',
      'events_polled_at timestamp with time zone',
      'events_poll_error character varying',
      'events_apply_failures smallint not null default 0',
      'events_retry_at timestamp with time zone',
    ]);
    expect(await link()).toMatchObject({
      events_cursor: null, events_claimed_at: null, events_polled_at: null, events_poll_error: null, events_apply_failures: 0, events_retry_at: null,
    });
  });

  it('the apply failures are 0 or more', async () => {
    await expect(link({ events_apply_failures: -1 })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_apply_failures' });
    await expect(link({ events_apply_failures: 5 })).resolves.toBeDefined();
  });

  it('the cursor is 1 to 2048 characters, or none; the error at most 64', async () => {
    await expect(link({ events_cursor: 'c'.repeat(2048), events_poll_error: 'e'.repeat(64) })).resolves.toBeDefined();
    await truncateAll();
    tenantId = (await insertTenant()).id as string;
    await expect(link({ events_cursor: '' })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_cursor' });
    await expect(link({ events_cursor: 'c'.repeat(2049) })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_integration_links_events_cursor' });
    await expect(link({ events_poll_error: 'e'.repeat(65) })).rejects.toMatchObject({ code: '22001' });
  });
});

describe('0088 down, then up', () => {
  it('down drops the columns and the CHECK; up re-applies', async () => {
    await link({ events_cursor: 'evt_1' });
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await columns('events_')).toEqual([]);
      const { rows } = await pool().query(`SELECT 1 FROM pg_constraint WHERE conname LIKE 'ck_agency_integration_links_events_%'`);
      expect(rows).toEqual([]);
    } finally {
      await migrate('up');
    }
    expect(await columns('events_')).toHaveLength(6);
  });
});
