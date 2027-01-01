// Real Postgres: migrations/0128_campaign_names_unique.sql (docs/decisions.md "Campaign names (CN)").
// Pins the comparison, the scope (one account, not archived), two creates at the same moment at both
// isolation levels, and a database that already holds duplicates: the migration passes, renames
// nothing, and those campaigns can still be edited.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, TENANT, insertCampaign } from '../fixtures.js';

beforeEach(truncateAll);
afterAll(closeTestPool);

const FILE = '0128_campaign_names_unique.sql';
const INDEX = 'uq_agency_campaigns_name';
const OTHER_ACCOUNT = '99999999-9999-4999-8999-999999999999';

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

/** What a write ended as: `ok`, or the constraint that refused it. */
async function outcome(write: Promise<unknown>): Promise<string> {
  try {
    await write;
    return 'ok';
  } catch (err) {
    const e = err as { code?: string; constraint?: string; message: string };
    return e.code === '23505' ? e.constraint ?? 'no constraint' : e.message;
  }
}
const create = (name: string, over: Record<string, unknown> = {}) => insertCampaign({ name, ...over });
const set = (id: unknown, assignment: string, values: unknown[] = []) =>
  q(`UPDATE agency_campaigns SET ${assignment} WHERE id = $1`, [id, ...values]);

/** Run `seed` on the schema as it was before 0128, then apply 0128 over what it left. */
async function overExisting<T>(seed: () => Promise<T>): Promise<T> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await migrate('down', files.length - files.indexOf(FILE));
  try {
    return await seed();
  } finally {
    await migrate('up');
  }
}

describe('0128 — campaign names are unique within an account', () => {
  it('compares names trimmed, ignoring case, repeated spaces and compatibility forms', async () => {
    await create('Loan Reminders');
    for (const same of ['Loan Reminders', 'loan reminders', '  LOAN   Reminders ', 'Loan\u00a0Reminders', 'Ｌoan Reminders']) {
      expect(await outcome(create(same)), same).toBe(INDEX);
    }
    for (const other of ['Loan Reminder', 'LoanReminders', 'Loan Reminders 2']) {
      expect(await outcome(create(other)), other).toBe('ok');
    }
  });

  it('folds case outside ASCII', async () => {
    await create('Été');
    expect(await outcome(create('été'))).toBe(INDEX);
  });

  it('is per account: another account may use the name', async () => {
    await create('Sales');
    expect(await outcome(create('Sales', { account_id: OTHER_ACCOUNT }))).toBe('ok');
  });

  it('counts finished campaigns, and leaves archived ones out', async () => {
    await create('Finished', { status: 'completed' });
    await create('Stopped', { status: 'stopped' });
    const archived = await create('Archived', { status: 'stopped', archived_at: new Date() });
    expect(await outcome(create('Finished'))).toBe(INDEX);
    expect(await outcome(create('Stopped'))).toBe(INDEX);
    expect(await outcome(create('Archived'))).toBe('ok');
    // Restoring takes the name again, and it is gone.
    expect(await outcome(set(archived.id, 'archived_at = NULL'))).toBe(INDEX);
    expect(await outcome(set(archived.id, `name = 'Archived 2', archived_at = NULL`))).toBe('ok');
  });

  it('a rename takes the name too; a change of case or the same name again does not collide with itself', async () => {
    const a = await create('A');
    await create('B');
    expect(await outcome(set(a.id, `name = 'b'`))).toBe(INDEX);
    expect(await outcome(set(a.id, `name = 'a'`))).toBe('ok');
    expect(await outcome(set(a.id, `name = 'a'`))).toBe('ok');
  });

  it.each(['READ COMMITTED', 'REPEATABLE READ'])('two creates at the same moment leave one campaign (%s)', async (level) => {
    const [first, second] = [await getTestPool().connect(), await getTestPool().connect()];
    const insert = `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids) VALUES ($1, $2, $3, '{+14155550100}')`;
    try {
      for (const c of [first, second]) {
        await c.query(`BEGIN ISOLATION LEVEL ${level}`);
        // Both have looked, and both see the name free.
        expect((await c.query('SELECT 1 FROM agency_campaigns')).rowCount).toBe(0);
      }
      await first.query(insert, [TENANT, ACCOUNT, 'Diwali']);
      const late = outcome(second.query(insert, [TENANT, ACCOUNT, 'diwali ']));
      await first.query('COMMIT');
      expect(await late).toBe(INDEX);
      await second.query('ROLLBACK');
    } finally {
      first.release();
      second.release();
    }
    expect((await q('SELECT name FROM agency_campaigns')).rows).toEqual([{ name: 'Diwali' }]);
  });

  describe('over a database that already holds duplicates', () => {
    const before = new Date('2026-01-01T00:00:00Z');
    const seed = () => overExisting(async () => ({
      a: await create('Sales', { updated_at: before }),
      b: await create(' sales', { status: 'completed', updated_at: before }),
      single: await create('Service', { updated_at: before }),
      elsewhere: await create('Sales', { account_id: OTHER_ACCOUNT, updated_at: before }),
      archived: await create('Service', { status: 'stopped', archived_at: before, updated_at: before }),
    }));

    it('applies, renames and deletes nothing, and marks only the ones that share a name', async () => {
      const s = await seed();
      const { rows } = await q('SELECT id, name, updated_at, name_shared_before_rule AS shared FROM agency_campaigns');
      expect(rows).toHaveLength(5);
      const of = (c: { id: unknown }) => rows.find((r) => r.id === c.id);
      expect(of(s.a)).toMatchObject({ name: 'Sales', shared: true, updated_at: before });
      expect(of(s.b)).toMatchObject({ name: ' sales', shared: true, updated_at: before });
      for (const c of [s.single, s.elsewhere, s.archived]) expect(of(c)).toMatchObject({ shared: false, updated_at: before });
    });

    it('they can still be edited, with their name sent back or not', async () => {
      const { a, b } = await seed();
      expect(await outcome(set(a.id, 'wrapup_seconds = 45'))).toBe('ok');
      expect(await outcome(set(a.id, `name = 'Sales', wrapup_seconds = 50`))).toBe('ok');
      expect(await outcome(set(a.id, `name = 'SALES'`))).toBe('ok');
      expect(await outcome(set(b.id, `status = 'stopped'`))).toBe('ok');
      expect(await outcome(set(b.id, `archived_at = now()`))).toBe('ok');
    });

    it('no new campaign and no rename joins them, while any of them has the name', async () => {
      const { a, b, single } = await seed();
      expect(await outcome(create('sales'))).toBe(INDEX);
      expect(await outcome(set(single.id, `name = 'Sales'`))).toBe(INDEX);
      expect(await outcome(set(a.id, `name = 'Sales North'`))).toBe('ok');
      expect(await outcome(create('Sales'))).toBe(INDEX);
      // Once renamed it is an ordinary campaign: its old name is not its own to go back to.
      expect(await outcome(set(a.id, `name = 'Sales'`))).toBe(INDEX);
      expect(await outcome(set(b.id, `name = 'Sales South'`))).toBe('ok');
      expect(await outcome(create('Sales'))).toBe('ok');
    });

    it('one archived and restored takes its name afresh', async () => {
      const { a, b } = await seed();
      await set(b.id, `status = 'stopped'`);
      await set(b.id, 'archived_at = now()');
      expect(await outcome(set(b.id, 'archived_at = NULL'))).toBe(INDEX);
      await set(a.id, `name = 'Sales North'`);
      expect(await outcome(set(b.id, 'archived_at = NULL'))).toBe('ok');
      expect(await outcome(create('Sales'))).toBe(INDEX);
    });
  });

  it('starts both directions with the lock timeout', () => {
    const [up, down] = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8').split(/^-- Up Migration/m)[1]!.split(/^-- Down Migration/m);
    for (const part of [up!, down!]) expect(part.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
  });
});
