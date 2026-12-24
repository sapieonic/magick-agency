// Real Postgres: migrations/0126_action_runs_steps.sql and 0127_action_runs_steps_validate.sql
// (docs/integrations.md §7, MV169, MV170). globalSetup has applied every migration. Pins the three
// columns and their defaults, that `steps` is an array or nothing and `wait_looks` 0 to 8, that 0126
// adds the CHECKs NOT VALID and 0127 validates them, the lock timeout, and down then up over a run.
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

const FILE = '0126_action_runs_steps.sql';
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

describe('0126, 0127 — a started automation\'s steps', () => {
  it('a run starts with none, at no wait', async () => {
    const run = await insertRun({}) as { id: string };
    const { rows } = await q('SELECT steps, waiting_until, wait_looks FROM agency_action_runs WHERE id = $1', [run.id]);
    expect(rows).toEqual([{ steps: null, waiting_until: null, wait_looks: 0 }]);
  });

  it('steps: an array, or nothing; wait_looks: 0 to 8', async () => {
    expect(await insertRun({ steps: '[]' })).toMatchObject({ id: expect.any(String) });
    expect(await insertRun({ steps: JSON.stringify([{ index: 0, status: 'sent' }]), waiting_until: new Date(), wait_looks: 8 })).toMatchObject({ id: expect.any(String) });
    for (const steps of ['{}', '"x"', 'null']) expect(await insertRun({ steps }), steps).toBe('ck_agency_action_runs_steps');
    for (const looks of [-1, 9]) expect(await insertRun({ wait_looks: looks }), String(looks)).toBe('ck_agency_action_runs_wait_looks');
  });

  it('0126 adds the CHECKs NOT VALID after the lock timeout; 0127 validates them', async () => {
    const [up, down] = text(FILE).split(/^-- Up Migration/m)[1]!.split(/^-- Down Migration/m);
    expect(up!.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
    expect(down!.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
    expect(up!.match(/NOT VALID/g)).toHaveLength(2);
    const { rows } = await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('ck_agency_action_runs_steps', 'ck_agency_action_runs_wait_looks') ORDER BY conname`);
    expect(rows).toEqual([
      { conname: 'ck_agency_action_runs_steps', convalidated: true }, { conname: 'ck_agency_action_runs_wait_looks', convalidated: true },
    ]);
  });

  it('down drops the columns and keeps the run; up puts them back empty', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const run = await insertRun({ steps: '[]', wait_looks: 2 }) as { id: string };
    const columns = async () => (await q(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'agency_action_runs' AND column_name IN ('steps', 'waiting_until', 'wait_looks')`)).rowCount;
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await columns()).toBe(0);
      expect((await q('SELECT 1 FROM agency_action_runs WHERE id = $1', [run.id])).rowCount).toBe(1);
    } finally {
      await migrate('up');
    }
    expect(await columns()).toBe(3);
    expect((await q('SELECT steps, wait_looks FROM agency_action_runs WHERE id = $1', [run.id])).rows).toEqual([{ steps: null, wait_looks: 0 }]);
  });
});
