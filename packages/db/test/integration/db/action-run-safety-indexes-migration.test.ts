// Real Postgres: migrations/0081_action_run_safety_indexes.sql (docs/integrations.md §8, MV53,
// MV54). globalSetup has applied every migration. Pins the two indexes the automation runs' safety
// checks read, by their definitions, that the per-contact cap's count and the pace's count can use
// them (the statements the server's action-run repository makes), the lock timeout, and down then up.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool } from '../setup/test-utils.js';

afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0081_action_run_safety_indexes.sql';
const CAP = 'idx_agency_action_runs_contact_cap';
const PACE = 'idx_agency_action_runs_pace';
const TENANT = '00000000-0000-0000-0000-000000000001';
const ACCOUNT = '00000000-0000-0000-0000-000000000002';

function statements(part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await getTestPool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef;
}

async function plan(sql: string, values: unknown[]): Promise<string> {
  const client = await getTestPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, values);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('0081 — the automation runs\' safety indexes', () => {
  it('Up and Down start with the lock timeout', () => {
    expect(statements('up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements('down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('the cap: keyed (tenant, account, number, template), partial on a WhatsApp run', async () => {
    expect(await indexDef(CAP)).toBe(
      `CREATE INDEX ${CAP} ON public.agency_action_runs USING btree (tenant_id, account_id, ((payload ->> 'to'::text)), ((payload ->> 'templateName'::text))) `
      + "WHERE ((action_kind)::text = 'whatsapp_template'::text)");
  });

  it('the pace: keyed (tenant, account, sent_at), partial on a sent run', async () => {
    expect(await indexDef(PACE)).toBe(
      `CREATE INDEX ${PACE} ON public.agency_action_runs USING btree (tenant_id, account_id, sent_at) WHERE (sent_at IS NOT NULL)`);
  });

  it("the cap's count and the pace's count can use them", async () => {
    expect(await plan(
      `SELECT count(*) FROM agency_action_runs r
        WHERE r.tenant_id = $1::uuid AND r.account_id = $2::uuid AND r.action_kind = 'whatsapp_template'
          AND r.payload->>'to' = $3 AND r.payload->>'templateName' = $4`,
      [TENANT, ACCOUNT, '+919800000001', 'payment_thanks'],
    )).toContain(CAP);
    expect(await plan(
      `SELECT count(*), min(sent_at) FROM agency_action_runs
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND sent_at > now() - interval '1 minute'`,
      [TENANT, ACCOUNT],
    )).toContain(PACE);
  });

  it('down drops both; up restores them', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await indexDef(CAP)).toBeUndefined();
      expect(await indexDef(PACE)).toBeUndefined();
    } finally {
      await migrate('up');
    }
    expect(await indexDef(CAP)).toBeDefined();
    expect(await indexDef(PACE)).toBeDefined();
  });
});
