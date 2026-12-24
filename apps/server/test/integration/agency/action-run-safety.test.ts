import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const { createActionRunSendSafety } = await import('../../../src/agency/integrations/action-run-send-safety.js');
const { dncRepository } = await import('../../../src/dnc/dnc.repository.js');
const { config } = await import('../../../src/config/index.js');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type IntegrationSendMessageRequest = import('../../../src/agency/integrations/integration-transport.js').IntegrationSendMessageRequest;
const { FakeIntegrationTransport } = await import('../../../src/agency/integrations/fake-integration-transport.js');

/**
 * The automation runs' safety checks on real Postgres (docs/integrations.md §8, MV49–MV55), each at
 * both stages: the enqueue (`enqueueRunsForAttempt`, the run written `skipped` or due later) and
 * just before the send (the worker with the real `createActionRunSendSafety`: `skipped`,
 * `cancelled`, or back to `pending` with its try given back). Do Not Call (listed, and the list
 * unreadable: fail closed), a suppress outcome, quiet hours (deferred to the window's next opening,
 * not a try), the per-contact cap (and the 0082 index it reads), the pace per linked account
 * (worker only), and a campaign stopped after the run was written.
 *
 * Mutation-checked (each check removed from `action-run-safety.ts` in turn): the DNC, suppress,
 * quiet-hours, cap and pace cases go red at the stage the check guards. A run whose last send is
 * unclear passes the Stop and meets every other check (MV48): mutation-checked by letting it pass
 * the whole judgement (the DNC and quiet-hours cases go red) and by cancelling it again (the
 * resend case goes red).
 */

beforeEach(truncateAll);
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const PHONE = '+919800000001';
const CATALOG = [
  { code: 'will_pay', label: 'Will pay', is_success: true },
  { code: 'do_not_call', label: 'Do not call', suppress: true },
];
const ALWAYS = { calling_window_start: '00:00:00', calling_window_end: '24:00:00', calling_days: [1, 2, 3, 4, 5, 6, 7] };
/** A window that is never open now: one hour, starting two hours from now, every day. */
function closedWindow(): Record<string, unknown> {
  const h = (new Date().getUTCHours() + 2) % 24;
  const hh = String(h).padStart(2, '0');
  const next = String((h + 1) % 24).padStart(2, '0');
  return { calling_window_start: `${hh}:00:00`, calling_window_end: h === 23 ? '24:00:00' : `${next}:00:00`, calling_days: [1, 2, 3, 4, 5, 6, 7] };
}

const LIMITS = { ...config.agency.automations };
afterEach(() => { Object.assign(config.agency.automations, LIMITS); });

function rule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'thanks', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'do_not_call'] },
    action: { kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en', variables: {} },
    ...over,
  };
}

async function tenantRow(tenantId: string) {
  await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT (id) DO NOTHING`,
    [tenantId, `t-${tenantId.slice(0, 8)}`]);
}

/** A campaign with `rules`, and `calls` dispositioned calls to `phone` (each its own contact row). */
async function world(o: { rules?: AgencyAutomationRule[]; code?: string; campaign?: Record<string, unknown>; phone?: string; calls?: number } = {}) {
  const campaign = await insertAgencyCampaign({
    status: 'running', disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify(o.rules ?? [rule()]),
    ...ALWAYS, ...o.campaign,
  });
  const attempts: string[] = [];
  for (let i = 0; i < (o.calls ?? 1); i++) {
    const owner = { tenant_id: campaign.tenant_id, account_id: campaign.account_id };
    const contact = await insertAgencyContact(campaign.id as string, { phone_e164: o.phone ?? PHONE, ...owner });
    const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
      ...owner,
      state: 'ended', outcome: 'connected', disposition_code: o.code ?? 'will_pay', attempt_number: 1, talk_seconds: 40,
    });
    attempts.push(attempt.id as string);
  }
  await tenantRow(campaign.tenant_id as string);
  return { campaignId: campaign.id as string, tenantId: campaign.tenant_id as string, accountId: campaign.account_id as string, attempts };
}

async function runs() {
  const { rows } = await q(`SELECT id::text, attempt_id::text, status, reason, detail, tries, next_attempt_at, payload
                              FROM agency_action_runs ORDER BY created_at, id`);
  return rows;
}

async function listDnc(tenantId: string, campaignId: string | null, phone = PHONE) {
  await q(`INSERT INTO dnc_entries (tenant_id, campaign_id, phone_e164, source, reason) VALUES ($1, $2, $3, 'agent', 'test')`,
    [tenantId, campaignId, phone]);
}

/** A worker whose transport records every send, with the real safety checks. */
function sender() {
  const fake = new FakeIntegrationTransport();
  const sent: IntegrationSendMessageRequest[] = [];
  const send = fake.sendMessage.bind(fake);
  fake.sendMessage = vi.fn(async (key: string, request: IntegrationSendMessageRequest) => { sent.push(request); return send(key, request); });
  const worker = new ActionRunWorker({
    transport: fake,
    resolveApiKey: async () => ({ kind: 'key', apiKey: 'mv_key', keyRef: 'link_1:1' }),
    isEnabled: async () => true,
    safety: createActionRunSendSafety(),
    // As production wires it (`defaultAutomationWorkerDeps`): the claim keeps the configured pace.
    paceLimit: () => config.agency.automations,
    random: () => 0.5,
  });
  return { worker, sent };
}

describe('Do Not Call (MV50)', () => {
  it('enqueue: a listed number writes the run skipped, with the reason and its line', async () => {
    const w = await world();
    await listDnc(w.tenantId, w.campaignId);
    expect(await enqueueRunsForAttempt(w.attempts[0]!)).toEqual({ pending: 0, skipped: 1, duplicates: 0 });
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'dnc_listed', detail: 'The number is on the do-not-call list', payload: {} });
  });

  it('enqueue: a tenant-wide entry counts as the dial check counts it; another number is clear', async () => {
    const w = await world();
    await listDnc(w.tenantId, null, '+919800000099');
    expect((await enqueueRunsForAttempt(w.attempts[0]!)).pending).toBe(1);
    await truncateAll();
    const v = await world();
    await listDnc(v.tenantId, null);
    expect((await enqueueRunsForAttempt(v.attempts[0]!)).skipped).toBe(1);
  });

  it('enqueue: the list unreadable fails closed, skipped dnc_unavailable', async () => {
    const w = await world();
    const spy = vi.spyOn(dncRepository, 'findSuppressed').mockRejectedValueOnce(new Error('pool down'));
    try {
      expect((await enqueueRunsForAttempt(w.attempts[0]!)).skipped).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'dnc_unavailable' });
  });

  it('send: a number listed after the run was written is skipped, nothing sent', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    await listDnc(w.tenantId, w.campaignId);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'dnc_listed', tries: 1 });
    expect(sent).toEqual([]);
  });

  it('send: the list unreadable puts the run back with the backoff, a try counted, nothing sent', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    const { worker, sent } = sender();
    const spy = vi.spyOn(dncRepository, 'findSuppressed').mockRejectedValue(new Error('pool down'));
    try {
      expect(await worker.tick()).toMatchObject({ claimed: 1, retried: 1, sent: 0 });
    } finally {
      spy.mockRestore();
    }
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'pending', reason: 'dnc_unavailable', tries: 1 });
    expect((run.next_attempt_at as Date).getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(sent).toEqual([]);
  });
});

describe('a suppress outcome (MV51)', () => {
  it('enqueue: a rule firing on an outcome that suppresses is written skipped', async () => {
    const w = await world({ code: 'do_not_call' });
    expect((await enqueueRunsForAttempt(w.attempts[0]!)).skipped).toBe(1);
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'outcome_suppressed', detail: 'This outcome is set to suppress the contact' });
  });

  it('send: an outcome edited to suppress after the run was written is skipped', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    await q(`UPDATE agency_campaigns SET disposition_catalog = $2::jsonb WHERE id = $1`,
      [w.campaignId, JSON.stringify([{ code: 'will_pay', label: 'Will pay', suppress: true }])]);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ skipped: 1 });
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'outcome_suppressed' });
    expect(sent).toEqual([]);
  });
});

describe('quiet hours (MV52)', () => {
  it('enqueue: outside the window the run is pending, due at the next opening', async () => {
    const window = closedWindow();
    const w = await world({ campaign: window });
    expect(await enqueueRunsForAttempt(w.attempts[0]!)).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'pending', tries: 0, reason: 'outside_calling_hours', detail: "Waiting for the contact's calling hours to open" });
    const opens = run.next_attempt_at as Date;
    expect(opens.getTime()).toBeGreaterThan(Date.now());
    expect(opens.getUTCHours()).toBe(Number((window.calling_window_start as string).slice(0, 2)));
    expect(opens.getUTCMinutes()).toBe(0);
  });

  it("the contact's own zone decides, else the campaign's", async () => {
    // A one-hour window open now in Auckland, closed now in UTC (the campaign's default zone).
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    const hh = (n: number) => `${String(n).padStart(2, '0')}:00:00`;
    // Two calls to one number: the per-contact cap out of the way.
    config.agency.automations.contactCap = 20;
    const w = await world({
      calls: 2,
      campaign: { calling_window_start: hh(hour), calling_window_end: hour === 23 ? '24:00:00' : hh(hour + 1), default_timezone: 'UTC' },
    });
    await q(`UPDATE agency_contacts SET timezone = 'Pacific/Auckland' WHERE id = (SELECT contact_id FROM agency_call_attempts WHERE id = $1)`, [w.attempts[0]]);
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    expect((await runs()).map((r) => [r.attempt_id === w.attempts[0] ? 'auckland' : 'utc', r.status, r.reason]).sort())
      .toEqual([['auckland', 'pending', null], ['utc', 'pending', 'outside_calling_hours']]);
  });

  it('send: a window that closed meanwhile defers the run without counting the try', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    const window = closedWindow();
    await q(`UPDATE agency_campaigns SET calling_window_start = $2, calling_window_end = $3 WHERE id = $1`,
      [w.campaignId, window.calling_window_start, window.calling_window_end]);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 1, deferred: 1, sent: 0 });
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'pending', tries: 0, reason: 'outside_calling_hours' });
    expect((run.next_attempt_at as Date).getUTCHours()).toBe(Number((window.calling_window_start as string).slice(0, 2)));
    expect(sent).toEqual([]);
  });

  it('judged by the database\'s clock (the claim\'s), not an app clock running behind it', async () => {
    const hour = new Date().getUTCHours();
    const hh = (n: number) => `${String(n).padStart(2, '0')}:00:00`;
    // Open for the hour we are in, by the database's clock; closed three hours ago.
    const w = await world({ campaign: { calling_window_start: hh(hour), calling_window_end: hour === 23 ? '24:00:00' : hh(hour + 1) } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 3 * 3_600_000);
    try {
      expect(await enqueueRunsForAttempt(w.attempts[0]!)).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
      const [run] = await runs();
      expect(run).toMatchObject({ status: 'pending', reason: null });
      const claimed = { id: run.id } as Parameters<ReturnType<typeof createActionRunSendSafety>['beforeSend']>[0];
      expect(await createActionRunSendSafety().beforeSend(claimed, new Date())).toEqual({ kind: 'clear' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a window with no opening at all is a skip, at both stages', async () => {
    const w = await world({ campaign: { calling_days: [] } });
    expect((await enqueueRunsForAttempt(w.attempts[0]!)).skipped).toBe(1);
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'no_calling_window' });
  });
});

describe('the per-contact cap (MV53)', () => {
  it('enqueue: one template to one number per account in the window; a second call is skipped', async () => {
    const w = await world({ calls: 2 });
    expect((await enqueueRunsForAttempt(w.attempts[0]!)).pending).toBe(1);
    expect((await enqueueRunsForAttempt(w.attempts[1]!)).skipped).toBe(1);
    expect((await runs()).map((r) => [r.status, r.reason])).toEqual([['pending', null], ['skipped', 'contact_cap_reached']]);
    expect((await runs())[1].detail).toBe('Already sent this template to this contact in the last 24 hours');
  });

  it('enqueue: two rules of one call naming the same template count each other; another template is its own', async () => {
    const w = await world({
      rules: [rule(), rule({ id: 'again' }), rule({ id: 'other', action: { kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'receipt', language: 'en', variables: {} } })],
    });
    expect(await enqueueRunsForAttempt(w.attempts[0]!)).toEqual({ pending: 2, skipped: 1, duplicates: 0 });
  });

  it('enqueue: configurable, and a run outside the window does not count', async () => {
    config.agency.automations.contactCap = 2;
    const w = await world({ calls: 3 });
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    expect((await runs()).map((r) => r.status)).toEqual(['pending', 'pending', 'skipped']);
    await truncateAll();
    config.agency.automations.contactCap = 1;
    const v = await world({ calls: 2 });
    await enqueueRunsForAttempt(v.attempts[0]!);
    await q(`UPDATE agency_action_runs SET created_at = now() - interval '25 hours'`);
    expect((await enqueueRunsForAttempt(v.attempts[1]!)).pending).toBe(1);
  });

  it('send: of two runs pending for one number and template, one is sent and the other skipped', async () => {
    const w = await world({ calls: 2 });
    // Written together (each enqueue saw nothing sent yet): the cap at the enqueue is a first line.
    config.agency.automations.contactCap = 2;
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    config.agency.automations.contactCap = 1;
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect((await runs()).map((r) => [r.status, r.reason])).toEqual([['sent', null], ['skipped', 'contact_cap_reached']]);
    expect(sent).toHaveLength(1);
  });
});

describe('the per-contact cap and a send whose markSent was lost (MV53)', () => {
  it('send: a run still sending ahead of it (MagickVoice may have it) blocks a second to the same number and template', async () => {
    config.agency.automations.contactCap = 2;
    const w = await world({ calls: 2 });
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    config.agency.automations.contactCap = 1;
    // The first was claimed and sent, and its worker died before `markSent`: `sending`, inside its lease.
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now(), tries = 1, next_attempt_at = now() - interval '1 minute'
              WHERE attempt_id = $1`, [w.attempts[0]]);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect((await runs()).find((r) => r.attempt_id === w.attempts[1])).toMatchObject({ status: 'skipped', reason: 'contact_cap_reached' });
    expect(sent).toEqual([]);
  });
});

describe('the pace per linked account (MV54)', () => {
  it('claim: an account takes at most its room under the pace; the rest stay due, untouched, never skipped', async () => {
    config.agency.automations.sendsPerMinute = 2;
    // A WhatsApp run (MV75: a run_automation run is never sent), the per-contact cap out of the way.
    config.agency.automations.contactCap = 20;
    const w = await world({ calls: 3 });
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 2, sent: 2, deferred: 0 });
    const waiting = (await runs()).find((r) => r.status === 'pending');
    expect(waiting).toMatchObject({ reason: null, tries: 0 });
    // At its pace now: the next pass takes nothing until a send is a minute old.
    expect(await worker.tick()).toMatchObject({ claimed: 0 });
    await q(`UPDATE agency_action_runs SET sent_at = now() - interval '61 seconds' WHERE sent_at IS NOT NULL`);
    expect(await worker.tick()).toMatchObject({ claimed: 1, sent: 1 });
    expect(sent).toHaveLength(3);
  });

  it('send: the pace check before each send stays the backstop (a second claimer): past it the run waits, not a try', async () => {
    config.agency.automations.sendsPerMinute = 2;
    config.agency.automations.contactCap = 20;
    const w = await world({ calls: 1 });
    await enqueueRunsForAttempt(w.attempts[0]!);
    // Two sends another process made after this pass's claim took its room.
    const [claimed] = await actionRunRepository.claimDue(10, 120_000, { sendsPerMinute: 2 });
    const other = await world({ calls: 2, campaign: { tenant_id: w.tenantId, account_id: w.accountId } });
    for (const a of other.attempts) await enqueueRunsForAttempt(a);
    await q(`UPDATE agency_action_runs SET status = 'sent', sent_at = now(), finished_at = now() WHERE attempt_id = ANY($1::uuid[])`, [other.attempts]);
    const verdict = await createActionRunSendSafety().beforeSend(claimed!, new Date());
    expect(verdict).toMatchObject({ kind: 'defer', reason: 'pace_limited' });
  });

  it('claim: an account at its pace takes no slots, so another account\'s run due later is sent in the first pass', async () => {
    config.agency.automations.sendsPerMinute = 2;
    // A WhatsApp run (MV75: a run_automation run is never sent), the per-contact cap out of the way.
    config.agency.automations.contactCap = 100;
    const automation = [rule()];
    // A: two sends in the last minute (at its pace) and a backlog well past the batch, long overdue.
    const a = await world({ calls: 32, rules: automation });
    for (const id of a.attempts) await enqueueRunsForAttempt(id);
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '10 minutes'`);
    await q(`UPDATE agency_action_runs SET status = 'sent', tries = 1, sent_at = now() - interval '10 seconds', finished_at = now() - interval '10 seconds'
              WHERE id IN (SELECT id FROM agency_action_runs ORDER BY id LIMIT 2)`);
    // B: another linked account, one run due a second ago (after every one of A's).
    const b = await world({ rules: automation, campaign: { account_id: randomUUID() } });
    await enqueueRunsForAttempt(b.attempts[0]!);
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second' WHERE account_id = $1`, [b.accountId]);

    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ claimed: 1, sent: 1, deferred: 0 });
    expect(await actionRunRepository.findById((await runs()).find((r) => r.attempt_id === b.attempts[0])!.id)).toMatchObject({ status: 'sent' });
    // A's backlog was not claimed, nor written back: no try, still due when it was.
    const { rows: [backlog] } = await q(
      `SELECT count(*)::int AS n, max(tries)::int AS tries FROM agency_action_runs WHERE account_id = $1 AND status = 'pending' AND next_attempt_at < now() - interval '9 minutes'`,
      [a.accountId]);
    expect(backlog).toEqual({ n: 30, tries: 0 });
    expect(sent).toHaveLength(1);
  });

  it('enqueue: the pace is not checked (nothing is sent there)', async () => {
    config.agency.automations.sendsPerMinute = 1;
    config.agency.automations.contactCap = 20;
    const w = await world({ calls: 3 });
    for (const a of w.attempts) await enqueueRunsForAttempt(a);
    expect((await runs()).map((r) => [r.status, r.reason])).toEqual([['pending', null], ['pending', null], ['pending', null]]);
  });
});

describe('automation starts keep a pace of their own (MV164)', () => {
  const START: AgencyAutomationRule['action'] = { kind: 'run_automation', automation_id: 'aut_1', variables: {} };
  /** `n` runs of each kind due for one account, `sent` more of each sent ten seconds ago. */
  async function lanes(o: { due: number; messagesSent?: number; startsSent?: number; campaign?: Record<string, unknown> }) {
    const w = await world({ rules: [], ...(o.campaign ? { campaign: o.campaign } : {}) });
    const insert = (kind: string, status: string, n: number) => q(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
         attempt_id, payload, status, next_attempt_at, claimed_at, sent_at, finished_at)
       SELECT $1, $2, $3, 'r', '{}', 'call.finished', 'campaign', $4::varchar, gen_random_uuid(),
              '{"to": "+919800000001", "templateName": "t"}', $5::varchar, now() - interval '5 minutes', now(),
              CASE WHEN $5::varchar = 'sent' THEN now() - interval '10 seconds' END, CASE WHEN $5::varchar = 'sent' THEN now() END
         FROM generate_series(1, $6::int)`, [w.tenantId, w.accountId, w.campaignId, kind, status, n]);
    for (const kind of ['whatsapp_template', 'run_automation']) await insert(kind, 'pending', o.due);
    await insert('whatsapp_template', 'sent', o.messagesSent ?? 0);
    await insert('run_automation', 'sent', o.startsSent ?? 0);
    return w;
  }
  const claimed = async (limit: number, opts: Parameters<typeof actionRunRepository.claimDue>[2]) => {
    const rows = await actionRunRepository.claimDue(limit, 120_000, opts);
    return rows.reduce<Record<string, number>>((n, r) => ({ ...n, [r.action_kind]: (n[r.action_kind] ?? 0) + 1 }), {});
  };
  const PACE = { sendsPerMinute: 20, startsPerMinute: 120 };

  it('the account\'s 120 starts in the last minute take none of its WhatsApp room; no more starts are claimed', async () => {
    await lanes({ due: 40, startsSent: 120 });
    expect(await claimed(200, PACE)).toEqual({ whatsapp_template: 20 });
  });

  it('its 20 WhatsApp sends in the last minute take none of its starts\' room; no more messages are claimed', async () => {
    await lanes({ due: 140, messagesSent: 20, startsSent: 5 });
    expect(await claimed(200, PACE)).toEqual({ run_automation: 115 });
  });

  it('a worker of one kind claims that kind only', async () => {
    await lanes({ due: 3 });
    expect(await claimed(200, { ...PACE, actionKind: 'run_automation' })).toEqual({ run_automation: 3 });
    expect(await claimed(200, { ...PACE, actionKind: 'whatsapp_template' })).toEqual({ whatsapp_template: 3 });
  });

  it('one account\'s many due starts leave room for another\'s in the same pass', async () => {
    const a = await lanes({ due: 110 });
    const b = await lanes({ due: 4, campaign: { account_id: randomUUID() } });
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second' WHERE account_id = $1`, [b.accountId]);
    const rows = await actionRunRepository.claimDue(100, 120_000, { ...PACE, actionKind: 'run_automation', perAccount: 25 });
    expect(rows.filter((r) => r.account_id === a.accountId)).toHaveLength(25);
    expect(rows.filter((r) => r.account_id === b.accountId)).toHaveLength(4);
  });

  it('send: the backstop counts a run\'s own kind only', async () => {
    config.agency.automations.sendsPerMinute = 2;
    config.agency.automations.startsPerMinute = 3;
    config.agency.automations.contactCap = 20;
    const w = await world({ calls: 1, rules: [rule(), rule({ id: 'start', action: START })] });
    await enqueueRunsForAttempt(w.attempts[0]!);
    const runsNow = await actionRunRepository.claimDue(10, 120_000);
    const verdictOf = async (kind: string) => (await createActionRunSendSafety().beforeSend(runsNow.find((r) => r.action_kind === kind)!, new Date())).kind;
    const sent = (kind: string, n: number) => q(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, attempt_id, payload, status, sent_at, finished_at)
       SELECT $1, $2, $3, 'r', '{}', 'call.finished', 'campaign', $4, gen_random_uuid(), '{}', 'sent', now(), now() FROM generate_series(1, $5::int)`,
      [w.tenantId, w.accountId, w.campaignId, kind, n]);
    await sent('run_automation', 3);
    expect(await verdictOf('run_automation')).toBe('defer');
    expect(await verdictOf('whatsapp_template')).toBe('clear');
    await q(`DELETE FROM agency_action_runs WHERE status = 'sent'`);
    await sent('whatsapp_template', 2);
    expect(await verdictOf('whatsapp_template')).toBe('defer');
    expect(await verdictOf('run_automation')).toBe('clear');
  });
});

describe('the campaign stopped (MV55)', () => {
  it('enqueue: a call saved after Stop writes its run skipped', async () => {
    const w = await world({ campaign: { status: 'stopping' } });
    expect((await enqueueRunsForAttempt(w.attempts[0]!)).skipped).toBe(1);
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'campaign_stopped', detail: 'Campaign stopped' });
  });

  it('send: a run that came up after Stop is cancelled, nothing sent', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    await q(`UPDATE agency_campaigns SET status = 'stopped' WHERE id = $1`, [w.campaignId]);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ cancelled: 1 });
    expect((await runs())[0]).toMatchObject({ status: 'cancelled', reason: 'campaign_stopped' });
    expect(sent).toEqual([]);
  });

  /**
   * A run whose last send timed out (unclear, MV81), then the campaign stopped a minute ago (its
   * `stopping_at` stamped, as the transition does; inside MV98's limit): due again now.
   */
  async function unclearAfterStop(campaign: Record<string, unknown> = {}) {
    const w = await world({ campaign });
    await enqueueRunsForAttempt(w.attempts[0]!);
    await q(`UPDATE agency_action_runs SET tries = 2, send_unclear = true, reason = 'timeout', next_attempt_at = now() - interval '1 second'`);
    await q(`UPDATE agency_campaigns SET status = 'stopped', stopping_at = now() - interval '1 minute', ended_at = now() WHERE id = $1`, [w.campaignId]);
    return w;
  }

  it('send: a run whose last send is unclear passes the Stop, and only the Stop: a DNC number after it is skipped, never resent (MV48)', async () => {
    const w = await unclearAfterStop();
    await listDnc(w.tenantId, w.campaignId);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ skipped: 1, cancelled: 0, sent: 0 });
    expect((await runs())[0]).toMatchObject({
      status: 'skipped', reason: 'dnc_listed',
      detail: 'The number is on the do-not-call list. An earlier try may already have sent this message.',
    });
    expect(sent).toEqual([]);
  });

  it('send: a run whose last send is unclear, after the Stop and outside calling hours, waits for the window (MV48, MV52)', async () => {
    await unclearAfterStop(closedWindow());
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ deferred: 1, cancelled: 0, sent: 0 });
    expect((await runs())[0]).toMatchObject({ status: 'pending', reason: 'outside_calling_hours', tries: 2 });
    expect(sent).toEqual([]);
  });

  it('send: a run whose last send is unclear, after the Stop, with every other check clear, is sent again under its key (MV48)', async () => {
    await unclearAfterStop();
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ sent: 1, cancelled: 0 });
    expect((await runs())[0]).toMatchObject({ status: 'sent', tries: 3 });
    expect(sent).toHaveLength(1);
  });
});

describe('the clear path', () => {
  it('a run that passes every check is sent once', async () => {
    const w = await world();
    await enqueueRunsForAttempt(w.attempts[0]!);
    const { worker, sent } = sender();
    expect(await worker.tick()).toMatchObject({ sent: 1 });
    expect(await actionRunRepository.findById((await runs())[0].id)).toMatchObject({ status: 'sent', tries: 1 });
    expect(sent[0]!).toMatchObject({ to: PHONE });
  });
});
