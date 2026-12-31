import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const {
  insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt, insertAgentSession, dialCommandFor, noLiveAttempts,
} = await import('./agency-factories.js');
const { AgencyReaper } = await import('../../../src/agency/reaper.js');
const { settleContact } = await import('../../../src/agency/dialer/contact-settlement.js');
const { actionRunRepository, agencyCampaignRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { enqueueRunsForAttempt } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { getFeatureFlagService, FLAGS } = await import('../../../src/feature-flags/index.js');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;

/**
 * The automation hooks at the campaign outcome-save sites that are not HTTP routes, on real
 * Postgres (docs/integrations.md §9, MV44–MV48; the routes' hooks are
 * `test/integration/api/automation-hooks-routes.test.ts`). Each drives the real save path and sees
 * a pending run written in the outcome's transaction with `agency_automations_enabled` on, and none
 * with it off:
 *
 *  - the reaper's `no_disposition` close of a lapsed wrap-up (`sweepLapsedWrapups`, MV44);
 *  - the settle of an unanswered call, after its automatic outcome is stamped (`settleContact`,
 *    MV45), and nothing for a wrap-up redial's own unanswered end (MV46);
 *  - `call.finished` (MV160): once per call whichever of the ways it ended, never for a call our side
 *    ended or that went on elsewhere;
 *  - the savepoint: an enqueue that throws leaves the outcome written and no run (MV47); a flag read
 *    that throws enqueues anyway (fail open, MV47);
 *  - Stop (`transitionStatus` to `stopping`, then `stopped`) cancels the campaign's waiting call runs
 *    in the status change's transaction; a pause does not; a refused transition cancels nothing (MV48).
 *
 * Mutation-checked: removing each hook (the reaper's `onClosed`, the settle's enqueue, the Stop's
 * cancel) turns its "on" case red; the savepoint removed turns "an enqueue that throws" red.
 */

beforeEach(truncateAll);
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const CATALOG = [{ code: 'will_pay', label: 'Will pay', is_success: true }, { code: 'callback', label: 'Call back' }];

function rule(trigger: AgencyAutomationRule['trigger'], id = 'r1'): AgencyAutomationRule {
  return {
    id, enabled: true, call_types: ['campaign'], trigger,
    action: {
      kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en',
      variables: { code: { source: 'fact', fact: 'disposition_code' } },
    },
  };
}

async function setFlag(tenantId: string, on: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [tenantId]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
           VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`, [tenantId, JSON.stringify(on)]);
  await getFeatureFlagService().invalidate({ tenantId });
}

async function runs() {
  const { rows } = await q(`SELECT rule_id, trigger, status, reason, detail, attempt_id::text, payload FROM agency_action_runs ORDER BY created_at, id`);
  return rows;
}

/**
 * A deferred constraint trigger that fails the COMMIT of any transaction that updated an attempt
 * whose notes are `fail-at-commit`: the outcome's transaction rolls back after its hook ran.
 */
async function failAtCommit() {
  await q(`CREATE OR REPLACE FUNCTION test_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'failed at commit (test)'; END $$`);
  await q(`DROP TRIGGER IF EXISTS test_fail_at_commit ON agency_call_attempts`);
  await q(`CREATE CONSTRAINT TRIGGER test_fail_at_commit AFTER UPDATE ON agency_call_attempts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.notes = 'fail-at-commit') EXECUTE FUNCTION test_fail_at_commit()`);
}
const noFailAtCommit = () => q(`DROP TRIGGER IF EXISTS test_fail_at_commit ON agency_call_attempts`);

async function attemptRow(id: string) {
  const { rows } = await q('SELECT disposition_code, auto_disposition_code FROM agency_call_attempts WHERE id = $1', [id]);
  return rows[0];
}

describe('the reaper\'s no_disposition close (MV44)', () => {
  async function lapsed(o: { rules?: unknown[]; notes?: string } = {}) {
    const campaign = await insertAgencyCampaign({
      status: 'running', disposition_catalog: JSON.stringify(CATALOG),
      automation_rules: JSON.stringify(o.rules ?? [rule({ kind: 'call.dispositioned', codes: ['no_disposition'] })]),
    });
    const contact = await insertAgencyContact(campaign.id as string, { state: 'connected', attempt_count: 1 });
    const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
      state: 'ended', outcome: 'connected', wrapup_seconds: 30, attempt_number: 1, ...(o.notes ? { notes: o.notes } : {}),
    });
    await q(`UPDATE agency_call_attempts SET bridged_at = now() - interval '305 seconds', ended_at = now() - interval '300 seconds' WHERE id = $1`, [attempt.id]);
    return { tenantId: campaign.tenant_id as string, attemptId: attempt.id as string };
  }
  const reaper = () => new AgencyReaper({ ...noLiveAttempts() });

  it('flag on: the close and a pending run, one transaction', async () => {
    const w = await lapsed();
    await setFlag(w.tenantId, true);
    expect(await reaper().sweepLapsedWrapups()).toBe(1);
    expect(await attemptRow(w.attemptId)).toMatchObject({ disposition_code: 'no_disposition' });
    expect(await runs()).toEqual([expect.objectContaining({
      rule_id: 'r1', trigger: 'call.dispositioned', status: 'pending', attempt_id: w.attemptId,
      payload: expect.objectContaining({ variables: { code: 'no_disposition' } }),
    })]);
  });

  it('flag off: the close, no run', async () => {
    const w = await lapsed();
    await setFlag(w.tenantId, false);
    expect(await reaper().sweepLapsedWrapups()).toBe(1);
    expect(await attemptRow(w.attemptId)).toMatchObject({ disposition_code: 'no_disposition' });
    expect(await runs()).toEqual([]);
  });

  it('an enqueue that throws is rolled back to its savepoint: the close is kept, no run', async () => {
    const w = await lapsed();
    await setFlag(w.tenantId, true);
    const spy = vi.spyOn(actionRunRepository, 'insertMany').mockRejectedValueOnce(new Error('boom'));
    try {
      expect(await reaper().sweepLapsedWrapups()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await attemptRow(w.attemptId)).toMatchObject({ disposition_code: 'no_disposition' });
    expect(await runs()).toEqual([]);
  });

  it('a close whose transaction fails at COMMIT, after the hook, leaves neither the close nor a run', async () => {
    const w = await lapsed({ notes: 'fail-at-commit' });
    await setFlag(w.tenantId, true);
    await failAtCommit();
    try {
      expect(await reaper().sweepLapsedWrapups()).toBe(0);
    } finally {
      await noFailAtCommit();
    }
    expect(await attemptRow(w.attemptId)).toMatchObject({ disposition_code: null });
    expect(await runs()).toEqual([]);
  });

  it('a campaign with no rules: the close as before, no flag read for the automations', async () => {
    const w = await lapsed({ rules: [] });
    await setFlag(w.tenantId, true);
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled');
    try {
      expect(await reaper().sweepLapsedWrapups()).toBe(1);
      expect(spy.mock.calls.filter(([flag]) => flag === FLAGS.agency_automations_enabled)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await attemptRow(w.attemptId)).toMatchObject({ disposition_code: 'no_disposition' });
  });

  it('a flag read that throws enqueues anyway (fail open; the worker checks again before any send)', async () => {
    const w = await lapsed();
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled').mockRejectedValueOnce(new Error('flags down'));
    try {
      expect(await reaper().sweepLapsedWrapups()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([expect.objectContaining({ status: 'pending', attempt_id: w.attemptId })]);
  });
});

describe('the settle of an unanswered call (MV45)', () => {
  async function ended(o: { redial?: boolean; notes?: string } = {}) {
    const campaign = await insertAgencyCampaign({
      status: 'running', disposition_catalog: JSON.stringify(CATALOG),
      outcome_dispositions: JSON.stringify({ no_answer: 'callback' }),
      automation_rules: JSON.stringify([rule({ kind: 'call.unanswered', outcomes: ['no_answer'] })]),
    });
    const contact = await insertAgencyContact(campaign.id as string, { state: 'in_flight', attempt_count: 0 });
    const session = await insertAgentSession(campaign.id as string);
    const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, {
      state: 'ended', outcome: 'no_answer', attempt_number: 1, reserved_agent_id: session.id, ...(o.notes ? { notes: o.notes } : {}),
    });
    const cmd = await dialCommandFor({
      campaignId: campaign.id as string, contactId: contact.id as string, attemptId: attempt.id as string,
      sessionId: session.id as string, attemptNumber: 1,
    }, o.redial ? { redial: { ofAttemptId: randomUUID(), number: 1 } } : {});
    return { tenantId: campaign.tenant_id as string, attemptId: attempt.id as string, cmd };
  }

  it('flag on: the automatic outcome stamped, then a pending run that reads it', async () => {
    const w = await ended();
    await setFlag(w.tenantId, true);
    await settleContact(w.cmd, 'no_answer', false, null);
    expect(await attemptRow(w.attemptId)).toMatchObject({ auto_disposition_code: 'callback', disposition_code: null });
    expect(await runs()).toEqual([expect.objectContaining({
      trigger: 'call.unanswered', status: 'pending', attempt_id: w.attemptId,
      payload: expect.objectContaining({ variables: { code: 'callback' } }),
    })]);
  });

  it('a stamp whose transaction fails at COMMIT, after the hook, leaves no run', async () => {
    const w = await ended({ notes: 'fail-at-commit' });
    await setFlag(w.tenantId, true);
    await failAtCommit();
    try {
      await settleContact(w.cmd, 'no_answer', false, null);
    } finally {
      await noFailAtCommit();
    }
    expect(await runs()).toEqual([]);
  });

  it('flag off: the stamp, no run', async () => {
    const w = await ended();
    await setFlag(w.tenantId, false);
    await settleContact(w.cmd, 'no_answer', false, null);
    expect(await attemptRow(w.attemptId)).toMatchObject({ auto_disposition_code: 'callback' });
    expect(await runs()).toEqual([]);
  });

  it('a wrap-up redial\'s own unanswered end fires nothing: the conversation\'s outcome is still owed (MV46)', async () => {
    const w = await ended({ redial: true });
    await setFlag(w.tenantId, true);
    await settleContact(w.cmd, 'no_answer', true, null);
    expect(await runs()).toEqual([]);
  });
});

describe('any call finishes (MV160): once per call, whichever way it ended', () => {
  const FINISHED = { kind: 'call.finished' } as const;
  const finishedRule = (id = 'done'): AgencyAutomationRule => ({
    id, enabled: true, call_types: ['campaign'], trigger: FINISHED,
    action: { kind: 'run_automation', automation_id: 'auto_1', variables: { result: { source: 'fact', fact: 'disposition_label' }, code: { source: 'fact', fact: 'disposition_code' } } },
  });

  async function campaignWith(rules: unknown[], over: Record<string, unknown> = {}) {
    const campaign = await insertAgencyCampaign({
      status: 'running', disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify(rules), ...over,
    });
    const contact = await insertAgencyContact(campaign.id as string, { state: 'connected', attempt_count: 1 });
    await setFlag(campaign.tenant_id as string, true);
    return { campaignId: campaign.id as string, contactId: contact.id as string };
  }

  /**
   * A call left in its wrap-up past the limit, ended with `outcome`; the reaper's sweep closes it.
   * With `redial`, it is a wrap-up redial, which owes the conversation's outcome whatever its own end.
   */
  async function lapse(outcome: string, redial = false) {
    const w = await campaignWith([finishedRule()], redial ? { allow_wrapup_redial: true } : {});
    const first = redial
      ? await insertAgencyAttempt(w.campaignId, w.contactId, { state: 'ended', outcome: 'connected', attempt_number: 1, disposition_code: 'redialed', wrapup_resolution: 'redialed' })
      : null;
    const attempt = await insertAgencyAttempt(w.campaignId, w.contactId, {
      state: 'ended', outcome, wrapup_seconds: 30, attempt_number: first ? 2 : 1,
      ...(first ? { redial_of_attempt_id: first.id, redial_number: 1 } : {}),
    });
    await q(`UPDATE agency_call_attempts SET bridged_at = now() - interval '305 seconds', ended_at = now() - interval '300 seconds' WHERE id = $1`, [attempt.id]);
    expect(await new AgencyReaper({ ...noLiveAttempts() }).sweepLapsedWrapups()).toBe(1);
    expect(await attemptRow(attempt.id as string)).toMatchObject({ disposition_code: 'no_disposition' });
    return attempt.id as string;
  }

  it('the time to save an outcome ran out: one run, its outcome said in words', async () => {
    const attemptId = await lapse('connected');
    expect(await runs()).toEqual([expect.objectContaining({
      rule_id: 'done', trigger: 'call.finished', status: 'pending', attempt_id: attemptId,
      payload: expect.objectContaining({ eventName: 'call.finished', variables: { result: 'No outcome saved', code: 'no_disposition' } }),
    })]);
  });

  it.each(['agent_disconnected', 'orphaned', 'canceled'])('closed with no outcome after our side ended the call (%s): nothing', async (outcome) => {
    await lapse(outcome, true);
    expect(await runs()).toEqual([]);
  });

  it.each([
    ['no_answer', 'No answer'], ['busy', 'Busy'], ['unreachable', 'Switched off or not reachable'], ['failed', 'Call failed'],
    ['invalid', 'Invalid number'], ['abandoned', 'Abandoned'], ['machine', 'Answering machine'],
  ] as const)('not answered and settled (%s): one run, the unanswered outcome in words', async (outcome, words) => {
    const w = await campaignWith([finishedRule()]);
    const session = await insertAgentSession(w.campaignId);
    const attempt = await insertAgencyAttempt(w.campaignId, w.contactId, { state: 'ended', outcome, attempt_number: 1, reserved_agent_id: session.id });
    const cmd = await dialCommandFor({
      campaignId: w.campaignId, contactId: w.contactId, attemptId: attempt.id as string, sessionId: session.id as string, attemptNumber: 1,
    }, {});
    await settleContact(cmd, outcome, false, null);
    await settleContact(cmd, outcome, false, null);
    expect(await runs()).toEqual([expect.objectContaining({
      trigger: 'call.finished', status: 'pending', attempt_id: attempt.id,
      payload: expect.objectContaining({ variables: { result: words, code: outcome } }),
    })]);
  });

  it('an outcome saved after the automatic close, and a call with a rule of each kind: one run for each rule', async () => {
    const w = await campaignWith([finishedRule(), rule({ kind: 'call.dispositioned', codes: ['will_pay'] }, 'paid')]);
    const attempt = await insertAgencyAttempt(w.campaignId, w.contactId, { state: 'ended', outcome: 'connected', attempt_number: 1, disposition_code: 'no_disposition' });
    expect(await enqueueRunsForAttempt(attempt.id as string)).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    await q(`UPDATE agency_call_attempts SET disposition_code = 'will_pay' WHERE id = $1`, [attempt.id]);
    expect(await enqueueRunsForAttempt(attempt.id as string)).toEqual({ pending: 1, skipped: 0, duplicates: 1 });
    expect((await runs()).map((r) => [r.rule_id, r.trigger])).toEqual([['done', 'call.finished'], ['paid', 'call.dispositioned']]);
  });

  it.each(['redialed', 'inbound_call'])('a call that goes on elsewhere (%s): nothing', async (code) => {
    const w = await campaignWith([finishedRule()]);
    const attempt = await insertAgencyAttempt(w.campaignId, w.contactId, { state: 'ended', outcome: 'connected', attempt_number: 1, disposition_code: code });
    expect(await enqueueRunsForAttempt(attempt.id as string)).toEqual({ pending: 0, skipped: 0, duplicates: 0 });
  });

  it('an outcome saved while the call is still live: call.finished waits for the end, then fires with the talk time', async () => {
    const spokenTo: AgencyAutomationRule = {
      ...finishedRule(),
      conditions: [{ fact: 'talk_seconds', op: 'gte', value: 1 }],
    };
    const w = await campaignWith([spokenTo]);
    const session = await insertAgentSession(w.campaignId);
    const attempt = await insertAgencyAttempt(w.campaignId, w.contactId, {
      state: 'bridged', outcome: null, attempt_number: 1, reserved_agent_id: session.id,
      disposition_code: 'will_pay', bridged_at: new Date(Date.now() - 30_000),
    });
    expect(await enqueueRunsForAttempt(attempt.id as string)).toEqual({ pending: 0, skipped: 0, duplicates: 0 });
    expect(await runs()).toEqual([]);
    await q(`UPDATE agency_call_attempts SET state = 'ended', outcome = 'connected', ended_at = now(), talk_seconds = 30 WHERE id = $1`, [attempt.id]);
    const cmd = await dialCommandFor({
      campaignId: w.campaignId, contactId: w.contactId, attemptId: attempt.id as string, sessionId: session.id as string, attemptNumber: 1,
    }, {});
    await settleContact(cmd, 'connected', true, new Date());
    expect(await runs()).toEqual([expect.objectContaining({
      rule_id: 'done', trigger: 'call.finished', status: 'pending', attempt_id: attempt.id,
    })]);
  });
});

describe('Stop cancels the waiting runs (MV48)', () => {
  async function campaignWithRuns() {
    const campaign = await insertAgencyCampaign({ status: 'running', disposition_catalog: JSON.stringify(CATALOG) });
    const other = await insertAgencyCampaign({ status: 'running', disposition_catalog: JSON.stringify(CATALOG) });
    const base = {
      tenant_id: campaign.tenant_id as string, account_id: campaign.account_id as string, rule: rule({ kind: 'call.dispositioned', codes: ['will_pay'] }),
      trigger: 'call.dispositioned' as const, call_type: 'campaign' as const, action_kind: 'run_automation' as const,
      transition_at: null, payload: { kind: 'run_automation' }, status: 'pending' as const,
    };
    const ids: Record<string, string> = {};
    for (const name of ['pending', 'mid_send', 'lapsed', 'sent']) {
      const [row] = await actionRunRepository.insertMany([{ ...base, campaign_id: campaign.id as string, attempt_id: randomUUID() }]);
      ids[name] = row!.id;
    }
    const [elsewhere] = await actionRunRepository.insertMany([{ ...base, campaign_id: other.id as string, attempt_id: randomUUID() }]);
    ids['elsewhere'] = elsewhere!.id;
    const [transition] = await actionRunRepository.insertMany([{
      ...base, campaign_id: campaign.id as string, attempt_id: null, trigger: 'campaign.paused',
      rule: { ...base.rule, trigger: { kind: 'campaign.paused' } }, transition_at: new Date(),
    }]);
    ids['transition'] = transition!.id;
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now(), tries = 1 WHERE id = $1`, [ids['mid_send']]);
    await q(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now() - interval '10 minutes', tries = 1 WHERE id = $1`, [ids['lapsed']]);
    await q(`UPDATE agency_action_runs SET status = 'sent', sent_at = now(), finished_at = now(), tries = 1 WHERE id = $1`, [ids['sent']]);
    return { campaignId: campaign.id as string, ids };
  }

  async function statuses(ids: Record<string, string>) {
    const out: Record<string, unknown> = {};
    for (const [name, id] of Object.entries(ids)) {
      const run = await actionRunRepository.findById(id);
      out[name] = [run!.status, run!.reason];
    }
    return out;
  }

  it('running → stopping: pending and lapsed-lease runs cancelled campaign_stopped; mid-send, sent, other campaigns and transitions left', async () => {
    const w = await campaignWithRuns();
    expect(await agencyCampaignRepository.transitionStatus(w.campaignId, ['running'], 'stopping')).toMatchObject({ status: 'stopping' });
    expect(await statuses(w.ids)).toEqual({
      pending: ['cancelled', 'campaign_stopped'],
      lapsed: ['cancelled', 'campaign_stopped'],
      mid_send: ['sending', null],
      sent: ['sent', null],
      elsewhere: ['pending', null],
      transition: ['pending', null],
    });
    expect(await actionRunRepository.findById(w.ids['pending']!)).toMatchObject({ detail: 'Campaign stopped' });
  });

  it('a run whose last send is unclear is left to the worker, lapsed or pending (MV48, amended)', async () => {
    const w = await campaignWithRuns();
    await q(`UPDATE agency_action_runs SET send_unclear = true, key_ref = 'link_1:1' WHERE id = ANY($1::uuid[])`, [[w.ids['lapsed'], w.ids['pending']]]);
    expect(await agencyCampaignRepository.transitionStatus(w.campaignId, ['running'], 'stopping')).toMatchObject({ status: 'stopping' });
    expect((await statuses(w.ids))['lapsed']).toEqual(['sending', null]);
    expect((await statuses(w.ids))['pending']).toEqual(['pending', null]);
  });

  it('stopping → stopped cancels what was written while it drained', async () => {
    const w = await campaignWithRuns();
    await agencyCampaignRepository.transitionStatus(w.campaignId, ['running'], 'stopping');
    await q(`UPDATE agency_action_runs SET status = 'pending', reason = NULL WHERE id = $1`, [w.ids['pending']]);
    await agencyCampaignRepository.transitionStatus(w.campaignId, ['stopping'], 'stopped');
    expect((await actionRunRepository.findById(w.ids['pending']!))!.status).toBe('cancelled');
  });

  it('a pause cancels nothing, and neither does a transition refused by its from-list', async () => {
    const w = await campaignWithRuns();
    expect(await agencyCampaignRepository.transitionStatus(w.campaignId, ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(await agencyCampaignRepository.transitionStatus(w.campaignId, ['running'], 'stopping')).toBeNull();
    expect((await statuses(w.ids))['pending']).toEqual(['pending', null]);
  });
});
