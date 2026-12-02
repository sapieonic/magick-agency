// Real Postgres: migrations/0090_call_style.sql, 0091_coaching_plans.sql and
// 0092_style_moment_feedback.sql (docs/talking-style.md §10.2; wire shapes in
// packages/contracts/src/api/agency/coaching.ts). globalSetup has applied every migration. Pins each
// table's columns, every CHECK both ways, the one-active-plan unique index under concurrent creates,
// the cascades, the indexes and the plans that read them, the lock timeout on Up and Down, then down
// and up again.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, insertCampaign, insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();
const FILES = ['0090_call_style.sql', '0091_coaching_plans.sql', '0092_style_moment_feedback.sql'] as const;

let tenantId: string;
let campaignId: string;
beforeEach(async () => {
  await truncateAll();
  tenantId = (await insertTenant()).id as string;
  campaignId = (await insertCampaign({ tenant_id: tenantId })).id as string;
});
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const refused = (constraint: string) => ({ code: '23514', constraint });

async function columns(table: string) {
  const { rows } = await pool().query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return rows.map((r) => `${r.column_name} ${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`);
}

async function indexDef(name: string): Promise<string | undefined> {
  const { rows } = await pool().query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [name]);
  return rows[0]?.indexdef;
}

async function planOf(sql: string, params: unknown[]): Promise<string> {
  const client: PoolClient = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${sql}`, params);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

function statements(file: string, part: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const body = part === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return body.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

const count = async (table: string) => (await pool().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

/** A valid scored dialler call's style row. */
function style(o: Record<string, unknown> = {}) {
  return insertRow('agency_call_style', {
    call_id: randomUUID(),
    tenant_id: tenantId,
    account_id: ACCOUNT,
    campaign_id: campaignId,
    agent_user_id: randomUUID(),
    call_kind: 'campaign',
    attempt_id: randomUUID(),
    attempt_number: 1,
    call_started_at: new Date('2026-11-24T06:12:00Z'),
    talk_seconds: 245,
    status: 'scored',
    rubric_version: 1,
    measure_version: 1,
    timing_ok: true,
    agent_words: 410,
    customer_words: 220,
    scored_at: new Date('2026-11-24T06:20:00Z'),
    ...o,
  });
}

/** A row decided at enqueue and never read. */
const unread = (status: string, o: Record<string, unknown> = {}) =>
  style({ status, timing_ok: null, agent_words: null, customer_words: null, scored_at: null, ...o });

const FOCUS = '{open_question_early,objections_answered,talk_share}';

/** A valid active plan for one agent on the campaign. */
function plan(o: Record<string, unknown> = {}) {
  return insertRow('agency_coaching_plans', {
    tenant_id: tenantId,
    account_id: ACCOUNT,
    campaign_id: campaignId,
    agent_user_id: randomUUID(),
    created_by: randomUUID(),
    focus_facets: FOCUS,
    baseline: JSON.stringify({ from: '2026-11-01', to: '2026-11-28', rubric_version: 1 }),
    shown: JSON.stringify({ verdict: { code: 'clear' } }),
    review_on: '2026-12-12',
    ...o,
  });
}

describe('0090–0092: Up and Down start with the lock timeout', () => {
  it.each(FILES)('%s', (file) => {
    expect(statements(file, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(statements(file, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });
});

describe('0090 — agency_call_style', () => {
  it('the columns of §10.2 (no conduct flag, D9), and a scored row takes its defaults', async () => {
    expect(await columns('agency_call_style')).toEqual([
      'call_id uuid not null',
      'tenant_id uuid not null',
      'account_id uuid not null',
      'campaign_id uuid not null',
      'agent_user_id uuid not null',
      'call_kind character varying not null',
      'attempt_id uuid',
      'attempt_number integer',
      'call_started_at timestamp with time zone not null',
      'talk_seconds integer not null',
      'status character varying not null',
      'rubric_version smallint not null',
      'measure_version smallint not null',
      'timing_ok boolean',
      'detected_language text',
      'agent_talk_seconds real',
      'customer_talk_seconds real',
      'agent_words integer',
      'customer_words integer',
      'longest_stretch_seconds real',
      'longest_stretch_at real',
      'long_pauses smallint',
      'greeted boolean',
      'gave_name boolean',
      'gave_company boolean',
      'gave_reason boolean',
      'right_party smallint',
      'open_questions smallint',
      'closed_questions smallint',
      'open_question_early boolean',
      'acknowledged boolean',
      'hardship boolean',
      'empathy_shown boolean',
      'objections_raised smallint',
      'objections_answered smallint',
      'language_match boolean',
      'commitment_asked boolean',
      'next_step_confirmed boolean',
      'mood_shift real',
      "moments jsonb not null default '[]'::jsonb",
      'prompt_tokens integer',
      'completion_tokens integer',
      'created_at timestamp with time zone not null default now()',
      'scored_at timestamp with time zone',
    ]);
    const row = await style();
    expect(row).toMatchObject({ moments: [], status: 'scored' });
    expect(row.created_at).toBeInstanceOf(Date);
  });

  it('call kinds: a dialler call with its attempt, a soft-phone call with none; never inbound (D7)', async () => {
    await style({ call_kind: 'manual', attempt_id: null, attempt_number: null });
    await expect(style({ call_kind: 'inbound', attempt_id: null, attempt_number: null })).rejects.toMatchObject(refused('ck_agency_call_style_kind'));
    await expect(style({ attempt_id: null })).rejects.toMatchObject(refused('ck_agency_call_style_attempt'));
    await expect(style({ attempt_number: 0 })).rejects.toMatchObject(refused('ck_agency_call_style_attempt'));
    await expect(style({ call_kind: 'manual', attempt_number: null })).rejects.toMatchObject(refused('ck_agency_call_style_attempt'));
  });

  it('statuses: queued and each outcome, capped and not_sampled included; nothing else', async () => {
    for (const s of ['queued', 'no_speakers', 'too_short', 'capped', 'not_sampled', 'failed']) await unread(s);
    await expect(unread('pending')).rejects.toMatchObject(refused('ck_agency_call_style_status'));
    // A scored row carries its measured figures and when it was read.
    await expect(style({ scored_at: null })).rejects.toMatchObject(refused('ck_agency_call_style_scored'));
    await expect(style({ timing_ok: null })).rejects.toMatchObject(refused('ck_agency_call_style_scored'));
    await expect(style({ agent_words: null })).rejects.toMatchObject(refused('ck_agency_call_style_scored'));
  });

  it('versions from 1, non-negative talk and counts, right_party 1, 0 or NULL', async () => {
    await expect(style({ rubric_version: 0 })).rejects.toMatchObject(refused('ck_agency_call_style_versions'));
    await expect(style({ measure_version: 0 })).rejects.toMatchObject(refused('ck_agency_call_style_versions'));
    await expect(style({ talk_seconds: -1 })).rejects.toMatchObject(refused('ck_agency_call_style_talk_seconds'));
    await expect(style({ longest_stretch_seconds: -0.5 })).rejects.toMatchObject(refused('ck_agency_call_style_measured'));
    await expect(style({ long_pauses: -1 })).rejects.toMatchObject(refused('ck_agency_call_style_measured'));
    await expect(style({ open_questions: -1 })).rejects.toMatchObject(refused('ck_agency_call_style_counts'));
    await style({ right_party: 0 });
    await style({ right_party: 1 });
    await expect(style({ right_party: 2 })).rejects.toMatchObject(refused('ck_agency_call_style_right_party'));
    await expect(style({ prompt_tokens: -1 })).rejects.toMatchObject(refused('ck_agency_call_style_tokens'));
    await expect(style({ detected_language: 'x'.repeat(33) })).rejects.toMatchObject(refused('ck_agency_call_style_language'));
  });

  it('objections answered never exceed those raised; empathy only with a hardship; mood −2 to 2', async () => {
    await style({ objections_raised: 2, objections_answered: 2 });
    await expect(style({ objections_raised: 2, objections_answered: 3 })).rejects.toMatchObject(refused('ck_agency_call_style_objections'));
    await expect(style({ objections_answered: 0 })).rejects.toMatchObject(refused('ck_agency_call_style_objections'));
    await style({ hardship: true, empathy_shown: false });
    await style({ hardship: false, empathy_shown: null });
    await expect(style({ hardship: false, empathy_shown: true })).rejects.toMatchObject(refused('ck_agency_call_style_empathy'));
    await expect(style({ empathy_shown: true })).rejects.toMatchObject(refused('ck_agency_call_style_empathy'));
    await style({ mood_shift: -2 });
    await style({ mood_shift: 2 });
    await expect(style({ mood_shift: 2.1 })).rejects.toMatchObject(refused('ck_agency_call_style_mood'));
  });

  it('moments: an array of at most 16 objects, and none on a row that was not scored', async () => {
    const moment = { facet: 'objections_answered', kind: 'missed', turn_index: 7, start_seconds: 78.2 };
    await style({ moments: JSON.stringify(Array.from({ length: 16 }, () => moment)) });
    await expect(style({ moments: JSON.stringify(Array.from({ length: 17 }, () => moment)) })).rejects.toMatchObject(refused('ck_agency_call_style_moments'));
    await expect(style({ moments: JSON.stringify(moment) })).rejects.toMatchObject(refused('ck_agency_call_style_moments'));
    await expect(style({ moments: JSON.stringify([moment, 7]) })).rejects.toMatchObject(refused('ck_agency_call_style_moments'));
    await expect(unread('failed', { moments: JSON.stringify([moment]) })).rejects.toMatchObject(refused('ck_agency_call_style_moments'));
  });

  it('one row per call', async () => {
    const callId = randomUUID();
    await style({ call_id: callId });
    await expect(unread('capped', { call_id: callId })).rejects.toMatchObject({ code: '23505' });
  });

  it('no foreign key: a row outlives nothing but its call (the call tables\' rule)', async () => {
    const { rows } = await pool().query(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'agency_call_style'::regclass AND contype = 'f'`);
    expect(rows).toEqual([]);
  });

  it('the indexes, as defined, and the plans that read them', async () => {
    expect(await indexDef('idx_agency_call_style_campaign_scored')).toBe(
      "CREATE INDEX idx_agency_call_style_campaign_scored ON public.agency_call_style USING btree (tenant_id, campaign_id, call_started_at) WHERE ((status)::text = 'scored'::text)");
    expect(await indexDef('idx_agency_call_style_campaign_unscored')).toBe(
      "CREATE INDEX idx_agency_call_style_campaign_unscored ON public.agency_call_style USING btree (tenant_id, campaign_id, call_started_at) WHERE ((status)::text <> 'scored'::text)");
    expect(await indexDef('idx_agency_call_style_agent')).toBe(
      'CREATE INDEX idx_agency_call_style_agent ON public.agency_call_style USING btree (tenant_id, agent_user_id, call_started_at)');
    expect(await indexDef('idx_agency_call_style_taken')).toBe(
      "CREATE INDEX idx_agency_call_style_taken ON public.agency_call_style USING btree (tenant_id, created_at) WHERE ((status)::text = ANY ((ARRAY['queued'::character varying, 'scored'::character varying, 'no_speakers'::character varying, 'failed'::character varying])::text[]))");
    const from = new Date('2026-11-01T00:00:00Z');
    const to = new Date('2026-11-29T00:00:00Z');
    expect(await planOf(
      `SELECT count(*) FROM agency_call_style
        WHERE tenant_id = $1::uuid AND campaign_id = $2::uuid AND call_started_at >= $3 AND call_started_at < $4 AND status = 'scored'`, [tenantId, campaignId, from, to])).toMatch(/idx_agency_call_style_campaign_scored/);
    expect(await planOf(
      `SELECT count(*) FROM agency_call_style
        WHERE tenant_id = $1::uuid AND campaign_id = $2::uuid AND call_started_at >= $3 AND call_started_at < $4 AND status <> 'scored'`, [tenantId, campaignId, from, to])).toMatch(/idx_agency_call_style_campaign_unscored/);
    expect(await planOf(
      `SELECT call_id FROM agency_call_style WHERE tenant_id = $1::uuid AND agent_user_id = $2::uuid AND call_started_at >= $3
        ORDER BY call_started_at DESC LIMIT 12`, [tenantId, randomUUID(), from])).toMatch(/idx_agency_call_style_agent/);
    expect(await planOf(
      `SELECT count(*) FROM agency_call_style
        WHERE tenant_id = $1::uuid AND created_at >= $2 AND status IN ('queued', 'scored', 'no_speakers', 'failed')`,
      [tenantId, from])).toMatch(/idx_agency_call_style_taken/);
    // The retention purge's cutoff across every tenant (apps/server/src/maintenance/retention-purge.ts).
    expect(await indexDef('idx_agency_call_style_started')).toBe(
      'CREATE INDEX idx_agency_call_style_started ON public.agency_call_style USING btree (call_started_at)');
    expect(await planOf(
      `SELECT call_id FROM agency_call_style WHERE call_started_at < $1 LIMIT 500 FOR UPDATE SKIP LOCKED`, [from])).toMatch(/idx_agency_call_style_started/);
  });
});

describe('0091 — agency_coaching_plans', () => {
  it('the columns of §10.2, without shared_at or acknowledged_at (D1), and a plan takes its defaults', async () => {
    expect(await columns('agency_coaching_plans')).toEqual([
      'id uuid not null default gen_random_uuid()',
      'tenant_id uuid not null',
      'account_id uuid not null',
      'campaign_id uuid not null',
      'agent_user_id uuid not null',
      'created_by uuid not null',
      "status character varying not null default 'active'::character varying",
      'focus_facets ARRAY not null',
      "aims jsonb not null default '[]'::jsonb",
      'baseline jsonb not null',
      'shown jsonb not null',
      'note text',
      "evidence jsonb not null default '[]'::jsonb",
      'review_on date not null',
      'review_note text',
      'reviewed_at timestamp with time zone',
      'closed_at timestamp with time zone',
      'created_at timestamp with time zone not null default now()',
      'updated_at timestamp with time zone not null default now()',
    ]);
    expect(await plan()).toMatchObject({
      status: 'active', focus_facets: ['open_question_early', 'objections_answered', 'talk_share'], aims: [], evidence: [], note: null, closed_at: null,
    });
  });

  it('focus: 1 to 3 distinct judged facets', async () => {
    await plan({ focus_facets: '{acknowledged}' });
    await plan({ focus_facets: '{longest_stretch,commitment_asked}' });
    for (const bad of ['{}', '{a,b,c,d}', '{acknowledged,opening_complete,right_party,talk_share}', '{pace_wpm}', '{mood_shift}',
      '{conduct_flag}', '{acknowledged,acknowledged}', '{acknowledged,talk_share,acknowledged}', '{acknowledged,NULL}', '{{acknowledged},{talk_share}}']) {
      await expect(plan({ focus_facets: bad }), bad).rejects.toMatchObject(refused('ck_agency_coaching_plans_focus'));
    }
  });

  it('status and closed_at go together', async () => {
    await plan({ status: 'completed', closed_at: new Date() });
    await plan({ status: 'cancelled', closed_at: new Date() });
    await expect(plan({ status: 'shared', closed_at: new Date() })).rejects.toMatchObject(refused('ck_agency_coaching_plans_status'));
    await expect(plan({ status: 'completed' })).rejects.toMatchObject(refused('ck_agency_coaching_plans_closed'));
    await expect(plan({ closed_at: new Date() })).rejects.toMatchObject(refused('ck_agency_coaching_plans_closed'));
  });

  it('aims and evidence are arrays of objects (3 and 12 at most); baseline and shown objects', async () => {
    const aim = { facet: 'talk_share', target: 0.6 };
    await plan({ aims: JSON.stringify([aim, aim, aim]) });
    await expect(plan({ aims: JSON.stringify([aim, aim, aim, aim]) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_aims'));
    await expect(plan({ aims: JSON.stringify(aim) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_aims'));
    const call = { call_id: randomUUID(), call_kind: 'campaign', facet: 'talk_share', turn_index: 3, start_seconds: 12, kind: 'missed' };
    await plan({ evidence: JSON.stringify(Array.from({ length: 12 }, () => call)) });
    await expect(plan({ evidence: JSON.stringify(Array.from({ length: 13 }, () => call)) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_evidence'));
    await expect(plan({ evidence: JSON.stringify(['x']) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_evidence'));
    await expect(plan({ baseline: '[]' })).rejects.toMatchObject(refused('ck_agency_coaching_plans_baseline'));
    await expect(plan({ shown: '"clear"' })).rejects.toMatchObject(refused('ck_agency_coaching_plans_shown'));
  });

  it('the note and the review note: trimmed, 1 to 500 characters, or NULL', async () => {
    await plan({ note: 'x'.repeat(500), review_note: 'Keep going' });
    await expect(plan({ note: 'x'.repeat(501) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_note'));
    await expect(plan({ note: '' })).rejects.toMatchObject(refused('ck_agency_coaching_plans_note'));
    await expect(plan({ note: ' Rohit' })).rejects.toMatchObject(refused('ck_agency_coaching_plans_note'));
    await expect(plan({ review_note: 'x'.repeat(501) })).rejects.toMatchObject(refused('ck_agency_coaching_plans_review_note'));
  });

  it('one ACTIVE plan per agent and campaign, also under concurrent creates (D11)', async () => {
    const agent = randomUUID();
    await plan({ agent_user_id: agent });
    await expect(plan({ agent_user_id: agent })).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_coaching_plans_active' });
    // Closed plans do not count; another campaign does not either.
    await pool().query(`UPDATE agency_coaching_plans SET status = 'completed', closed_at = now() WHERE agent_user_id = $1`, [agent]);
    const other = (await insertCampaign({ tenant_id: tenantId })).id as string;
    await plan({ agent_user_id: agent, campaign_id: other });

    const racer = randomUUID();
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => plan({ agent_user_id: racer })));
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    for (const s of settled.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) {
      expect(s.reason).toMatchObject({ code: '23505', constraint: 'uq_agency_coaching_plans_active' });
    }
    expect(await indexDef('uq_agency_coaching_plans_active')).toBe(
      "CREATE UNIQUE INDEX uq_agency_coaching_plans_active ON public.agency_coaching_plans USING btree (tenant_id, campaign_id, agent_user_id) WHERE ((status)::text = 'active'::text)");
  });

  it('a plan names a real campaign; deleting the campaign or the tenant deletes its plans', async () => {
    await expect(plan({ campaign_id: randomUUID() })).rejects.toMatchObject({ code: '23503' });
    await plan();
    await pool().query('DELETE FROM agency_campaigns WHERE id = $1', [campaignId]);
    expect(await count('agency_coaching_plans')).toBe(0);
    await plan({ campaign_id: (await insertCampaign({ tenant_id: tenantId })).id });
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    expect(await count('agency_coaching_plans')).toBe(0);
  });

  it('the listing indexes, as defined, and the plans that read them', async () => {
    expect(await indexDef('idx_agency_coaching_plans_account')).toBe(
      'CREATE INDEX idx_agency_coaching_plans_account ON public.agency_coaching_plans USING btree (tenant_id, account_id, created_at DESC)');
    expect(await indexDef('idx_agency_coaching_plans_agent')).toBe(
      'CREATE INDEX idx_agency_coaching_plans_agent ON public.agency_coaching_plans USING btree (tenant_id, agent_user_id, created_at DESC)');
    expect(await indexDef('idx_agency_coaching_plans_campaign')).toBe(
      'CREATE INDEX idx_agency_coaching_plans_campaign ON public.agency_coaching_plans USING btree (campaign_id)');
    expect(await planOf(
      `SELECT id FROM agency_coaching_plans WHERE tenant_id = $1::uuid AND account_id = $2::uuid ORDER BY created_at DESC LIMIT 50`,
      [tenantId, ACCOUNT])).toMatch(/idx_agency_coaching_plans_account/);
    expect(await planOf(
      `SELECT id FROM agency_coaching_plans WHERE tenant_id = $1::uuid AND campaign_id = $2::uuid AND agent_user_id = $3::uuid AND status = 'active'`,
      [tenantId, campaignId, randomUUID()])).toMatch(/uq_agency_coaching_plans_active/);
  });
});

describe('0092 — agency_style_moment_feedback', () => {
  async function feedback(callId: string, o: Record<string, unknown> = {}) {
    return insertRow('agency_style_moment_feedback', {
      tenant_id: tenantId,
      account_id: ACCOUNT,
      call_id: callId,
      facet: 'objections_answered',
      turn_index: 7,
      verdict: 'did_happen',
      rubric_version: 1,
      created_by: randomUUID(),
      ...o,
    });
  }

  it('the columns of §10.2', async () => {
    expect(await columns('agency_style_moment_feedback')).toEqual([
      'id uuid not null default gen_random_uuid()',
      'tenant_id uuid not null',
      'account_id uuid not null',
      'call_id uuid not null',
      'facet character varying not null',
      'turn_index integer not null',
      'verdict character varying not null',
      'rubric_version smallint not null',
      'created_by uuid not null',
      'created_at timestamp with time zone not null default now()',
    ]);
  });

  it('a model facet, a turn from 0, one of the three verdicts, a version from 1', async () => {
    const callId = (await style()).call_id as string;
    for (const verdict of ['looks_right', 'did_happen', 'did_not_happen', 'wrong_line']) await feedback(callId, { verdict, created_by: randomUUID() });
    await feedback(callId, { facet: 'right_party', turn_index: 0 });
    await expect(feedback(callId, { facet: 'talk_share' })).rejects.toMatchObject(refused('ck_agency_style_moment_feedback_facet'));
    await expect(feedback(callId, { facet: 'pace_wpm' })).rejects.toMatchObject(refused('ck_agency_style_moment_feedback_facet'));
    await expect(feedback(callId, { turn_index: -1 })).rejects.toMatchObject(refused('ck_agency_style_moment_feedback_turn'));
    await expect(feedback(callId, { verdict: 'agree' })).rejects.toMatchObject(refused('ck_agency_style_moment_feedback_verdict'));
    await expect(feedback(callId, { rubric_version: 0 })).rejects.toMatchObject(refused('ck_agency_style_moment_feedback_version'));
  });

  it('one answer per call, facet and supervisor; the feedback needs a style row and goes with it', async () => {
    const callId = (await style()).call_id as string;
    const me = randomUUID();
    await feedback(callId, { created_by: me });
    await expect(feedback(callId, { created_by: me, verdict: 'wrong_line' })).rejects.toMatchObject({ code: '23505', constraint: 'uq_agency_style_moment_feedback' });
    await feedback(callId, { created_by: me, facet: 'acknowledged' });
    await expect(feedback(randomUUID())).rejects.toMatchObject({ code: '23503' });
    await pool().query('DELETE FROM agency_call_style WHERE call_id = $1', [callId]);
    expect(await count('agency_style_moment_feedback')).toBe(0);
  });

  it('the indexes, as defined, and the demotion count\'s plan', async () => {
    expect(await indexDef('uq_agency_style_moment_feedback')).toBe(
      'CREATE UNIQUE INDEX uq_agency_style_moment_feedback ON public.agency_style_moment_feedback USING btree (call_id, facet, created_by)');
    expect(await indexDef('idx_agency_style_moment_feedback_tenant')).toBe(
      'CREATE INDEX idx_agency_style_moment_feedback_tenant ON public.agency_style_moment_feedback USING btree (tenant_id, rubric_version, facet)');
    expect(await planOf(
      `SELECT facet, count(*) FROM agency_style_moment_feedback WHERE tenant_id = $1::uuid AND rubric_version = 1 GROUP BY facet`,
      [tenantId])).toMatch(/idx_agency_style_moment_feedback_tenant/);
  });
});

describe('0092 — agency_style_facet_demotions (TS24: sticky until the checklist changes)', () => {
  const demote = (o: Record<string, unknown> = {}) => insertRow('agency_style_facet_demotions', {
    tenant_id: tenantId, rubric_version: 1, facet: 'acknowledged', ...o,
  });

  it('the columns: a tenant, a checklist version and a facet, with when', async () => {
    expect(await columns('agency_style_facet_demotions')).toEqual([
      'tenant_id uuid not null',
      'rubric_version smallint not null',
      'facet character varying not null',
      'demoted_at timestamp with time zone not null default now()',
    ]);
  });

  it('one row per tenant, version and facet; a model facet; a version from 1; goes with its tenant, never with the answers', async () => {
    await demote();
    await expect(demote()).rejects.toMatchObject({ code: '23505', constraint: 'pk_agency_style_facet_demotions' });
    await demote({ rubric_version: 2 });
    await expect(demote({ facet: 'talk_share' })).rejects.toMatchObject(refused('ck_agency_style_facet_demotions_facet'));
    await expect(demote({ rubric_version: 0, facet: 'right_party' })).rejects.toMatchObject(refused('ck_agency_style_facet_demotions_version'));
    // The answers that led to it may go (the purge, an erasure): the demotion stays.
    const callId = (await style()).call_id as string;
    await insertRow('agency_style_moment_feedback', {
      tenant_id: tenantId, account_id: ACCOUNT, call_id: callId, facet: 'acknowledged', turn_index: 1, verdict: 'wrong_line', rubric_version: 1, created_by: randomUUID(),
    });
    await pool().query('DELETE FROM agency_call_style WHERE call_id = $1', [callId]);
    expect(await count('agency_style_moment_feedback')).toBe(0);
    expect(await count('agency_style_facet_demotions')).toBe(2);
    await pool().query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    expect(await count('agency_style_facet_demotions')).toBe(0);
  });
});

describe('0090–0092 down and up', () => {
  it('down drops the four tables; up re-applies', async () => {
    const callId = (await style()).call_id as string;
    await plan();
    await insertRow('agency_style_moment_feedback', {
      tenant_id: tenantId, account_id: ACCOUNT, call_id: callId, facet: 'acknowledged', turn_index: 1, verdict: 'wrong_line', rubric_version: 1, created_by: randomUUID(),
    });
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await migrate('down', files.length - files.indexOf(FILES[0]));
    try {
      const { rows } = await pool().query(
        `SELECT tablename FROM pg_tables WHERE tablename IN ('agency_call_style', 'agency_coaching_plans', 'agency_style_moment_feedback', 'agency_style_facet_demotions')`);
      expect(rows).toEqual([]);
    } finally {
      await migrate('up');
    }
    expect((await columns('agency_call_style')).length).toBe(44);
    expect((await columns('agency_coaching_plans')).length).toBe(19);
    expect((await columns('agency_style_moment_feedback')).length).toBe(10);
    expect((await columns('agency_style_facet_demotions')).length).toBe(4);
    expect(await indexDef('uq_agency_coaching_plans_active')).toBeDefined();
  });
});
