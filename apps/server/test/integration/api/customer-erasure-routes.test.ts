import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * ─── "Erase this number" through the real app and real Postgres ────────────────
 *
 * `POST /proxy/agency/customers/erase` (docs/security.md §6, SEC111–SEC116): session middleware
 * with Firebase stubbed, tenant context, RBAC, the Redis search store and the erasure on real
 * Postgres. What the service deletes is `test/integration/maintenance/customer-erasure.test.ts`'s;
 * this file pins the route: who may erase (`agency.dnc.manage`: account admin and above, never an
 * operator, viewer or agent), where (an account admin in their accounts only; an organisation
 * admin or owner across the organisation), by a search of their own (`404 search_expired`
 * otherwise, the number never in the body), a live call's `409 call_in_progress`, and the audit
 * row written with the erasure (the choice made and a keyed hash, never the number), and the choice
 * itself (`add_to_dnc`, SEC113: left out blocks, `false` leaves the Do Not Call list alone).
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'customer-erasure-routes-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));
vi.mock('../../../src/storage/s3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/storage/s3.js')>()),
  deleteFile: vi.fn(async () => undefined),
  deleteAllVersions: vi.fn(async () => 0),
  isStorageConfigured: () => true,
}));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  drainAudits, headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { auditNumberHash } from '../../../src/audit/number-hash.js';
import { CUSTOMER_ERASURE_IN_PROGRESS_MESSAGE } from '@magick-agency/contracts/api/agency/customer-erasure';

const NUMBER = '+919876511111';
const TYPED = '98765 11111';

let loaded: LoadApp;
let floor: TenantFloor;
let foreign: TenantFloor;
let accountB: string;
let campaignB: string;
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

async function user(role: string, accountId: string | null, f: TenantFloor = floor): Promise<Actor> {
  const id = randomUUID();
  const uid = `erase-${role}-${id.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [id, uid, `${uid}@load.example.com`, role]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')`,
    [randomUUID(), id, f.tenant, accountId, role]);
  return { id, uid, tok: `tok:${uid}`, role: 'agent', ip: `10.66.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}` };
}

async function post(path: string, actor: Actor, body: unknown, f: TenantFloor = floor) {
  return loaded.app.inject({
    method: 'POST',
    url: `/proxy/agency/customers/${path}`,
    headers: headersFor(actor, f, { 'content-type': 'application/json' }),
    payload: JSON.stringify(body),
  });
}

async function searchId(actor: Actor, f: TenantFloor = floor): Promise<string> {
  const res = await post('search', actor, { by: 'phone', value: TYPED, country: 'IN' }, f);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().search_id as string;
}

/** A roster row with the number and one ended attempt on it. */
async function rosterRow(f: { tenant: string }, accountId: string, campaignId: string, attemptState = 'ended'): Promise<string> {
  const contact = randomUUID();
  await q(`INSERT INTO agency_contacts (id, tenant_id, account_id, campaign_id, phone_e164, state) VALUES ($1, $2, $3, $4, $5, 'completed')`,
    [contact, f.tenant, accountId, campaignId, NUMBER]);
  await q(`INSERT INTO agency_call_attempts (tenant_id, account_id, campaign_id, contact_id, attempt_number, caller_id, state)
           VALUES ($1, $2, $3, $4, 1, '+919000000001', $5)`, [f.tenant, accountId, campaignId, contact, attemptState]);
  return contact;
}

const contactThere = async (id: string) => (await q('SELECT 1 FROM agency_contacts WHERE id = $1', [id])).rowCount === 1;
const dncRows = async (tenant: string) =>
  (await q('SELECT account_id, campaign_id, source, added_by FROM dnc_entries WHERE tenant_id = $1 ORDER BY account_id NULLS FIRST', [tenant])).rows;

async function erasureAudits(tenant: string) {
  await drainAudits();
  return (await q(`SELECT actor_type, user_id, details FROM platform_audit_log WHERE tenant_id = $1 AND action = 'customer_data.erased'`,
    [tenant])).rows as Array<{ actor_type: string; user_id: string | null; details: Record<string, unknown> }>;
}

let inA: string;
let inB: string;
let inForeign: string;

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
});

beforeEach(async () => {
  await truncateAll();
  [floor, foreign] = await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 }) as [TenantFloor, TenantFloor];
  accountB = randomUUID();
  await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'South', $3, '{}'::jsonb, 'active')`,
    [accountB, floor.tenant, `south-${accountB.slice(0, 8)}`]);
  campaignB = randomUUID();
  await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, $3, 'South', ARRAY['+919000000001'], 'draft')`,
    [campaignB, floor.tenant, accountB]);
  inA = await rosterRow(floor, floor.account, floor.campaigns[0]!);
  inB = await rosterRow(floor, accountB, campaignB);
  inForeign = await rosterRow(foreign, foreign.account, foreign.campaigns[0]!);
});

afterAll(async () => {
  await stopLoadApp(loaded);
});

describe('who may erase (SEC111)', () => {
  it.each(['agent', 'viewer', 'operator'])('%s: 403, nothing erased', async (role) => {
    const actor = await user(role, floor.account);
    const id = await searchId(actor);
    const res = await post('erase', actor, { search_id: id });
    expect(res.statusCode, res.body).toBe(403);
    expect(await contactThere(inA)).toBe(true);
    expect(await dncRows(floor.tenant)).toEqual([]);
  });

  it('a search that is not the caller\'s, or none: 404 search_expired, nothing erased', async () => {
    const admin = floor.supervisors[0]!;
    const another = await user('account_admin', floor.account);
    const theirs = await searchId(another);
    for (const searchIdSent of [theirs, 'chs_not-a-search', randomUUID()]) {
      const res = await post('erase', admin, { search_id: searchIdSent });
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().code).toBe('search_expired');
    }
    // Another tenant's admin with this tenant's search id.
    const res = await post('erase', foreign.supervisors[0]!, { search_id: theirs }, foreign);
    expect(res.statusCode, res.body).toBe(404);
    expect(await contactThere(inA)).toBe(true);
    expect(await contactThere(inForeign)).toBe(true);
  });

  it('a body without a search id is 400', async () => {
    const res = await post('erase', floor.supervisors[0]!, { phone: NUMBER });
    expect(res.statusCode, res.body).toBe(400);
  });
});

describe('where it erases (SEC111)', () => {
  it('an account admin: their account only, the number listed there, the audit row with a hash', async () => {
    const admin = floor.supervisors[0]!;
    const res = await post('erase', admin, { search_id: await searchId(admin) });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.json()).toMatchObject({ erased: { contacts: 1, attempts: 1 }, dnc: 'added', files_not_deleted: 0 });
    expect(await contactThere(inA)).toBe(false);
    expect(await contactThere(inB)).toBe(true);
    expect(await contactThere(inForeign)).toBe(true);
    expect(await dncRows(floor.tenant)).toEqual([{ account_id: floor.account, campaign_id: null, source: 'erasure', added_by: admin.id }]);
    expect(await dncRows(foreign.tenant)).toEqual([]);

    const audits = await erasureAudits(floor.tenant);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_type: 'human', user_id: admin.id });
    expect(audits[0]!.details).toMatchObject({
      number_hash: auditNumberHash(NUMBER), scope: 'accounts', account_ids: [floor.account], via: 'console', add_to_dnc: true, dnc: 'added',
    });
    expect(JSON.stringify(audits[0]!.details)).not.toContain('9876511111');
    expect(res.body).not.toContain('9876511111');
  });

  it('an organisation owner: every account, the number listed once for every campaign', async () => {
    const owner = await user('tenant_owner', null);
    const res = await post('erase', owner, { search_id: await searchId(owner) });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ erased: { contacts: 2, attempts: 2 }, dnc: 'added' });
    expect(await contactThere(inA)).toBe(false);
    expect(await contactThere(inB)).toBe(false);
    expect(await contactThere(inForeign)).toBe(true);
    expect(await dncRows(floor.tenant)).toEqual([{ account_id: null, campaign_id: null, source: 'erasure', added_by: owner.id }]);
    expect((await erasureAudits(floor.tenant))[0]!.details).toMatchObject({ scope: 'tenant', account_ids: null });

    // Again: nothing left, already listed.
    const again = await post('erase', owner, { search_id: await searchId(owner) });
    expect(again.json()).toMatchObject({ erased: { contacts: 0, attempts: 0 }, dnc: 'already_listed' });
  });

  it('`add_to_dnc: true` blocks as leaving it out does', async () => {
    const admin = floor.supervisors[0]!;
    const res = await post('erase', admin, { search_id: await searchId(admin), add_to_dnc: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().dnc).toBe('added');
    expect(await dncRows(floor.tenant)).toEqual([{ account_id: floor.account, campaign_id: null, source: 'erasure', added_by: admin.id }]);
  });

  it.each(['account_admin', 'tenant_owner'])('`add_to_dnc: false`, %s: the data goes, nothing is listed, the audit row says so', async (role) => {
    const actor = await user(role, role === 'tenant_owner' ? null : floor.account);
    const res = await post('erase', actor, { search_id: await searchId(actor), add_to_dnc: false });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ erased: { contacts: role === 'tenant_owner' ? 2 : 1 }, dnc: 'not_added' });
    expect(await contactThere(inA)).toBe(false);
    expect(await dncRows(floor.tenant)).toEqual([]);
    const audits = await erasureAudits(floor.tenant);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ number_hash: auditNumberHash(NUMBER), add_to_dnc: false, dnc: 'not_added' });
    expect(JSON.stringify(audits[0]!.details)).not.toContain('9876511111');
  });

  it.each(['false', 0, null])('`add_to_dnc: %j` is 400, nothing erased', async (value) => {
    const admin = floor.supervisors[0]!;
    const res = await post('erase', admin, { search_id: await searchId(admin), add_to_dnc: value });
    expect(res.statusCode, res.body).toBe(400);
    expect(await contactThere(inA)).toBe(true);
  });

  it('a call with the number on the line: 409 call_in_progress, nothing erased or audited', async () => {
    await q(`UPDATE agency_call_attempts SET state = 'bridged' WHERE contact_id = $1`, [inA]);
    const admin = floor.supervisors[0]!;
    const res = await post('erase', admin, { search_id: await searchId(admin) });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({ error: 'Conflict', code: 'call_in_progress', message: CUSTOMER_ERASURE_IN_PROGRESS_MESSAGE });
    expect(await contactThere(inA)).toBe(true);
    expect(await dncRows(floor.tenant)).toEqual([]);
    expect(await erasureAudits(floor.tenant)).toEqual([]);
  });
});
