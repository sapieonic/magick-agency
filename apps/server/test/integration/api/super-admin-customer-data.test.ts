/*
 * A tenant's customer data, the super-admin side (docs/security.md §6), on real Postgres:
 *  - `GET /super-admin/tenants/:id/retention` reads the tenant's own period, or the deployment's;
 *  - `PUT …/retention` sets or clears it, held between `RETENTION_MIN_DAYS` and ten years, with its
 *    `super_admin_audit_log` row in the same transaction (SEC100, SEC105, SEC111);
 *  - `POST …/erasures` erases one number across the whole tenant (every account, the rows with no
 *    account), lists it once for every campaign, and writes both audit rows (super-admin and the
 *    tenant's `customer_data.erased`, the SYSTEM actor) with a keyed hash, never the number; a live
 *    call is `409 call_in_progress` (SEC111–SEC116);
 *  - a bad body is 400 in the platform dialect, an unknown or deleted tenant 404, no token 401.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import bcrypt from 'bcryptjs';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { insertTenant } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertRow } from '../../../../../packages/db/test/integration/fixtures.js';
import { superAdminSessionToken } from '../../helpers/super-admin-sign-in.js';

vi.mock('../../../src/config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/config/index.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      superAdmin: { jwtSecret: 'test-super-secret-at-least-16-chars' },
      retention: { ...actual.config.retention, minDays: 30, agencyRetentionDays: 180 },
    },
  };
});
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/cache/redis-cache.js', () => ({
  redisCache: {
    get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn(), delByPattern: vi.fn(),
    async delForRevocation() { return true; },
    incrementGeneration: vi.fn().mockResolvedValue(1),
    setIfGenerationMatches: vi.fn().mockResolvedValue(true),
  },
}));
vi.mock('../../../src/storage/s3.js', () => ({ deleteFile: vi.fn(async () => undefined), isStorageConfigured: () => true }));

const { superAdminRoutes } = await import('../../../src/api/routes/super-admin.routes.js');
const { auditNumberHash } = await import('../../../src/audit/number-hash.js');

const ADMIN_EMAIL = 'ops@example.com';
const ADMIN_PASSWORD = 'TestPassword123!';
const NUMBER = '+919876522222';
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

describe('super-admin customer data (integration)', () => {
  let app: ReturnType<typeof Fastify>;
  let token: string;
  let adminId: string;
  let tenantId: string;

  beforeAll(() => {
    initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
  });

  beforeEach(async () => {
    await truncateAll();
    adminId = randomUUID();
    await q(`INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, $2, $3, 'Ops', 'active')`,
      [adminId, ADMIN_EMAIL, await bcrypt.hash(ADMIN_PASSWORD, 10)]);
    tenantId = (await insertTenant()).id;
    app = Fastify();
    await app.register(superAdminRoutes, { prefix: '/super-admin' });
    await app.ready();
    token = await superAdminSessionToken(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(async () => {
    await closePool();
    await closeTestPool();
  });

  const auth = () => ({ authorization: `Bearer ${token}` });
  const get = (id: string) => app.inject({ method: 'GET', url: `/super-admin/tenants/${id}/retention`, headers: auth() });
  const put = (id: string, payload: unknown) => app.inject({ method: 'PUT', url: `/super-admin/tenants/${id}/retention`, headers: auth(), payload: payload as object });
  const erase = (id: string, payload: unknown) => app.inject({ method: 'POST', url: `/super-admin/tenants/${id}/erasures`, headers: auth(), payload: payload as object });
  const saAudits = async (action: string) =>
    (await q('SELECT admin_id, action, resource_type, resource_id, details FROM super_admin_audit_log WHERE action = $1', [action])).rows;

  describe('retention (SEC100)', () => {
    it('needs a super admin', async () => {
      expect((await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}/retention` })).statusCode).toBe(401);
      expect((await app.inject({ method: 'PUT', url: `/super-admin/tenants/${tenantId}/retention`, payload: { retention_days: 60 } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: `/super-admin/tenants/${tenantId}/erasures`, payload: { phone_e164: NUMBER } })).statusCode).toBe(401);
    });

    it('a tenant with nothing set follows the deployment', async () => {
      const res = await get(tenantId);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        tenant_id: tenantId, retention_days: null, deployment_days: 180, effective_days: 180,
        min_days: 30, max_days: 3650, updated_at: null, updated_by: null,
      });
    });

    it('set, then cleared: the row, the answer and one audit row each', async () => {
      const set = await put(tenantId, { retention_days: 400 });
      expect(set.statusCode, set.body).toBe(200);
      expect(set.json()).toMatchObject({ retention_days: 400, effective_days: 400, updated_by: { id: adminId, email: ADMIN_EMAIL } });
      expect((await get(tenantId)).json()).toMatchObject({ retention_days: 400 });
      expect(await saAudits('tenant_retention_set')).toEqual([{
        admin_id: adminId, action: 'tenant_retention_set', resource_type: 'tenant', resource_id: tenantId,
        details: { retention_days: 400, previous_days: null, deployment_days: 180 },
      }]);

      const cleared = await put(tenantId, { retention_days: null });
      expect(cleared.statusCode, cleared.body).toBe(200);
      expect(cleared.json()).toMatchObject({ retention_days: null, effective_days: 180, updated_at: null });
      expect((await q('SELECT count(*)::int AS n FROM tenant_data_retention')).rows[0].n).toBe(0);
      expect(await saAudits('tenant_retention_cleared')).toEqual([{
        admin_id: adminId, action: 'tenant_retention_cleared', resource_type: 'tenant', resource_id: tenantId,
        details: { retention_days: null, previous_days: 400, deployment_days: 180 },
      }]);
    });

    it.each([
      ['below the floor', { retention_days: 29 }],
      ['above ten years', { retention_days: 3651 }],
      ['not a whole number', { retention_days: 45.5 }],
      ['a string', { retention_days: '60' }],
      ['missing', {}],
      ['an unknown field', { retention_days: 60, extra: true }],
    ])('%s: 400, nothing written', async (_name, body) => {
      const res = await put(tenantId, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe('Bad Request');
      expect((await q('SELECT count(*)::int AS n FROM tenant_data_retention')).rows[0].n).toBe(0);
      expect(await saAudits('tenant_retention_set')).toEqual([]);
    });

    it('a period saved under a floor raised since reads as the floor, as the purge applies it (SEC100a)', async () => {
      const { config } = await import('../../../src/config/index.js');
      expect((await put(tenantId, { retention_days: 30 })).statusCode).toBe(200);
      config.retention.minDays = 90;
      try {
        expect((await get(tenantId)).json()).toMatchObject({ retention_days: 30, effective_days: 90, min_days: 90 });
      } finally {
        config.retention.minDays = 30;
      }
    });

    it('an unknown, deleted or malformed tenant: 404', async () => {
      const deleted = (await insertTenant({ status: 'deleted' })).id;
      for (const id of [randomUUID(), deleted, 'not-a-uuid']) {
        expect((await get(id)).statusCode).toBe(404);
        expect((await put(id, { retention_days: 60 })).statusCode).toBe(404);
        expect((await erase(id, { phone_e164: NUMBER })).statusCode).toBe(404);
      }
    });
  });

  describe('erasure (SEC111)', () => {
    async function rosterRow(accountId: string, attemptState = 'ended'): Promise<string> {
      const campaign = (await insertRow('agency_campaigns', {
        tenant_id: tenantId, account_id: accountId, name: 'Renewals', caller_ids: ['+14155550100'], status: 'running',
      })).id as string;
      const contact = (await insertRow('agency_contacts', {
        campaign_id: campaign, tenant_id: tenantId, account_id: accountId, phone_e164: NUMBER, state: 'completed',
      })).id as string;
      await insertRow('agency_call_attempts', {
        campaign_id: campaign, contact_id: contact, tenant_id: tenantId, account_id: accountId,
        attempt_number: 1, caller_id: '+14155550100', state: attemptState,
      });
      return contact;
    }
    const account = async () => (await insertRow('accounts', { tenant_id: tenantId, name: 'North', slug: `a-${randomUUID()}` })).id as string;

    it('every account of the tenant, listed once, both audit rows with a hash', async () => {
      const a = await rosterRow(await account());
      const b = await rosterRow(await account());
      const otherTenant = (await insertTenant()).id;
      const otherAccount = (await insertRow('accounts', { tenant_id: otherTenant, name: 'X', slug: `a-${randomUUID()}` })).id;
      const otherCampaign = (await insertRow('agency_campaigns', { tenant_id: otherTenant, account_id: otherAccount, name: 'X', caller_ids: ['+14155550100'] })).id;
      const kept = (await insertRow('agency_contacts', { campaign_id: otherCampaign, tenant_id: otherTenant, account_id: otherAccount, phone_e164: NUMBER })).id;

      const res = await erase(tenantId, { phone_e164: NUMBER });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ erased: { contacts: 2, attempts: 2 }, dnc: 'added', files_not_deleted: 0 });
      expect((await q('SELECT id FROM agency_contacts')).rows).toEqual([{ id: kept }]);
      expect([a, b]).not.toContain(kept);
      expect((await q('SELECT tenant_id, account_id, campaign_id, source, added_by FROM dnc_entries')).rows).toEqual([
        { tenant_id: tenantId, account_id: null, campaign_id: null, source: 'erasure', added_by: null },
      ]);

      const sa = await saAudits('erase_customer_data');
      expect(sa).toHaveLength(1);
      expect(sa[0]).toMatchObject({ admin_id: adminId, resource_type: 'tenant', resource_id: tenantId, details: { number_hash: auditNumberHash(NUMBER), add_to_dnc: true, dnc: 'added' } });
      const platform = (await q(`SELECT tenant_id, actor_type, details FROM platform_audit_log WHERE action = 'customer_data.erased'`)).rows;
      expect(platform).toHaveLength(1);
      expect(platform[0]).toMatchObject({ tenant_id: tenantId, actor_type: 'system', details: { number_hash: auditNumberHash(NUMBER), scope: 'tenant', add_to_dnc: true, via: 'super_admin' } });
      for (const row of [...sa, ...platform]) expect(JSON.stringify(row)).not.toContain('9876522222');
    });

    it('`add_to_dnc: false`: the data goes, nothing is listed, and both audit rows say so (SEC113)', async () => {
      await rosterRow(await account());

      const res = await erase(tenantId, { phone_e164: NUMBER, add_to_dnc: false });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ erased: { contacts: 1, attempts: 1 }, dnc: 'not_added' });
      expect((await q('SELECT count(*)::int AS n FROM dnc_entries')).rows[0].n).toBe(0);
      const sa = await saAudits('erase_customer_data');
      const platform = (await q(`SELECT details FROM platform_audit_log WHERE action = 'customer_data.erased'`)).rows;
      expect([sa.length, platform.length]).toEqual([1, 1]);
      for (const row of [...sa, ...platform]) {
        expect(row.details).toMatchObject({ number_hash: auditNumberHash(NUMBER), add_to_dnc: false, dnc: 'not_added' });
        expect(JSON.stringify(row)).not.toContain('9876522222');
      }
    });

    it('a live call: 409 call_in_progress, nothing erased or audited', async () => {
      const contact = await rosterRow(await account(), 'bridged');
      const res = await erase(tenantId, { phone_e164: NUMBER });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().code).toBe('call_in_progress');
      expect((await q('SELECT id FROM agency_contacts')).rows).toEqual([{ id: contact }]);
      expect(await saAudits('erase_customer_data')).toEqual([]);
      expect((await q('SELECT count(*)::int AS n FROM dnc_entries')).rows[0].n).toBe(0);
    });

    it.each([
      ['not E.164', { phone_e164: '98765 22222' }],
      ['no plus', { phone_e164: '919876522222' }],
      ['too short', { phone_e164: '+91987' }],
      ['missing', {}],
      ['a choice that is not true or false', { phone_e164: NUMBER, add_to_dnc: 'false' }],
    ])('%s: 400, nothing erased', async (_name, body) => {
      await rosterRow(await account());
      const res = await erase(tenantId, body);
      expect(res.statusCode, res.body).toBe(400);
      expect((await q('SELECT count(*)::int AS n FROM agency_contacts')).rows[0].n).toBe(1);
    });
  });
});
