// Real Postgres: migrations/0094_twilio_provider.sql (docs/twilio.md TW1, TW2). globalSetup has
// applied every migration. Pins the seed (Twilio inactive, read after a fresh down-up of 0094,
// since truncateAll empties the seed), that the seed never touches a row already there, and the
// Down: the row is deleted only while no phone number and no credential references it.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const FILE = '0094_twilio_provider.sql';

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

/** How many migrations to roll back to undo 0094 and everything after it. */
function downCount(): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(FILE);
}

/** Roll 0094 (and anything after it) back, run `body`, and always re-apply. */
async function whileDown(body: () => Promise<void>): Promise<void> {
  await migrate('down', downCount());
  try {
    await body();
  } finally {
    await migrate('up');
  }
}

async function twilioRow(): Promise<{ id: string; display_name: string; status: string } | undefined> {
  const { rows } = await pool().query<{ id: string; display_name: string; status: string }>(
    `SELECT id, display_name, status FROM telephony_providers WHERE name = 'twilio'`);
  return rows[0];
}

/** Every column of the twilio row, as JSON (timestamps as text, so they compare exactly). */
async function wholeTwilioRow(): Promise<Record<string, unknown> | undefined> {
  const { rows } = await pool().query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(t) AS row FROM telephony_providers t WHERE name = 'twilio'`);
  return rows[0]?.row;
}

describe('0094— Twilio`s provider row, seeded inactive (TW2)', () => {
  it('one Up and one Down marker; nothing but the seed and its Down', () => {
    const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
    expect(text.match(/^-- Up Migration$/gm)).toHaveLength(1);
    expect(text.match(/^-- Down Migration$/gm)).toHaveLength(1);
  });

  it('Up seeds twilio inactive, named Twilio', async () => {
    // truncateAll emptied the seed: take 0094 down (nothing references the row) and 0094 alone up
    // again; 0095 (applied after the check) activates it.
    await whileDown(async () => {
      expect(await twilioRow()).toBeUndefined();
      await migrate('up', 1);
      expect(await twilioRow()).toMatchObject({ display_name: 'Twilio', status: 'inactive' });
    });
  });

  it('Up never changes a row already there (ON CONFLICT DO NOTHING)', async () => {
    // Checked after 0094 alone, before whileDown's finally re-applies 0095 (which sets the status
    // to active whatever 0094 did). Every column differs from what the seed would write, and the
    // timestamps are in the past, so any update shows (the trigger bumps updated_at).
    await whileDown(async () => {
      await pool().query(
        `INSERT INTO telephony_providers (name, display_name, status, created_at, updated_at)
         VALUES ('twilio', 'Twilio (ops)', 'active', '2020-01-02T03:04:05Z', '2020-01-02T03:04:05Z')`);
      const before = await wholeTwilioRow();
      await migrate('up', 1);
      const after = await wholeTwilioRow();
      expect(after).toMatchObject({ display_name: 'Twilio (ops)', status: 'active' });
      expect(new Date(after!['updated_at'] as string).toISOString()).toBe('2020-01-02T03:04:05.000Z');
      expect(after).toEqual(before);
    });
  });

  it('Down keeps the row while a phone number references it', async () => {
    await pool().query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('twilio', 'Twilio', 'inactive')`);
    const provider = (await twilioRow())!.id;
    await pool().query(
      `INSERT INTO phone_numbers (phone_number, provider_id) VALUES ($1, $2)`,
      [`+1202555${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`, provider]);
    await whileDown(async () => {
      expect(await twilioRow()).toMatchObject({ id: provider });
    });
  });

  it('Down keeps the row while a credential references it', async () => {
    await pool().query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('twilio', 'Twilio', 'inactive')`);
    const tenantId = (await insertTenant()).id as string;
    await pool().query(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'twilio', 'Main', $2)`,
      [tenantId, `AC${randomUUID().replace(/-/g, '')}`]);
    await whileDown(async () => {
      expect(await twilioRow()).toBeDefined();
    });
  });

  it('Down deletes the row when nothing references it', async () => {
    await pool().query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('twilio', 'Twilio', 'inactive')`);
    await whileDown(async () => {
      expect(await twilioRow()).toBeUndefined();
    });
    // Up again (whileDown's finally) seeds it afresh, and 0095 activates it.
    expect(await twilioRow()).toMatchObject({ display_name: 'Twilio', status: 'active' });
  });
});
