import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import type { FastifyInstance } from 'fastify';

/**
 * The organisation's phone numbers through the REAL middleware chain (session with Firebase
 * stubbed, tenant context, RBAC) on real Postgres (docs/decisions.md AN3–AN12):
 *  - an Organisation admin lists the numbers and gives one to chosen accounts, with a default;
 *  - a number dedicated to account B never appears in account A's list (Manas: not in the
 *    common queue);
 *  - the inbound route on a number its account loses is never dropped silently: refused,
 *    detached or moved, as the admin chooses;
 *  - who may, and the audit row.
 */

const h = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(async () => {}),
  verifyIdToken: h.verifyIdToken,
}));

import { initDbPool, closePool, getPool } from '@magick-agency/db';
import { TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertTenant, insertAccount, insertUser, insertMembership } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { TEST_REDIS_URL, flushTestRedis, closeTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';

let app: FastifyInstance;
let redis: Redis;

type Person = { id: string; firebase_uid: string; email: string };

describe('organisation phone numbers through the real middleware (integration)', () => {
  let tenant: { id: string };
  let north: { id: string };
  let west: { id: string };
  let shared: string;
  let dedicated: string;

  beforeAll(async () => {
    const pool = initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
    redis = new Redis(TEST_REDIS_URL);
    app = await buildApp({ ctx: { config, pool, redis } });
    await app.ready();
  });

  /** A number of the organisation; with `credentialId`, on its own carrier account and linked for inbound. */
  async function number(phone: string, credentialId?: string): Promise<{ assignmentId: string; phoneNumberId: string }> {
    const { rows: [provider] } = await getPool().query<{ id: string }>(
      `SELECT id FROM telephony_providers WHERE name = 'voicelink'`);
    const { rows: [pn] } = await getPool().query<{ id: string }>(
      `INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id, inbound_linked_at)
       VALUES ($1, $2, $3, CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END) RETURNING id`,
      [phone, provider!.id, credentialId ?? null]);
    const { rows: [tpa] } = await getPool().query<{ id: string }>(
      `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2) RETURNING id`, [tenant.id, pn!.id]);
    return { assignmentId: tpa!.id, phoneNumberId: pn!.id };
  }

  async function route(accountId: string, name: string, phoneNumberId?: string): Promise<string> {
    const { rows: [r] } = await getPool().query<{ id: string }>(
      `INSERT INTO agency_inbound_routes (tenant_id, account_id, name, timezone) VALUES ($1, $2, $3, 'Asia/Kolkata') RETURNING id`,
      [tenant.id, accountId, name]);
    if (phoneNumberId) {
      await getPool().query(`INSERT INTO agency_inbound_route_numbers (route_id, phone_number_id) VALUES ($1, $2)`, [r!.id, phoneNumberId]);
    }
    return r!.id;
  }

  beforeEach(async () => {
    await truncateAll();
    await flushTestRedis();
    h.verifyIdToken.mockReset();
    await getPool().query(
      `INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active') ON CONFLICT (name) DO NOTHING`);
    tenant = await insertTenant();
    north = await insertAccount({ tenant_id: tenant.id, name: 'Collections North', slug: 'north' });
    west = await insertAccount({ tenant_id: tenant.id, name: 'Sales West', slug: 'west' });
    shared = (await number('+915550010021')).assignmentId;
    dedicated = (await number('+915550010022')).assignmentId;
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

  function as(user: Person, method: 'GET' | 'PUT', url: string, payload?: unknown, accountHeader?: string) {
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

  const put = (user: Person, assignmentId: string, body: unknown) =>
    as(user, 'PUT', `/phone-numbers/organisation/${assignmentId}/accounts`, body);

  it('an Organisation admin lists every number, shared ones as "all"', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);

    const res = await as(admin, 'GET', '/phone-numbers/organisation');

    expect(res.statusCode).toBe(200);
    expect(res.json().phone_numbers).toEqual([
      expect.objectContaining({ assignment_id: shared, phone_number: '+915550010021', used_by: 'all', accounts: [], provider_name: 'voicelink' }),
      expect.objectContaining({ assignment_id: dedicated, used_by: 'all' }),
    ]);
  });

  it('dedicates a number to one account with a default; the other account no longer sees it', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);

    const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: true }] });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().phone_number).toMatchObject({
      used_by: 'accounts',
      accounts: [{ account_id: west.id, account_name: 'Sales West', is_default: true }],
    });
    // Account North's list: the shared number only. Account West's: both, its default first.
    const northList = await as(admin, 'GET', '/phone-numbers', undefined, north.id);
    expect(northList.json().phone_numbers.map((n: { phone_number: string }) => n.phone_number)).toEqual(['+915550010021']);
    const westList = await as(admin, 'GET', '/phone-numbers', undefined, west.id);
    expect(westList.json().phone_numbers).toEqual([
      expect.objectContaining({ phone_number: '+915550010022', account_default: true, used_by: 'accounts' }),
      expect.objectContaining({ phone_number: '+915550010021', account_default: false, used_by: 'all' }),
    ]);
  });

  it('an account keeps one default: making another number its default moves it', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: true }] });

    await put(admin, shared, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: true }, { account_id: north.id, is_default: false }] });

    const { rows } = await getPool().query<{ assignment_id: string; is_default: boolean }>(
      `SELECT assignment_id, is_default FROM phone_account_tags WHERE account_id = $1 ORDER BY is_default DESC`, [west.id]);
    expect(rows).toEqual([{ assignment_id: shared, is_default: true }, { assignment_id: dedicated, is_default: false }]);
  });

  it('back to "All accounts" removes every tag', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: false }] });

    const res = await put(admin, dedicated, { used_by: 'all' });

    expect(res.json().phone_number).toMatchObject({ used_by: 'all', accounts: [] });
  });

  it('shows the campaigns that would lose the number before a save', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    await getPool().query(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, 'EMI reminders', ARRAY['+915550010022'], 'paused')`,
      [tenant.id, west.id]);

    const res = await as(admin, 'GET', `/phone-numbers/organisation/${dedicated}/impact?accounts=${north.id}`);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      campaigns: [{ campaign_name: 'EMI reminders', account_id: west.id, account_name: 'Sales West', status: 'paused' }],
      inbound_route: null,
    });
  });

  it('names a campaign holding a formatting variant of the number, in its pool or as an agent’s number (AN15)', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    const agent = await insertUser();
    const { rows: [pool] } = await getPool().query<{ id: string }>(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, 'Spaced', ARRAY['91 5550 010022'], 'running') RETURNING id`,
      [tenant.id, west.id]);
    const { rows: [byAgent] } = await getPool().query<{ id: string }>(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, 'Agent number', ARRAY['+915550010021'], 'draft') RETURNING id`,
      [tenant.id, west.id]);
    await getPool().query(
      `INSERT INTO agency_campaign_agent_caller_ids (tenant_id, account_id, campaign_id, user_id, caller_id) VALUES ($1, $2, $3, $4, '915550010022')`,
      [tenant.id, west.id, byAgent!.id, agent.id]);

    const impact = await as(admin, 'GET', `/phone-numbers/organisation/${dedicated}/impact?accounts=${north.id}`);
    expect(impact.json().campaigns.map((c: { campaign_name: string }) => c.campaign_name)).toEqual(['Agent number', 'Spaced']);

    const list = await as(admin, 'GET', '/phone-numbers/organisation');
    const row = list.json().phone_numbers.find((n: { assignment_id: string }) => n.assignment_id === dedicated);
    expect(row.campaigns.map((c: { campaign_id: string }) => c.campaign_id).sort()).toEqual([pool!.id, byAgent!.id].sort());
  });

  it('reads upper-case account ids as the same accounts, in the impact and the save', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    await getPool().query(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, status) VALUES ($1, $2, 'EMI reminders', ARRAY['+915550010022'], 'paused')`,
      [tenant.id, west.id]);

    // West keeps the number: nothing of West's is lost.
    const impact = await as(admin, 'GET', `/phone-numbers/organisation/${dedicated}/impact?accounts=${west.id.toUpperCase()}`);
    expect(impact.statusCode, impact.body).toBe(200);
    expect(impact.json().campaigns).toEqual([]);

    const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id.toUpperCase(), is_default: true }] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().phone_number.accounts).toEqual([{ account_id: west.id, account_name: 'Sales West', is_default: true }]);

    // One account in two spellings is one account.
    const twice = await put(admin, dedicated, {
      used_by: 'accounts', accounts: [{ account_id: west.id, is_default: false }, { account_id: west.id.toUpperCase(), is_default: false }],
    });
    expect(twice.statusCode).toBe(400);
  });

  describe('the inbound route on a number its account loses (AN11)', () => {
    let phoneNumberId: string;
    let westRoute: string;

    beforeEach(async () => {
      // An inbound number is on the organisation's own carrier account and linked (0024).
      const { rows: [cred] } = await getPool().query<{ id: string }>(
        `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-own') RETURNING id`,
        [tenant.id]);
      const inbound = await number('+915550010030', cred!.id);
      dedicated = inbound.assignmentId;
      phoneNumberId = inbound.phoneNumberId;
      westRoute = await route(west.id, 'West queue', phoneNumberId);
    });

    const liveRouteOf = async () => (await getPool().query<{ route_id: string }>(
      `SELECT route_id FROM agency_inbound_route_numbers WHERE phone_number_id = $1 AND detached_at IS NULL`, [phoneNumberId])).rows;

    it('refuses the save when the body says nothing about the route (409 inbound_route_affected), changing nothing', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }] });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'inbound_route_affected', details: { route_id: westRoute, route_name: 'West queue' } });
      expect(await liveRouteOf()).toEqual([{ route_id: westRoute }]);
      const { rows } = await getPool().query(`SELECT 1 FROM phone_account_tags WHERE assignment_id = $1`, [dedicated]);
      expect(rows).toEqual([]);
    });

    it('takes the number off the route when the admin says so', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);

      const res = await put(admin, dedicated, {
        used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }], inbound: { action: 'detach' },
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await liveRouteOf()).toEqual([]);
      expect(res.json().phone_number.inbound_route).toBeNull();
      // The route's history names who took it off.
      const { rows } = await getPool().query(
        `SELECT detached_by, detached_reason FROM agency_inbound_route_numbers WHERE phone_number_id = $1`, [phoneNumberId]);
      expect(rows).toEqual([{ detached_by: admin.id, detached_reason: 'number_unlinked' }]);
    });

    it('moves the number to a route of an account that keeps it', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const northRoute = await route(north.id, 'North queue');
      const impact = await as(admin, 'GET', `/phone-numbers/organisation/${dedicated}/impact?accounts=${north.id}`);
      expect(impact.json()).toMatchObject({
        inbound_route: { route_id: westRoute },
        move_targets: [{ route_id: northRoute, route_name: 'North queue', account_name: 'Collections North' }],
      });

      const res = await put(admin, dedicated, {
        used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }], inbound: { action: 'move', route_id: northRoute },
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await liveRouteOf()).toEqual([{ route_id: northRoute }]);
    });

    it('refuses a move to a route of an account that loses the number, changing nothing', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const otherWestRoute = await route(west.id, 'West overflow');

      const res = await put(admin, dedicated, {
        used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }], inbound: { action: 'move', route_id: otherWestRoute },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('move_target_invalid');
      expect(await liveRouteOf()).toEqual([{ route_id: westRoute }]);
    });

    it('moves the number to a route named in upper case', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const northRoute = await route(north.id, 'North queue');
      const res = await put(admin, dedicated, {
        used_by: 'accounts', accounts: [{ account_id: north.id.toUpperCase(), is_default: false }],
        inbound: { action: 'move', route_id: northRoute.toUpperCase() },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(await liveRouteOf()).toEqual([{ route_id: northRoute }]);
    });

    it('a save that keeps the route\'s account needs no choice', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: false }] });
      expect(res.statusCode).toBe(200);
      expect(await liveRouteOf()).toEqual([{ route_id: westRoute }]);
    });
  });

  describe('saves that race other writes', () => {
    let phoneNumberId: string;
    let westRoute: string;

    const pending = async (p: Promise<unknown>, ms = 300) => {
      let settled = false;
      void p.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((r) => setTimeout(r, ms));
      return !settled;
    };

    beforeEach(async () => {
      const { rows: [cred] } = await getPool().query<{ id: string }>(
        `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-own') RETURNING id`,
        [tenant.id]);
      const inbound = await number('+915550010040', cred!.id);
      dedicated = inbound.assignmentId;
      phoneNumberId = inbound.phoneNumberId;
      await getPool().query(`INSERT INTO phone_account_tags (assignment_id, account_id) VALUES ($1, $2)`, [dedicated, west.id]);
      westRoute = await route(west.id, 'West queue');
    });

    it('an attach in progress holds the save back, which then sees the route and asks (AN11)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const { agencyInboundRouteRepository } = await import('../../../src/db/repositories/agency/inbound-route.repository.js');
      const c = await getPool().connect();
      try {
        await c.query('BEGIN');
        const attached = await agencyInboundRouteRepository.attachInTransaction(c, {
          tenantId: tenant.id, accountId: west.id, routeId: westRoute, phoneNumberId, attachedBy: null,
        });
        expect(attached.ok).toBe(true);

        const save = put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }] });
        expect(await pending(save)).toBe(true);
        await c.query('COMMIT');

        const res = await save;
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().code).toBe('inbound_route_affected');
      } finally {
        c.release();
      }
    });

    it('a save in progress holds an attach back, which then sees the account has lost the number', async () => {
      const { agencyInboundRouteRepository } = await import('../../../src/db/repositories/agency/inbound-route.repository.js');
      const c = await getPool().connect();
      try {
        // What the save does under its locks: the number's row FOR UPDATE, then West's tag moved to North.
        await c.query('BEGIN');
        await c.query(`SELECT 1 FROM phone_numbers WHERE id = $1 FOR UPDATE`, [phoneNumberId]);
        await c.query(`UPDATE phone_account_tags SET account_id = $1 WHERE assignment_id = $2`, [north.id, dedicated]);

        const attach = agencyInboundRouteRepository.attachNumber({
          tenantId: tenant.id, accountId: west.id, routeId: westRoute, phoneNumberId, attachedBy: null,
        });
        expect(await pending(attach)).toBe(true);
        await c.query('COMMIT');

        expect(await attach).toMatchObject({ ok: false, reason: 'number_not_found' });
      } finally {
        c.release();
      }
    });

    it('two saves making one account\'s default two numbers queue: the later wins, no 500 (AN8)', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const c = await getPool().connect();
      try {
        // Another save, mid-way: West's row held, the shared number made West's default.
        await c.query('BEGIN');
        await c.query(`SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [west.id]);
        await c.query(`INSERT INTO phone_account_tags (assignment_id, account_id, is_default) VALUES ($1, $2, true)`, [shared, west.id]);

        const save = put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: true }] });
        expect(await pending(save)).toBe(true);
        await c.query('COMMIT');

        const res = await save;
        expect(res.statusCode, res.body).toBe(200);
      } finally {
        c.release();
      }
      const { rows } = await getPool().query<{ assignment_id: string }>(
        `SELECT assignment_id FROM phone_account_tags WHERE account_id = $1 AND is_default`, [west.id]);
      expect(rows).toEqual([{ assignment_id: dedicated }]);
    });

    it('answers from the save itself, so a retire committed just after cannot fail it, and still audits', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      const { tenantPhoneAssignmentRepository } = await import('@magick-agency/db/repositories/tenant-phone-assignment.repository');
      const real = tenantPhoneAssignmentRepository.listOrganisationNumbers.bind(tenantPhoneAssignmentRepository);
      // Any read after the commit finds the number retired.
      const spy = vi.spyOn(tenantPhoneAssignmentRepository, 'listOrganisationNumbers')
        .mockImplementation(async (t, a, db) => (db ? real(t, a, db) : []));
      try {
        const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: false }, { account_id: north.id, is_default: false }] });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().phone_number).toMatchObject({ assignment_id: dedicated, phone_number: '+915550010040', used_by: 'accounts' });
      } finally {
        spy.mockRestore();
      }
      const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
      await platformAuditLogger.flush();
      const { rows } = await getPool().query(
        `SELECT account_id FROM platform_audit_log WHERE action = 'phone_number.accounts_changed' AND tenant_id = $1`, [tenant.id]);
      expect(rows).toEqual([{ account_id: north.id }]);
    });
  });

  describe('a tag on a deleted account (AN15)', () => {
    let gone: { id: string };

    beforeEach(async () => {
      gone = await insertAccount({ tenant_id: tenant.id, name: 'Old branch', slug: 'old' });
      await getPool().query(`UPDATE accounts SET status = 'deleted' WHERE id = $1`, [gone.id]);
    });

    it('is not shown as an account the number serves; a number tagged only to it is dedicated to no account', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      await getPool().query(
        `INSERT INTO phone_account_tags (assignment_id, account_id) VALUES ($1, $2), ($1, $3), ($4, $3)`,
        [dedicated, west.id, gone.id, shared]);

      const res = await as(admin, 'GET', '/phone-numbers/organisation');

      const byId = new Map(res.json().phone_numbers.map((n: { assignment_id: string }) => [n.assignment_id, n]));
      expect(byId.get(dedicated)).toMatchObject({ used_by: 'accounts', accounts: [{ account_id: west.id, account_name: 'Sales West', is_default: false }] });
      expect(byId.get(shared)).toMatchObject({ used_by: 'accounts', accounts: [] });
    });

    it('a save replaces it: the deleted account\'s tag goes with the others', async () => {
      const admin = await person([{ role: 'tenant_admin', account_id: null }]);
      await getPool().query(`INSERT INTO phone_account_tags (assignment_id, account_id) VALUES ($1, $2)`, [dedicated, gone.id]);

      const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }] });

      expect(res.statusCode, res.body).toBe(200);
      const { rows } = await getPool().query(`SELECT account_id FROM phone_account_tags WHERE assignment_id = $1`, [dedicated]);
      expect(rows).toEqual([{ account_id: north.id }]);
    });
  });

  it('writes phone_number.accounts_changed under the accounts that gained or lost it', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: west.id, is_default: false }] });
    await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }] });
    const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
    await platformAuditLogger.flush();

    const { rows } = await getPool().query<{ account_id: string | null; details: Record<string, unknown> }>(
      `SELECT account_id, details FROM platform_audit_log
        WHERE action = 'phone_number.accounts_changed' AND tenant_id = $1 ORDER BY created_at, account_id`, [tenant.id]);
    // "All accounts" → West: once, with no account. West → North: under each.
    expect(rows.filter((r) => r.account_id === null)).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ from: 'all', to: [{ account_id: west.id, account_name: 'Sales West' }] }) }),
    ]);
    expect(rows.filter((r) => r.account_id !== null).map((r) => r.account_id).sort()).toEqual([north.id, west.id].sort());
  });

  it('refuses a supervisor (403), and an admin whose seat is one account (tenant_wide_membership_required)', async () => {
    const supervisor = await person([{ role: 'account_admin', account_id: null }]);
    expect((await as(supervisor, 'GET', '/phone-numbers/organisation')).statusCode).toBe(403);
    expect((await put(supervisor, dedicated, { used_by: 'all' })).statusCode).toBe(403);

    const scoped = await person([{ role: 'tenant_admin', account_id: north.id }]);
    const res = await put(scoped, dedicated, { used_by: 'accounts', accounts: [{ account_id: north.id, is_default: false }] });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('tenant_wide_membership_required');
  });

  it('refuses another organisation\'s account (400) and another organisation\'s number (404)', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    const other = await insertTenant();
    const foreignAccount = await insertAccount({ tenant_id: other.id, name: 'Theirs', slug: 'theirs' });
    const bad = await put(admin, dedicated, { used_by: 'accounts', accounts: [{ account_id: foreignAccount.id, is_default: false }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('account_not_found');

    const { rows: [foreign] } = await getPool().query<{ id: string }>(
      `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id)
       SELECT $1, phone_number_id FROM tenant_phone_assignments WHERE id = $2 RETURNING id`, [other.id, shared]);
    expect((await put(admin, foreign!.id, { used_by: 'all' })).statusCode).toBe(404);
  });

  it('refuses "Only these accounts" with none ticked (400 no_accounts)', async () => {
    const admin = await person([{ role: 'tenant_admin', account_id: null }]);
    const res = await put(admin, dedicated, { used_by: 'accounts', accounts: [] });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('no_accounts');
  });
});
