/*
 * Tenant-context middleware. There are no platform API keys (decision #5), so only the
 * Firebase user path is covered.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  findByUserAndTenant: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDelByPattern: vi.fn(),
  resolveTenantAccountNames: vi.fn(),
  getCachedAccountRecord: vi.fn(),
}));

vi.mock('@magick-agency/db/repositories/membership.repository', () => ({
  membershipRepository: { findByUserAndTenant: mocks.findByUserAndTenant },
}));
vi.mock('../../../../src/cache/redis-cache.js', () => ({
  redisCache: { get: mocks.cacheGet, set: mocks.cacheSet, del: vi.fn(), delByPattern: mocks.cacheDelByPattern },
}));
// Name resolution is exercised by its own unit suite; stub it here so these
// tests stay focused on membership resolution/caching.
vi.mock('../../../../src/services/tenant-name-resolver.js', () => ({
  resolveTenantAccountNames: mocks.resolveTenantAccountNames,
  // Used by the X-Account-Id ownership check. Stubbed rather than faked: the
  // question this middleware asks is "does this record's tenant match the header",
  // and the record's provenance is the resolver suite's business.
  getCachedAccountRecord: mocks.getCachedAccountRecord,
}));

import {
  tenantContextMiddleware,
  invalidateTenantMembershipCache,
} from '../../../../src/api/middleware/tenant-context.middleware.js';

const T1 = '10000000-0000-4000-8000-000000000001';
const T2 = '10000000-0000-4000-8000-000000000002';
const A1 = 'a0000000-0000-4000-8000-000000000001';
const A2 = 'a0000000-0000-4000-8000-000000000002';
const A_FOREIGN = 'a0000000-0000-4000-8000-0000000000f0';
const A_OTHER = 'a0000000-0000-4000-8000-0000000000e0';
const A_GONE = 'a0000000-0000-4000-8000-0000000000d0';

const activeMembership = (overrides = {}) => ({
  id: 'm-1', user_id: 'u-1', tenant_id: T1, account_id: null,
  role: 'operator', status: 'active', invited_by: null,
  created_at: new Date(), updated_at: new Date(),
  ...overrides,
});

function makeReply() {
  const reply: any = { code: vi.fn(), send: vi.fn() };
  reply.code.mockReturnValue(reply);
  return reply;
}

function makeRequest(overrides: Record<string, unknown> = {}): any {
  return { headers: {}, ...overrides };
}

describe('tenantContextMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveTenantAccountNames.mockResolvedValue({});
    // Default: the named account really is in the named tenant. The cases that
    // matter override this — a middleware whose default was "no account exists"
    // would make every pre-existing test pass for the wrong reason.
    mocks.getCachedAccountRecord.mockResolvedValue({ id: A1, tenant_id: T1, name: 'Acct' });
  });

  describe('missing X-Tenant-Id header', () => {
    it('should return 400 when X-Tenant-Id is not provided', async () => {
      const reply = makeReply();
      await tenantContextMiddleware(makeRequest(), reply);
      expect(reply.code).toHaveBeenCalledWith(400);
      expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: 'Bad Request' }));
    });
  });

  describe('Firebase user authentication path', () => {
    it('should return 401 when there is no user on request', async () => {
      const req = makeRequest({ headers: { 'x-tenant-id': T1 } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);
      expect(reply.code).toHaveBeenCalledWith(401);
    });

    it('should return 403 when user has no memberships in tenant', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);
      expect(reply.code).toHaveBeenCalledWith(403);
      expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('member') }));
    });

    it('should attach tenantId and membership when membership found', async () => {
      const m = activeMembership();
      mocks.findByUserAndTenant.mockResolvedValue([m]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());
      expect(req.tenantId).toBe(T1);
      expect(req.membership).toEqual(m);
    });

    it('should return 403 when matched membership is not active', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership({ status: 'revoked' })]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);
      expect(reply.code).toHaveBeenCalledWith(403);
    });

    it('should resolve and attach tenant/account names to the request', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      mocks.resolveTenantAccountNames.mockResolvedValue({ tenantName: 'Acme', accountName: 'West' });
      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A1 },
        user: { id: 'u-1' },
      });
      await tenantContextMiddleware(req, makeReply());
      expect(mocks.resolveTenantAccountNames).toHaveBeenCalledWith(T1, A1);
      expect(req.tenantName).toBe('Acme');
      expect(req.accountName).toBe('West');
    });
  });

  describe('membership selection with accountId', () => {
    it('should prefer account-level membership over tenant-level when X-Account-Id provided', async () => {
      const tenantMembership = activeMembership({ id: 'm-tenant', account_id: null });
      const accountMembership = activeMembership({ id: 'm-account', account_id: A1 });
      mocks.findByUserAndTenant.mockResolvedValue([tenantMembership, accountMembership]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1, 'x-account-id': A1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership?.id).toBe('m-account');
      expect(req.accountId).toBe(A1);
    });

    it('should fall back to tenant-level membership (account_id=null) when no account membership found', async () => {
      const tenantMembership = activeMembership({ id: 'm-tenant', account_id: null });
      mocks.findByUserAndTenant.mockResolvedValue([tenantMembership]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1, 'x-account-id': A_OTHER }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership?.id).toBe('m-tenant');
    });
  });

  describe('membership selection without accountId', () => {
    it('should use tenant-level membership (account_id=null) when no X-Account-Id', async () => {
      const tenantMembership = activeMembership({ id: 'm-tenant', account_id: null });
      const accountMembership = activeMembership({ id: 'm-account', account_id: A1 });
      mocks.findByUserAndTenant.mockResolvedValue([accountMembership, tenantMembership]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership?.id).toBe('m-tenant');
    });

    it('should fall back to first membership when no tenant-level membership exists', async () => {
      const accountMembership = activeMembership({ id: 'm-account', account_id: A1 });
      mocks.findByUserAndTenant.mockResolvedValue([accountMembership]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership?.id).toBe('m-account');
    });

    /**
     * Two account-scoped memberships and no tenant-wide one, no X-Account-Id.
     * This used to be `memberships[0]` over an unordered query, so the account
     * — and every account-scoped filter downstream — was whatever heap order
     * returned, and could flip across a membership-cache refresh (an ingest job
     * created under A would 404 for its own creator once they resolved to B).
     */
    it('picks the OLDEST account-scoped membership regardless of the order rows arrive in', async () => {
      const older = activeMembership({ id: 'm-older', account_id: A1, created_at: new Date('2026-01-01T00:00:00Z') });
      const newer = activeMembership({ id: 'm-newer', account_id: A2, created_at: new Date('2026-06-01T00:00:00Z') });

      for (const rows of [[older, newer], [newer, older]]) {
        mocks.findByUserAndTenant.mockResolvedValueOnce(rows);
        const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
        await tenantContextMiddleware(req, makeReply());
        expect(req.membership?.id).toBe('m-older');
      }
    });

    it('applies the same order to a CACHED array, which comes back with string dates in any order', async () => {
      // Arrays cached before the repository gained its ORDER BY are unordered,
      // and anything cached went through JSON, so `created_at` is a string.
      mocks.cacheGet.mockResolvedValueOnce([
        { ...activeMembership({ id: 'm-newer', account_id: A2 }), created_at: '2026-06-01T00:00:00.000Z' },
        { ...activeMembership({ id: 'm-older', account_id: A1 }), created_at: '2026-01-01T00:00:00.000Z' },
      ]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());
      expect(req.membership?.id).toBe('m-older');
      expect(mocks.findByUserAndTenant).not.toHaveBeenCalled();
    });

    it('breaks a created_at tie on id, so equal timestamps are still deterministic', async () => {
      const at = new Date('2026-01-01T00:00:00Z');
      const b = activeMembership({ id: 'm-b', account_id: A2, created_at: at });
      const a = activeMembership({ id: 'm-a', account_id: A1, created_at: at });
      mocks.findByUserAndTenant.mockResolvedValueOnce([b, a]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());
      expect(req.membership?.id).toBe('m-a');
    });
  });

  /**
   * ─── `X-Account-Id` MUST BELONG TO `X-Tenant-Id` ──────────────────────────
   *
   * The header was assigned to `request.accountId` unvalidated, and the only check
   * near it was the tenant-wide membership fallback above — which succeeds for
   * any tenant-wide member of the tenant they named. So a legitimate tenant-wide
   * member of A could send `X-Tenant-Id: A` with `X-Account-Id: <an account of
   * B>` and every downstream consumer took the foreign id as fact: the agency
   * ingest job stamped it onto the internal roster rows, `callCore` forwarded B's
   * resolved display name to the internal handler, and PostHog filed A's events under B's group.
   *
   * The invite fix closed the door that needed a cross-tenant membership row.
   * This is the door that needed none.
   */
  describe('X-Account-Id tenant ownership', () => {
    const foreignAccount = { id: A_FOREIGN, tenant_id: T2, name: "Someone else's" };

    it('refuses an account belonging to another tenant', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      mocks.getCachedAccountRecord.mockResolvedValue(foreignAccount);

      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A_FOREIGN },
        user: { id: 'u-1' },
      });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(403);
      // Nothing downstream may see the foreign id — the whole exposure was that
      // writers stored it and the resolver leaked its name.
      expect(req.accountId).toBeUndefined();
      expect(req.tenantId).toBeUndefined();
    });

    it('is not satisfied by a tenant-wide membership, which is how it went unnoticed', async () => {
      // A tenant-wide membership row has `account_id: null`, so there is nothing
      // for the membership check to compare an account against. It answers "may
      // this user act in this tenant" and cannot answer "is this account in it".
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership({ account_id: null })]);
      mocks.getCachedAccountRecord.mockResolvedValue(foreignAccount);

      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A_FOREIGN },
        user: { id: 'u-1' },
      });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(403);
    });

    it('refuses an unknown or deleted account rather than passing the id through', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      mocks.getCachedAccountRecord.mockResolvedValue(null);

      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A_GONE },
        user: { id: 'u-1' },
      });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(403);
    });

    it('refuses a malformed id before any lookup, instead of 500ing on Postgres 22P02', async () => {
      // The header is client-supplied and the column is UUID, so a junk value would raise
      // `invalid_text_representation`. It is refused by its shape first (400, the agency
      // plugin's answer), and the 22P02 mapping stays as the backstop.
      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': 'not-a-uuid' },
        user: { id: 'u-1' },
      });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(400);
      expect(reply.send).toHaveBeenCalledWith({ error: 'Bad Request', message: 'X-Account-Id must be a UUID' });
      expect(mocks.findByUserAndTenant).not.toHaveBeenCalled();
      expect(mocks.getCachedAccountRecord).not.toHaveBeenCalled();
    });

    it('maps a 22P02 from the ownership lookup to the refusal (the backstop)', async () => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      const err = Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
      mocks.getCachedAccountRecord.mockRejectedValue(err);

      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A1 },
        user: { id: 'u-1' },
      });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(403);
    });

    it('propagates a genuine database fault rather than calling it Forbidden', async () => {
      // A connection error is ours, not the caller's. Reporting it as 403 would
      // turn an outage into an authorization mystery.
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      mocks.getCachedAccountRecord.mockRejectedValue(new Error('Connection terminated'));

      const req = makeRequest({
        headers: { 'x-tenant-id': T1, 'x-account-id': A1 },
        user: { id: 'u-1' },
      });
      await expect(tenantContextMiddleware(req, makeReply())).rejects.toThrow('Connection terminated');
    });

    it('costs nothing when no account is named', async () => {
      // The overwhelmingly common request shape; it must not add a lookup.
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(mocks.getCachedAccountRecord).not.toHaveBeenCalled();
      expect(req.tenantId).toBe(T1);
    });
  });

  describe('membership cache', () => {
    it('should return cached memberships without hitting DB or writing back to cache', async () => {
      const m = activeMembership();
      mocks.cacheGet.mockResolvedValue([m]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership).toEqual(m);
      expect(mocks.findByUserAndTenant).not.toHaveBeenCalled();
      expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('should write memberships to cache after DB lookup', async () => {
      const m = activeMembership();
      mocks.cacheGet.mockResolvedValue(null);
      mocks.findByUserAndTenant.mockResolvedValue([m]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(mocks.cacheSet).toHaveBeenCalledWith(
        `cache:membership:u-1:${T1}`,
        [m],
        30 * 60,
      );
    });

    it('should not cache empty membership lists', async () => {
      mocks.cacheGet.mockResolvedValue(null);
      mocks.findByUserAndTenant.mockResolvedValue([]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);

      expect(reply.code).toHaveBeenCalledWith(403);
      expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('should fall through to DB when cache returns null', async () => {
      mocks.cacheGet.mockResolvedValue(null);
      const m = activeMembership();
      mocks.findByUserAndTenant.mockResolvedValue([m]);

      const req = makeRequest({ headers: { 'x-tenant-id': T1 }, user: { id: 'u-1' } });
      await tenantContextMiddleware(req, makeReply());

      expect(mocks.findByUserAndTenant).toHaveBeenCalledWith('u-1', T1);
      expect(req.membership).toEqual(m);
    });
  });

  /**
   * Postgres reads `{uuid}`, the hyphen-less form and other spellings as the same uuid, so a
   * membership lookup on one succeeded while the tenant access gate keyed the raw string and read a
   * held tenant as active. Every spelling but the hyphenated one is refused before any lookup.
   */
  describe('a uuid in another spelling', () => {
    const SPELLINGS = (id: string) => [
      ['braced', `{${id}}`],
      ['hyphen-less', id.replace(/-/g, '')],
      ['upper-case braced', `{${id.toUpperCase()}}`],
      ['hyphens after every four', id.replace(/-/g, '').replace(/(.{4})(?!$)/g, '$1-')],
    ] as const;

    it.each(SPELLINGS(T1))('refuses a %s X-Tenant-Id: 400, nothing looked up or attached', async (_name, spelt) => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      const req = makeRequest({ headers: { 'x-tenant-id': spelt }, user: { id: 'u-1' } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);
      expect(reply.code).toHaveBeenCalledWith(400);
      expect(reply.send).toHaveBeenCalledWith({ error: 'Bad Request', message: 'X-Tenant-Id must be a UUID' });
      expect(mocks.cacheGet).not.toHaveBeenCalled();
      expect(mocks.findByUserAndTenant).not.toHaveBeenCalled();
      expect(req.tenantId).toBeUndefined();
    });

    it.each(SPELLINGS(A1))('refuses a %s X-Account-Id: 400, nothing looked up or attached', async (_name, spelt) => {
      mocks.findByUserAndTenant.mockResolvedValue([activeMembership()]);
      const req = makeRequest({ headers: { 'x-tenant-id': T1, 'x-account-id': spelt }, user: { id: 'u-1' } });
      const reply = makeReply();
      await tenantContextMiddleware(req, reply);
      expect(reply.code).toHaveBeenCalledWith(400);
      expect(reply.send).toHaveBeenCalledWith({ error: 'Bad Request', message: 'X-Account-Id must be a UUID' });
      expect(mocks.findByUserAndTenant).not.toHaveBeenCalled();
      expect(req.accountId).toBeUndefined();
    });
  });

  describe('header case', () => {
    const TENANT = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const ACCOUNT = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    it('reads the ids lower-cased: an upper-case X-Account-Id still picks the account seat over the tenant-wide one', async () => {
      // A tenant-wide admin who also holds a viewer seat in ACCOUNT: in that account the seat is
      // the membership they act under (live call listening's access check picks the same, LS22 l).
      const tenantWide = activeMembership({ id: 'm-admin', tenant_id: TENANT, account_id: null, role: 'tenant_admin' });
      const seat = activeMembership({ id: 'm-seat', tenant_id: TENANT, account_id: ACCOUNT, role: 'viewer' });
      mocks.cacheGet.mockResolvedValue(null);
      mocks.findByUserAndTenant.mockResolvedValue([tenantWide, seat]);
      mocks.getCachedAccountRecord.mockResolvedValue({ id: ACCOUNT, tenant_id: TENANT, name: 'Acct' });

      const req = makeRequest({
        headers: { 'x-tenant-id': TENANT.toUpperCase(), 'x-account-id': ACCOUNT.toUpperCase() },
        user: { id: 'u-1' },
      });
      await tenantContextMiddleware(req, makeReply());

      expect(req.membership.id).toBe('m-seat');
      expect(req.tenantId).toBe(TENANT);
      expect(req.accountId).toBe(ACCOUNT);
      // One cache key per member, whatever case the client sent: the invalidation deletes this one.
      expect(mocks.cacheGet).toHaveBeenCalledWith(`cache:membership:u-1:${TENANT}`);
      expect(mocks.findByUserAndTenant).toHaveBeenCalledWith('u-1', TENANT);
    });
  });
});

describe('invalidateTenantMembershipCache', () => {
  beforeEach(() => vi.clearAllMocks());

  it('busts every member of the tenant via a tenant-suffixed pattern', async () => {
    // Key layout is cache:membership:{userId}:{tenantId}, so the tenant is the suffix.
    await invalidateTenantMembershipCache('t-1');
    expect(mocks.cacheDelByPattern).toHaveBeenCalledWith('cache:membership:*:t-1');
  });
});
