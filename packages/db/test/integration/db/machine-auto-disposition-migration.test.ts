// Real Postgres: migrations/0098_machine_auto_disposition.sql (docs/predictive.md stage 8,
// docs/decisions.md OD2 amended). globalSetup has applied every migration. Pins the widened
// attempts CHECK (an automatic outcome may now ride on a `machine` attempt, and still on no
// outcome an agent or our own fault produced), that it stays NOT VALID (no scan of the largest
// table), and that down puts 0022's five back and up widens it again.
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAttempt, insertCampaign, insertContact } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0098_machine_auto_disposition.sql';
const CHECK = 'ck_agency_attempt_auto_disposition';

describe('0098 — an automatic outcome on a machine answer', () => {
  it('takes an automatic outcome on all six unanswered outcomes, machine included', async () => {
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id);
    let n = 0;
    for (const outcome of ['no_answer', 'busy', 'failed', 'invalid', 'abandoned', 'machine']) {
      n += 1;
      const row = await insertAttempt(campaign.id, contact.id, {
        state: 'ended', outcome, attempt_number: n, auto_disposition_code: 'retry_later',
      });
      expect(row['auto_disposition_code']).toBe('retry_later');
    }
  });

  it('still refuses one on a conversation, our own faults and a live attempt', async () => {
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id);
    let n = 0;
    for (const outcome of ['connected', 'canceled', 'agent_disconnected', 'orphaned']) {
      n += 1;
      await expect(insertAttempt(campaign.id, contact.id, {
        state: 'ended', outcome, attempt_number: n, auto_disposition_code: 'retry_later',
      })).rejects.toMatchObject({ code: '23514', constraint: CHECK });
    }
    await expect(insertAttempt(campaign.id, contact.id, {
      state: 'dialing', attempt_number: n + 1, auto_disposition_code: 'retry_later',
    })).rejects.toMatchObject({ code: '23514', constraint: CHECK });
  });

  it('stays NOT VALID: enforced on writes, the attempts table never scanned', async () => {
    const { rows } = await pool().query<{ convalidated: boolean }>(
      'SELECT convalidated FROM pg_constraint WHERE conname = $1', [CHECK]);
    expect(rows).toEqual([{ convalidated: false }]);
  });

  it('down puts 0022\'s five back (machine refused); up widens it again', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id);
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      const ledger = await pool().query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
      expect(ledger.rows[0]!.name).toBe(files[files.indexOf(FILE) - 1]!.replace(/\.sql$/, ''));
      await expect(insertAttempt(campaign.id, contact.id, {
        state: 'ended', outcome: 'machine', attempt_number: 1, auto_disposition_code: 'retry_later',
      })).rejects.toMatchObject({ code: '23514', constraint: CHECK });
      const busy = await insertAttempt(campaign.id, contact.id, {
        state: 'ended', outcome: 'busy', attempt_number: 2, auto_disposition_code: 'retry_later',
      });
      expect(busy['auto_disposition_code']).toBe('retry_later');
    } finally {
      await migrate('up');
    }
    const machine = await insertAttempt(campaign.id, contact.id, {
      state: 'ended', outcome: 'machine', attempt_number: 3, auto_disposition_code: 'retry_later',
    });
    expect(machine['auto_disposition_code']).toBe('retry_later');
  });
});
