import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt } = await import('./agency-factories.js');
const { actionRunRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { enqueueRunsForAttempt } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { ActionRunWorker } = await import('../../../src/agency/integrations/action-run-worker.js');
const { ActionRunStatusCheck } = await import('../../../src/agency/integrations/action-run-status-check.js');
const { applyLinkEvent, defaultLinkEventDeps } = await import('../../../src/agency/integrations/integration-event-receiver.js');
const { actionRunLogRepository } = await import('../../../src/db/repositories/agency/action-run-log.repository.js');
const { toAutomationRunRow } = await import('../../../src/agency/integrations/automation-run-log.js');
const { ACTION_RUN_MAX_TRIES } = await import('../../../src/agency/integrations/action-run-backoff.js');
const { STATUS_CHECK_CEILING_MS } = await import('../../../src/agency/integrations/action-run-status.js');
const {
  FakeIntegrationTransport, fakeAutomation, fakeConnection, fakeDescribedAutomation, fakeTemplate, fakeTransportError,
} = await import('../../../src/agency/integrations/fake-integration-transport.js');
const { createActionRunSendSafety } = await import('../../../src/agency/integrations/action-run-send-safety.js');
const { agencyCampaignRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { IntegrationTransportError } = await import('../../../src/agency/integrations/integration-transport.js');
const { IntegrationLinkService } = await import('../../../src/agency/integrations/integration-link-service.js');
const { agencyIntegrationLinkRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { CredentialSealer, EnvKeyringWrapper } = await import('../../../src/telephony/credentials/credential-sealer.js');
const { randomBytes } = await import('node:crypto');
const { IntegrationCatalog } = await import('../../../src/agency/integrations/integration-catalog.js');
type ActionRunWorkerDeps = import('../../../src/agency/integrations/action-run-worker.js').ActionRunWorkerDeps;
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type Fake = InstanceType<typeof FakeIntegrationTransport>;

/**
 * Phase 2's send and the messages' status check on real Postgres (docs/integrations.md §8,
 * MV68–MV76), through the port's fake as MagickVoice answers: the run's idempotency key on every
 * try, MagickVoice's id and request id kept, a 422 reason final, a 5xx and a 402 tried again under
 * the same key, a `run_automation` run written skipped at the enqueue; then the status check moving runs forward only,
 * its ceiling, its per-account bound and its fence.
 */

beforeEach(async () => { await truncateAll(); phones = 0; });
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const KEY = `mvk_live_${'a1'.repeat(20)}`;
const CLEAR = { beforeSend: async () => ({ kind: 'clear' as const }) };
const CONN = fakeConnection().id;

function rule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'thanks', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: {
      kind: 'whatsapp_template', connection_id: CONN, template_name: 'payment_thanks', language: 'en',
      variables: { '1': { source: 'contact_field', field: 'name' } },
    },
    ...over,
  };
}

let phones = 0;
async function world(
  rules: AgencyAutomationRule[] = [rule()], account?: { tenant_id: string; account_id: string }, context: Record<string, unknown> = { name: 'Ravi' },
) {
  phones += 1;
  // Names are unique in an account (CN1): the first is 'Diwali dues', as the assertions below read it.
  const { rows: [{ n }] } = await q('SELECT count(*)::int AS n FROM agency_campaigns');
  const campaign = await insertAgencyCampaign({
    status: 'running', name: n === 0 ? 'Diwali dues' : `Diwali dues ${n + 1}`, ...(account ?? {}),
    disposition_catalog: JSON.stringify([{ code: 'will_pay', label: 'Will pay' }]), automation_rules: JSON.stringify(rules),
  });
  const contact = await insertAgencyContact(campaign.id as string, { phone_e164: `+9198000${String(phones).padStart(5, '0')}`, context: JSON.stringify(context), ...(account ?? {}) });
  const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, { state: 'ended', outcome: 'connected', disposition_code: 'will_pay', ...(account ?? {}) });
  await enqueueRunsForAttempt(attempt.id as string);
  return { tenant_id: campaign.tenant_id as string, account_id: campaign.account_id as string };
}

function fake(): Fake {
  const f = new FakeIntegrationTransport();
  f.setConnections(KEY, [fakeConnection()]);
  f.setTemplates(KEY, [fakeTemplate()]);
  return f;
}

const worker = (f: Fake, automationWaits?: ActionRunWorkerDeps['automationWaits']) => new ActionRunWorker({
  ...(automationWaits ? { automationWaits } : {}),
  safety: CLEAR, transport: f, resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }), isEnabled: async () => true, random: () => 0.5,
});
const statusCheck = (f: Fake, o: { now?: () => number; perAccount?: number } = {}) => new ActionRunStatusCheck(
  { transport: f, resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }), isEnabled: async () => true, ...(o.now ? { now: o.now } : {}) },
  o.perAccount ? { perAccount: o.perAccount } : {},
);

async function only() {
  const { rows } = await q('SELECT id::text FROM agency_action_runs');
  expect(rows).toHaveLength(1);
  return (await actionRunRepository.findById(rows[0].id as string))!;
}
const dueAgain = () => q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second' WHERE status = 'pending'`);
const checkDue = () => q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 second' WHERE next_check_at IS NOT NULL`);
const sends = (f: Fake) => f.calls.filter((c) => c.method === 'sendMessage');

describe('the send through the port (MV68–MV70, MV76)', () => {
  it('passes the run\'s idempotency key, keeps MagickVoice\'s id, request id and status, and is followed', async () => {
    await world();
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ claimed: 1, sent: 1 });
    const run = await only();
    expect(sends(f)).toEqual([expect.objectContaining({ request: expect.objectContaining({
      idempotencyKey: `run_${run.id}`, connectionId: CONN, to: '+919800000001',
      template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } },
    }) })]);
    expect(run).toMatchObject({
      status: 'sent', external_id: 'fake_1', request_id: 'req_fake_1', error_code: null, retryable: null, checks: 0,
    });
    const lead = run.next_check_at!.getTime() - run.sent_at!.getTime();
    expect(lead).toBeGreaterThan(50_000);
    expect(lead).toBeLessThan(70_000);
  });

  it('a 422 reason is final: the run failed with it, the code and the request id kept, never sent again', async () => {
    await world([rule({ action: { kind: 'whatsapp_template', connection_id: CONN, template_name: 'not_there', language: 'en', variables: {} } })]);
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ failed: 1 });
    expect(await only()).toMatchObject({
      status: 'failed', reason: 'template_not_found', error_code: 'validation_failed', retryable: false,
      detail: 'MagickVoice has no approved template of this name and language on the account',
    });
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ claimed: 0 });
    expect(sends(f)).toHaveLength(1);
  });

  it('a 5xx is tried again under the same key, then sent once', async () => {
    await world();
    const f = fake();
    f.failNext(fakeTransportError('service_unavailable'), 'sendMessage');
    expect(await worker(f).tick()).toMatchObject({ retried: 1 });
    expect(await only()).toMatchObject({ status: 'pending', reason: 'service_unavailable', error_code: 'service_unavailable', retryable: true, request_id: 'req_fake' });
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    const run = await only();
    expect(new Set(sends(f).map((c) => c.request!.idempotencyKey))).toEqual(new Set([`run_${run.id}`]));
    expect(sends(f)).toHaveLength(2);
    expect(f.messages()).toHaveLength(1);
  });

  it('a 402 is tried again under the same key and sends after the top-up (MagickVoice did not store it, MV76)', async () => {
    await world();
    const f = fake();
    f.setOutOfCredits(KEY);
    expect(await worker(f).tick()).toMatchObject({ retried: 1 });
    expect(await only()).toMatchObject({ status: 'pending', reason: 'insufficient_credits', retryable: true });
    f.setOutOfCredits(KEY, false);
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    expect(await only()).toMatchObject({ status: 'sent', external_id: 'fake_1', reason: null, error_code: null });
  });

  it('a 402 to the last try: failed insufficient_credits', async () => {
    await world();
    const f = fake();
    f.setOutOfCredits(KEY);
    for (let i = 1; i <= ACTION_RUN_MAX_TRIES; i++) {
      await dueAgain();
      await worker(f).tick();
    }
    expect(await only()).toMatchObject({ status: 'failed', reason: 'insufficient_credits', tries: ACTION_RUN_MAX_TRIES });
  });

  it('a 429 waits out its Retry-After (up to an hour, MV37), then sends under the same key', async () => {
    await world();
    const f = fake();
    f.failNext(fakeTransportError('rate_limited', { retryAfterSeconds: 600 }), 'sendMessage');
    const before = Date.now();
    expect(await worker(f).tick()).toMatchObject({ retried: 1 });
    const run = await only();
    expect(run).toMatchObject({ status: 'pending', reason: 'rate_limited', retryable: true });
    expect(run.next_attempt_at.getTime() - before).toBeGreaterThanOrEqual(599_000);
    // The fake's 429 carries a Retry-After by default, as MagickVoice's always does.
    expect(fakeTransportError('rate_limited').retryAfterSeconds).toBe(30);
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    expect(new Set(sends(f).map((c) => c.request!.idempotencyKey)).size).toBe(1);
  });

  it('a 409 conflict is tried again under the same key; idempotency_key_reused is final (MV38, MV76)', async () => {
    await world();
    const f = fake();
    f.failNext(fakeTransportError('conflict'), 'sendMessage');
    expect(await worker(f).tick()).toMatchObject({ retried: 1 });
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    await truncateAll();
    await world();
    const g = fake();
    g.failNext(fakeTransportError('idempotency_key_reused'), 'sendMessage');
    expect(await worker(g).tick()).toMatchObject({ failed: 1 });
    expect(await only()).toMatchObject({ status: 'failed', reason: 'idempotency_key_reused', retryable: false });
  });

  it('an inactive connection (MagickVoice\'s 422 connection_inactive, once Core\'s 409) is final', async () => {
    await world();
    const f = fake();
    f.setConnections(KEY, [fakeConnection({ status: 'inactive' })]);
    expect(await worker(f).tick()).toMatchObject({ failed: 1 });
    expect(await only()).toMatchObject({ status: 'failed', reason: 'connection_inactive', error_code: 'validation_failed', retryable: false });
  });

  it('a send under a key MagickVoice already used is the original message, replayed: accepted with its id', async () => {
    await world();
    const f = fake();
    const runId = (await q('SELECT id::text FROM agency_action_runs')).rows[0].id as string;
    const first = await f.sendMessage(KEY, { idempotencyKey: `run_${runId}`, connectionId: CONN, to: '+919800000001', template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } } });
    f.moveMessage(first.data.id, 'delivered');
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    expect(await only()).toMatchObject({ status: 'delivered', external_id: first.data.id, request_id: 'req_fake_original' });
    expect(f.messages()).toHaveLength(1);
  });

  it('a run re-claimed after its accepted send lost its write is replayed under its key: one message (MV32)', async () => {
    await world();
    const f = fake();
    const run0 = (await q('SELECT id::text FROM agency_action_runs')).rows[0].id as string;
    // MagickVoice accepted the first send, the worker died before markSent: the lease lapses.
    await f.sendMessage(KEY, { idempotencyKey: `run_${run0}`, connectionId: CONN, to: '+919800000001', template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } } });
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    expect(await only()).toMatchObject({ status: 'sent', external_id: 'fake_1' });
    expect(f.messages()).toHaveLength(1);
  });

  it('a message accepted and failed at once is failed with its reason and keeps MagickVoice\'s id (MV71)', async () => {
    await world();
    const f = fake();
    f.acceptAs('failed');
    expect(await worker(f).tick()).toMatchObject({ failed: 1 });
    expect(await only()).toMatchObject({ status: 'failed', reason: 'message_unknown', external_id: 'fake_1', send_unclear: false });
  });

  it('a 201 MagickVoice sent with an unreadable answer is tried again under its key and sent with the replayed id (MV96)', async () => {
    await world();
    const f = fake();
    const real = f.sendMessage.bind(f);
    f.sendMessage = async (key, req) => {
      await real(key, req);
      throw new IntegrationTransportError({ code: 'unexpected_response', message: 'MagickVoice answered 201 with a body that is not a message', status: 201, retryable: true });
    };
    expect(await worker(f).tick()).toMatchObject({ retried: 1, failed: 0 });
    expect(await only()).toMatchObject({ status: 'pending', reason: 'unexpected_response', send_unclear: true });
    f.sendMessage = real;
    await dueAgain();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    expect(f.messages()).toHaveLength(1);
    expect(await only()).toMatchObject({ status: 'sent', external_id: f.messages()[0]!.id });
  });

  it('unreadable on every try: sent with no id and not followed, never failed (MV96)', async () => {
    await world();
    const f = fake();
    f.sendMessage = async () => {
      throw new IntegrationTransportError({ code: 'unexpected_response', message: 'x', status: 201, requestId: 'req_u', retryable: true });
    };
    await q(`UPDATE agency_action_runs SET tries = $1`, [ACTION_RUN_MAX_TRIES - 1]);
    expect(await worker(f).tick()).toMatchObject({ sent: 1, failed: 0 });
    expect(await only()).toMatchObject({
      status: 'sent', external_id: null, next_check_at: null, reason: 'unexpected_response', request_id: 'req_u', send_unclear: false,
    });
  });

  it('a deferral gives the try back to every run, one whose last send is unclear included (a deferral never sends)', async () => {
    await world();
    const [claimed] = await actionRunRepository.claimDue(1, 120_000);
    expect(await actionRunRepository.defer(claimed!.id, 1, new Date(Date.now() + 60_000), 'outside_calling_hours', null)).toBe(true);
    expect(await only()).toMatchObject({ status: 'pending', tries: 0 });
    // Its fifth send timed out (unclear); the sixth's claim falls outside the calling hours.
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second', send_unclear = true, tries = $1`, [ACTION_RUN_MAX_TRIES - 1]);
    const [again] = await actionRunRepository.claimDue(1, 120_000);
    expect(again).toMatchObject({ tries: ACTION_RUN_MAX_TRIES, send_unclear: true });
    expect(await actionRunRepository.defer(again!.id, ACTION_RUN_MAX_TRIES, new Date(Date.now() + 60_000), 'outside_calling_hours', 'x')).toBe(true);
    expect(await only()).toMatchObject({ status: 'pending', tries: ACTION_RUN_MAX_TRIES - 1, send_unclear: true, reason: 'outside_calling_hours' });
    // Tomorrow's claim is the sixth send, not past the last: it is sent under the same key.
    await dueAgain();
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ sent: 1, failed: 0 });
    expect(await only()).toMatchObject({ status: 'sent', tries: ACTION_RUN_MAX_TRIES, send_unclear: false });
    expect(sends(f)).toHaveLength(1);
  });

  it('a deferral is fenced: a stale claim\'s defer writes nothing, the tries untouched', async () => {
    await world();
    const [claimed] = await actionRunRepository.claimDue(1, 120_000);
    expect(await actionRunRepository.defer(claimed!.id, 2, new Date(Date.now() + 60_000), 'pace_limited', null)).toBe(false);
    expect(await only()).toMatchObject({ status: 'sending', tries: 1 });
  });

  it('a run claimed past its last send (its worker died mid-send) fails tries_exhausted, never with the deferral\'s reason it carries', async () => {
    await world();
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now() - interval '10 minutes', tries = $1,
                    send_unclear = true, reason = 'outside_calling_hours', detail = 'x'`, [ACTION_RUN_MAX_TRIES]);
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ failed: 1, sent: 0 });
    expect(await only()).toMatchObject({
      status: 'failed', reason: 'tries_exhausted', tries: ACTION_RUN_MAX_TRIES + 1,
      detail: `Its last send (${ACTION_RUN_MAX_TRIES}) did not finish, so it may or may not have gone through; it is not sent again`,
    });
    expect(sends(f)).toEqual([]);
  });

  it('a run_automation run is written pending and started under its run_<id> key with its event, variables and data; sent, followed on the fallback (MV117, MV127)', async () => {
    await world([rule({ action: { kind: 'run_automation', automation_id: 'auto_1', variables: { who: { source: 'contact_field', field: 'name' } } } })]);
    const run = await only();
    expect(run).toMatchObject({ status: 'pending', action_kind: 'run_automation', reason: null });
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ claimed: 1, sent: 1 });
    const started = f.calls.filter((c) => c.method === 'runAutomation');
    expect(started).toHaveLength(1);
    expect(started[0]!.automationRequest).toEqual({
      idempotencyKey: `run_${run.id}`, automationId: 'auto_1', eventName: 'call.dispositioned', variables: { who: 'Ravi' },
      data: expect.objectContaining({ campaign_name: 'Diwali dues', attempt_id: run.attempt_id, trigger: 'call.dispositioned', outcome: 'connected', disposition_code: 'will_pay' }),
    });
    expect(f.calls.some((c) => c.method === 'sendMessage')).toBe(false);
    const sent = await only();
    expect(sent).toMatchObject({ status: 'sent', external_id: 'fake_run_1', request_id: 'req_fake_run_1', send_unclear: false });
    // MV127 (amending MV118): its first fallback look 15 minutes after the start, nothing to claim before.
    expect(sent.next_check_at!.getTime() - sent.sent_at!.getTime()).toBeGreaterThan(14 * 60_000);
    expect(sent.next_check_at!.getTime() - sent.sent_at!.getTime()).toBeLessThan(16 * 60_000);
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 0 });
  });

  it('only what is needed leaves: exactly the names a rule maps, and with leave_out the ids alone, an empty name left out (MV165)', async () => {
    const variables = {
      who: { source: 'contact_field', field: 'name' }, email: { source: 'contact_field', field: 'email' }, promise: { source: 'fact', fact: 'promise_date' },
    } as const;
    await world([
      rule({ id: 'needed', action: { kind: 'run_automation', automation_id: 'auto_1', variables, missing_values: 'leave_out' } }),
      // A rule saved before `missing_values` and `frequency`, as it is stored: a name with no value skips it.
      rule({ id: 'saved_before', action: { kind: 'run_automation', automation_id: 'auto_1', variables } }),
      rule({ id: 'saved_before_full', action: { kind: 'run_automation', automation_id: 'auto_1', variables: { who: variables.who } } }),
    ]);
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ sent: 2 });
    const byRule = async (ruleId: string) => {
      const { rows } = await q('SELECT id::text FROM agency_action_runs WHERE rule_id = $1', [ruleId]);
      return (await actionRunRepository.findById(rows[0]!.id as string))!;
    };
    const run = await byRule('needed');
    const ids = { campaign_id: run.campaign_id, attempt_id: run.attempt_id, contact_id: expect.any(String), trigger: 'call.dispositioned' };
    const requests = f.calls.flatMap((c) => (c.method === 'runAutomation' ? [c.automationRequest!] : []));
    const needed = requests.find((r) => r.idempotencyKey === `run_${run.id}`)!;
    // `toStrictEqual`: nothing beside these leaves, not even a name with no value.
    expect(needed).toStrictEqual({ idempotencyKey: `run_${run.id}`, automationId: 'auto_1', eventName: 'call.dispositioned', variables: { who: 'Ravi' }, data: ids });
    const before = requests.find((r) => r !== needed)!;
    expect(before.variables).toStrictEqual({ who: 'Ravi' });
    expect(before.data).toStrictEqual({ ...ids, campaign_name: 'Diwali dues', outcome: 'connected', disposition_code: 'will_pay' });
    expect(await byRule('saved_before')).toMatchObject({ status: 'skipped', reason: 'variable_unavailable', detail: "variable 'email' has no value for this call" });
    // Neither says how often, so neither keeps a turn: every call runs it, as it did.
    expect((await q('SELECT count(*)::int AS n FROM agency_automation_turns')).rows).toEqual([{ n: 0 }]);
  });

  it('no detail leaves blank with leave_out: an empty cell, a spaces-only cell, a missing column and a call with no promise (MV165)', async () => {
    const column = (field: string) => ({ source: 'contact_field' as const, field });
    const variables = {
      customer_name: column('name'), customer_email: column('email'), city: column('city'), branch: column('branch'),
      promise_amount: { source: 'fact' as const, fact: 'promise_amount' as const }, promise_date: { source: 'fact' as const, fact: 'promise_date' as const },
      call_notes: { source: 'fact' as const, fact: 'notes' as const }, outcome: { source: 'fact' as const, fact: 'outcome' as const },
    };
    await world([rule({ action: { kind: 'run_automation', automation_id: 'auto_1', variables, missing_values: 'leave_out' } })], undefined, { name: 'Ravi', email: '', city: '   ' });
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    const [request] = f.calls.flatMap((c) => (c.method === 'runAutomation' ? [c.automationRequest!] : []));
    expect(request!.variables).toStrictEqual({ customer_name: 'Ravi', outcome: 'connected' });
  });

  it('a run_automation start that timed out is tried again under the same key, and MagickVoice replays it into one run (MV81, MV96)', async () => {
    await world([rule({ action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} } })]);
    const f = fake();
    f.failNext('service_unavailable', 'runAutomation');
    expect(await worker(f).tick()).toMatchObject({ retried: 1 });
    const retried = await only();
    expect(retried).toMatchObject({ status: 'pending', reason: 'service_unavailable', send_unclear: true });
    await q('UPDATE agency_action_runs SET next_attempt_at = now()');
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    const keys = f.calls.filter((c) => c.method === 'runAutomation').map((c) => c.automationRequest!.idempotencyKey);
    expect(keys).toEqual([`run_${retried.id}`, `run_${retried.id}`]);
    expect(f.automationRuns()).toHaveLength(1);
  });

  it('an automation MagickVoice does not have is failed not_found, final, no second try', async () => {
    await world([rule({ action: { kind: 'run_automation', automation_id: 'gone', variables: {} } })]);
    const f = fake();
    f.setAutomations(KEY, [fakeAutomation()]);
    expect(await worker(f).tick()).toMatchObject({ failed: 1 });
    expect(await only()).toMatchObject({ status: 'failed', reason: 'not_found', retryable: false });
  });
});

describe('a key replaced while a send was unclear (MV81)', () => {
  const NEW_KEY = `mvk_live_${'b2'.repeat(20)}`;

  async function linked(w: { tenant_id: string; account_id: string }, f: Fake) {
    const sealer = new CredentialSealer(new EnvKeyringWrapper(`k1:${randomBytes(32).toString('base64')}`, 'k1'));
    const service = new IntegrationLinkService({ repo: agencyIntegrationLinkRepository, sealer: () => sealer, transport: () => f });
    await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT (id) DO NOTHING`,
      [w.tenant_id, `t-${w.tenant_id.slice(0, 8)}`]);
    const actor = { tenantId: w.tenant_id, accountId: w.account_id, userId: randomUUID() };
    expect(await service.connect(actor, KEY)).toMatchObject({ ok: true });
    return { service, actor };
  }

  /** A worker on the account's real link, whose sends give up after 20 ms. */
  const linkedWorker = (f: Fake, service: InstanceType<typeof IntegrationLinkService>) => new ActionRunWorker({
    safety: CLEAR, transport: f, resolveApiKey: (tenantId, accountId) => service.openKey({ tenantId, accountId }),
    isEnabled: async () => true, random: () => 0.5,
  }, { sendTimeoutMs: 20 });

  it('MagickVoice sent, the try timed out, the key was replaced: claimed again, nothing sent a second time', async () => {
    const w = await world();
    const f = fake();
    f.setConnections(NEW_KEY, [fakeConnection()]);
    f.setTemplates(NEW_KEY, [fakeTemplate()]);
    const { service, actor } = await linked(w, f);
    // MagickVoice takes the send, but the answer comes too late for the worker's deadline.
    const real = f.sendMessage.bind(f);
    f.sendMessage = async (key, req) => {
      const answer = await real(key, req);
      await new Promise((r) => setTimeout(r, 200));
      return answer;
    };
    expect(await linkedWorker(f, service).tick()).toMatchObject({ retried: 1 });
    expect(await only()).toMatchObject({ status: 'pending', reason: 'timeout', send_unclear: true });
    expect(f.messages()).toHaveLength(1);

    // An admin replaces the key (MV11): the same MagickVoice integration, a new API key.
    expect(await service.rotate(actor, NEW_KEY)).toMatchObject({ ok: true });
    f.sendMessage = real;
    await dueAgain();
    expect(await linkedWorker(f, service).tick()).toMatchObject({ failed: 1, sent: 0 });
    expect(await only()).toMatchObject({
      status: 'failed', reason: 'key_rotated_after_unclear_send',
      detail: "The MagickVoice key was replaced while this message's send was unclear, so it was not sent again to avoid a duplicate",
    });
    // One message, and no send under the new key at all.
    expect(f.messages()).toHaveLength(1);
    expect(sends(f).filter((c) => c.keyPrefix === NEW_KEY.slice(0, 15))).toEqual([]);
  });

  it('the campaign stopped while a send was unclear: Stop leaves it, the worker sends it again under its key and gets the original (MV48)', async () => {
    const w = await world();
    const f = fake();
    const { service } = await linked(w, f);
    const real = f.sendMessage.bind(f);
    f.sendMessage = async (key, req) => {
      const answer = await real(key, req);
      await new Promise((r) => setTimeout(r, 200));
      return answer;
    };
    expect(await linkedWorker(f, service).tick()).toMatchObject({ retried: 1 });
    // Its worker died mid-send instead: a lapsed `sending` run whose send is unclear.
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now() - interval '10 minutes'`);
    const { rows: [campaign] } = await q('SELECT campaign_id::text AS id FROM agency_action_runs');
    expect(await agencyCampaignRepository.transitionStatus(campaign.id as string, ['running'], 'stopping')).toMatchObject({ status: 'stopping' });
    expect(await only()).toMatchObject({ status: 'sending', send_unclear: true });
    f.sendMessage = real;
    const resolving = new ActionRunWorker({
      safety: createActionRunSendSafety(), transport: f, resolveApiKey: (tenantId, accountId) => service.openKey({ tenantId, accountId }),
      isEnabled: async () => true, random: () => 0.5,
    });
    expect(await resolving.tick()).toMatchObject({ sent: 1, cancelled: 0 });
    // The original message, replayed: one message, and the run says it was sent.
    expect(f.messages()).toHaveLength(1);
    expect(await only()).toMatchObject({ status: 'sent', external_id: f.messages()[0]!.id, send_unclear: false });
  });

  it('a definite refusal before the key was replaced: the new key sends it', async () => {
    const w = await world();
    const f = fake();
    f.setConnections(NEW_KEY, [fakeConnection()]);
    f.setTemplates(NEW_KEY, [fakeTemplate()]);
    const { service, actor } = await linked(w, f);
    f.failNext(fakeTransportError('rate_limited'), 'sendMessage');
    expect(await linkedWorker(f, service).tick()).toMatchObject({ retried: 1 });
    expect(await only()).toMatchObject({ send_unclear: false });
    expect(await service.rotate(actor, NEW_KEY)).toMatchObject({ ok: true });
    await dueAgain();
    expect(await linkedWorker(f, service).tick()).toMatchObject({ sent: 1 });
    expect(await only()).toMatchObject({ status: 'sent', send_unclear: false, key_ref: expect.stringMatching(/:2$/) });
  });
});

describe('the status check (MV70–MV74)', () => {
  async function sent(f: Fake) {
    await world();
    await worker(f).tick();
    return only();
  }

  it('near the claims\' cap it stops following, so the fence on checks always moves; the claim itself stops one at the cap', async () => {
    const f = fake();
    await sent(f);
    await q(`UPDATE agency_action_runs SET checks = 998, next_check_at = now() - interval '1 second'`);
    const reads = () => f.calls.filter((c) => c.method === 'getMessage').length;
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, stopped: 1 });
    expect(reads()).toBe(0);
    expect(await only()).toMatchObject({ status: 'sent', checks: 999, next_check_at: null, reason: 'delivery_status_unchecked' });
    // A stop that never landed: the next claim, at the cap, stops following on its own.
    await q(`UPDATE agency_action_runs SET checks = 999, next_check_at = now() - interval '1 second', reason = NULL`);
    const [claimed] = await actionRunRepository.claimStatusChecks(10, 10, 120_000);
    expect(claimed).toMatchObject({ checks: 1000 });
    expect(await only()).toMatchObject({ checks: 1000, next_check_at: null });
    expect(await actionRunRepository.claimStatusChecks(10, 10, 120_000)).toEqual([]);
  });

  it('moves a run sent → delivered → read, each when due, then stops following it', async () => {
    const f = fake();
    const run = await sent(f);
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 0 });
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, unchanged: 1 });
    f.moveMessage(run.external_id!, 'delivered');
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ moved: 1 });
    expect(await only()).toMatchObject({ status: 'delivered', delivered_at: expect.any(Date), checks: 2 });
    f.moveMessage(run.external_id!, 'read');
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ moved: 1 });
    expect(await only()).toMatchObject({ status: 'read', read_at: expect.any(Date), next_check_at: null });
    await q(`UPDATE agency_action_runs SET next_check_at = NULL`);
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 0 });
  });

  it('a delivery failure is the run\'s failed with its reason, finished', async () => {
    const f = fake();
    const run = await sent(f);
    f.moveMessage(run.external_id!, 'failed', { code: 'recipient_unavailable', message: 'MagickVoice words' });
    await checkDue();
    await statusCheck(f).tick();
    const after = await only();
    expect(after).toMatchObject({ status: 'failed', reason: 'message_recipient_unavailable', next_check_at: null });
    expect(after.detail).not.toContain('MagickVoice words');
    expect(after.finished_at!.getTime()).toBeGreaterThanOrEqual(run.finished_at!.getTime());
  });

  it('never backwards, in SQL too: a stale write that would move a delivered run back is refused', async () => {
    const f = fake();
    const run = await sent(f);
    await q(`UPDATE agency_action_runs SET status = 'delivered', next_check_at = now() - interval '1 second'`);
    const [claimed] = await actionRunRepository.claimStatusChecks(10, 10, 120_000);
    const back = { status: 'sent' as const, reason: null, detail: null, deliveredAt: null, readAt: null, nextCheckAt: new Date(Date.now() + 60_000), requestId: null };
    expect(await actionRunRepository.recordStatusCheck(claimed!.id, claimed!.checks, back)).toBe(false);
    expect(await actionRunRepository.recordStatusCheck(claimed!.id, claimed!.checks, { ...back, status: 'failed' })).toBe(false);
    expect((await only()).status).toBe('delivered');
    // The fake says sent (older than the run): the check keeps delivered and looks again.
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ unchanged: 1 });
    expect(await only()).toMatchObject({ status: 'delivered', external_id: run.external_id });
  });

  it('the fence: a write under an older claim\'s checks is refused', async () => {
    const f = fake();
    await sent(f);
    await checkDue();
    const [first] = await actionRunRepository.claimStatusChecks(10, 10, 0);
    await checkDue();
    const [second] = await actionRunRepository.claimStatusChecks(10, 10, 120_000);
    expect(second!.checks).toBe(first!.checks + 1);
    const move = { status: 'read' as const, reason: null, detail: null, deliveredAt: null, readAt: new Date(), nextCheckAt: null, requestId: null };
    expect(await actionRunRepository.recordStatusCheck(first!.id, first!.checks, move)).toBe(false);
    expect(await actionRunRepository.recordStatusCheck(second!.id, second!.checks, move)).toBe(true);
  });

  it('the ceiling: 48 hours after the send it stops, leaving the run sent with a note; nothing asked', async () => {
    const f = fake();
    const run = await sent(f);
    await checkDue();
    const later = run.sent_at!.getTime() + STATUS_CHECK_CEILING_MS + 1_000;
    expect(await statusCheck(f, { now: () => later }).tick()).toMatchObject({ stopped: 1 });
    expect(await only()).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', next_check_at: null,
      detail: 'Stopped checking delivery 48 hours after it was sent' });
    expect(f.calls.filter((c) => c.method === 'getMessage')).toEqual([]);
  });

  it('at most its per-account bound per pass: one busy account never takes another\'s turn', async () => {
    const f = fake();
    const busy = { tenant_id: randomUUID(), account_id: randomUUID() };
    for (let i = 0; i < 4; i++) await world([rule({ id: `r${i}` })], busy);
    const quiet = await world([rule({ id: 'q' })]);
    await worker(f).tick();
    // The busy account's runs are oldest due: without the bound they would fill the batch.
    expect((await q(`SELECT count(*)::int AS n FROM agency_action_runs WHERE status = 'sent'`)).rows[0].n).toBe(5);
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 hour' WHERE tenant_id = $1`, [busy.tenant_id]);
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 minute' WHERE tenant_id = $1`, [quiet.tenant_id]);
    const claimed = await actionRunRepository.claimStatusChecks(3, 2, 120_000);
    expect(claimed.filter((c) => c.tenant_id === busy.tenant_id)).toHaveLength(2);
    expect(claimed.filter((c) => c.tenant_id === quiet.tenant_id)).toHaveLength(1);
  });

  it('per account over ALL due runs: a backlog far past any window never hides another account\'s one due run (MV82)', async () => {
    const c = await insertAgencyCampaign({});
    const insert = (tenant: string, account: string, n: number, due: string) => q(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, attempt_id,
                                       payload, status, external_id, sent_at, next_check_at)
       SELECT $1, $2, $3, 'r', '{}', 'call.dispositioned', 'campaign', 'whatsapp_template', gen_random_uuid(), '{}', 'sent', 'm' || g, now(),
              now() - $5::interval - g * interval '1 ms'
         FROM generate_series(1, $4::int) g`, [tenant, account, c.id, n, due]);
    const busy = { t: randomUUID(), a: randomUUID() };
    // 5,000 due runs, every one older than the others' (the old claim's window held 4 × the batch).
    await insert(busy.t, busy.a, 5_000, '3 hours');
    const quiet = Array.from({ length: 20 }, () => ({ t: randomUUID(), a: randomUUID() }));
    for (const o of quiet) await insert(o.t, o.a, 1, '1 minute');
    // The defaults (200 a pass, 50 an account): the busy account's 50 and every quiet one's run.
    const claimed = await actionRunRepository.claimStatusChecks(200, 50, 120_000);
    expect(claimed.filter((r) => r.tenant_id === busy.t)).toHaveLength(50);
    expect(new Set(claimed.filter((r) => r.tenant_id !== busy.t).map((r) => r.tenant_id))).toEqual(new Set(quiet.map((o) => o.t)));
    // A small batch still reaches the quiet accounts in the first pass: the busy one gives up its turn past its cap.
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 second' WHERE tenant_id <> $1`, [busy.t]);
    const small = await actionRunRepository.claimStatusChecks(3, 1, 120_000);
    expect(small.filter((r) => r.tenant_id === busy.t)).toHaveLength(1);
    expect(small.filter((r) => r.tenant_id !== busy.t)).toHaveLength(2);
  });
});

describe('following a started automation (MV169, MV170)', () => {
  const DAY = 86_400_000;
  async function startedRun(f: Fake) {
    f.setAutomations(KEY, [fakeDescribedAutomation({ id: 'auto_1' })]);
    await world([rule({ action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} } })]);
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
    return only();
  }

  it('an automation nobody has read since the restart: the start is written, its wait learned once, its first look brought to a minute (MV172)', async () => {
    const f = fake();
    f.setAutomations(KEY, [fakeDescribedAutomation({ id: 'auto_1' })]);
    const catalog = new IntegrationCatalog({
      linkRef: async () => ({ kind: 'ok', keyRef: 'link_1:1' }), openKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }), transport: () => f,
    });
    const waits = {
      known: (tenantId: string, accountId: string, id: string) => catalog.hasWait({ tenantId, accountId }, id),
      learn: (tenantId: string, accountId: string, id: string) => catalog.learnWait({ tenantId, accountId }, id),
    };
    const minutes = (run: { next_check_at: Date | null; sent_at: Date | null }) => (run.next_check_at!.getTime() - run.sent_at!.getTime()) / 60_000;
    const reads = () => f.calls.filter((c) => c.method === 'getAutomation').length;
    for (const expected of [1, 1]) {
      await truncateAll();
      await world([rule({ action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} } })]);
      expect(await worker(f, waits).tick()).toMatchObject({ sent: 1 });
      await vi.waitFor(async () => expect(minutes(await only())).toBeLessThan(2));
      expect(minutes(await only())).toBeGreaterThan(0.9);
      expect(reads()).toBe(expected);
    }
    await checkDue();
    const run = await only();
    f.reportSteps(run.external_id!, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], new Date(Date.now() + 5 * DAY).toISOString());
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, unchanged: 1 });
    expect(await lineOf(await only())).toMatch(/^WhatsApp sent\. Waiting until /);
  });

  it('a first look is brought forward only while it is still to come and later than asked (MV172)', async () => {
    const f = fake();
    const run = await startedRun(f);
    const soon = new Date(Date.now() + 60_000);
    const bring = async (change: string) => {
      await q(`UPDATE agency_action_runs SET status = 'sent', checks = 0, waiting_until = NULL, next_check_at = now() + interval '15 minutes'`);
      await q(`UPDATE agency_action_runs SET ${change}`);
      const before = (await only()).next_check_at;
      const moved = await actionRunRepository.bringFirstLookForward(run.id, soon);
      expect((await only()).next_check_at).toEqual(moved ? soon : before);
      return moved;
    };
    expect(await bring('checks = 0')).toBe(true);
    for (const change of [
      'checks = 1', `status = 'delivered'`, 'next_check_at = NULL', `next_check_at = now() + interval '5 seconds'`, `waiting_until = now() + interval '1 day'`,
    ]) expect(await bring(change), change).toBe(false);
  });

  it('a five-day wait: followed past 48 hours to its end, its steps kept, then one look after it finished finds the refused message', async () => {
    const f = fake();
    const run = await startedRun(f);
    expect(run).toMatchObject({ status: 'sent', steps: [{ index: 0, status: 'pending' }, { index: 2, status: 'pending' }], waiting_until: null, wait_looks: 0 });
    const until = new Date(Date.now() + 5 * DAY);
    f.reportSteps(run.external_id!, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], until.toISOString());
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, unchanged: 1 });
    const waiting = await only();
    expect(waiting).toMatchObject({ status: 'sent', waiting_until: until, wait_looks: 1, steps: [{ status: 'sent' }, { status: 'waiting' }] });
    expect(waiting.next_check_at!.getTime()).toBe(until.getTime() + 60_000);

    // A look that could not be answered forgets nothing it said.
    f.failNext('timeout', 'getAutomationRun');
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ error: 1 });
    expect(await only()).toMatchObject({ waiting_until: until, wait_looks: 2, steps: [{ status: 'sent' }, { status: 'waiting' }] });

    // Past the 48-hour ceiling, its wait over: asked, not stopped.
    f.finishRun(run.external_id!, 'succeeded');
    await checkDue();
    const then = until.getTime() + 60_000;
    expect(await statusCheck(f, { now: () => then }).tick()).toMatchObject({ claimed: 1, moved: 1 });
    expect(await only()).toMatchObject({ status: 'delivered', waiting_until: null, steps: [{ status: 'sent' }, { status: 'sent' }] });

    // The one later look, as its finish event asks for one: the email's provider refused it.
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 second'`);
    const before = await only();
    f.reportSteps(run.external_id!, [{ index: 2, status: 'failed', error_code: 'delivery_failed' }]);
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, stopped: 1 });
    const after = await only();
    expect(after).toMatchObject({ status: 'delivered', next_check_at: null, reason: null, steps: [{ status: 'sent' }, { status: 'failed', error_code: 'delivery_failed' }] });
    expect(after.finished_at).toEqual(before.finished_at);
    expect(after.delivered_at).toEqual(before.delivered_at);
    expect(await statusCheck(f).tick()).toMatchObject({ claimed: 0 });
  });

  /** The run log's line, read as the console reads it. */
  async function lineOf(run: Awaited<ReturnType<typeof only>>) {
    const page = await actionRunLogRepository.listForCampaign({
      tenantId: run.tenant_id, accountId: run.account_id, campaignId: run.campaign_id, filters: {}, limit: 10,
    });
    return toAutomationRunRow(page.rows[0]!).automation!.line;
  }
  /** The finished event as the receiver and the sweep apply it: MagickVoice's one snapshot, never sent again. */
  async function finishByEvent(f: Fake, run: Awaited<ReturnType<typeof only>>) {
    const event = f.finishRun(run.external_id!, 'succeeded')!;
    const link = { id: randomUUID(), tenant_id: run.tenant_id, account_id: run.account_id, external_account_id: event.account_id };
    expect(await applyLinkEvent(link, event, { ...defaultLinkEventDeps(), claimEvent: async () => true, setEventResult: async () => {} })).toBe('applied');
  }

  it.each([['at once', false], ['after a five-day wait step, past every ceiling a run without a wait has', true]] as const)(
    'a message refused after the finished event is found by the one later look, and the line says so (%s)', async (_label, waited) => {
      const f = fake();
      const run = await startedRun(f);
      if (waited) {
        // As the days leave it: started five days ago, its wait followed and just over.
        await q(`UPDATE agency_action_runs SET sent_at = now() - interval '5 days', checks = 4, wait_looks = 1, waiting_until = now() - interval '1 minute' WHERE id = $1`, [run.id]);
      }
      f.reportSteps(run.external_id!, [{ index: 0, status: 'sent' }, { index: 2, status: 'pending' }]);
      await finishByEvent(f, run);
      const finished = await only();
      expect(finished).toMatchObject({ status: 'delivered', waiting_until: null });
      expect(await lineOf(finished)).toBe('WhatsApp and email sent.');
      const minutes = (finished.next_check_at!.getTime() - finished.finished_at!.getTime()) / 60_000;
      expect(minutes).toBeGreaterThan(14);
      expect(minutes).toBeLessThan(16);

      // Refused within seconds: `delivery_failed` first, its own reason by the time of the look.
      f.reportSteps(run.external_id!, [{ index: 0, status: 'failed', error_code: 'delivery_failed' }]);
      expect(await statusCheck(f).tick()).toMatchObject({ claimed: 0 });
      f.reportSteps(run.external_id!, [{ index: 0, status: 'failed', error_code: 'connection_inactive' }]);
      await checkDue();
      expect(await statusCheck(f).tick()).toMatchObject({ claimed: 1, stopped: 1 });
      const after = await only();
      expect(await lineOf(after)).toBe('1 of 2 sent. WhatsApp not sent: Sales phone is logged out.');
      expect(after).toMatchObject({ status: 'delivered', next_check_at: null, finished_at: finished.finished_at });
    });

  it('a look that raced the finish\'s event cannot take the run back to started', async () => {
    const f = fake();
    const run = await startedRun(f);
    await checkDue();
    const [claimed] = await actionRunRepository.claimStatusChecks(10, 10, 120_000);
    await q(`UPDATE agency_action_runs SET status = 'delivered', next_check_at = now() + interval '15 minutes' WHERE id = $1`, [run.id]);
    const look = { reason: null, detail: null, nextCheckAt: new Date(), requestId: null, progress: { steps: null, waitingUntil: null, waitLooks: 0 } };
    expect(await actionRunRepository.recordAutomationRunCheck(run.id, claimed!.checks, { ...look, status: 'sent' })).toBe(false);
    expect(await actionRunRepository.recordAutomationRunCheck(run.id, claimed!.checks, { ...look, nextCheckAt: null, status: 'failed' })).toBe(false);
    expect(await only()).toMatchObject({ status: 'delivered', steps: [{ status: 'pending' }, { status: 'pending' }] });
  });

  it('an older MagickVoice reports no steps, no wait, the thinned schedule, no later look', async () => {
    const f = fake();
    f.answerAsOlder();
    const run = await startedRun(f);
    expect(run).toMatchObject({ status: 'sent', steps: null, waiting_until: null });
    f.finishRun(run.external_id!, 'succeeded');
    await checkDue();
    expect(await statusCheck(f).tick()).toMatchObject({ moved: 1 });
    expect(await only()).toMatchObject({ status: 'delivered', steps: null, next_check_at: null });
  });
});
