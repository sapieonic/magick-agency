import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => {
    const log = (...line: unknown[]) => { logged.push(line); };
    return { info: log, warn: log, error: log, debug: log };
  },
}));

const { AGENCY_AUTO_DISPOSITION_OUTCOMES } = await import('@magick-agency/contracts/agency');
const { insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt } = await import('./agency-factories.js');
const { enqueueRunsForAttempt } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { ActionRunWorker } = await import('../../../src/agency/integrations/action-run-worker.js');
const { ActionRunStatusCheck } = await import('../../../src/agency/integrations/action-run-status-check.js');
const { applyLinkEvent, defaultLinkEventDeps } = await import('../../../src/agency/integrations/integration-event-receiver.js');
const { createActionRunSendSafety } = await import('../../../src/agency/integrations/action-run-send-safety.js');
const { actionRunLogRepository } = await import('../../../src/db/repositories/agency/action-run-log.repository.js');
const { toAutomationRunRow } = await import('../../../src/agency/integrations/automation-run-log.js');
const { eraseCustomerRows } = await import('../../../src/agency/customer-erasure.js');
const { dncRepository } = await import('../../../src/dnc/dnc.repository.js');
const { FakeIntegrationTransport, fakeAutomation, fakeDescribedAutomation } = await import('../../../src/agency/integrations/fake-integration-transport.js');
const { createMagickVoiceFetchTransport } = await import('../../../src/agency/integrations/magickvoice-fetch-transport.js');
const { config } = await import('../../../src/config/index.js');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type Fake = InstanceType<typeof FakeIntegrationTransport>;

/**
 * An automation after finished campaign calls, end to end inside Agency on real Postgres
 * (docs/integrations.md MV160–MV170): the call's end writes the run, the real worker with the real
 * safety checks starts it, MagickVoice's answers (the port's fake) and events move it, and what
 * became of it decides whether the contact's next call starts another. The parts have their own
 * tests (`automation-turns`, `action-run-sends`, `action-run-safety`); this walks them together.
 */

const KEY = `mvk_live_${'c3'.repeat(20)}`;
const PHONE = '+919800000001';
const DAY = 86_400_000;
const LIMITS = { ...config.agency.automations };
const ALWAYS = { calling_window_start: '00:00:00', calling_window_end: '24:00:00', calling_days: [1, 2, 3, 4, 5, 6, 7] };

beforeEach(truncateAll);
afterEach(() => { Object.assign(config.agency.automations, LIMITS); });
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const VARIABLES = {
  customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'Email' }, outcome: { source: 'fact', fact: 'outcome' },
} as const;
function rule(over: Partial<AgencyAutomationRule> = {}, action: Record<string, unknown> = {}): AgencyAutomationRule {
  return {
    id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
    action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Send details', variables: VARIABLES, missing_values: 'leave_out', ...action },
    ...over,
  } as AgencyAutomationRule;
}
const ONCE = { mode: 'once_per_contact' } as const;

interface Owner { tenant_id: string; account_id: string }
async function world(rules: AgencyAutomationRule[], o: { owner?: Owner; phone?: string; context?: Record<string, unknown>; campaign?: Record<string, unknown> } = {}) {
  // Names are unique in an account (CN1): the first is 'Diwali dues', as the assertions below read it.
  const { rows: [{ n: others }] } = await q('SELECT count(*)::int AS n FROM agency_campaigns');
  const campaign = await insertAgencyCampaign({
    status: 'running', name: others === 0 ? 'Diwali dues' : `Diwali dues ${others + 1}`, automation_rules: JSON.stringify(rules), ...ALWAYS,
    disposition_catalog: JSON.stringify([{ code: 'will_pay', label: 'Will pay', is_success: true }]), ...o.owner, ...o.campaign,
  });
  const owner = { tenant_id: campaign.tenant_id as string, account_id: campaign.account_id as string };
  await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT (id) DO NOTHING`, [owner.tenant_id, `t-${owner.tenant_id.slice(0, 8)}`]);
  const contact = await insertAgencyContact(campaign.id as string, { ...owner, state: 'completed', phone_e164: o.phone ?? PHONE, context: JSON.stringify(o.context ?? { Email: 'a@example.com' }) });
  let n = 0;
  return {
    owner, campaignId: campaign.id as string, contactId: contact.id as string,
    /** One more finished call of the contact, its runs written as its outcome is. */
    async call(over: Record<string, unknown> = {}): Promise<string> {
      n += 1;
      const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
        ...owner, state: 'ended', outcome: 'connected', disposition_code: 'will_pay', attempt_number: n, ...over,
      });
      await enqueueRunsForAttempt(attempt.id as string);
      return attempt.id as string;
    },
  };
}

function fake(): Fake {
  const f = new FakeIntegrationTransport();
  f.setAutomations(KEY, [fakeDescribedAutomation({ id: 'auto_1' })]);
  return f;
}
const link = { resolveApiKey: async () => ({ kind: 'key' as const, apiKey: KEY, keyRef: 'link_1:1' }), isEnabled: async () => true };
/** The real worker, with the checks and the paces production wires. */
const tick = (f: Fake) => new ActionRunWorker({
  ...link, transport: f, safety: createActionRunSendSafety(), paceLimit: () => config.agency.automations, random: () => 0.5,
}).tick();
const look = (f: Fake) => new ActionRunStatusCheck({ ...link, transport: f }, {}).tick();

async function runs(ruleId = 'r1') {
  const { rows } = await q('SELECT id::text, attempt_id::text, campaign_id::text, tenant_id::text, account_id::text, status, reason, detail, external_id, next_attempt_at, next_check_at, finished_at FROM agency_action_runs WHERE rule_id = $1 ORDER BY created_at, id', [ruleId]);
  return rows;
}
const last = async () => (await runs()).at(-1)!;
const turns = async () => (await q('SELECT contact_id::text, rule_id FROM agency_automation_turns ORDER BY 1, 2')).rows;
const starts = (f: Fake) => f.calls.flatMap((c) => (c.method === 'runAutomation' ? [c.automationRequest!] : []));
async function finish(f: Fake, status: 'succeeded' | 'failed' | 'cancelled', error: { code: string; message: string } | null = null) {
  const run = await last();
  const event = f.finishRun(run.external_id, status, error)!;
  expect(await applyLinkEvent(
    { id: randomUUID(), tenant_id: run.tenant_id, account_id: run.account_id, external_account_id: event.account_id }, event,
    { ...defaultLinkEventDeps(), claimEvent: async () => true, setEventResult: async () => {} },
  )).toBe('applied');
}
/** The run log's row, as the console reads it. */
async function wire() {
  const run = await last();
  const page = await actionRunLogRepository.listForCampaign({ tenantId: run.tenant_id, accountId: run.account_id, campaignId: run.campaign_id, filters: {}, limit: 10 });
  return toAutomationRunRow(page.rows.find((r) => r.id === run.id)!);
}
const line = async () => (await wire()).automation!.line;

describe('three calls of one contact in a row (MV162)', () => {
  it.each([
    ['no frequency, a rule saved before the choice', undefined, 3],
    ['every call', { mode: 'every_call' }, 3],
    ['once per contact', ONCE, 1],
    ['once in 24 hours', { mode: 'once_in_hours', hours: 24 }, 1],
  ] as const)('%s: %s started', async (_name, frequency, started) => {
    const f = fake();
    const w = await world([rule(frequency ? { frequency } : {})]);
    for (let i = 0; i < 3; i++) {
      await w.call();
      await tick(f);
      if (i < started) await finish(f, 'succeeded');
    }
    expect(starts(f)).toHaveLength(started);
    expect(new Set(starts(f).map((r) => r.idempotencyKey)).size).toBe(started);
    expect((await runs()).map((r) => r.status)).toEqual(started === 3 ? ['delivered', 'delivered', 'delivered'] : ['delivered', 'skipped', 'skipped']);
    expect(await line()).toBe(started === 3 ? 'WhatsApp and email sent.' : 'Skipped. Already ran for this contact.');
  });
});

describe('what gives the turn back, through the real worker and the finished event (MV163)', () => {
  /** The next call's run, started by the worker. */
  const nextStarts = async (f: Fake, w: Awaited<ReturnType<typeof world>>) => {
    const before = starts(f).length;
    await w.call();
    await tick(f);
    return starts(f).length - before;
  };

  it('a number listed as Do Not Call between the call and the start: skipped, nothing asked; off the list, the next call starts it', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await dncRepository.insertMany({ tenant_id: w.owner.tenant_id, phones: [PHONE], source: 'api' });
    await tick(f);
    expect(f.calls).toEqual([]);
    expect(await last()).toMatchObject({ status: 'skipped', reason: 'dnc_listed' });
    await q('DELETE FROM dnc_entries');
    expect(await nextStarts(f, w)).toBe(1);
  });

  it('an automation MagickVoice no longer has: failed before it was accepted, the next call starts it', async () => {
    const f = fake();
    f.setAutomations(KEY, [fakeAutomation({ id: 'another' })]);
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    expect(await last()).toMatchObject({ status: 'failed', reason: 'not_found' });
    f.setAutomations(KEY, [fakeDescribedAutomation({ id: 'auto_1' })]);
    expect(await nextStarts(f, w)).toBe(1);
  });

  // Cancelled by a person before any step: nothing was sent, so the turn is given back (MV163); after a message went, it is not.
  it.each([
    ['conditions_not_met', 'nothing sent', 1], ['event_not_accepted', 'nothing sent', 1], ['cancelled_by_user', 'nothing sent', 1], ['cancelled_by_user', 'a message sent', 0],
  ] as const)('MagickVoice cancelled it, %s, %s: %i more start', async (code, before, more) => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    if (before === 'a message sent') f.reportSteps((await last()).external_id, [{ index: 0, status: 'sent' }]);
    await finish(f, 'cancelled', { code, message: 'x' });
    expect(await nextStarts(f, w)).toBe(more);
  });

  it('a call whose conditions do not hold, and one skipped for a missing value, take no turn', async () => {
    const f = fake();
    const w = await world([
      rule({ frequency: ONCE, conditions: [{ fact: 'attempt_number', op: 'gte', value: 2 }] as never }),
      // No `leave_out`: a name with no value skips the run.
      rule({ id: 'strict', frequency: ONCE }, { missing_values: undefined, variables: { x: { source: 'contact_field', field: 'Nope' } } }),
    ]);
    await w.call();
    expect(await runs()).toEqual([]);
    expect(await runs('strict')).toEqual([expect.objectContaining({ status: 'skipped', reason: 'variable_unavailable' })]);
    expect(await turns()).toEqual([]);
    await w.call();
    expect(await last()).toMatchObject({ status: 'pending' });
  });
});

describe('a run that finished with nothing sent (MV163)', () => {
  it('no email address: the log says so, and the next call, with one, sends it', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    f.reportSteps((await last()).external_id, [{ index: 0, status: 'failed', error_code: 'connection_inactive' }, { index: 2, status: 'failed', error_code: 'recipient_missing' }]);
    await finish(f, 'succeeded');
    expect((await wire()).automation).toMatchObject({ result: 'not_sent', line: expect.stringContaining('Email not sent: no email address for this contact.') });
    await w.call();
    await tick(f);
    expect(starts(f)).toHaveLength(2);
    await finish(f, 'succeeded');
    expect((await wire()).automation!.result).toBe('sent');
    // That one sent: the turn is used.
    await w.call();
    expect(await last()).toMatchObject({ status: 'skipped', reason: 'already_ran_for_contact' });
  });

  it('switched off in MagickVoice before a send it tried was settled: not confirmed, never "not sent", and the turn is used', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    f.reportSteps((await last()).external_id, [{ index: 0, status: 'failed', error_code: 'step_failed' }]);
    await finish(f, 'failed', { code: 'automation_paused', message: 'MagickVoice text' });
    expect(await wire()).toMatchObject({ status: 'failed', automation: {
      result: 'failed', line: 'WhatsApp: we could not confirm whether it was sent. Email not sent: the automation was switched off in MagickVoice.',
    } });
    await w.call();
    expect(await last()).toMatchObject({ status: 'skipped', reason: 'already_ran_for_contact' });
    await tick(f);
    expect(starts(f)).toHaveLength(1);
  });

  it('switched off in MagickVoice while it waited: the log says why the email was not sent, and the turn is used, since the WhatsApp message went', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    f.reportSteps((await last()).external_id, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], '2099-01-01T00:00:00.000Z');
    await finish(f, 'failed', { code: 'automation_paused', message: 'MagickVoice text' });
    expect(await wire()).toMatchObject({
      status: 'failed', detail: 'The MagickVoice automation was switched off before this run finished',
      automation: { result: 'partly_sent', line: 'WhatsApp sent. Email not sent: the automation was switched off in MagickVoice.' },
    });
    await w.call();
    expect(await last()).toMatchObject({ status: 'skipped', reason: 'already_ran_for_contact' });
  });
});

describe('only when somebody spoke to the customer: what a new rule starts with (MV175)', () => {
  const SPOKE = [{ fact: 'outcome_code', op: 'in', value: ['will_pay'] }, { fact: 'talk_seconds', op: 'gte', value: 1 }] as AgencyAutomationRule['conditions'];

  it('an unanswered call given that outcome automatically does not run it, whatever its stored seconds; nor does unknown talk time; a conversation does', async () => {
    const w = await world([rule({ conditions: SPOKE, frequency: ONCE })]);
    for (const outcome of AGENCY_AUTO_DISPOSITION_OUTCOMES) {
      await w.call({ outcome, disposition_code: null, auto_disposition_code: 'will_pay', talk_seconds: 12 });
      expect(await runs(), outcome).toEqual([]);
    }
    await w.call({ talk_seconds: null });
    await w.call({ disposition_code: 'no_disposition', talk_seconds: 40 });
    expect(await runs()).toEqual([]);
    await w.call({ talk_seconds: 40 });
    expect(await runs()).toHaveLength(1);
  });
});

describe('once in N hours, at the hour itself (MV162)', () => {
  it.each([[1, -1, 'skipped'], [1, 1, 'pending'], [720, -1, 'skipped'], [720, 1, 'pending']] as const)('%i hours %i s after the last start: %s', async (hours, seconds, status) => {
    const f = fake();
    const w = await world([rule({ frequency: { mode: 'once_in_hours', hours } })]);
    await w.call();
    await tick(f);
    await finish(f, 'succeeded');
    await q(`UPDATE agency_action_runs SET sent_at = now() - make_interval(hours => $1::int, secs => $2::int)`, [hours, seconds]);
    await w.call();
    expect(await last()).toMatchObject({ status });
  });
});

describe('whose turn it is', () => {
  it('one number in two campaigns, one rule id in both: each its own', async () => {
    const f = fake();
    const a = await world([rule({ frequency: ONCE })]);
    const b = await world([rule({ frequency: ONCE })], { owner: a.owner });
    await a.call();
    await b.call();
    await tick(f);
    expect(starts(f)).toHaveLength(2);
    await b.call();
    expect(await last()).toMatchObject({ status: 'skipped', campaign_id: b.campaignId });
  });

  it('"Erase this number" removes the contact\'s turns in every campaign, and nobody else\'s', async () => {
    const f = fake();
    const a = await world([rule({ frequency: ONCE }), rule({ id: 'r2', frequency: ONCE })]);
    const b = await world([rule({ frequency: ONCE })], { owner: a.owner });
    const other = await world([rule({ frequency: ONCE })], { owner: a.owner, phone: '+919800000002' });
    for (const w of [a, b, other]) await w.call();
    await tick(f);
    // Its runs are gone already, as the log's purge leaves them.
    await q(`DELETE FROM agency_action_runs WHERE campaign_id = $1`, [b.campaignId]);
    expect(await turns()).toHaveLength(4);
    await eraseCustomerRows({ tenantId: a.owner.tenant_id, accountIds: [a.owner.account_id], tenantWide: false }, PHONE, { userId: null, addToDnc: false }, async () => {});
    expect(await turns()).toEqual([{ contact_id: other.contactId, rule_id: 'r1' }]);
  });
});

describe('the calling hours and the calls that start nothing', () => {
  /** Never open now: one hour, two hours from now. */
  const closed = () => {
    const h = (new Date().getUTCHours() + 2) % 24;
    const hour = (n: number) => `${String(n).padStart(2, '0')}:00:00`;
    return { calling_window_start: hour(h), calling_window_end: hour(h + 1), default_timezone: 'UTC' };
  };

  it('a call that ends outside them: its run waits for the opening, holds the turn, and starts nothing before', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })], { campaign: closed() });
    await w.call();
    const run = await last();
    expect(run).toMatchObject({ status: 'pending' });
    expect(run.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    // Claimed early all the same (a row moved by hand): the check just before the start holds it.
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second'`);
    await tick(f);
    expect(f.calls).toEqual([]);
    expect(await last()).toMatchObject({ status: 'pending', reason: 'outside_calling_hours' });
    await w.call();
    expect(await last()).toMatchObject({ status: 'skipped', detail: 'Already waiting to run for this contact' });
  });

  it('the call\'s end asks MagickVoice nothing: only the worker does', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    const f = fake();
    try {
      const w = await world([rule({ frequency: ONCE }), rule({ id: 'r2' })]);
      await w.call();
      await w.call();
      expect(fetched).not.toHaveBeenCalled();
      expect(f.calls).toEqual([]);
    } finally {
      fetched.mockRestore();
    }
    await tick(f);
    expect(starts(f)).toHaveLength(3);
  });
});

describe('a message that fails after the automation finished (MV170)', () => {
  const lateFailure = async (f: Fake, at: number) => {
    expect(await line()).toBe('WhatsApp and email sent.');
    const run = await last();
    expect(Math.round((run.next_check_at.getTime() - run.finished_at.getTime()) / 60_000)).toBe(15);
    f.reportSteps(run.external_id, [{ index: at, status: 'failed', error_code: 'delivery_failed' }]);
    // Not due yet: the line stands.
    expect(await look(f)).toMatchObject({ claimed: 0 });
    expect(await line()).toBe('WhatsApp and email sent.');
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 second'`);
    expect(await look(f)).toMatchObject({ claimed: 1 });
  };

  it('minutes after the finish: the one later look changes the line, and the turn stays used', async () => {
    const f = fake();
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await tick(f);
    await finish(f, 'succeeded');
    await lateFailure(f, 0);
    expect(await line()).toBe('1 of 2 sent. WhatsApp not delivered: it did not reach the contact.');
    expect(await last()).toMatchObject({ status: 'delivered', next_check_at: null });
    await w.call();
    expect(await last()).toMatchObject({ status: 'skipped' });
  });

  it('after a wait of days, the looks having followed it: found all the same', async () => {
    const f = fake();
    const w = await world([rule()]);
    await w.call();
    await tick(f);
    const { external_id: id } = await last();
    f.reportSteps(id, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], new Date(Date.now() + 9 * DAY).toISOString());
    await q(`UPDATE agency_action_runs SET next_check_at = now() - interval '1 second'`);
    expect(await look(f)).toMatchObject({ claimed: 1 });
    expect(await line()).toMatch(/^WhatsApp sent\. Waiting until \d+ \w+, \d+:\d\d [AP]M to send the email\.$/);
    // Nine days on.
    await q(`UPDATE agency_action_runs SET created_at = created_at - interval '9 days', sent_at = sent_at - interval '9 days', waiting_until = now() - interval '1 second'`);
    f.reportSteps(id, [{ index: 2, status: 'pending' }]);
    await finish(f, 'succeeded');
    await lateFailure(f, 2);
    expect(await line()).toBe('1 of 2 sent. Email not delivered: it did not reach the contact.');
  });
});

describe('the exact request (MV165)', () => {
  const request = async (r: AgencyAutomationRule, context: Record<string, unknown>) => {
    const f = fake();
    const w = await world([r], { context });
    const attempt = await w.call();
    await tick(f);
    return { sent: starts(f), ids: { campaign_id: w.campaignId, attempt_id: attempt, contact_id: w.contactId } };
  };

  it('a new rule: the names it maps that have a value and the ids; nothing else of the contact', async () => {
    const { sent, ids } = await request(rule({ frequency: ONCE }), { Email: '', name: 'Ravi', loan: 'L-1' });
    expect(sent).toStrictEqual([{
      idempotencyKey: expect.stringMatching(/^run_[0-9a-f-]{36}$/), automationId: 'auto_1', eventName: 'call.finished',
      variables: { customer_number: PHONE, outcome: 'connected' }, data: { ...ids, trigger: 'call.finished' },
    }]);
  });

  it('the automation\'s name is the run\'s own: never sent, and the same whatever becomes of the rule (MV174)', async () => {
    const f = fake();
    const w = await world([rule()]);
    await w.call();
    // Renamed on the rule before the start, then the rule removed: the run was written under the first.
    await q('UPDATE agency_campaigns SET automation_rules = $2::jsonb WHERE id = $1', [w.campaignId, JSON.stringify([rule({}, { automation_name: 'Send policy' })])]);
    await tick(f);
    expect((await wire()).automation).toMatchObject({ automation_id: 'auto_1', automation_name: 'Send details' });
    await q(`UPDATE agency_campaigns SET automation_rules = '[]'::jsonb WHERE id = $1`, [w.campaignId]);
    expect((await wire()).automation!.automation_name).toBe('Send details');
    expect(starts(f)).toHaveLength(1);
    expect(JSON.stringify(f.calls)).not.toMatch(/Send details|Send policy|automation_name/);
  });

  it('every run carries its rule as it fired, a skipped one too, and one with no name says none (MV174)', async () => {
    const w = await world([rule({ frequency: ONCE }), rule({ id: 'r2' }, { missing_values: undefined, variables: { x: { source: 'contact_field', field: 'Nope' } } }), rule({ id: 'r3' }, { automation_name: undefined })]);
    await w.call();
    await w.call();
    const { rows } = await q(`SELECT rule_id, status, reason, rule#>>'{action,automation_name}' AS name FROM agency_action_runs ORDER BY rule_id, created_at`);
    expect(rows).toEqual([
      { rule_id: 'r1', status: 'pending', reason: null, name: 'Send details' },
      { rule_id: 'r1', status: 'skipped', reason: 'already_ran_for_contact', name: 'Send details' },
      { rule_id: 'r2', status: 'skipped', reason: 'variable_unavailable', name: 'Send details' },
      { rule_id: 'r2', status: 'skipped', reason: 'variable_unavailable', name: 'Send details' },
      { rule_id: 'r3', status: 'pending', reason: null, name: null },
      { rule_id: 'r3', status: 'pending', reason: null, name: null },
    ]);
  });

  it('a rule saved before this: its own event, and the data it always sent', async () => {
    const old = rule({ trigger: { kind: 'call.dispositioned', codes: ['will_pay'] } }, { missing_values: undefined, variables: { who: { source: 'contact_field', field: 'name' } } });
    const { sent, ids } = await request(old, { name: 'Ravi' });
    expect(sent).toStrictEqual([{
      idempotencyKey: expect.any(String), automationId: 'auto_1', eventName: 'call.dispositioned', variables: { who: 'Ravi' },
      data: { ...ids, campaign_name: 'Diwali dues', outcome: 'connected', disposition_code: 'will_pay', trigger: 'call.dispositioned' },
    }]);
  });
});

describe('nothing secret is kept or logged, whatever MagickVoice answers (MV15, MV169)', () => {
  const CUSTOMER = [PHONE, 'a@example.com'];
  /** MagickVoice, or something in front of it, saying the key and the customer back in every place it can. */
  const echo = `Bearer ${KEY} for ${CUSTOMER.join(' ')}`;
  const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-request-id': 'req_1' } });
  const accepted = { id: 'mvrun_1', automation_id: 'auto_1', status: 'running', created_at: '2026-11-01T10:00:00.000Z' };
  it.each<[string, () => Promise<Response>, string]>([
    ['a refused connection', async () => { throw new TypeError(echo, { cause: Object.assign(new Error(echo), { code: 'ECONNREFUSED' }) }); }, 'pending'],
    ['a page that is not JSON', async () => new Response(`<html>${echo}</html>`, { status: 502 }), 'pending'],
    ['a code this build does not know', json(400, { error: { code: echo, message: echo, request_id: 'req_1' } }), 'failed'],
    ['a refusal', json(422, { error: { code: 'validation_failed', message: echo, request_id: 'req_1', details: { reason: echo, variables: [echo] } } }), 'failed'],
    ['a run that failed', json(202, { ...accepted, status: 'failed', finished_at: accepted.created_at, error: { code: echo.slice(0, 64), message: echo } }), 'failed'],
    ['a run with a failed step', json(202, {
      ...accepted, status: 'succeeded', finished_at: accepted.created_at,
      steps: [{ index: 0, kind: 'send', channel: 'email', status: 'failed', error_code: 'recipient_invalid', error_message: echo, to: CUSTOMER[1] }],
    }), 'delivered'],
  ])('%s', async (_name, answer, status) => {
    logged.length = 0;
    const transport = createMagickVoiceFetchTransport({ baseUrl: 'https://voice.example.com', timeoutMs: 5000, fetch: answer as typeof fetch });
    const w = await world([rule({ frequency: ONCE })]);
    await w.call();
    await new ActionRunWorker({
      ...link, transport, safety: createActionRunSendSafety(), paceLimit: () => config.agency.automations, random: () => 0.5,
    }).tick();
    expect(await last()).toMatchObject({ status });

    const lines = inspect(logged, { depth: 12, maxStringLength: null, maxArrayLength: null, showHidden: true });
    expect(logged.length).toBeGreaterThan(0);
    const { rows } = await q('SELECT to_jsonb(r) AS run FROM agency_action_runs r');
    const { reason, detail, automation } = await wire();
    const shown = JSON.stringify({ reason, detail, automation });
    for (const text of [lines, JSON.stringify(rows), shown]) expect(text).not.toContain(KEY);
    for (const customer of CUSTOMER) for (const text of [lines, shown]) expect(text).not.toContain(customer);
  });
});
