// Real Postgres: migrations/0101_tenant_access.sql (docs/tenant-access.md TA1, TA2, TA7, TA9).
// globalSetup has applied every migration. Pins the table (its CHECKs, its FKs' delete rules), the
// widened pause_reason and closed_cause CHECKs, then down (an account_on_hold pause rewritten to
// supervisor, an account_on_hold inbound row to switched_off and still writable, the table gone,
// both CHECKs back) and up again.
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, TENANT, insertCampaign, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0101_tenant_access.sql';

/** Roll 0101 (and anything after it) back, run `body`, and always re-apply. */
async function whileDown(body: () => Promise<void>): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await migrate('down', files.length - files.indexOf(FILE));
  try {
    await body();
  } finally {
    await migrate('up');
  }
}

async function insertSuperAdmin(): Promise<string> {
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id`,
    [`${randomUUID()}@example.test`],
  );
  return rows[0]!.id;
}

/** A closed Missed inbound row (the 0030 test's shape). */
async function missed(o: Record<string, unknown> = {}) {
  return insertRow('agency_inbound_calls', {
    tenant_id: TENANT, account_id: ACCOUNT, provider_call_id: `CA-${randomUUID()}`, to_e164: '+14155550100',
    from_e164: '+919876543210', state: 'ended', outcome: 'closed', ended_at: new Date(), arrived_at: new Date(Date.now() - 3_600_000),
    follow_up_status: 'open', follow_up_reason: 'closed', ...o,
  });
}

const GOOD = { level: 'read_only', reason: 'payment_due', message: 'On hold.' };

async function insertAccess(tenantId: string, o: Record<string, unknown> = {}) {
  return insertRow('tenant_access', { tenant_id: tenantId, ...GOOD, ...o });
}

describe('0101 — tenant_access', () => {
  it('stores a read_only row with its defaults', async () => {
    const tenant = await insertTenant();
    const row = await insertAccess(tenant.id);
    expect(row).toMatchObject({ tenant_id: tenant.id, level: 'read_only', agent_message: null, internal_note: null, set_by: null });
    expect(row['since']).toBeInstanceOf(Date);
    expect(row['updated_at']).toBeInstanceOf(Date);
  });

  it.each([
    ['ck_tenant_access_level', { level: 'active' }],
    ['ck_tenant_access_level', { level: 'locked' }],
    ['ck_tenant_access_reason', { reason: 'unpaid' }],
    ['ck_tenant_access_message', { message: '' }],
    ['ck_tenant_access_message', { message: '   ' }],
    ['ck_tenant_access_message', { message: 'x'.repeat(501) }],
    ['ck_tenant_access_agent_message', { agent_message: ' ' }],
    ['ck_tenant_access_agent_message', { agent_message: 'x'.repeat(301) }],
    ['ck_tenant_access_internal_note', { internal_note: 'x'.repeat(2001) }],
  ])('%s refuses %j', async (constraint, bad) => {
    const tenant = await insertTenant();
    await expect(insertAccess(tenant.id, bad)).rejects.toMatchObject({ code: '23514', constraint });
  });

  it('accepts the bounds: a 500-character message, a 300-character agent message, a 2000-character note', async () => {
    const tenant = await insertTenant();
    await expect(insertAccess(tenant.id, {
      message: 'x'.repeat(500), agent_message: 'y'.repeat(300), internal_note: 'z'.repeat(2000),
    })).resolves.toMatchObject({ tenant_id: tenant.id });
  });

  it('every reason the contract lists is accepted', async () => {
    for (const reason of ['payment_due', 'trial_ended', 'compliance_review', 'customer_request', 'other']) {
      const tenant = await insertTenant();
      await expect(insertAccess(tenant.id, { reason })).resolves.toMatchObject({ reason });
    }
  });

  it('one row per tenant', async () => {
    const tenant = await insertTenant();
    await insertAccess(tenant.id);
    await expect(insertAccess(tenant.id)).rejects.toMatchObject({ code: '23505' });
  });

  it('set_by is set NULL when the super-admin is deleted; the row stays', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await insertAccess(tenant.id, { set_by: admin });
    await pool().query('DELETE FROM super_admins WHERE id = $1', [admin]);
    const { rows } = await pool().query('SELECT set_by FROM tenant_access WHERE tenant_id = $1', [tenant.id]);
    expect(rows).toEqual([{ set_by: null }]);
  });

  it('a deleted tenant takes its row with it', async () => {
    const tenant = await insertTenant();
    await insertAccess(tenant.id);
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenant.id]);
    expect((await pool().query('SELECT count(*)::int AS n FROM tenant_access')).rows[0].n).toBe(0);
  });

  it('pause_reason accepts account_on_hold beside the others, and nothing else', async () => {
    const campaign = await insertCampaign({ status: 'paused' });
    for (const reason of ['supervisor', 'abandonment_ceiling', 'carrier_auth', 'carrier_account_unavailable', 'carrier_refusing_calls', 'account_on_hold']) {
      await pool().query('UPDATE agency_campaigns SET pause_reason = $1 WHERE id = $2', [reason, campaign.id]);
    }
    await expect(pool().query(`UPDATE agency_campaigns SET pause_reason = 'on_hold' WHERE id = $1`, [campaign.id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_campaign_pause_reason' });
  });

  it('closed_cause allows account_on_hold beside the others (NOT VALID, enforced on writes)', async () => {
    const { rows } = await pool().query<{ def: string; validated: boolean }>(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint
        WHERE conname = 'ck_agency_inbound_calls_closed_cause'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.validated).toBe(false);
    for (const cause of ['hours', 'switched_off', 'no_route', 'credential_inactive', 'account_on_hold']) {
      expect(rows[0]!.def).toContain(`'${cause}'`);
    }
    // Enforced on writes: a closed Missed row may carry the new cause, and an unknown one is refused.
    expect((await missed({ closed_cause: 'account_on_hold' }))['closed_cause']).toBe('account_on_hold');
    await expect(missed({ closed_cause: 'on_hold' })).rejects.toMatchObject({
      code: '23514', constraint: 'ck_agency_inbound_calls_closed_cause',
    });
  });

  it('pause_reason CHECK stays validated (a plain re-add on the small campaigns table)', async () => {
    const { rows } = await pool().query<{ validated: boolean }>(
      `SELECT convalidated AS validated FROM pg_constraint WHERE conname = 'ck_agency_campaign_pause_reason'`,
    );
    expect(rows).toEqual([{ validated: true }]);
  });

  it('down drops the table and rewrites an account_on_hold pause to supervisor; up puts both back', async () => {
    const campaign = await insertCampaign({ status: 'paused', pause_reason: 'account_on_hold', paused_at: new Date() });
    await whileDown(async () => {
      const ledger = await pool().query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
      expect(ledger.rows[0]!.name).toBe('0100_analysis_retry_index');
      expect((await pool().query(`SELECT to_regclass('public.tenant_access') AS t`)).rows[0].t).toBeNull();
      const row = await pool().query('SELECT status, pause_reason FROM agency_campaigns WHERE id = $1', [campaign.id]);
      expect(row.rows[0]).toEqual({ status: 'paused', pause_reason: 'supervisor' });
      await expect(pool().query(`UPDATE agency_campaigns SET pause_reason = 'account_on_hold' WHERE id = $1`, [campaign.id]))
        .rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_campaign_pause_reason' });
      const def = await pool().query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_agency_inbound_calls_closed_cause'`);
      expect(def.rows[0]!.def).not.toContain('account_on_hold');
    });
    await pool().query(`UPDATE agency_campaigns SET pause_reason = 'account_on_hold' WHERE id = $1`, [campaign.id]);
    expect((await pool().query(`SELECT to_regclass('public.tenant_access') AS t`)).rows[0].t).toBe('tenant_access');
  });

  it('down rewrites an account_on_hold inbound row to switched_off, and the row can still be updated', async () => {
    // A NOT VALID CHECK is enforced on UPDATE: a row left with a cause the old CHECK refuses would
    // refuse every later write (Missed's handled, reopen, assign). Mutation-checked: without the
    // Down's rewrite this goes red (the row keeps account_on_hold).
    const row = await missed({ closed_cause: 'account_on_hold' });
    const other = await missed({ closed_cause: 'hours' });
    await whileDown(async () => {
      const { rows } = await pool().query<{ id: string; closed_cause: string }>(
        'SELECT id, closed_cause FROM agency_inbound_calls WHERE id = ANY($1::uuid[]) ORDER BY closed_cause',
        [[row['id'], other['id']]],
      );
      expect(rows).toEqual([
        { id: other['id'], closed_cause: 'hours' },
        { id: row['id'], closed_cause: 'switched_off' },
      ]);
      await expect(pool().query(
        `UPDATE agency_inbound_calls SET follow_up_status = 'handled', handled_reason = 'marked', handled_at = now() WHERE id = $1`, [row['id']],
      )).resolves.toMatchObject({ rowCount: 1 });
      await expect(pool().query(`UPDATE agency_inbound_calls SET closed_cause = 'account_on_hold' WHERE id = $1`, [row['id']]))
        .rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_inbound_calls_closed_cause' });
    });
  });
});
