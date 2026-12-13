// Real Postgres: `TenantAccessRepository` over `tenant_access` (`0101_tenant_access.sql`, docs/tenant-access.md).
//  - `upsert` inserts, then overwrites every field: `since` kept while the level is unchanged
//    (only the text changed, TA11), `updated_at` always moved on, the setter's email joined;
//  - `lockByTenant` / `findByTenant` / `listAll` read the row with the email;
//  - `delete` returns the row as it was, or null;
//  - `impact` counts the running campaigns, the calls in progress, the agents online and the
//    numbers linked to inbound, each only of this tenant and only in the counted states.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCall, insertCampaign, insertRow, insertSession, insertTenant } from '../fixtures.js';
import {
  TENANT_ACCESS_LIVE_CALL_STATUSES,
  TenantAccessRepository,
} from '../../../src/repositories/tenant-access.repository.js';
import type { UpsertTenantAccessInput } from '../../../src/models/tenant-access.model.js';

const pool = () => getTestPool();
const repo = () => new TenantAccessRepository(pool());

beforeEach(truncateAll);
afterAll(closeTestPool);

async function insertSuperAdmin(email = `${randomUUID()}@example.test`): Promise<{ id: string; email: string }> {
  const { rows } = await pool().query<{ id: string; email: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id, email`, [email]);
  return rows[0]!;
}

async function inTx<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const input = (tenantId: string, setBy: string, o: Partial<UpsertTenantAccessInput> = {}): UpsertTenantAccessInput => ({
  tenantId, level: 'read_only', reason: 'payment_due', message: 'A payment is due.',
  agentMessage: null, internalNote: 'Spoke to Ravi on 1 Dec.', setBy, ...o,
});

describe('TenantAccessRepository', () => {
  it('upsert inserts the row, with the setter’s email', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    const row = await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    expect(row).toMatchObject({
      tenant_id: tenant.id, level: 'read_only', reason: 'payment_due', message: 'A payment is due.',
      agent_message: null, internal_note: 'Spoke to Ravi on 1 Dec.', set_by: admin.id, set_by_email: admin.email,
    });
    expect(row.since).toBeInstanceOf(Date);
    expect(row.updated_at).toBeInstanceOf(Date);
  });

  it('upsert keeps `since` when the level is unchanged, and moves `updated_at` on', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    const other = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    // Backdate both, so an unchanged `since` and a moved `updated_at` cannot pass by timing.
    await pool().query(`UPDATE tenant_access SET since = '2026-01-01T00:00:00Z', updated_at = '2026-01-01T00:00:00Z'`);
    const second = await inTx((c) => repo().upsert(c, input(tenant.id, other.id, {
      reason: 'compliance_review', message: 'Under review.', agentMessage: 'Speak to your supervisor.', internalNote: null,
    })));
    expect(second.since.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(second.updated_at.getTime()).toBeGreaterThan(Date.parse('2026-01-02T00:00:00Z'));
    expect(second).toMatchObject({
      reason: 'compliance_review', message: 'Under review.', agent_message: 'Speak to your supervisor.',
      internal_note: null, set_by: other.id, set_by_email: other.email,
    });
    expect((await pool().query('SELECT count(*)::int AS n FROM tenant_access')).rows[0].n).toBe(1);
  });

  it('upsert always moves `updated_at` on by at least a millisecond (the version), even in the same millisecond', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    // A previous write stamped later than this write's clock (the same millisecond, or a clock
    // step back): the version still moves on, or every process would see "no change".
    await pool().query(`UPDATE tenant_access SET updated_at = now() + interval '1 hour'`);
    const { rows: [{ at }] } = await pool().query<{ at: Date }>('SELECT updated_at AS at FROM tenant_access');
    const next = await inTx((c) => repo().upsert(c, input(tenant.id, admin.id, { message: 'Still due.' })));
    expect(next.updated_at.getTime()).toBe(at.getTime() + 1);
  });

  it('findByTenant, lockByTenant and listAll read the row with the email; null for an active tenant', async () => {
    const tenant = await insertTenant();
    const active = await insertTenant();
    const admin = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    expect(await repo().findByTenant(active.id)).toBeNull();
    expect(await repo().findByTenant(tenant.id)).toMatchObject({ tenant_id: tenant.id, set_by_email: admin.email });
    const locked = await inTx((c) => repo().lockByTenant(c, tenant.id));
    expect(locked).toMatchObject({ tenant_id: tenant.id, set_by_email: admin.email });
    expect(await inTx((c) => repo().lockByTenant(c, active.id))).toBeNull();
    const all = await repo().listAll();
    expect(all.map((r) => r.tenant_id)).toEqual([tenant.id]);
  });

  it('lockByTenant holds the row: a second locker waits until the first commits', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    const first = await pool().connect();
    const second = await pool().connect();
    try {
      await first.query('BEGIN');
      await repo().lockByTenant(first, tenant.id);
      await second.query('BEGIN');
      await second.query(`SET LOCAL lock_timeout = '200ms'`);
      await expect(repo().lockByTenant(second, tenant.id)).rejects.toMatchObject({ code: '55P03' });
      await second.query('ROLLBACK');
      await first.query('COMMIT');
    } finally {
      first.release();
      second.release();
    }
  });

  it('a deleted super-admin leaves set_by and the email null', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    await pool().query('DELETE FROM super_admins WHERE id = $1', [admin.id]);
    expect(await repo().findByTenant(tenant.id)).toMatchObject({ set_by: null, set_by_email: null });
  });

  it('delete returns the row as it was, then null', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    await inTx((c) => repo().upsert(c, input(tenant.id, admin.id)));
    const gone = await inTx((c) => repo().delete(c, tenant.id));
    expect(gone).toMatchObject({ tenant_id: tenant.id, internal_note: 'Spoke to Ravi on 1 Dec.', set_by_email: admin.email });
    expect(await repo().findByTenant(tenant.id)).toBeNull();
    expect(await inTx((c) => repo().delete(c, tenant.id))).toBeNull();
  });

  it('impact counts each of the four, only this tenant’s and only in the counted states', async () => {
    const tenant = await insertTenant();
    const other = await insertTenant();
    const account = randomUUID();
    const zero = await repo().impact(tenant.id);
    expect(zero).toEqual({ running_campaigns: 0, calls_in_progress: 0, agents_online: 0, inbound_numbers: 0 });

    // Campaigns: two running here, one paused here, one running elsewhere.
    const running = await insertCampaign({ tenant_id: tenant.id, account_id: account, status: 'running' });
    await insertCampaign({ tenant_id: tenant.id, account_id: account, status: 'running' });
    await insertCampaign({ tenant_id: tenant.id, account_id: account, status: 'paused', pause_reason: 'supervisor' });
    await insertCampaign({ tenant_id: other.id, account_id: account, status: 'running' });

    // Calls: one in each live status here, a finished one here, a live one elsewhere.
    for (const status of TENANT_ACCESS_LIVE_CALL_STATUSES) await insertCall({ tenant_id: tenant.id, account_id: account, status });
    await insertCall({ tenant_id: tenant.id, account_id: account, status: 'completed' });
    await insertCall({ tenant_id: other.id, account_id: account, status: 'in_progress' });

    // Sessions: one available and one on break here, an offline one, a left one, one elsewhere.
    await insertSession(running.id, { tenant_id: tenant.id, account_id: account, state: 'available' });
    await insertSession(running.id, { tenant_id: tenant.id, account_id: account, state: 'break', break_reason: 'lunch' });
    await insertSession(running.id, { tenant_id: tenant.id, account_id: account, state: 'offline' });
    await insertSession(running.id, { tenant_id: tenant.id, account_id: account, state: 'offline', left_at: new Date() });
    await insertSession(running.id, { tenant_id: other.id, account_id: account, state: 'available' });

    // Numbers: two linked to inbound on this tenant's credential, one not linked, one linked elsewhere.
    const { rows: [provider] } = await pool().query<{ id: string }>(
      `INSERT INTO telephony_providers (name, display_name) VALUES ('plivo', 'Plivo') RETURNING id`);
    const credential = async (tenantId: string) => (await insertRow('telephony_credentials', {
      tenant_id: tenantId, provider: 'plivo', label: `c-${randomUUID().slice(0, 6)}`, account_ref: `a-${randomUUID().slice(0, 12)}`, status: 'active',
    })).id;
    const mine = await credential(tenant.id);
    const theirs = await credential(other.id);
    const number = (credentialId: string, linked: boolean) => insertRow('phone_numbers', {
      phone_number: `+9180${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, provider_id: provider!.id,
      telephony_credential_id: credentialId, inbound_linked_at: linked ? new Date() : null,
    });
    await number(mine, true);
    await number(mine, true);
    await number(mine, false);
    await number(theirs, true);

    expect(await repo().impact(tenant.id)).toEqual({ running_campaigns: 2, calls_in_progress: 3, agents_online: 2, inbound_numbers: 2 });
  });

  it('the live call statuses are the CHECK’s non-terminal ones', async () => {
    const { rows } = await pool().query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_webrtc_status'`);
    for (const status of TENANT_ACCESS_LIVE_CALL_STATUSES) expect(rows[0]!.def).toContain(`'${status}'`);
    expect([...TENANT_ACCESS_LIVE_CALL_STATUSES]).toEqual(['initiating', 'ringing', 'in_progress']);
  });
});
