import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Retrying a call's AI analysis (docs/call-log.md §11) through the whole stack: the session and
 * tenant context, RBAC, the public routes and the repositories on real Postgres.
 *
 * What it pins:
 *  1. WHO: `agency.supervise` on all three routes. An agent, a viewer and an operator are refused
 *     403 before anything is read or written; an account admin (the supervisor), a tenant admin
 *     and the tenant owner may.
 *  2. The per-call gates in order: the account scope, the call is the caller's account's (an
 *     unknown, malformed or another tenant's id is the same 404), the `agency_call_analysis`
 *     flag, the account's "Analyse calls" setting, the server's analysis (a 503 that gets past the
 *     5xx mask), then the job: only `failed`, or `expired` with a recording, under the lifetime
 *     ceiling.
 *  3. A retry requeues the job with a fresh set of attempts, `attempts_total` kept, the call
 *     `pending`, and an audit row filed under the call and its campaign; a second press is 409.
 *  4. The bulk count and retry: the account or one campaign (another tenant's campaign is a 404),
 *     the same rule as the per-call one, the audit row, and nothing written when nothing is due.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'analysis-retry-routes-secret-0123456789';
  return { verifyIdToken: vi.fn(), transcriber: { provider: 'gemini' } as unknown };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));
// The route asks the bridge hooks' question (a transcriber can be built); this server has no keys.
vi.mock('../../../src/transcription/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createTranscriber: vi.fn(() => mocks.transcriber),
}));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  drainAudits, headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { config } from '../../../src/config/index.js';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { dialerAnalysisJobRepository as jobs } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { MASKED_ERROR_MESSAGE } from '../../../src/api/middleware/error-mask.middleware.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const sup = () => floor.supervisors[0]!;
let campaign: string;
let secondCampaign: string;
/** Members of `floor` in the roles the harness does not seed. */
const roles: Record<'viewer' | 'operator' | 'tenant_admin' | 'tenant_owner', Actor> = {} as never;
/** The analysis block, set for the run: absent on a server with no analysis configured. */
const configured = config as { dialerAnalysis?: Record<string, unknown> };
const savedAnalysis = configured.dialerAnalysis;
const setAnalysis = (enabled: boolean) => { configured.dialerAnalysis = { ...savedAnalysis, enabled, maxAttempts: 3, maxAttemptsTotal: 8 }; };

async function memberOf(f: TenantFloor, role: string, accountScoped = true): Promise<Actor> {
  const id = randomUUID();
  const uid = `retry-${role}-${id.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [id, uid, `${uid}@retry.example.com`, role]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')`,
    [randomUUID(), id, f.tenant, accountScoped ? f.account : null, role]);
  return { id, uid, tok: `tok:${uid}`, role: role as Actor['role'], ip: `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}` };
}

function request(method: 'GET' | 'POST', url: string, actor: Actor, opts: { body?: unknown; on?: TenantFloor; headers?: Record<string, string> } = {}) {
  const on = opts.on ?? floor;
  const headers = { ...headersFor(actor, on, opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...opts.headers };
  return loaded.app.inject({
    method,
    url: `/proxy/agency${url}`,
    headers,
    ...(opts.body === undefined ? {} : { payload: JSON.stringify(opts.body) }),
  });
}
const retryOne = (callId: string, actor: Actor = sup()) => request('POST', `/calls/${callId}/retry-analysis`, actor);
const count = (actor: Actor = sup(), campaignId?: string) =>
  request('GET', `/calls/analysis-failures${campaignId ? `?campaign_id=${campaignId}` : ''}`, actor);
const retryAll = (actor: Actor = sup(), body: unknown = {}) => request('POST', '/calls/analysis-failures/retry', actor, { body });

async function setFlag(f: TenantFloor, on: boolean, flag = 'agency_call_analysis'): Promise<void> {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = $2 AND tenant_id = $1`, [f.tenant, flag]);
  if (on) {
    await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ($2, 'tenant', $1, NULL, 'true'::jsonb)`, [f.tenant, flag]);
  }
  await getFeatureFlagService().invalidate({ tenantId: f.tenant });
}
async function setAnalyseCalls(f: TenantFloor, on: boolean): Promise<void> {
  await q(
    `INSERT INTO account_settings (tenant_id, account_id, allow_recording, analyze_calls, max_concurrent_calls)
     VALUES ($1, $2, true, $3, 20)
     ON CONFLICT (tenant_id, account_id) DO UPDATE SET analyze_calls = EXCLUDED.analyze_calls`,
    [f.tenant, f.account, on]);
  accountSettingsRepository.invalidate(f.tenant, f.account);
}

/**
 * A call of `f` (on `campaignId`, or none) whose analysis job is in `status`. `recording`: the call
 * asked for a recording and has one.
 */
async function callWithJob(
  status: 'failed' | 'expired' | 'completed' | 'queued' | 'skipped',
  opts: { f?: TenantFloor; campaignId?: string | null; recording?: boolean; attemptsTotal?: number } = {},
): Promise<{ callId: string; jobId: string }> {
  const f = opts.f ?? floor;
  const callId = randomUUID();
  const recording = opts.recording ?? true;
  await q(
    `INSERT INTO agency_calls (id, tenant_id, account_id, caller_id, destination_phone, provider, status, metadata, campaign_id, recording_requested, recording_url)
     VALUES ($1, $2, $3, '+14155550100', '+14155550199', 'voicelink', 'completed', '{}', $4, $5, $6)`,
    [callId, f.tenant, f.account, opts.campaignId === undefined ? campaign : opts.campaignId, recording, recording ? 'https://recording.example/c.wav' : null],
  );
  const job = (await jobs.enqueueFromCall({ call_id: callId, profile_snapshot: { custom_dimensions: [] } }))!;
  await q(`UPDATE dialer_analysis_jobs SET status = $2, attempts = 3, attempts_total = $3, error_code = 'ANALYSIS_FAILED', error_message = 'boom' WHERE id = $1`,
    [job.id, status, opts.attemptsTotal ?? 3]);
  await q(`UPDATE agency_calls SET analysis_status = $2 WHERE id = $1`, [callId, status === 'queued' ? 'pending' : status]);
  return { callId, jobId: job.id };
}
const jobRow = async (id: string) => (await q(`SELECT status, attempts, attempts_total, error_code FROM dialer_analysis_jobs WHERE id = $1`, [id])).rows[0]!;
const callStatus = async (id: string) => (await q(`SELECT analysis_status FROM agency_calls WHERE id = $1`, [id])).rows[0]!.analysis_status as string;
async function audits(action: string) {
  await drainAudits();
  const { rows } = await q(
    `SELECT user_id, campaign_id, resource_id, details FROM platform_audit_log WHERE action = $1 AND tenant_id = $2 ORDER BY created_at`,
    [action, floor.tenant]);
  return rows as Array<{ user_id: string; campaign_id: string | null; resource_id: string | null; details: Record<string, unknown> }>;
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  setAnalysis(true);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 2 })) as [TenantFloor, TenantFloor];
  [campaign, secondCampaign] = floor.campaigns as [string, string];
  roles.viewer = await memberOf(floor, 'viewer');
  roles.operator = await memberOf(floor, 'operator');
  roles.tenant_admin = await memberOf(floor, 'tenant_admin', false);
  roles.tenant_owner = await memberOf(floor, 'tenant_owner', false);
});

beforeEach(async () => {
  // Earlier cases' audit rows drained first, so each case reads only its own.
  await drainAudits();
  await q(`DELETE FROM platform_audit_log`);
  await q(`DELETE FROM dialer_analysis_jobs`);
  await q(`DELETE FROM agency_calls`);
  setAnalysis(true);
  mocks.transcriber = { provider: 'gemini' };
  for (const f of [floor, other]) {
    await setFlag(f, true);
    await setAnalyseCalls(f, true);
  }
});

afterAll(async () => {
  configured.dialerAnalysis = savedAnalysis;
  await stopLoadApp(loaded);
});

describe('who may retry: supervisors and above (agency.supervise)', () => {
  it.each(['agent', 'viewer', 'operator'] as const)('a %s is refused 403 on all three routes, and nothing is requeued', async (role) => {
    const { callId, jobId } = await callWithJob('failed');
    const actor = role === 'agent' ? floor.agents[0]! : roles[role];
    for (const res of [await retryOne(callId, actor), await count(actor), await retryAll(actor)]) {
      expect(res.statusCode, res.body).toBe(403);
    }
    expect((await jobRow(jobId)).status).toBe('failed');
    expect(await callStatus(callId)).toBe('failed');
    expect(await audits('agency_call.analysis_retried')).toEqual([]);
  });

  it.each(['account_admin', 'tenant_admin', 'tenant_owner'] as const)('a %s may', async (role) => {
    const actor = role === 'account_admin' ? sup() : roles[role];
    const one = await callWithJob('failed');
    expect((await retryOne(one.callId, actor)).statusCode).toBe(202);
    await callWithJob('failed');
    expect((await count(actor)).json()).toMatchObject({ retryable: 1 });
    expect((await retryAll(actor)).statusCode).toBe(202);
  });
});

describe('POST /calls/:id/retry-analysis', () => {
  it('requeues a failed analysis: fresh attempts, attempts_total kept, the call pending, audited under the call and campaign', async () => {
    const { callId, jobId } = await callWithJob('failed', { attemptsTotal: 4 });
    const res = await retryOne(callId);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ call_id: callId, analysis_status: 'pending' });
    expect(await jobRow(jobId)).toMatchObject({ status: 'queued', attempts: 0, attempts_total: 4, error_code: null });
    expect(await callStatus(callId)).toBe('pending');
    expect(await audits('agency_call.analysis_retried')).toEqual([
      { user_id: sup().id, campaign_id: campaign, resource_id: callId, details: { from_status: 'failed', attempts_total: 4 } },
    ]);
    // Pressed again: it is pending now.
    const again = await retryOne(callId);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'analysis_not_retryable', details: { analysis_status: 'pending' } });
  });

  it('a call filed under no campaign is retried and audited without one', async () => {
    const { callId } = await callWithJob('failed', { campaignId: null });
    expect((await retryOne(callId)).statusCode).toBe(202);
    expect((await audits('agency_call.analysis_retried'))[0]).toMatchObject({ campaign_id: null, resource_id: callId });
  });

  it('expired: retried when the call has a recording, refused when it has none', async () => {
    const recorded = await callWithJob('expired');
    expect((await retryOne(recorded.callId)).statusCode).toBe(202);
    const bare = await callWithJob('expired', { recording: false });
    const res = await retryOne(bare.callId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'analysis_no_recording' });
    expect((await jobRow(bare.jobId)).status).toBe('expired');
  });

  it.each(['completed', 'queued', 'skipped'] as const)('a %s analysis is not retried (409)', async (status) => {
    const { callId, jobId } = await callWithJob(status);
    const res = await retryOne(callId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'analysis_not_retryable' });
    expect((await jobRow(jobId)).status).toBe(status);
  });

  it('a call never sent for analysis, and an erased one, are not retried (409)', async () => {
    const never = randomUUID();
    await q(`INSERT INTO agency_calls (id, tenant_id, account_id, caller_id, destination_phone, provider, status, metadata)
             VALUES ($1, $2, $3, '+14155550100', '+14155550199', 'voicelink', 'completed', '{}')`, [never, floor.tenant, floor.account]);
    expect((await retryOne(never)).json()).toMatchObject({ code: 'analysis_not_retryable', details: { analysis_status: null } });
    const erased = await callWithJob('failed');
    await q(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [erased.callId]);
    expect((await retryOne(erased.callId)).json()).toMatchObject({ code: 'analysis_not_retryable' });
    expect((await jobRow(erased.jobId)).status).toBe('failed');
  });

  it('at the lifetime ceiling it is refused (409 analysis_retry_limit_reached)', async () => {
    const { callId, jobId } = await callWithJob('failed', { attemptsTotal: 8 });
    const res = await retryOne(callId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'analysis_retry_limit_reached' });
    expect((await jobRow(jobId)).status).toBe('failed');
  });

  it('an unknown, malformed or other tenant’s call is the same 404', async () => {
    const theirs = await callWithJob('failed', { f: other, campaignId: other.campaigns[0]! });
    for (const id of [randomUUID(), 'not-a-uuid', theirs.callId]) {
      const res = await retryOne(id);
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toMatchObject({ code: 'call_not_found' });
    }
    expect((await jobRow(theirs.jobId)).status).toBe('failed');
  });

  it('needs the account scope (400 account_scope_required)', async () => {
    const { callId } = await callWithJob('failed');
    const res = await loaded.app.inject({
      method: 'POST', url: `/proxy/agency/calls/${callId}/retry-analysis`,
      headers: { authorization: `Bearer ${roles.tenant_admin.tok}`, 'x-tenant-id': floor.tenant, 'x-forwarded-for': roles.tenant_admin.ip },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'account_scope_required' });
  });

  it('lost a race (the job moved between the read and the requeue): 409 with what it is now, nothing audited', async () => {
    const { callId } = await callWithJob('failed');
    const spy = vi.spyOn(jobs, 'requeueForManualRetry').mockResolvedValueOnce(null);
    try {
      await q(`UPDATE agency_calls SET analysis_status = 'pending' WHERE id = $1`, [callId]);
      // The pre-checks read the job (still failed); the requeue finds it gone.
      const res = await retryOne(callId);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'analysis_not_retryable', details: { analysis_status: 'pending' } });
    } finally {
      spy.mockRestore();
    }
    expect(await audits('agency_call.analysis_retried')).toEqual([]);
  });

  it('refuses with the flag off (403), "Analyse calls" off (403), or no analysis on the server (503, not masked)', async () => {
    const { callId, jobId } = await callWithJob('failed');

    await setFlag(floor, false);
    let res = await retryOne(callId);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'analysis_not_enabled' });
    await setFlag(floor, true);

    await setAnalyseCalls(floor, false);
    res = await retryOne(callId);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'capability_disabled', capability: 'agency.analytics' });
    await setAnalyseCalls(floor, true);

    mocks.transcriber = null;
    res = await retryOne(callId);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'analysis_unavailable' });
    expect(res.body).not.toContain(MASKED_ERROR_MESSAGE);

    expect((await jobRow(jobId)).status).toBe('failed');
  });
});

describe('the bulk count and retry', () => {
  it('counts and requeues the account’s retryable analyses, by the per-call rule, and audits it', async () => {
    const a = await callWithJob('failed');
    const b = await callWithJob('expired', { campaignId: secondCampaign });
    const c = await callWithJob('failed', { campaignId: null });
    await callWithJob('expired', { recording: false });
    await callWithJob('failed', { attemptsTotal: 8 });
    await callWithJob('completed');
    await callWithJob('failed', { f: other, campaignId: other.campaigns[0]! });

    expect((await count()).json()).toEqual({ campaign_id: null, retryable: 3, days: 30 });
    const res = await retryAll();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ campaign_id: null, requeued: 3, remaining: 0 });
    for (const { jobId, callId } of [a, b, c]) {
      expect((await jobRow(jobId)).status).toBe('queued');
      expect(await callStatus(callId)).toBe('pending');
    }
    expect(await audits('agency_call.analysis_retried_bulk')).toEqual([
      { user_id: sup().id, campaign_id: null, resource_id: null, details: { requeued: 3, remaining: 0, days: 30 } },
    ]);
    // The other tenant's is untouched.
    const { rows } = await q(`SELECT count(*)::int AS n FROM dialer_analysis_jobs WHERE tenant_id = $1 AND status = 'failed'`, [other.tenant]);
    expect(rows[0]!.n).toBe(1);
  });

  it('one campaign, when named; another tenant’s campaign is a 404', async () => {
    await callWithJob('failed');
    const second = await callWithJob('failed', { campaignId: secondCampaign });
    expect((await count(sup(), secondCampaign)).json()).toEqual({ campaign_id: secondCampaign, retryable: 1, days: 30 });
    expect((await retryAll(sup(), { campaign_id: secondCampaign })).json()).toEqual({ campaign_id: secondCampaign, requeued: 1, remaining: 0 });
    expect((await jobRow(second.jobId)).status).toBe('queued');
    expect((await audits('agency_call.analysis_retried_bulk'))[0]).toMatchObject({ campaign_id: secondCampaign });
    expect((await count()).json()).toMatchObject({ retryable: 1 });

    for (const res of [await count(sup(), other.campaigns[0]!), await retryAll(sup(), { campaign_id: other.campaigns[0]! }), await count(sup(), 'nope')]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'campaign_not_found' });
    }
  });

  it('nothing due: 202 with nothing requeued, and no audit row', async () => {
    await callWithJob('completed');
    expect((await retryAll()).json()).toEqual({ campaign_id: null, requeued: 0, remaining: 0 });
    expect(await audits('agency_call.analysis_retried_bulk')).toEqual([]);
  });

  it('the same gates as one call: the flag, "Analyse calls", the server', async () => {
    const { jobId } = await callWithJob('failed');
    await setFlag(floor, false);
    expect((await count()).statusCode).toBe(403);
    expect((await retryAll()).json()).toMatchObject({ code: 'analysis_not_enabled' });
    await setFlag(floor, true);
    await setAnalyseCalls(floor, false);
    expect((await retryAll()).json()).toMatchObject({ code: 'capability_disabled' });
    await setAnalyseCalls(floor, true);
    setAnalysis(false);
    expect((await retryAll()).statusCode).toBe(503);
    expect((await jobRow(jobId)).status).toBe('failed');
  });

  it('refuses a body that is not the request (400)', async () => {
    const res = await retryAll(sup(), { campaign_id: 42 });
    expect(res.statusCode).toBe(400);
  });

  it('needs the account scope on the count and the retry (400 account_scope_required)', async () => {
    for (const [method, url] of [['GET', '/calls/analysis-failures'], ['POST', '/calls/analysis-failures/retry']] as const) {
      const res = await loaded.app.inject({
        method, url: `/proxy/agency${url}`,
        headers: {
          authorization: `Bearer ${roles.tenant_admin.tok}`, 'x-tenant-id': floor.tenant, 'x-forwarded-for': roles.tenant_admin.ip,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { payload: '{}' } : {}),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'account_scope_required' });
    }
  });

  it('a bulk retry is claimed after a live call’s job that became due later (CL56)', async () => {
    const bulk = await callWithJob('failed');
    expect((await retryAll()).json()).toMatchObject({ requeued: 1 });
    const live = await callWithJob('queued');
    await q(`UPDATE dialer_analysis_jobs SET attempts = 0, attempts_total = 0, error_code = NULL, next_attempt_at = now() WHERE id = $1`, [live.jobId]);
    expect((await jobs.claimRunnable(1)).map((j) => j.id)).toEqual([live.jobId]);
    expect((await jobs.claimRunnable(1)).map((j) => j.id)).toEqual([bulk.jobId]);
  });
});

describe('the dialler flag (agency_dialer_enabled)', () => {
  it('off: every route refuses 403 feature_disabled and nothing is read or requeued', async () => {
    const { callId, jobId } = await callWithJob('failed');
    await setFlag(floor, false, 'agency_dialer_enabled');
    try {
      for (const res of [await retryOne(callId), await count(), await retryAll()]) {
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'feature_disabled' });
      }
    } finally {
      await setFlag(floor, true, 'agency_dialer_enabled');
    }
    expect((await jobRow(jobId)).status).toBe('failed');
  });
});
