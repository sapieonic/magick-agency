// Real Postgres: migrations/0096_predictive_campaign_settings.sql (docs/predictive.md §5, stage 3).
// globalSetup has applied every migration. Pins the defaults an existing campaign gets (power, the
// §5 values), every CHECK's bounds, PD4's backstop and the target-under-limit rule (predictive
// only), and that down then up runs.
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign } from '../fixtures.js';

afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0096_predictive_campaign_settings.sql';

async function set(id: string, sql: string): Promise<void> {
  await getTestPool().query(`UPDATE agency_campaigns SET ${sql} WHERE id = $1`, [id]);
}

describe('0096 — predictive campaign settings', () => {
  beforeEach(() => truncateAll());

  it('gives every campaign power and the §5 defaults', async () => {
    const c = await insertCampaign();
    const { rows } = await getTestPool().query(
      `SELECT dialling_mode, predictive_ceiling, predictive_target_abandoned_pct, predictive_min_agents,
              no_agent_action, machine_detection
         FROM agency_campaigns WHERE id = $1`, [c['id']]);
    expect(rows[0]).toEqual({
      dialling_mode: 'power', predictive_ceiling: 2, predictive_target_abandoned_pct: 2,
      predictive_min_agents: 10, no_agent_action: 'static_audio', machine_detection: false,
    });
  });

  it.each([
    ["dialling_mode = 'preview'", 'ck_agency_campaign_dialling_mode'],
    ['predictive_ceiling = 0.99', 'ck_agency_campaign_predictive_ceiling'],
    ['predictive_ceiling = 3.01', 'ck_agency_campaign_predictive_ceiling'],
    ['predictive_target_abandoned_pct = 0', 'ck_agency_campaign_predictive_target'],
    ['predictive_min_agents = 0', 'ck_agency_campaign_predictive_min_agents'],
    ['predictive_min_agents = 1001', 'ck_agency_campaign_predictive_min_agents'],
    ["no_agent_action = 'ai_agent'", 'ck_agency_campaign_no_agent_action'],
  ])('refuses %s', async (sql, constraint) => {
    const c = await insertCampaign();
    await expect(set(c['id'] as string, sql)).rejects.toMatchObject({ constraint });
  });

  it('holds the bounds inclusive', async () => {
    const c = await insertCampaign();
    await set(c['id'] as string, 'predictive_ceiling = 1, predictive_min_agents = 1');
    await set(c['id'] as string, 'predictive_ceiling = 3, predictive_min_agents = 1000');
  });

  it('refuses a predictive campaign off the shared list (PD4), not a power one', async () => {
    const c = await insertCampaign();
    await set(c['id'] as string, "assignment_mode = 'strict'");
    await expect(set(c['id'] as string, "dialling_mode = 'predictive'"))
      .rejects.toMatchObject({ constraint: 'ck_agency_campaign_predictive_pool' });
    await set(c['id'] as string, "assignment_mode = 'pool', dialling_mode = 'predictive'");
    await expect(set(c['id'] as string, "assignment_mode = 'preferred'"))
      .rejects.toMatchObject({ constraint: 'ck_agency_campaign_predictive_pool' });
  });

  it('holds the target under the pause limit on a predictive campaign only', async () => {
    const c = await insertCampaign();
    // A power campaign whose limit is under the 2% default target stays valid.
    await set(c['id'] as string, 'abandonment_ceiling_pct = 1');
    await expect(set(c['id'] as string, "dialling_mode = 'predictive'"))
      .rejects.toMatchObject({ constraint: 'ck_agency_campaign_predictive_target_under_ceiling' });
    await set(c['id'] as string, "predictive_target_abandoned_pct = 0.5, dialling_mode = 'predictive'");
    await expect(set(c['id'] as string, 'predictive_target_abandoned_pct = 1'))
      .rejects.toMatchObject({ constraint: 'ck_agency_campaign_predictive_target_under_ceiling' });
  });

  it('runs down then up', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    const gone = await getTestPool().query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'agency_campaigns' AND column_name = 'dialling_mode'`);
    expect(gone.rowCount).toBe(0);
    await migrate('up');
    const back = await getTestPool().query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'agency_campaigns' AND column_name = 'dialling_mode'`);
    expect(back.rowCount).toBe(1);
  });
});
