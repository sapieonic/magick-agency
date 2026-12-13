import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Post-call analysis configured and on, as `runtime-e2e.test.ts` sets it: the enqueue gate's own
// first two gates pass, so the tenant access gate is the only thing that can stop a job.
vi.hoisted(() => {
  process.env['FF_AGENCY_CALL_ANALYSIS'] = 'true';
  process.env['DIALER_ANALYSIS_ENABLED'] = 'true';
  process.env['DIALER_TRANSCRIBE_API_KEY'] = 'tenant-access-not-a-real-key';
  process.env['DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS'] = '0';
  // Automations on, so the hooks' gate answering false can only be the hold.
  process.env['FF_AGENCY_AUTOMATIONS'] = 'true';
});

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, OTHER_ACCOUNT, OTHER_TENANT, insertAccount, insertTenant, insertWebrtcCall } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact } from './agency-factories.js';
import { resetTenantAccessGate, setTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';
import { initFeatureFlagService } from '../../../src/feature-flags/index.js';
import { createBridgeAnalysisHooks } from '../../../src/analysis/bridge-analysis-hooks.js';
import { createReportTick } from '../../../src/agency/reports/tick.js';
import { nextRunAt } from '../../../src/agency/reports/schedule.js';
import { createReportAssembler } from '../../../src/agency/reports/assembler.js';
import { probeSubscriptionSubject } from '../../../src/agency/reports/subscription-subject.js';
import type { ReportDatasetBuilder } from '../../../src/agency/reports/datasets/index.js';
import {
  actionRunRepository,
  reportRunRepository,
  reportSubscriptionRepository,
} from '../../../src/db/repositories/agency.repository.js';
import { enqueueRunsForAttempt } from '../../../src/agency/integrations/action-run-enqueue.js';
import { ActionRunWorker } from '../../../src/agency/integrations/action-run-worker.js';
import { readAutomationGate } from '../../../src/agency/integrations/outcome-hook.js';
import { FakeIntegrationTransport, fakeConnection, fakeTemplate } from '../../../src/agency/integrations/fake-integration-transport.js';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';

/**
 * Background work for a tenant whose account is on hold (docs/tenant-access.md TA10) on real
 * Postgres, the gate set through its seam (`setTenantAccessGate`), another tenant active beside it:
 *
 *  - post-call analysis: no job is enqueued for the held tenant's call (NULL `analysis_status`, as
 *    for analysis switched off), while the active tenant's call gets its job; a job queued before
 *    the hold is untouched;
 *  - scheduled reports: the held tenant's due subscription makes no run and its `next_run_at`
 *    advances to the next send after now (no catch-up), while the active tenant's makes its run;
 *  - automations: a run queued before the hold is cancelled with the server reason
 *    `account_on_hold` and nothing is sent, the flag never read; the active tenant's run is sent;
 *    the outcome hook's gate answers false for the held tenant;
 *  - an on-demand report export of the held tenant still runs: assembled and sent to the renderer.
 *
 * Mutation-checked: dropping each of the four skips (the analysis enqueue, the report tick, the
 * automation worker, the hooks' `readAutomationGate`) turns its case red.
 */

const X = DEFAULTS.tenantId; // on hold
const XA = DEFAULTS.accountId;
const Y = OTHER_TENANT; // active
const YA = OTHER_ACCOUNT;
const NOW = new Date('2026-11-09T09:00:00Z');
const pool = () => getTestPool();

function holdTenants(...held: string[]): void {
  setTenantAccessGate({
    refusesOutbound: (t) => held.includes(t),
    refusesInbound: (t) => held.includes(t),
    allowsBackground: (t) => !held.includes(t),
  });
}

beforeAll(() => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 5 });
  initFeatureFlagService(null, '');
});

beforeEach(async () => {
  await truncateAll();
  await insertTenant({ id: X });
  await insertAccount({ id: XA, tenant_id: X });
  await insertTenant({ id: Y });
  await insertAccount({ id: YA, tenant_id: Y });
  holdTenants(X);
});

afterEach(() => {
  resetTenantAccessGate();
});

afterAll(async () => {
  await closeTestPool();
  await closePool();
});

// ─── Post-call analysis ──────────────────────────────────────────────────────

describe('post-call analysis on hold (TA10)', () => {
  const answeredCall = async (tenantId: string, accountId: string) => {
    const call = await insertWebrtcCall({
      tenant_id: tenantId, account_id: accountId, campaign_id: null, status: 'completed', recording_requested: true,
    });
    return call.id as string;
  };
  const finalize = (callId: string, tenantId: string, accountId: string) => createBridgeAnalysisHooks().onCallFinalized({
    callId, tenantId, accountId, campaignId: null, answeredAt: new Date(Date.now() - 60_000), talkTimeSeconds: 60,
  });
  const jobsFor = async (callId: string) =>
    (await pool().query<{ status: string }>('SELECT status FROM dialer_analysis_jobs WHERE call_id = $1', [callId])).rows;
  const analysisStatus = async (callId: string) =>
    (await pool().query<{ analysis_status: string | null }>('SELECT analysis_status FROM agency_calls WHERE id = $1', [callId])).rows[0]!.analysis_status;

  it('enqueues no job for the held tenant`s call (analysis_status stays NULL); the active tenant`s call gets its job', async () => {
    const held = await answeredCall(X, XA);
    const active = await answeredCall(Y, YA);
    await finalize(held, X, XA);
    await finalize(active, Y, YA);

    expect(await jobsFor(held)).toEqual([]);
    expect(await analysisStatus(held)).toBeNull();
    expect(await jobsFor(active)).toEqual([{ status: 'awaiting_recording' }]);
  });

  it('a job queued before the hold is untouched', async () => {
    resetTenantAccessGate();
    const call = await answeredCall(X, XA);
    await finalize(call, X, XA);
    expect(await jobsFor(call)).toEqual([{ status: 'awaiting_recording' }]);

    holdTenants(X);
    await finalize(call, X, XA);
    expect(await jobsFor(call)).toEqual([{ status: 'awaiting_recording' }]);
  });
});

// ─── Scheduled reports ──────────────────────────────────────────────────────

describe('scheduled report subscriptions on hold (TA10)', () => {
  const subscribe = (tenantId: string, accountId: string) => reportSubscriptionRepository.create({
    tenantId, accountId, kind: 'account', subjectId: accountId, cadence: 'daily', sendLocalTime: '07:30',
    sendWeekday: null, sendMonthday: null, timezone: 'Asia/Kolkata', formats: ['pdf'],
    recipientUserIds: [randomUUID()], enabled: true,
    // Two sends missed by NOW: an active subscription would catch up the latest period (RP14).
    nextRunAt: new Date('2026-11-07T02:00:00Z'), createdBy: randomUUID(),
  });
  const tick = () => createReportTick({ intervalMs: 60_000, renderTimeoutMs: 900_000, maxAttempts: 3 }, {
    runs: reportRunRepository,
    subscriptions: reportSubscriptionRepository,
    reportsEnabled: async () => true,
    subject: async () => ({ available: true, timezone: null }),
    dispatcher: { dispatch: async () => {}, idle: async () => {} },
    headObject: async () => null,
    apply: async () => { throw new Error('not reached'); },
    notify: async () => {},
    now: () => NOW,
  });
  const runsOf = async (subscriptionId: string) =>
    (await pool().query<{ period_start: string }>(
      'SELECT period_start::text AS period_start FROM report_runs WHERE subscription_id = $1', [subscriptionId])).rows;

  it('skips the held tenant`s period with no run and advances next_run_at past now; the active tenant`s run is made', async () => {
    const held = await subscribe(X, XA);
    const active = await subscribe(Y, YA);

    const result = await tick().runTick();
    expect(result.subscriptions).toMatchObject({ created: 1, errors: 0 });

    expect(await runsOf(held.id)).toEqual([]);
    const after = (await reportSubscriptionRepository.findById(X, held.id))!;
    expect(after.enabled).toBe(true);
    expect(after.next_run_at!.toISOString()).toBe(nextRunAt(held, NOW).toISOString());
    expect(after.next_run_at!.getTime()).toBeGreaterThan(NOW.getTime());

    expect(await runsOf(active.id)).toHaveLength(1);
  });

  it('no catch-up after the restore: the next tick before the next send makes nothing', async () => {
    const held = await subscribe(X, XA);
    await tick().runTick();
    resetTenantAccessGate();
    await tick().runTick();
    expect(await runsOf(held.id)).toEqual([]);
  });
});

// ─── On-demand report exports ────────────────────────────────────────────────

describe('an on-demand report export on hold still runs (TA10)', () => {
  it('the held tenant`s queued run is assembled and sent to the renderer', async () => {
    const queued = await reportRunRepository.create({
      tenantId: X, accountId: XA, kind: 'account', subjectId: XA,
      localFrom: '2026-10-01', localTo: '2026-10-31', timezone: 'UTC',
      rangeFrom: new Date('2026-10-01T00:00:00Z'), rangeTo: new Date('2026-11-01T00:00:00Z'),
      formats: ['pdf'], audience: 'supervisor', requestedBy: randomUUID(),
    }, { pendingLimit: 1000 });
    if (!queued.ok) throw new Error('queue full');

    const builder: ReportDatasetBuilder = async ({ run, now }) => ({
      dataset: { dataset_version: 1, run_id: run.id, kind: run.kind, audience: run.audience, generated_at: now.toISOString() } as never,
      details: [],
    });
    const dispatched: string[] = [];
    const assembler = createReportAssembler(
      { intervalMs: 60_000, maxDetailRows: 1000, maxAttempts: 3, buildTimeoutMs: 30_000 },
      {
        repo: reportRunRepository,
        subscriptions: reportSubscriptionRepository,
        subject: probeSubscriptionSubject,
        builders: { agent: builder, campaign: builder, account: builder },
        storage: { uploadStream: async () => 0, uploadJson: async () => 0 },
        dispatcher: { dispatch: async (run) => { dispatched.push(run.id); }, idle: async () => {} },
        now: () => new Date(),
      },
    );

    expect(await assembler.drain(() => false)).toEqual([{ runId: queued.run.id, outcome: 'sent', attempt: 1 }]);
    expect(dispatched).toEqual([queued.run.id]);
    const { rows: [row] } = await pool().query<{ status: string }>('SELECT status FROM report_runs WHERE id = $1', [queued.run.id]);
    expect(row!.status).toBe('rendering');
  });
});

// ─── Automations ────────────────────────────────────────────────────────────

describe('automations on hold (TA10)', () => {
  const KEY = `mvk_live_${'b2'.repeat(20)}`;
  const CONN = fakeConnection().id;
  const RULE: AgencyAutomationRule = {
    id: 'thanks', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: {
      kind: 'whatsapp_template', connection_id: CONN, template_name: 'payment_thanks', language: 'en',
      variables: { '1': { source: 'contact_field', field: 'name' } },
    },
  };
  let phones = 0;

  /** A dispositioned call of a running campaign with the rule, and its run written as the hook writes it. */
  async function queuedRun(tenantId: string, accountId: string): Promise<string> {
    phones += 1;
    const scope = { tenant_id: tenantId, account_id: accountId };
    const campaign = await insertAgencyCampaign({
      ...scope, status: 'running', name: `Dues ${phones}`,
      disposition_catalog: JSON.stringify([{ code: 'will_pay', label: 'Will pay' }]), automation_rules: JSON.stringify([RULE]),
    });
    const contact = await insertAgencyContact(campaign.id as string, {
      ...scope, phone_e164: `+9198100${String(phones).padStart(5, '0')}`, context: JSON.stringify({ name: 'Ravi' }),
    });
    const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
      ...scope, state: 'ended', outcome: 'connected', disposition_code: 'will_pay',
    });
    await enqueueRunsForAttempt(attempt.id as string);
    const { rows } = await pool().query<{ id: string }>('SELECT id::text FROM agency_action_runs WHERE attempt_id = $1', [attempt.id]);
    expect(rows).toHaveLength(1);
    return rows[0]!.id;
  }

  it('cancels a run queued before the hold with account_on_hold, sends nothing and reads no flag; the active tenant`s run is sent', async () => {
    const held = await queuedRun(X, XA);
    const active = await queuedRun(Y, YA);
    const transport = new FakeIntegrationTransport();
    transport.setConnections(KEY, [fakeConnection()]);
    transport.setTemplates(KEY, [fakeTemplate()]);
    const isEnabled = vi.fn(async () => true);
    const worker = new ActionRunWorker({
      safety: { beforeSend: async () => ({ kind: 'clear' as const }) },
      transport,
      resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }),
      isEnabled,
      random: () => 0.5,
    });

    expect(await worker.tick()).toMatchObject({ claimed: 2, cancelled: 1, sent: 1 });

    expect(await actionRunRepository.findById(held)).toMatchObject({ status: 'cancelled', reason: 'account_on_hold', detail: 'the account is on hold' });
    expect(await actionRunRepository.findById(active)).toMatchObject({ status: 'sent' });
    const sends = transport.calls.filter((c) => c.method === 'sendMessage');
    expect(sends).toHaveLength(1);
    expect(isEnabled).not.toHaveBeenCalledWith(X, XA);
  });

  it('the outcome and transition hooks` gate answers false for the held tenant with automations on; true for the active one', async () => {
    expect(await readAutomationGate(X, XA)).toBe(false);
    expect(await readAutomationGate(X, XA, 'campaign_transition')).toBe(false);
    expect(await readAutomationGate(Y, YA)).toBe(true);
    // Restored: the flag answers again.
    resetTenantAccessGate();
    expect(await readAutomationGate(X, XA)).toBe(true);
  });
});
