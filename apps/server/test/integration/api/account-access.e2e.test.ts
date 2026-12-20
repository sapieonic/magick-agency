import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import type { FastifyInstance } from 'fastify';

/**
 * Account rename and member account access through the REAL middleware chain (session
 * with Firebase stubbed, tenant context with the Redis membership cache, RBAC) on real
 * Postgres (docs/decisions.md AX1–AX12):
 *
 *  - the switcher's list holds every account a multi-seat caller has (AX11);
 *  - rename: who may, the name rule against other accounts, the audit row (AX1, AX2);
 *  - access: one transaction replaces the seats, the member's next request is judged on
 *    the new seats (the cache is cleared), the guards, the audit rows (AX4–AX9);
 *  - an invitation to several accounts writes one seat in each (AX10);
 *  - a revoked seat's outstanding invitation moves to a seat that remains for someone who has
 *    never signed in, so the mailed link still claims, and is revoked otherwise (AX15).
 */

const h = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(async () => {}),
  verifyIdToken: h.verifyIdToken,
}));

import { initDbPool, closePool, getPool } from '@magick-agency/db';
import { membershipRepository, accessFingerprint } from '@magick-agency/db/repositories/membership.repository';
import { TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertTenant, insertAccount, insertUser, insertMembership, insertMembershipInvite } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { TEST_REDIS_URL, flushTestRedis, closeTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import { mintInviteToken } from '../../../src/notifications/invite-token.js';

let app: FastifyInstance;
let redis: Redis;

type Person = { id: string; firebase_uid: string; email: string };

describe('account rename and member access through the real middleware (integration)', () => {
  let tenant: { id: string };
  let north: { id: string };
  let south: { id: string };
  let west: { id: string };

  beforeAll(async () => {
    const pool = initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
    redis = new Redis(TEST_REDIS_URL);
    app = await buildApp({ ctx: { config, pool, redis } });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateAll();
    await flushTestRedis();
    h.verifyIdToken.mockReset();
    tenant = await insertTenant();
    north = await insertAccount({ tenant_id: tenant.id, name: 'Collections North', slug: 'collections-north' });
    south = await insertAccount({ tenant_id: tenant.id, name: 'Collections South', slug: 'collections-south' });
    west = await insertAccount({ tenant_id: tenant.id, name: 'Sales West', slug: 'sales-west' });
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
    await closeTestRedis();
    await closePool();
  });

  async function person(seats: Array<{ role: string; account_id: string | null }>): Promise<Person> {
    const user = await insertUser();
    for (const seat of seats) await insertMembership({ user_id: user.id, tenant_id: tenant.id, ...seat });
    return user as Person;
  }

  function as(user: Person, method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown, accountHeader?: string) {
    h.verifyIdToken.mockResolvedValue({ uid: user.firebase_uid, email: user.email, email_verified: true });
    return app.inject({
      method,
      url,
      headers: {
        authorization: 'Bearer token',
        'x-tenant-id': tenant.id,
        ...(accountHeader ? { 'x-account-id': accountHeader } : {}),
      },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  async function seatsOf(userId: string) {
    const { rows } = await getPool().query<{ account_id: string | null; role: string }>(
      `SELECT account_id, role FROM memberships
        WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'
        ORDER BY account_id NULLS FIRST`,
      [tenant.id, userId],
    );
    return rows;
  }

  async function auditRows(action: string) {
    const { rows } = await getPool().query<{ account_id: string | null; resource_id: string; details: Record<string, unknown> }>(
      `SELECT account_id, resource_id, details FROM platform_audit_log WHERE tenant_id = $1 AND action = $2`,
      [tenant.id, action],
    );
    return rows;
  }

  /** The audit logger buffers; give it a moment to flush. */
  async function flushAudit() {
    const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
    await (platformAuditLogger as unknown as { flush?: () => Promise<void> }).flush?.();
  }

  describe('the account list (AX11)', () => {
    it('gives a supervisor with seats in two accounts and no organisation seat both accounts', async () => {
      const supervisor = await person([
        { role: 'account_admin', account_id: north.id },
        { role: 'viewer', account_id: south.id },
      ]);

      const res = await as(supervisor, 'GET', '/accounts');

      expect(res.statusCode).toBe(200);
      expect(res.json().accounts.map((a: { name: string }) => a.name)).toEqual(['Collections North', 'Collections South']);
    });

    it('gives the same list whichever account the request names', async () => {
      const supervisor = await person([
        { role: 'account_admin', account_id: north.id },
        { role: 'viewer', account_id: south.id },
      ]);

      const res = await as(supervisor, 'GET', '/accounts', undefined, south.id);

      expect(res.json().accounts.map((a: { id: string }) => a.id)).toEqual([north.id, south.id]);
    });

    it('leaves out an account where the caller\'s seat is an agent\'s (it has no account.read): /accounts/mine names it', async () => {
      const mixed = await person([
        { role: 'viewer', account_id: north.id },
        { role: 'agent', account_id: south.id },
      ]);

      const res = await as(mixed, 'GET', '/accounts', undefined, north.id);

      expect(res.json().accounts.map((a: { id: string }) => a.id)).toEqual([north.id]);
      const mine = await as(mixed, 'GET', '/accounts/mine', undefined, north.id);
      expect(mine.json().accounts.map((a: { id: string }) => a.id).sort()).toEqual([north.id, south.id].sort());
    });

    it('still keeps a one-account viewer to their own account', async () => {
      const viewer = await person([{ role: 'viewer', account_id: west.id }]);

      const res = await as(viewer, 'GET', '/accounts');

      expect(res.json().accounts.map((a: { id: string }) => a.id)).toEqual([west.id]);
    });
  });

  describe('PUT /accounts/:id (AX1)', () => {
    it('an organisation admin renames an account; the list and the audit trail show it', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await as(admin, 'PUT', `/accounts/${north.id}`, { name: 'Collections East' });

      expect(res.statusCode).toBe(200);
      expect(res.json().account).toMatchObject({ id: north.id, name: 'Collections East', slug: 'collections-north' });
      const list = await as(admin, 'GET', '/accounts');
      expect(list.json().accounts.map((a: { name: string }) => a.name)).toContain('Collections East');
      await flushAudit();
      await vi.waitFor(async () => {
        expect(await auditRows('account.renamed')).toEqual([
          expect.objectContaining({ account_id: north.id, resource_id: north.id, details: { from: 'Collections North', to: 'Collections East' } }),
        ]);
      });
    });

    it('refuses another account\'s name, ignoring case and spaces (409 account_name_taken)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await as(admin, 'PUT', `/accounts/${north.id}`, { name: '  sales   WEST ' });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('account_name_taken');
      const { rows } = await getPool().query('SELECT name FROM accounts WHERE id = $1', [north.id]);
      expect(rows[0].name).toBe('Collections North');
    });

    it('allows a change of case to the account\'s own name', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await as(admin, 'PUT', `/accounts/${north.id}`, { name: 'COLLECTIONS NORTH' });

      expect(res.statusCode).toBe(200);
      expect(res.json().account.name).toBe('COLLECTIONS NORTH');
    });

    it('refuses a supervisor of that account (403) and another organisation\'s account (404)', async () => {
      const supervisor = await person([{ role: 'account_admin', account_id: north.id }]);
      expect((await as(supervisor, 'PUT', `/accounts/${north.id}`, { name: 'Mine now' })).statusCode).toBe(403);

      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const other = await insertTenant();
      const foreign = await insertAccount({ tenant_id: other.id, name: 'Theirs', slug: 'theirs' });
      expect((await as(admin, 'PUT', `/accounts/${foreign.id}`, { name: 'Ours' })).statusCode).toBe(404);
    });

    it('two renames racing for one name end as one success and one 409', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const results = await Promise.all([
        as(admin, 'PUT', `/accounts/${north.id}`, { name: 'Recoveries' }),
        as(admin, 'PUT', `/accounts/${south.id}`, { name: 'recoveries' }),
      ]);

      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    });
  });

  describe('GET and PUT /users/:id/access (AX4–AX9)', () => {
    it('an organisation admin moves a viewer to two accounts with a role in each, in one save', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: west.id }]);

      const res = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'account_admin' }, { account_id: south.id, role: 'viewer' }],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        user_id: ravi.id,
        all_accounts: null,
        accounts: expect.arrayContaining([
          { account_id: north.id, account_name: 'Collections North', role: 'account_admin' },
          { account_id: south.id, account_name: 'Collections South', role: 'viewer' },
        ]),
        other_accounts: 0,
      });
      expect(await seatsOf(ravi.id)).toEqual(expect.arrayContaining([
        { account_id: north.id, role: 'account_admin' },
        { account_id: south.id, role: 'viewer' },
      ]));
      expect(await seatsOf(ravi.id)).toHaveLength(2);
    });

    it('takes effect on the member\'s next request: an account they lost answers 403 at once', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([
        { role: 'viewer', account_id: north.id },
        { role: 'viewer', account_id: west.id },
      ]);
      // Warm the membership cache with the old seats.
      expect((await as(ravi, 'GET', '/accounts', undefined, west.id)).statusCode).toBe(200);

      const res = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'viewer' }],
      });
      expect(res.statusCode).toBe(200);

      expect((await as(ravi, 'GET', '/accounts', undefined, west.id)).statusCode).toBe(403);
      const still = await as(ravi, 'GET', '/accounts', undefined, north.id);
      expect(still.statusCode).toBe(200);
      expect(still.json().accounts.map((a: { id: string }) => a.id)).toEqual([north.id]);
    });

    it('"All accounts" replaces every account seat with one organisation-wide seat', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const meena = await person([{ role: 'viewer', account_id: north.id }, { role: 'operator', account_id: south.id }]);

      const res = await as(admin, 'PUT', `/users/${meena.id}/access`, { scope: 'all', role: 'viewer' });

      expect(res.statusCode).toBe(200);
      expect(res.json().all_accounts).toEqual({ role: 'viewer' });
      expect(await seatsOf(meena.id)).toEqual([{ account_id: null, role: 'viewer' }]);
    });

    it('revives a revoked seat rather than failing on the unique key', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const revoked = await insertMembership({ user_id: ravi.id, tenant_id: tenant.id, account_id: south.id, role: 'agent', status: 'revoked' });
      // A leftover unclaimed invitation on the revoked seat must not come back with it.
      const leftover = await insertMembershipInvite({ membership_id: revoked.id, tenant_id: tenant.id, invited_by: admin.id });

      const res = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'viewer' }, { account_id: south.id, role: 'operator' }],
      });

      expect(res.statusCode).toBe(200);
      expect(await seatsOf(ravi.id)).toEqual(expect.arrayContaining([{ account_id: south.id, role: 'operator' }]));
      const { rows: [invite] } = await getPool().query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM membership_invites WHERE id = $1`, [leftover.id]);
      expect(invite!.revoked_at).not.toBeNull();
    });

    it('writes user.access_changed under each affected account, with what it was and what it is', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: west.id }]);

      await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'viewer' }],
      });

      await flushAudit();
      await vi.waitFor(async () => {
        const rows = await auditRows('user.access_changed');
        expect(rows.map((r) => r.account_id).sort()).toEqual([north.id, west.id].sort());
        expect(rows.every((r) => r.resource_id === ravi.id)).toBe(true);
        // Each account's row names only that account's seat (AX8, AX9): West's trail does not
        // learn that Ravi went to North, and the reverse.
        expect(rows.find((r) => r.account_id === west.id)!.details).toEqual({
          user_id: ravi.id,
          from: [{ account_id: west.id, account_name: 'Sales West', role: 'viewer' }],
          to: [],
        });
        expect(rows.find((r) => r.account_id === north.id)!.details).toEqual({
          user_id: ravi.id,
          from: [],
          to: [{ account_id: north.id, account_name: 'Collections North', role: 'viewer' }],
        });
      });
    });

    it('an account\'s audit row leaves out the organisation-wide seat its supervisor cannot see (AX9)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: null }]);

      await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'operator' }],
      });

      await flushAudit();
      await vi.waitFor(async () => {
        const rows = await auditRows('user.access_changed');
        expect(rows.find((r) => r.account_id === north.id)!.details).toEqual({
          user_id: ravi.id,
          from: [],
          to: [{ account_id: north.id, account_name: 'Collections North', role: 'operator' }],
        });
        // The organisation-wide row (no account) still names every seat.
        const wide = rows.find((r) => r.account_id === null)!.details as { from: unknown[]; to: unknown[] };
        expect(wide.from).toHaveLength(1);
        expect(wide.to).toHaveLength(1);
      });
    });

    it('refuses your own access, the owner\'s, and a peer admin\'s', async () => {
      const owner = await person([{ role: 'tenant_owner', account_id: null }]);
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const peer = await person([{ role: 'tenant_admin', account_id: null }]);
      const body = { scope: 'accounts', accounts: [{ account_id: north.id, role: 'viewer' }] };

      const self = await as(admin, 'PUT', `/users/${admin.id}/access`, body);
      expect(self.statusCode).toBe(403);
      expect(self.json().code).toBe('own_access');

      const toOwner = await as(admin, 'PUT', `/users/${owner.id}/access`, body);
      expect(toOwner.statusCode).toBe(403);
      expect(toOwner.json().code).toBe('owner_access_fixed');

      const toPeer = await as(admin, 'PUT', `/users/${peer.id}/access`, body);
      expect(toPeer.statusCode).toBe(403);
      expect(toPeer.json().code).toBe('role_not_manageable');

      expect(await seatsOf(admin.id)).toEqual([{ account_id: null, role: 'tenant_admin' }]);
      expect(await seatsOf(owner.id)).toEqual([{ account_id: null, role: 'tenant_owner' }]);
    });

    it('lets a supervisor add an agent to their own account and nothing more', async () => {
      const supervisor = await person([{ role: 'account_admin', account_id: north.id }]);
      const imran = await person([{ role: 'agent', account_id: north.id }]);

      const view = await as(supervisor, 'GET', `/users/${imran.id}/access`);
      expect(view.statusCode).toBe(200);
      expect(view.json()).toMatchObject({ editable: true, other_accounts: 0 });

      const elsewhere = await as(supervisor, 'PUT', `/users/${imran.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'agent' }, { account_id: west.id, role: 'agent' }],
      });
      expect(elsewhere.statusCode).toBe(403);
      expect(elsewhere.json().code).toBe('outside_your_account');

      const promote = await as(supervisor, 'PUT', `/users/${imran.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'viewer' }],
      });
      expect(promote.statusCode).toBe(403);
      expect(promote.json().code).toBe('agents_only');
    });

    it('lets a supervisor remove an agent from their account, leaving the agent\'s other accounts, which they cannot see', async () => {
      const supervisor = await person([{ role: 'account_admin', account_id: north.id }]);
      const imran = await person([{ role: 'agent', account_id: north.id }, { role: 'agent', account_id: west.id }]);

      const view = await as(supervisor, 'GET', `/users/${imran.id}/access`);
      expect(view.json()).toMatchObject({
        accounts: [{ account_id: north.id, account_name: 'Collections North', role: 'agent' }],
        other_accounts: 1,
      });

      const res = await as(supervisor, 'PUT', `/users/${imran.id}/access`, { scope: 'accounts', accounts: [] });

      expect(res.statusCode).toBe(200);
      expect(await seatsOf(imran.id)).toEqual([{ account_id: west.id, role: 'agent' }]);
    });

    it('a supervisor cannot see or touch someone with no seat in their account (404)', async () => {
      const supervisor = await person([{ role: 'account_admin', account_id: north.id }]);
      const stranger = await person([{ role: 'agent', account_id: west.id }]);

      expect((await as(supervisor, 'GET', `/users/${stranger.id}/access`)).statusCode).toBe(404);
      const res = await as(supervisor, 'PUT', `/users/${stranger.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: north.id, role: 'agent' }],
      });
      expect(res.statusCode).toBe(404);
      expect(await seatsOf(stranger.id)).toEqual([{ account_id: west.id, role: 'agent' }]);
    });

    it('refuses an agent or viewer outright (403 on the permission)', async () => {
      const viewer = await person([{ role: 'viewer', account_id: null }]);
      const imran = await person([{ role: 'agent', account_id: north.id }]);

      expect((await as(viewer, 'GET', `/users/${imran.id}/access`)).statusCode).toBe(403);
    });

    it('closes an agent\'s staffing on the campaigns of an account they lose, a row made organisation-wide included', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const imran = await person([{ role: 'agent', account_id: null }]);
      const { rows: [campaign] } = await getPool().query<{ id: string }>(
        `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids) VALUES ($1, $2, 'North EMI', ARRAY['+910000000001']) RETURNING id`,
        [tenant.id, north.id]);
      // Staffed by an organisation-wide supervisor: the row's own account is NULL.
      await getPool().query(
        `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, NULL, $2, $3)`,
        [tenant.id, campaign!.id, imran.id]);

      const res = await as(admin, 'PUT', `/users/${imran.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'agent' }],
      });

      expect(res.statusCode, res.body).toBe(200);
      const { rows } = await getPool().query(
        `SELECT 1 FROM agency_campaign_agents WHERE user_id = $1 AND unassigned_at IS NULL`, [imran.id]);
      expect(rows).toEqual([]);
    });

    it('closes the staffing of an account where the member stops being an agent, and keeps the rest (AX9)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const imran = await person([{ role: 'agent', account_id: north.id }, { role: 'agent', account_id: south.id }]);
      const staff = async (accountId: string, name: string) => {
        const { rows: [c] } = await getPool().query<{ id: string }>(
          `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids) VALUES ($1, $2, $3, ARRAY['+910000000001']) RETURNING id`,
          [tenant.id, accountId, name]);
        await getPool().query(
          `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)`,
          [tenant.id, accountId, c!.id, imran.id]);
        return c!.id;
      };
      const northCampaign = await staff(north.id, 'North EMI');
      const southCampaign = await staff(south.id, 'South EMI');

      // Still an agent in South, made a supervisor in North: North's campaign closes.
      const res = await as(admin, 'PUT', `/users/${imran.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'account_admin' }, { account_id: south.id, role: 'agent' }],
      });

      expect(res.statusCode, res.body).toBe(200);
      const { rows } = await getPool().query<{ campaign_id: string }>(
        `SELECT campaign_id FROM agency_campaign_agents WHERE user_id = $1 AND unassigned_at IS NULL`, [imran.id]);
      expect(rows.map((r) => r.campaign_id)).toEqual([southCampaign]);
      expect(rows.map((r) => r.campaign_id)).not.toContain(northCampaign);
    });

    it('closes every staffing row when no agent seat is left (AX9)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const imran = await person([{ role: 'agent', account_id: north.id }]);
      const { rows: [campaign] } = await getPool().query<{ id: string }>(
        `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids) VALUES ($1, $2, 'North EMI', ARRAY['+910000000001']) RETURNING id`,
        [tenant.id, north.id]);
      await getPool().query(
        `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)`,
        [tenant.id, north.id, campaign!.id, imran.id]);

      const res = await as(admin, 'PUT', `/users/${imran.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: north.id, role: 'viewer' }],
      });

      expect(res.statusCode, res.body).toBe(200);
      const { rows } = await getPool().query(
        `SELECT 1 FROM agency_campaign_agents WHERE user_id = $1 AND unassigned_at IS NULL`, [imran.id]);
      expect(rows).toEqual([]);
    });

    it('treats an account id sent in capitals as the same account (no duplicate seat, no 500)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: west.id }]);

      const dup = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: north.id, role: 'viewer' }, { account_id: north.id.toUpperCase(), role: 'operator' }],
      });
      expect(dup.statusCode).toBe(400);

      const upper = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: west.id.toUpperCase(), role: 'operator' }],
      });
      expect(upper.statusCode, upper.body).toBe(200);
      expect(await seatsOf(ravi.id)).toEqual([{ account_id: west.id, role: 'operator' }]);
    });

    it('refuses a save sent with the version of a panel read before another admin\'s change (409)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const read = await as(admin, 'GET', `/users/${ravi.id}/access`);
      const version = read.json().version as string;
      expect(version).toMatch(/^[0-9a-f]{32}$/);

      // Another admin's save in between.
      expect((await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: north.id, role: 'operator' }],
      })).statusCode).toBe(200);

      const stale = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'viewer' }], version,
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('access_changed');
      expect(await seatsOf(ravi.id)).toEqual([{ account_id: north.id, role: 'operator' }]);

      const fresh = (await as(admin, 'GET', `/users/${ravi.id}/access`)).json().version as string;
      const ok = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'viewer' }], version: fresh,
      });
      expect(ok.statusCode, ok.body).toBe(200);
    });

    it('the repository refuses the owner under its lock, whatever the route judged', async () => {
      const owner = await person([{ role: 'tenant_owner', account_id: null }]);
      const judged = accessFingerprint([{ account_id: null, role: 'tenant_owner' }]);

      const result = await membershipRepository.replaceAccess(tenant.id, owner.id, [{ account_id: north.id, role: 'viewer' }], judged);

      expect(result).toEqual({ ok: false, reason: 'owner' });
      expect(await seatsOf(owner.id)).toEqual([{ account_id: null, role: 'tenant_owner' }]);
    });

    it('the repository waits for the person\'s user row, so a concurrent invite queues behind it', async () => {
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const judged = accessFingerprint([{ account_id: north.id, role: 'viewer' }]);
      const holder = await getPool().connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [ravi.id]);
        let settled = false;
        const save = membershipRepository
          // A role change only: no new row, so no foreign-key check that would wait on the
          // user row by itself. Only replaceAccess's own lock makes this wait.
          .replaceAccess(tenant.id, ravi.id, [{ account_id: north.id, role: 'operator' }], judged)
          .finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);
        await holder.query('COMMIT');
        await expect(save).resolves.toMatchObject({ ok: true });
      } finally {
        holder.release();
      }
      expect(await seatsOf(ravi.id)).toEqual([{ account_id: north.id, role: 'operator' }]);
    });

    it('a unique-key collision on the save answers 409 access_changed, not a 500', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const spy = vi.spyOn(membershipRepository, 'replaceAccess').mockRejectedValueOnce(
        Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }),
      );
      try {
        const res = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
          scope: 'accounts', accounts: [{ account_id: south.id, role: 'viewer' }],
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().code).toBe('access_changed');
      } finally {
        spy.mockRestore();
      }
    });

    it('a save that leaves no seat in any organisation revokes the sign-ins in its transaction (SEC33)', async () => {
      // The route refuses an empty save (`no_accounts`); the repository keeps the rule all the same.
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const judged = accessFingerprint([{ account_id: north.id, role: 'viewer' }]);

      const result = await membershipRepository.replaceAccess(tenant.id, ravi.id, [], judged);

      expect(result).toMatchObject({ ok: true, sessionsRevoked: { id: ravi.id } });
      const { rows } = await getPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [ravi.id]);
      expect(rows[0].sessions_revoked_at).toBeInstanceOf(Date);
    });

    it('a save that leaves a seat keeps the sign-ins', async () => {
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const judged = accessFingerprint([{ account_id: north.id, role: 'viewer' }]);

      const result = await membershipRepository.replaceAccess(tenant.id, ravi.id, [{ account_id: south.id, role: 'viewer' }], judged);

      expect(result).toMatchObject({ ok: true, sessionsRevoked: null });
      const { rows } = await getPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [ravi.id]);
      expect(rows[0].sessions_revoked_at).toBeNull();
    });

    it('the repository refuses a save judged against seats that changed meanwhile (access_changed)', async () => {
      const ravi = await person([{ role: 'viewer', account_id: north.id }]);
      const judged = accessFingerprint([{ account_id: north.id, role: 'viewer' }]);
      await getPool().query(`UPDATE memberships SET role = 'operator' WHERE user_id = $1`, [ravi.id]);

      const result = await membershipRepository.replaceAccess(tenant.id, ravi.id, [{ account_id: south.id, role: 'viewer' }], judged);

      expect(result).toEqual({ ok: false, reason: 'access_changed' });
      expect(await seatsOf(ravi.id)).toEqual([{ account_id: north.id, role: 'operator' }]);
    });
  });

  describe('a revoked seat\'s outstanding invitation (AX15)', () => {
    /** Someone invited by mail who has never signed in: a `pending_` stub, a seat, a live token. */
    async function pendingInvitee(seat: { role: string; account_id: string | null }) {
      const email = `invitee-${Math.random().toString(36).slice(2, 10)}@example.test`;
      const stub = await insertUser({ firebase_uid: `pending_${randomUUID()}`, email, display_name: null });
      const membership = await insertMembership({ user_id: stub.id, tenant_id: tenant.id, ...seat });
      const minted = await mintInviteToken();
      const invite = await insertMembershipInvite({
        membership_id: membership.id, tenant_id: tenant.id, email, role: seat.role,
        token_hash: minted.tokenHash, expires_at: minted.expiresAt,
      });
      return { stub: stub as Person, membership, invite, token: minted.token, email };
    }

    function claimAs(token: string, email: string, uid: string) {
      h.verifyIdToken.mockResolvedValue({ uid, email, email_verified: true });
      return app.inject({ method: 'POST', url: `/invites/${encodeURIComponent(token)}/claim`, payload: { id_token: 'claim-token' } });
    }

    async function inviteRow(id: string) {
      const { rows: [row] } = await getPool().query<{
        membership_id: string; role: string; revoked_at: Date | null; claimed_at: Date | null; expires_at: Date; token_hash: string;
      }>(`SELECT membership_id, role, revoked_at, claimed_at, expires_at, token_hash FROM membership_invites WHERE id = $1`, [id]);
      return row!;
    }

    async function seatId(userId: string, accountId: string | null) {
      const { rows: [row] } = await getPool().query<{ id: string }>(
        `SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2 AND account_id IS NOT DISTINCT FROM $3 AND status = 'active'`,
        [tenant.id, userId, accountId]);
      return row!.id;
    }

    it('moves to the new account\'s seat for someone who has never signed in, and the mailed link still claims', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const invitee = await pendingInvitee({ role: 'agent', account_id: north.id });

      const res = await as(admin, 'PUT', `/users/${invitee.stub.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'agent' }],
      });
      expect(res.statusCode, res.body).toBe(200);

      const moved = await inviteRow(invitee.invite.id);
      expect(moved).toMatchObject({
        membership_id: await seatId(invitee.stub.id, south.id),
        role: 'agent',
        revoked_at: null,
        claimed_at: null,
        token_hash: invitee.invite.token_hash,
      });
      expect(moved.expires_at.getTime()).toBe(new Date(invitee.invite.expires_at).getTime());

      const claimed = await claimAs(invitee.token, invitee.email, 'fb-invitee-south');
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(await seatsOf(invitee.stub.id)).toEqual([{ account_id: south.id, role: 'agent' }]);
    });

    it('moves to the organisation-wide seat on "All accounts", and the mailed link still claims', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const invitee = await pendingInvitee({ role: 'viewer', account_id: north.id });

      const res = await as(admin, 'PUT', `/users/${invitee.stub.id}/access`, { scope: 'all', role: 'viewer' });
      expect(res.statusCode, res.body).toBe(200);

      expect(await inviteRow(invitee.invite.id)).toMatchObject({
        membership_id: await seatId(invitee.stub.id, null), role: 'viewer', revoked_at: null,
      });
      const claimed = await claimAs(invitee.token, invitee.email, 'fb-invitee-all');
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(await seatsOf(invitee.stub.id)).toEqual([{ account_id: null, role: 'viewer' }]);
    });

    it('moves to the strongest seat that remains, whatever order the accounts came in, and takes its role', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const invitee = await pendingInvitee({ role: 'agent', account_id: north.id });

      const res = await as(admin, 'PUT', `/users/${invitee.stub.id}/access`, {
        scope: 'accounts',
        accounts: [{ account_id: south.id, role: 'agent' }, { account_id: west.id, role: 'account_admin' }],
      });
      expect(res.statusCode, res.body).toBe(200);

      expect(await inviteRow(invitee.invite.id)).toMatchObject({
        membership_id: await seatId(invitee.stub.id, west.id), role: 'account_admin', revoked_at: null,
      });
      // A supervisor's seat: the invited address is still required (AX13), and it is the one used.
      const claimed = await claimAs(invitee.token, invitee.email, 'fb-invitee-west');
      expect(claimed.statusCode, claimed.body).toBe(200);
    });

    it('is revoked when the seat it would move to already has a live invitation of its own', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const invitee = await pendingInvitee({ role: 'agent', account_id: north.id });
      const southSeat = await insertMembership({ user_id: invitee.stub.id, tenant_id: tenant.id, account_id: south.id, role: 'agent' });
      const southInvite = await insertMembershipInvite({ membership_id: southSeat.id, tenant_id: tenant.id, email: invitee.email });

      const res = await as(admin, 'PUT', `/users/${invitee.stub.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'agent' }],
      });
      expect(res.statusCode, res.body).toBe(200);

      expect(await inviteRow(invitee.invite.id)).toMatchObject({ membership_id: invitee.membership.id });
      expect((await inviteRow(invitee.invite.id)).revoked_at).not.toBeNull();
      expect(await inviteRow(southInvite.id)).toMatchObject({ membership_id: southSeat.id, revoked_at: null });
    });

    it('is revoked with the seat for someone who has signed in', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const ravi = await person([{ role: 'agent', account_id: north.id }]);
      const northSeat = await seatId(ravi.id, north.id);
      const outstanding = await insertMembershipInvite({ membership_id: northSeat, tenant_id: tenant.id, email: ravi.email });

      const res = await as(admin, 'PUT', `/users/${ravi.id}/access`, {
        scope: 'accounts', accounts: [{ account_id: south.id, role: 'agent' }],
      });
      expect(res.statusCode, res.body).toBe(200);

      const row = await inviteRow(outstanding.id);
      expect(row.membership_id).toBe(northSeat);
      expect(row.revoked_at).not.toBeNull();
    });
  });

  describe('POST /users/invite with several accounts (AX10)', () => {
    it('writes one seat in each account, with its role, under one invitation', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await as(admin, 'POST', '/users/invite', {
        email: 'anjali@example.test',
        role: 'account_admin',
        accounts: [
          { account_id: north.id, role: 'account_admin' },
          { account_id: south.id, role: 'viewer' },
        ],
      });

      expect(res.statusCode).toBe(201);
      const userId = res.json().user.id as string;
      expect(res.json().memberships).toHaveLength(2);
      expect(await seatsOf(userId)).toEqual(expect.arrayContaining([
        { account_id: north.id, role: 'account_admin' },
        { account_id: south.id, role: 'viewer' },
      ]));
      const { rows: users } = await getPool().query('SELECT id FROM users WHERE email = $1', ['anjali@example.test']);
      expect(users).toHaveLength(1);
      const { rows: invites } = await getPool().query('SELECT 1 FROM membership_invites WHERE tenant_id = $1', [tenant.id]);
      expect(invites).toHaveLength(1);
    });

    it('issues the invitation on the strongest seat, whatever order the accounts came in', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await as(admin, 'POST', '/users/invite', {
        email: 'meera@example.test',
        role: 'viewer',
        accounts: [
          { account_id: north.id, role: 'viewer' },
          { account_id: south.id, role: 'account_admin' },
        ],
      });

      expect(res.statusCode, res.body).toBe(201);
      const { rows } = await getPool().query<{ role: string; account_id: string }>(
        `SELECT i.role, m.account_id FROM membership_invites i JOIN memberships m ON m.id = i.membership_id
          WHERE i.tenant_id = $1`, [tenant.id]);
      expect(rows).toEqual([{ role: 'account_admin', account_id: south.id }]);
    });

    it('refuses before writing anything when the person already holds one of the seats', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const existing = await person([{ role: 'viewer', account_id: south.id }]);
      await getPool().query('UPDATE users SET email_unverified = false WHERE id = $1', [existing.id]);

      const res = await as(admin, 'POST', '/users/invite', {
        email: existing.email,
        role: 'viewer',
        accounts: [{ account_id: north.id, role: 'viewer' }, { account_id: south.id, role: 'viewer' }],
      });

      expect(res.statusCode).toBe(409);
      expect(await seatsOf(existing.id)).toEqual([{ account_id: south.id, role: 'viewer' }]);
    });

    it('keeps a supervisor to their own account (403) and refuses another organisation\'s account (400)', async () => {
      const supervisor = await person([{ role: 'account_admin', account_id: north.id }]);
      const res = await as(supervisor, 'POST', '/users/invite', {
        email: 'two@example.test',
        role: 'agent',
        accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }],
      });
      expect(res.statusCode).toBe(403);

      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const other = await insertTenant();
      const foreign = await insertAccount({ tenant_id: other.id, name: 'Theirs', slug: 'theirs' });
      const cross = await as(admin, 'POST', '/users/invite', {
        email: 'three@example.test',
        role: 'agent',
        accounts: [{ account_id: north.id, role: 'agent' }, { account_id: foreign.id, role: 'agent' }],
      });
      expect(cross.statusCode).toBe(400);
      const { rows } = await getPool().query('SELECT 1 FROM users WHERE email = $1', ['three@example.test']);
      expect(rows).toEqual([]);
    });
  });
});
