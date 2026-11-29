// Real Postgres: migrations/0083_action_run_sends.sql and 0084_action_run_sends_validate.sql
// (docs/integrations.md §8, MV69–MV76, MV81, MV82).
// globalSetup has applied every migration. Pins the columns a run's send and its status checks
// keep, every CHECK both ways, the status check's due index by its definition and that the due read
// (the statement the server's action-run repository makes) can use it, the lock timeout, and down
// then up.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool } from '../setup/test-utils.js';
import { insertCampaign } from '../fixtures.js';

afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0083_action_run_sends.sql';
const DUE = 'idx_agency_action_runs_check_due';
const COLUMNS = ['request_id', 'error_code', 'retryable', 'key_ref', 'send_unclear', 'external_status', 'delivered_at', 'read_at', 'next_check_at', 'checks'];
const CHECKS = ['ck_agency_action_runs_external_status', 'ck_agency_action_runs_checks', 'ck_agency_action_runs_next_check'];
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

function statements(part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function columns(): Promise<Record<string, { data_type: string; is_nullable: string; column_default: string | null }>> {
  const { rows } = await q(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'agency_action_runs' AND column_name = ANY($1::text[])`, [COLUMNS]);
  return Object.fromEntries(rows.map((r) => [r.column_name, { data_type: r.data_type, is_nullable: r.is_nullable, column_default: r.column_default }]));
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await q(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef as string | undefined;
}

let campaignId: string;

beforeEach(async () => {
  await q('DELETE FROM agency_action_runs');
  campaignId = (await insertCampaign()).id as string;
});

/** Insert one run with `cols`; resolves to the error code, or null when it was written. */
async function insertRun(cols: Record<string, unknown>): Promise<string | null> {
  const base: Record<string, unknown> = {
    tenant_id: '00000000-0000-0000-0000-000000000001', account_id: '00000000-0000-0000-0000-000000000002', campaign_id: campaignId,
    rule_id: 'r', rule: '{}', trigger: 'call.dispositioned', call_type: 'campaign', action_kind: 'whatsapp_template',
    attempt_id: '00000000-0000-0000-0000-0000000000aa', payload: '{}', ...cols,
  };
  const names = Object.keys(base);
  try {
    await q(`INSERT INTO agency_action_runs (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(base));
    return null;
  } catch (err) {
    return (err as { constraint?: string }).constraint ?? (err as Error).message;
  } finally {
    await q('DELETE FROM agency_action_runs');
  }
}

describe('0083 — what a run\'s send and its status checks keep', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the columns: every one nullable but checks (0) and send_unclear (false)', async () => {
    const cols = await columns();
    expect(Object.keys(cols).sort()).toEqual([...COLUMNS].sort());
    for (const c of COLUMNS.filter((n) => n !== 'checks' && n !== 'send_unclear')) expect(cols[c]!.is_nullable, c).toBe('YES');
    expect(cols.checks).toMatchObject({ data_type: 'smallint', is_nullable: 'NO', column_default: '0' });
    expect(cols.send_unclear).toMatchObject({ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
    expect(cols.key_ref!.data_type).toBe('character varying');
    expect(cols.retryable!.data_type).toBe('boolean');
    expect(cols.next_check_at!.data_type).toBe('timestamp with time zone');
  });

  it('0083 adds the CHECKs NOT VALID; 0084 validates them (db-hygiene.md)', async () => {
    for (const name of CHECKS) expect(statements('up').some((st) => st.includes(name) && st.includes('NOT VALID')), name).toBe(true);
    const text = readFileSync(join(MIGRATIONS_DIR, '0084_action_run_sends_validate.sql'), 'utf8');
    for (const name of CHECKS) expect(text, name).toContain(`VALIDATE CONSTRAINT ${name}`);
    const { rows } = await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname`, [CHECKS]);
    expect(rows).toEqual([...CHECKS].sort().map((conname) => ({ conname, convalidated: true })));
  });

  it('external_status: one of v1\'s five, or none', async () => {
    for (const s of ['queued', 'sent', 'delivered', 'read', 'failed']) expect(await insertRun({ status: 'sent', external_status: s }), s).toBeNull();
    expect(await insertRun({ status: 'sent', external_status: 'bounced' })).toBe('ck_agency_action_runs_external_status');
  });

  it('checks: 0 to 1000', async () => {
    expect(await insertRun({ checks: 1000 })).toBeNull();
    expect(await insertRun({ checks: -1 })).toBe('ck_agency_action_runs_checks');
    expect(await insertRun({ checks: 1001 })).toBe('ck_agency_action_runs_checks');
  });

  it('next_check_at: only on a sent or delivered run MagickVoice gave an id', async () => {
    const at = new Date().toISOString();
    expect(await insertRun({ status: 'sent', external_id: 'm1', next_check_at: at })).toBeNull();
    expect(await insertRun({ status: 'delivered', external_id: 'm1', next_check_at: at })).toBeNull();
    expect(await insertRun({ status: 'read', external_id: 'm1', next_check_at: at })).toBe('ck_agency_action_runs_next_check');
    expect(await insertRun({ status: 'sent', next_check_at: at })).toBe('ck_agency_action_runs_next_check');
    expect(await insertRun({ status: 'pending', external_id: 'm1', next_check_at: at })).toBe('ck_agency_action_runs_next_check');
    expect(await insertRun({ status: 'read', external_id: 'm1' })).toBeNull();
  });

  it('the due index: (tenant_id, account_id, next_check_at, id), partial on a followed run; the per-account read uses it', async () => {
    expect(await indexDef(DUE)).toBe(
      `CREATE INDEX ${DUE} ON public.agency_action_runs USING btree (tenant_id, account_id, next_check_at, id) `
      + "WHERE ((next_check_at IS NOT NULL) AND ((status)::text = ANY ((ARRAY['sent'::character varying, 'delivered'::character varying])::text[])))");
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query(
        `EXPLAIN SELECT id FROM agency_action_runs
          WHERE tenant_id = '00000000-0000-0000-0000-000000000001' AND account_id = '00000000-0000-0000-0000-000000000002'
            AND next_check_at IS NOT NULL AND status IN ('sent', 'delivered') AND next_check_at <= now()
          ORDER BY next_check_at, id LIMIT 10 FOR UPDATE SKIP LOCKED`);
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(DUE);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('down drops the index and the columns; up restores them', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    // Down past 0084 (a no-op) and 0083.
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await indexDef(DUE)).toBeUndefined();
      expect(Object.keys(await columns())).toEqual([]);
    } finally {
      await migrate('up');
    }
    expect(await indexDef(DUE)).toBeDefined();
    expect(Object.keys(await columns())).toHaveLength(COLUMNS.length);
  });
});
