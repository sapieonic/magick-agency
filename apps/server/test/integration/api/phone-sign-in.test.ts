import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import type { FastifyInstance } from 'fastify';

/**
 * Signing in with a mobile number (docs/mobile-number-sign-in.md MN4–MN6, MN12, MN14, MN17, MN18) through the
 * REAL middleware chain on real Postgres and Redis, with only the Firebase check stubbed:
 *
 *  - `POST /auth/session`: who may accept, what accepting opens and what it pauses, concurrent accepts;
 *  - `POST /invites/:token/claim`: the link is a shortcut, the number is the key;
 *  - the pause: the job, a sign-in after a long gap, the two at once, the caches it clears.
 *
 * Mutation-checked: MN4 (accepting a linked number), MN6 (opening a seat whose invitation expired),
 * MN12 (recording the proof before the pause), MN18 (the way of signing in, the hour, the older sign-ins).
 */

vi.mock('../../../src/auth/firebase.js', async () => ({
  initFirebase: vi.fn(async () => {}),
  verifyIdToken: (await import('../../helpers/phone-people.js')).decodeTestToken,
}));

import { initDbPool, closePool, getPool } from '@magick-agency/db';
import { TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertAccount, insertMembership, insertMembershipInvite, insertTenant, insertUser } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { TEST_REDIS_URL, closeTestRedis, flushTestRedis } from '../../helpers/test-redis.js';
import {
  auditRows, daysAgo, decodeTestToken, emailToken, encodeTestToken, insertPhonePerson, insertPhoneSeat, newNumber, nowSeconds,
  phoneToken, requester, seatById, userById, whileOnHold,
} from '../../helpers/phone-people.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { claimByNumber, refreshPhoneSignIn } from '../../../src/auth/phone-sign-in.js';
import { pauseUnusedSeats } from '../../../src/auth/seat-pause.js';
import { phoneIdentityRepository } from '../../../src/db/repositories/phone-identity.repository.js';
import { mintInviteToken } from '../../../src/notifications/invite-token.js';

let app: FastifyInstance;
let redis: Redis;
let tenant: { id: string; name: string };
let other: { id: string; name: string };
let request: ReturnType<typeof requester>;

beforeAll(async () => {
  const pool = initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 10 });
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
  tenant = await insertTenant({ name: 'Acme Collections' }) as typeof tenant;
  other = await insertTenant({ name: 'Beta Sales' }) as typeof other;
});

afterAll(async () => {
  await app.close();
  await redis.quit();
  await closeTestRedis();
  await closePool();
});

const signIn = (token: string, extra: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/auth/session', payload: { id_token: token, ...extra } });
const accept = (token: string) => signIn(token, { accept_invitations: true });
const claim = (link: string, token: string) =>
  app.inject({ method: 'POST', url: `/invites/${link}/claim`, payload: { id_token: token } });

async function openInvites(userId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM membership_invites i JOIN memberships m ON m.id = i.membership_id
      WHERE m.user_id = $1 AND i.claimed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`, [userId]);
  return rows[0]!.n;
}

/** Nothing about the person moved: still never signed in, the invitation still open. */
async function expectUntouched(person: { id: string }): Promise<void> {
  expect(await userById(person.id)).toMatchObject({ firebase_uid: expect.stringMatching(/^pending_/), phone_verified_at: null });
  expect(await openInvites(person.id)).toBe(1);
}

describe('POST /auth/session with a number nobody has signed in with (MN6)', () => {
  it('answers no_membership for a number never invited', async () => {
    const res = await signIn(phoneToken(newNumber()));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'no_membership' });
  });

  it('asks first, newest invitation first, and writes nothing', async () => {
    const inviter = await insertUser({ display_name: 'Priya Sharma' });
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id, { invite: { created_at: daysAgo(2) } });
    await insertPhoneSeat(person, other.id, { invite: { created_at: daysAgo(1), invited_by: inviter.id as string } });

    const res = await signIn(phoneToken(person.phone_e164));

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      error: 'Forbidden',
      code: 'invite_pending',
      message: 'You have been invited to join. Accept the invitation to continue.',
      invitations: [
        { tenant_name: 'Beta Sales', inviter_name: 'Priya Sharma', role: 'agent' },
        { tenant_name: 'Acme Collections', inviter_name: null, role: 'agent' },
      ],
    });
    expect((await userById(person.id)).firebase_uid).toMatch(/^pending_/);
    expect(await openInvites(person.id)).toBe(2);
  });

  it('opens every invited seat on accept, records the proof and one audit row each, with four digits only', async () => {
    const person = await insertPhonePerson();
    const first = await insertPhoneSeat(person, tenant.id);
    const second = await insertPhoneSeat(person, other.id);

    const res = await accept(phoneToken(person.phone_e164));

    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.memberships.map((m: { id: string }) => m.id).sort()).toEqual([first.id, second.id].sort());
    expect(body.user).toMatchObject({ id: person.id, email: null, phone_e164: person.phone_e164 });
    expect(body.user).not.toHaveProperty('phone_verified_at');
    expect(body.user).not.toHaveProperty('phone_released_at');
    expect(body).not.toHaveProperty('access_paused');

    const row = await userById(person.id);
    expect(row.firebase_uid).toBe(`fb-phone-${person.phone_e164}`);
    expect(row.phone_verified_at!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(await openInvites(person.id)).toBe(0);

    const audit = await auditRows('user.invite_claimed');
    expect(audit.map((r) => r.tenant_id).sort()).toEqual([tenant.id, other.id].sort());
    for (const r of audit) {
      expect(r).toMatchObject({ user_id: person.id, details: { channel: 'phone', phone_last4: person.phone_e164.slice(-4) } });
      expect(JSON.stringify(r)).not.toContain(person.phone_e164.slice(1));
    }
  });

  it('never writes the email address a phone sign-in carries, which would lift the agents-only rule (MN3)', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const res = await accept(phoneToken(person.phone_e164, 'fb-both', { email: 'linked@example.com', email_verified: true }));
    expect(res.statusCode, res.body).toBe(200);
    expect((await userById(person.id)).email).toBeNull();
  });

  it('pauses the seat whose own invitation has expired, and opens the other (two organisations, one number)', async () => {
    const person = await insertPhonePerson();
    const stale = await insertPhoneSeat(person, tenant.id, { invite: { expires_at: daysAgo(1), created_at: daysAgo(8) } });
    const open = await insertPhoneSeat(person, other.id);

    const pending = await signIn(phoneToken(person.phone_e164));
    expect(pending.json().invitations.map((i: { tenant_name: string }) => i.tenant_name)).toEqual(['Beta Sales']);
    const res = await accept(phoneToken(person.phone_e164));

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().memberships.map((m: { id: string }) => m.id)).toEqual([open.id]);
    expect(await seatById(stale.id)).toMatchObject({ status: 'inactive', paused_at: expect.any(Date) });
    expect(await auditRows('user.access_paused')).toEqual([expect.objectContaining({
      tenant_id: tenant.id, actor_type: 'system', resource_id: person.id,
      details: { user_id: person.id, membership_id: stale.id, account_id: null, cause: 'not_invited' },
    })]);
  });

  it('opens every seat of one invitation to several accounts (AX10)', async () => {
    const north = await insertAccount({ tenant_id: tenant.id });
    const south = await insertAccount({ tenant_id: tenant.id });
    const person = await insertPhonePerson();
    const { inviteId } = await insertPhoneSeat(person, tenant.id, { accountId: north.id as string });
    await insertPhoneSeat(person, tenant.id, { accountId: south.id as string, inviteId });

    const res = await accept(phoneToken(person.phone_e164));
    expect(res.json().memberships).toHaveLength(2);
  });

  it('pauses every seat of the same organisation whose own invitation has expired (MN6)', async () => {
    const [north, south, east, west] = await Promise.all([1, 2, 3, 4].map(() => insertAccount({ tenant_id: tenant.id })));
    const person = await insertPhonePerson();
    const open = await insertPhoneSeat(person, tenant.id, { accountId: north!.id as string });
    const lapsed = await insertPhoneSeat(person, tenant.id, {
      accountId: south!.id as string, invite: { expires_at: daysAgo(1), created_at: daysAgo(8) },
    });
    // Given with it, so no invitation names this seat.
    const lapsedToo = await insertPhoneSeat(person, tenant.id, { accountId: east!.id as string, inviteId: lapsed.inviteId });
    const neverInvited = await insertPhoneSeat(person, tenant.id, { accountId: west!.id as string, invite: false });

    const res = await accept(phoneToken(person.phone_e164));

    expect(res.json().memberships.map((m: { id: string }) => m.id)).toEqual([open.id]);
    for (const seat of [lapsed, lapsedToo, neverInvited]) expect((await seatById(seat.id)).status).toBe('inactive');
  });

  it('takes no name and no picture from the Firebase account: they may be a former holder\'s (MN18)', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const token = phoneToken(person.phone_e164, undefined, { name: 'Old Owner', picture: 'https://lh3.googleusercontent.com/a/old' });
    expect((await accept(token)).json().user).toMatchObject({ display_name: 'Ravi Kumar', avatar_url: null });
  });

  it('says the invitation expired when none is open, accepting or not', async () => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id, { invite: { expires_at: daysAgo(1), created_at: daysAgo(8) } });
    for (const res of [await signIn(phoneToken(person.phone_e164)), await accept(phoneToken(person.phone_e164))]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'invite_expired' });
    }
    expect((await userById(person.id)).firebase_uid).toMatch(/^pending_/);
    expect((await seatById(seat.id)).status).toBe('active');
  });

  it.each([
    ['an email sign-in with the number linked', (n: string) => encodeTestToken({ uid: 'fb-x', email: 'x@example.com', email_verified: true, phone_number: n, sign_in_provider: 'password' })],
    ['a Google sign-in with the number linked', (n: string) => encodeTestToken({ uid: 'fb-x', email: 'x@example.com', email_verified: true, phone_number: n, sign_in_provider: 'google.com' })],
    ['a token that does not say how the person signed in', (n: string) => encodeTestToken({ uid: 'fb-x', phone_number: n })],
  ])('gives nothing to %s (MN4)', async (_what, token) => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const res = await accept(token(person.phone_e164));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'no_membership' });
    await expectUntouched(person);
  });

  it('gives nothing to a number typed into the request (MN4)', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const res = await signIn(
      encodeTestToken({ uid: 'fb-x', email: 'x@example.com', email_verified: true, sign_in_provider: 'password' }),
      { phone_number: person.phone_e164, accept_invitations: true },
    );
    expect(res.json()).toMatchObject({ code: 'no_membership' });
    await expectUntouched(person);
  });

  it('refuses a sign-in older than the server allows', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const res = await accept(phoneToken(person.phone_e164, undefined, { auth_time: nowSeconds() - 31 * 24 * 3600 }));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'session_too_old' });
    await expectUntouched(person);
  });

  it('lets concurrent accepts, and a claim of the link among them, in once each: one claim, no 500', async () => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);
    const token = phoneToken(person.phone_e164);

    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => accept(token)),
      claim(seat.token!, token),
      ...Array.from({ length: 2 }, () => accept(token)),
    ]);

    // The claim may lose: its link was then used by an accept, and it says so.
    const [sessions, claims] = [results.filter((_, i) => i !== 5), [results[5]!]];
    expect(sessions.map((r) => r.statusCode)).toEqual(sessions.map(() => 200));
    expect([200, 409]).toContain(claims[0]!.statusCode);
    expect(await auditRows('user.invite_claimed')).toHaveLength(1);
    expect((await userById(person.id)).firebase_uid).toBe(`fb-phone-${person.phone_e164}`);
  });
});

describe('GET /invites/:token and its claim, for a number (MN4, MN5)', () => {
  it('shows the last four digits and never the number', async () => {
    const person = await insertPhonePerson();
    const { token } = await insertPhoneSeat(person, tenant.id);
    const res = await app.inject({ method: 'GET', url: `/invites/${token}` });
    expect(res.json()).toMatchObject({
      status: 'pending',
      invite: { email: null, phone_last4: person.phone_e164.slice(-4), tenant_name: 'Acme Collections', requires_matching_address: false },
    });
    expect(res.body).not.toContain(person.phone_e164.slice(3, -4));
  });

  it('opens nothing for a forwarded link and another number; the invited one still can', async () => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);

    const stranger = await claim(seat.token!, phoneToken(newNumber()));
    expect(stranger.statusCode).toBe(409);
    expect(stranger.json()).toMatchObject({ status: 'phone_required', phone_last4: person.phone_e164.slice(-4) });
    expect(stranger.body).not.toContain(person.phone_e164);
    await expectUntouched(person);

    const invited = await claim(seat.token!, phoneToken(person.phone_e164));
    expect(invited.statusCode, invited.body).toBe(200);
    expect(invited.json().memberships.map((m: { id: string }) => m.id)).toEqual([seat.id]);
  });

  it.each([['password'], ['google.com'], [undefined]])('refuses a %s sign-in that has the number linked', async (provider) => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);
    const res = await claim(seat.token!, encodeTestToken({
      uid: 'fb-x', email: 'x@example.com', email_verified: true, phone_number: person.phone_e164,
      ...(provider ? { sign_in_provider: provider } : {}),
    }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ status: 'phone_required' });
    await expectUntouched(person);
  });

  it('binds a person shared by several organisations, taking every open invitation and pausing the expired one', async () => {
    const third = await insertTenant();
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);
    const second = await insertPhoneSeat(person, other.id);
    const stale = await insertPhoneSeat(person, third.id as string, { invite: { expires_at: daysAgo(1), created_at: daysAgo(8) } });

    const res = await claim(seat.token!, phoneToken(person.phone_e164));

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().memberships.map((m: { id: string }) => m.id).sort()).toEqual([seat.id, second.id].sort());
    expect((await seatById(stale.id)).status).toBe('inactive');
  });

  it('refuses a Firebase account that is somebody else here, and writes nothing', async () => {
    const colleague = await insertUser();
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);
    const res = await claim(seat.token!, phoneToken(person.phone_e164, colleague.firebase_uid as string));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ status: 'identity_in_use' });
    await expectUntouched(person);
  });

  it('is refused 423 while the organisation is on hold', async () => {
    const person = await insertPhonePerson();
    const seat = await insertPhoneSeat(person, tenant.id);
    const res = await whileOnHold(tenant.id, () => claim(seat.token!, phoneToken(person.phone_e164)));
    expect(res.statusCode).toBe(423);
    await expectUntouched(person);
  });
});

describe('the pause (MN12)', () => {
  it('pauses BEFORE it records the proof: a first sign-in after a long gap opens nothing', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 61 });
    const seat = await insertPhoneSeat(person, tenant.id, { invite: false });

    const res = await signIn(phoneToken(person.phone_e164));

    expect(res.statusCode, res.body).toBe(200);
    // Not who the number belonged to: its new owner may be the one reading this.
    const paused = {
      memberships: [], access_paused: true, user: { phone_e164: person.phone_e164, display_name: null, avatar_url: null },
    };
    expect(res.json()).toMatchObject(paused);
    expect((await seatById(seat.id)).status).toBe('inactive');
    // Nor does it vouch for the number: its new owner may be the one signing in (MN14).
    expect((await userById(person.id)).phone_verified_at!.getTime()).toBeLessThan(daysAgo(60).getTime());

    const me = await request(phoneToken(person.phone_e164), 'GET', '/auth/me');
    expect(me.json()).toMatchObject(paused);
  });

  it('a sign-in and the job at once pause the seat once, whoever is first', async () => {
    const people = await Promise.all(Array.from({ length: 4 }, () => insertPhonePerson({ provedDaysAgo: 61 })));
    const seats = await Promise.all(people.map((p) => insertPhoneSeat(p, tenant.id, { invite: false })));

    const [, ...signIns] = await Promise.all([
      pauseUnusedSeats(60), ...people.map((p) => signIn(phoneToken(p.phone_e164))), pauseUnusedSeats(60),
    ]);

    for (const res of signIns.slice(0, people.length)) {
      expect((res as Awaited<ReturnType<typeof signIn>>).json()).toMatchObject({ memberships: [], access_paused: true });
    }
    for (const seat of seats) expect((await seatById(seat.id)).status).toBe('inactive');
    expect(await auditRows('user.access_paused')).toHaveLength(people.length);
  });

  it('counts from the later of the proof and the day the seat was turned back on, seat by seat', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 61 });
    const unused = await insertPhoneSeat(person, tenant.id, { invite: false });
    const resumed = await insertPhoneSeat(person, other.id, { invite: false, seat: { resumed_at: daysAgo(3) } });

    const res = await signIn(phoneToken(person.phone_e164));

    expect(res.json().memberships.map((m: { id: string }) => m.id)).toEqual([resumed.id]);
    expect((await seatById(unused.id)).status).toBe('inactive');
    expect((await userById(person.id)).phone_verified_at!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('the job pauses only unused phone-only people who have signed in, once, and names the system', async () => {
    const seatOf = async (person: Parameters<typeof insertPhoneSeat>[0]) =>
      (await insertPhoneSeat(person, tenant.id, { invite: false })).id;
    const unused = await insertPhonePerson({ provedDaysAgo: 61 });
    const unusedSeat = await seatOf(unused);
    const kept = [
      await seatOf(await insertPhonePerson({ provedDaysAgo: 59 })),
      // Never signed in, the seat given long ago: their invitation expires instead.
      (await insertPhoneSeat(await insertPhonePerson(), tenant.id, { invite: false, seat: { resumed_at: daysAgo(61) } })).id,
      (await insertMembership({
        user_id: (await insertUser({ phone_e164: newNumber(), phone_verified_at: daysAgo(300) })).id, tenant_id: tenant.id, role: 'viewer',
      })).id as string,
    ];

    expect(await pauseUnusedSeats(60)).toBe(1);
    expect(await pauseUnusedSeats(60)).toBe(0);

    expect(await seatById(unusedSeat)).toMatchObject({ status: 'inactive', paused_at: expect.any(Date) });
    for (const id of kept) expect((await seatById(id)).status).toBe('active');
    expect(await auditRows('user.access_paused')).toEqual([expect.objectContaining({
      actor_type: 'system', user_id: null, details: expect.objectContaining({ membership_id: unusedSeat, cause: 'unused' }),
    })]);
  });

  it('takes access away at once from somebody whose seat was cached', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 1 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const mine = () => request(phoneToken(person.phone_e164), 'GET', '/accounts/mine', { tenantId: tenant.id });
    expect((await mine()).statusCode).toBe(200);

    await getPool().query('UPDATE users SET phone_verified_at = $2 WHERE id = $1', [person.id, daysAgo(61)]);
    await pauseUnusedSeats(60);

    expect((await mine()).statusCode).toBe(403);
  });
});

describe('the proof (MN17)', () => {
  it('is never later than now, whatever the token says', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 5 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    await signIn(phoneToken(person.phone_e164, undefined, { auth_time: nowSeconds() + 86_400 }));
    expect((await userById(person.id)).phone_verified_at!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('writes nothing when the sign-in is already on record, as on every reload', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 5 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const token = phoneToken(person.phone_e164);
    const version = async () => (await getPool().query<{ xmin: string }>('SELECT xmin::text FROM users WHERE id = $1', [person.id])).rows[0]!.xmin;
    const before = await version();
    await signIn(token);
    const recorded = await version();
    expect(recorded).not.toBe(before);
    expect((await signIn(token)).statusCode).toBe(200);
    expect(await version()).toBe(recorded);
  });

  it('waits for no lock on the person when the sign-in is already on record', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 5 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const token = await decodeTestToken(phoneToken(person.phone_e164));
    await refreshPhoneSignIn((await userRepository.findById(person.id))!, token);
    const onRecord = (await userRepository.findById(person.id))!;
    await withTransaction(async (client) => {
      await phoneIdentityRepository.lockById(client, person.id);
      const waited = new Promise((resolve) => { setTimeout(resolve, 1000, 'waited'); });
      expect(await Promise.race([refreshPhoneSignIn(onRecord, token), waited])).toBe(true);
    }, { pool: getPool() });
  });

  it('is not recorded, nor the person signed in, when the number was released while they signed in (MN14)', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 5 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const read = await userRepository.findById(person.id);
    const token = await decodeTestToken(phoneToken(person.phone_e164));
    await phoneIdentityRepository.release(getPool(), read!);
    expect(await refreshPhoneSignIn(read!, token)).toBe(false);
    expect(await claimByNumber(token, person.phone_e164, person.id)).toEqual({ status: 'unknown' });
  });

  it('moves forward for the person\'s own number, to when they signed in rather than now', async () => {
    const person = await insertPhonePerson({ provedDaysAgo: 20 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const signedInAt = nowSeconds() - 5 * 24 * 3600;
    await signIn(phoneToken(person.phone_e164, undefined, { auth_time: signedInAt }));
    expect((await userById(person.id)).phone_verified_at!.getTime()).toBe(signedInAt * 1000);

    // An older token, used again later, does not move it back.
    await signIn(phoneToken(person.phone_e164, undefined, { auth_time: signedInAt - 3600 }));
    expect((await userById(person.id)).phone_verified_at!.getTime()).toBe(signedInAt * 1000);
  });

  it('follows the number to a new Firebase account, still pausing what went unused first', async () => {
    const recent = await insertPhonePerson({ provedDaysAgo: 5 });
    await insertPhoneSeat(recent, tenant.id, { invite: false });
    const res = await signIn(phoneToken(recent.phone_e164, 'fb-made-again'));
    expect(res.json().memberships).toHaveLength(1);
    expect((await userById(recent.id)).firebase_uid).toBe('fb-made-again');

    const gone = await insertPhonePerson({ provedDaysAgo: 61 });
    await insertPhoneSeat(gone, tenant.id, { invite: false });
    expect((await signIn(phoneToken(gone.phone_e164, 'fb-made-again-2'))).json())
      .toMatchObject({ memberships: [], access_paused: true });
  });

  it('leaves a person with an email address exactly as they were', async () => {
    const user = await insertUser() as { id: string; firebase_uid: string; email: string };
    await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });
    const res = await signIn(emailToken(user));
    expect(res.statusCode).toBe(200);
    expect(res.json().memberships).toHaveLength(1);
    expect(res.json()).not.toHaveProperty('access_paused');
    expect((await userById(user.id)).phone_verified_at).toBeNull();
  });
});

describe('a former holder of the number (MN18)', () => {
  const me = async (token: string) => (await request(token, 'GET', '/auth/me')).statusCode;

  it.each([
    ['a password linked to the same account', (uid: string, n: string) => encodeTestToken({ uid, phone_number: n, email: 'm@example.com', email_verified: true, sign_in_provider: 'password' })],
    ['a Google account linked to it', (uid: string, n: string) => encodeTestToken({ uid, phone_number: n, sign_in_provider: 'google.com' })],
    ['a code sent to another number', (uid: string, _n: string) => phoneToken(newNumber(), uid)],
  ])('is not let in by %s, at sign-in or on any request', async (_what, token) => {
    const person = await insertPhonePerson({ provedDaysAgo: 20 });
    await insertPhoneSeat(person, tenant.id, { invite: false });
    const before = (await userById(person.id)).phone_verified_at;
    // Their own sign-in works and caches the row the next one is judged on.
    expect(await me(phoneToken(person.phone_e164))).toBe(200);

    const theirs = token(person.firebase_uid, person.phone_e164);
    const res = await signIn(theirs);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: 'Unauthorized', code: 'phone_sign_in_required', message: 'Please sign in again with your mobile number.',
    });
    expect(await me(theirs)).toBe(401);
    expect((await userById(person.id)).phone_verified_at).toEqual(before);
  });

  it('cannot join with a code typed more than an hour ago, by either door, nor see who invited the number', async () => {
    const person = await insertPhonePerson();
    const { token: link } = await insertPhoneSeat(person, tenant.id);
    const old = phoneToken(person.phone_e164, undefined, { auth_time: nowSeconds() - 3700 });
    for (const res of [await signIn(old), await accept(old), await claim(link!, old)]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'session_too_old' });
      expect(res.json()).not.toHaveProperty('invitations');
    }
    await expectUntouched(person);
    const recent = phoneToken(person.phone_e164, undefined, { auth_time: nowSeconds() - 3000 });
    expect((await accept(recent)).statusCode).toBe(200);
  });

  it('is signed out when the new holder joins on the same Firebase account', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const earlier = phoneToken(person.phone_e164, undefined, { auth_time: nowSeconds() - 60 });
    const theirs = phoneToken(person.phone_e164);
    expect((await accept(theirs)).statusCode).toBe(200);
    expect(await me(theirs)).toBe(200);
    expect(await me(earlier)).toBe(401);
    expect((await signIn(earlier)).json()).toMatchObject({ code: 'session_revoked' });
  });

  it('does not lend the new holder an email account they linked to it', async () => {
    const formerHolder = await insertUser() as { id: string; firebase_uid: string; email: string };
    await insertMembership({ user_id: formerHolder.id, tenant_id: other.id, role: 'tenant_admin' });
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const token = phoneToken(person.phone_e164, undefined, { email: formerHolder.email, email_verified: true });
    expect((await accept(token)).json().user.id).toBe(person.id);
  });

  it('a sign-out recorded later is not moved back when a Firebase account is bound', async () => {
    const person = await insertPhonePerson();
    await insertPhoneSeat(person, tenant.id);
    const signedOutAt = new Date(Date.now() - 60_000);
    await getPool().query('UPDATE users SET sessions_revoked_at = $2 WHERE id = $1', [person.id, signedOutAt]);
    await withTransaction((client) => phoneIdentityRepository.endSignInsBefore(client, person.id, nowSeconds() - 600), { pool: getPool() });
    const { rows } = await getPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [person.id]);
    expect(rows[0].sessions_revoked_at).toEqual(signedOutAt);
  });

  it('an emailed invitation is not taken by a code, which would lift the agents-only rule and the pause (MN3, MN12)', async () => {
    const stub = await insertUser({ firebase_uid: 'pending_ag', email: 'ag@example.com' }) as { id: string };
    const seat = await insertMembership({ user_id: stub.id, tenant_id: tenant.id, role: 'agent' }) as { id: string };
    const { token, tokenHash } = await mintInviteToken();
    await insertMembershipInvite({ membership_id: seat.id, tenant_id: tenant.id, email: 'ag@example.com', token_hash: tokenHash });

    const res = await claim(token, phoneToken(newNumber()));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'email_sign_in_required' });
    expect((await userById(stub.id)).firebase_uid).toBe('pending_ag');
    expect((await claim(token, emailToken({ firebase_uid: 'fb-ag', email: 'ag@example.com' }))).statusCode).toBe(200);
  });

  it('a code never opens the account of somebody with a proved address', async () => {
    const boss = await insertUser() as { id: string; firebase_uid: string; email: string };
    await insertMembership({ user_id: boss.id, tenant_id: tenant.id, role: 'tenant_admin' });
    const byCode = phoneToken(newNumber(), boss.firebase_uid, { email: boss.email, email_verified: true });
    expect((await signIn(byCode)).statusCode).toBe(401);
    expect(await me(byCode)).toBe(401);
    expect((await signIn(emailToken(boss))).statusCode).toBe(200);
  });
});
