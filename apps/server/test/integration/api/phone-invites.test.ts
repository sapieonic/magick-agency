import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import type { FastifyInstance } from 'fastify';

/**
 * Inviting and managing people by mobile number (docs/mobile-number-sign-in.md MN1, MN3, MN7–MN14, MN16, MN19)
 * through the REAL middleware chain on real Postgres and Redis, with only the Firebase check stubbed:
 *
 *  - `POST /users/invite` and `POST /invites/resend` with a number: the refusals, what is written, the
 *    daily limit under concurrency, two organisations inviting one number at once;
 *  - a number that changed hands (MN14): when the old person keeps it, when it is taken off them;
 *  - the name another organisation gave the number's owner, hidden until they accept (MN19);
 *  - the agents-only rule on every path that gives a role (MN3);
 *  - turning paused access back on, removing a paused member, and the member list.
 *
 * Mutation-checked: MN3 (the guards in the role change and the access save), MN14 (the in-use rule),
 * MN18 (ending old sign-ins when a seat is given back), MN13 (a seat turned back on hangs on no
 * invitation; a new link turns on every paused seat the caller manages, and no other; seats past the
 * pause period count as paused before the job has run).
 */

// Before config is read: the super admin's role change is one of the paths held to MN3.
const SUPER_ADMIN_SECRET = vi.hoisted(() => (process.env['SUPER_ADMIN_JWT_SECRET'] = 'phone-invites-super-secret-0123456789'));

vi.mock('../../../src/auth/firebase.js', async () => ({
  initFirebase: vi.fn(async () => {}),
  verifyIdToken: (await import('../../helpers/phone-people.js')).decodeTestToken,
}));

import { initDbPool, closePool, getPool } from '@magick-agency/db';
import { TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertAccount, insertMembership, insertTenant, insertUser } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { TEST_REDIS_URL, closeTestRedis, flushTestRedis } from '../../helpers/test-redis.js';
import {
  auditRows, daysAgo, emailToken, insertPhonePerson, insertPhoneSeat, newNumber, phoneToken, requester, seatById,
  userById, whileOnHold,
} from '../../helpers/phone-people.js';
import { signTestSuperAdminToken } from '../../helpers/super-admin-token.js';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { agencyCallSettingsRepository } from '../../../src/db/repositories/agency/call-settings.repository.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { configurePhoneSignIn } from '../../../src/auth/phone-sign-in-rules.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';

const CONSOLE = 'https://console.test';
const RULES = { enabled: true, callingCodes: ['91'], invitesPerDay: 200, pauseAfterDays: 60 };

type Email = { id: string; firebase_uid: string; email: string };
let app: FastifyInstance;
let redis: Redis;
let request: ReturnType<typeof requester>;
let tenant: { id: string };
let other: { id: string };
let north: { id: string };
let south: { id: string };
let admin: Email;
let otherAdmin: Email;
const consoleBaseUrl = config.consoleBaseUrl;

beforeAll(async () => {
  config.consoleBaseUrl = CONSOLE;
  const pool = initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 12 });
  redis = new Redis(TEST_REDIS_URL);
  app = await buildApp({ ctx: { config, pool, redis } });
  await app.ready();
  request = requester(app);
});

beforeEach(async () => {
  // What the last case buffered must not land in this one's table.
  await platformAuditLogger.flush();
  await truncateAll();
  await flushTestRedis();
  configurePhoneSignIn(RULES);
  tenant = await insertTenant() as { id: string };
  other = await insertTenant() as { id: string };
  north = await insertAccount({ tenant_id: tenant.id, name: 'North', slug: 'north' }) as { id: string };
  south = await insertAccount({ tenant_id: tenant.id, name: 'South', slug: 'south' }) as { id: string };
  admin = await staff(tenant.id, 'tenant_admin');
  otherAdmin = await staff(other.id, 'tenant_admin');
});

afterEach(() => configurePhoneSignIn());

afterAll(async () => {
  config.consoleBaseUrl = consoleBaseUrl;
  await app.close();
  await redis.quit();
  await closeTestRedis();
  await closePool();
});

async function staff(tenantId: string, role: string, accountId: string | null = null): Promise<Email> {
  const user = await insertUser() as Email;
  await insertMembership({ user_id: user.id, tenant_id: tenantId, role, account_id: accountId });
  return user;
}

const invite = (payload: Record<string, unknown>, by = admin, tenantId = tenant.id, accountId?: string) =>
  request(emailToken(by), 'POST', '/users/invite', {
    tenantId, payload: { role: 'agent', name: 'Ravi Kumar', ...payload }, ...(accountId ? { accountId } : {}),
  });
const resend = (membershipId: string, by = admin, tenantId = tenant.id) =>
  request(emailToken(by), 'POST', '/invites/resend', { tenantId, payload: { membership_id: membershipId } });
const resume = (userId: string, by = admin, tenantId = tenant.id, accountId?: string) =>
  request(emailToken(by), 'POST', `/users/${userId}/resume`, { tenantId, payload: {}, ...(accountId ? { accountId } : {}) });
const accept = (token: string) =>
  app.inject({ method: 'POST', url: '/auth/session', payload: { id_token: token, accept_invitations: true } });
const lookup = async (link: string) =>
  (await app.inject({ method: 'GET', url: `/invites/${link}` })).json();
const linkToken = (res: { json: () => { sign_in_url: string } }) => res.json().sign_in_url.split('/').at(-1)!;

/** Nobody answers the invitations sent so far. */
const runOutInvitations = () => getPool().query(
  `UPDATE membership_invites SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day'
    WHERE claimed_at IS NULL AND revoked_at IS NULL`);

const PAUSED = { status: 'inactive', paused_at: daysAgo(1) };

async function count(table: 'users' | 'memberships' | 'membership_invites'): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} ${table === 'users' ? 'WHERE phone_e164 IS NOT NULL OR email IS NULL' : ''}`);
  return rows[0]!.n;
}

describe('POST /users/invite with a mobile number', () => {
  it('makes the person, the seat and the invitation, sends nothing and answers the link', async () => {
    const res = await invite({ phone: ' 098765 43210 ', name: '  Ravi Kumar ', account_id: north.id });

    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({
      channel: 'phone',
      user: { email: null, phone_e164: '+919876543210' },
      membership: { role: 'agent', status: 'active', account_id: north.id },
      sign_in_url: expect.stringMatching(/^https:\/\/console\.test\/agency\/join\/.+/),
    });
    expect(body).not.toHaveProperty('invite_email');
    expect(body).not.toHaveProperty('access_resumed');
    expect(await userById(body.user.id)).toMatchObject({
      display_name: 'Ravi Kumar', email: null, phone_e164: '+919876543210', phone_verified_at: null,
      firebase_uid: expect.stringMatching(/^pending_/),
    });
    expect(await lookup(linkToken(res))).toMatchObject({ status: 'pending', invite: { phone_last4: '3210' } });

    const [row] = await auditRows('user.invite_sent');
    expect(row).toMatchObject({
      user_id: admin.id,
      details: { membership_id: body.membership.id, role: 'agent', channel: 'phone', phone_last4: '3210', resend: false },
    });
    expect(JSON.stringify(row)).not.toContain('98765');
  });

  it('gives a seat in each account of one invitation, all opened by one accept', async () => {
    const res = await invite({
      phone: '9876543210',
      accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().memberships).toHaveLength(2);
    expect((await accept(phoneToken('+919876543210'))).json().memberships).toHaveLength(2);
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('a later invitation does not open the seats of an earlier one that ran out %s it was sent (MN6)', async (_when, ranOutFirst) => {
    const phone = '+919876543210';
    const east = await insertAccount({ tenant_id: tenant.id, name: 'East', slug: 'east' }) as { id: string };
    const runOut = (inviteId: string) => getPool().query(
      `UPDATE membership_invites SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1`, [inviteId]);
    await invite({ phone, accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }] });
    const { rows: [first] } = await getPool().query<{ id: string }>('SELECT id FROM membership_invites');

    if (ranOutFirst) await runOut(first!.id);
    expect((await invite({ phone, account_id: east.id })).statusCode).toBe(201);
    if (!ranOutFirst) await runOut(first!.id);

    const signedIn = await accept(phoneToken(phone));
    expect(signedIn.json().memberships.map((m: { account_id: string }) => m.account_id)).toEqual([east.id]);
    const { rows } = await getPool().query('SELECT status FROM memberships WHERE account_id = ANY($1::uuid[])', [[north.id, south.id]]);
    expect(rows).toEqual([{ status: 'inactive' }, { status: 'inactive' }]);
  });

  it('a seat an access save gives before the first sign-in opens with the open invitation, not one that ran out', async () => {
    const save = async (userId: string, accounts: string[]) => {
      const res = await request(emailToken(admin), 'PUT', `/users/${userId}/access`, {
        tenantId: tenant.id, payload: { scope: 'accounts', accounts: accounts.map((id) => ({ account_id: id, role: 'agent' })) },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const seatsOpened = async (phone: string) => (await accept(phoneToken(phone))).json().memberships
      ?.map((m: { account_id: string }) => m.account_id).sort();

    // The seat it was issued on is taken away too: the invitation moves, and still opens what is kept.
    const moved = await insertPhonePerson();
    await insertPhoneSeat(moved, tenant.id);
    await save(moved.id, [north.id, south.id]);
    expect(await seatsOpened(moved.phone_e164)).toEqual([north.id, south.id].sort());

    const lapsed = await insertPhonePerson();
    await insertPhoneSeat(lapsed, tenant.id, { accountId: north.id, invite: { expires_at: daysAgo(1), created_at: daysAgo(8) } });
    await save(lapsed.id, [north.id, south.id]);
    const elsewhere = await insertPhoneSeat(lapsed, other.id);
    expect((await accept(phoneToken(lapsed.phone_e164))).json().memberships.map((m: { id: string }) => m.id)).toEqual([elsewhere.id]);
  });

  it.each([
    ['both an email address and a number', { email: 'a@example.com', phone: '9876543210' }],
    ['neither', {}],
    ['a number without a name', { phone: '9876543210', name: undefined }],
    ['a blank name', { phone: '9876543210', name: '   ' }],
    ['a name past the limit', { phone: '9876543210', name: 'x'.repeat(101) }],
    ['a landline', { phone: '022 2345 6789' }],
    ['a number too short', { phone: '98765' }],
  ])('refuses %s, 400', async (_what, payload) => {
    expect((await invite(payload)).statusCode).toBe(400);
    expect(await count('users')).toBe(0);
  });

  it('refuses a country codes are not sent to', async () => {
    const res = await invite({ phone: '+971 50 123 4567' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'phone_country_not_allowed' });
  });

  it.each([
    ['one role', { role: 'viewer' }],
    ['one seat of several', () => ({ accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'viewer' }] })],
  ])('refuses any role but agent (MN3): %s', async (_what, payload) => {
    const res = await invite({ phone: '9876543210', ...(typeof payload === 'function' ? payload() : payload) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'phone_agents_only' });
    expect(await count('users')).toBe(0);
  });

  it('refuses the number of somebody who holds another role here', async () => {
    const viewer = await insertUser({ phone_e164: '+919876543210', phone_verified_at: new Date() });
    await insertMembership({ user_id: viewer.id, tenant_id: tenant.id, role: 'viewer' });
    const res = await invite({ phone: '9876543210', account_id: north.id });
    expect(res.json()).toMatchObject({ code: 'phone_agents_only' });
    expect(await count('membership_invites')).toBe(0);
  });

  it('refuses an account of another organisation', async () => {
    const foreign = await insertAccount({ tenant_id: other.id });
    expect((await invite({ phone: '9876543210', account_id: foreign.id })).statusCode).toBe(400);
    expect(await count('users')).toBe(0);
  });

  it('refuses somebody who already holds the seat', async () => {
    expect((await invite({ phone: '9876543210' })).statusCode).toBe(201);
    const again = await invite({ phone: '+91 98765 43210', name: 'Somebody Else' });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      code: 'phone_already_member',
      message: 'This number is already on your team, as Ravi Kumar. To send a new link, open their menu on the Team page and choose New invitation link.',
    });
    await accept(phoneToken('+919876543210'));
    expect((await invite({ phone: '9876543210' })).json().message).toBe('This number is already on your team, as Ravi Kumar. They can sign in with it.');
    expect(await count('membership_invites')).toBe(1);
  });

  it('with the switch off, refuses new invitations and new links, but not signing in or resuming (MN9)', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 1 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false });
    const paused = await insertPhonePerson({ provedDaysAgo: 61 });
    await insertPhoneSeat(paused, tenant.id, { invite: false, seat: PAUSED });
    configurePhoneSignIn({ ...RULES, enabled: false });

    for (const res of [await invite({ phone: '9876543210' }), await resend(seat.id)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'phone_sign_in_off' });
    }
    expect((await accept(phoneToken(person.phone_e164))).json().memberships).toHaveLength(1);
    expect((await resume(paused.id)).statusCode).toBe(200);
  });

  it('still invites by email, saying so', async () => {
    // A name is not read with an email address, as before, whatever it holds.
    const res = await invite({ email: 'new.agent@example.com', name: '' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ channel: 'email', user: { email: 'new.agent@example.com' }, invite_email: { sent: false } });
  });
});

describe('the daily limit (MN10)', () => {
  it('holds under concurrency, for one organisation, new links included', async () => {
    configurePhoneSignIn({ ...RULES, invitesPerDay: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => invite({ phone: newNumber() })));

    const refused = results.filter((r) => r.statusCode !== 201);
    expect(refused).toHaveLength(5);
    for (const res of refused) {
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ code: 'phone_invite_limit' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(86_000);
    }
    // A refused invitation leaves nobody behind.
    expect(await count('users')).toBe(3);

    const seat = results.find((r) => r.statusCode === 201)!.json().membership.id as string;
    expect((await resend(seat)).json()).toMatchObject({ code: 'phone_invite_limit' });
    expect((await invite({ phone: newNumber() }, otherAdmin, other.id)).statusCode).toBe(201);

    // Yesterday's do not count, and email invitations never do.
    await getPool().query(`UPDATE membership_invites SET created_at = now() - interval '25 hours' WHERE tenant_id = $1`, [tenant.id]);
    expect((await resend(seat)).statusCode).toBe(200);
  });
});

describe('one number, one person (MN1)', () => {
  it('two organisations inviting a new number at once invite one person', async () => {
    const phone = newNumber();
    const [a, b] = await Promise.all([invite({ phone }), invite({ phone, name: 'R. Kumar' }, otherAdmin, other.id)]);
    expect([a!.statusCode, b!.statusCode]).toEqual([201, 201]);
    expect(a!.json().user.id).toBe(b!.json().user.id);
    expect((await accept(phoneToken(phone))).json().memberships).toHaveLength(2);
  });

  it('turns on the paused seats it names, and no other (MN13)', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const named = await insertPhoneSeat(person, tenant.id, { accountId: north.id, invite: false, seat: PAUSED });
    const unnamed = await insertPhoneSeat(person, tenant.id, { accountId: south.id, invite: false, seat: PAUSED });
    expect((await invite({ phone: person.phone_e164, account_id: north.id })).json()).toMatchObject({ access_resumed: true });
    expect((await seatById(named.id)).status).toBe('active');
    expect((await seatById(unnamed.id)).status).toBe('inactive');
  });

  it('turns a paused seat back on, keeping the person and their name (MN13)', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100, name: 'Ravi Kumar' });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false, seat: PAUSED });

    const res = await invite({ phone: person.phone_e164, name: 'Somebody Else' });

    expect(res.statusCode, res.body).toBe(201);
    // Both told to the supervisor, who typed another name and may not know the person was here.
    expect(res.json()).toMatchObject({
      user: { id: person.id, display_name: 'Ravi Kumar' }, access_resumed: true, membership: { id: seat.id, status: 'active' },
    });
    expect(await seatById(seat.id)).toMatchObject({ status: 'active', paused_at: null, resumed_at: expect.any(Date) });
    expect((await userById(person.id)).display_name).toBe('Ravi Kumar');
    expect((await auditRows('user.access_resumed')).map((r) => r.details['membership_id'])).toEqual([seat.id]);
    // A full period to sign in: the old proof does not pause it again.
    expect((await accept(phoneToken(person.phone_e164))).json().memberships).toHaveLength(1);
  });
});

describe('a number that changed hands (MN14)', () => {
  it('is taken off a person who stopped using it: a new person, not the old name and history', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 61, name: 'Old Owner' });
    const paused = await insertPhoneSeat(old, other.id, { invite: false, seat: PAUSED });
    // Unused too, though the job has not run yet.
    const unused = await insertPhoneSeat(old, other.id, {
      invite: false, accountId: (await insertAccount({ tenant_id: other.id })).id as string,
    });
    const token = phoneToken(old.phone_e164, old.firebase_uid);
    // The old person's row is cached under the Firebase account the new owner will sign in with.
    await request(token, 'GET', '/auth/me');

    const res = await invite({ phone: old.phone_e164, name: 'New Owner' });

    expect(res.statusCode, res.body).toBe(201);
    const fresh = res.json().user.id as string;
    expect(fresh).not.toBe(old.id);
    expect(await userById(old.id)).toMatchObject({
      display_name: 'Old Owner', phone_e164: null, phone_released_at: expect.any(Date), firebase_uid: expect.stringMatching(/^pending_/),
    });
    expect((await seatById(paused.id)).status).toBe('inactive');
    expect((await seatById(unused.id)).status).toBe('inactive');
    expect(await auditRows('user.access_paused')).toEqual([expect.objectContaining({
      tenant_id: other.id, details: expect.objectContaining({ membership_id: unused.id, cause: 'released' }),
    })]);
    // Both seats' trail says the number went, the one paused before included.
    const gone = await auditRows('user.phone_released');
    expect(gone.map((r) => (r.details as { membership_id: string }).membership_id).sort()).toEqual([paused.id, unused.id].sort());
    expect(JSON.stringify(gone)).not.toContain(old.phone_e164.slice(0, -4));

    // Same number, so the same Firebase account: it now opens the new person's seat and no other.
    const session = await accept(token);
    expect(session.json()).toMatchObject({ user: { id: fresh, display_name: 'New Owner' } });
    expect(session.json().memberships.map((m: { tenant_id: string }) => m.tenant_id)).toEqual([tenant.id]);
    expect((await request(token, 'GET', '/auth/me')).json().user.id).toBe(fresh);
  });

  it('leaves the old person nothing to turn back on: resume and a new link are refused, Remove works', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 61 });
    const seat = await insertPhoneSeat(old, other.id, { invite: false, seat: PAUSED });
    expect((await invite({ phone: old.phone_e164 })).statusCode).toBe(201);

    for (const res of [await resume(old.id, otherAdmin, other.id), await resend(seat.id, otherAdmin, other.id)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'phone_released' });
    }
    expect((await seatById(seat.id)).status).toBe('inactive');
    const removed = await request(emailToken(otherAdmin), 'DELETE', `/users/${old.id}/membership`, { tenantId: other.id });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await seatById(seat.id)).status).toBe('revoked');
  });

  it('is free again when nobody proved it and its invitation closed (MN16)', async () => {
    const wrong = await insertPhonePerson();
    const seat = await insertPhoneSeat(wrong, other.id, { invite: { expires_at: daysAgo(1), created_at: daysAgo(8) } });
    const res = await invite({ phone: wrong.phone_e164 });
    expect(res.json().user.id).not.toBe(wrong.id);
    // Never signed in to, so there is no access to pause: it is an invitation nobody took up.
    expect((await seatById(seat.id)).status).toBe('active');
    expect(await auditRows('user.access_paused')).toEqual([]);
  });

  it.each([
    ['proved within the pause period', async () => {
      const p = await insertPhonePerson({ provedDaysAgo: 59 });
      await insertPhoneSeat(p, other.id, { invite: false });
      return p;
    }],
    ['invited elsewhere and still open', async () => {
      const p = await insertPhonePerson();
      await insertPhoneSeat(p, other.id);
      return p;
    }],
    ['proved long ago but invited elsewhere again', async () => {
      const p = await insertPhonePerson({ provedDaysAgo: 100 });
      await insertPhoneSeat(p, other.id);
      return p;
    }],
    ['turned back on elsewhere, not signed in yet (MN13)', async () => {
      const p = await insertPhonePerson({ provedDaysAgo: 100 });
      await insertPhoneSeat(p, other.id, { invite: false, seat: PAUSED });
      expect((await resume(p.id, otherAdmin, other.id)).statusCode).toBe(200);
      return p;
    }],
    ['a member here whose seat is paused', async () => {
      const p = await insertPhonePerson({ provedDaysAgo: 100 });
      await insertPhoneSeat(p, tenant.id, { accountId: north.id, invite: false, seat: PAUSED });
      return p;
    }],
  ])('stays with a person in use: %s', async (_what, make) => {
    const person = await make();
    const res = await invite({ phone: person.phone_e164, account_id: south.id });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().user.id).toBe(person.id);
    expect((await userById(person.id)).phone_released_at).toBeNull();
  });

  it('a seat elsewhere whose invitation nobody took up does not hold it', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 100 });
    const { inviteId } = await insertPhoneSeat(old, other.id, {
      invite: { expires_at: daysAgo(1), created_at: daysAgo(8) }, seat: { resumed_at: daysAgo(8) },
    });
    const account = await insertAccount({ tenant_id: other.id }) as { id: string };
    await insertPhoneSeat(old, other.id, { accountId: account.id, inviteId, seat: { resumed_at: daysAgo(8) } });
    expect((await invite({ phone: old.phone_e164 })).json().user.id).not.toBe(old.id);
  });

  type Seat = Awaited<ReturnType<typeof insertPhoneSeat>>;
  type Person = Awaited<ReturnType<typeof insertPhonePerson>>;
  const inviteElsewhere = (p: Person, accounts?: Array<string | null>) => invite({
    phone: p.phone_e164, ...(accounts ? { accounts: accounts.map((id) => ({ account_id: id, role: 'agent' })) } : {}),
  }, otherAdmin, other.id);

  it.each([
    ['a new invitation', (p: Person) => inviteElsewhere(p)],
    ['a new link', (_p: Person, seat: Seat) => resend(seat.id, otherAdmin, other.id)],
    ['a new link, then another', async (_p: Person, seat: Seat) => {
      await resend(seat.id, otherAdmin, other.id);
      return resend(seat.id, otherAdmin, other.id);
    }],
    ['resume, its old invitation unanswered', (p: Person) => resume(p.id, otherAdmin, other.id)],
  ])('stays with a person whose paused seat elsewhere was turned back on by %s, once the link runs out (MN13)', async (_how, turnOn) => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const seat = await insertPhoneSeat(person, other.id, { seat: PAUSED, invite: { expires_at: daysAgo(90), created_at: daysAgo(97) } });
    const res = await turnOn(person, seat);
    expect([200, 201], res.body).toContain(res.statusCode);
    await runOutInvitations();

    expect((await invite({ phone: person.phone_e164 })).json().user.id).toBe(person.id);
    expect((await userById(person.id)).phone_released_at).toBeNull();
    expect((await seatById(seat.id)).status).toBe('active');
  });

  it('stays with them for each seat a new link turned back on, not only the one it was sent for (MN13)', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const account = await insertAccount({ tenant_id: other.id }) as { id: string };
    const asked = await insertPhoneSeat(person, other.id, { seat: PAUSED });
    const beside = await insertPhoneSeat(person, other.id, { accountId: account.id, inviteId: asked.inviteId, seat: PAUSED });
    expect((await resend(asked.id, otherAdmin, other.id)).statusCode).toBe(200);
    await runOutInvitations();
    await getPool().query(`UPDATE memberships SET status = 'revoked' WHERE id = $1`, [asked.id]);
    expect((await invite({ phone: person.phone_e164 })).json().user.id).toBe(person.id);
    expect((await seatById(beside.id)).status).toBe('active');
  });

  it.each([
    ['new', undefined],
    ['given back after a removal', { status: 'revoked' }],
  ])('a seat elsewhere that is %s does not hold it once its invitation runs out', async (_what, before) => {
    const old = await insertPhonePerson({ provedDaysAgo: 1 });
    if (before) await insertPhoneSeat(old, other.id, { invite: false, seat: before });
    const given = await inviteElsewhere(old);
    expect(given.json().user.id).toBe(old.id);
    // The proof was in time for that invitation, and is not any more.
    await getPool().query('UPDATE users SET phone_verified_at = $2 WHERE id = $1', [old.id, daysAgo(100)]);
    await runOutInvitations();
    expect((await invite({ phone: old.phone_e164 })).json().user.id).not.toBe(old.id);
  });

  it('a new seat that came with the invitation of one turned back on does not hold it, a second link included', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 100 });
    const [east, west] = [await insertAccount({ tenant_id: other.id }), await insertAccount({ tenant_id: other.id })] as Array<{ id: string }>;
    const back = await insertPhoneSeat(old, other.id, { accountId: east!.id, invite: false, seat: PAUSED });
    expect((await inviteElsewhere(old, [east!.id, west!.id])).statusCode).toBe(201);
    expect((await resend(back.id, otherAdmin, other.id)).statusCode).toBe(200);
    await runOutInvitations();
    await getPool().query(`UPDATE memberships SET status = 'revoked' WHERE id = $1`, [back.id]);
    expect((await invite({ phone: old.phone_e164 })).json().user.id).not.toBe(old.id);
  });

  it('a seat whose invitation was withdrawn, nobody having taken it up, does not hold it', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 1 });
    const [east, west] = [await insertAccount({ tenant_id: other.id }), await insertAccount({ tenant_id: other.id })] as Array<{ id: string }>;
    const eastAdmin = await staff(other.id, 'tenant_admin', east!.id);
    expect((await inviteElsewhere(old, [east!.id, west!.id])).statusCode).toBe(201);
    // Removed from East, where the invitation was issued, and invited there again: the first link is withdrawn.
    const removed = await request(emailToken(eastAdmin), 'DELETE', `/users/${old.id}/membership`, { tenantId: other.id });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await inviteElsewhere(old, [east!.id])).json().user.id).toBe(old.id);
    const { rows } = await getPool().query(
      `SELECT m.status, i.revoked_at IS NOT NULL AS withdrawn FROM memberships m JOIN membership_invites i ON i.id = m.phone_invite_id
        WHERE m.user_id = $1 AND m.account_id = $2`, [old.id, west!.id]);
    expect(rows).toEqual([{ status: 'active', withdrawn: true }]);

    await getPool().query('UPDATE users SET phone_verified_at = $2 WHERE id = $1', [old.id, daysAgo(100)]);
    await runOutInvitations();
    expect((await invite({ phone: old.phone_e164 })).json().user.id).not.toBe(old.id);
  });

  it('a removed seat here does not hold it', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 61 });
    await insertPhoneSeat(old, tenant.id, { invite: false, seat: { status: 'revoked' } });
    expect((await invite({ phone: old.phone_e164 })).json().user.id).not.toBe(old.id);
  });

  it('two invitations at once release it once', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 61 });
    await insertPhoneSeat(old, (await insertTenant()).id as string, { invite: false, seat: PAUSED });
    const [a, b] = await Promise.all([
      invite({ phone: old.phone_e164 }), invite({ phone: old.phone_e164 }, otherAdmin, other.id),
    ]);
    expect([a!.statusCode, b!.statusCode]).toEqual([201, 201]);
    expect(a!.json().user.id).toBe(b!.json().user.id);
    expect(a!.json().user.id).not.toBe(old.id);
  });

  it('a sign-in that races the release never opens the old person\'s account', async () => {
    const old = await insertPhonePerson({ provedDaysAgo: 61, name: 'Old Owner' });
    const seat = await insertPhoneSeat(old, other.id, { invite: false });
    const token = phoneToken(old.phone_e164, old.firebase_uid);
    const [session, invited] = await Promise.all([accept(token), invite({ phone: old.phone_e164, name: 'New Owner' })]);
    expect(invited!.statusCode, invited!.body).toBe(201);
    expect([200, 403]).toContain(session!.statusCode);
    expect((await seatById(seat.id)).status).toBe('inactive');
    expect((await accept(token)).json().user.id).toBe(invited!.json().user.id);
  });
});

describe('a seat given back to somebody who held none (MN18)', () => {
  const HOURS = (n: number) => ({ auth_time: Math.floor(Date.now() / 1000) - n * 3600 });

  it.each([
    ['a new invitation after a removal', { status: 'revoked' }, (p: { phone_e164: string }) => invite({ phone: p.phone_e164 })],
    ['a new link for a paused person', PAUSED, (_p: unknown, seatId: string) => resend(seatId)],
    ['turning paused access back on', PAUSED, (p: { id: string }) => resume(p.id)],
  ])('%s is not opened by a phone signed in hours ago, only by a new code', async (_what, state, giveBack) => {
    const person = await insertPhonePerson({ provedDaysAgo: 2 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false, seat: state });
    const old = phoneToken(person.phone_e164, undefined, HOURS(2));
    // Signed in with no seat: the row is cached, and must not outlive the change.
    expect((await request(old, 'GET', '/auth/me')).statusCode).toBe(200);

    const res = await giveBack(person, seat.id);
    expect([200, 201], res.body).toContain(res.statusCode);
    expect((await seatById(seat.id)).status).toBe('active');
    expect((await request(old, 'GET', '/auth/me')).json()).toMatchObject({ code: 'session_revoked' });
    // Somebody who signed in just now and was waiting for the supervisor simply goes on.
    const waiting = await request(phoneToken(person.phone_e164, undefined, { auth_time: HOURS(0).auth_time - 600 }), 'GET', '/auth/me');
    expect(waiting.statusCode, waiting.body).toBe(200);
  });

  it('never moves a later sign-out back', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 2 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false, seat: PAUSED });
    const signedOutAt = new Date(Date.now() - 60_000);
    await getPool().query('UPDATE users SET sessions_revoked_at = $2 WHERE id = $1', [person.id, signedOutAt]);
    expect((await resend(seat.id)).statusCode).toBe(200);
    const { rows } = await getPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [person.id]);
    expect(rows[0].sessions_revoked_at).toEqual(signedOutAt);
  });

  it('leaves the sign-ins of somebody working elsewhere alone', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 2 });
    await insertPhoneSeat(person, other.id, { invite: false });
    expect((await invite({ phone: person.phone_e164 })).statusCode).toBe(201);
    expect((await request(phoneToken(person.phone_e164, undefined, HOURS(2)), 'GET', '/auth/me')).statusCode).toBe(200);
  });
});

describe('POST /invites/resend for a number', () => {
  it('answers a new link, ends the old one and turns a paused seat back on', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 61 });
    const seat = await insertPhoneSeat(person, tenant.id, { seat: PAUSED });

    const res = await resend(seat.id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ channel: 'phone', sign_in_url: expect.stringMatching(/^https:\/\/console\.test\/agency\/join\//) });
    expect(await lookup(linkToken(res))).toMatchObject({ status: 'pending' });
    expect(await lookup(seat.token!)).toMatchObject({ status: 'revoked' });
    expect((await seatById(seat.id)).status).toBe('active');
    expect(await auditRows('user.invite_sent')).toEqual([expect.objectContaining({
      details: expect.objectContaining({ channel: 'phone', phone_last4: person.phone_e164.slice(-4), resend: true }),
    })]);
  });

  it('for a seat that another account\'s invitation covers, stands for that one: both seats open (AX10)', async () => {
    const res = await invite({
      phone: '9876500042', accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }],
    });
    expect(res.statusCode, res.body).toBe(201);
    const { rows } = await getPool().query<{ id: string; account_id: string }>('SELECT id, account_id FROM memberships WHERE account_id IS NOT NULL AND role = $1', ['agent']);
    await getPool().query(`UPDATE membership_invites SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day'`);

    const again = await resend(rows.find((m) => m.account_id === south.id)!.id);
    expect(again.statusCode, again.body).toBe(200);
    expect(await lookup(linkToken(res))).toMatchObject({ status: 'revoked' });

    const signedIn = await accept(phoneToken('+919876500042'));
    expect(signedIn.json().memberships).toHaveLength(2);
  });

  it('a seat turned back on by an access save is no longer paused, and its old link stays dead', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 61 });
    const seat = await insertPhoneSeat(person, tenant.id, { accountId: north.id, seat: PAUSED });
    await insertPhoneSeat(person, tenant.id, { accountId: south.id, invite: false });
    const res = await request(emailToken(admin), 'PUT', `/users/${person.id}/access`, {
      tenantId: tenant.id,
      payload: { scope: 'accounts', accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await seatById(seat.id)).toMatchObject({ status: 'active', paused_at: null, resumed_at: expect.any(Date) });
    expect(await lookup(seat.token!)).toMatchObject({ status: 'revoked' });
  });

  it('a new invitation gives a removed seat back, its old link dead, and starts the pause clock of a new one', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 40 });
    const removed = await insertPhoneSeat(person, tenant.id, { accountId: north.id, seat: { status: 'revoked' } });
    const accounts = [{ account_id: south.id, role: 'agent' }, { account_id: north.id, role: 'agent' }];
    expect((await invite({ phone: person.phone_e164, accounts })).statusCode).toBe(201);
    expect(await lookup(removed.token!)).toMatchObject({ status: 'revoked' });
    const { rows } = await getPool().query('SELECT resumed_at FROM memberships WHERE user_id = $1', [person.id]);
    expect(rows).toEqual([{ resumed_at: expect.any(Date) }, { resumed_at: expect.any(Date) }]);
  });

  describe('for somebody with several seats (MN13)', () => {
    const resumedSeats = async () => (await auditRows('user.access_resumed')).map((r) => r.details['membership_id']).sort();

    it('turns every paused seat here back on, each one audited, and no seat inactive for another reason', async () => {
      const person = await insertPhonePerson({ provedDaysAgo: 100 });
      const asked = await insertPhoneSeat(person, tenant.id, { accountId: south.id, seat: PAUSED });
      // Came with the same invitation, and one that did not.
      const together = await insertPhoneSeat(person, tenant.id, { accountId: north.id, inviteId: asked.inviteId, seat: PAUSED });
      const apart = await insertPhoneSeat(person, tenant.id, { invite: false, seat: PAUSED });
      const east = await insertAccount({ tenant_id: tenant.id, name: 'East', slug: 'east' }) as { id: string };
      const inactive = await insertPhoneSeat(person, tenant.id, { accountId: east.id, invite: false, seat: { status: 'inactive' } });
      const elsewhere = await insertPhoneSeat(person, other.id, { invite: false, seat: PAUSED });

      expect((await resend(asked.id)).statusCode).toBe(200);

      const on = [asked, together, apart].map((s) => s.id);
      for (const id of on) {
        expect(await seatById(id)).toMatchObject({ status: 'active', paused_at: null, resumed_at: expect.any(Date) });
      }
      expect((await seatById(inactive.id)).status).toBe('inactive');
      expect((await seatById(elsewhere.id)).status).toBe('inactive');
      expect(await resumedSeats()).toEqual([...on].sort());
      expect((await auditRows('user.access_resumed'))[0]).toMatchObject({ user_id: admin.id, resource_id: person.id });
      expect((await accept(phoneToken(person.phone_e164))).json().memberships).toHaveLength(3);
    });

    it('by an account-scoped supervisor, turns on their own account\'s only, even when one invitation gave both', async () => {
      const supervisor = await staff(tenant.id, 'account_admin', south.id);
      const person = await insertPhonePerson({ provedDaysAgo: 100 });
      const own = await insertPhoneSeat(person, tenant.id, { accountId: south.id, seat: PAUSED });
      const theirs = await insertPhoneSeat(person, tenant.id, { accountId: north.id, inviteId: own.inviteId, seat: PAUSED });

      expect((await resend(own.id, supervisor)).statusCode).toBe(200);

      expect((await seatById(own.id)).status).toBe('active');
      expect((await seatById(theirs.id)).status).toBe('inactive');
      expect(await resumedSeats()).toEqual([own.id]);
    });

    it('for an active seat, leaves a paused one paused', async () => {
      const person = await insertPhonePerson({ provedDaysAgo: 100 });
      const active = await insertPhoneSeat(person, tenant.id, { accountId: south.id, seat: { resumed_at: daysAgo(1) } });
      const paused = await insertPhoneSeat(person, tenant.id, { accountId: north.id, inviteId: active.inviteId, seat: PAUSED });
      expect((await resend(active.id)).statusCode).toBe(200);
      expect((await seatById(active.id)).status).toBe('active');
      expect((await seatById(paused.id)).status).toBe('inactive');
      expect(await resumedSeats()).toEqual([]);
    });
  });

  describe('for seats past the pause period that the hourly job has not paused yet (MN12, MN13)', () => {
    const seatsIn = async (rows: 'user.access_paused' | 'user.access_resumed') =>
      (await auditRows(rows)).map((r) => r.details['membership_id']).sort();
    let person: Awaited<ReturnType<typeof insertPhonePerson>>;
    let inSouth: { id: string };
    let inNorth: { id: string };
    beforeEach(async () => {
      person = await insertPhonePerson({ provedDaysAgo: 100 });
      inSouth = await insertPhoneSeat(person, tenant.id, { accountId: south.id, invite: { claimed_at: daysAgo(100) } });
      inNorth = await insertPhoneSeat(person, tenant.id, { accountId: north.id, invite: false });
    });

    it('a new link turns them all back on, and they hold the number once it runs out', async () => {
      expect((await resend(inSouth.id)).statusCode).toBe(200);

      const both = [inSouth.id, inNorth.id].sort();
      expect(await seatsIn('user.access_paused')).toEqual(both);
      expect(await seatsIn('user.access_resumed')).toEqual(both);
      for (const id of both) expect(await seatById(id)).toMatchObject({ status: 'active', resumed_at: expect.any(Date) });
      await runOutInvitations();
      expect((await invite({ phone: person.phone_e164 }, otherAdmin, other.id)).json().user.id).toBe(person.id);
    });

    it.each([
      ['a new link', () => resend(inSouth.id)],
      ['a new invitation', () => invite({ phone: person.phone_e164, account_id: south.id })],
    ])('%s takes access away at once where it does not turn it back on', async (_what, send) => {
      const elsewhere = await insertPhoneSeat(person, other.id, { invite: false });
      const theirs = () => request(phoneToken(person.phone_e164), 'GET', '/accounts/mine', { tenantId: other.id });
      expect((await theirs()).statusCode).toBe(200);
      expect((await send()).statusCode).toBeLessThan(300);
      expect((await seatById(elsewhere.id)).status).toBe('inactive');
      expect((await theirs()).statusCode).toBe(403);
    });

    it('a new invitation turns on the seat it names, instead of refusing somebody already on the team', async () => {
      const res = await invite({ phone: person.phone_e164, account_id: south.id });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ access_resumed: true, membership: { id: inSouth.id, status: 'active' } });
      expect((await seatById(inNorth.id)).status).toBe('inactive');
      expect(await seatsIn('user.access_resumed')).toEqual([inSouth.id]);
    });

    it('a refused invitation pauses nothing', async () => {
      await getPool().query('UPDATE memberships SET resumed_at = now() WHERE id = $1', [inNorth.id]);
      const accounts = [{ account_id: south.id, role: 'agent' }, { account_id: north.id, role: 'agent' }];
      expect((await invite({ phone: person.phone_e164, accounts })).json()).toMatchObject({ code: 'phone_already_member' });
      expect((await seatById(inSouth.id)).status).toBe('active');
      expect(await seatsIn('user.access_paused')).toEqual([]);
    });
  });

  it('leaves alone an invitation that is another seat\'s own', async () => {
    const person = await insertPhonePerson();
    const first = await insertPhoneSeat(person, tenant.id, { accountId: north.id });
    const second = await insertPhoneSeat(person, tenant.id, { accountId: south.id });
    expect((await resend(second.id)).statusCode).toBe(200);
    expect(await lookup(first.token!)).toMatchObject({ status: 'pending' });
  });

  it('is not for an account-scoped supervisor of another account', async () => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id, { accountId: south.id });
    const supervisor = await staff(tenant.id, 'account_admin', north.id);
    expect((await resend(seat.id, supervisor)).statusCode).toBe(404);
  });
});

describe('agents only, on every path that gives a role (MN3)', () => {
  let person: Awaited<ReturnType<typeof insertPhonePerson>>;
  let seat: { id: string };
  beforeEach(async () => {
    person = await insertPhonePerson({ provedDaysAgo: 1 });
    seat = await insertPhoneSeat(person, tenant.id, { accountId: north.id, invite: false });
  });

  async function expectRefused(res: Awaited<ReturnType<typeof invite>>): Promise<void> {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'email_required', message: expect.stringContaining('they can only be an agent') });
    expect(await seatById(seat.id)).toMatchObject({ role: 'agent', status: 'active' });
  }

  it.each(['viewer', 'operator', 'account_admin'])('PUT /users/:id/role to %s', async (role) => {
    await expectRefused(await request(emailToken(admin), 'PUT', `/users/${person.id}/role`, {
      tenantId: tenant.id, payload: { role, account_id: north.id },
    }));
  });

  it('PUT /users/:id/access, for the seat they have and for a new one', async () => {
    for (const seats of [
      [{ account_id: north.id, role: 'viewer' }],
      [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'viewer' }],
    ]) {
      await expectRefused(await request(emailToken(admin), 'PUT', `/users/${person.id}/access`, {
        tenantId: tenant.id, payload: { scope: 'accounts', accounts: seats },
      }));
    }
    const agentSeats = await request(emailToken(admin), 'PUT', `/users/${person.id}/access`, {
      tenantId: tenant.id,
      payload: { scope: 'accounts', accounts: [{ account_id: north.id, role: 'agent' }, { account_id: south.id, role: 'agent' }] },
    });
    expect(agentSeats.statusCode, agentSeats.body).toBe(200);
  });

  it('the super admin\'s role change', async () => {
    const id = randomUUID();
    await getPool().query(
      `INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, 'root@platform.test', 'x', 'Root', 'active')`, [id]);
    const token = signTestSuperAdminToken({ sub: id, email: 'root@platform.test' }, SUPER_ADMIN_SECRET);
    await expectRefused(await request(token, 'PUT', `/super-admin/tenants/${tenant.id}/memberships/${seat.id}/role`, {
      payload: { role: 'tenant_admin' },
    }));
  });

  it('a person with an email address is promoted as before', async () => {
    const colleague = await staff(tenant.id, 'agent', north.id);
    const res = await request(emailToken(admin), 'PUT', `/users/${colleague.id}/role`, {
      tenantId: tenant.id, payload: { role: 'viewer', account_id: north.id },
    });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe('POST /users/:id/resume (MN13)', () => {
  it('turns every paused seat here back on for a full period, and says who did it', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const seats = [
      await insertPhoneSeat(person, tenant.id, { accountId: north.id, invite: false, seat: PAUSED }),
      await insertPhoneSeat(person, tenant.id, { accountId: south.id, invite: false, seat: PAUSED }),
    ];
    const elsewhere = await insertPhoneSeat(person, other.id, { invite: false, seat: PAUSED });

    const res = await resume(person.id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ resumed: 2 });
    for (const seat of seats) {
      expect(await seatById(seat.id)).toMatchObject({ status: 'active', paused_at: null, resumed_at: expect.any(Date) });
    }
    expect((await seatById(elsewhere.id)).status).toBe('inactive');
    const audit = await auditRows('user.access_resumed');
    expect(audit.map((r) => r.details['membership_id']).sort()).toEqual(seats.map((s) => s.id).sort());
    expect(audit[0]).toMatchObject({ user_id: admin.id, resource_id: person.id });

    expect((await accept(phoneToken(person.phone_e164))).json().memberships).toHaveLength(2);
    expect((await resume(person.id)).statusCode).toBe(404);
  });

  it('is limited to an account-scoped supervisor\'s own account', async () => {
    const supervisor = await staff(tenant.id, 'account_admin', north.id);
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const theirs = await insertPhoneSeat(person, tenant.id, { accountId: south.id, invite: false, seat: PAUSED });
    expect((await resume(person.id, supervisor)).statusCode).toBe(404);

    const own = await insertPhoneSeat(person, tenant.id, { accountId: north.id, invite: false, seat: PAUSED });
    expect((await resume(person.id, supervisor)).json()).toEqual({ resumed: 1 });
    expect((await seatById(own.id)).status).toBe('active');
    expect((await seatById(theirs.id)).status).toBe('inactive');
  });

  it('refuses an agent, another organisation, an unknown person and one who is not paused', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false, seat: PAUSED });
    const agent = await staff(tenant.id, 'agent');
    const active = await staff(tenant.id, 'agent');
    expect((await resume(person.id, agent)).statusCode).toBe(403);
    expect((await resume(person.id, otherAdmin, other.id)).statusCode).toBe(404);
    expect((await resume(randomUUID())).statusCode).toBe(404);
    expect((await resume('not-an-id')).statusCode).toBe(404);
    expect((await resume(active.id)).statusCode).toBe(404);
    expect((await seatById(seat.id)).status).toBe('inactive');
  });

  it('does not touch a seat that is inactive for another reason', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 1 });
    await insertPhoneSeat(person, tenant.id, { invite: false, seat: { status: 'inactive' } });
    expect((await resume(person.id)).statusCode).toBe(404);
  });

  it('is refused 423 while the organisation is on hold', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 100 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false, seat: PAUSED });
    expect((await whileOnHold(tenant.id, () => resume(person.id))).statusCode).toBe(423);
    expect((await seatById(seat.id)).status).toBe('inactive');
  });
});

describe('a number somebody else already has (MN19)', () => {
  const PHOTO = 'https://photos.test/priya.png';
  let person: Awaited<ReturnType<typeof insertPhonePerson>>;

  /** Works at the other organisation, which calls them Priya Nair. */
  beforeEach(async () => {
    person = await insertPhonePerson({ provedDaysAgo: 1, name: 'Priya Nair' });
    await getPool().query('UPDATE users SET avatar_url = $2 WHERE id = $1', [person.id, PHOTO]);
    await insertPhoneSeat(person, other.id, { invite: false });
  });

  const members = async (by = admin, tenantId = tenant.id) =>
    request(emailToken(by), 'GET', `/tenants/${tenantId}/members`, { tenantId });

  /** What each read an organisation has calls the person, one entry per seat or row. */
  const namesIn = async (tenantId: string, accountId: string, by: Email) => {
    const listed = ((await members(by, tenantId)).json().members as Array<{ user: { id: string; display_name: string } }>)
      .filter((m) => m.user.id === person.id).map((m) => m.user.display_name);
    const staffing = (await agencyCallSettingsRepository.listMembersWithStaffing(tenantId, accountId, []))
      .filter((m) => m.user_id === person.id).map((m) => m.name);
    return new Set([
      ...listed, ...staffing,
      (await userRepository.findDisplayNamesInTenant([person.id], tenantId)).get(person.id),
      ...(await userRepository.findIdentitiesInTenant([person.id], tenantId)).map((i) => i.display_name),
    ]);
  };

  it('is called what the supervisor typed, everywhere, until they accept', async () => {
    const res = await invite({ phone: person.phone_e164, name: 'R. Kumar', account_id: north.id });
    expect(res.statusCode).toBe(201);
    expect(res.json().user).toMatchObject({ id: person.id, display_name: 'R. Kumar' });

    // A second seat, or a second try at the first, keeps the name the team already sees.
    const second = await invite({ phone: person.phone_e164, name: 'Someone', account_id: south.id });
    expect(second.json().user.display_name).toBe('R. Kumar');
    const again = await invite({ phone: person.phone_e164, name: 'Someone', account_id: north.id });
    expect(again.json().message).toContain('already on your team, as R. Kumar.');

    const viewer = await staff(tenant.id, 'viewer');
    const lists = [await members(), await members(viewer)];
    for (const answer of [res, second, again, ...lists]) {
      expect(answer.body).not.toContain('Priya');
      expect(answer.body).not.toContain(PHOTO);
    }
    expect(await namesIn(tenant.id, north.id, admin)).toEqual(new Set(['R. Kumar']));

    // Signing in for their own organisation accepts nothing.
    expect((await accept(phoneToken(person.phone_e164))).statusCode).toBe(200);
    expect(await namesIn(tenant.id, north.id, admin)).toEqual(new Set(['R. Kumar']));
    const home = await insertAccount({ tenant_id: other.id }) as { id: string };
    expect(await namesIn(other.id, home.id, otherAdmin)).toEqual(new Set(['Priya Nair']));

    const claimed = await app.inject({
      method: 'POST', url: `/invites/${linkToken(second)}/claim`, payload: { id_token: phoneToken(person.phone_e164) },
    });
    expect(claimed.statusCode).toBe(200);
    expect(await namesIn(tenant.id, north.id, admin)).toEqual(new Set(['Priya Nair']));
    expect((await members()).body).toContain(PHOTO);
  });

  it('keeps the typed name on a seat an access save adds, and on a paused one turned back on', async () => {
    await invite({ phone: person.phone_e164, name: 'R. Kumar', account_id: north.id });
    const saved = await request(emailToken(admin), 'PUT', `/users/${person.id}/access`, {
      tenantId: tenant.id,
      payload: { scope: 'accounts', accounts: [north.id, south.id].map((id) => ({ account_id: id, role: 'agent' })) },
    });
    expect(saved.statusCode).toBe(200);
    expect(await namesIn(tenant.id, south.id, admin)).toEqual(new Set(['R. Kumar']));

    await getPool().query(`UPDATE memberships SET status = 'inactive', paused_at = now() WHERE user_id = $1 AND tenant_id = $2`, [person.id, tenant.id]);
    const back = await invite({ phone: person.phone_e164, name: 'Someone', account_id: north.id });
    expect(back.json()).toMatchObject({ access_resumed: true, user: { display_name: 'R. Kumar' } });
  });

  it('takes the new name for somebody removed before they accepted, and their own for one who had', async () => {
    const remove = () => request(emailToken(admin), 'DELETE', `/users/${person.id}/membership`, { tenantId: tenant.id });
    await invite({ phone: person.phone_e164, name: 'R. Kumar' });
    expect((await remove()).statusCode).toBeLessThan(300);
    const second = await invite({ phone: person.phone_e164, name: 'Ravi K' });
    expect(second.json().user.display_name).toBe('Ravi K');
    expect(await namesIn(tenant.id, north.id, admin)).toEqual(new Set(['Ravi K']));

    await app.inject({
      method: 'POST', url: `/invites/${linkToken(second)}/claim`, payload: { id_token: phoneToken(person.phone_e164) },
    });
    expect((await remove()).statusCode).toBeLessThan(300);
    expect((await invite({ phone: person.phone_e164, name: 'Someone' })).json().user.display_name).toBe('Priya Nair');
  });

  it('holds for a number that is only invited elsewhere, until its first sign-in accepts both', async () => {
    const phone = newNumber();
    await invite({ phone, name: 'Asha Rao' }, otherAdmin, other.id);
    const mine = await invite({ phone, name: 'A. Rao' });
    expect(mine.json().user.display_name).toBe('A. Rao');
    expect((await members()).body).not.toContain('Asha Rao');
    expect((await accept(phoneToken(phone))).statusCode).toBe(200);
    expect((await members()).body).toContain('Asha Rao');
  });
});

describe('GET /tenants/:id/members', () => {
  it('gives the number, and a paused seat only when asked for', async () => {
    const working = await insertPhonePerson({ provedDaysAgo: 1 });
    const paused = await insertPhonePerson({ provedDaysAgo: 61 });
    await insertPhoneSeat(working, tenant.id, { invite: false });
    await insertPhoneSeat(paused, tenant.id, { invite: false, seat: PAUSED });
    const members = async (query = '') =>
      (await request(emailToken(admin), 'GET', `/tenants/${tenant.id}/members${query}`, { tenantId: tenant.id }))
        .json().members as Array<Record<string, unknown> & { user: { id: string } }>;

    const plain = await members();
    expect(plain.map((m) => m.user.id).sort()).toEqual([admin.id, working.id].sort());
    expect(plain.find((m) => m.user.id === working.id)!.user).toEqual({
      id: working.id, email: null, phone_e164: working.phone_e164, display_name: 'Ravi Kumar', avatar_url: null,
    });
    for (const m of plain) {
      expect(m).not.toHaveProperty('paused_at');
      expect(m).not.toHaveProperty('resumed_at');
      expect(m).not.toHaveProperty('phone_invite_id');
      expect(m).not.toHaveProperty('invited_name');
    }

    const all = await members('?include=paused');
    expect(all).toHaveLength(3);
    expect(all.find((m) => m.user.id === paused.id)).toMatchObject({ status: 'inactive', paused_at: expect.any(String) });
  });

  it('gives somebody who does not manage the team no number, only what to call the person (MN11)', async () => {
    const viewer = await staff(tenant.id, 'viewer');
    const named = await insertPhonePerson({ provedDaysAgo: 1 });
    const nameless = await insertPhonePerson({ provedDaysAgo: 1, name: '' });
    for (const p of [named, nameless]) await insertPhoneSeat(p, tenant.id, { invite: false });
    const res = await request(emailToken(viewer), 'GET', `/tenants/${tenant.id}/members`, { tenantId: tenant.id });
    const users = (res.json().members as Array<{ user: { id: string } }>).map((m) => m.user);
    expect(users.find((u) => u.id === named.id)).toMatchObject({ phone_e164: null, display_name: 'Ravi Kumar' });
    expect(users.find((u) => u.id === nameless.id))
      .toMatchObject({ phone_e164: null, display_name: `Mobile ending ${nameless.phone_e164.slice(-4)}` });
    for (const p of [named, nameless]) expect(res.body).not.toContain(p.phone_e164);
  });
});
