import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

/**
 * A DNC entry's removal is a soft delete with its audit row in the same transaction
 * (docs/security.md §6: SEC101, SEC102, SEC104), through the REAL app on real Postgres.
 *
 * `POST /dnc` and `DELETE /dnc/:id` with the real session (Firebase's token check is the one stub),
 * the real middleware, repository and dial-time check. Pinned: the removed row leaves `dnc_entries`
 * (so the dial-time check, the list and the number search see it gone) and is kept whole in
 * `dnc_entry_removals` with who removed it; the audit row is there without a buffer flush and
 * carries a keyed hash of the number, never the number; the number can be added back and removed
 * again; and a failed audit write leaves the entry where it was.
 */

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAgencyCampaign } from '../agency/agency-factories.js';
import { buildApp } from '../../../src/app.js';
import { DncRegistry } from '../../../src/agency/dnc-registry.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { auditNumberHash } from '../../../src/audit/number-hash.js';

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

let app: FastifyInstance;
const registry = new DncRegistry();

const PHONE = '+919811100071';
let t: string;
let a1: string;
let c1: string;
let adminUid: string;
let adminUserId: string;

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (token.startsWith('tok:')) return { uid: token.slice(4), email: 'dnc@example.com', email_verified: true };
    throw new Error('bad token');
  });
  app = await buildApp({ ctx: null });
  await app.ready();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateAll();
  const tenant = await insertTenant();
  t = tenant.id;
  a1 = (await insertAccount({ tenant_id: t, name: 'North' })).id;
  const admin = await insertUser({ display_name: 'Org Admin' });
  await insertMembership({ user_id: admin.id, tenant_id: t, account_id: null, role: 'tenant_admin' });
  c1 = (await insertAgencyCampaign({ tenant_id: t, account_id: a1, name: 'Q4 Renewals' })).id;
  adminUid = admin.firebase_uid;
  adminUserId = admin.id;
});

afterAll(async () => {
  await app?.close();
  await closePool();
  await closeTestPool();
});

const headers = () => ({ authorization: `Bearer tok:${adminUid}`, 'x-tenant-id': t, 'x-account-id': a1 });

async function add(): Promise<string> {
  const res = await app.inject({
    method: 'POST', url: '/dnc', headers: { ...headers(), 'content-type': 'application/json' },
    payload: JSON.stringify({ phone_numbers: [PHONE], scope: 'account', account_id: a1, reason: 'asked' }),
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toMatchObject({ added: 1 });
  return res.json().results[0].entry_id as string;
}

const remove = (id: string) => app.inject({ method: 'DELETE', url: `/dnc/${id}`, headers: headers() });

const blocked = async () => (await registry.check(t, PHONE, { accountId: a1, campaignId: c1 })) === 'suppressed';

async function listed(search = ''): Promise<number> {
  const res = await app.inject({ method: 'GET', url: `/dnc${search}`, headers: headers() });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { total: number }).total;
}

async function auditRows(action: string) {
  const { rows } = await getTestPool().query(
    `SELECT resource_id, account_id, details FROM platform_audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY created_at`,
    [t, action],
  );
  return rows;
}

describe('DELETE /dnc/:id is a soft delete (SEC101)', () => {
  it('takes the entry off every read of the list and keeps it, whole, with who removed it', async () => {
    const id = await add();
    expect(await blocked()).toBe(true);
    const before = (await getTestPool().query('SELECT * FROM dnc_entries WHERE id = $1', [id])).rows[0];

    const res = await remove(id);

    expect(res.statusCode, res.body).toBe(200);
    expect(await blocked()).toBe(false);
    expect(await listed()).toBe(0);
    expect(await listed(`?search=${encodeURIComponent(PHONE)}`)).toBe(0);
    expect((await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entries WHERE tenant_id = $1', [t])).rows[0].n).toBe(0);

    const { rows: kept } = await getTestPool().query('SELECT * FROM dnc_entry_removals WHERE id = $1', [id]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      tenant_id: t, account_id: a1, campaign_id: null, phone_e164: PHONE, source: before.source,
      reason: 'asked', added_by: before.added_by, deleted_by_user_id: adminUserId, deleted_via: 'dnc_page',
    });
    expect(kept[0].created_at).toEqual(before.created_at);
    expect(kept[0].deleted_at).toBeInstanceOf(Date);
  });

  it('the number can be added back, blocks again, and a second removal is kept beside the first', async () => {
    const first = await add();
    expect((await remove(first)).statusCode).toBe(200);

    const second = await add();
    expect(second).not.toBe(first);
    expect(await blocked()).toBe(true);
    expect(await listed()).toBe(1);

    expect((await remove(second)).statusCode).toBe(200);
    expect(await blocked()).toBe(false);
    const { rows } = await getTestPool().query('SELECT id FROM dnc_entry_removals WHERE tenant_id = $1 ORDER BY deleted_at', [t]);
    expect(rows.map((r) => r.id).sort()).toEqual([first, second].sort());
  });

  it('a removed entry cannot be removed twice: 404, and nothing new is kept or audited', async () => {
    const id = await add();
    expect((await remove(id)).statusCode).toBe(200);
    expect((await remove(id)).statusCode).toBe(404);
    expect((await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entry_removals')).rows[0].n).toBe(1);
    expect(await auditRows('dnc_entry.deleted')).toHaveLength(1);
  });
});

describe('an erasure\'s entry cannot be removed (SEC9a)', () => {
  /** The entry an erasure writes (SEC113): `source: 'erasure'`, here on the account, or organisation-wide. */
  async function erasureEntry(accountId: string | null): Promise<string> {
    const { rows } = await getTestPool().query<{ id: string }>(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason, added_by)
       VALUES ($1, $2, NULL, $3, 'erasure', 'The customer asked for their data to be erased', $4) RETURNING id`,
      [t, accountId, PHONE, adminUserId],
    );
    return rows[0]!.id;
  }

  async function removalsKept(): Promise<number> {
    return (await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entry_removals WHERE tenant_id = $1', [t])).rows[0].n;
  }

  it('DELETE answers 409 dnc_erasure_locked; the number stays blocked, nothing is kept in removals or audited', async () => {
    const id = await erasureEntry(a1);
    expect(await blocked()).toBe(true);

    const res = await remove(id);

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({
      error: 'Conflict',
      code: 'dnc_erasure_locked',
      message: "This number was erased at the customer's request and stays blocked.",
    });
    expect(await blocked()).toBe(true);
    expect((await getTestPool().query('SELECT source FROM dnc_entries WHERE id = $1', [id])).rows).toEqual([{ source: 'erasure' }]);
    // The number is not copied back into the table the erasure emptied (SEC108).
    expect(await removalsKept()).toBe(0);
    expect(await auditRows('dnc_entry.deleted')).toHaveLength(0);
  });

  it('an organisation-wide erasure entry is refused the same way to an organisation admin', async () => {
    const id = await erasureEntry(null);
    expect((await remove(id)).statusCode).toBe(409);
    expect(await blocked()).toBe(true);
    expect(await removalsKept()).toBe(0);
  });

  it('beyond an account admin\'s reach it is the same 404 as any entry they cannot remove', async () => {
    const id = await erasureEntry(null);
    const accountAdmin = await insertUser({ display_name: 'North Admin' });
    await insertMembership({ user_id: accountAdmin.id, tenant_id: t, account_id: a1, role: 'account_admin' });

    const res = await app.inject({
      method: 'DELETE', url: `/dnc/${id}`,
      headers: { authorization: `Bearer tok:${accountAdmin.firebase_uid}`, 'x-tenant-id': t, 'x-account-id': a1 },
    });

    expect(res.statusCode, res.body).toBe(404);
    expect(await blocked()).toBe(true);
  });

  it('an account admin is refused their own account\'s erasure entry 409', async () => {
    const id = await erasureEntry(a1);
    const accountAdmin = await insertUser({ display_name: 'North Admin' });
    await insertMembership({ user_id: accountAdmin.id, tenant_id: t, account_id: a1, role: 'account_admin' });

    const res = await app.inject({
      method: 'DELETE', url: `/dnc/${id}`,
      headers: { authorization: `Bearer tok:${accountAdmin.firebase_uid}`, 'x-tenant-id': t, 'x-account-id': a1 },
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().code).toBe('dnc_erasure_locked');
    expect(await blocked()).toBe(true);
  });

  it('another entry for the same number is still removable beside it, and the erasure\'s still blocks', async () => {
    await erasureEntry(a1);
    const added = await app.inject({
      method: 'POST', url: '/dnc', headers: { ...headers(), 'content-type': 'application/json' },
      payload: JSON.stringify({ phone_numbers: [PHONE], scope: 'tenant', reason: 'asked' }),
    });
    expect(added.json(), added.body).toMatchObject({ added: 1 });

    expect((await remove(added.json().results[0].entry_id as string)).statusCode).toBe(200);
    expect(await blocked()).toBe(true);
    expect(await removalsKept()).toBe(1);
  });
});

describe('the removal audit row: in the transaction, with a keyed hash of the number (SEC102, SEC104)', () => {
  it('is written with the removal (no buffer flush) and never holds the number', async () => {
    const id = await add();
    await remove(id);

    // No `platformAuditLogger.shutdown()`: the rows are there because they were written in the
    // transaction, not by the buffer.
    const created = await auditRows('dnc_entry.created');
    expect(created).toHaveLength(1);
    const deleted = await auditRows('dnc_entry.deleted');
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ resource_id: id, account_id: a1 });
    expect(deleted[0].details).toMatchObject({ scope: 'account', number_hash: auditNumberHash(PHONE) });
    expect(deleted[0].details.number_hash).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    expect(JSON.stringify([created, deleted])).not.toContain('9811100071');
  });

  it('a failed audit write fails the request and leaves the entry blocking, with nothing kept', async () => {
    const id = await add();
    vi.spyOn(platformAuditLogger, 'logInTransaction').mockRejectedValueOnce(new Error('audit insert failed'));

    const res = await remove(id);

    expect(res.statusCode).toBe(500);
    expect(await blocked()).toBe(true);
    expect((await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entries WHERE id = $1', [id])).rows[0].n).toBe(1);
    expect((await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entry_removals')).rows[0].n).toBe(0);
  });

  it('a failed audit write on an add writes no entry', async () => {
    vi.spyOn(platformAuditLogger, 'logInTransaction').mockRejectedValueOnce(new Error('audit insert failed'));
    const res = await app.inject({
      method: 'POST', url: '/dnc', headers: { ...headers(), 'content-type': 'application/json' },
      payload: JSON.stringify({ phone_numbers: [PHONE], scope: 'account', account_id: a1 }),
    });
    expect(res.statusCode).toBe(500);
    expect(await blocked()).toBe(false);
    expect((await getTestPool().query('SELECT count(*)::int AS n FROM dnc_entries WHERE tenant_id = $1', [t])).rows[0].n).toBe(0);
  });
});
