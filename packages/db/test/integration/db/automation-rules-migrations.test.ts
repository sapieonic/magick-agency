// Real Postgres: migrations/0079_campaign_automation_rules.sql and 0080_agency_action_runs.sql
// (docs/integrations.md §6–§8, MV20–MV39). globalSetup has applied every migration. Pins the
// campaign's `automation_rules` (JSONB NOT NULL DEFAULT '[]', at most 20 by CHECK), the run log's
// columns, CHECKs, the two partial de-dup keys, the generated idempotency key, the claim's indexes,
// the lock timeout, and down then up.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

function statements(file: string, part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function column(table: string, name: string) {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null; is_generated: string }>(
    `SELECT data_type, is_nullable, column_default, is_generated FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, name],
  );
  return rows[0];
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await pool().query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef;
}

type RunOverrides = Record<string, unknown>;

async function insertRun(campaign: Record<string, unknown>, o: RunOverrides = {}) {
  const row: RunOverrides = {
    tenant_id: campaign.tenant_id, account_id: campaign.account_id, campaign_id: campaign.id,
    rule_id: 'r1', rule: { id: 'r1' }, trigger: 'call.dispositioned', call_type: 'campaign', action_kind: 'run_automation',
    attempt_id: randomUUID(), payload: { kind: 'run_automation' }, ...o,
  };
  const keys = Object.keys(row);
  const { rows } = await pool().query(
    `INSERT INTO agency_action_runs (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    keys.map((k) => (row[k] !== null && typeof row[k] === 'object' && !(row[k] instanceof Date) ? JSON.stringify(row[k]) : row[k])),
  );
  return rows[0] as Record<string, unknown>;
}

describe('0079 — a campaign\'s automation rules', () => {
  it('Up and Down start with the lock timeout (the live server writes agency_campaigns)', () => {
    expect(statements('0079_campaign_automation_rules.sql', 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('0079_campaign_automation_rules.sql', 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('automation_rules is JSONB NOT NULL DEFAULT []: a campaign that names none has none', async () => {
    expect(await column('agency_campaigns', 'automation_rules')).toMatchObject({ data_type: 'jsonb', is_nullable: 'NO', column_default: "'[]'::jsonb" });
    expect((await insertCampaign())['automation_rules']).toEqual([]);
  });

  it('holds a list of at most 20, nothing else', async () => {
    await insertCampaign({ automation_rules: JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ id: `r${i}` }))) });
    for (const bad of [{}, 'x', Array.from({ length: 21 }, () => ({}))]) {
      await expect(insertCampaign({ automation_rules: JSON.stringify(bad) }))
        .rejects.toMatchObject({ code: '23514', constraint: 'ck_agency_campaign_automation_rules' });
    }
  });
});

describe('0080 — the automation run log and outbox', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('0080_agency_action_runs.sql', 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('0080_agency_action_runs.sql', 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('a run takes its defaults: pending, no tries, due now, and its idempotency key is run_<id>', async () => {
    const run = await insertRun(await insertCampaign());
    expect(run).toMatchObject({ status: 'pending', tries: 0, claimed_at: null, external_id: null });
    expect(run['idempotency_key']).toBe(`run_${run['id'] as string}`);
    expect(Math.abs((run['next_attempt_at'] as Date).getTime() - Date.now())).toBeLessThan(60_000);
    expect(await column('agency_action_runs', 'idempotency_key')).toMatchObject({ is_generated: 'ALWAYS' });
    // Generated: nobody can write another key.
    await expect(pool().query(`UPDATE agency_action_runs SET idempotency_key = 'run_x' WHERE id = $1`, [run['id']]))
      .rejects.toMatchObject({ code: '428C9' });
  });

  it('the de-dup keys: one run per rule per call, one per rule per transition of the campaign', async () => {
    const campaign = await insertCampaign();
    const other = await insertCampaign();
    const attempt = randomUUID();
    await insertRun(campaign, { attempt_id: attempt });
    await expect(insertRun(campaign, { attempt_id: attempt })).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_action_runs_attempt' });
    // Another rule on the same call, or the same rule on another call, is another run.
    await insertRun(campaign, { attempt_id: attempt, rule_id: 'r2' });
    await insertRun(campaign, { attempt_id: randomUUID() });

    const at = new Date('2026-11-28T10:00:00Z');
    const transition = { trigger: 'campaign.paused', attempt_id: null, transition_at: at };
    await insertRun(campaign, transition);
    await expect(insertRun(campaign, transition)).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_action_runs_transition' });
    await insertRun(campaign, { ...transition, transition_at: new Date('2026-11-28T11:00:00Z') });
    // The same rule id on another campaign's transition at the same instant is its own.
    await insertRun(other, transition);
  });

  it('the CHECKs: the status, the trigger, the call type, the action, the subject, the tries, the claim', async () => {
    const campaign = await insertCampaign();
    const refused: Array<[RunOverrides, string]> = [
      [{ status: 'queued' }, 'ck_agency_action_runs_status'],
      [{ trigger: 'call.ended' }, 'ck_agency_action_runs_trigger'],
      [{ call_type: 'inbound' }, 'ck_agency_action_runs_call_type'],
      [{ action_kind: 'email' }, 'ck_agency_action_runs_action_kind'],
      [{ attempt_id: null }, 'ck_agency_action_runs_subject'],
      [{ transition_at: new Date() }, 'ck_agency_action_runs_subject'],
      [{ trigger: 'campaign.stopped' }, 'ck_agency_action_runs_subject'],
      [{ trigger: 'campaign.stopped', attempt_id: null }, 'ck_agency_action_runs_subject'],
      [{ tries: -1 }, 'ck_agency_action_runs_tries'],
      [{ status: 'sending' }, 'ck_agency_action_runs_claimed'],
      [{ payload: [] }, 'ck_agency_action_runs_payload'],
    ];
    for (const [o, constraint] of refused) {
      await expect(insertRun(campaign, o), constraint).rejects.toMatchObject({ code: '23514', constraint });
    }
    for (const status of ['pending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled']) await insertRun(campaign, { status });
    await insertRun(campaign, { status: 'sending', claimed_at: new Date() });
  });

  it('the claim\'s and the campaign\'s indexes, each partial where the claim reads it', async () => {
    expect(await indexDef('idx_agency_action_runs_due')).toMatch(/\(next_attempt_at, id\) WHERE \(\(status\)::text = 'pending'::text\)/);
    expect(await indexDef('idx_agency_action_runs_lease')).toMatch(/\(claimed_at\) WHERE \(\(status\)::text = 'sending'::text\)/);
    expect(await indexDef('uq_agency_action_runs_attempt')).toMatch(/UNIQUE INDEX .* \(rule_id, attempt_id\) WHERE \(attempt_id IS NOT NULL\)/);
    expect(await indexDef('uq_agency_action_runs_transition')).toMatch(/UNIQUE INDEX .* \(campaign_id, rule_id, transition_at\) WHERE \(transition_at IS NOT NULL\)/);
    expect(await indexDef('idx_agency_action_runs_campaign')).toMatch(/\(campaign_id, created_at\)/);
    // The retention purge's walk (MV39): finished runs only.
    expect(await indexDef('idx_agency_action_runs_finished')).toMatch(/\(finished_at\) WHERE \(\(status\)::text = ANY/);
  });

  it('a campaign\'s runs go with it (the FK cascades)', async () => {
    const campaign = await insertCampaign();
    await insertRun(campaign);
    await pool().query('DELETE FROM agency_campaigns WHERE id = $1', [campaign.id]);
    expect((await pool().query('SELECT count(*)::int AS n FROM agency_action_runs')).rows[0].n).toBe(0);
  });

  it('down drops the table, then the column; up brings both back', async () => {
    await insertRun(await insertCampaign());
    // Down to before 0079, whatever later migrations there are (0082 indexes this table).
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf('0079_campaign_automation_rules.sql'));
    const { rowCount } = await pool().query(`SELECT 1 FROM pg_tables WHERE tablename = 'agency_action_runs'`);
    expect(rowCount).toBe(0);
    expect(await column('agency_campaigns', 'automation_rules')).toBeUndefined();
    await migrate('up');
    expect(await column('agency_campaigns', 'automation_rules')).toBeDefined();
    expect(await indexDef('uq_agency_action_runs_attempt')).toBeDefined();
  });
});
