import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt } = await import('./agency-factories.js');
const { enqueueRunsForAttempt } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { automationRunOutcomeOf } = await import('../../../src/agency/integrations/action-run-status.js');
const { INTEGRATION_AUTOMATION_STEP_ERROR_CODES } = await import('../../../src/agency/integrations/integration-transport.js');
const { dncRepository } = await import('../../../src/dnc/dnc.repository.js');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type Frequency = AgencyAutomationRule['frequency'];

/**
 * How often a rule runs its automation for one contact (docs/integrations.md MV162, MV163), on real
 * Postgres: the turn a run takes as it is written, what gives it back, and two calls of one contact
 * ending together. The run log's purge keeping a turn: `maintenance/automation-turns-purge.test.ts`.
 *
 * Mutation-checked: `turnOf` answering none turns "once per contact" red; the ON CONFLICT's
 * condition made always true turns the race red; each arm of `turnGivenBackSql` removed turns its
 * case red; the hours arm removed turns "once in N hours" red.
 */

beforeEach(truncateAll);
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const PHONE = '+919800000001';

function rule(frequency: Frequency | undefined, id = 'r1'): AgencyAutomationRule {
  return {
    id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
    ...(frequency === undefined ? {} : { frequency }),
    action: { kind: 'run_automation', automation_id: 'aut_1', automation_name: 'Send details', variables: { customer_number: { source: 'fact', fact: 'customer_number' } } },
  } as AgencyAutomationRule;
}

async function world(rules: AgencyAutomationRule[]) {
  const campaign = await insertAgencyCampaign({
    status: 'running', automation_rules: JSON.stringify(rules),
    disposition_catalog: JSON.stringify([{ code: 'will_pay', label: 'Will pay', is_success: true }]),
  });
  const contact = await insertAgencyContact(campaign.id as string, { state: 'completed', phone_e164: PHONE });
  let n = 0;
  return {
    tenantId: campaign.tenant_id as string, accountId: campaign.account_id as string,
    campaignId: campaign.id as string, contactId: contact.id as string,
    /** One more finished call of `contact` (the campaign's first, unless another is named). */
    async call(contactId = contact.id as string): Promise<string> {
      n += 1;
      const attempt = await insertAgencyAttempt(campaign.id as string, contactId, {
        state: 'ended', outcome: 'connected', disposition_code: 'will_pay', attempt_number: n,
      });
      return attempt.id as string;
    },
  };
}

async function runOf(attemptId: string, ruleId = 'r1') {
  const { rows } = await q('SELECT id::text, status, reason, detail, payload FROM agency_action_runs WHERE attempt_id = $1 AND rule_id = $2', [attemptId, ruleId]);
  return rows[0];
}
const turns = async () => (await q('SELECT contact_id::text, rule_id, run_id::text FROM agency_automation_turns ORDER BY rule_id')).rows;
/** Move a run on as the worker, the events and the status checks leave it. */
const settle = (id: string, set: string) => q(`UPDATE agency_action_runs SET ${set}, updated_at = now() WHERE id = $1`, [id]);
const acceptedAs = (status: string) => `status = '${status}', sent_at = now(), external_id = 'arun_1', finished_at = now(), send_unclear = false`;
const ACCEPTED = acceptedAs('sent');
const SKIPPED = { status: 'skipped', reason: 'already_ran_for_contact', payload: {} };

describe('every call (a rule saved before the choice existed, or one that says so)', () => {
  it.each([['no frequency', undefined], ['every_call', { mode: 'every_call' }]] as const)('%s: a run per call, no turn kept', async (_name, frequency) => {
    const w = await world([rule(frequency)]);
    for (let i = 0; i < 3; i++) expect(await enqueueRunsForAttempt(await w.call())).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    expect(await turns()).toEqual([]);
  });
});

describe('once per contact', () => {
  const ONCE = rule({ mode: 'once_per_contact' });

  it('the first call runs it; the next is skipped as waiting, then as already ran', async () => {
    const w = await world([ONCE]);
    const first = await w.call();
    expect(await enqueueRunsForAttempt(first)).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    const holder = await runOf(first);
    expect(await turns()).toEqual([{ contact_id: w.contactId, rule_id: 'r1', run_id: holder.id }]);

    const second = await w.call();
    expect(await enqueueRunsForAttempt(second)).toEqual({ pending: 0, skipped: 1, duplicates: 0 });
    expect(await runOf(second)).toMatchObject({ ...SKIPPED, detail: 'Already waiting to run for this contact' });

    // Started in MagickVoice, not finished yet: still waiting.
    await settle(holder.id, `${ACCEPTED}, next_check_at = now() + interval '5 minutes'`);
    const third = await w.call();
    await enqueueRunsForAttempt(third);
    expect(await runOf(third)).toMatchObject({ ...SKIPPED, detail: 'Already waiting to run for this contact' });

    // Finished.
    await settle(holder.id, `status = 'delivered', next_check_at = NULL`);
    const fourth = await w.call();
    await enqueueRunsForAttempt(fourth);
    expect(await runOf(fourth)).toMatchObject({ ...SKIPPED, detail: 'Already ran for this contact' });
    expect(await turns()).toEqual([{ contact_id: w.contactId, rule_id: 'r1', run_id: holder.id }]);
  });

  it('the same call enqueued again writes nothing and keeps its turn', async () => {
    const w = await world([ONCE]);
    const call = await w.call();
    await enqueueRunsForAttempt(call);
    const before = await turns();
    expect(await enqueueRunsForAttempt(call)).toEqual({ pending: 0, skipped: 0, duplicates: 1 });
    expect(await runOf(call)).toMatchObject({ status: 'pending' });
    expect(await turns()).toEqual(before);
  });

  it('per contact and per rule: another contact and another rule each have their own turn', async () => {
    const w = await world([ONCE, rule({ mode: 'once_per_contact' }, 'r2'), rule(undefined, 'r3')]);
    const other = await insertAgencyContact(w.campaignId, { state: 'completed', phone_e164: '+919800000002' });
    expect(await enqueueRunsForAttempt(await w.call())).toEqual({ pending: 3, skipped: 0, duplicates: 0 });
    expect(await enqueueRunsForAttempt(await w.call(other.id as string))).toEqual({ pending: 3, skipped: 0, duplicates: 0 });
    // The rule that runs every call goes on running.
    expect(await enqueueRunsForAttempt(await w.call())).toEqual({ pending: 1, skipped: 2, duplicates: 0 });
    expect(await turns()).toHaveLength(4);
  });

  it('two calls of one contact ending together: exactly one runs, every time', async () => {
    const w = await world([ONCE, rule({ mode: 'once_per_contact' }, 'a0')]);
    for (let round = 0; round < 10; round++) {
      await q('DELETE FROM agency_automation_turns');
      await q('DELETE FROM agency_action_runs');
      const calls = [await w.call(), await w.call(), await w.call(), await w.call()];
      const clients = await Promise.all(calls.map(() => getTestPool().connect()));
      try {
        await Promise.all(calls.map(async (call, i) => {
          await clients[i]!.query('BEGIN');
          await enqueueRunsForAttempt(call, { client: clients[i]! });
          await clients[i]!.query('COMMIT');
        }));
      } finally {
        clients.forEach((c) => c.release());
      }
      const { rows } = await q(`SELECT rule_id, status, count(*)::int AS n FROM agency_action_runs GROUP BY 1, 2 ORDER BY 1, 2`);
      expect(rows, `round ${round}`).toEqual([
        { rule_id: 'a0', status: 'pending', n: 1 }, { rule_id: 'a0', status: 'skipped', n: 3 },
        { rule_id: 'r1', status: 'pending', n: 1 }, { rule_id: 'r1', status: 'skipped', n: 3 },
      ]);
    }
  });

  it('the second of two overlapping transactions waits for the first, then is skipped; the first rolled back, it runs', async () => {
    const w = await world([ONCE]);
    for (const [end, status] of [['COMMIT', 'skipped'], ['ROLLBACK', 'pending']] as const) {
      await q('DELETE FROM agency_automation_turns');
      await q('DELETE FROM agency_action_runs');
      const [a, b] = [await getTestPool().connect(), await getTestPool().connect()];
      try {
        const [one, two] = [await w.call(), await w.call()];
        await a.query('BEGIN');
        await enqueueRunsForAttempt(one, { client: a });
        await b.query('BEGIN');
        let done = false;
        const waiting = enqueueRunsForAttempt(two, { client: b }).then((s) => { done = true; return s; });
        await new Promise((r) => { setTimeout(r, 150); });
        expect(done).toBe(false);
        await a.query(end);
        await waiting;
        await b.query('COMMIT');
        expect((await runOf(two)).status, end).toBe(status);
      } finally {
        a.release();
        b.release();
      }
    }
  });

  it('without a transaction of its caller\'s, the run and its turn still commit together', async () => {
    const w = await world([ONCE]);
    await q(`CREATE OR REPLACE FUNCTION test_no_turns() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no turns (test)'; END $$`);
    await q('CREATE TRIGGER test_no_turns BEFORE INSERT ON agency_automation_turns FOR EACH ROW EXECUTE FUNCTION test_no_turns()');
    try {
      const call = await w.call();
      await expect(enqueueRunsForAttempt(call)).rejects.toThrow('no turns');
      expect(await runOf(call)).toBeUndefined();
    } finally {
      await q('DROP TRIGGER test_no_turns ON agency_automation_turns');
    }
  });
});

describe('a turn given back (MV163)', () => {
  const step = (status: string, error_code: string | null = null, kind = 'send') => ({ index: 0, kind, channel: kind === 'send' ? 'email' : null, status, error_code });
  const finishedWith = (steps: unknown[] | null, status = 'delivered') =>
    `${acceptedAs(status)}, steps = ${steps === null ? 'NULL' : `'${JSON.stringify(steps)}'::jsonb`}`;
  const next = async (set: string) => {
    const w = await world([rule({ mode: 'once_per_contact' })]);
    const first = await w.call();
    await enqueueRunsForAttempt(first);
    await settle((await runOf(first)).id, set);
    const second = await w.call();
    await enqueueRunsForAttempt(second);
    const run = await runOf(second);
    if (run.status === 'pending') expect(await turns()).toEqual([{ contact_id: w.contactId, rule_id: 'r1', run_id: run.id }]);
    return run;
  };

  it.each([
    ['skipped by a safety check before its send', `status = 'skipped', reason = 'dnc_listed', finished_at = now()`],
    ['failed before MagickVoice accepted it', `status = 'failed', reason = 'validation_failed', finished_at = now(), tries = 1`],
    ['cancelled by a Stop before its send', `status = 'cancelled', reason = 'campaign_stopped', finished_at = now()`],
    ['cancelled there, its conditions did not match', `${acceptedAs('cancelled')}, reason = 'automation_conditions_not_met'`],
    ['cancelled there, it does not listen for the event', `${acceptedAs('cancelled')}, reason = 'automation_event_not_accepted'`],
  ])('%s: the next call runs it', async (_name, set) => {
    expect(await next(set)).toMatchObject({ status: 'pending' });
  });

  it.each([
    ['accepted', ACCEPTED],
    ['completed', `${acceptedAs('delivered')}`],
    ['failed after MagickVoice accepted it', `${acceptedAs('failed')}, reason = 'automation_failed'`],
    ['cancelled in MagickVoice for another reason', `${acceptedAs('cancelled')}, reason = 'automation_cancelled'`],
    ['failed with its start unclear', `status = 'failed', reason = 'send_unconfirmed', send_unclear = true, finished_at = now()`],
    ['cancelled with its start unclear', `status = 'cancelled', reason = 'campaign_stopped', send_unclear = true, finished_at = now()`],
  ])('%s: the turn is used', async (_name, set) => {
    expect(await next(set)).toMatchObject(SKIPPED);
  });

  it.each<readonly [string, string]>([
    // Every code MagickVoice has but the two that do not say the message never left.
    ...INTEGRATION_AUTOMATION_STEP_ERROR_CODES.filter((code) => code !== 'delivery_failed' && code !== 'step_failed').map((code) => [`its one message not sent, ${code}`, finishedWith([step('failed', code)])] as const),
    ['two messages, neither sent', finishedWith([step('failed', 'recipient_missing'), step('failed', 'connection_inactive')])],
    ['one not sent, the other branch not taken', finishedWith([step('failed', 'unfilled_blank'), step('skipped')])],
    ['no step applied', finishedWith([step('skipped'), step('skipped', null, 'webhook')])],
    ['the automation broke with nothing sent', `${finishedWith([step('skipped')], 'failed')}, reason = 'automation_failed'`],
    ['cancelled while it waited, nothing sent', `${finishedWith([step('failed', 'recipient_missing'), step('skipped')], 'cancelled')}, reason = 'automation_cancelled'`],
  ])('finished in MagickVoice, %s: the next call runs it', async (_name, set) => {
    expect(await next(set)).toMatchObject({ status: 'pending' });
  });

  it.each([
    ['its message sent', finishedWith([step('sent')])],
    ['one of two sent', finishedWith([step('failed', 'recipient_missing'), step('sent')])],
    ['handed over, reported undelivered later', finishedWith([step('failed', 'delivery_failed')])],
    ['nobody can say whether it was sent', finishedWith([step('failed', 'step_failed')])],
    ...['automation_paused', 'automation_deleted', 'engine_error'].map((code) => [
      `tried and never settled before the run ended, ${code}`,
      `${finishedWith([step('failed', 'step_failed'), step('skipped')], 'failed')}, reason = 'automation_failed', detail = '${automationRunOutcomeOf('failed', code).detail}'`,
    ]),
    ['a code this build does not know', finishedWith([step('failed', 'a_new_code')])],
    ['failed with no code', finishedWith([step('failed')])],
    ['a web address called, no message sent', finishedWith([step('failed', 'recipient_missing'), step('sent', null, 'webhook')])],
    ['a web address that may have been reached', finishedWith([step('failed', 'recipient_missing', 'webhook')])],
    ['a message still to come', finishedWith([step('failed', 'recipient_missing'), step('pending')])],
    ['a message at a wait', finishedWith([step('failed', 'recipient_missing'), step('waiting')])],
    ['a status this build does not know', finishedWith([step('queued')])],
    ['no step said', finishedWith([])],
    ['a list that was cut', finishedWith(Array.from({ length: 50 }, () => step('skipped')))],
    ['not finished yet, its first message not sent', `${ACCEPTED}, steps = '${JSON.stringify([step('failed', 'recipient_missing')])}'::jsonb`],
    ['its start unclear', finishedWith([step('skipped')]).replace('send_unclear = false', 'send_unclear = true')],
  ])('finished in MagickVoice, %s: the turn is used', async (_name, set) => {
    expect(await next(set)).toMatchObject(SKIPPED);
  });

  it('calls ending together after a run that sent nothing: exactly one runs, every time', async () => {
    const w = await world([rule({ mode: 'once_per_contact' })]);
    let holder = await w.call();
    await enqueueRunsForAttempt(holder);
    for (let round = 0; round < 10; round++) {
      await settle((await runOf(holder)).id, finishedWith([step('failed', 'recipient_missing')]));
      const calls = [await w.call(), await w.call(), await w.call(), await w.call()];
      const clients = await Promise.all(calls.map(() => getTestPool().connect()));
      try {
        await Promise.all(calls.map(async (call, i) => {
          await clients[i]!.query('BEGIN');
          await enqueueRunsForAttempt(call, { client: clients[i]! });
          await clients[i]!.query('COMMIT');
        }));
      } finally {
        clients.forEach((c) => c.release());
      }
      const runs = await Promise.all(calls.map(async (call) => ({ call, ...(await runOf(call)) })));
      expect(runs.map((r) => r.status).sort(), `round ${round}`).toEqual(['pending', 'skipped', 'skipped', 'skipped']);
      holder = runs.find((r) => r.status === 'pending')!.call;
      expect(await turns()).toEqual([expect.objectContaining({ run_id: (await runOf(holder)).id })]);
    }
  });

  it('a call the checks skip as it ends asks for no turn: the next call runs it', async () => {
    const w = await world([rule({ mode: 'once_per_contact' })]);
    await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active') ON CONFLICT (id) DO NOTHING`, [w.tenantId, `t-${w.tenantId.slice(0, 8)}`]);
    await dncRepository.insertMany({ tenant_id: w.tenantId, phones: [PHONE], source: 'api' });
    const first = await w.call();
    await enqueueRunsForAttempt(first);
    expect(await runOf(first)).toMatchObject({ status: 'skipped', reason: 'dnc_listed' });
    expect(await turns()).toEqual([]);
    await q('DELETE FROM dnc_entries');
    const second = await w.call();
    await enqueueRunsForAttempt(second);
    expect(await runOf(second)).toMatchObject({ status: 'pending' });
  });
});

describe('once in so many hours', () => {
  const DAILY = rule({ mode: 'once_in_hours', hours: 24 });
  const back = (id: string, hours: number) => q(
    `UPDATE agency_action_runs SET sent_at = now() - make_interval(mins => $2) WHERE id = $1`, [id, Math.round(hours * 60)]);

  it('counts from the start of the last run that used a turn', async () => {
    const w = await world([DAILY]);
    const first = await w.call();
    await enqueueRunsForAttempt(first);
    const holder = await runOf(first);
    await settle(holder.id, ACCEPTED);

    await back(holder.id, 23.9);
    const early = await w.call();
    await enqueueRunsForAttempt(early);
    expect(await runOf(early)).toMatchObject({ ...SKIPPED, detail: 'Already ran for this contact' });

    // The skipped run moved nothing on: 24 hours after the start it runs again.
    await back(holder.id, 24.1);
    const late = await w.call();
    await enqueueRunsForAttempt(late);
    expect(await runOf(late)).toMatchObject({ status: 'pending' });
    expect(await turns()).toEqual([expect.objectContaining({ run_id: (await runOf(late)).id })]);
  });

  it('a run still waiting to start holds its turn however long ago it was written', async () => {
    const w = await world([DAILY]);
    await enqueueRunsForAttempt(await w.call());
    await q(`UPDATE agency_automation_turns SET used_at = now() - interval '3 days'`);
    const second = await w.call();
    await enqueueRunsForAttempt(second);
    expect(await runOf(second)).toMatchObject({ ...SKIPPED, detail: 'Already waiting to run for this contact' });
  });

  it('two calls ending together after the hours passed: one runs', async () => {
    const w = await world([DAILY]);
    const first = await w.call();
    await enqueueRunsForAttempt(first);
    const holder = await runOf(first);
    await settle(holder.id, ACCEPTED);
    await back(holder.id, 30);
    const calls = [await w.call(), await w.call(), await w.call()];
    await Promise.all(calls.map((c) => enqueueRunsForAttempt(c)));
    const statuses = (await Promise.all(calls.map((c) => runOf(c)))).map((r) => r.status).sort();
    expect(statuses).toEqual(['pending', 'skipped', 'skipped']);
  });
});

it('a stored frequency this build cannot read is held to once per contact', async () => {
  const w = await world([rule({ mode: 'once_a_moon' } as never)]);
  expect(await enqueueRunsForAttempt(await w.call())).toMatchObject({ pending: 1 });
  expect(await enqueueRunsForAttempt(await w.call())).toMatchObject({ skipped: 1 });
});

it('the contact deleted (an erasure, the purge) takes its turns with it', async () => {
  const w = await world([rule({ mode: 'once_per_contact' })]);
  await enqueueRunsForAttempt(await w.call());
  expect(await turns()).toHaveLength(1);
  await q('DELETE FROM agency_contacts WHERE id = $1', [w.contactId]);
  expect(await turns()).toEqual([]);
});
