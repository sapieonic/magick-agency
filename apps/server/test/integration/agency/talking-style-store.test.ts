import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * Talking style's store on real Postgres (docs/talking-style.md §10.2, §10.3, §10.5, TS25, TS28):
 *
 *  - the spread daily cap under concurrent enqueues: never more taken than the allowance, the
 *    count and the insert one critical section per tenant; calls taken yesterday do not count; a
 *    duplicate decision keeps the first, says it did not write it, and the gate counts nothing for
 *    it; a place whose job was never enqueued is given back;
 *  - the reading moves only a `queued` row (a rerun, and an erased call, are no-ops);
 *  - feedback: one answer per call, facet and supervisor; the demotion count;
 *  - plans: one active plan per agent and campaign under concurrent creates; only an active plan changes;
 *  - the read's statements are planned on the style table's indexes (`EXPLAIN`).
 */

import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import { closeTestPool, getTestPool, TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  agencyCallStyleRepository as styles,
  agencyCoachingPlanRepository as plans,
  agencyCoachingReadRepository as reads,
  STYLE_TAKEN_SINCE_SQL,
  type CallStyleSubject,
} from '../../../src/db/repositories/agency.repository.js';
import { decideTalkingStyle, styleCapTerms } from '../../../src/analysis/talking-style-gate.js';
import { STYLE_CAP_TIMEZONE } from '@magick-agency/contracts/api/agency/coaching';
import * as analysisMetrics from '@magick-agency/observability/metrics/analysis';

const tenant = randomUUID();
const account = randomUUID();
const campaign = randomUUID();
const agent = randomUUID();
const q = (sql: string, v: unknown[] = []) => getTestPool().query(sql, v);

function subject(o: Partial<CallStyleSubject> = {}): CallStyleSubject {
  return {
    call_id: randomUUID(), tenant_id: tenant, account_id: account, campaign_id: campaign, agent_user_id: agent,
    call_kind: 'campaign', attempt_id: randomUUID(), attempt_number: 1, call_started_at: new Date(), ...o,
  };
}

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 12 });
  await truncateAll();
  await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [tenant, `t-${tenant.slice(0, 8)}`]);
  await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'A', $3, '{}', 'active')`, [account, tenant, `a-${account.slice(0, 8)}`]);
  await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, telephony_provider, status, default_timezone)
           VALUES ($1, $2, $3, 'C', ARRAY['+919000000001'], 'voicelink', 'running', 'Asia/Kolkata')`, [campaign, tenant, account]);
});

beforeEach(async () => {
  await q('DELETE FROM agency_style_moment_feedback');
  await q('DELETE FROM agency_call_style');
  await q('DELETE FROM agency_coaching_plans');
});

afterAll(async () => {
  await closePool();
  await closeTestPool();
});

const taken = async () => (await q(STYLE_TAKEN_SINCE_SQL, [tenant, new Date(Date.now() - 86_400_000)])).rows[0]!.n as number;

describe('the spread daily cap (TS25, D8)', () => {
  it('concurrent enqueues never take more than the allowance: the count and the insert are one critical section', async () => {
    const terms = { dayStart: new Date(Date.now() - 3600_000), allowance: 10 };
    const decisions = await Promise.all(Array.from({ length: 40 }, () => styles.takeOrCap(subject(), 120, terms)));
    expect(decisions.filter((d) => d.status === 'queued')).toHaveLength(10);
    expect(decisions.filter((d) => d.status === 'capped')).toHaveLength(30);
    expect(decisions.every((d) => d.inserted)).toBe(true);
    expect(await taken()).toBe(10);
  });

  it('the allowance spreads through the calling day: early in the day it is a few calls, not the whole cap', async () => {
    // 9:00 AM in Kolkata: one of the thirteen calling hours gone, ⌊200 / 13⌋ = 15.
    const nine = new Date('2026-11-24T03:30:00Z');
    const terms = styleCapTerms(200, nine, 'Asia/Kolkata')!;
    expect(terms.allowance).toBe(15);
    const decisions: string[] = [];
    for (let i = 0; i < 20; i++) decisions.push((await styles.takeOrCap(subject(), 120, { ...terms, dayStart: new Date(Date.now() - 3600_000) })).status);
    expect(decisions.filter((d) => d === 'queued')).toHaveLength(15);
    expect(decisions.slice(15)).toEqual(['capped', 'capped', 'capped', 'capped', 'capped']);
  });

  it('only calls TAKEN since local midnight count: yesterday\'s, and capped or unsampled ones, do not', async () => {
    const yesterday = subject();
    await styles.takeOrCap(yesterday, 120, { dayStart: new Date(Date.now() - 3600_000), allowance: 100 });
    await q(`UPDATE agency_call_style SET created_at = now() - interval '2 days' WHERE call_id = $1`, [yesterday.call_id]);
    await styles.decide(subject(), 120, 'not_sampled');
    await styles.decide(subject(), 10, 'too_short');
    await styles.takeOrCap(subject(), 120, { dayStart: new Date(Date.now() - 3600_000), allowance: 0 });
    expect((await styles.takeOrCap(subject(), 120, { dayStart: new Date(Date.now() - 3600_000), allowance: 1 })).status).toBe('queued');
  });

  it('one clock per tenant: campaigns in two zones share one day and one allowance (TS25)', async () => {
    const newYork = randomUUID();
    await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, telephony_provider, status, default_timezone)
             VALUES ($1, $2, $3, 'NY', ARRAY['+919000000001'], 'voicelink', 'running', 'America/New_York')`, [newYork, tenant, account]);
    // 12:00 noon in Kolkata is 1:30 AM in New York: on a per-campaign clock New York would have no
    // allowance at all, and its "today" would start eleven hours later than Kolkata's.
    const noon = new Date('2026-11-24T06:30:00Z');
    const decisions: string[] = [];
    for (let i = 0; i < 12; i++) {
      const s = subject({ campaign_id: i % 2 === 0 ? campaign : newYork });
      const d = await decideTalkingStyle({ callId: s.call_id, tenantId: tenant, talkTimeSeconds: 120 }, {
        flags: async () => ({ enabled: true, samplePercent: 100, dailyCap: 13 }),
        subject: async () => s,
        decide: (sub, talk, status) => styles.decide(sub, talk, status),
        takeOrCap: (sub, talk, cap) => styles.takeOrCap(sub, talk, cap),
        minTalkSeconds: () => 30,
        now: () => noon,
        flagsUnreadable: () => undefined,
      });
      decisions.push(`${i % 2 === 0 ? 'IN' : 'NY'}:${d.status}`);
    }
    // ⌊13 × 4/13⌋ = 4 for the tenant, taken by whichever campaign's calls came first, New York's too.
    expect(decisions.filter((d) => d.endsWith(':queued'))).toEqual(['IN:queued', 'NY:queued', 'IN:queued', 'NY:queued']);
    expect(decisions.slice(4).every((d) => d.endsWith(':capped'))).toBe(true);
    // Settings' "used today" counts on the same clock: the tenant's four, all of this account.
    const client = await getTestPool().connect();
    try {
      expect(await styles.takenSince(client, tenant, account, styleCapTerms(13, noon, STYLE_CAP_TIMEZONE)!.dayStart)).toEqual({ tenant: 4, account: 4 });
      expect(await styles.takenSince(client, tenant, randomUUID(), styleCapTerms(13, noon, STYLE_CAP_TIMEZONE)!.dayStart)).toEqual({ tenant: 4, account: 0 });
    } finally {
      client.release();
    }
  });

  it('a duplicate decision keeps the first and says it did not write it; a place given back no longer counts', async () => {
    const s = subject();
    const terms = { dayStart: new Date(Date.now() - 3600_000), allowance: 1 };
    expect(await styles.takeOrCap(s, 120, terms)).toEqual({ status: 'queued', inserted: true });
    expect(await styles.takeOrCap(s, 120, terms)).toEqual({ status: 'queued', inserted: false });
    expect(await styles.decide(s, 120, 'not_sampled')).toEqual({ status: 'queued', inserted: false });
    const capped = subject();
    expect(await styles.takeOrCap(capped, 120, terms)).toEqual({ status: 'capped', inserted: true });
    expect(await styles.takeOrCap(capped, 120, terms)).toEqual({ status: 'capped', inserted: false });
    const short = subject();
    expect(await styles.decide(short, 10, 'too_short')).toEqual({ status: 'too_short', inserted: true });
    expect(await styles.decide(short, 10, 'too_short')).toEqual({ status: 'too_short', inserted: false });
    expect(await styles.release(s.call_id)).toBe(true);
    expect((await styles.takeOrCap(subject(), 120, terms)).status).toBe('queued');
  });

  it('GUARD a second finalisation through the real gate counts nothing: no status, no cap reached (§10.9 n)', async () => {
    const calls = vi.spyOn(analysisMetrics.agencyStyleCallsTotal, 'inc');
    const capReached = vi.spyOn(analysisMetrics.agencyStyleCapReachedTotal, 'inc');
    const late = new Date('2026-11-24T16:30:00Z'); // 10:00 PM on the cap's clock: the whole day's cap
    const gate = (s: ReturnType<typeof subject>) => decideTalkingStyle({ callId: s.call_id, tenantId: tenant, talkTimeSeconds: 120 }, {
      flags: async () => ({ enabled: true, samplePercent: 100, dailyCap: 1 }),
      subject: async () => s,
      decide: (sub, talk, status) => styles.decide(sub, talk, status),
      takeOrCap: (sub, talk, cap) => styles.takeOrCap(sub, talk, { ...cap, dayStart: new Date(Date.now() - 3600_000) }),
      minTalkSeconds: () => 30,
      now: () => late,
      flagsUnreadable: () => undefined,
    });
    const first = subject();
    const second = subject();
    expect((await gate(first)).status).toBe('queued');
    expect((await gate(second)).status).toBe('capped');
    expect(calls.mock.calls.map((c) => c[0])).toEqual([{ status: 'queued' }, { status: 'capped' }]);
    expect(capReached).toHaveBeenCalledTimes(1);
    // Both calls finalised again: the same answers, nothing counted.
    expect((await gate(first)).status).toBe('queued');
    expect((await gate(second)).status).toBe('capped');
    expect(calls).toHaveBeenCalledTimes(2);
    expect(capReached).toHaveBeenCalledTimes(1);
    calls.mockRestore();
    capReached.mockRestore();
  });
});

describe('the reading', () => {
  const reading = {
    status: 'scored' as const, detected_language: 'hi',
    measured: {
      timing_ok: true, agent_talk_seconds: 60, customer_talk_seconds: 40, talk_share: 0.6, agent_words: 100, customer_words: 60,
      longest_stretch_seconds: 20, longest_stretch_at: 3, long_pauses: 1, pace_wpm: 100,
    },
    checklist: {
      greeted: true, gave_name: true, gave_company: true, gave_reason: false, opening_complete: false, right_party: true,
      open_questions: 1, closed_questions: 2, open_question_early: true, acknowledged: false, hardship: true, empathy_shown: true,
      objections_raised: 2, objections_answered: 1, language_match: true, commitment_asked: true, next_step_confirmed: false,
    },
    mood_shift: 0.4,
    moments: [{ facet: 'acknowledged' as const, kind: 'missed' as const, turn_index: 4, start_seconds: 12 }],
  };

  it('moves only a queued row, once; an erased call (its row gone) is never written back', async () => {
    const s = subject();
    await styles.takeOrCap(s, 120, { dayStart: new Date(0), allowance: 1000 });
    const client = await getPool().connect();
    try {
      expect(await styles.recordReading(client, s.call_id, reading, { prompt_tokens: 900, completion_tokens: 300 }, 1)).toBe(true);
      expect(await styles.recordReading(client, s.call_id, { ...reading, status: 'failed', checklist: null, measured: null, moments: [] }, { prompt_tokens: 1, completion_tokens: 1 }, 1)).toBe(false);
      expect(await styles.recordReading(client, randomUUID(), reading, { prompt_tokens: 1, completion_tokens: 1 }, 1)).toBe(false);
    } finally {
      client.release();
    }
    const row = (await q('SELECT * FROM agency_call_style WHERE call_id = $1', [s.call_id])).rows[0]!;
    expect(row).toMatchObject({
      status: 'scored', right_party: 1, objections_raised: 2, objections_answered: 1, prompt_tokens: 900, rubric_version: STYLE_RUBRIC_VERSION,
      moments: reading.moments, timing_ok: true, agent_words: 100,
    });
    expect(row.scored_at).toBeInstanceOf(Date);
  });
});

describe('feedback (TS24)', () => {
  it('one answer per call, facet and supervisor, the second replacing the first; only on a reading of the account and version', async () => {
    const s = subject();
    await styles.decide(s, 120, 'not_sampled');
    await q(`UPDATE agency_call_style SET status = 'scored', timing_ok = true, agent_words = 1, customer_words = 1, scored_at = now() WHERE call_id = $1`, [s.call_id]);
    const me = randomUUID();
    const input = { tenantId: tenant, accountId: account, callId: s.call_id, facet: 'acknowledged' as const, turnIndex: 4, verdict: 'wrong_line' as const, rubricVersion: STYLE_RUBRIC_VERSION, createdBy: me };
    expect(await styles.upsertFeedback(input)).toBe(true);
    expect(await styles.upsertFeedback({ ...input, verdict: 'looks_right' })).toBe(true);
    expect(await styles.upsertFeedback({ ...input, accountId: randomUUID() })).toBe(false);
    expect(await styles.upsertFeedback({ ...input, rubricVersion: STYLE_RUBRIC_VERSION + 1 })).toBe(false);
    expect((await styles.myFeedback({ tenantId: tenant }, s.call_id, me)).map((f) => f.verdict)).toEqual(['looks_right']);
    await styles.upsertFeedback({ ...input, createdBy: randomUUID(), verdict: 'did_not_happen' });
    expect(await styles.feedbackCounts(tenant, STYLE_RUBRIC_VERSION)).toEqual([{ facet: 'acknowledged', answers: 2, disagreements: 1 }]);
  });
});

describe('coaching plans (TS28, D11)', () => {
  const insert = (agentUserId = agent) => ({
    campaignId: campaign, agentUserId, createdBy: randomUUID(), focusFacets: ['open_question_early' as const], aims: [],
    baseline: { from: '2026-11-01' }, shown: { verdict: { code: 'clear' } }, note: null, evidence: [], reviewOn: '2026-12-16',
  });

  it('one active plan per agent and campaign under concurrent creates: one plan, the others told which', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => plans.create({ tenantId: tenant, accountId: account }, insert())));
    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    const id = (won[0] as { ok: true; plan: { id: string } }).plan.id;
    for (const r of results.filter((x) => !x.ok)) expect(r).toEqual({ ok: false, reason: 'exists', planId: id });
    expect((await q(`SELECT count(*)::int AS n FROM agency_coaching_plans`)).rows[0]!.n).toBe(1);
  });

  it('only an active plan changes; a completed one may be followed by a new one', async () => {
    const created = await plans.create({ tenantId: tenant, accountId: account }, insert());
    if (!created.ok) throw new Error('exists');
    const kept = await plans.update({ tenantId: tenant, accountId: account }, created.plan.id, { kind: 'keep_going', reviewOn: '2026-12-30', reviewNote: 'Good start' });
    expect(kept).toMatchObject({ status: 'active', review_on: '2026-12-30', review_note: 'Good start' });
    const done = await plans.update({ tenantId: tenant, accountId: account }, created.plan.id, { kind: 'complete', reviewNote: null });
    expect(done?.status).toBe('completed');
    expect(done?.closed_at).toBeInstanceOf(Date);
    expect(await plans.update({ tenantId: tenant, accountId: account }, created.plan.id, { kind: 'cancel', reviewNote: null })).toBeNull();
    expect(await plans.update({ tenantId: tenant, accountId: randomUUID() }, created.plan.id, { kind: 'cancel', reviewNote: null })).toBeNull();
    expect((await plans.create({ tenantId: tenant, accountId: account }, insert())).ok).toBe(true);
  });
});

describe('the read\'s statements use the style table\'s indexes', () => {
  // A table the size of a few months of a busy tenant's cap, over many campaigns and agents, analysed.
  beforeAll(async () => {
    await q(`INSERT INTO agency_call_style (call_id, tenant_id, account_id, campaign_id, agent_user_id, call_kind, call_started_at, talk_seconds,
                                            status, rubric_version, measure_version, timing_ok, agent_words, customer_words, scored_at)
             SELECT gen_random_uuid(), CASE WHEN g % 4 = 0 THEN $1::uuid ELSE gen_random_uuid() END, $2::uuid,
                    CASE WHEN g % 40 = 0 THEN $3::uuid ELSE gen_random_uuid() END,
                    CASE WHEN g % 400 = 0 THEN $4::uuid ELSE gen_random_uuid() END,
                    'manual', now() - (g || ' minutes')::interval, 120,
                    CASE WHEN g % 3 = 0 THEN 'capped' ELSE 'scored' END, 1, 1,
                    CASE WHEN g % 3 = 0 THEN NULL ELSE true END, CASE WHEN g % 3 = 0 THEN NULL ELSE 10 END,
                    CASE WHEN g % 3 = 0 THEN NULL ELSE 10 END, CASE WHEN g % 3 = 0 THEN NULL ELSE now() END
               FROM generate_series(1, 40000) g`, [tenant, account, campaign, agent]);
    await q('ANALYZE agency_call_style');
  });
  afterAll(async () => {
    await q('DELETE FROM agency_call_style');
  });

  /** The SQL a repository method sends, captured, then planned on the real table with sequential scans off. */
  async function planOf(run: (db: { query: (sql: string, values: unknown[]) => Promise<{ rows: [] }> }) => Promise<unknown>): Promise<string> {
    let captured: { sql: string; values: unknown[] } | null = null;
    await run({ query: async (sql, values) => { captured ??= { sql, values }; return { rows: [] }; } });
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${captured!.sql}`, captured!.values);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }
  const scope = { tenantId: tenant, accountId: account, campaignId: campaign, from: new Date(Date.now() - 7 * 86_400_000), to: new Date() };

  it('the style aggregate and the links read the campaign\'s scored window on idx_agency_call_style_campaign_scored', async () => {
    const aggregate = await planOf((db) => reads.styleAgents(db as never, { ...scope, rubricVersion: 1, result: { kind: 'promises' } }));
    expect(aggregate).toContain('idx_agency_call_style_campaign_scored');
    const links = await planOf((db) => reads.styleLinks(db as never, { ...scope, rubricVersion: 1, result: { kind: 'success' }, band: { low: 0.4, high: 0.6 }, stretchMedian: 30 }));
    expect(links).toContain('idx_agency_call_style_campaign_scored');
  });

  it('the coverage reads both halves of the campaign\'s window, scored and not', async () => {
    const coverage = await planOf((db) => reads.coverage(db as never, { ...scope, rubricVersion: 1, timezone: 'Asia/Kolkata' }));
    expect(coverage).toMatch(/idx_agency_call_style_campaign_(scored|unscored)/);
  });

  it('a plan\'s weeks and the evidence read one agent\'s calls on idx_agency_call_style_agent', async () => {
    const weeks = await planOf((db) => reads.styleWeeks(db as never, { ...scope, agentId: agent, start: scope.from, rubricVersion: 1, band: null }));
    expect(weeks).toContain('idx_agency_call_style_agent');
    const evidence = await planOf((db) => reads.evidence(db as never, {
      ...scope, rubricVersion: 1, result: { kind: 'promises' }, band: null, stretchMedian: null,
      requests: [{ slot: 'own:0', agentIds: [agent], facet: 'acknowledged', kind: 'missed', converted: false, minTalkSeconds: 60, limit: 40 }],
    }));
    expect(evidence).toContain('idx_agency_call_style_agent');
  });

  it('the daily cap\'s count is on idx_agency_call_style_taken', async () => {
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${STYLE_TAKEN_SINCE_SQL}`, [tenant, new Date()]);
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_agency_call_style_taken');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('Settings\' "used today" is the cap\'s count on idx_agency_call_style_taken; the campaign\'s first scored call one row of its scored index', async () => {
    expect(await planOf((db) => styles.takenSince(db as never, tenant, account, new Date()))).toContain('idx_agency_call_style_taken');
    const first = await planOf((db) => styles.firstScoredAt(db as never, { tenantId: tenant, accountId: account, campaignId: campaign }));
    expect(first).toContain('idx_agency_call_style_campaign_scored');
    expect(first).toMatch(/Limit/);
  });
});
