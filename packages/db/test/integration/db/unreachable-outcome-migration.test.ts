// Real Postgres: migrations/0102_unreachable_outcome.sql (docs/decisions.md SO1–SO3). globalSetup has
// applied every migration. Pins the carrier's cause columns on agency_calls, the `unreachable`
// widening of the four CHECKs (each NOT VALID, so neither big table is scanned), and that down
// rewrites `unreachable` rows to `no_answer`, drops the columns and puts the old lists back, and
// up widens them again.
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAttempt, insertCall, insertCampaign, insertContact, insertManualCall, insertSoftphoneSession } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0102_unreachable_outcome.sql';
const CHECKS = [
  'ck_agency_attempt_auto_disposition',
  'ck_agency_manual_call_end_reason',
  'ck_agency_manual_call_outcome',
  'ck_webrtc_status',
];
const settled = () => ({ state: 'ended', ended_at: new Date(), settled_at: new Date() });

async function columns(): Promise<string[]> {
  const { rows } = await pool().query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'agency_calls' AND column_name IN ('carrier_hangup_cause', 'carrier_sip_code')
      ORDER BY column_name`);
  return rows.map((r) => r.column_name);
}

describe('0102 — switched off or not reachable, and the carrier\'s cause on every call', () => {
  it('keeps the carrier\'s cause and SIP code on a call row, null by default', async () => {
    expect(await columns()).toEqual(['carrier_hangup_cause', 'carrier_sip_code']);
    const bare = await insertCall();
    expect([bare['carrier_hangup_cause'], bare['carrier_sip_code']]).toEqual([null, null]);
    const busy = await insertCall({ status: 'busy', carrier_hangup_cause: 'busy|486 busy here', carrier_sip_code: '486' });
    expect([busy['carrier_hangup_cause'], busy['carrier_sip_code']]).toEqual(['busy|486 busy here', '486']);
  });

  it('takes `unreachable` as a call status, a soft-phone outcome and end reason, and under an automatic outcome', async () => {
    expect((await insertCall({ status: 'unreachable' }))['status']).toBe('unreachable');
    const session = await insertSoftphoneSession();
    const manual = await insertManualCall(session.id, { ...settled(), outcome: 'unreachable', end_reason: 'unreachable' });
    expect([manual['outcome'], manual['end_reason']]).toEqual(['unreachable', 'unreachable']);
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id);
    const attempt = await insertAttempt(campaign.id, contact.id, {
      state: 'ended', outcome: 'unreachable', auto_disposition_code: 'retry_later',
    });
    expect(attempt['auto_disposition_code']).toBe('retry_later');
  });

  it('still refuses a status nobody listed', async () => {
    await expect(insertCall({ status: 'switched_off' })).rejects.toMatchObject({ code: '23514', constraint: 'ck_webrtc_status' });
  });

  it('leaves all four CHECKs NOT VALID: enforced on writes, no table scanned', async () => {
    const { rows } = await pool().query<{ conname: string; convalidated: boolean }>(
      'SELECT conname, convalidated FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname', [CHECKS]);
    expect(rows).toEqual(CHECKS.map((conname) => ({ conname, convalidated: false })));
  });

  it('down rewrites unreachable rows to no_answer and narrows the lists; up widens them again', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const call = await insertCall({ status: 'unreachable', carrier_hangup_cause: '20 - subscriber absent' });
    const session = await insertSoftphoneSession();
    const manual = await insertManualCall(session.id, { ...settled(), outcome: 'unreachable', end_reason: 'unreachable' });
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id, { last_outcome: 'unreachable' });
    const attempt = await insertAttempt(campaign.id, contact.id, {
      state: 'ended', outcome: 'unreachable', auto_disposition_code: 'retry_later',
    });

    await migrate('down', files.length - files.indexOf(FILE));
    try {
      const ledger = await pool().query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
      expect(ledger.rows[0]!.name).toBe(files[files.indexOf(FILE) - 1]!.replace(/\.sql$/, ''));
      expect(await columns()).toEqual([]);
      const back = await pool().query<{ status: string }>('SELECT status FROM agency_calls WHERE id = $1', [call['id']]);
      expect(back.rows[0]!.status).toBe('no_answer');
      const m = await pool().query('SELECT outcome, end_reason FROM agency_manual_calls WHERE id = $1', [manual['id']]);
      expect(m.rows[0]).toEqual({ outcome: 'no_answer', end_reason: 'no_answer' });
      const a = await pool().query('SELECT outcome, auto_disposition_code FROM agency_call_attempts WHERE id = $1', [attempt['id']]);
      expect(a.rows[0]).toEqual({ outcome: 'no_answer', auto_disposition_code: 'retry_later' });
      const c = await pool().query('SELECT last_outcome FROM agency_contacts WHERE id = $1', [contact['id']]);
      expect(c.rows[0]).toEqual({ last_outcome: 'no_answer' });
      // The rewritten rows still take an UPDATE under the narrowed NOT VALID CHECKs.
      await pool().query(`UPDATE agency_calls SET outcome = 'x' WHERE id = $1`, [call['id']]);
      await expect(insertCall({ status: 'unreachable' })).rejects.toMatchObject({ code: '23514', constraint: 'ck_webrtc_status' });
      await expect(insertAttempt(campaign.id, contact.id, {
        state: 'ended', outcome: 'unreachable', attempt_number: 2, auto_disposition_code: 'retry_later',
      })).rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_attempt_auto_disposition' });
      await expect(insertManualCall(session.id, { ...settled(), outcome: 'unreachable' })).rejects.toMatchObject({
        code: '23514', constraint: 'ck_agency_manual_call_outcome',
      });
    } finally {
      await migrate('up');
    }
    expect(await columns()).toEqual(['carrier_hangup_cause', 'carrier_sip_code']);
    expect((await insertCall({ status: 'unreachable' }))['status']).toBe('unreachable');
  });
});
