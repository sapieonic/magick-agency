/*
 * A tenant's dialling policy, the super-admin side (docs/security.md SEC19), on real Postgres:
 *  - `GET /super-admin/tenants/:id/dialling-policy` reads the platform's defaults with no row, and
 *    the row's overrides over them once one is saved;
 *  - `PUT` saves only the keys sent, writes the super-admin audit row (reason, before, after) in
 *    the same transaction (a failed row leaves no change, SEC19e), and drops this process's cached
 *    policy for the tenant once it commits;
 *  - a ceiling wider than the platform's is taken up to the absolute bound, 08:00–21:00 (SEC19a), and
 *    the tenant's dialling reads it; one outside the bound is refused, as is a bad body;
 *  - an unknown, deleted or non-uuid tenant is 404; another tenant's policy is untouched.
 * The platform's defaults are pinned here to the production shape (08:00–19:00, India only).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import bcrypt from 'bcryptjs';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { insertTenant } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { superAdminAuditRepository } from '@magick-agency/db/repositories/super-admin-audit.repository';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { superAdminSessionToken } from '../../helpers/super-admin-sign-in.js';

vi.mock('../../../src/config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/config/index.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      superAdmin: { jwtSecret: 'test-super-secret-at-least-16-chars' },
      dialling: { ceiling: { start: '08:00', end: '19:00' }, callingCodes: ['91'], production: false },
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

const { superAdminRoutes } = await import('../../../src/api/routes/super-admin.routes.js');
const { getDiallingPolicyService } = await import('../../../src/dialling-policy/dialling-policy.service.js');
const { checkDestination } = await import('../../../src/dialling-policy/destinations.js');

const ADMIN_EMAIL = 'ops@example.com';
const ADMIN_PASSWORD = 'TestPassword123!';

describe('super-admin dialling policy (integration)', () => {
  let app: ReturnType<typeof Fastify>;
  let token: string;
  let adminId: string;
  let tenantId: string;
  let otherTenantId: string;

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
    otherTenantId = (await insertTenant()).id;
    app = Fastify();
    await app.register(superAdminRoutes, { prefix: '/super-admin' });
    await app.ready();
    token = await superAdminSessionToken(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  const auditWrites = trackSuperAdminAuditWrites();
  afterEach(async () => {
    await auditWrites.drain();
    await app.close();
  });

  afterAll(async () => {
    auditWrites.restore();
    await closePool();
    await closeTestPool();
  });

  const auth = () => ({ authorization: `Bearer ${token}` });
  const get = (id: string) => app.inject({ method: 'GET', url: `/super-admin/tenants/${id}/dialling-policy`, headers: auth() });
  const put = (id: string, payload: unknown) =>
    app.inject({ method: 'PUT', url: `/super-admin/tenants/${id}/dialling-policy`, headers: auth(), payload: payload as object });

  async function auditRows() {
    await auditWrites.drain();
    const { rows } = await getTestPool().query(
      `SELECT admin_id, admin_email, action, resource_type, resource_id, details FROM super_admin_audit_log
        WHERE action = 'update_dialling_policy' ORDER BY created_at`,
    );
    return rows;
  }

  it('needs a super admin', async () => {
    expect((await app.inject({ method: 'GET', url: `/super-admin/tenants/${tenantId}/dialling-policy` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: `/super-admin/tenants/${tenantId}/dialling-policy`, payload: { reason: 'x', max_abandonment_ceiling_pct: 5 } })).statusCode).toBe(401);
  });

  it('reads the platform defaults when the tenant has no policy of its own', async () => {
    const res = await get(tenantId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenant_id: tenantId,
      effective: { calling_ceiling: { start: '08:00', end: '19:00' }, allowed_calling_codes: ['91'], max_abandonment_ceiling_pct: 10 },
      platform: { calling_ceiling: { start: '08:00', end: '19:00' }, allowed_calling_codes: ['91'], max_abandonment_ceiling_pct: 10 },
      overrides: { calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: null },
      dialled_calling_codes: [],
      calling_ceiling_bound: { start: '08:00', end: '21:00' },
      updated_at: null,
    });
  });

  it('saves only the keys sent, audits the change with its reason, and leaves another tenant alone', async () => {
    const first = await put(tenantId, { max_abandonment_ceiling_pct: 15, reason: 'Signed the predictive addendum' });
    expect(first.statusCode).toBe(200);
    expect(first.json().effective.max_abandonment_ceiling_pct).toBe(15);
    expect(first.json().overrides).toEqual({ calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: 15 });

    const second = await put(tenantId, {
      calling_ceiling: { start: '09:00', end: '18:00' },
      allowed_calling_codes: ['91', '971'],
      reason: 'Gulf campaign',
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().overrides).toEqual({
      calling_ceiling: { start: '09:00', end: '18:00' },
      allowed_calling_codes: ['91', '971'],
      max_abandonment_ceiling_pct: 15,
    });
    expect((await get(tenantId)).json().effective).toEqual({
      calling_ceiling: { start: '09:00', end: '18:00' },
      allowed_calling_codes: ['91', '971'],
      max_abandonment_ceiling_pct: 15,
    });

    const { rows: stored } = await getTestPool().query(
      `SELECT tenant_id, updated_by FROM tenant_dialling_policy ORDER BY tenant_id`,
    );
    expect(stored).toEqual([{ tenant_id: tenantId, updated_by: adminId }]);
    expect((await get(otherTenantId)).json().overrides).toEqual({
      calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: null,
    });

    const audit = await auditRows();
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({
      admin_id: adminId,
      admin_email: ADMIN_EMAIL,
      resource_type: 'tenant',
      resource_id: tenantId,
      details: {
        tenant_id: tenantId,
        reason: 'Signed the predictive addendum',
        before: { calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: null },
        after: { calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: 15 },
      },
    });
    expect(audit[1]!.details.before.max_abandonment_ceiling_pct).toBe(15);
    expect(audit[1]!.details.after.calling_ceiling).toEqual({ start: '09:00', end: '18:00' });
  });

  it('a failed audit write leaves no change: the policy, its cache and the trail stay as they were (SEC19e)', async () => {
    const service = getDiallingPolicyService();
    expect((await put(tenantId, { max_abandonment_ceiling_pct: 15, reason: 'First' })).statusCode).toBe(200);
    expect((await service.forTenant(tenantId)).maxAbandonmentCeilingPct).toBe(15);
    const spy = vi.spyOn(superAdminAuditRepository, 'log').mockRejectedValueOnce(new Error('audit insert failed'));
    try {
      const res = await put(tenantId, {
        max_abandonment_ceiling_pct: 25, allowed_calling_codes: ['91', '971'], reason: 'Second',
      });
      expect(res.statusCode).toBe(500);
      // Written on the change's own transaction, not the pool.
      expect(spy.mock.calls[0]![1], 'the audit row was not written in the change\'s transaction').toBeDefined();
    } finally {
      spy.mockRestore();
    }
    const { rows } = await getTestPool().query(
      `SELECT max_abandonment_ceiling_pct, allowed_calling_codes FROM tenant_dialling_policy WHERE tenant_id = $1`, [tenantId],
    );
    expect(rows).toEqual([{ max_abandonment_ceiling_pct: 15, allowed_calling_codes: null }]);
    expect((await service.forTenant(tenantId)).maxAbandonmentCeilingPct).toBe(15);
    expect((await get(tenantId)).json().overrides.max_abandonment_ceiling_pct).toBe(15);
    expect(await auditRows()).toHaveLength(1);
  });

  it('saves a NANP area beside `1`; the tenant then reaches that area and not another (SEC14a)', async () => {
    const res = await put(tenantId, { allowed_calling_codes: ['91', '1', '1-876'], reason: 'US, Canada and Jamaica' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().overrides.allowed_calling_codes).toEqual(['91', '1', '1-876']);
    const { rows } = await getTestPool().query(
      `SELECT allowed_calling_codes FROM tenant_dialling_policy WHERE tenant_id = $1`, [tenantId],
    );
    expect(rows).toEqual([{ allowed_calling_codes: ['91', '1', '1-876'] }]);
    const { allowedCallingCodes } = await getDiallingPolicyService().forTenant(tenantId);
    expect(checkDestination('+18765550100', allowedCallingCodes)).toMatchObject({ ok: true, callingCode: '1-876' });
    expect(checkDestination('+12125550100', allowedCallingCodes)).toMatchObject({ ok: true, callingCode: '1' });
    expect(checkDestination('+18095550100', allowedCallingCodes)).toMatchObject({ ok: false, callingCode: '1-809' });
  });

  it("drops this process's cached policy for the tenant at once", async () => {
    const service = getDiallingPolicyService();
    expect((await service.forTenant(tenantId)).maxAbandonmentCeilingPct).toBe(10);
    expect((await put(tenantId, { max_abandonment_ceiling_pct: 20, reason: 'Raised' })).statusCode).toBe(200);
    expect((await service.forTenant(tenantId)).maxAbandonmentCeilingPct).toBe(20);
  });

  it('takes a ceiling wider than the platform\'s inside the absolute bound, and the tenant is dialled by it (SEC19a)', async () => {
    const service = getDiallingPolicyService();
    expect((await service.forTenant(tenantId)).callingCeiling).toEqual({ start: '08:00', end: '19:00' });
    for (const calling_ceiling of [{ start: '09:00', end: '21:00' }, { start: '08:00', end: '21:00' }]) {
      const res = await put(tenantId, { calling_ceiling, reason: 'Not a lender: evening calls agreed' });
      expect(res.statusCode, JSON.stringify(calling_ceiling)).toBe(200);
      expect(res.json().effective.calling_ceiling).toEqual(calling_ceiling);
      // This process's reader sees it at once: every dial path and display reads the tenant's.
      expect((await service.forTenant(tenantId)).callingCeiling).toEqual(calling_ceiling);
    }
    // Another tenant, with no row, stays on the platform's.
    expect((await service.forTenant(otherTenantId)).callingCeiling).toEqual({ start: '08:00', end: '19:00' });
    const audit = await auditRows();
    expect(audit).toHaveLength(2);
    expect(audit[0]!.details.after.calling_ceiling).toEqual({ start: '09:00', end: '21:00' });
  });

  it('refuses a ceiling outside the absolute bound, 08:00 to 21:00 (SEC19a)', async () => {
    for (const calling_ceiling of [
      { start: '07:00', end: '19:00' },
      { start: '08:00', end: '22:00' },
      { start: '07:59', end: '21:00' },
      { start: '08:00', end: '21:01' },
      { start: '00:00', end: '24:00' },
    ]) {
      const res = await put(tenantId, { calling_ceiling, reason: 'Wider' });
      expect(res.statusCode, JSON.stringify(calling_ceiling)).toBe(400);
      expect(res.json().details[0].path).toEqual(['calling_ceiling']);
      expect(res.json().details[0].message).toContain('between 08:00 and 21:00');
    }
    expect((await getTestPool().query(`SELECT 1 FROM tenant_dialling_policy`)).rowCount).toBe(0);
    expect(await auditRows()).toEqual([]);
  });

  it('refuses a bad body with 400 and saves nothing', async () => {
    const bad: unknown[] = [
      {},
      { reason: 'Nothing to change' },
      { max_abandonment_ceiling_pct: 15 },
      { max_abandonment_ceiling_pct: 0, reason: 'r' },
      { max_abandonment_ceiling_pct: 101, reason: 'r' },
      { calling_ceiling: { start: '19:00', end: '08:00' }, reason: 'r' },
      { calling_ceiling: { start: '8am', end: '19:00' }, reason: 'r' },
      { allowed_calling_codes: [], reason: 'r' },
      { allowed_calling_codes: ['+91'], reason: 'r' },
      { allowed_calling_codes: ['91', '91'], reason: 'r' },
      { allowed_calling_codes: '*', reason: 'r' },
      // SEC14a: an area `1` already covers, or one that is not three digits.
      { allowed_calling_codes: ['1', '1-212'], reason: 'r' },
      { allowed_calling_codes: ['1-87'], reason: 'r' },
      { max_abandonment_ceiling_pct: 15, reason: 'r', extra: true },
      { max_abandonment_ceiling_pct: 15, reason: 'x'.repeat(501) },
    ];
    for (const body of bad) {
      const res = await put(tenantId, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json().error).toBe('Bad Request');
    }
    expect((await getTestPool().query(`SELECT 1 FROM tenant_dialling_policy`)).rowCount).toBe(0);
    expect(await auditRows()).toEqual([]);
  });

  it('holds the highest pause limit to what the campaign controls can honour: 0.5% to 100%, in tenths', async () => {
    // A 0.4% maximum left New campaign with no value it could save (the controls start at 0.5%),
    // and 7.25% could not be reached by a slider in tenths. Refused with the form's own sentence.
    for (const pct of [0.4, 0.1, 7.25, 100.5, '5']) {
      const res = await put(tenantId, { max_abandonment_ceiling_pct: pct, reason: 'r' });
      expect(res.statusCode, String(pct)).toBe(400);
      expect(res.json().details[0].path, String(pct)).toEqual(['max_abandonment_ceiling_pct']);
      expect(res.json().details[0].message, String(pct)).toBe(
        'The highest pause limit must be between 0.5% and 100%, with at most one decimal place, like 7.5.',
      );
    }
    expect((await getTestPool().query(`SELECT 1 FROM tenant_dialling_policy`)).rowCount).toBe(0);
    for (const pct of [0.5, 7.5, 100]) {
      const res = await put(tenantId, { max_abandonment_ceiling_pct: pct, reason: 'r' });
      expect(res.statusCode, String(pct)).toBe(200);
      expect(res.json().effective.max_abandonment_ceiling_pct).toBe(pct);
    }
  });

  it('answers 404 for a non-uuid, unknown or deleted tenant', async () => {
    const deletedId = (await insertTenant()).id;
    await getTestPool().query(`UPDATE tenants SET status = 'deleted' WHERE id = $1`, [deletedId]);
    for (const id of ['not-a-uuid', randomUUID(), deletedId]) {
      expect((await get(id)).statusCode, id).toBe(404);
      const res = await put(id, { max_abandonment_ceiling_pct: 15, reason: 'r' });
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toEqual({ error: 'Not Found', message: 'Tenant not found' });
    }
    expect((await getTestPool().query(`SELECT 1 FROM tenant_dialling_policy`)).rowCount).toBe(0);
  });
});
