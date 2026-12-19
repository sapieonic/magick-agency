// Real Postgres: migrations/0113_dnc_entry_removals.sql (docs/security.md SEC101). globalSetup has
// applied every migration. Pins the table (its CHECK, its FKs' delete rules, its indexes), that a
// removed entry's number can be added back to `dnc_entries` while its removal is kept, then down
// (the table gone) and up again.
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAccount, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0113_dnc_entry_removals.sql';

/** Roll 0113 (and anything after it) back, run `body`, and always re-apply. */
async function whileDown(body: () => Promise<void>): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await migrate('down', files.length - files.indexOf(FILE));
  try {
    await body();
  } finally {
    await migrate('up');
  }
}

async function insertRemoval(tenantId: string, o: Record<string, unknown> = {}) {
  return insertRow('dnc_entry_removals', {
    id: randomUUID(), tenant_id: tenantId, phone_e164: '+919876543210', source: 'agent',
    created_at: new Date(Date.now() - 86_400_000), deleted_via: 'dnc_page', ...o,
  });
}

describe('0113 — dnc_entry_removals', () => {
  it('stores a removal with deleted_at defaulted to now', async () => {
    const tenant = await insertTenant();
    const row = await insertRemoval(tenant.id, { reason: 'asked', added_by: 'someone' });
    expect(row).toMatchObject({ tenant_id: tenant.id, account_id: null, campaign_id: null, deleted_by_user_id: null, deleted_via: 'dnc_page' });
    expect(row['deleted_at']).toBeInstanceOf(Date);
  });

  it('deleted_via is dnc_page or erasure, nothing else', async () => {
    const tenant = await insertTenant();
    await expect(insertRemoval(tenant.id, { deleted_via: 'erasure' })).resolves.toMatchObject({ deleted_via: 'erasure' });
    await expect(insertRemoval(tenant.id, { deleted_via: 'api' }))
      .rejects.toMatchObject({ code: '23514', constraint: 'ck_dnc_entry_removals_via' });
  });

  it('one removal per entry id', async () => {
    const tenant = await insertTenant();
    const id = randomUUID();
    await insertRemoval(tenant.id, { id });
    await expect(insertRemoval(tenant.id, { id })).rejects.toMatchObject({ code: '23505' });
  });

  it('a deleted tenant or account takes its removals with it', async () => {
    const tenant = await insertTenant();
    const account = await insertAccount(tenant.id);
    await insertRemoval(tenant.id, { account_id: account.id });
    await pool().query('DELETE FROM accounts WHERE id = $1', [account.id]);
    expect((await pool().query('SELECT count(*)::int AS n FROM dnc_entry_removals')).rows[0].n).toBe(0);
    await insertRemoval(tenant.id);
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenant.id]);
    expect((await pool().query('SELECT count(*)::int AS n FROM dnc_entry_removals')).rows[0].n).toBe(0);
  });

  it('the removed number can be put back on the list while its removal is kept', async () => {
    const tenant = await insertTenant();
    const entry = await insertRow('dnc_entries', { tenant_id: tenant.id, phone_e164: '+919876543210', source: 'agent' });
    await pool().query(
      `WITH gone AS (DELETE FROM dnc_entries WHERE id = $1 RETURNING *)
       INSERT INTO dnc_entry_removals (id, tenant_id, account_id, campaign_id, phone_e164, source, reason, added_by, created_at, deleted_via)
       SELECT id, tenant_id, account_id, campaign_id, phone_e164, source, reason, added_by, created_at, 'dnc_page' FROM gone`,
      [entry.id],
    );
    await expect(insertRow('dnc_entries', { tenant_id: tenant.id, phone_e164: '+919876543210', source: 'agent' }))
      .resolves.toMatchObject({ phone_e164: '+919876543210' });
    const { rows } = await pool().query('SELECT id FROM dnc_entry_removals');
    expect(rows).toEqual([{ id: entry.id }]);
  });

  it('has the purge and erasure indexes', async () => {
    const { rows } = await pool().query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'dnc_entry_removals' ORDER BY indexname`,
    );
    const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs['idx_dnc_entry_removals_deleted']).toContain('(tenant_id, deleted_at)');
    expect(defs['idx_dnc_entry_removals_phone']).toContain('(tenant_id, phone_e164)');
  });

  it('down drops the table; up brings it back', async () => {
    await whileDown(async () => {
      const { rows } = await pool().query(`SELECT to_regclass('public.dnc_entry_removals') AS t`);
      expect(rows[0].t).toBeNull();
    });
    const { rows } = await pool().query(`SELECT to_regclass('public.dnc_entry_removals')::text AS t`);
    expect(rows[0].t).toBe('dnc_entry_removals');
  });
});
