// Real Postgres: migrations/0126_data_retention.sql (docs/security.md SEC100, SEC103, SEC107).
// globalSetup has applied every migration. Pins the per-tenant period table (its CHECK and FKs),
// that an attempt deleted under `magick.retention_purge = on` marks no Insights bucket while every
// other delete still does, the outbox index, then down (the table and index gone, every delete
// marks again) and up.
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAttempt, insertCampaign, insertContact, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0126_data_retention.sql';

async function whileDown(body: () => Promise<void>): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await migrate('down', files.length - files.indexOf(FILE));
  try {
    await body();
  } finally {
    await migrate('up');
  }
}

const markCount = async () => (await pool().query<{ n: number }>('SELECT count(*)::int AS n FROM agency_insights_rollup_dirty')).rows[0]!.n;

/** A dialled attempt (it is in a bucket), with no marks left behind by its insert. */
async function dialledAttempt(): Promise<string> {
  const campaign = await insertCampaign();
  const contact = await insertContact(campaign.id);
  const attempt = await insertAttempt(campaign.id, contact.id, { dialed_at: new Date('2026-01-05T10:00:00Z'), state: 'ended' });
  await pool().query('DELETE FROM agency_insights_rollup_dirty');
  return attempt.id as string;
}

/** Delete `id` in one transaction, with the purge's setting when `purge`. */
async function deleteAttempt(id: string, purge: boolean): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    if (purge) await client.query(`SET LOCAL magick.retention_purge = 'on'`);
    await client.query('DELETE FROM agency_call_attempts WHERE id = $1', [id]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

async function insertSuperAdmin(): Promise<string> {
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id`,
    [`${randomUUID()}@example.test`],
  );
  return rows[0]!.id;
}

describe('0126 — data retention', () => {
  it('stores a tenant period, 1 to 3650 days, one row per tenant', async () => {
    const tenant = await insertTenant();
    await expect(insertRow('tenant_data_retention', { tenant_id: tenant.id, retention_days: 365 }))
      .resolves.toMatchObject({ tenant_id: tenant.id, retention_days: 365, updated_by: null });
    await expect(insertRow('tenant_data_retention', { tenant_id: tenant.id, retention_days: 90 })).rejects.toMatchObject({ code: '23505' });
    for (const days of [0, 3651]) {
      const other = await insertTenant();
      await expect(insertRow('tenant_data_retention', { tenant_id: other.id, retention_days: days }))
        .rejects.toMatchObject({ code: '23514', constraint: 'ck_tenant_data_retention_days' });
    }
  });

  it('updated_by is set NULL when the super admin goes; a deleted tenant takes its row', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await insertRow('tenant_data_retention', { tenant_id: tenant.id, retention_days: 200, updated_by: admin });
    await pool().query('DELETE FROM super_admins WHERE id = $1', [admin]);
    expect((await pool().query('SELECT updated_by FROM tenant_data_retention')).rows).toEqual([{ updated_by: null }]);
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenant.id]);
    expect((await pool().query('SELECT count(*)::int AS n FROM tenant_data_retention')).rows[0].n).toBe(0);
  });

  it('an attempt deleted under magick.retention_purge = on marks no Insights bucket', async () => {
    const id = await dialledAttempt();
    await deleteAttempt(id, true);
    expect(await markCount()).toBe(0);
  });

  it('any other delete still marks its bucket, and the setting ends with its transaction', async () => {
    const first = await dialledAttempt();
    await deleteAttempt(first, false);
    expect(await markCount()).toBe(1);

    // A purge transaction on this session before does not leak into the next one.
    const second = await dialledAttempt();
    const third = await dialledAttempt();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL magick.retention_purge = 'on'`);
      await client.query('DELETE FROM agency_call_attempts WHERE id = $1', [second]);
      await client.query('COMMIT');
      await client.query('DELETE FROM agency_call_attempts WHERE id = $1', [third]);
    } finally {
      client.release();
    }
    expect(await markCount()).toBe(1);
  });

  it('inserts and updates mark as before, whatever the setting', async () => {
    const id = await dialledAttempt();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL magick.retention_purge = 'on'`);
      await client.query(`UPDATE agency_call_attempts SET dialed_at = dialed_at + interval '1 hour' WHERE id = $1`, [id]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await markCount()).toBe(2);
  });

  it('has the outbox purge index, partial on settled rows', async () => {
    const { rows } = await pool().query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_agency_dnc_outbox_settled'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toContain('(tenant_id, updated_at)');
    expect(rows[0]!.indexdef).toContain('landed');
    expect(rows[0]!.indexdef).toContain('abandoned');
  });

  it('down drops the table and index and every delete marks again; up restores', async () => {
    await whileDown(async () => {
      expect((await pool().query(`SELECT to_regclass('public.tenant_data_retention') AS t`)).rows[0].t).toBeNull();
      expect((await pool().query(`SELECT to_regclass('public.idx_agency_dnc_outbox_settled') AS t`)).rows[0].t).toBeNull();
      const id = await dialledAttempt();
      await deleteAttempt(id, true);
      expect(await markCount()).toBe(1);
    });
    await pool().query('DELETE FROM agency_insights_rollup_dirty');
    const id = await dialledAttempt();
    await deleteAttempt(id, true);
    expect(await markCount()).toBe(0);
  });
});
