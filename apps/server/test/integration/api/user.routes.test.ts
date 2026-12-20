import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { vi } from 'vitest';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { getTestPool, closeTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { initDbPool, closePool } from '@magick-agency/db';
import {
  insertTenant,
  insertUser,
  insertMembership,
  insertMembershipInvite,
  insertAccount,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';

// ── Mocks ──────────────────────────────────────────────────────────────────

// The repositories (server-local and `@magick-agency/db`)
// share the package's pool singleton, so the suite initialises it against the
// agency test database instead (worker-common: `initDbPool`, not a mock).
initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

vi.mock('../../../src/auth/session.middleware.js', () => ({
  sessionMiddleware: async (request: any) => {
    request.user = { id: request.headers['x-user-id'] };
  },
  // SEC21: the cached user row's drop when a removal or a sign-out ends the person's sign-ins.
  invalidateUserCacheForRevocation: async () => true,
}));

vi.mock('../../../src/api/middleware/tenant-context.middleware.js', () => ({
  tenantContextMiddleware: async (request: any) => {
    request.tenantId = request.headers['x-tenant-id'];
    request.accountId = request.headers['x-account-id'];
    request.membership = { role: request.headers['x-user-role'] || 'tenant_owner' };
    // An account-scoped caller's seat (SEC22a): its account, when the case sends one.
    if (request.headers['x-membership-account-id']) request.membership.account_id = request.headers['x-membership-account-id'];
  },
}));

vi.mock('../../../src/rbac/rbac.middleware.js', () => ({
  requirePermission: () => async () => {},
}));

vi.mock('../../../src/cache/redis-cache.js', () => ({
  redisCache: {
    get: vi.fn(), set: vi.fn(), del: vi.fn(), delByPattern: vi.fn(),
    // decision Q5: revocation deletes forward to `del` and report success.
    async delForRevocation(this: { del: (...k: string[]) => unknown }, ...k: string[]) { await this.del(...k); return true; },
  },
}));

// `@magick-agency/observability` is the whole package (the db pool
// imports its `logger`), so the real module is spread and only
// `createChildLogger` is replaced.
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ── Dynamic import after mocks ─────────────────────────────────────────────

const { userRoutes } = await import('../../../src/api/routes/user.routes.js');

// ── Test suite ─────────────────────────────────────────────────────────────

describe('user routes (integration)', () => {
  let app: ReturnType<typeof Fastify>;
  let tenant: any;
  let account: any;
  let ownerUser: any;

  beforeEach(async () => {
    await truncateAll();

    tenant = await insertTenant();
    account = await insertAccount({ tenant_id: tenant.id });
    ownerUser = await insertUser();
    await insertMembership({
      user_id: ownerUser.id,
      tenant_id: tenant.id,
      account_id: null,
      role: 'tenant_owner',
    });

    app = Fastify();
    await app.register(userRoutes, { prefix: '/users' });
    await app.ready();
  });


  // ── POST /users/invite ─────────────────────────────────────────────────

  describe('POST /invite', () => {
    it('creates new user and membership for unknown email', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'newuser@example.com', role: 'operator' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.membership).toBeDefined();
      expect(body.membership.role).toBe('operator');
      expect(body.user.email).toBe('newuser@example.com');
    });

    it('creates membership for existing user without membership in this tenant', async () => {
      const existingUser = await insertUser({ email: 'existing@example.com' });

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: existingUser.email, role: 'viewer' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.membership.user_id).toBe(existingUser.id);
      expect(body.membership.role).toBe('viewer');
    });

    it('does NOT reuse a row flagged email_unverified', async () => {
      /**
       * The invite half of the `email_unverified` flag's payoff: an attacker self-invites an
       * address, claims it with an unverified Firebase account, and the row then
       * keys under an address they do not control. This route must not hand them
       * a membership in somebody else's workspace.
       *
       * ── What this used to assert, and why it changed ─────────────────────
       * The first version of this fix wrote a FRESH STUB beside the flagged row
       * and expected 201. That is right when the flagged row belongs to somebody
       * else — two principals sharing a string — but it is a trap when it is the
       * same person: a flagged row is always bound, `firebase_uid` is UNIQUE, so
       * their claim on the new invitation raises `23505` and the membership is
       * stranded on a row nothing can activate. Since the two cases are
       * indistinguishable from here, the route refuses and names the remedy.
       * Covered end to end by the case below; this one pins the invariant that
       * matters either way — the flagged row gets NOTHING.
       */
      const pool = getTestPool();
      const poisoned = await insertUser({
        firebase_uid: 'fb-attacker-invite',
        email: 'poisoned@example.com',
      });
      await pool.query('UPDATE users SET email_unverified = true WHERE id = $1', [poisoned.id]);

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'poisoned@example.com', role: 'viewer' },
      });

      expect(res.statusCode).toBe(409);
      const { rows } = await pool.query(
        'SELECT id FROM memberships WHERE user_id = $1',
        [poisoned.id],
      );
      expect(rows).toHaveLength(0);
    });

    it('REFUSES when every row for the address is flagged, instead of stranding a membership', async () => {
      /**
       * Before this, a flagged address produced a fresh stub and a membership
       * on it — and that membership can never be claimed. A flagged row is
       * always bound, `firebase_uid` is UNIQUE, so the one person who would
       * claim the new invitation collides with their own row and is told
       * `identity_in_use`, with nothing reporting the orphan.
       *
       * Refusing names a remedy the recipient can actually perform.
       */
      const pool = getTestPool();
      const bound = await insertUser({
        firebase_uid: 'fb-flagged-invitee',
        email: 'flagged@example.com',
      });
      await pool.query('UPDATE users SET email_unverified = true WHERE id = $1', [bound.id]);

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'flagged@example.com', role: 'viewer' },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('unverified_address_holder');

      // And nothing was written — no second stub, no membership.
      const { rows: users } = await pool.query(
        'SELECT id FROM users WHERE email = $1',
        ['flagged@example.com'],
      );
      expect(users).toHaveLength(1);
      const { rows: memberships } = await pool.query(
        'SELECT id FROM memberships WHERE user_id = $1',
        [bound.id],
      );
      expect(memberships).toHaveLength(0);
    });

    it('returns 409 when user already has membership in this tenant', async () => {
      const user = await insertUser({ email: 'duplicate@example.com' });
      await insertMembership({
        user_id: user.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'operator',
      });

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'duplicate@example.com', role: 'viewer' },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('Conflict');
    });

    it('reactivates a revoked membership with the new role instead of inserting', async () => {
      const user = await insertUser({ email: 'returning@example.com' });
      const leftover = await insertMembership({
        user_id: user.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'operator',
        status: 'revoked',
      });

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'returning@example.com', role: 'viewer' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.membership.id).toBe(leftover.id);
      expect(body.membership.role).toBe('viewer');
      expect(body.membership.status).toBe('active');
    });

    it('revokes a leftover live invite in the same re-add, including for a non-agent role', async () => {
      const user = await insertUser({ email: 'viewer-back@example.com' });
      const leftover = await insertMembership({
        user_id: user.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'operator',
        status: 'revoked',
      });
      const live = await insertMembershipInvite({
        membership_id: leftover.id,
        tenant_id: tenant.id,
        email: user.email,
        role: 'agent',
      });
      const spent = await insertMembershipInvite({
        membership_id: leftover.id,
        tenant_id: tenant.id,
        email: user.email,
        role: 'agent',
        claimed_at: new Date(),
      });

      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { email: 'viewer-back@example.com', role: 'viewer' },
      });

      expect(res.statusCode).toBe(201);
      const pool = getTestPool();
      const { rows } = await pool.query(
        'SELECT id, revoked_at FROM membership_invites WHERE id = ANY($1::uuid[])',
        [[live.id, spent.id]],
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(live.id).revoked_at).not.toBeNull();
      expect(byId.get(spent.id).revoked_at).toBeNull();
    });

    it('returns 400 for missing email (validation error)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { role: 'operator' },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe('Bad Request');
      expect(Array.isArray(body.details)).toBe(true);
    });

    it('returns 403 when inviter role is equal to target role (canManageRole)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/users/invite',
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'operator',
        },
        payload: { email: 'peer@example.com', role: 'operator' },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('Forbidden');
    });
  });

  // ── PUT /users/:id/role ────────────────────────────────────────────────

  describe('PUT /:id/role', () => {
    it('updates membership role', async () => {
      const targetUser = await insertUser();
      await insertMembership({
        user_id: targetUser.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'viewer',
      });

      const res = await app.inject({
        method: 'PUT',
        url: `/users/${targetUser.id}/role`,
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { role: 'operator' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().membership.role).toBe('operator');
    });

    it('returns 404 for non-existent user membership', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/users/${randomUUID()}/role`,
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
        payload: { role: 'operator' },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('Not Found');
    });
  });

  // ── DELETE /users/:id/membership ───────────────────────────────────────

  describe('DELETE /:id/membership', () => {
    it('removes user membership', async () => {
      const targetUser = await insertUser();
      await insertMembership({
        user_id: targetUser.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'operator',
      });

      const res = await app.inject({
        method: 'DELETE',
        url: `/users/${targetUser.id}/membership`,
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().message).toBe('Membership removed');
    });

    it('returns 400 when trying to remove self', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/users/${ownerUser.id}/membership`,
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().message).toBe('Cannot remove yourself');
    });

    it('returns 400 when trying to remove last tenant_owner', async () => {
      // ownerUser is the only tenant_owner — create a second user as the target owner
      const soleOwner = await insertUser();
      await insertMembership({
        user_id: soleOwner.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'tenant_owner',
      });

      // Now remove the owner created in beforeEach so soleOwner is truly the last one
      const pool = getTestPool();
      await pool.query(
        `DELETE FROM memberships WHERE user_id = $1 AND tenant_id = $2`,
        [ownerUser.id, tenant.id],
      );

      const anotherAdmin = await insertUser();
      await insertMembership({
        user_id: anotherAdmin.id,
        tenant_id: tenant.id,
        account_id: null,
        role: 'tenant_admin',
      });

      const res = await app.inject({
        method: 'DELETE',
        url: `/users/${soleOwner.id}/membership`,
        headers: {
          'x-user-id': anotherAdmin.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().message).toBe('Cannot remove the last organisation owner');
    });

    it('returns 404 for non-existent membership', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/users/${randomUUID()}/membership`,
        headers: {
          'x-user-id': ownerUser.id,
          'x-tenant-id': tenant.id,
          'x-user-role': 'tenant_owner',
        },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('Not Found');
    });
  });
});

/**
 * SEC25, SEC27, SEC28, SEC21 on real Postgres: an organisation-wide Remove takes every seat in one
 * write with one audit row per seat, a removal from the last organisation ends the person's
 * sign-ins, and the retry after a 503 answers 200 `already_removed`. SEC22: an admin's Sign out of
 * all devices records the instant.
 */
describe('user routes — Remove and Sign out of all devices (integration, SEC21–SEC28)', () => {
  let app: ReturnType<typeof Fastify>;
  let tenant: any;
  let north: any;
  let south: any;
  let owner: any;

  const asOwner = () => ({ 'x-user-id': owner.id, 'x-tenant-id': tenant.id, 'x-user-role': 'tenant_owner' });

  beforeEach(async () => {
    await truncateAll();
    tenant = await insertTenant();
    north = await insertAccount({ tenant_id: tenant.id });
    south = await insertAccount({ tenant_id: tenant.id });
    owner = await insertUser();
    await insertMembership({ user_id: owner.id, tenant_id: tenant.id, account_id: null, role: 'tenant_owner' });
    app = Fastify();
    await app.register(userRoutes, { prefix: '/users' });
    await app.ready();
  });


  async function seats(userId: string) {
    const { rows } = await getTestPool().query<{ account_id: string | null; status: string }>(
      'SELECT account_id, status FROM memberships WHERE user_id = $1 ORDER BY account_id NULLS FIRST', [userId],
    );
    return rows;
  }

  async function revokedAt(userId: string): Promise<Date | null> {
    const { rows } = await getTestPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [userId]);
    return rows[0].sessions_revoked_at;
  }

  it('removes the organisation seat and both account seats, writes one audit row each, and ends the sign-ins', async () => {
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: null, role: 'viewer' });
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: south.id, role: 'operator' });

    const res = await app.inject({ method: 'DELETE', url: `/users/${person.id}/membership`, headers: asOwner() });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: 'Membership removed', removed: 3 });
    expect((await seats(person.id)).map((s) => s.status)).toEqual(['revoked', 'revoked', 'revoked']);
    const { rows: audit } = await getTestPool().query(
      `SELECT resource_id, user_id, details FROM platform_audit_log
        WHERE action = 'user.membership_removed' AND tenant_id = $1`, [tenant.id],
    );
    expect(audit).toHaveLength(3);
    expect(audit.every((r: any) => r.resource_id === person.id && r.user_id === owner.id)).toBe(true);
    expect(await revokedAt(person.id)).toBeInstanceOf(Date);
  });

  it('keeps the sign-ins of a person who still has a seat in another organisation', async () => {
    const other = await insertTenant();
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: null, role: 'agent' });
    await insertMembership({ user_id: person.id, tenant_id: other.id, account_id: null, role: 'agent' });

    const res = await app.inject({ method: 'DELETE', url: `/users/${person.id}/membership`, headers: asOwner() });

    expect(res.statusCode).toBe(200);
    expect(await revokedAt(person.id)).toBeNull();
  });

  it('a second Remove of the same person answers 200 already_removed and writes nothing more', async () => {
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    await app.inject({ method: 'DELETE', url: `/users/${person.id}/membership`, headers: asOwner() });

    const again = await app.inject({ method: 'DELETE', url: `/users/${person.id}/membership`, headers: asOwner() });

    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ message: 'Membership removed', removed: 0, already_removed: true });
    const { rows } = await getTestPool().query(
      `SELECT count(*)::int AS n FROM platform_audit_log WHERE action = 'user.membership_removed' AND resource_id = $1`,
      [person.id],
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses to remove the last owner through any of their seats', async () => {
    const res = await app.inject({
      method: 'DELETE', url: `/users/${owner.id}/membership`,
      headers: { ...asOwner(), 'x-user-id': (await insertUser()).id },
    });

    expect(res.statusCode).toBe(400);
    expect((await seats(owner.id)).map((s) => s.status)).toEqual(['active']);
  });

  it('an admin signs a member out of every device: the instant is recorded and answered', async () => {
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: null, role: 'agent' });

    const res = await app.inject({ method: 'POST', url: `/users/${person.id}/sign-out-everywhere`, headers: asOwner() });

    expect(res.statusCode).toBe(200);
    const at = await revokedAt(person.id);
    expect(at).toBeInstanceOf(Date);
    expect(res.json()).toEqual({ signed_out_at: at!.toISOString() });
    // Their access is unchanged.
    expect((await seats(person.id)).map((s) => s.status)).toEqual(['active']);
  });

  async function signOutRows(userId: string): Promise<number> {
    const { rows } = await getTestPool().query(
      `SELECT count(*)::int AS n FROM platform_audit_log WHERE action = 'user.signed_out_everywhere' AND resource_id = $1`, [userId],
    );
    return rows[0].n;
  }

  it('refuses to sign out a person who also holds a seat in another organisation, even one below the caller here (SEC22a)', async () => {
    const other = await insertTenant();
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: null, role: 'agent' });
    await insertMembership({ user_id: person.id, tenant_id: other.id, account_id: null, role: 'tenant_owner' });

    const res = await app.inject({ method: 'POST', url: `/users/${person.id}/sign-out-everywhere`, headers: asOwner() });

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('seats_outside_reach');
    expect(await revokedAt(person.id)).toBeNull();
    expect(await signOutRows(person.id)).toBe(0);
  });

  it('a seat elsewhere that was removed does not count: the sign-out goes ahead (SEC22a)', async () => {
    const other = await insertTenant();
    const person = await insertUser();
    await insertMembership({ user_id: person.id, tenant_id: tenant.id, account_id: null, role: 'agent' });
    await insertMembership({ user_id: person.id, tenant_id: other.id, account_id: null, role: 'agent', status: 'revoked' });

    const res = await app.inject({ method: 'POST', url: `/users/${person.id}/sign-out-everywhere`, headers: asOwner() });

    expect(res.statusCode, res.body).toBe(200);
    expect(await revokedAt(person.id)).toBeInstanceOf(Date);
    expect(await signOutRows(person.id)).toBe(1);
  });

  it('an account-scoped admin signs out a person only when every seat of theirs is in the admin\u2019s account (SEC22a)', async () => {
    const asNorthAdmin = { ...asOwner(), 'x-user-role': 'tenant_admin', 'x-membership-account-id': north.id };
    const both = await insertUser();
    await insertMembership({ user_id: both.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    await insertMembership({ user_id: both.id, tenant_id: tenant.id, account_id: south.id, role: 'agent' });
    const orgWide = await insertUser();
    await insertMembership({ user_id: orgWide.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    await insertMembership({ user_id: orgWide.id, tenant_id: tenant.id, account_id: null, role: 'viewer' });
    const northOnly = await insertUser();
    await insertMembership({ user_id: northOnly.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });

    for (const person of [both, orgWide]) {
      const res = await app.inject({ method: 'POST', url: `/users/${person.id}/sign-out-everywhere`, headers: asNorthAdmin });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('seats_outside_reach');
      expect(await revokedAt(person.id)).toBeNull();
    }
    const ok = await app.inject({ method: 'POST', url: `/users/${northOnly.id}/sign-out-everywhere`, headers: asNorthAdmin });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await revokedAt(northOnly.id)).toBeInstanceOf(Date);
  });
});

// One pool for both blocks above: closed once, after the last.
afterAll(async () => {
  await closePool();
  await closeTestPool();
});
