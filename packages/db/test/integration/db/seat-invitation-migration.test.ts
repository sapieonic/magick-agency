// Real Postgres: migrations/0129_seat_invitation.sql (docs/mobile-number-sign-in.md MN6). globalSetup
// has applied every migration. Pins the lock timeouts, and down then up over invitations already sent.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { insertAccount, insertMembership, insertMembershipInvite, insertTenant, insertUser } from '../setup/platform-factories.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

const FILE = '0129_seat_invitation.sql';
const DAY = 86_400_000;

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

function stepsDown(): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(FILE);
}

describe('0129 — the invitation a seat was given with', () => {
  it('Up and Down each start with a lock timeout', () => {
    const sections = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8').split(/^-- (?:Up|Down) Migration/m).slice(1);
    expect(sections.map((s) => s.replace(/--.*$/gm, '').split(';')[0]!.trim()))
      .toEqual(["SET LOCAL lock_timeout = '10s'", "SET LOCAL lock_timeout = '10s'"]);
  });

  it('gives a seat its own latest invitation, else the organisation\'s, and nothing to anybody invited by email', async () => {
    const tenant = await insertTenant() as { id: string };
    const elsewhere = await insertTenant() as { id: string };
    const phone = '+919876544821';
    const ravi = await insertUser({ email: null, phone_e164: phone }) as { id: string };
    const meera = await insertUser() as { id: string };
    const seat = async (userId: string, tenantId: string): Promise<string> => {
      const account = await insertAccount({ tenant_id: tenantId }) as { id: string };
      return (await insertMembership({ user_id: userId, tenant_id: tenantId, account_id: account.id, role: 'agent' }) as { id: string }).id;
    };
    const invite = async (membershipId: string, daysOld: number, row: Record<string, unknown> = {}): Promise<string> =>
      (await insertMembershipInvite({
        membership_id: membershipId, tenant_id: tenant.id, email: null, phone_e164: phone,
        created_at: new Date(Date.now() - daysOld * DAY), ...row,
      }) as { id: string }).id;

    const [own, issuedOn, givenWithIt] = [await seat(ravi.id, tenant.id), await seat(ravi.id, tenant.id), await seat(ravi.id, tenant.id)];
    const notInvited = await seat(ravi.id, elsewhere.id);
    const byEmail = await seat(meera.id, tenant.id);
    const older = await invite(own, 8);
    await invite(own, 9, { revoked_at: new Date() });
    const newer = await invite(issuedOn, 1);
    await invite(byEmail, 1, { email: 'm@example.test', phone_e164: null });

    await migrate('down', stepsDown());
    try {
      const { rows } = await getTestPool().query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'memberships' AND column_name = 'phone_invite_id'`);
      expect(rows).toEqual([]);
    } finally {
      await migrate('up');
    }

    const { rows } = await getTestPool().query<{ id: string; phone_invite_id: string | null }>('SELECT id, phone_invite_id FROM memberships');
    expect(Object.fromEntries(rows.map((r) => [r.id, r.phone_invite_id]))).toEqual({
      [own]: older, [issuedOn]: newer, [givenWithIt]: newer, [notInvited]: null, [byEmail]: null,
    });
  });
});
