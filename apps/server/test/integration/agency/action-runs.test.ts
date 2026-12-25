import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt, insertAgentSession } = await import('./agency-factories.js');
const { insertUser } = await import('../../../../../packages/db/test/integration/setup/platform-factories.js');
const { actionRunRepository, ACTION_RUN_CLAIM_SQL } = await import('../../../src/db/repositories/agency.repository.js');
const { enqueueRunsForAttempt, enqueueRunsForTransition } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { ActionRunWorker } = await import('../../../src/agency/integrations/action-run-worker.js');
const { ACTION_RUN_MAX_TRIES } = await import('../../../src/agency/integrations/action-run-backoff.js');
const { IntegrationTransportError } = await import('../../../src/agency/integrations/integration-transport.js');
const { IntegrationLinkService } = await import('../../../src/agency/integrations/integration-link-service.js');
const { FakeIntegrationTransport } = await import('../../../src/agency/integrations/fake-integration-transport.js');
const { agencyIntegrationLinkRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { CredentialSealer, EnvKeyringWrapper } = await import('../../../src/telephony/credentials/credential-sealer.js');
const { randomBytes } = await import('node:crypto');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type IntegrationSendMessageRequest = import('../../../src/agency/integrations/integration-transport.js').IntegrationSendMessageRequest;
type IntegrationTransport = import('../../../src/agency/integrations/integration-transport.js').IntegrationTransport;

/**
 * The automation rules' run log and outbox on real Postgres (docs/integrations.md §7–§8,
 * MV30–MV39): the enqueue against stored campaigns, calls and transitions; the de-dup keys under
 * concurrent enqueues; the claim's SKIP LOCKED under two claimers, its batch bound and its lease;
 * the fence; the worker end to end through a transport double (the port's fake is the link's
 * change, merged by the lead), the idempotency key the same on every try.
 */

beforeEach(truncateAll);
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

/** The safety checks passing: their own tests are action-run-safety.test.ts. */
const CLEAR = { beforeSend: async () => ({ kind: 'clear' as const }) };

const CATALOG = [{ code: 'will_pay', label: 'Will pay', is_success: true }, { code: 'refused', label: 'Refused' }];

function rule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'thanks', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: {
      kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en',
      variables: { '1': { source: 'contact_field', field: 'name' }, '2': { source: 'fact', fact: 'agent_name' } },
    },
    ...over,
  };
}

async function world(rules: AgencyAutomationRule[], attempt: Record<string, unknown> = {}) {
  const campaign = await insertAgencyCampaign({
    status: 'running', name: 'Diwali dues',
    disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify(rules),
  });
  const contact = await insertAgencyContact(campaign.id as string, { phone_e164: '+919800000001', context: JSON.stringify({ name: 'Ravi', city: '' }) });
  const user = await insertUser({ display_name: ' Asha Rao ' });
  const session = await insertAgentSession(campaign.id as string, { agent_user_id: user.id });
  const row = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
    reserved_agent_id: session.id, state: 'ended', outcome: 'connected', disposition_code: 'will_pay',
    attempt_number: 2, talk_seconds: 75, ...attempt,
  });
  return { campaignId: campaign.id as string, attemptId: row.id as string, tenantId: campaign.tenant_id as string, accountId: campaign.account_id as string };
}

async function runs() {
  const { rows } = await q(`SELECT id::text, rule_id, trigger, status, reason, detail, payload, tries, attempt_id::text, transition_at, idempotency_key
                              FROM agency_action_runs ORDER BY rule_id, created_at`);
  return rows;
}

/** `n` pending runs due now, each its own call. */
async function pendingRuns(n: number, campaignId?: string): Promise<string[]> {
  const campaign = campaignId ?? (await insertAgencyCampaign({ disposition_catalog: JSON.stringify(CATALOG) })).id as string;
  const { rows: c } = await q('SELECT tenant_id::text, account_id::text FROM agency_campaigns WHERE id = $1', [campaign]);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const [run] = await actionRunRepository.insertMany([{
      tenant_id: c[0].tenant_id, account_id: c[0].account_id, campaign_id: campaign, rule: rule(), trigger: 'call.dispositioned',
      call_type: 'campaign', action_kind: 'run_automation', attempt_id: randomUUID(), transition_at: null,
      payload: { kind: 'run_automation', automationId: 'auto_1', eventName: 'call.dispositioned', variables: {} }, status: 'pending',
    }]);
    ids.push(run!.id);
  }
  // Due a moment ago, oldest first.
  await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 minute'`);
  return ids;
}

describe('enqueueRunsForAttempt (MV30, MV31)', () => {
  it('one run per firing rule, the action rendered from the call, the contact and the agent', async () => {
    const w = await world([rule(), rule({ id: 'not_this_code', trigger: { kind: 'call.dispositioned', codes: ['refused'] } })]);
    expect(await enqueueRunsForAttempt(w.attemptId)).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    const [run] = await runs();
    expect(run).toMatchObject({
      rule_id: 'thanks', trigger: 'call.dispositioned', status: 'pending', tries: 0, attempt_id: w.attemptId, transition_at: null,
      payload: {
        kind: 'whatsapp_template', connectionId: 'conn_1', to: '+919800000001', templateName: 'payment_thanks', language: 'en',
        variables: { '1': 'Ravi', '2': 'Asha Rao' },
      },
    });
    expect(run.idempotency_key).toBe(`run_${run.id}`);
  });

  it('the catalogue\'s facts read from the call and written in the house style, in the contact\'s zone (MV64)', async () => {
    const v = (fact: string) => ({ source: 'fact' as const, fact: fact as 'notes' });
    const w = await world([rule({
      action: {
        kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en',
        variables: {
          '1': v('disposition_label'), '2': v('notes'), '3': v('callback_at'), '4': v('promise_date'),
          '5': v('promise_amount'), '6': v('ended_at'), 'header.name': { source: 'contact_field', field: 'name' },
        },
      },
    })], {
      notes: '  After salary  ', callback_at: '2026-11-20T09:30:00Z', promise_date: '2026-11-25', promise_amount: '125000.00',
      ended_at: '2026-11-19T12:05:00Z',
    });
    await q(`UPDATE agency_contacts SET timezone = 'Asia/Kolkata'`);
    expect(await enqueueRunsForAttempt(w.attemptId)).toMatchObject({ pending: 1 });
    expect((await runs())[0]!.payload.variables).toEqual({
      '1': 'Will pay', '2': 'After salary', '3': '20 Nov, 3:00 PM', '4': '25 Nov', '5': '1,25,000', '6': '19 Nov, 5:35 PM', 'header.name': 'Ravi',
    });
  });

  it('a catalogue fact the call does not carry skips the run, never sent blank (MV27, MV64)', async () => {
    const w = await world([rule({
      action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: { '1': { source: 'fact', fact: 'promise_amount' } } },
    })]);
    expect(await enqueueRunsForAttempt(w.attemptId)).toEqual({ pending: 0, skipped: 1, duplicates: 0 });
    expect((await runs())[0]).toMatchObject({ status: 'skipped', reason: 'variable_unavailable', payload: {} });
  });

  it('a rule whose conditions fail writes nothing; a firing rule that cannot be rendered is written skipped', async () => {
    const w = await world([
      rule({ id: 'long_calls', conditions: [{ fact: 'talk_seconds', op: 'gte', value: 120 }] }),
      rule({ id: 'city', action: { ...rule().action, variables: { city: { source: 'contact_field', field: 'city' } } } as AgencyAutomationRule['action'] }),
      rule({ id: 'second_try', conditions: [{ fact: 'attempt_number', op: 'eq', value: 2 }, { fact: 'contact_field', field: 'name', op: 'exists' }] }),
    ]);
    expect(await enqueueRunsForAttempt(w.attemptId)).toEqual({ pending: 1, skipped: 1, duplicates: 0 });
    const rows = await runs();
    expect(rows.map((r) => [r.rule_id, r.status, r.reason])).toEqual([
      ['city', 'skipped', 'variable_unavailable'],
      ['second_try', 'pending', null],
    ]);
    expect(rows[0].detail).toBe("variable 'city' has no value for this call");
    expect(rows[0].payload).toEqual({});
  });

  it.each([
    ['an older trigger, as before', { kind: 'call.dispositioned', codes: ['will_pay'] }, 0],
    ['call.finished, as MagickVoice', { kind: 'call.finished' }, 1],
  ] as const)('conditions on numbers and on text that looks like one, as Postgres holds them: %s (MV161, MV173)', async (_name, trigger, at) => {
    const column = (field: string, op: string, value: string | string[]) => ({ fact: 'contact_field', field, op, value });
    const call = (fact: string, op: string, value: number) => ({ fact, op, value });
    /** The rule, its condition, and whether it fires on an older trigger and on `call.finished`. */
    const cases: Array<[string, object, readonly [boolean, boolean]]> = [
      ['try_eq', call('attempt_number', 'eq', 10), [true, true]], ['try_neq', call('attempt_number', 'neq', 10), [false, false]],
      ['try_gte', call('attempt_number', 'gte', 9), [true, true]], ['try_lte', call('attempt_number', 'lte', 9), [false, false]],
      ['talk_eq', call('talk_seconds', 'eq', 100), [true, true]], ['talk_neq', call('talk_seconds', 'neq', 100), [false, false]],
      ['talk_gte', call('talk_seconds', 'gte', 20), [true, true]], ['talk_lte', call('talk_seconds', 'lte', 20), [false, false]],
      ['promise_eq', call('promise_amount', 'eq', 125000), [true, true]], ['promise_eq_not', call('promise_amount', 'eq', 125000.5), [false, false]],
      ['promise_gte', call('promise_amount', 'gte', 9000), [true, true]], ['promise_lte', call('promise_amount', 'lte', 9000), [false, false]],
      ['due_eq', column('due', 'eq', '125000'), [true, true]], ['due_eq_grouped', column('due', 'eq', '125,000'), [false, true]],
      ['due_in', column('due', 'in', ['125000']), [false, true]],
      ['due_gte', column('due', 'gte', '9000'), [true, true]], ['due_lte', column('due', 'lte', '9000'), [false, false]],
      ['rupees_eq', column('rupees', 'eq', '125000'), [true, true]], ['rupees_gte', column('rupees', 'gte', '9000'), [true, true]],
      ['rupees_in', column('rupees', 'in', ['125000']), [false, true]],
      ['ref_eq', column('ref', 'eq', '7'), [true, false]], ['ref_same', column('ref', 'eq', '007'), [true, true]],
      ['ref_neq', column('ref', 'neq', '7'), [false, true]], ['ref_gte', column('ref', 'gte', '7'), [true, true]], ['ref_lte', column('ref', 'lte', '6'), [false, false]],
      ['account_eq', column('account', 'eq', '9007199254740992'), [true, false]], ['account_same', column('account', 'eq', '9007199254740993'), [true, true]],
      ['account_neq', column('account', 'neq', '9007199254740992'), [false, true]],
      ['blank_lte', column('blank', 'lte', '5000'), [false, false]], ['spaces_lte', column('spaces', 'lte', '5000'), [false, false]],
      ['absent_lte', column('absent', 'lte', '5000'), [false, false]],
      ['phone_eq', column('phone', 'eq', '919800000001'), [true, false]], ['phone_same', column('phone', 'eq', '+919800000001'), [true, true]],
    ];
    // A campaign holds 20 rules, so two campaigns.
    for (const some of [cases.slice(0, 16), cases.slice(16)]) {
      await truncateAll();
      const w = await world(some.map(([id, condition]) => rule({ id, trigger: trigger as unknown as AgencyAutomationRule['trigger'], conditions: [condition] as AgencyAutomationRule['conditions'] })), {
        attempt_number: 10, talk_seconds: 100, promise_date: '2026-11-25', promise_amount: '125000',
      });
      await q(`UPDATE agency_contacts SET context = $1`, [JSON.stringify({
        name: 'Ravi', due: '1,25,000', rupees: '₹1,25,000', ref: '007', account: '9007199254740993', phone: '+919800000001', blank: '', spaces: '  ',
      })]);
      await enqueueRunsForAttempt(w.attemptId);
      expect((await runs()).map((r) => r.rule_id).sort()).toEqual(some.filter(([, , fires]) => fires[at]).map(([id]) => id).sort());
    }
  });

  it('a promise at most an amount does not fire on a call with no promise (MV161)', async () => {
    const atMost: AgencyAutomationRule['conditions'] = [{ fact: 'promise_amount', op: 'lte', value: 5000 }];
    const none = await world([rule({ conditions: atMost })]);
    expect(await enqueueRunsForAttempt(none.attemptId)).toEqual({ pending: 0, skipped: 0, duplicates: 0 });
    await truncateAll();
    const small = await world([rule({ conditions: atMost })], { promise_date: '2026-11-25', promise_amount: '0' });
    expect(await enqueueRunsForAttempt(small.attemptId)).toMatchObject({ pending: 1 });
  });

  it('fires on the automatic no_disposition close (decision 5) and on an unanswered call', async () => {
    const lapsed = await world([rule({ trigger: { kind: 'call.dispositioned', codes: ['no_disposition'] } })],
      { disposition_code: 'no_disposition' });
    expect((await enqueueRunsForAttempt(lapsed.attemptId)).pending).toBe(1);
    await truncateAll();
    const busy = await world([rule({ trigger: { kind: 'call.unanswered', outcomes: ['busy'] }, action: { ...rule().action, variables: { o: { source: 'fact', fact: 'outcome' } } } as AgencyAutomationRule['action'] })],
      { outcome: 'busy', disposition_code: null, talk_seconds: null, reserved_agent_id: null });
    expect((await enqueueRunsForAttempt(busy.attemptId)).pending).toBe(1);
    expect((await runs())[0]).toMatchObject({ trigger: 'call.unanswered', payload: { kind: 'whatsapp_template', variables: { o: 'busy' } } });
  });

  it('a call still live, a rule switched off, an unknown attempt: nothing', async () => {
    const live = await world([rule()], { state: 'bridged', disposition_code: null });
    expect(await enqueueRunsForAttempt(live.attemptId)).toEqual({ pending: 0, skipped: 0, duplicates: 0 });
    await truncateAll();
    const off = await world([rule({ enabled: false })]);
    expect((await enqueueRunsForAttempt(off.attemptId)).pending).toBe(0);
    expect(await enqueueRunsForAttempt(randomUUID())).toEqual({ pending: 0, skipped: 0, duplicates: 0 });
    expect(await runs()).toEqual([]);
  });

  it('the de-dup key holds under concurrent enqueues of one call: one run per rule', async () => {
    const w = await world([rule(), rule({ id: 'two', action: { ...rule().action, template_name: 'second' } as AgencyAutomationRule['action'] })]);
    const all = await Promise.all(Array.from({ length: 8 }, () => enqueueRunsForAttempt(w.attemptId)));
    expect(all.reduce((n, s) => n + s.pending, 0)).toBe(2);
    expect(all.reduce((n, s) => n + s.duplicates, 0)).toBe(14);
    expect((await runs()).map((r) => r.rule_id)).toEqual(['thanks', 'two']);
  });

  it('joins the caller\'s transaction: rolled back, no run', async () => {
    const w = await world([rule()]);
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      expect((await enqueueRunsForAttempt(w.attemptId, { client })).pending).toBe(1);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await runs()).toEqual([]);
  });
});

describe('enqueueRunsForTransition (MV30, MV31)', () => {
  const stopped = rule({
    id: 'stopped', trigger: { kind: 'campaign.stopped' },
    action: { kind: 'run_automation', automation_id: 'auto_9', variables: { c: { source: 'fact', fact: 'campaign_name' }, t: { source: 'fact', fact: 'transition' } } },
  });

  it('one run per rule per transition, concurrent enqueues included; another transition is another run', async () => {
    const w = await world([stopped, rule({ id: 'paused', trigger: { kind: 'campaign.paused' }, action: stopped.action })]);
    const at = new Date('2026-11-28T10:00:00Z');
    const all = await Promise.all(Array.from({ length: 6 }, () => enqueueRunsForTransition({ campaignId: w.campaignId, status: 'stopped', transitionAt: at })));
    // MV117 (MV75 amended 2026-11-30): a run_automation run is written pending, its payload the
    // rendered action and the transition's data.
    expect(all.reduce((n, s) => n + s.pending, 0)).toBe(1);
    expect(all.reduce((n, s) => n + s.duplicates, 0)).toBe(5);
    expect((await runs())[0]).toMatchObject({
      rule_id: 'stopped', trigger: 'campaign.stopped', attempt_id: null, transition_at: at, status: 'pending', reason: null,
      payload: {
        kind: 'run_automation', automationId: 'auto_9', eventName: 'campaign.stopped',
        variables: { c: expect.any(String), t: 'stopped' },
        data: { campaign_id: w.campaignId, campaign_name: expect.any(String), transition: 'stopped', transition_at: at.toISOString(), trigger: 'campaign.stopped' },
      },
    });
    await enqueueRunsForTransition({ campaignId: w.campaignId, status: 'stopped', transitionAt: new Date('2026-11-28T11:00:00Z') });
    await enqueueRunsForTransition({ campaignId: w.campaignId, status: 'completed', transitionAt: at });
    expect((await runs()).map((r) => r.rule_id)).toEqual(['stopped', 'stopped']);
  });

  it("with leave_out a transition's data is the campaign's id and the trigger (MV165)", async () => {
    const w = await world([{ ...stopped, action: { ...stopped.action, missing_values: 'leave_out' } as AgencyAutomationRule['action'] }]);
    await enqueueRunsForTransition({ campaignId: w.campaignId, status: 'stopped', transitionAt: new Date('2026-11-28T10:00:00Z') });
    expect((await runs())[0]!.payload).toStrictEqual({
      kind: 'run_automation', automationId: 'auto_9', eventName: 'campaign.stopped', variables: { c: expect.any(String), t: 'stopped' },
      data: { campaign_id: w.campaignId, trigger: 'campaign.stopped' },
    });
  });
});

describe('the transition instant, to the millisecond (MV31)', () => {
  it('a row\'s microsecond timestamp and the Date read from it are one transition', async () => {
    const w = await world([rule({ id: 'paused', trigger: { kind: 'campaign.paused' }, action: { kind: 'run_automation', automation_id: 'a', variables: {} } })]);
    await q(`UPDATE agency_campaigns SET paused_at = '2026-11-28 10:00:00.123456+00' WHERE id = $1`, [w.campaignId]);
    const { rows } = await q('SELECT paused_at, paused_at::text AS text FROM agency_campaigns WHERE id = $1', [w.campaignId]);
    expect(rows[0].text).toContain('.123456');
    const first = await enqueueRunsForTransition({ campaignId: w.campaignId, status: 'paused', transitionAt: rows[0].text as string });
    const again = await enqueueRunsForTransition({ campaignId: w.campaignId, status: 'paused', transitionAt: rows[0].paused_at as Date });
    expect([first.pending, again.duplicates]).toEqual([1, 1]);
    const { rows: stored } = await q(`SELECT transition_at::text AS t FROM agency_action_runs`);
    expect(stored.map((r) => r.t)).toEqual(['2026-11-28 10:00:00.123+00']);
  });
});

describe('the claim (MV36)', () => {
  it('two claimers take disjoint runs: one holding its claim open never blocks the other (SKIP LOCKED)', async () => {
    const ids = await pendingRuns(6);
    const a = await getTestPool().connect();
    const b = new pg.Client({ connectionString: TEST_DB_URL });
    await b.connect();
    try {
      await a.query('BEGIN');
      const first = await actionRunRepository.claimDue(3, 60_000, { client: a });
      // Without SKIP LOCKED this waits on A's rows and fails its lock timeout.
      await b.query(`SET lock_timeout = '2s'`);
      const second = await actionRunRepository.claimDue(10, 60_000, { client: b });
      await a.query('COMMIT');
      const taken = [...first, ...second].map((r) => r.id);
      expect(first).toHaveLength(3);
      expect(second).toHaveLength(3);
      expect(new Set(taken).size).toBe(6);
      expect(new Set(taken)).toEqual(new Set(ids));
      for (const run of [...first, ...second]) expect(run).toMatchObject({ status: 'sending', tries: 1 });
    } finally {
      a.release();
      await b.end();
    }
  });

  it('concurrent claimers share every due run once, never more than their batches', async () => {
    await pendingRuns(20);
    const claims = await Promise.all(Array.from({ length: 5 }, () => actionRunRepository.claimDue(3, 60_000)));
    const taken = claims.flat().map((r) => r.id);
    expect(claims.every((c) => c.length <= 3)).toBe(true);
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken).toHaveLength(15);
  });

  it('only due pending runs and lapsed leases: a future, sent, skipped or freshly claimed run is left', async () => {
    const [due, future, sent, sending] = await pendingRuns(4);
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() + interval '1 hour' WHERE id = $1`, [future]);
    await q(`UPDATE agency_action_runs SET status = 'sent' WHERE id = $1`, [sent]);
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now(), tries = 1 WHERE id = $1`, [sending]);
    const claimed = await actionRunRepository.claimDue(10, 60_000);
    expect(claimed.map((r) => r.id)).toEqual([due]);
    expect(claimed[0]!.due_lag_seconds).toBeGreaterThanOrEqual(59);
  });

  it('a lapsed lease is claimed again, its tries bumped; the stalled claim\'s write is fenced off', async () => {
    const [id] = await pendingRuns(1);
    const [first] = await actionRunRepository.claimDue(1, 60_000);
    expect(await actionRunRepository.claimDue(1, 60_000)).toEqual([]);
    await q(`UPDATE agency_action_runs SET claimed_at = now() - interval '61 seconds' WHERE id = $1`, [id]);
    const [again] = await actionRunRepository.claimDue(1, 60_000);
    expect(again).toMatchObject({ id, status: 'sending', tries: 2, idempotency_key: first!.idempotency_key });
    // The first claimer comes back: refused, the second's claim stands.
    expect(await actionRunRepository.markSent(id!, first!.tries, 'msg_1')).toBe(false);
    expect(await actionRunRepository.markSent(id!, again!.tries, 'msg_2')).toBe(true);
    expect(await actionRunRepository.findById(id!)).toMatchObject({ status: 'sent', external_id: 'msg_2', tries: 2 });
  });

  it('renewLease moves the claim on under its fence only', async () => {
    const [id] = await pendingRuns(1);
    const [claimed] = await actionRunRepository.claimDue(1, 60_000);
    await q(`UPDATE agency_action_runs SET claimed_at = now() - interval '50 seconds' WHERE id = $1`, [id]);
    expect(await actionRunRepository.renewLease(id!, claimed!.tries + 1, 'link_1:1')).toBe('fenced');
    expect(await actionRunRepository.renewLease(id!, claimed!.tries, 'link_1:1')).toBe('renewed');
    expect(await actionRunRepository.findById(id!)).toMatchObject({ key_ref: 'link_1:1', send_unclear: true });
    // Renewed: no longer past a 60 s lease.
    await q(`UPDATE agency_action_runs SET claimed_at = claimed_at - interval '30 seconds' WHERE id = $1`, [id]);
    expect(await actionRunRepository.claimDue(1, 60_000)).toEqual([]);
  });

  it('never claims more than its batch, even on the plan that re-runs the pick', async () => {
    // The MATERIALIZED pick (packages/db CLAUDE.md "Claiming rows"): with hash and merge joins and
    // materialisation off, the statement still claims exactly the batch.
    await pendingRuns(10);
    const client = await getTestPool().connect();
    try {
      for (const s of ['enable_hashjoin', 'enable_mergejoin', 'enable_hashagg', 'enable_material']) await client.query(`SET ${s} = off`);
      const { rows } = await client.query(ACTION_RUN_CLAIM_SQL, [3, 60_000, null, null, null, null]);
      expect(rows).toHaveLength(3);
      // With the pace's anti-join too (MV54): still never more than the batch.
      const { rows: paced } = await client.query(ACTION_RUN_CLAIM_SQL, [3, 60_000, 20, 120, null, null]);
      expect(paced).toHaveLength(3);
    } finally {
      for (const s of ['enable_hashjoin', 'enable_mergejoin', 'enable_hashagg', 'enable_material']) await client.query(`RESET ${s}`);
      client.release();
    }
  });
});

describe('the worker end to end (MV36–MV41)', () => {
  function transport(answers: Array<() => Promise<{ externalId: string }>>) {
    const sent: Array<{ apiKey: string; request: IntegrationSendMessageRequest }> = [];
    const fake = new FakeIntegrationTransport();
    const t: IntegrationTransport = Object.assign(Object.create(fake) as InstanceType<typeof FakeIntegrationTransport>, {
      sendMessage: vi.fn(async (apiKey: string, request: IntegrationSendMessageRequest) => {
        sent.push({ apiKey, request });
        const next = answers.shift();
        if (!next) throw new Error('no more answers');
        const { externalId } = await next();
        const at = new Date().toISOString();
        return {
          data: {
            id: externalId, connection_id: request.connectionId, channel: 'whatsapp', to: request.to, type: 'template',
            template: { name: request.template.name, language: request.template.language }, status: 'queued', failure: null,
            created_at: at, updated_at: at, sent_at: null, delivered_at: null, read_at: null, failed_at: null,
          },
          requestId: `req_${externalId}`, replayed: false,
        };
      }),
    });
    return { t, sent };
  }
  const fail = (status: number | null, code: 'internal_error' | 'validation_failed' | 'rate_limited' | 'connection_error', retryAfterSeconds?: number) => async () => {
    throw new IntegrationTransportError({ code, message: code, status, retryable: status === null || status === 429 || status >= 500, retryAfterSeconds: retryAfterSeconds ?? null });
  };
  const ok = (id: string) => async () => ({ externalId: id });

  async function dueAgain(id: string) {
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() - interval '1 second' WHERE id = $1`, [id]);
  }

  it('retries a 5xx, then sends with the same idempotency key, and records MagickVoice\'s id', async () => {
    const w = await world([rule()]);
    await enqueueRunsForAttempt(w.attemptId);
    const { t, sent } = transport([fail(503, 'internal_error'), ok('msg_42')]);
    const worker = new ActionRunWorker({ safety: CLEAR, transport: t, resolveApiKey: async () => ({ kind: 'key', apiKey: 'mv_key', keyRef: 'link_1:1' }), isEnabled: async () => true, random: () => 0.5 });

    const before = Date.now();
    expect(await worker.tick()).toMatchObject({ claimed: 1, retried: 1 });
    let [run] = await runs();
    expect(run).toMatchObject({ status: 'pending', tries: 1, reason: 'internal_error' });
    const { rows: due } = await q('SELECT next_attempt_at FROM agency_action_runs');
    // 1 minute after the first failure (the jitter at its middle).
    expect((due[0].next_attempt_at as Date).getTime() - before).toBeGreaterThanOrEqual(59_000);
    expect(await worker.tick()).toMatchObject({ claimed: 0 });

    await dueAgain(run.id);
    expect(await worker.tick()).toMatchObject({ claimed: 1, sent: 1 });
    [run] = await runs();
    expect(await actionRunRepository.findById(run.id)).toMatchObject({ status: 'sent', external_id: 'msg_42', tries: 2, reason: null });
    expect(sent.map((s) => s.request.idempotencyKey)).toEqual([`run_${run.id}`, `run_${run.id}`]);
    expect(sent[0]!.apiKey).toBe('mv_key');
    expect(sent[0]!.request).toMatchObject({ connectionId: 'conn_1', to: '+919800000001', template: { name: 'payment_thanks', variables: { '1': 'Ravi', '2': 'Asha Rao' } } });
    // The answer's request id is kept, and the failure's code cleared once a try is accepted (MV69).
    expect(await actionRunRepository.findById(run.id)).toMatchObject({ request_id: 'req_msg_42', error_code: null, retryable: null });
  });

  it('a 4xx is final at once; a run never sent past its last try', async () => {
    const w = await world([rule()]);
    await enqueueRunsForAttempt(w.attemptId);
    const worker = new ActionRunWorker({ safety: CLEAR, transport: transport([fail(422, 'validation_failed')]).t, resolveApiKey: async () => ({ kind: 'key', apiKey: 'k', keyRef: 'link_1:1' }), isEnabled: async () => true });
    expect(await worker.tick()).toMatchObject({ failed: 1 });
    expect((await runs())[0]).toMatchObject({ status: 'failed', tries: 1, reason: 'validation_failed' });
  });

  it('every try used: failed after the sixth', async () => {
    const w = await world([rule()]);
    await enqueueRunsForAttempt(w.attemptId);
    const answers = Array.from({ length: ACTION_RUN_MAX_TRIES }, () => fail(null, 'connection_error'));
    const { t, sent } = transport(answers);
    const worker = new ActionRunWorker({ safety: CLEAR, transport: t, resolveApiKey: async () => ({ kind: 'key', apiKey: 'k', keyRef: 'link_1:1' }), isEnabled: async () => true });
    for (let i = 1; i <= ACTION_RUN_MAX_TRIES; i++) {
      const [run] = await runs();
      await dueAgain(run.id);
      expect(await worker.tick(), `try ${i}`).toMatchObject(i < ACTION_RUN_MAX_TRIES ? { retried: 1 } : { failed: 1 });
    }
    expect((await runs())[0]).toMatchObject({ status: 'failed', tries: ACTION_RUN_MAX_TRIES, reason: 'connection_error' });
    expect(sent).toHaveLength(ACTION_RUN_MAX_TRIES);
    expect(new Set(sent.map((s) => s.request.idempotencyKey)).size).toBe(1);
  });

  it('automations off for the tenant: cancelled, nothing sent; no key linked: failed', async () => {
    const w = await world([rule(), rule({ id: 'two', action: { kind: 'run_automation', automation_id: 'a', variables: {} } })]);
    await enqueueRunsForAttempt(w.attemptId);
    const { t, sent } = transport([]);
    const off = new ActionRunWorker({ safety: CLEAR, transport: t, resolveApiKey: async () => ({ kind: 'key', apiKey: 'k', keyRef: 'link_1:1' }), isEnabled: async (tenant) => tenant !== w.tenantId });
    // MV117: the run_automation run is written pending too, and the gate cancels both.
    expect(await off.tick()).toMatchObject({ claimed: 2, cancelled: 2, skipped: 0 });
    expect((await runs()).map((r) => [r.rule_id, r.status, r.reason])).toEqual([
      ['thanks', 'cancelled', 'automations_disabled'], ['two', 'cancelled', 'automations_disabled'],
    ]);

    await truncateAll();
    const v = await world([rule()]);
    await enqueueRunsForAttempt(v.attemptId);
    const unlinked = new ActionRunWorker({ safety: CLEAR, transport: t, resolveApiKey: async () => ({ kind: 'not_linked' }), isEnabled: async () => true });
    expect(await unlinked.tick()).toMatchObject({ failed: 1 });
    expect((await runs())[0]).toMatchObject({ status: 'failed', reason: 'integration_not_linked' });
    expect(sent).toEqual([]);
  });

  it('a link whose re-check failed holds its runs back; re-checked to connected, they send (MV41)', async () => {
    const w = await world([rule()]);
    await enqueueRunsForAttempt(w.attemptId);
    const key = `mvk_live_${'d4'.repeat(20)}`;
    const fake = new FakeIntegrationTransport();
    const sealer = new CredentialSealer(new EnvKeyringWrapper(`k1:${randomBytes(32).toString('base64')}`, 'k1'));
    const service = new IntegrationLinkService({ repo: agencyIntegrationLinkRepository, sealer: () => sealer, transport: () => fake });
    await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT (id) DO NOTHING`,
      [w.tenantId, `t-${w.tenantId.slice(0, 8)}`]);
    const actor = { tenantId: w.tenantId, accountId: w.accountId, userId: randomUUID() };
    expect(await service.connect(actor, key)).toMatchObject({ ok: true, value: { status: 'connected' } });
    // A fixable refusal at the re-check (the MagickVoice account ran out of credits): the link is failed.
    fake.failNext('insufficient_credits');
    expect(await service.verify(actor)).toMatchObject({ ok: true, value: { status: 'failed', last_error_code: 'insufficient_credits' } });

    const worker = new ActionRunWorker({
      safety: CLEAR, transport: fake,
      resolveApiKey: (tenantId, accountId) => service.openKey({ tenantId, accountId }),
      isEnabled: async () => true,
      random: () => 0.5,
    });
    expect(await worker.tick()).toMatchObject({ claimed: 1, retried: 1 });
    let [run] = await runs();
    expect(run).toMatchObject({ status: 'pending', tries: 1, reason: 'integration_link_failed' });
    expect(run.detail).toContain('Settings › Integrations');
    expect(fake.calls.filter((c) => c.method === 'sendMessage')).toEqual([]);

    // Fixed on MagickVoice and re-checked: connected again, and the run sends on its next try.
    expect(await service.verify(actor)).toMatchObject({ ok: true, value: { status: 'connected' } });
    await dueAgain(run.id);
    expect(await worker.tick()).toMatchObject({ claimed: 1, sent: 1 });
    [run] = await runs();
    expect(await actionRunRepository.findById(run.id)).toMatchObject({ status: 'sent', tries: 2, reason: null, external_id: 'fake_1' });
    expect(fake.calls.filter((c) => c.method === 'sendMessage')).toEqual([
      expect.objectContaining({ keyPrefix: key.slice(0, 15), request: expect.objectContaining({ idempotencyKey: `run_${run.id}` }) }),
    ]);
  });
});
