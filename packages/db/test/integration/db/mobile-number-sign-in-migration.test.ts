// Real Postgres: migrations/0128_mobile_number_sign_in.sql (docs/mobile-number-sign-in.md).
// globalSetup has applied every migration. Pins the constraints the rulings rely on (MN1–MN4), the
// lock timeouts, down then up with rows in place, and the SQL that names a person (MN7) against the
// domain's rule.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { personLabel } from '@magick-agency/domain/sign-in-number';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { personLabelSql, personOutsideNameSql } from '../../../src/utils/person-label.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

const pool = () => getTestPool();
const FILE = '0128_mobile_number_sign_in.sql';
const PHONE = '+919876544821';

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

function firstStatement(which: 'up' | 'down'): string {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const [up, down] = text.split(/^-- Down Migration/m);
  const part = which === 'up' ? up!.split(/^-- Up Migration/m)[1]! : down!;
  return part.replace(/--.*$/gm, '').split(';')[0]!.replace(/\s+/g, ' ').trim();
}

interface Person { email?: string | null; phone?: string | null; released?: boolean; name?: string | null }

async function insertUser({ email = null, phone = null, released = false, name = null }: Person): Promise<string> {
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO users (firebase_uid, email, phone_e164, phone_released_at, display_name)
     VALUES ('uid-' || gen_random_uuid(), $1, $2, CASE WHEN $3 THEN now() END, $4) RETURNING id`,
    [email, phone, released, name]);
  return rows[0]!.id;
}

async function insertSeat(userId: string): Promise<{ tenant: string; membership: string }> {
  const t = await pool().query<{ id: string }>(
    `INSERT INTO tenants (name, slug) VALUES ('T', 't-' || gen_random_uuid()) RETURNING id`);
  const m = await pool().query<{ id: string }>(
    `INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, 'agent') RETURNING id`, [userId, t.rows[0]!.id]);
  return { tenant: t.rows[0]!.id, membership: m.rows[0]!.id };
}

const insertInvite = (seat: { tenant: string; membership: string }, email: string | null, phone: string | null, role = 'agent') =>
  pool().query(
    `INSERT INTO membership_invites (membership_id, tenant_id, email, phone_e164, role, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5::membership_role, gen_random_uuid()::text, now() + interval '7 days')`,
    [seat.membership, seat.tenant, email, phone, role]);

describe('0128 — mobile number sign-in', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(firstStatement('up')).toBe("SET LOCAL lock_timeout = '10s'");
    expect(firstStatement('down')).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('holds a person by email address, by number, or by a released number, and refuses one with none', async () => {
    await insertUser({ email: 'a@example.test' });
    await insertUser({ phone: PHONE });
    await insertUser({ released: true });
    await expect(insertUser({})).rejects.toMatchObject({ constraint: 'users_identity_chk' });
  });

  it('one number is one person (MN1); any number of people have none', async () => {
    await insertUser({ phone: PHONE });
    await expect(insertUser({ phone: PHONE })).rejects.toMatchObject({ code: '23505', constraint: 'uq_users_phone_e164' });
    await insertUser({ email: 'a@example.test' });
    await insertUser({ email: 'b@example.test' });
  });

  it.each(['9876544821', '+0987654482', '0000000000', '+91 98765 44821', ''])('refuses %j as a number', async (phone) => {
    await expect(insertUser({ phone })).rejects.toMatchObject({ constraint: 'users_phone_e164_chk' });
  });

  it('an invitation has exactly one of an email address and a number (MN4)', async () => {
    const seat = await insertSeat(await insertUser({ phone: PHONE }));
    await expect(insertInvite(seat, 'a@example.test', PHONE)).rejects.toMatchObject({ constraint: 'membership_invites_address_chk' });
    await expect(insertInvite(seat, null, null)).rejects.toMatchObject({ constraint: 'membership_invites_address_chk' });
    await insertInvite(seat, null, PHONE);
  });

  it('an invitation to a number is for an agent (MN3)', async () => {
    const seat = await insertSeat(await insertUser({ phone: PHONE }));
    for (const role of ['viewer', 'operator', 'account_admin', 'tenant_admin', 'tenant_owner']) {
      await expect(insertInvite(seat, null, PHONE, role)).rejects.toMatchObject({ constraint: 'membership_invites_phone_agent_chk' });
    }
  });

  it('down keeps people and email invitations, drops invitations to numbers; up runs again', async () => {
    const withEmail = await insertUser({ email: 'a@example.test' });
    const withPhone = await insertUser({ phone: PHONE });
    await insertInvite(await insertSeat(withEmail), 'a@example.test', null);
    const seat = await insertSeat(withPhone);
    await insertInvite(seat, null, PHONE);
    await pool().query('UPDATE memberships m SET phone_invite_id = i.id FROM membership_invites i WHERE i.membership_id = m.id AND m.id = $1', [seat.membership]);
    await migrate('down', stepsDownTo(FILE));
    try {
      const users = await pool().query('SELECT id, email FROM users ORDER BY created_at, id');
      expect(users.rows).toEqual(expect.arrayContaining([
        { id: withEmail, email: 'a@example.test' },
        { id: withPhone, email: `${withPhone}@phone-only.invalid` },
      ]));
      expect((await pool().query('SELECT email FROM membership_invites')).rows).toEqual([{ email: 'a@example.test' }]);
      await expect(pool().query(`INSERT INTO users (firebase_uid, email) VALUES ('x', NULL)`)).rejects.toMatchObject({ code: '23502' });
    } finally {
      await migrate('up');
    }
    await insertUser({ phone: '+919876544822' });
    expect((await pool().query('SELECT phone_invite_id FROM memberships WHERE id = $1', [seat.membership])).rows).toEqual([{ phone_invite_id: null }]);
  });
});

describe('personLabelSql (MN7)', () => {
  it.each<Person>([
    { name: ' Ravi ', email: 'r@example.test' },
    { name: '  ', email: 'r@example.test' },
    { name: ' \t\n', phone: PHONE },
    { email: 'r@example.test', phone: PHONE },
    { phone: PHONE },
    { name: 'Ravi', phone: PHONE },
    { released: true },
  ])('writes what the domain rule writes for %j', async (person) => {
    const id = await insertUser(person);
    const { rows } = await pool().query<{ label: string | null }>(`SELECT ${personLabelSql('u', 'NULL::uuid')} AS label FROM users u WHERE u.id = $1`, [id]);
    expect(rows[0]!.label).toBe(personLabel({ display_name: person.name, email: person.email, phone_e164: person.phone }));
  });

  it('is the name an organisation typed until the person accepts, for that one alone (MN19)', async () => {
    const id = await insertUser({ name: 'Priya Nair', phone: PHONE });
    const here = await insertSeat(id);
    const elsewhere = await insertSeat(id);
    await pool().query(`UPDATE memberships SET invited_name = 'R. Kumar' WHERE id = $1`, [here.membership]);
    const names = async (tenant: string) => (await pool().query(
      `SELECT ${personLabelSql('u', '$2::uuid')} AS label, ${personOutsideNameSql('u', '$2::uuid')} AS outside FROM users u WHERE u.id = $1`,
      [id, tenant],
    )).rows[0];
    expect(await names(here.tenant)).toEqual({ label: 'R. Kumar', outside: 'R. Kumar' });
    expect(await names(elsewhere.tenant)).toEqual({ label: 'Priya Nair', outside: 'Priya Nair' });
  });
});
