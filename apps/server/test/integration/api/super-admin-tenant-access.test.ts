/*
 * Tenant access, the super-admin side (docs/tenant-access.md TA11, TA12), on real Postgres:
 *  - `PUT /super-admin/tenants/:id/access` puts the account on hold (or changes its text, `since`
 *    kept), writes both audit rows (the internal note only on the super-admin one), applies the
 *    hold to this process's service at once, and calls the hold hook only on active → on hold;
 *  - `POST .../access/restore` deletes the row, writes both audit rows, resumes nothing;
 *  - `GET .../access` and `.../access/impact` read the table; `GET /super-admin/tenants` and the
 *    detail carry `access_level`;
 *  - a bad body is 400 in the platform dialect, an unknown or deleted tenant 404.
 * The hold hook is a stub: the real one (`account-hold-pause.ts`) is another work package's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import bcrypt from 'bcryptjs';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { insertTenant } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAccount, insertCampaign } from '../../../../../packages/db/test/integration/fixtures.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { superAdminSessionToken } from '../../helpers/super-admin-sign-in.js';

vi.mock('../../../src/config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/config/index.js')>();
  return { ...actual, config: { ...actual.config, superAdmin: { jwtSecret: 'test-super-secret-at-least-16-chars' } } };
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

const { superAdminRoutes } = await import('../../../src/api/routes/super-admin.routes.js');
const { TenantAccessRepository } = await import('@magick-agency/db/repositories/tenant-access.repository');
const tenantAccess = await import('../../../src/tenant-access/index.js');

const ADMIN_EMAIL = 'ops@example.com';
const ADMIN_PASSWORD = 'TestPassword123!';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const HOLD = {
  level: 'read_only',
  reason: 'payment_due',
  message: '  Payment is overdue. Pay the invoice to continue.  ',
  agent_message: null,
  internal_note: 'Finance ticket 12',
};

describe('super-admin tenant access (integration)', () => {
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
    await getTestPool().query(
      `INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, $2, $3, 'Ops', 'active')`,
      [adminId, ADMIN_EMAIL, await bcrypt.hash(ADMIN_PASSWORD, 10)],
    );
    tenantId = (await insertTenant()).id;

    tenantAccess.resetTenantAccessServiceForTests();
    const svc = tenantAccess.initTenantAccessService({ repo: new TenantAccessRepository(getPool()), pool: getPool(), logger });
    await svc.load();

    app = Fastify();
    await app.register(superAdminRoutes, { prefix: '/super-admin' });
    await app.ready();
    // Both sign-in steps (docs/security.md §3).
    token = await superAdminSessionToken(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  const auditWrites = trackSuperAdminAuditWrites();
  afterEach(async () => {
    tenantAccess.setTenantHoldHook(null);
    await auditWrites.drain();
    await app.close();
  });

  afterAll(async () => {
    auditWrites.restore();
    tenantAccess.resetTenantAccessServiceForTests();
    await closePool();
    await closeTestPool();
  });

  const auth = () => ({ authorization: `Bearer ${token}` });
  const put = (id: string, payload: unknown) => app.inject({ method: 'PUT', url: `/super-admin/tenants/${id}/access`, headers: auth(), payload: payload as object });
  const restore = (id: string, payload: unknown = { internal_note: null }) =>
    app.inject({ method: 'POST', url: `/super-admin/tenants/${id}/access/restore`, headers: auth(), payload: payload as object });

  async function platformRows() {
    const { rows } = await getTestPool().query(
      `SELECT tenant_id, actor_type, user_id, action, resource_type, resource_id, details FROM platform_audit_log WHERE action = 'tenant.access_changed' ORDER BY created_at`,
    );
    return rows;
  }
  async function superAdminRows() {
    await auditWrites.drain();
    const { rows } = await getTestPool().query(
      `SELECT admin_id, admin_email, action, resource_type, resource_id, details FROM super_admin_audit_log WHERE action LIKE 'tenant_access_%' ORDER BY created_at`,
    );
    return rows;
  }

  it('needs a super admin', async () => {
    const res = await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}/access` });
    expect(res.statusCode).toBe(401);
  });

  it('an active tenant reads as active, with nothing set', async () => {
    const res = await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}/access`, headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenant_id: tenantId, level: 'active', reason: null, message: null, agent_message: null,
      internal_note: null, since: null, set_by: null, updated_at: null,
    });
  });

  it('a hold: the row (text trimmed), both audit rows, the service at once, the hook once with the campaigns it paused', async () => {
    const hook = vi.fn(async (t: string) => {
      // The pinned order (TA7): the hold is already applied when the hook runs.
      expect(tenantAccess.getTenantAccessService().refusesOutbound(t)).toBe(true);
      return ['camp-1'];
    });
    tenantAccess.setTenantHoldHook(hook);

    const res = await put(tenantId, HOLD);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.campaigns_paused).toEqual(['camp-1']);
    expect(body.access).toEqual({
      tenant_id: tenantId, level: 'read_only', reason: 'payment_due', message: 'Payment is overdue. Pay the invoice to continue.',
      agent_message: null, internal_note: 'Finance ticket 12', since: expect.any(String),
      set_by: { id: adminId, email: ADMIN_EMAIL }, updated_at: expect.any(String),
    });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(tenantId);
    expect(tenantAccess.getTenantAccessService().level(tenantId)).toBe('read_only');

    const platform = await platformRows();
    expect(platform).toEqual([{
      tenant_id: tenantId, actor_type: 'system', user_id: null, action: 'tenant.access_changed', resource_type: 'tenant', resource_id: tenantId,
      details: {
        level: 'read_only', previous_level: 'active', reason: 'payment_due',
        message: 'Payment is overdue. Pay the invoice to continue.', agent_message: null, since: body.access.since,
      },
    }]);
    expect(JSON.stringify(platform)).not.toContain('Finance ticket');
    const sa = await superAdminRows();
    expect(sa).toHaveLength(1);
    expect(sa[0]).toMatchObject({ admin_id: adminId, admin_email: ADMIN_EMAIL, action: 'tenant_access_set', resource_type: 'tenant', resource_id: tenantId });
    expect(sa[0].details).toMatchObject({ tenant_id: tenantId, before: null, after: { internal_note: 'Finance ticket 12', level: 'read_only' } });

    // The list and the detail say so.
    const list = (await app.inject({ method: 'GET', url: '/super-admin/tenants', headers: auth() })).json().tenants;
    expect(list.find((t: { id: string }) => t.id === tenantId).access_level).toBe('read_only');
    const detail = (await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}`, headers: auth() })).json();
    expect(detail.tenant.access_level).toBe('read_only');
  });

  it('changing the hold text keeps since, moves the version, and calls no hook', async () => {
    const first = (await put(tenantId, HOLD)).json().access;
    const hook = vi.fn(async () => ['camp-1']);
    tenantAccess.setTenantHoldHook(hook);
    const res = await put(tenantId, { ...HOLD, message: 'Pay by Friday.', agent_message: 'Please finish your calls.' });
    expect(res.statusCode).toBe(200);
    const second = res.json();
    expect(second.campaigns_paused).toEqual([]);
    expect(second.access.since).toBe(first.since);
    expect(Date.parse(second.access.updated_at)).toBeGreaterThan(Date.parse(first.updated_at));
    expect(second.access.agent_message).toBe('Please finish your calls.');
    expect(hook).not.toHaveBeenCalled();
    expect((await platformRows()).map((r) => r.details.previous_level)).toEqual(['active', 'read_only']);
  });

  it('restore: the row is gone, both audit rows, active at once, nothing resumed; again is a 200 no-op', async () => {
    const accountId = (await insertAccount(tenantId)).id;
    const paused = await insertCampaign({ tenant_id: tenantId, account_id: accountId, status: 'paused', pause_reason: 'account_on_hold', paused_at: new Date() });
    await put(tenantId, HOLD);

    const res = await restore(tenantId, { internal_note: '  Paid in full ' });
    expect(res.statusCode).toBe(200);
    expect(res.json().access).toMatchObject({ tenant_id: tenantId, level: 'active', since: null });
    expect(tenantAccess.getTenantAccessService().level(tenantId)).toBe('active');
    const { rows } = await getTestPool().query('SELECT count(*)::int AS n FROM tenant_access');
    expect(rows[0].n).toBe(0);
    // TA7: restore never resumes a campaign.
    const camp = await getTestPool().query('SELECT status, pause_reason FROM agency_campaigns WHERE id = $1', [paused.id]);
    expect(camp.rows[0]).toEqual({ status: 'paused', pause_reason: 'account_on_hold' });

    const platform = await platformRows();
    expect(platform.at(-1).details).toEqual({ level: 'active', previous_level: 'read_only', reason: null, message: null, agent_message: null, since: null });
    const sa = await superAdminRows();
    expect(sa.map((r) => r.action)).toEqual(['tenant_access_set', 'tenant_access_restored']);
    expect(sa[1].details).toMatchObject({ internal_note: 'Paid in full', before: { level: 'read_only' } });

    // Restoring it again changes nothing, so it writes nothing: no platform row, no super-admin row.
    const again = await restore(tenantId, { internal_note: 'Again' });
    expect(again.statusCode).toBe(200);
    expect(again.json().access).toMatchObject({ tenant_id: tenantId, level: 'active' });
    expect((await platformRows())).toHaveLength(2);
    expect((await superAdminRows()).map((r) => r.action)).toEqual(['tenant_access_set', 'tenant_access_restored']);
  });

  it('restore needs its body: none is a 400 in the platform dialect, and nothing is written', async () => {
    await put(tenantId, HOLD);
    const res = await app.inject({ method: 'POST', url: `/super-admin/tenants/${tenantId}/access/restore`, headers: auth() });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'Bad Request' });
    expect(tenantAccess.getTenantAccessService().level(tenantId)).toBe('read_only');
    expect((await superAdminRows()).map((r) => r.action)).toEqual(['tenant_access_set']);
  });

  it('impact counts what a hold would touch now', async () => {
    const accountId = (await insertAccount(tenantId)).id;
    await insertCampaign({ tenant_id: tenantId, account_id: accountId, status: 'running' });
    await insertCampaign({ tenant_id: tenantId, account_id: accountId, status: 'paused', pause_reason: 'supervisor', paused_at: new Date() });
    const res = await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}/access/impact`, headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ running_campaigns: 1, calls_in_progress: 0, agents_online: 0, inbound_numbers: 0 });
  });

  it.each([
    ['no reason', { ...HOLD, reason: undefined }],
    ['an unknown reason', { ...HOLD, reason: 'late' }],
    ['an empty message', { ...HOLD, message: '   ' }],
    ['a message over 500', { ...HOLD, message: 'x'.repeat(501) }],
    ['an agent message over 300', { ...HOLD, agent_message: 'x'.repeat(301) }],
    ['a blank agent message', { ...HOLD, agent_message: '  ' }],
    ['an internal note over 2000', { ...HOLD, internal_note: 'x'.repeat(2001) }],
    ['the active level', { ...HOLD, level: 'active' }],
    ['an unknown level', { ...HOLD, level: 'locked' }],
  ])('refuses %s: 400 in the platform dialect, nothing written', async (_label, payload) => {
    const res = await put(tenantId, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'Bad Request', details: expect.any(Array) });
    const { rows } = await getTestPool().query('SELECT count(*)::int AS n FROM tenant_access');
    expect(rows[0].n).toBe(0);
  });

  it('an unknown, malformed or deleted tenant is 404 on every route', async () => {
    const deleted = (await insertTenant({ status: 'deleted' })).id;
    for (const id of [randomUUID(), 'not-a-uuid', deleted]) {
      expect((await app.inject({ method: 'GET', url: `/super-admin/tenants/${id}/access`, headers: auth() })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/super-admin/tenants/${id}/access/impact`, headers: auth() })).statusCode).toBe(404);
      const set = await put(id, HOLD);
      expect(set.statusCode).toBe(404);
      expect(set.json()).toEqual({ error: 'Not Found', message: 'Tenant not found' });
      expect((await restore(id)).statusCode).toBe(404);
    }
    expect(await platformRows()).toEqual([]);
  });
});
