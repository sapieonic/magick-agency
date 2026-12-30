// Real Postgres: migrations/0095_twilio_active.sql (docs/twilio.md TW2, §4 TW-D). globalSetup has
// applied every migration. Pins that Up activates the row 0094 seeded inactive (read after taking
// 0095 down and up again, since truncateAll empties the seed), that Down puts it back inactive,
// and that neither touches another carrier's row.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

const pool = () => getTestPool();
const FILE = '0095_twilio_active.sql';

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

/** How many migrations to roll back to undo 0095 and everything after it. */
function downCount(): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(FILE);
}

async function statuses(): Promise<Record<string, string>> {
  const { rows } = await pool().query<{ name: string; status: string }>('SELECT name, status FROM telephony_providers ORDER BY name');
  return Object.fromEntries(rows.map((r) => [r.name, r.status]));
}

describe('0095 — Twilio activated (TW2)', () => {
  it('one Up and one Down marker; an UPDATE of the twilio row each way, nothing else', () => {
    const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
    expect(text.match(/^-- Up Migration$/gm)).toHaveLength(1);
    expect(text.match(/^-- Down Migration$/gm)).toHaveLength(1);
    const statements = text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('--'));
    expect(statements).toEqual([
      `UPDATE telephony_providers SET status = 'active' WHERE name = 'twilio';`,
      `UPDATE telephony_providers SET status = 'inactive' WHERE name = 'twilio';`,
    ]);
  });

  it('Up activates the inactive twilio row; Down makes it inactive again; other carriers` rows untouched', async () => {
    await pool().query(
      `INSERT INTO telephony_providers (name, display_name, status)
       VALUES ('twilio', 'Twilio', 'inactive'), ('plivo', 'Plivo', 'inactive'), ('voicelink', 'VoiceLink', 'active')`);
    await migrate('down', downCount());
    try {
      expect(await statuses()).toEqual({ plivo: 'inactive', twilio: 'inactive', voicelink: 'active' });
    } finally {
      await migrate('up');
    }
    // 0128 adds the gossip row on the way up.
    expect(await statuses()).toEqual({ gossip: 'active', plivo: 'inactive', twilio: 'active', voicelink: 'active' });
    await migrate('down', downCount());
    try {
      expect(await statuses()).toEqual({ plivo: 'inactive', twilio: 'inactive', voicelink: 'active' });
    } finally {
      await migrate('up');
    }
  });

  it('a fresh apply of 0094 then 0095 leaves twilio active', async () => {
    // truncateAll emptied the seed: take 0094 (and 0095) down and up again, one at a time.
    await migrate('down', downCount() + 1);
    try {
      expect((await statuses())['twilio']).toBeUndefined();
      await migrate('up', 1);
      expect((await statuses())['twilio']).toBe('inactive');
    } finally {
      await migrate('up');
    }
    expect((await statuses())['twilio']).toBe('active');
  });
});
