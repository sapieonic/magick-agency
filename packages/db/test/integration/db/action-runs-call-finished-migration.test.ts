// Real Postgres: migrations/0123_action_runs_call_finished.sql and
// 0124_action_runs_call_finished_validate.sql (docs/integrations.md §7, MV160).
// globalSetup has applied every migration. Pins that the run log takes `call.finished` beside the
// triggers 0080 listed and nothing else, held to a call as every call trigger is, that 0123 replaces
// the CHECK NOT VALID and 0124 validates it, the lock timeout, and that down leaves a waiting
// `call.finished` run the older server can still update, then up.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign } from '../fixtures.js';

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0123_action_runs_call_finished.sql';
const CHECK = 'ck_agency_action_runs_trigger';
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const text = (file: string) => readFileSync(join(MIGRATIONS_DIR, file), 'utf8');

/** Insert one run; its id, or the constraint that refused it. */
async function insertRun(cols: Record<string, unknown>): Promise<{ id: string } | string> {
  const campaign = await insertCampaign();
  const base: Record<string, unknown> = {
    tenant_id: campaign.tenant_id, account_id: campaign.account_id, campaign_id: campaign.id,
    rule_id: 'r', rule: '{}', trigger: 'call.finished', call_type: 'campaign', action_kind: 'run_automation',
    attempt_id: randomUUID(), payload: '{}', ...cols,
  };
  const names = Object.keys(base);
  const places = names.map((_, i) => '$' + String(i + 1)).join(', ');
  try {
    const { rows } = await q(`INSERT INTO agency_action_runs (${names.join(', ')}) VALUES (${places}) RETURNING id::text`, Object.values(base));
    return rows[0] as { id: string };
  } catch (err) {
    return (err as { constraint?: string }).constraint ?? (err as Error).message;
  }
}

describe('0123, 0124 — the run log takes call.finished', () => {
  it('every trigger 0080 listed and call.finished; no other', async () => {
    for (const trigger of ['call.dispositioned', 'call.unanswered', 'call.finished']) {
      expect(await insertRun({ trigger }), trigger).toMatchObject({ id: expect.any(String) });
    }
    for (const trigger of ['campaign.paused', 'campaign.stopped', 'campaign.completed']) {
      expect(await insertRun({ trigger, attempt_id: null, transition_at: new Date() }), trigger).toMatchObject({ id: expect.any(String) });
    }
    expect(await insertRun({ trigger: 'call.ended' })).toBe(CHECK);
  });

  it('a call.finished run names its call, never a transition', async () => {
    expect(await insertRun({ attempt_id: null, transition_at: new Date() })).toBe('ck_agency_action_runs_subject');
  });

  it('0123 replaces the CHECK NOT VALID after the lock timeout; 0124 validates it', async () => {
    const [up, down] = text(FILE).split(/^-- Up Migration/m)[1]!.split(/^-- Down Migration/m);
    expect(up!.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
    expect(down!.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
    expect(up).toContain('NOT VALID');
    expect(text('0124_action_runs_call_finished_validate.sql')).toContain(`VALIDATE CONSTRAINT ${CHECK}`);
    const { rows } = await q('SELECT convalidated FROM pg_constraint WHERE conname = $1', [CHECK]);
    expect(rows).toEqual([{ convalidated: true }]);
  });

  it('down rewrites a waiting run to call.dispositioned, so it can still be claimed, and narrows the list; up widens it', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const run = await insertRun({}) as { id: string };
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      const { rows } = await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now(), tries = 1 WHERE id = $1 RETURNING trigger, status`, [run.id]);
      expect(rows).toEqual([{ trigger: 'call.dispositioned', status: 'sending' }]);
      expect(await insertRun({})).toBe(CHECK);
    } finally {
      await migrate('up');
    }
    expect(await insertRun({})).toMatchObject({ id: expect.any(String) });
  });
});
