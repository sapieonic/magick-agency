// Real Postgres: migrations/0097_pooled_attempt_markers.sql (docs/predictive.md §13). globalSetup
// has applied every migration. Pins both markers false on a row that does not set them, and that
// down then up runs.
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign, insertContact, insertRow } from '../fixtures.js';

afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0097_pooled_attempt_markers.sql';

async function columns(): Promise<string[]> {
  const { rows } = await getTestPool().query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'agency_call_attempts' AND column_name IN ('pooled', 'surplus_cancelled')
      ORDER BY column_name`);
  return rows.map((r) => r.column_name);
}

describe('0097 — pooled attempt markers', () => {
  beforeEach(() => truncateAll());

  it('writes both markers false on a row that does not name them', async () => {
    const c = await insertCampaign();
    const k = await insertContact(c['id'] as string);
    const a = await insertRow('agency_call_attempts', {
      campaign_id: c['id'], contact_id: k['id'], tenant_id: c['tenant_id'], account_id: c['account_id'],
      attempt_number: 1, caller_id: '+918000000001', state: 'queued',
    });
    const { rows } = await getTestPool().query(
      'SELECT pooled, surplus_cancelled FROM agency_call_attempts WHERE id = $1', [a['id']]);
    expect(rows[0]).toEqual({ pooled: false, surplus_cancelled: false });
  });

  it('runs down then up', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    expect(await columns()).toEqual([]);
    await migrate('up');
    expect(await columns()).toEqual(['pooled', 'surplus_cancelled']);
  });
});
