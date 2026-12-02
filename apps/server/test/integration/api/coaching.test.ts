import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * ─── Talking style coaching on real Postgres, through the real app (docs/talking-style.md §12) ───
 *
 * One account's campaign worked by eight agents over three local days in Asia/Kolkata, every call a
 * dialler conversation with a talking style reading whose facets and conversion are known from the
 * seed (the ORACLE: `truth`), agent 0 also with a soft-phone promise (read) and an inbound promise
 * (never counted here, D7). Then:
 *
 *  - every figure the page serves equals the seed: conversion (promises: dialler + soft phone, no
 *    inbound), coverage by status, facets, the cohort's band, the link, the verdict, the pointer and
 *    its evidence (excerpts read from the transcripts at request time);
 *  - success and an outcome set are `POST /compare/query`'s dialler figures plus the agents'
 *    soft-phone conversations (agent 5 has a soft-phone success, D7); promises differ from Compare's
 *    by the inbound promise, as documented (§5.1);
 *  - a call's style and "Not right?" (one answer per supervisor, audited); the call detail carries it;
 *  - plans: created from the server's own read, one active plan under concurrent creates, progress,
 *    completion; the flag off answers 403 everywhere and the old rows come back when it is on again;
 *    another account is refused; analysis off is 409;
 *  - the guards: Compare's limiter counted together (429 `coaching_busy`), the statement timeout (503).
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'coaching-secret-0123456789abcdefgh';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import type pg from 'pg';
import {
  AGENCY_COACHING_ERROR_STATUS,
  COACHING_BUSY_RETRY_AFTER_SECONDS,
  type AgencyCallStyle,
  type AgencyCoachingOptions,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanDetail,
  type AgencyCoachingPlanList,
  type AgencyCoachingResponse,
  type AgencyCoachingSettings,
} from '@magick-agency/contracts/api/agency/coaching';
import { compareMetricId, type AgencyCompareMetricRef, type AgencyCompareResponse } from '@magick-agency/contracts/api/agency/compare';
import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  call, CATALOG, drainAudits, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { bulkInsert } from '../agency/insights-rollup-world.js';
import { agencyInsightsRollupRepository } from '../../../src/db/repositories/agency.repository.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { localDateOf, localInstant } from '../../../src/agency/reports/schedule.js';
import { localDates } from '../../../src/agency/reports/datasets/shared.js';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const sup = (i = 0) => floor.supervisors[i]!;
const agent = (i: number) => floor.agents[i]!;

const ZONE = 'Asia/Kolkata';
const TODAY = localDateOf(new Date(), ZONE);
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const DAYS = localDates(shiftDate(TODAY, -3), shiftDate(TODAY, -1));
const FROM = DAYS[0]!;
const TO = DAYS[2]!;
const L = (date: string, seconds: number) => localInstant(ZONE, date, seconds);
const plus = (d: Date, s: number) => new Date(d.getTime() + s * 1000);

const C0_CATALOG = [...CATALOG, { code: 'will_pay', label: 'Will pay', requires_promise: true }];
const PER_DAY = 20;
/** Agent i asks an open question early on calls n < OPEN[i] each day. */
const OPEN = [15, 4, 10, 10, 10, 10, 10, 10];
/** And records a promise on calls n < PROMISE[i] each day (always on a call with the open question). */
const PROMISE = [5, 2, 3, 3, 3, 3, 3, 3];
/** The call-mix bands, the same for every agent: attempt numbers by n % 4. */
const ATTEMPT = [1, 1, 2, 4];

type Row = Record<string, unknown>;
const contacts: Row[] = [];
const sessions: Row[] = [];
const attempts: Row[] = [];
const legs: Row[] = [];
const styles: Row[] = [];
const manual: Row[] = [];
const inbound: Row[] = [];

interface Truth { conversations: number; promises: number; successes: number; open: number; scored: number }
const truth: Truth[] = [];
let c0 = '';
let phoneSeq = 0;
/** One evidence call of agent 1 per day (a missed open question, no promise), for the excerpts. */
const transcript = (open: boolean) => [
  { role: 'agent', content: 'Namaste, main Sahyog Finserv se bol raha hoon.', start_seconds: 0, end_seconds: 4 },
  { role: 'customer', content: 'Haan boliye.', start_seconds: 5, end_seconds: 6 },
  { role: 'agent', content: open ? 'Is mahine ki payment mein kya dikkat aayi?' : 'Aapki EMI pending hai, aaj bhar denge?', start_seconds: 10, end_seconds: 14 },
  { role: 'customer', content: 'Salary late aayi.', start_seconds: 15, end_seconds: 17 },
  { role: 'agent', content: 'Theek hai.', start_seconds: 18, end_seconds: 19 },
];

function styleRow(o: { callId: string; agentId: string; kind: 'campaign' | 'manual'; attemptId: string | null; attemptNumber: number | null; at: Date; open: boolean }): Row {
  return {
    call_id: o.callId, tenant_id: floor.tenant, account_id: floor.account, campaign_id: c0, agent_user_id: o.agentId,
    call_kind: o.kind, attempt_id: o.attemptId, attempt_number: o.attemptNumber, call_started_at: o.at, talk_seconds: 120,
    status: 'scored', rubric_version: 1, measure_version: 1, timing_ok: true, agent_talk_seconds: 70, customer_talk_seconds: 50,
    agent_words: 150, customer_words: 90, longest_stretch_seconds: 20, longest_stretch_at: 0, long_pauses: 0,
    greeted: true, gave_name: true, gave_company: true, gave_reason: true, right_party: 1, open_questions: o.open ? 1 : 0,
    closed_questions: 2, open_question_early: o.open, acknowledged: true, hardship: false, empathy_shown: null,
    objections_raised: 0, objections_answered: 0, language_match: true, commitment_asked: true, next_step_confirmed: true,
    mood_shift: 0, moments: [{ facet: 'open_question_early', kind: o.open ? 'done' : 'missed', turn_index: 2, start_seconds: 10 }],
    scored_at: plus(o.at, 300),
  };
}

function seedAgent(i: number): void {
  const a = agent(i).id;
  const t: Truth = { conversations: 0, promises: 0, successes: 0, open: 0, scored: 0 };
  truth[i] = t;
  DAYS.forEach((day) => {
    const sid = randomUUID();
    sessions.push({ id: sid, tenant_id: floor.tenant, account_id: floor.account, campaign_id: c0, agent_user_id: a, kind: 'campaign', state: 'offline', joined_at: L(day, 9 * 3600), left_at: L(day, 17 * 3600) });
    for (let n = 0; n < PER_DAY; n++) {
      const dialed = L(day, 10 * 3600 + n * 600 + i);
      const open = n < OPEN[i]!;
      const promise = n < PROMISE[i]!;
      const code = promise ? 'will_pay' : n >= 17 ? 'interested' : 'not_interested';
      const attemptId = randomUUID();
      const legId = randomUUID();
      const contactId = randomUUID();
      contacts.push({ id: contactId, campaign_id: c0, tenant_id: floor.tenant, account_id: floor.account, phone_e164: `+9197${String(phoneSeq++).padStart(8, '0')}`, context: {}, state: 'completed' });
      const ended = plus(dialed, 124);
      attempts.push({
        id: attemptId, campaign_id: c0, contact_id: contactId, tenant_id: floor.tenant, account_id: floor.account, attempt_number: ATTEMPT[n % 4], webrtc_call_id: legId,
        caller_id: '+919000000001', reserved_agent_id: sid, state: 'ended', outcome: 'connected', disposition_code: code,
        dialed_at: dialed, answered_at: plus(dialed, 3), bridged_at: plus(dialed, 4), ended_at: ended, redial_number: 0,
        wrapup_started_at: ended, wrapup_ended_at: plus(ended, 20), wrapup_resolution: 'disposition_submitted',
        dispositioned_at: plus(ended, 20), promise_date: promise ? day : null, promise_amount: promise ? 1000 : null,
      });
      legs.push({
        id: legId, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110000',
        provider: 'voicelink', status: 'completed', campaign_id: c0, agency_attempt_id: attemptId, origin: 'campaign', manual_call_id: null,
        created_at: dialed, recording_requested: true, analysis_status: 'completed', conversation_log: transcript(open), metadata: {},
      });
      styles.push(styleRow({ callId: legId, agentId: a, kind: 'campaign', attemptId, attemptNumber: ATTEMPT[n % 4]!, at: dialed, open }));
      t.conversations += 1; t.scored += 1;
      if (promise) t.promises += 1;
      if (code === 'interested') t.successes += 1;
      if (open) t.open += 1;
    }
  });
}

/** Agent 0: a soft-phone promise (read for talking style) and an inbound promise (never counted here, D7). */
function seedOtherCallTypes(): void {
  const a = agent(0).id;
  const day = DAYS[1]!;
  const sp = randomUUID();
  sessions.push({ id: sp, tenant_id: floor.tenant, account_id: floor.account, campaign_id: null, agent_user_id: a, kind: 'softphone', state: 'offline', joined_at: L(day, 17 * 3600 + 1800), left_at: L(day, 18 * 3600) });
  const manualId = randomUUID();
  const at = L(day, 17 * 3600 + 2100);
  manual.push({
    id: manualId, tenant_id: floor.tenant, account_id: floor.account, session_id: sp, agent_user_id: a, campaign_id: c0,
    destination_e164: '+919811110000', caller_id: '+919000000001', state: 'ended', outcome: 'connected',
    dialed_at: at, bridged_at: plus(at, 10), ended_at: plus(at, 300), created_at: at, settled_at: plus(at, 360), talk_seconds: 290,
    disposition_code: 'will_pay', disposition_source: 'campaign', dispositioned_at: plus(at, 360), promise_date: day, promise_amount: 500,
  });
  const legId = randomUUID();
  manual.find((m) => m['id'] === manualId)!['webrtc_call_id'] = legId;
  legs.push({
    id: legId, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110000',
    provider: 'voicelink', status: 'completed', campaign_id: null, agency_attempt_id: null, origin: 'manual', manual_call_id: manualId,
    created_at: at, recording_requested: true, analysis_status: 'completed', conversation_log: transcript(true), metadata: {},
  });
  styles.push(styleRow({ callId: legId, agentId: a, kind: 'manual', attemptId: null, attemptNumber: null, at, open: true }));
  truth[0]!.conversations += 1; truth[0]!.promises += 1; truth[0]!.scored += 1; truth[0]!.open += 1;
  // Agent 5: a soft-phone success ('interested'), not read for talking style. Counted in success and
  // an outcome set's figures on this page (D7), never on Compare's (the dialler's).
  const sp5 = randomUUID();
  sessions.push({ id: sp5, tenant_id: floor.tenant, account_id: floor.account, campaign_id: null, agent_user_id: agent(5).id, kind: 'softphone', state: 'offline', joined_at: L(day, 17 * 3600 + 1800), left_at: L(day, 18 * 3600) });
  const at5 = L(day, 17 * 3600 + 2200);
  manual.push({
    id: randomUUID(), tenant_id: floor.tenant, account_id: floor.account, session_id: sp5, agent_user_id: agent(5).id, campaign_id: c0,
    destination_e164: '+919811110001', caller_id: '+919000000001', state: 'ended', outcome: 'connected',
    dialed_at: at5, bridged_at: plus(at5, 10), ended_at: plus(at5, 200), created_at: at5, settled_at: plus(at5, 260), talk_seconds: 190,
    disposition_code: 'interested', disposition_source: 'campaign', dispositioned_at: plus(at5, 260), promise_date: null, promise_amount: null,
    webrtc_call_id: null,
  });
  inbound.push({
    id: randomUUID(), tenant_id: floor.tenant, account_id: floor.account, provider_call_id: `pc-${randomUUID()}`,
    to_e164: '+919000000001', from_e164: '+919822220000', state: 'ended', outcome: 'answered',
    arrived_at: L(day, 15 * 3600), bridged_at: L(day, 15 * 3600 + 20), ended_at: L(day, 15 * 3600 + 300), answered_by_user_id: a,
    matched_campaign_id: c0, disposition_code: 'will_pay', disposition_source: 'campaign', dispositioned_at: L(day, 15 * 3600 + 360),
    promise_date: day, promise_amount: 700,
  });
}

/** Coverage rows that were never read: agent 2's capped calls on two days, agent 3's queued ones (one whose analysis failed, one whose completed without it). */
function seedCoverage(): void {
  const unread = (agentIndex: number, status: string, at: Date): Row => ({
    ...styleRow({ callId: randomUUID(), agentId: agent(agentIndex).id, kind: 'manual', attemptId: null, attemptNumber: null, at, open: false }),
    status, timing_ok: null, agent_words: null, customer_words: null, scored_at: null, moments: [],
  });
  for (const day of [DAYS[0]!, DAYS[2]!]) for (let k = 0; k < 2; k++) styles.push(unread(2, 'capped', L(day, 15 * 3600 + k)));
  styles.push(unread(2, 'not_sampled', L(DAYS[1]!, 15 * 3600)));
  const pendingLeg = randomUUID();
  legs.push({
    id: pendingLeg, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110000',
    provider: 'voicelink', status: 'completed', campaign_id: c0, agency_attempt_id: null, origin: 'campaign', manual_call_id: null,
    created_at: L(DAYS[1]!, 15 * 3600), recording_requested: true, analysis_status: 'pending', conversation_log: null, metadata: {},
  });
  styles.push({ ...unread(3, 'queued', L(DAYS[1]!, 15 * 3600)), call_id: pendingLeg });
  const deadLeg = randomUUID();
  legs.push({
    id: deadLeg, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110000',
    provider: 'voicelink', status: 'completed', campaign_id: c0, agency_attempt_id: null, origin: 'campaign', manual_call_id: null,
    created_at: L(DAYS[1]!, 15 * 3600), recording_requested: true, analysis_status: 'failed', conversation_log: null, metadata: {},
  });
  styles.push({ ...unread(3, 'queued', L(DAYS[1]!, 15 * 3600 + 5)), call_id: deadLeg });
  // Its analysis completed without the reading (a job that never carried the checklist): not waiting either.
  const orphanLeg = randomUUID();
  legs.push({
    id: orphanLeg, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110000',
    provider: 'voicelink', status: 'completed', campaign_id: c0, agency_attempt_id: null, origin: 'campaign', manual_call_id: null,
    created_at: L(DAYS[1]!, 15 * 3600), recording_requested: true, analysis_status: 'completed', conversation_log: null, metadata: {},
  });
  styles.push({ ...unread(3, 'queued', L(DAYS[1]!, 15 * 3600 + 7)), call_id: orphanLeg });
}

// ── Requests ─────────────────────────────────────────────────────────────────

const PROMISES: AgencyCompareMetricRef = { kind: 'builtin', key: 'promises_rate' };
const SUCCESS: AgencyCompareMetricRef = { kind: 'builtin', key: 'success_rate' };
const WILL_PAY: AgencyCompareMetricRef = { kind: 'outcomes', codes: ['will_pay'], better: 'higher', label: 'Will pay' };

function body(o: Record<string, unknown> = {}) {
  return { campaign_id: c0, agent_ids: [agent(0).id, agent(1).id], result: PROMISES, from: FROM, to: TO, timezone: ZONE, ...o };
}
const coaching = (b: unknown, actor: Actor = sup(), f: TenantFloor = floor) => call(loaded.app, 'POST', '/proxy/agency/coaching/query', actor, f, b);
async function ok(b: unknown): Promise<AgencyCoachingResponse> {
  const res = await coaching(b);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AgencyCoachingResponse;
}
function expectRefusal(res: { statusCode: number; json: () => unknown }, code: keyof typeof AGENCY_COACHING_ERROR_STATUS): void {
  expect(res.statusCode).toBe(AGENCY_COACHING_ERROR_STATUS[code]);
  expect(res.json()).toMatchObject({ code, error: expect.any(String), message: expect.any(String) });
}

let accountB = '';
let supB: Actor;
let otherLeg = '';

async function setFlag(tenant: string, key: string, value: unknown | null): Promise<void> {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2`, [key, tenant]);
  if (value !== null) await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ($1, 'tenant', $2, $3::jsonb)`, [key, tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: tenant });
}

/** The style rows' columns as the seed writes them. */
const STYLE_COLUMNS: Array<[string, string]> = [
  ['call_id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['campaign_id', 'uuid'], ['agent_user_id', 'uuid'], ['call_kind', 'text'],
  ['attempt_id', 'uuid'], ['attempt_number', 'int'], ['call_started_at', 'timestamptz'], ['talk_seconds', 'int'], ['status', 'text'],
  ['rubric_version', 'smallint'], ['measure_version', 'smallint'], ['timing_ok', 'boolean'], ['agent_talk_seconds', 'real'],
  ['customer_talk_seconds', 'real'], ['agent_words', 'int'], ['customer_words', 'int'], ['longest_stretch_seconds', 'real'],
  ['longest_stretch_at', 'real'], ['long_pauses', 'smallint'], ['greeted', 'boolean'], ['gave_name', 'boolean'], ['gave_company', 'boolean'],
  ['gave_reason', 'boolean'], ['right_party', 'smallint'], ['open_questions', 'smallint'], ['closed_questions', 'smallint'],
  ['open_question_early', 'boolean'], ['acknowledged', 'boolean'], ['hardship', 'boolean'], ['empathy_shown', 'boolean'],
  ['objections_raised', 'smallint'], ['objections_answered', 'smallint'], ['language_match', 'boolean'], ['commitment_asked', 'boolean'],
  ['next_step_confirmed', 'boolean'], ['mood_shift', 'real'], ['moments', 'jsonb'], ['scored_at', 'timestamptz'],
];

/** The soft-phone calls' and the call legs' columns as the seed writes them. */
const MANUAL_COLUMNS: Array<[string, string]> = [
  ['id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['session_id', 'uuid'], ['agent_user_id', 'uuid'], ['campaign_id', 'uuid'],
  ['destination_e164', 'text'], ['caller_id', 'text'], ['state', 'text'], ['outcome', 'text'], ['dialed_at', 'timestamptz'], ['bridged_at', 'timestamptz'],
  ['ended_at', 'timestamptz'], ['created_at', 'timestamptz'], ['settled_at', 'timestamptz'], ['talk_seconds', 'int'], ['disposition_code', 'text'],
  ['disposition_source', 'text'], ['dispositioned_at', 'timestamptz'], ['promise_date', 'date'], ['promise_amount', 'numeric'],
  ['webrtc_call_id', 'uuid'],
];
const LEG_COLUMNS: Array<[string, string]> = [
  ['id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['caller_id', 'text'], ['destination_phone', 'text'], ['provider', 'text'],
  ['status', 'text'], ['campaign_id', 'uuid'], ['agency_attempt_id', 'uuid'], ['origin', 'text'], ['manual_call_id', 'uuid'],
  ['created_at', 'timestamptz'], ['recording_requested', 'boolean'], ['analysis_status', 'text'], ['conversation_log', 'jsonb'], ['metadata', 'jsonb'],
];

async function setAnalyzeCalls(tenant: string, account: string, on: boolean | null): Promise<void> {
  await q(`INSERT INTO account_settings (tenant_id, account_id, analyze_calls) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, account_id) DO UPDATE SET analyze_calls = EXCLUDED.analyze_calls`, [tenant, account, on]);
  accountSettingsRepository.invalidate(tenant, account);
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = await seedFloor({ tenants: 2, agentsPerTenant: 8, supervisorsPerTenant: 2, campaignsPerTenant: 1, staffAgents: true }) as [TenantFloor, TenantFloor];
  c0 = floor.campaigns[0]!;
  const created = L(shiftDate(FROM, -10), 8 * 3600);
  await q(`UPDATE agency_campaigns SET status = 'running', started_at = $2, created_at = $2, default_timezone = $3, disposition_catalog = $4::jsonb, record_calls = true WHERE id = $1`,
    [c0, created, ZONE, JSON.stringify(C0_CATALOG)]);
  await q(`UPDATE agency_campaigns SET status = 'running', default_timezone = $2, record_calls = true WHERE id = $1`, [other.campaigns[0], ZONE]);
  for (const key of ['agency_compare_enabled', 'agency_call_analysis', 'agency_talking_style_enabled']) await setFlag(floor.tenant, key, true);
  // Both accounts may see their calls' analysis (`analyze_calls`): the call page's transcript rule,
  // which the readings and the evidence's lines follow.
  for (const t of [floor, other]) await setAnalyzeCalls(t.tenant, t.account, true);
  // The other tenant: analysis on, talking style OFF (its default).
  await setFlag(other.tenant, 'agency_call_analysis', true);

  for (let i = 0; i < 8; i++) seedAgent(i);
  seedOtherCallTypes();
  seedCoverage();
  // The other tenant's one read call, scored while its flag is off (TS27: kept, unseen).
  otherLeg = randomUUID();
  const otherAt = L(DAYS[1]!, 11 * 3600);
  const pool = getTestPool();
  await bulkInsert(pool, 'agency_contacts', [['id', 'uuid'], ['campaign_id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['phone_e164', 'text'], ['context', 'jsonb'], ['state', 'text']], contacts);
  await bulkInsert(pool, 'agency_agent_sessions', [['id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['campaign_id', 'uuid'], ['agent_user_id', 'uuid'], ['kind', 'text'], ['state', 'text'], ['joined_at', 'timestamptz'], ['left_at', 'timestamptz']], sessions);
  await bulkInsert(pool, 'agency_call_attempts', [
    ['id', 'uuid'], ['campaign_id', 'uuid'], ['contact_id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['attempt_number', 'int'],
    ['webrtc_call_id', 'uuid'], ['caller_id', 'text'], ['reserved_agent_id', 'uuid'], ['state', 'text'], ['outcome', 'text'], ['disposition_code', 'text'],
    ['dialed_at', 'timestamptz'], ['answered_at', 'timestamptz'], ['bridged_at', 'timestamptz'], ['ended_at', 'timestamptz'], ['redial_number', 'int'],
    ['wrapup_started_at', 'timestamptz'], ['wrapup_ended_at', 'timestamptz'], ['wrapup_resolution', 'text'],
    ['dispositioned_at', 'timestamptz'], ['promise_date', 'date'], ['promise_amount', 'numeric'],
  ], attempts);
  await bulkInsert(pool, 'agency_manual_calls', MANUAL_COLUMNS, manual);
  await bulkInsert(pool, 'agency_inbound_calls', [
    ['id', 'uuid'], ['tenant_id', 'uuid'], ['account_id', 'uuid'], ['provider_call_id', 'text'], ['to_e164', 'text'], ['from_e164', 'text'],
    ['state', 'text'], ['outcome', 'text'], ['arrived_at', 'timestamptz'], ['bridged_at', 'timestamptz'], ['ended_at', 'timestamptz'],
    ['answered_by_user_id', 'uuid'], ['matched_campaign_id', 'uuid'], ['disposition_code', 'text'], ['disposition_source', 'text'],
    ['dispositioned_at', 'timestamptz'], ['promise_date', 'date'], ['promise_amount', 'numeric'],
  ], inbound);
  legs.push({
    id: otherLeg, tenant_id: other.tenant, account_id: other.account, caller_id: '+919000000001', destination_phone: '+919811110000',
    provider: 'voicelink', status: 'completed', campaign_id: other.campaigns[0], agency_attempt_id: null, origin: 'campaign', manual_call_id: null,
    created_at: otherAt, recording_requested: true, analysis_status: 'completed', conversation_log: transcript(true), metadata: {},
  });
  await bulkInsert(pool, 'agency_calls', LEG_COLUMNS, legs);
  styles.push({
    ...styleRow({ callId: otherLeg, agentId: other.agents[0]!.id, kind: 'manual', attemptId: null, attemptNumber: null, at: otherAt, open: true }),
    tenant_id: other.tenant, account_id: other.account, campaign_id: other.campaigns[0],
  });
  await bulkInsert(pool, 'agency_call_style', STYLE_COLUMNS, styles);

  // A second account in the same tenant, with its own supervisor.
  accountB = randomUUID();
  await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'Account B', $3, '{}', 'active')`, [accountB, floor.tenant, `acct-b-${accountB.slice(0, 8)}`]);
  const supBId = randomUUID();
  const uid = `coach-sup-b-${supBId.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, 'Supervisor B', 'active')`, [supBId, uid, `${uid}@load.example.com`]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, 'account_admin', 'active')`, [randomUUID(), supBId, floor.tenant, accountB]);
  supB = { id: supBId, uid, tok: `tok:${uid}`, role: 'account_admin', ip: '10.9.201.1' };

  for (let i = 0; i < 100; i++) if ((await agencyInsightsRollupRepository.recomputeBatch(500)).picked < 500) break;
}, 180_000);

afterAll(async () => {
  await stopLoadApp(loaded);
});

const leg = (agentIndex: number, n = 0) => (legs.find((l) => styles.some((s) => s['call_id'] === l['id'] && s['agent_user_id'] === agent(agentIndex).id && s['status'] === 'scored') && l['origin'] === 'campaign' && legs.indexOf(l) >= n) ?? legs[0])!['id'] as string;

// ── The oracle ───────────────────────────────────────────────────────────────

describe('every figure equals the seed (promises: dialler and soft phone, never inbound)', () => {
  let res: AgencyCoachingResponse;
  beforeAll(async () => { res = await ok(body()); });

  it('each agent\'s conversion: promises over dialler and soft-phone conversations, the inbound promise left out (D7)', () => {
    for (const [col, i] of [[0, 0], [1, 1]] as const) {
      const v = res.agents[col].conversion;
      expect(v.numerator).toBe(truth[i]!.promises);
      expect(v.denominator).toBe(truth[i]!.conversations);
      expect(v.value).toBeCloseTo(truth[i]!.promises / truth[i]!.conversations, 12);
    }
    expect(res.agents[0].conversion).toMatchObject({ numerator: 16, denominator: 61 });
    // "How alike": agent 0's one soft-phone call of 61 conversations; agent 1 took none.
    expect(res.agents[0].alike.soft_phone_share).toBeCloseTo(1 / 61, 12);
    expect(res.agents[1].alike.soft_phone_share).toBe(0);
  });

  it('coverage by status, the queued call whose analysis failed counted unreadable, and the capped days', async () => {
    expect(res.agents[0].coverage).toEqual({ conversations: 61, scored: 61, older_version: 0, too_short: 0, capped: 0, not_sampled: 0, unreadable: 0, queued: 0 });
    const r23 = await ok(body({ agent_ids: [agent(2).id, agent(3).id] }));
    expect(r23.agents[0].coverage).toMatchObject({ conversations: 60, scored: 60, capped: 4, not_sampled: 1 });
    // One queued call still waiting; one whose analysis failed and one whose analysis completed without it are unreadable.
    expect(r23.agents[1].coverage).toMatchObject({ scored: 60, queued: 1, unreadable: 2 });
    expect(res.cohort.coverage).toMatchObject({ capped: 4, capped_days: 2, scored: 8 * 60 + 1 });
  });

  it('the facets: an open question early, counted over scored calls, with its Wilson interval and guards', () => {
    const a0 = res.agents[0].facets.open_question_early;
    expect(a0).toMatchObject({ numerator: 46, denominator: 61, calls: 61, reportable: true, withheld: null });
    expect(a0.value).toBeCloseTo(46 / 61, 12);
    expect(a0.interval![0]).toBeLessThan(a0.value!);
    expect(res.agents[1].facets.open_question_early).toMatchObject({ numerator: 12, denominator: 60, reportable: true });
    expect(res.agents[0].facets.opening_complete).toMatchObject({ numerator: 61, denominator: 61 });
    // No hardship was mentioned: nothing to count.
    expect(res.agents[0].facets.empathy_shown).toMatchObject({ calls: 0, value: null, reportable: false, withheld: 'none_applicable' });
    expect(res.cohort.per_facet.open_question_early).toMatchObject({ median: 0.5, agents_rated: 8 });
  });

  it('the link: calls with the open question ended in a promise, those without never did (§6.1)', () => {
    const link = res.links.open_question_early!;
    expect(link.status).toBe('linked');
    expect(link.with.numerator).toBe(8 * 0 + 16 + 6 + 6 * 9);
    expect(link.without.numerator).toBe(0);
    // Outcome-adjacent facets are never linked (TS14).
    expect(res.links.commitment_asked!.status).toBe('adjacent');
    expect(res.links.pace_wpm).toBeUndefined();
  });

  it('the verdict: agent 1 is weaker, clear of chance and of the call mix (the same mix for both)', () => {
    expect(res.verdict).toMatchObject({ code: 'clear', reason: null, leading_agent_id: agent(0).id, weaker_agent_id: agent(1).id });
    expect(res.verdict.gap).toBeCloseTo(16 / 61 - 6 / 60, 12);
    expect(res.verdict.adjusted_gap).not.toBeNull();
    // Against the rest of the team (16.6%) agent 1's 10.0% of 60 is not a clear gap by Compare's rule.
    expect(res.agents[1].vs_team).toBe('no_clear_gap');
  });

  it('the pointer: agent 1, behind the team on a linked habit, with three of their own calls one per day and a contrast from agent 0', () => {
    expect(res.pointers).toHaveLength(1);
    const p = res.pointers[0]!;
    expect(p).toMatchObject({ agent_user_id: agent(1).id, facet: 'open_question_early', rank: 1, basis: 'linked' });
    expect(p.evidence).toHaveLength(3);
    const days = p.evidence.map((e) => localDateOf(new Date(e.started_at), ZONE));
    expect(new Set(days).size).toBe(3);
    expect(days).toEqual([...days].sort().reverse());
    for (const e of p.evidence) {
      expect(e).toMatchObject({ agent_user_id: agent(1).id, converted: false, call_kind: 'campaign', moment: { turn_index: 2, kind: 'missed' } });
      expect(e.attempt_id).toEqual(expect.any(String));
      expect(e.manual_call_id).toBeNull();
      // The cited turn and one either side, read from the transcript now (TS26).
      expect(e.excerpt!.map((t) => [t.turn_index, t.role, t.cited])).toEqual([[1, 'customer', false], [2, 'agent', true], [3, 'customer', false]]);
      expect(e.excerpt![1]!.content).toBe('Aapki EMI pending hai, aaj bhar denge?');
    }
    expect(p.contrast).toMatchObject({ agent_user_id: agent(0).id, converted: true, outcome_code: 'will_pay', outcome_label: 'Will pay', moment: { kind: 'done' } });
  });

  it('nothing is said about inbound calls, and the answer echoes the window and the checklist', () => {
    expect(res).toMatchObject({ campaign_id: c0, from: FROM, to: TO, timezone: ZONE, rubric_version: 1, measure_version: 1, demoted: [] });
    expect(res.cohort.agents).toBe(8);
  });
});

describe('the result: Compare\'s number with the soft phone in and inbound out, on every result (§5.1, D7)', () => {
  const compare = async (ref: AgencyCompareMetricRef, agentIds = [agent(0).id, agent(1).id]): Promise<AgencyCompareResponse> => {
    const res = await call(loaded.app, 'POST', '/proxy/agency/compare/query', sup(), floor,
      { campaign_id: c0, agent_ids: agentIds, metrics: [ref], trend: null, from: FROM, to: TO, timezone: ZONE });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as AgencyCompareResponse;
  };

  it.each([
    // [label, result, agent 0's soft-phone conversations and conversions on it, agent 5's]
    ['success', SUCCESS, [1, 0], [1, 1]],
    ['an outcome set', WILL_PAY, [1, 1], [1, 0]],
  ] as const)('%s: Compare\'s dialler figure plus each agent\'s soft-phone conversations (D7)', async (_label, ref, sp0, sp5) => {
    const [mine, theirs] = await Promise.all([ok(body({ result: ref, agent_ids: [agent(0).id, agent(5).id] })), compare(ref, [agent(0).id, agent(5).id])]);
    const id = compareMetricId(ref);
    for (const [col, [conversations, conversions]] of [[0, sp0], [1, sp5]] as const) {
      const dialler = theirs.agents[col]!.values[id]!;
      expect(mine.agents[col].conversion.numerator).toBe(dialler.numerator + conversions);
      expect(mine.agents[col].conversion.denominator).toBe(dialler.denominator! + conversations);
    }
    expect(mine.result.id).toBe(id);
    // The cohort's pooled rate counts them too.
    expect(mine.cohort.result.agents_rated).toBe(theirs.cohort.per_metric[id]!.agents_rated);
  });

  it('success with no soft-phone call is Compare\'s figure exactly', async () => {
    const [mine, theirs] = await Promise.all([ok(body({ result: SUCCESS, agent_ids: [agent(1).id, agent(2).id] })), compare(SUCCESS, [agent(1).id, agent(2).id])]);
    for (const col of [0, 1] as const) expect(mine.agents[col].conversion).toEqual(theirs.agents[col]!.values[compareMetricId(SUCCESS)]);
  });

  it('promises: Compare counts the inbound promise and its conversation too, so it reads one more of one more', async () => {
    const [mine, theirs] = await Promise.all([ok(body()), compare(PROMISES)]);
    const c = theirs.agents[0]!.values[compareMetricId(PROMISES)]!;
    expect(c.numerator).toBe(mine.agents[0].conversion.numerator + 1);
    expect(c.denominator).toBe(mine.agents[0].conversion.denominator! + 1);
    // Agent 1 took no inbound call: the same on both pages.
    expect(theirs.agents[1]!.values[compareMetricId(PROMISES)]).toEqual(mine.agents[1].conversion);
  });
});

describe('the longest-stretch line is the cohort\'s (the arms and the findings agree)', () => {
  it('agents with readings on the campaign but outside the cohort never move the line the arms are cut at', async () => {
    // Nine agents who are not the account's members (so never in the cohort), each with 40 scored
    // calls of a 100 s longest stretch: over everyone the median of medians would be 100 s; the
    // cohort's eight agents are all at 20 s.
    const outsiders = Array.from({ length: 9 }, () => randomUUID());
    const rows = outsiders.flatMap((agentId) => Array.from({ length: 40 }, (_, k) => ({
      ...styleRow({ callId: randomUUID(), agentId, kind: 'manual', attemptId: null, attemptNumber: null, at: L(DAYS[1]!, 12 * 3600 + k), open: false }),
      longest_stretch_seconds: 100,
    })));
    await bulkInsert(getTestPool(), 'agency_call_style', STYLE_COLUMNS, rows);
    try {
      // A result no earlier test asked for: a fresh snapshot.
      const res = await ok(body({ result: { kind: 'outcomes', codes: ['will_pay', 'interested'], better: 'higher', label: 'Either' } }));
      expect(res.cohort.per_facet.longest_stretch.median).toBe(20);
      const link = res.links.longest_stretch!;
      // Cut at 20 s: no call is under it; the outsiders' 100 s calls are over 1.5 × 20 s. Cut at the
      // everyone median (100 s), every cohort call would be "with" and none "without".
      expect(link.with.denominator).toBe(0);
      expect(link.without.denominator).toBe(outsiders.length * 40);
    } finally {
      await q('DELETE FROM agency_call_style WHERE agent_user_id = ANY($1::uuid[])', [outsiders]);
    }
  });
});

describe('refusals, in the contract\'s order', () => {
  it('the campaign, the agents, the result, the zone, the window', async () => {
    expectRefusal(await coaching(body({ campaign_id: undefined })), 'coaching_campaign_required');
    expectRefusal(await coaching(body({ campaign_id: randomUUID() })), 'coaching_campaign_not_found');
    expectRefusal(await coaching(body({ campaign_id: 'not-a-uuid' })), 'coaching_campaign_not_found');
    expectRefusal(await coaching(body({ agent_ids: [agent(0).id] })), 'coaching_agents_invalid');
    expectRefusal(await coaching(body({ agent_ids: [agent(0).id, agent(0).id] })), 'coaching_agents_invalid');
    expectRefusal(await coaching(body({ agent_ids: [agent(0).id, agent(1).id, agent(2).id] })), 'coaching_agents_invalid');
    expectRefusal(await coaching(body({ result: undefined })), 'coaching_result_invalid');
    expectRefusal(await coaching(body({ result: { kind: 'builtin', key: 'calls_handled' } })), 'coaching_result_invalid');
    expectRefusal(await coaching(body({ result: { kind: 'outcomes', codes: ['will_pay'], better: 'neutral' } })), 'coaching_result_invalid');
    expectRefusal(await coaching(body({ result: { kind: 'outcomes', codes: ['nope'], better: 'higher' } })), 'coaching_result_invalid');
    expectRefusal(await coaching(body({ timezone: 'Mars/Olympus' })), 'coaching_timezone_invalid');
    expectRefusal(await coaching(body({ to: shiftDate(TODAY, 2) })), 'coaching_window_invalid');
  });

  it('a picked agent not in the cohort, another tenant\'s, is 404', async () => {
    expectRefusal(await coaching(body({ agent_ids: [agent(0).id, other.agents[0]!.id] })), 'coaching_agent_not_in_cohort');
  });

  it('another account of the same tenant cannot reach the campaign, the call or a plan', async () => {
    const res = await call(loaded.app, 'POST', '/proxy/agency/coaching/query', supB, { ...floor, account: accountB }, body());
    expectRefusal(res, 'coaching_campaign_not_found');
    const style = await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${leg(1)}`, supB, { ...floor, account: accountB });
    expectRefusal(style, 'coaching_call_not_found');
  });

  it('the agent role is refused by RBAC before the flag', async () => {
    const res = await coaching(body(), agent(0));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: expect.stringMatching(/^Insufficient permissions/) });
  });
});

describe('a call\'s talking style and "Not right?" (§8.6, TS24)', () => {
  it('serves the reading, its moments and whether the lines can still be shown; a malformed or unknown id is the same 404', async () => {
    const res = await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${leg(1)}`, sup(), floor);
    expect(res.statusCode, res.body).toBe(200);
    const style = res.json() as AgencyCallStyle;
    expect(style).toMatchObject({ call_kind: 'campaign', status: 'scored', transcript_kept: true, my_feedback: [], moments: [{ facet: 'open_question_early', turn_index: 2 }] });
    expect(style.measured).toMatchObject({ timing_ok: true, agent_talk_seconds: 70, talk_share: 70 / 120 });
    expect(style.checklist).toMatchObject({ opening_complete: true, right_party: true });
    expectRefusal(await call(loaded.app, 'GET', '/proxy/agency/coaching/calls/nope', sup(), floor), 'coaching_call_not_found');
    expectRefusal(await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${randomUUID()}`, sup(), floor), 'coaching_call_not_found');
  });

  it('one answer per supervisor, the second replacing the first; a moment not cited is 400; audited', async () => {
    const id = leg(1);
    const send = (b: unknown, actor = sup()) => call(loaded.app, 'POST', `/proxy/agency/coaching/calls/${id}/feedback`, actor, floor, b);
    expect((await send({ facet: 'open_question_early', turn_index: 2, verdict: 'wrong_line' })).statusCode).toBe(204);
    expect((await send({ facet: 'open_question_early', turn_index: 2, verdict: 'looks_right' })).statusCode).toBe(204);
    expect((await send({ facet: 'open_question_early', turn_index: 2, verdict: 'did_happen' }, sup(1))).statusCode).toBe(204);
    expectRefusal(await send({ facet: 'acknowledged', turn_index: 2, verdict: 'wrong_line' }), 'coaching_moment_invalid');
    expectRefusal(await send({ facet: 'open_question_early', turn_index: 3, verdict: 'wrong_line' }), 'coaching_moment_invalid');
    expectRefusal(await send({ facet: 'talk_share', turn_index: 2, verdict: 'wrong_line' }), 'coaching_moment_invalid');
    const mine = (await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${id}`, sup(), floor)).json() as AgencyCallStyle;
    expect(mine.my_feedback.map((f) => f.verdict)).toEqual(['looks_right']);
    await drainAudits();
    const { rows } = await q(`SELECT count(*)::int AS n FROM platform_audit_log WHERE action = 'agency_call.style_feedback_given' AND resource_id = $1`, [id]);
    expect(rows[0]!.n).toBe(3);
  });

  it('the attempt\'s call detail carries the same reading; after the transcript is gone the figures remain, the lines do not', async () => {
    const id = leg(2);
    const attemptId = legs.find((l) => l['id'] === id)!['agency_attempt_id'] as string;
    const detail = await call(loaded.app, 'GET', `/proxy/agency/campaigns/${c0}/attempts/${attemptId}`, sup(), floor);
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json() as { style: AgencyCallStyle }).style).toMatchObject({ call_id: id, status: 'scored', transcript_kept: true });
    await q(`UPDATE agency_calls SET conversation_log = NULL, transcript_meta = NULL WHERE id = $1`, [id]);
    const after = (await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${id}`, sup(), floor)).json() as AgencyCallStyle;
    expect(after).toMatchObject({ status: 'scored', transcript_kept: false, measured: { agent_words: 150 } });
  });
});

describe('the account\'s call analysis access (`analyze_calls`) off: the lines and the readings are withheld, as the transcript is', () => {
  it('the query keeps its figures and moments, every excerpt is null, and it says lines are not available', async () => {
    await setAnalyzeCalls(floor.tenant, floor.account, false);
    try {
      const res = await ok(body());
      expect(res.excerpts_available).toBe(false);
      const p = res.pointers[0]!;
      expect(p.evidence).toHaveLength(3);
      for (const e of [...p.evidence, p.contrast!]) {
        expect(e.excerpt).toBeNull();
        expect(e.moment).toMatchObject({ turn_index: 2 });
      }
      expect(res.agents[0].conversion).toMatchObject({ numerator: 16, denominator: 61 });
      // NULL inherits the default (off) too.
      await setAnalyzeCalls(floor.tenant, floor.account, null);
      expect((await ok(body())).excerpts_available).toBe(false);
    } finally {
      await setAnalyzeCalls(floor.tenant, floor.account, true);
    }
    const on = await ok(body());
    expect(on.excerpts_available).toBe(true);
    expect(on.pointers[0]!.evidence[0]!.excerpt).not.toBeNull();
  });

  it('the attempt\'s and the soft phone\'s call details leave `style` out; the call\'s reading and its feedback are 404', async () => {
    const id = leg(3);
    const attemptId = legs.find((l) => l['id'] === id)!['agency_attempt_id'] as string;
    const manualId = manual.find((m) => m['agent_user_id'] === agent(0).id)!['id'] as string;
    const attempt = () => call(loaded.app, 'GET', `/proxy/agency/campaigns/${c0}/attempts/${attemptId}`, sup(), floor);
    const softPhone = () => call(loaded.app, 'GET', `/proxy/agency/softphone/calls/${manualId}`, sup(), floor);
    expect((await attempt()).json()).toHaveProperty('style');
    expect((await softPhone()).json()).toHaveProperty('style');
    await setAnalyzeCalls(floor.tenant, floor.account, false);
    try {
      const a = await attempt();
      expect(a.statusCode, a.body).toBe(200);
      expect(a.json()).not.toHaveProperty('style');
      const sp = await softPhone();
      expect(sp.statusCode, sp.body).toBe(200);
      expect(sp.json()).not.toHaveProperty('style');
      expectRefusal(await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${id}`, sup(), floor), 'coaching_call_not_found');
      expectRefusal(await call(loaded.app, 'POST', `/proxy/agency/coaching/calls/${id}/feedback`, sup(), floor,
        { facet: 'open_question_early', turn_index: 2, verdict: 'looks_right' }), 'coaching_call_not_found');
    } finally {
      await setAnalyzeCalls(floor.tenant, floor.account, true);
    }
  });
});

describe('the options and the settings', () => {
  it('options: the cohort with each agent\'s conversations and scored calls, the catalog, recording and analysis', async () => {
    const res = await call(loaded.app, 'GET', `/proxy/agency/coaching/options?campaign_id=${c0}&from=${FROM}&to=${TO}&timezone=${encodeURIComponent(ZONE)}`, sup(), floor);
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json() as AgencyCoachingOptions;
    expect(o).toMatchObject({ campaign_id: c0, records_promises: true, records_calls: true, analysis_on: true, rubric_version: 1 });
    expect(o.style_started_at).toEqual(expect.any(String));
    expect(o.agents).toHaveLength(8);
    expect(o.agents[0]).toMatchObject({ agent_user_id: agent(0).id, conversations: 61, scored: 61, reportable: true, active: true });
  });

  it('settings: the tenant\'s sample and cap, today\'s count, and each campaign\'s week', async () => {
    const res = await call(loaded.app, 'GET', `/proxy/agency/coaching/settings?timezone=${encodeURIComponent(ZONE)}`, sup(), floor);
    expect(res.statusCode, res.body).toBe(200);
    const s = res.json() as AgencyCoachingSettings;
    expect(s).toMatchObject({ sample_percent: 100, daily_cap: 200, timezone: ZONE, cap_timezone: 'Asia/Kolkata' });
    // The seed's rows were all written today: the tenant's taken calls (scored and queued), all this account's.
    expect(s.used_today).toBe(8 * 60 + 1 + 3);
    expect(s.used_today_account).toBe(s.used_today);
    // Another account of the tenant sees the cap's count, and none of it as its own.
    const b = (await call(loaded.app, 'GET', `/proxy/agency/coaching/settings?timezone=${encodeURIComponent(ZONE)}`, supB, { ...floor, account: accountB })).json() as AgencyCoachingSettings;
    expect(b).toMatchObject({ used_today: s.used_today, used_today_account: 0, campaigns: [] });
    expect(s.campaigns).toEqual([expect.objectContaining({ campaign_id: c0, records_calls: true, conversations_this_week: 8 * 60 + 2, scored_this_week: 8 * 60 + 1 })]);
    expectRefusal(await call(loaded.app, 'GET', '/proxy/agency/coaching/settings', sup(), floor), 'coaching_timezone_invalid');
  });
});

describe('coaching plans (TS28, D11)', () => {
  const planBody = (o: Record<string, unknown> = {}) => ({
    campaign_id: c0, agent_user_id: agent(1).id, compared_with_agent_id: agent(0).id, result: PROMISES, from: FROM, to: TO, timezone: ZONE,
    focus_facets: ['open_question_early'], aims: [{ facet: 'open_question_early', target: 0.4 }], note: '  Let us work on this.  ', ...o,
  });

  /** A dialler call of agent 1 and the contrast call the page showed for their pointer (agent 0's); the body's kind and attempt are not trusted. */
  const diallerLeg = () => legs.find((l) => l['origin'] === 'campaign' && styles.some((s) => s['call_id'] === l['id'] && s['agent_user_id'] === agent(1).id))!;
  let contrast: AgencyCoachingResponse['pointers'][number]['contrast'];
  const evidence = () => [
    { call_id: diallerLeg()['id'], call_kind: 'manual', attempt_id: randomUUID(), facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'missed' },
    { call_id: contrast!.call_id, call_kind: 'manual', attempt_id: randomUUID(), facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'done' },
  ];

  it('one active plan under concurrent creates; its record is the server\'s own read, never the client\'s', async () => {
    contrast = (await ok(body({ agent_ids: [agent(1).id, agent(0).id] }))).pointers[0]!.contrast;
    expect(contrast).toMatchObject({ agent_user_id: agent(0).id, call_kind: 'campaign' });
    const results = await Promise.all([0, 1, 2].map(() => call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({ evidence: evidence() }))));
    const created = results.filter((r) => r.statusCode === 201);
    expect(created).toHaveLength(1);
    const plan = created[0]!.json() as AgencyCoachingPlan;
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      expectRefusal(r, 'coaching_plan_exists');
      expect(r.json()).toMatchObject({ plan_id: plan.id });
    }
    expect(plan).toMatchObject({
      status: 'active', agent_user_id: agent(1).id, focus_facets: ['open_question_early'], note: 'Let us work on this.',
      created_by: { user_id: sup().id },
      baseline: { from: FROM, to: TO, timezone: ZONE, rubric_version: 1, conversion: { numerator: 6, denominator: 60 } },
      shown: { compared_with_agent_id: agent(0).id, verdict: { code: 'clear', weaker_agent_id: agent(1).id }, pointers: [{ facet: 'open_question_early', rank: 1, basis: 'linked' }] },
    });
    expect(plan.baseline.facets.open_question_early).toMatchObject({ numerator: 12, denominator: 60, team_median: 0.5 });
    expect(Object.keys(plan.baseline)).not.toContain('talk_share_band');
    expect(plan.review_on).toBe(shiftDate(TODAY, 14));
    // The evidence's kind and dialler attempt are the store's: the plan page links a dialler call by its attempt.
    expect(plan.evidence).toEqual([
      { call_id: diallerLeg()['id'], call_kind: 'campaign', attempt_id: diallerLeg()['agency_attempt_id'], manual_call_id: null, facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'missed' },
      { call_id: contrast!.call_id, call_kind: 'campaign', attempt_id: contrast!.attempt_id, manual_call_id: null, facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'done' },
    ]);

    const list = (await call(loaded.app, 'GET', `/proxy/agency/coaching/plans?campaign_id=${c0}`, sup(), floor)).json() as AgencyCoachingPlanList;
    expect(list.plans).toEqual([expect.objectContaining({ id: plan.id, campaign_name: expect.any(String), status: 'active', review_due: false })]);

    const detail = (await call(loaded.app, 'GET', `/proxy/agency/coaching/plans/${plan.id}`, sup(), floor)).json() as AgencyCoachingPlanDetail;
    expect(detail.plan.id).toBe(plan.id);
    expect(detail.plan.evidence.map((e) => e.attempt_id)).toEqual([diallerLeg()['agency_attempt_id'], contrast!.attempt_id]);
    expect(detail.progress.weeks[0]).toMatchObject({ offset: -2 });
    expect(detail.progress.weeks.find((w) => w.offset === -1)!.facets.open_question_early).toMatchObject({ progress: null });

    const done = await call(loaded.app, 'PATCH', `/proxy/agency/coaching/plans/${plan.id}`, sup(), floor, { action: 'review', decision: 'complete', review_note: 'Done' });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ status: 'completed', review_note: 'Done', closed_at: expect.any(String) });
    expectRefusal(await call(loaded.app, 'PATCH', `/proxy/agency/coaching/plans/${plan.id}`, sup(), floor, { action: 'cancel' }), 'coaching_plan_invalid');
    await drainAudits();
    const { rows } = await q(`SELECT action FROM platform_audit_log WHERE resource_id = $1 ORDER BY created_at`, [plan.id]);
    expect(rows.map((r) => r.action)).toEqual(['agency_coaching_plan.created', 'agency_coaching_plan.completed']);
  });

  it('a review that changes focus keeps the aims of the habits still in focus unless it sends its own', async () => {
    const created = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({
      agent_user_id: agent(3).id, focus_facets: ['open_question_early', 'acknowledged'],
      aims: [{ facet: 'open_question_early', target: 0.4 }, { facet: 'acknowledged', target: 0.8 }],
    }));
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as AgencyCoachingPlan).id;
    const patch = (b: Record<string, unknown>) => call(loaded.app, 'PATCH', `/proxy/agency/coaching/plans/${id}`, sup(), floor,
      { action: 'review', decision: 'change_focus', review_on: shiftDate(TODAY, 14), ...b });
    try {
      // No aims sent: open_question_early's is kept, acknowledged's goes with its habit.
      const kept = await patch({ focus_facets: ['open_question_early', 'opening_complete'] });
      expect(kept.statusCode, kept.body).toBe(200);
      expect(kept.json()).toMatchObject({ focus_facets: ['open_question_early', 'opening_complete'], aims: [{ facet: 'open_question_early', target: 0.4 }] });
      // Sent, they replace the plan's; an empty list clears them.
      const replaced = await patch({ focus_facets: ['open_question_early', 'opening_complete'], aims: [{ facet: 'opening_complete', target: 0.9 }] });
      expect(replaced.json()).toMatchObject({ aims: [{ facet: 'opening_complete', target: 0.9 }] });
      expect((await patch({ focus_facets: ['opening_complete'], aims: [] })).json()).toMatchObject({ aims: [] });
    } finally {
      await q(`DELETE FROM agency_coaching_plans WHERE id = $1`, [id]);
    }
  });

  it('invalid plans are 400 with the field named; an unknown or malformed plan is 404', async () => {
    const bad = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({ agent_user_id: agent(2).id, focus_facets: ['pace_wpm'] }));
    expectRefusal(bad, 'coaching_plan_invalid');
    expect(bad.json()).toMatchObject({ details: { focus_facets: expect.any(String) } });
    const past = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({ agent_user_id: agent(2).id, review_on: shiftDate(TODAY, -1) }));
    expect(past.json()).toMatchObject({ code: 'coaching_plan_invalid', details: { review_on: 'in the past' } });
    const evidence = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({
      agent_user_id: agent(2).id, evidence: [{ call_id: randomUUID(), facet: 'open_question_early', turn_index: 2, kind: 'missed' }],
    }));
    expect(evidence.json()).toMatchObject({ code: 'coaching_plan_invalid', details: { evidence: expect.any(String) } });
    // Another agent's call that was not shown as a contrast, or one of the agent's own calls that was
    // never scored, is not the plan's to keep.
    const notShown = legs.find((l) => l['origin'] === 'campaign' && styles.some((s) => s['call_id'] === l['id'] && s['agent_user_id'] === agent(3).id && s['status'] === 'scored'))!;
    for (const callId of [notShown['id'], styles.find((s) => s['agent_user_id'] === agent(2).id && s['status'] === 'capped')!['call_id']]) {
      const refused = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({
        agent_user_id: agent(2).id, evidence: [{ call_id: callId, facet: 'open_question_early', turn_index: 2, kind: 'missed' }],
      }));
      expect(refused.json(), String(callId)).toMatchObject({ code: 'coaching_plan_invalid', details: { evidence: expect.any(String) } });
    }
    // One of the agent's own scored calls is.
    const own = legs.find((l) => l['origin'] === 'campaign' && styles.some((s) => s['call_id'] === l['id'] && s['agent_user_id'] === agent(2).id && s['status'] === 'scored'))!;
    const kept = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, planBody({
      agent_user_id: agent(2).id, evidence: [{ call_id: own['id'], facet: 'open_question_early', turn_index: 2, kind: 'missed' }],
    }));
    expect(kept.statusCode, kept.body).toBe(201);
    await q(`DELETE FROM agency_coaching_plans WHERE id = $1`, [(kept.json() as AgencyCoachingPlan).id]);
    expectRefusal(await call(loaded.app, 'GET', `/proxy/agency/coaching/plans/${randomUUID()}`, sup(), floor), 'coaching_plan_not_found');
    expectRefusal(await call(loaded.app, 'GET', '/proxy/agency/coaching/plans/nope', sup(), floor), 'coaching_plan_not_found');
  });
});

describe('the flag (TS4, TS27)', () => {
  const ROUTES: Array<['GET' | 'POST' | 'PATCH', string, unknown?]> = [
    ['POST', '/proxy/agency/coaching/query', {}],
    ['GET', '/proxy/agency/coaching/options'],
    ['GET', '/proxy/agency/coaching/calls/00000000-0000-4000-8000-000000000001'],
    ['POST', '/proxy/agency/coaching/calls/00000000-0000-4000-8000-000000000001/feedback', {}],
    ['GET', '/proxy/agency/coaching/plans'],
    ['POST', '/proxy/agency/coaching/plans', {}],
    ['GET', '/proxy/agency/coaching/plans/00000000-0000-4000-8000-000000000001'],
    ['PATCH', '/proxy/agency/coaching/plans/00000000-0000-4000-8000-000000000001', {}],
    ['GET', '/proxy/agency/coaching/settings'],
  ];

  it('off for a tenant: every route answers 403 feature_disabled, before any validation', async () => {
    for (const [method, path, b] of ROUTES) {
      const res = await call(loaded.app, method, path, other.supervisors[0]!, other, b);
      expect(res.statusCode, `${method} ${path}`).toBe(403);
      expect(res.json(), `${method} ${path}`).toMatchObject({ code: 'feature_disabled' });
    }
  });

  it('off, the call detail carries no style; on again, the rows scored meanwhile are found', async () => {
    expect(styles.some((s) => s['call_id'] === otherLeg)).toBe(true);
    await setFlag(other.tenant, 'agency_talking_style_enabled', true);
    try {
      const res = await call(loaded.app, 'GET', `/proxy/agency/coaching/calls/${otherLeg}`, other.supervisors[0]!, other);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ call_id: otherLeg, status: 'scored' });
    } finally {
      await setFlag(other.tenant, 'agency_talking_style_enabled', null);
    }
  });

  it('call analysis off for the account: 409 coaching_analysis_off (TS5)', async () => {
    await setFlag(other.tenant, 'agency_talking_style_enabled', true);
    await setFlag(other.tenant, 'agency_call_analysis', null);
    try {
      const res = await call(loaded.app, 'POST', '/proxy/agency/coaching/query', other.supervisors[0]!, other, body({ campaign_id: other.campaigns[0], agent_ids: [other.agents[0]!.id, other.agents[1]!.id], result: SUCCESS }));
      expectRefusal(res, 'coaching_analysis_off');
    } finally {
      await setFlag(other.tenant, 'agency_talking_style_enabled', null);
      await setFlag(other.tenant, 'agency_call_analysis', true);
    }
  });
});

describe('the guards: Compare\'s limiter, counted together; the statement timeout', () => {
  async function holdAttempts(): Promise<pg.PoolClient> {
    const client = await getTestPool().connect();
    await client.query('BEGIN');
    await client.query('LOCK TABLE agency_call_attempts IN ACCESS EXCLUSIVE MODE');
    return client;
  }
  async function waitersOnLock(n: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if ((rows[0] as { n: number }).n >= n) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`fewer than ${n} reads waited on the lock`);
  }

  it('one Compare read and one Coaching read hold the tenant\'s two slots: a third Coaching read is 429 coaching_busy', async () => {
    const lock = await holdAttempts();
    try {
      const comparing = call(loaded.app, 'POST', '/proxy/agency/compare/query', sup(), floor,
        { campaign_id: c0, agent_ids: [agent(3).id], metrics: [SUCCESS], trend: null, from: DAYS[1], to: TO, timezone: ZONE });
      const coachingRead = coaching(body({ from: DAYS[1] }));
      await waitersOnLock(2);
      const third = await coaching(body({ from: DAYS[2] }));
      expectRefusal(third, 'coaching_busy');
      expect(third.headers['retry-after']).toBe(String(COACHING_BUSY_RETRY_AFTER_SECONDS));
      expect(third.json()).toMatchObject({ retry_after_seconds: COACHING_BUSY_RETRY_AFTER_SECONDS });
      await lock.query('ROLLBACK');
      expect((await comparing).statusCode).toBe(200);
      expect((await coachingRead).statusCode).toBe(200);
    } finally {
      await lock.query('ROLLBACK').catch(() => undefined);
      lock.release();
    }
  }, 15_000);

  it('a read past its budget is 503 coaching_timed_out, a reviewed body through the mask', async () => {
    const lock = await holdAttempts();
    try {
      const res = await coaching(body({ to: DAYS[1] }));
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'Service Unavailable', code: 'coaching_timed_out', message: expect.stringContaining('took too long') });
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  }, 15_000);
});

describe('a demotion is sticky (TS24): it outlives the answers that made it, until the checklist changes', () => {
  it('30 answers on a facet, a quarter "Not right?", demote it; with the answers gone it stays demoted', async () => {
    const calls = legs
      .filter((l) => l['origin'] === 'campaign' && styles.some((s) => s['call_id'] === l['id'] && s['agent_user_id'] === agent(2).id && s['status'] === 'scored'))
      .slice(0, 30)
      .map((l) => l['id'] as string);
    expect(calls).toHaveLength(30);
    const result = { kind: 'outcomes', codes: ['will_pay', 'not_interested'], better: 'higher', label: 'Answered' };
    try {
      for (const [i, id] of calls.entries()) {
        const res = await call(loaded.app, 'POST', `/proxy/agency/coaching/calls/${id}/feedback`, sup(), floor,
          { facet: 'open_question_early', turn_index: 2, verdict: i < 8 ? 'wrong_line' : 'looks_right' });
        expect(res.statusCode, res.body).toBe(204);
      }
      const { rows } = await q(`SELECT facet FROM agency_style_facet_demotions WHERE tenant_id = $1 AND rubric_version = 1`, [floor.tenant]);
      expect(rows.map((r) => r.facet)).toEqual(['open_question_early']);
      // The answers go with their readings (the retention purge, an erasure): the demotion stays.
      await q(`DELETE FROM agency_style_moment_feedback WHERE tenant_id = $1`, [floor.tenant]);
      const res = await ok(body({ result }));
      expect(res.demoted).toEqual(['open_question_early']);
      expect(res.pointers.some((p) => p.facet === 'open_question_early')).toBe(false);
    } finally {
      await q(`DELETE FROM agency_style_facet_demotions WHERE tenant_id = $1`, [floor.tenant]);
      await q(`DELETE FROM agency_style_moment_feedback WHERE tenant_id = $1`, [floor.tenant]);
    }
  });
});

describe('a soft-phone call is opened by its manual call, never by its leg (the soft-phone call page loads a manual call)', () => {
  // Agent 0's soft-phone promise of a moment ago, with the open question: the newest call that shows
  // the habit and converted, so the contrast for agent 1's pointer in a window up to today.
  const manualId = randomUUID();
  const legId = randomUUID();
  const at = new Date(Date.now() - 1000);
  let planId: string | null = null;

  beforeAll(async () => {
    const session = sessions.find((x) => x['agent_user_id'] === agent(0).id && x['kind'] === 'softphone')!;
    const pool = getTestPool();
    await bulkInsert(pool, 'agency_manual_calls', MANUAL_COLUMNS, [{
      id: manualId, tenant_id: floor.tenant, account_id: floor.account, session_id: session['id'], agent_user_id: agent(0).id, campaign_id: c0,
      destination_e164: '+919811110002', caller_id: '+919000000001', state: 'ended', outcome: 'connected',
      dialed_at: at, bridged_at: at, ended_at: at, created_at: at, settled_at: at, talk_seconds: 290,
      disposition_code: 'will_pay', disposition_source: 'campaign', dispositioned_at: at, promise_date: TODAY, promise_amount: 500, webrtc_call_id: legId,
    }]);
    await bulkInsert(pool, 'agency_calls', LEG_COLUMNS, [{
      id: legId, tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: '+919811110002',
      provider: 'voicelink', status: 'completed', campaign_id: null, agency_attempt_id: null, origin: 'manual', manual_call_id: manualId,
      created_at: at, recording_requested: true, analysis_status: 'completed', conversation_log: transcript(true), metadata: {},
    }]);
    await bulkInsert(pool, 'agency_call_style', STYLE_COLUMNS, [styleRow({ callId: legId, agentId: agent(0).id, kind: 'manual', attemptId: null, attemptNumber: null, at, open: true })]);
  });

  afterAll(async () => {
    if (planId) await q(`DELETE FROM agency_coaching_plans WHERE id = $1`, [planId]);
    await q(`DELETE FROM agency_call_style WHERE call_id = $1`, [legId]);
    await q(`DELETE FROM agency_calls WHERE id = $1`, [legId]);
    await q(`DELETE FROM agency_manual_calls WHERE id = $1`, [manualId]);
  });

  it('an evidence call carries its manual call; the soft-phone call page loads by it and not by the leg', async () => {
    const res = await ok(body({ agent_ids: [agent(1).id, agent(0).id], to: TODAY }));
    expect(res.pointers[0]!.contrast).toMatchObject({ call_id: legId, call_kind: 'manual', attempt_id: null, manual_call_id: manualId, agent_user_id: agent(0).id });
    for (const e of res.pointers[0]!.evidence) expect(e).toMatchObject({ call_kind: 'campaign', manual_call_id: null });
    const page = await call(loaded.app, 'GET', `/proxy/agency/softphone/calls/${manualId}`, sup(), floor);
    expect(page.statusCode, page.body).toBe(200);
    // The page's Talking style panel (and its "Not right?") is the leg's reading.
    expect((page.json() as { style: AgencyCallStyle }).style).toMatchObject({ call_id: legId, call_kind: 'manual' });
    expect((await call(loaded.app, 'GET', `/proxy/agency/softphone/calls/${legId}`, sup(), floor)).statusCode).toBe(404);
  });

  it('a plan keeps a soft-phone evidence call\'s manual call, the store\'s and not the body\'s, and its recent calls carry it', async () => {
    const dialler = legs.find((l) => l['origin'] === 'campaign' && styles.some((x) => x['call_id'] === l['id'] && x['agent_user_id'] === agent(0).id && x['status'] === 'scored'))!;
    const created = await call(loaded.app, 'POST', '/proxy/agency/coaching/plans', sup(), floor, {
      campaign_id: c0, agent_user_id: agent(0).id, compared_with_agent_id: agent(1).id, result: PROMISES, from: FROM, to: TO, timezone: ZONE,
      focus_facets: ['open_question_early'],
      evidence: [
        { call_id: legId, manual_call_id: randomUUID(), facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'done' },
        { call_id: dialler['id'], facet: 'open_question_early', turn_index: 2, start_seconds: 10, kind: 'missed' },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json() as AgencyCoachingPlan;
    planId = plan.id;
    expect(plan.evidence.map((e) => [e.call_kind, e.attempt_id, e.manual_call_id])).toEqual([
      ['manual', null, manualId],
      ['campaign', dialler['agency_attempt_id'], null],
    ]);
    const detail = (await call(loaded.app, 'GET', `/proxy/agency/coaching/plans/${plan.id}`, sup(), floor)).json() as AgencyCoachingPlanDetail;
    expect(detail.plan.evidence.map((e) => e.manual_call_id)).toEqual([manualId, null]);
    expect(detail.recent_calls).toEqual([expect.objectContaining({ call_id: legId, call_kind: 'manual', attempt_id: null, manual_call_id: manualId })]);
  });
});
