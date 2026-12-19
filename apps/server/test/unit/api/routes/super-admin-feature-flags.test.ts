/*
 * The route (`src/api/routes/super-admin-feature-flags.routes.ts`) runs its validation and
 * audit over the flag handler bodies in-process, so the assertions are on the in-process
 * effect — the `featureFlagRepository` call, the flag-service `invalidate` /
 * `resolveAllWithSource` call, and the response body.
 *  - ids are UUIDs (`tenant-1`, `t1`, `acc-1` → TENANT_1 …): the validator is `.uuid()` because
 *    `feature_flag_overrides.tenant_id/account_id` are UUID columns in the baseline.
 *  - the main flag is `agency_dialer_enabled`. `ai_turn_transcript_logging` and `prewarm_enabled`
 *    are unregistered fixture definitions, resolved through a `getFlag` fallback below — the
 *    same technique as `test/helpers/fixture-flags.ts`; `allFlags()` never sees them.
 *  - 'does NOT audit when the handler rejects (4xx)': the in-process handler only rejects a
 *    bad body, so the payload's value is `'yes'` (an `Invalid Value` 422).
 *  - 'GET /feature-flags/resolve validates + 404s an unknown tenant': a non-UUID `ghost` is a
 *    400, so the unknown tenant is a well-formed UUID; a separate case pins the 400.
 *  - 'a global enable gets the 422 Invalid Scope…': asserts the in-process 422 and
 *    that nothing was written.
 *  - 'handler 4xx without a global error mask': there is no `errorMaskHook`, so the "masked"
 *    app is a plain Fastify app; the bodies asserted are the route's own first-party 4xx.
 * Not covered, because there is nothing to test: a broadcast-concurrency cache bust (no
 * broadcast campaigns, `afterOverrideWrite` is deleted), an unreachable upstream (no hop),
 * an `Invalid Scope` row for bulk (every
 * flag permits tenant scope), and masking of upstream 4xx/5xx (no upstream response and no
 * error mask).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { signTestSuperAdminToken } from '../../../helpers/super-admin-token.js';

const JWT_SECRET = 'test-secret-1234567890';

const mocks = vi.hoisted(() => ({
  superAdminRepo: { findById: vi.fn(), findSessionById: vi.fn() },
  tenantRepo: { findById: vi.fn() },
  auditLog: vi.fn().mockResolvedValue(undefined),
  // The flag handler's collaborators, called in-process.
  flagRepo: {
    findGlobal: vi.fn(),
    findByFlag: vi.fn(),
    findByTenant: vi.fn(),
    findOne: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
  },
  resolveAllWithSource: vi.fn(),
  invalidate: vi.fn(),
  coreAuditLog: vi.fn(),
}));

vi.mock('../../../../src/config/index.js', () => ({
  config: { superAdmin: { jwtSecret: 'test-secret-1234567890' } },
}));
vi.mock('@magick-agency/db/repositories/super-admin.repository', () => ({
  superAdminRepository: mocks.superAdminRepo,
}));
vi.mock('@magick-agency/db/repositories/tenant.repository', () => ({
  tenantRepository: mocks.tenantRepo,
}));
vi.mock('@magick-agency/db/repositories/super-admin-audit.repository', () => ({
  superAdminAuditRepository: { log: mocks.auditLog },
}));
vi.mock('@magick-agency/db/repositories/feature-flag.repository', () => ({
  featureFlagRepository: mocks.flagRepo,
}));
vi.mock('../../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => ({
    resolveAllWithSource: mocks.resolveAllWithSource,
    invalidate: mocks.invalidate,
  }),
}));
vi.mock('../../../../src/audit/audit-logger.js', () => ({
  auditLogger: { log: mocks.coreAuditLog },
}));
// Unregistered fixture flags, resolvable by key only.
vi.mock('../../../../src/feature-flags/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/feature-flags/registry.js')>();
  const { FIXTURE_FLAGS } = await import('../../../helpers/fixture-flags.js');
  const fixtures = new Map<string, import('../../../../src/feature-flags/registry.js').FlagDefinition>([
    // The `ai_turn_transcript_logging` fixture definition.
    ['ai_turn_transcript_logging', Object.freeze({
      key: 'ai_turn_transcript_logging',
      type: 'boolean',
      default: false,
      scopes: ['tenant', 'account'],
      clientExposed: false,
      owner: 'voice',
      description:
        'Add the bot turn transcript text to the per-turn AI summary log line '
        + '(personal data in logs: test accounts only; default off)',
    }) as import('../../../../src/feature-flags/registry.js').FlagDefinition],
    ['prewarm_enabled', FIXTURE_FLAGS.prewarm_enabled],
  ]);
  return { ...actual, getFlag: (key: string) => actual.getFlag(key) ?? fixtures.get(key) };
});

import Fastify from 'fastify';
import { superAdminFeatureFlagsRoutes } from '../../../../src/api/routes/super-admin-feature-flags.routes.js';

const SA_ID = 'sa-1';
const TENANT_1 = '11111111-1111-4111-8111-111111111111';
const ACC_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const T1 = '22222222-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const GHOST = '99999999-9999-4999-8999-999999999999';

function makeToken(overrides: Record<string, unknown> = {}): string {
  return signTestSuperAdminToken({ sub: SA_ID, email: 'admin@test.com', ...overrides }, JWT_SECRET);
}
function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${makeToken()}`, 'content-type': 'application/json' };
}

/** "The handler was reached" ⇔ it touched the repository or the flag service. */
function coreTouched(): boolean {
  return Object.values(mocks.flagRepo).some((fn) => fn.mock.calls.length > 0)
    || mocks.resolveAllWithSource.mock.calls.length > 0;
}

describe('super-admin feature-flags routes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.superAdminRepo.findById.mockResolvedValue({
      id: SA_ID, email: 'admin@test.com', name: 'Admin', status: 'active',
    });
    mocks.superAdminRepo.findSessionById.mockResolvedValue({
      id: SA_ID, email: 'admin@test.com', name: 'Admin', status: 'active', token_version: 1,
    });
    mocks.tenantRepo.findById.mockResolvedValue({ id: TENANT_1, name: 'Tenant One' });
    mocks.flagRepo.findGlobal.mockResolvedValue([]);
    mocks.flagRepo.findByFlag.mockResolvedValue([]);
    mocks.flagRepo.findByTenant.mockResolvedValue([]);
    mocks.flagRepo.findOne.mockResolvedValue(null);
    mocks.flagRepo.upsert.mockResolvedValue({ id: 'ff-1' });
    mocks.flagRepo.delete.mockResolvedValue(true);
    mocks.resolveAllWithSource.mockResolvedValue({ agency_dialer_enabled: { value: false, source: 'default' } });
    mocks.invalidate.mockResolvedValue(undefined);

    app = Fastify();
    await app.register(superAdminFeatureFlagsRoutes, { prefix: '/super-admin' });
    await app.ready();
  });

  describe('auth', () => {
    it('401 without a token; the handler is not reached', async () => {
      const res = await app.inject({ method: 'GET', url: '/super-admin/feature-flags' });
      expect(res.statusCode).toBe(401);
      expect(coreTouched()).toBe(false);
    });

    it('401 with an invalid JWT on a write', async () => {
      const res = await app.inject({
        method: 'PUT', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
        payload: { scope_type: 'global', value: true },
      });
      expect(res.statusCode).toBe(401);
      expect(coreTouched()).toBe(false);
    });
  });

  describe('GET catalog + resolve + per-flag', () => {
    it('GET /feature-flags reads the global flags', async () => {
      const res = await app.inject({ method: 'GET', url: '/super-admin/feature-flags', headers: authHeaders() });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.findGlobal).toHaveBeenCalledTimes(1);
      expect(res.json().flags.map((f: { key: string }) => f.key)).toEqual([
        'agency_call_analysis', 'agency_dialer_enabled', 'agency_late_binding', 'agency_softphone_enabled',
        'agency_console_alaw8', 'agency_contact_assignment_enabled', 'agency_reports_enabled', 'agency_inbound_enabled',
        'agency_inbound_ring_enabled', 'agency_live_listen_enabled', 'agency_live_listen_unrecorded',
        'agency_floor_assist_enabled', 'agency_compare_enabled', 'agency_team_performance_enabled',
        'agency_campaign_templates_enabled', 'agency_automations_enabled',
        'agency_talking_style_enabled', 'agency_talking_style_sample_percent', 'agency_talking_style_daily_cap',
        'agency_predictive_enabled',
      ]);
    });

    it('GET /feature-flags/resolve validates + 404s an unknown tenant', async () => {
      mocks.tenantRepo.findById.mockResolvedValue(null);
      const res = await app.inject({
        method: 'GET', url: `/super-admin/feature-flags/resolve?tenant_id=${GHOST}`, headers: authHeaders(),
      });
      expect(res.statusCode).toBe(404);
      expect(coreTouched()).toBe(false);
    });

    // The validator's `.uuid()` (baseline UUID columns): `tenant_id=ghost` would
    // otherwise reach Postgres as 22P02, a 500.
    it('GET /feature-flags/resolve 400s a non-UUID tenant_id before any lookup', async () => {
      const res = await app.inject({
        method: 'GET', url: '/super-admin/feature-flags/resolve?tenant_id=ghost', headers: authHeaders(),
      });
      expect(res.statusCode).toBe(400);
      expect(mocks.tenantRepo.findById).not.toHaveBeenCalled();
      expect(coreTouched()).toBe(false);
    });

    it('GET /feature-flags/resolve forwards tenant_id/account_id', async () => {
      const res = await app.inject({
        method: 'GET', url: `/super-admin/feature-flags/resolve?tenant_id=${TENANT_1}&account_id=${ACC_1}`, headers: authHeaders(),
      });
      expect(res.statusCode).toBe(200);
      expect(mocks.resolveAllWithSource).toHaveBeenCalledWith({ tenantId: TENANT_1, accountId: ACC_1 });
      expect(mocks.flagRepo.findByTenant).toHaveBeenCalledWith(TENANT_1);
      expect(res.json()).toMatchObject({
        tenant_id: TENANT_1, account_id: ACC_1,
        effective: { agency_dialer_enabled: false }, source: { agency_dialer_enabled: 'default' },
      });
    });

    it('GET /feature-flags/:flagKey forwards the path (resolve is NOT captured by :flagKey)', async () => {
      const res = await app.inject({ method: 'GET', url: '/super-admin/feature-flags/agency_dialer_enabled', headers: authHeaders() });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.findByFlag).toHaveBeenCalledWith('agency_dialer_enabled');
      expect(res.json().flag.key).toBe('agency_dialer_enabled');
    });
  });

  describe('PUT override', () => {
    it('threads updated_by=superAdmin.id, audits locally on success', async () => {
      const res = await app.inject({
        method: 'PUT', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: authHeaders(), payload: { scope_type: 'tenant', tenant_id: TENANT_1, value: true },
      });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledWith({
        flag_key: 'agency_dialer_enabled',
        scope_type: 'tenant',
        tenant_id: TENANT_1,
        account_id: undefined,
        value: true,
        reason: undefined,
        expires_at: null,
        updated_by: SA_ID,
      });
      expect(mocks.invalidate).toHaveBeenCalledWith({ tenantId: TENANT_1 });
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        admin_id: SA_ID, admin_email: 'admin@test.com',
        action: 'feature_flag.override.upserted', resource_type: 'feature_flag', resource_id: 'agency_dialer_enabled',
      }));
    });

    it('does NOT audit when the handler rejects (4xx)', async () => {
      const res = await app.inject({
        method: 'PUT', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: authHeaders(), payload: { scope_type: 'tenant', tenant_id: TENANT_1, value: 'yes' },
      });
      expect(res.statusCode).toBe(422);
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
      expect(mocks.auditLog).not.toHaveBeenCalled();
    });

    it('400 on a scope-incoherent body (global + tenant_id), the handler is not reached', async () => {
      const res = await app.inject({
        method: 'PUT', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: authHeaders(), payload: { scope_type: 'global', tenant_id: T1, value: true },
      });
      expect(res.statusCode).toBe(400);
      expect(coreTouched()).toBe(false);
    });
  });

  describe('DELETE override', () => {
    it('forwards DELETE with updated_by and audits', async () => {
      const res = await app.inject({
        method: 'DELETE', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: authHeaders(), payload: { scope_type: 'tenant', tenant_id: TENANT_1 },
      });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.delete).toHaveBeenCalledWith({
        flag_key: 'agency_dialer_enabled', scope_type: 'tenant', tenant_id: TENANT_1, account_id: undefined,
      });
      expect(mocks.invalidate).toHaveBeenCalledWith({ tenantId: TENANT_1 });
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        admin_id: SA_ID,
        action: 'feature_flag.override.deleted',
      }));
    });
  });

  describe('POST bulk', () => {
    it('forwards the tenant list with updated_by and audits', async () => {
      const res = await app.inject({
        method: 'POST', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides/bulk',
        headers: authHeaders(), payload: { tenant_ids: [T1, T2], value: true },
      });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenNthCalledWith(1, {
        flag_key: 'agency_dialer_enabled', scope_type: 'tenant', tenant_id: T1, value: true,
        reason: undefined, updated_by: SA_ID,
      });
      expect(mocks.flagRepo.upsert).toHaveBeenNthCalledWith(2, {
        flag_key: 'agency_dialer_enabled', scope_type: 'tenant', tenant_id: T2, value: true,
        reason: undefined, updated_by: SA_ID,
      });
      expect(res.json()).toEqual({ applied: [T1, T2], failed: [] });
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        action: 'feature_flag.override.bulk',
      }));
    });

    it('400 on empty tenant_ids', async () => {
      const res = await app.inject({
        method: 'POST', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides/bulk',
        headers: authHeaders(), payload: { tenant_ids: [], value: true },
      });
      expect(res.statusCode).toBe(400);
      expect(coreTouched()).toBe(false);
    });
  });
  // Bot transcripts in Loki: tenant/account only. The flag is an unregistered fixture with no
  // policy of its own (`flag-policies.ts` holds only registered flags).
  describe('ai_turn_transcript_logging policy', () => {
    const FLAG = 'ai_turn_transcript_logging';
    const put = (payload: object) => app.inject({
      method: 'PUT', url: `/super-admin/feature-flags/${FLAG}/overrides`, headers: authHeaders(), payload,
    });

    it('forwards a tenant enable with its reason and updated_by, and audits it', async () => {
      const res = await put({ scope_type: 'tenant', tenant_id: TENANT_1, value: true, reason: 'debug call 42' });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledWith({
        flag_key: FLAG,
        scope_type: 'tenant',
        tenant_id: TENANT_1,
        account_id: undefined,
        value: true,
        reason: 'debug call 42',
        expires_at: null,
        updated_by: SA_ID,
      });
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        resource_id: FLAG,
        details: expect.objectContaining({ scope_type: 'tenant', value: true, reason: 'debug call 42' }),
      }));
    });

    it('forwards an account enable', async () => {
      const res = await put({
        scope_type: 'account', tenant_id: TENANT_1, account_id: ACC_1, value: true, reason: 'repro',
      });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ scope_type: 'account', account_id: ACC_1, updated_by: SA_ID }),
      );
    });

    it('a global enable gets the 422 Invalid Scope, not the reason 400', async () => {
      const res = await put({ scope_type: 'global', value: true });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: 'Invalid Scope' });
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
    });

    it('turning it OFF needs no reason', async () => {
      const res = await put({ scope_type: 'tenant', tenant_id: TENANT_1, value: false });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledTimes(1);
    });

    it('other flags still accept an enable without a reason', async () => {
      const res = await app.inject({
        method: 'PUT', url: '/super-admin/feature-flags/agency_dialer_enabled/overrides',
        headers: authHeaders(), payload: { scope_type: 'tenant', tenant_id: TENANT_1, value: true },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // Live call listening's consent gate (LS20, `src/feature-flags/flag-policies.ts`): a handling
  // policy served on the catalog and the detail read, and enforced on every write path.
  describe('agency_live_listen_enabled policy', () => {
    const FLAG = 'agency_live_listen_enabled';
    const put = (payload: object) => app.inject({
      method: 'PUT', url: `/super-admin/feature-flags/${FLAG}/overrides`, headers: authHeaders(), payload,
    });
    const POLICY = {
      warning: expect.stringMatching(/monitor/),
      bulk_allowed: false,
      reason_required_to_enable: true,
    };

    it('the catalog and the detail read carry its policy; other flags carry none but talking style\'s and predictive dialling\'s', async () => {
      const catalog = (await app.inject({ method: 'GET', url: '/super-admin/feature-flags', headers: authHeaders() })).json();
      const byKey = new Map<string, unknown>(catalog.flags.map((f: { key: string }) => [f.key, f]));
      expect((byKey.get(FLAG) as { policy?: unknown }).policy).toEqual(POLICY);
      const withPolicy = new Set([FLAG, 'agency_talking_style_enabled', 'agency_predictive_enabled']);
      for (const [key, entry] of byKey) if (!withPolicy.has(key)) expect(entry, key).not.toHaveProperty('policy');
      const detail = (await app.inject({ method: 'GET', url: `/super-admin/feature-flags/${FLAG}`, headers: authHeaders() })).json();
      expect(detail.flag.policy).toEqual(POLICY);
    });

    it.each([
      ['no reason', {}],
      ['a null reason', { reason: null }],
      ['a blank reason', { reason: '   ' }],
    ])('turning it ON for a tenant or an account with %s is refused 400, nothing written or audited', async (_name, extra) => {
      for (const scope of [{ scope_type: 'tenant', tenant_id: TENANT_1 }, { scope_type: 'account', tenant_id: TENANT_1, account_id: ACC_1 }]) {
        const res = await put({ ...scope, value: true, ...extra });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ error: 'Reason Required', code: 'flag_reason_required' });
      }
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
      expect(mocks.auditLog).not.toHaveBeenCalled();
    });

    it('turning it ON for a tenant with a reason is written and audited with the reason', async () => {
      const res = await put({ scope_type: 'tenant', tenant_id: TENANT_1, value: true, reason: 'Callers told; checklist done' });
      expect(res.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledWith(expect.objectContaining({
        flag_key: FLAG, scope_type: 'tenant', value: true, reason: 'Callers told; checklist done',
      }));
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        details: expect.objectContaining({ value: true, reason: 'Callers told; checklist done' }),
      }));
    });

    it('turning it ON globally is refused 422 even with a reason (every tenant at once); OFF globally is allowed', async () => {
      const on = await put({ scope_type: 'global', value: true, reason: 'everyone' });
      expect(on.statusCode).toBe(422);
      expect(on.json()).toMatchObject({ error: 'Bulk Not Allowed', code: 'flag_bulk_not_allowed' });
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
      const off = await put({ scope_type: 'global', value: false });
      expect(off.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledTimes(1);
    });

    it('turning it OFF needs no reason', async () => {
      const res = await put({ scope_type: 'account', tenant_id: TENANT_1, account_id: ACC_1, value: false });
      expect(res.statusCode).toBe(200);
    });

    it('a bulk rollout is refused 422 whatever the value, nothing written or audited', async () => {
      for (const value of [true, false]) {
        const res = await app.inject({
          method: 'POST', url: `/super-admin/feature-flags/${FLAG}/overrides/bulk`,
          headers: authHeaders(), payload: { tenant_ids: [T1, T2], value, reason: 'all of them' },
        });
        expect(res.statusCode).toBe(422);
        expect(res.json()).toMatchObject({ error: 'Bulk Not Allowed', code: 'flag_bulk_not_allowed' });
      }
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
      expect(mocks.auditLog).not.toHaveBeenCalled();
    });

    it('deleting an override is not guarded (it falls back to the inherited value, off by default)', async () => {
      const res = await app.inject({
        method: 'DELETE', url: `/super-admin/feature-flags/${FLAG}/overrides`,
        headers: authHeaders(), payload: { scope_type: 'tenant', tenant_id: TENANT_1 },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // Talking style coaching (docs/talking-style.md TS4, TS25, D3): the switch is per tenant only, with
  // a handling policy; its two cost controls are tenant-only numbers with a range.
  describe('talking style flags', () => {
    const FLAG = 'agency_talking_style_enabled';
    const put = (flag: string, payload: object) => app.inject({
      method: 'PUT', url: `/super-admin/feature-flags/${flag}/overrides`, headers: authHeaders(), payload,
    });

    it('the catalog serves the switch as tenant-only with its policy, and the numbers as tenant-only', async () => {
      const catalog = (await app.inject({ method: 'GET', url: '/super-admin/feature-flags', headers: authHeaders() })).json();
      const byKey = new Map<string, Record<string, unknown>>(catalog.flags.map((f: { key: string }) => [f.key, f]));
      expect(byKey.get(FLAG)).toMatchObject({
        type: 'boolean', default: false, scopes: ['tenant'], client_exposed: true,
        policy: { warning: expect.stringMatching(/told its agents/), bulk_allowed: false, reason_required_to_enable: true },
      });
      expect(byKey.get('agency_talking_style_sample_percent')).toMatchObject({ type: 'number', default: 100, scopes: ['tenant'], client_exposed: false });
      expect(byKey.get('agency_talking_style_daily_cap')).toMatchObject({ type: 'number', default: 200, scopes: ['tenant'], client_exposed: false });
    });

    it.each([
      ['global', { scope_type: 'global' }],
      ['account', { scope_type: 'account', tenant_id: TENANT_1, account_id: ACC_1 }],
    ])('a %s override of any of the three is refused 422 Invalid Scope, on or off', async (_name, scope) => {
      for (const [flag, value] of [[FLAG, true], [FLAG, false], ['agency_talking_style_sample_percent', 50], ['agency_talking_style_daily_cap', 100]] as const) {
        const res = await put(flag, { ...scope, value, reason: 'pilot' });
        expect(res.statusCode, `${flag} ${String(value)}`).toBe(422);
        expect(res.json()).toMatchObject({ error: 'Invalid Scope' });
      }
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
    });

    it('turning it ON for a tenant needs a reason; with one it is written', async () => {
      const bare = await put(FLAG, { scope_type: 'tenant', tenant_id: TENANT_1, value: true });
      expect(bare.statusCode).toBe(400);
      expect(bare.json()).toMatchObject({ code: 'flag_reason_required' });
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
      const ok = await put(FLAG, { scope_type: 'tenant', tenant_id: TENANT_1, value: true, reason: 'Pilot agreed with ops head, 1 Dec' });
      expect(ok.statusCode).toBe(200);
      expect(mocks.flagRepo.upsert).toHaveBeenCalledWith(expect.objectContaining({ flag_key: FLAG, scope_type: 'tenant', value: true }));
    });

    it('a bulk rollout of the switch is refused 422 whatever the value', async () => {
      for (const value of [true, false]) {
        const res = await app.inject({
          method: 'POST', url: `/super-admin/feature-flags/${FLAG}/overrides/bulk`,
          headers: authHeaders(), payload: { tenant_ids: [T1, T2], value, reason: 'all of them' },
        });
        expect(res.statusCode).toBe(422);
        expect(res.json()).toMatchObject({ code: 'flag_bulk_not_allowed' });
      }
      expect(mocks.flagRepo.upsert).not.toHaveBeenCalled();
    });

    it.each([
      ['agency_talking_style_sample_percent', 0, 422],
      ['agency_talking_style_sample_percent', 101, 422],
      ['agency_talking_style_sample_percent', 12.5, 422],
      ['agency_talking_style_sample_percent', true, 422],
      ['agency_talking_style_sample_percent', 1, 200],
      ['agency_talking_style_daily_cap', 100_001, 422],
      ['agency_talking_style_daily_cap', -1, 422],
      ['agency_talking_style_daily_cap', 0, 200],
      ['agency_talking_style_daily_cap', 100_000, 200],
    ] as const)('%s = %s for a tenant answers %i', async (flag, value, status) => {
      const res = await put(flag, { scope_type: 'tenant', tenant_id: TENANT_1, value });
      expect(res.statusCode).toBe(status);
      if (status === 422) expect(res.json()).toMatchObject({ error: 'Invalid Value' });
    });
  });

  // There is no `errorMaskHook` on this app; these pin that the route's own 4xx reach
  // the console readable, so a refused global override says why it was refused.
  describe('handler 4xx without a global error mask', () => {
    let masked: ReturnType<typeof Fastify>;

    beforeEach(async () => {
      masked = Fastify({ logger: false });
      await masked.register(superAdminFeatureFlagsRoutes, { prefix: '/super-admin' });
      await masked.ready();
    });

    it('a forced global write of a tenant-only flag reads as the 422 Invalid Scope', async () => {
      const body = {
        error: 'Invalid Scope',
        message: "Flag 'ai_turn_transcript_logging' does not permit scope 'global'",
      };
      const res = await masked.inject({
        method: 'PUT', url: '/super-admin/feature-flags/ai_turn_transcript_logging/overrides',
        headers: authHeaders(), payload: { scope_type: 'global', value: false },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual(body);
    });

    it.each([
      ['PUT', 'overrides', { scope_type: 'tenant', tenant_id: TENANT_1, value: 'yes' }, 422, 'Invalid Value',
        "value must be a boolean for flag 'prewarm_enabled'"],
      ['DELETE', 'overrides', { scope_type: 'tenant', tenant_id: TENANT_1 }, 404, 'Not Found',
        'No matching override to delete'],
    ] as const)('%s %s keeps the reviewed %i %s readable', async (method, path, payload, status, label, message) => {
      mocks.flagRepo.delete.mockResolvedValue(false);
      const res = await masked.inject({
        method, url: `/super-admin/feature-flags/prewarm_enabled/${path}`, headers: authHeaders(), payload,
      });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error: label, message });
    });

    it('an unknown flag on the detail read is a readable 404', async () => {
      const res = await masked.inject({ method: 'GET', url: '/super-admin/feature-flags/nope', headers: authHeaders() });
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toBe("Unknown flag 'nope'");
    });
  });
});
