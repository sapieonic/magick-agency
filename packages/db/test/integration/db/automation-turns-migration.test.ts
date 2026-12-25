// Real Postgres: migrations/0125_automation_turns.sql (docs/integrations.md §7, MV162, MV163).
// globalSetup has applied every migration. Pins the table's columns (ids only, no customer data),
// one turn per contact and rule, the cascade from the contact and nothing else (a run or a campaign
// deleted leaves the turn), the purge's index, the lock timeout, and down then up. How a turn is
// taken and given back is the server's (`apps/server/test/integration/agency/automation-turns.test.ts`).
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign, insertRow } from '../fixtures.js';

beforeEach(truncateAll);
afterAll(closeTestPool);

const FILE = '0125_automation_turns.sql';
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

async function contact() {
  const campaign = await insertCampaign();
  const row = await insertRow('agency_contacts', {
    campaign_id: campaign.id, tenant_id: campaign.tenant_id, account_id: campaign.account_id, phone_e164: '+919800000001',
  });
  return { contact_id: row.id as string, campaign_id: campaign.id as string, tenant_id: campaign.tenant_id as string, account_id: campaign.account_id as string };
}
const turn = (c: Awaited<ReturnType<typeof contact>>, ruleId = 'r1') =>
  insertRow('agency_automation_turns', { ...c, rule_id: ruleId, run_id: randomUUID() });

describe('0125 — agency_automation_turns', () => {
  it('its columns: ids and times only', async () => {
    const { rows } = await q(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_name = 'agency_automation_turns' ORDER BY ordinal_position`);
    expect(rows.map((r) => `${r.column_name} ${r.data_type} ${r.is_nullable}`)).toEqual([
      'contact_id uuid NO', 'rule_id character varying NO', 'campaign_id uuid NO', 'tenant_id uuid NO', 'account_id uuid NO',
      'run_id uuid NO', 'used_at timestamp with time zone NO', 'created_at timestamp with time zone NO',
    ]);
  });

  it('one turn per contact and rule', async () => {
    const c = await contact();
    await turn(c);
    await turn(c, 'r2');
    await expect(turn(c)).rejects.toMatchObject({ constraint: 'pk_agency_automation_turns' });
  });

  it('goes with its contact, and has no other foreign key', async () => {
    const c = await contact();
    await turn(c);
    const { rows } = await q(`SELECT confrelid::regclass::text AS to_table, confdeltype AS on_delete FROM pg_constraint
      WHERE conrelid = 'agency_automation_turns'::regclass AND contype = 'f'`);
    expect(rows).toEqual([{ to_table: 'agency_contacts', on_delete: 'c' }]);
    await q('DELETE FROM agency_contacts WHERE id = $1', [c.contact_id]);
    expect((await q('SELECT 1 FROM agency_automation_turns')).rows).toEqual([]);
  });

  it('the purge finds a run\'s turn by its index', async () => {
    const { rows } = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_agency_automation_turns_run'`);
    expect(rows[0]?.indexdef).toContain('(run_id)');
  });

  it('both ways wait at most 10 seconds for a lock', () => {
    const [, up, down] = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8').split(/^-- (?:Up|Down) Migration$/m);
    for (const half of [up, down]) expect(half!.trim().split('\n')[0]).toBe(`SET LOCAL lock_timeout = '10s';`);
  });

  it('down drops it; up makes it again', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const exists = async () => (await q(`SELECT to_regclass('agency_automation_turns') IS NOT NULL AS there`)).rows[0].there;
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await exists()).toBe(false);
    } finally {
      await migrate('up');
    }
    expect(await exists()).toBe(true);
    await turn(await contact());
  });
});
