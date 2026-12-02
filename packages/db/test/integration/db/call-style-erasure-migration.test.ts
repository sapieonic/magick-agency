// Real Postgres: migrations/0093_call_style_erasure.sql (docs/talking-style.md §10.8, TS26). globalSetup
// has applied every migration. A data-subject erasure (`agency_calls.analysis_status` becoming
// `deleted`) deletes the call's talking style row, its "Not right?" answers with it, and removes the call
// from every coaching plan's evidence, in the erasure's own transaction; nothing else fires it. Then down
// and up.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertWebrtcCall } from '../setup/factories.js';
import { ACCOUNT, insertCampaign, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const FILE = '0093_call_style_erasure.sql';

let tenantId: string;
let campaignId: string;
beforeEach(async () => {
  await truncateAll();
  tenantId = (await insertTenant()).id as string;
  campaignId = (await insertCampaign({ tenant_id: tenantId })).id as string;
});
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

/** A call leg with a scored talking style row and one "Not right?" answer on it. */
async function readCall(): Promise<string> {
  const call = await insertWebrtcCall({ tenant_id: tenantId, account_id: ACCOUNT, campaign_id: campaignId, analysis_status: 'completed' });
  await insertRow('agency_call_style', {
    call_id: call.id, tenant_id: tenantId, account_id: ACCOUNT, campaign_id: campaignId, agent_user_id: randomUUID(),
    call_kind: 'campaign', attempt_id: randomUUID(), attempt_number: 1, call_started_at: new Date(), talk_seconds: 120,
    status: 'scored', rubric_version: 1, measure_version: 1, timing_ok: true, agent_words: 10, customer_words: 8, scored_at: new Date(),
  });
  await insertRow('agency_style_moment_feedback', {
    tenant_id: tenantId, account_id: ACCOUNT, call_id: call.id, facet: 'acknowledged', turn_index: 1, verdict: 'wrong_line',
    rubric_version: 1, created_by: randomUUID(),
  });
  return call.id as string;
}

const evidence = (callId: string, facet = 'acknowledged') =>
  ({ call_id: callId, call_kind: 'campaign', facet, turn_index: 3, start_seconds: 12.5, kind: 'missed' });

async function planWith(items: unknown[], tenant = tenantId, campaign = campaignId): Promise<string> {
  const row = await insertRow('agency_coaching_plans', {
    tenant_id: tenant, account_id: ACCOUNT, campaign_id: campaign, agent_user_id: randomUUID(), created_by: randomUUID(),
    focus_facets: '{acknowledged}', baseline: '{}', shown: '{}', review_on: '2026-12-12', evidence: JSON.stringify(items),
  });
  return row.id;
}

const count = async (sql: string, params: unknown[]) => (await pool().query<{ n: number }>(sql, params)).rows[0]!.n;
const evidenceOf = async (planId: string) =>
  (await pool().query<{ evidence: Array<{ call_id: string }> }>('SELECT evidence FROM agency_coaching_plans WHERE id = $1', [planId])).rows[0]!.evidence;

describe('0093: Up and Down start with a 2 s lock timeout (it locks the hot agency_calls, db-hygiene.md)', () => {
  it.each(['up', 'down'] as const)('%s', (part) => {
    const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
    const body = part === 'up'
      ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
      : text.split(/^-- Down Migration/m)[1]!;
    expect(body.replace(/--.*$/gm, '').trim().split(';')[0]).toBe("SET LOCAL lock_timeout = '2s'");
  });
});

describe('0093: a data-subject erasure takes the call\'s talking style with it', () => {
  it('deletes the style row and its answers, and removes the call from plans\' evidence, keeping the rest', async () => {
    const erased = await readCall();
    const kept = await readCall();
    const planId = await planWith([evidence(erased), evidence(kept, 'empathy_shown'), evidence(erased, 'right_party')]);
    const other = await planWith([evidence(kept)]);

    await pool().query(
      `UPDATE agency_calls SET conversation_log = NULL, call_analysis = NULL, transcript_meta = NULL, analysis_status = 'deleted' WHERE id = $1`,
      [erased],
    );

    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [erased])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_style_moment_feedback WHERE call_id = $1', [erased])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [kept])).toBe(1);
    expect(await evidenceOf(planId)).toEqual([evidence(kept, 'empathy_shown')]);
    expect(await evidenceOf(other)).toEqual([evidence(kept)]);
  });

  it('a plan whose only evidence was the call keeps an empty list', async () => {
    const erased = await readCall();
    const planId = await planWith([evidence(erased)]);
    await pool().query(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [erased]);
    expect(await evidenceOf(planId)).toEqual([]);
  });

  it('fires on the move to deleted only: another status change, or another column, leaves the reading', async () => {
    const callId = await readCall();
    await pool().query(`UPDATE agency_calls SET analysis_status = 'failed' WHERE id = $1`, [callId]);
    await pool().query(`UPDATE agency_calls SET conversation_log = NULL WHERE id = $1`, [callId]);
    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [callId])).toBe(1);
  });

  it('is one transaction with the erasure: rolled back, the reading stays', async () => {
    const callId = await readCall();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [callId]);
      expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [callId])).toBe(1);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [callId])).toBe(1);
  });

  it('another tenant\'s plan is never touched', async () => {
    const erased = await readCall();
    const otherTenant = (await insertTenant()).id as string;
    const otherCampaign = (await insertCampaign({ tenant_id: otherTenant })).id as string;
    const planId = await planWith([evidence(erased)], otherTenant, otherCampaign);
    await pool().query(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [erased]);
    expect(await evidenceOf(planId)).toEqual([evidence(erased)]);
  });
});

describe('0093 down and up', () => {
  it('down drops the trigger and its function; up re-applies', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect(await count(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_agency_calls_style_erasure'`, [])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'agency_call_style_erasure'`, [])).toBe(0);
    } finally {
      await migrate('up');
    }
    expect(await count(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_agency_calls_style_erasure'`, [])).toBe(1);
  });
});
