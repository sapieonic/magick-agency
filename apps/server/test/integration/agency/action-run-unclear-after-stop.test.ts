import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { insertAgencyCampaign, insertAgencyContact, insertAgencyAttempt } = await import('./agency-factories.js');
const { actionRunRepository, agencyCampaignRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { ACTION_RUN_UNCLEAR_SWEEP_SQL } = await import('../../../src/db/repositories/agency/action-run.repository.js');
const { ACTION_RUN_LEASE_MS } = await import('../../../src/db/repositories/agency/action-run-cancel-sql.js');
const { enqueueRunsForAttempt } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { ActionRunWorker } = await import('../../../src/agency/integrations/action-run-worker.js');
const { createActionRunSendSafety } = await import('../../../src/agency/integrations/action-run-send-safety.js');
const { unclearAfterStopDetail } = await import('../../../src/agency/integrations/action-run-safety.js');
const { FakeIntegrationTransport, fakeConnection, fakeTemplate } = await import('../../../src/agency/integrations/fake-integration-transport.js');
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;

/**
 * MV98 on real Postgres: a run whose last send is unclear passes a campaign's Stop (MV48 amended)
 * only until `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` (24 by default) have gone by since the Stop
 * (`stopping_at`). Past it the send's judge cancels it, the renewal right before a send refuses it in
 * the same statement, and the worker's sweep closes it while it waits (a backoff, a deferral, a
 * lapsed lease). Nothing is ever sent past the limit.
 */

beforeEach(async () => { await truncateAll(); phones = 0; });
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const KEY = `mvk_live_${'b2'.repeat(20)}`;
const CONN = fakeConnection().id;
const LINE = `${unclearAfterStopDetail(24)}. An earlier try may already have sent this message.`;
const AUTOMATION_LINE = `${unclearAfterStopDetail(24, 'run_automation')}. An earlier try may already have started this automation.`;
const LINES = { whatsapp_template: LINE, run_automation: AUTOMATION_LINE };

const RULE: AgencyAutomationRule = {
  id: 'thanks', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
  action: {
    kind: 'whatsapp_template', connection_id: CONN, template_name: 'payment_thanks', language: 'en',
    variables: { '1': { source: 'contact_field', field: 'name' } },
  },
};

let phones = 0;
/** A running campaign with one pending call run; answers the campaign's and the run's ids. */
async function world(): Promise<{ campaignId: string; runId: string }> {
  phones += 1;
  const campaign = await insertAgencyCampaign({
    status: 'running', name: `Diwali dues ${phones}`,
    disposition_catalog: JSON.stringify([{ code: 'will_pay', label: 'Will pay' }]), automation_rules: JSON.stringify([RULE]),
  });
  const contact = await insertAgencyContact(campaign.id as string, { phone_e164: `+9198100${String(phones).padStart(5, '0')}`, context: JSON.stringify({ name: 'Ravi' }) });
  const attempt = await insertAgencyAttempt(campaign.id as string, contact.id as string, { state: 'ended', outcome: 'connected', disposition_code: 'will_pay' });
  await enqueueRunsForAttempt(attempt.id as string);
  const { rows: [run] } = await q('SELECT id::text FROM agency_action_runs WHERE attempt_id = $1::uuid', [attempt.id]);
  return { campaignId: campaign.id as string, runId: run.id as string };
}

/** Stop the campaign (the real transition: `stopping_at` stamped), then move the Stop `hoursAgo` back. */
async function stop(campaignId: string, hoursAgo: number, to: 'stopping' | 'stopped' = 'stopping'): Promise<void> {
  expect(await agencyCampaignRepository.transitionStatus(campaignId, ['running'], 'stopping')).toMatchObject({ status: 'stopping' });
  if (to === 'stopped') expect(await agencyCampaignRepository.transitionStatus(campaignId, ['stopping'], 'stopped')).toMatchObject({ status: 'stopped' });
  await q(`UPDATE agency_campaigns SET stopping_at = stopping_at - make_interval(hours => $2::int),
                                        ended_at = ended_at - make_interval(hours => $2::int) WHERE id = $1::uuid`, [campaignId, hoursAgo]);
}

/** The run's last send unclear, waiting (`pending`, due now) or lapsed (`sending`, its lease 10 min old). */
async function unclear(runId: string, as: 'pending' | 'lapsed' | 'in_lease' = 'pending', due = 'now()'): Promise<void> {
  const status = as === 'pending' ? 'pending' : 'sending';
  const claimed = as === 'lapsed' ? "now() - interval '10 minutes'" : 'now()';
  await q(`UPDATE agency_action_runs SET status = $2, send_unclear = true, key_ref = 'link_1:1', tries = 1,
                  claimed_at = ${claimed}, next_attempt_at = ${due}, reason = 'timeout' WHERE id = $1::uuid`, [runId, status]);
}

const row = async (id: string) => (await actionRunRepository.findById(id))!;

function fake() {
  const f = new FakeIntegrationTransport();
  f.setConnections(KEY, [fakeConnection()]);
  f.setTemplates(KEY, [fakeTemplate()]);
  return f;
}
const worker = (f: InstanceType<typeof FakeIntegrationTransport>, hours?: number) => new ActionRunWorker({
  safety: createActionRunSendSafety(), transport: f, resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }),
  isEnabled: async () => true, random: () => 0.5,
}, hours === undefined ? {} : { unclearAfterStopHours: hours });
const sends = (f: InstanceType<typeof FakeIntegrationTransport>) => f.calls.filter((c) => c.method === 'sendMessage');

describe('the send facts carry the Stop time (MV98)', () => {
  it('campaign_stopped_at is the stopping_at the transition stamped, null while running', async () => {
    const { campaignId, runId } = await world();
    expect((await actionRunRepository.readSendFactsMany([runId])).get(runId)!.campaign_stopped_at).toBeNull();
    await stop(campaignId, 0);
    const { rows: [k] } = await q('SELECT stopping_at FROM agency_campaigns WHERE id = $1::uuid', [campaignId]);
    expect((await actionRunRepository.readSendFactsMany([runId])).get(runId)!.campaign_stopped_at).toEqual(k.stopping_at);
  });
});

describe('the worker and an unclear send after a Stop (MV98)', () => {
  it('inside the limit: sent again under its key (MV48 amended)', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await stop(campaignId, 23);
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ claimed: 1, sent: 1, cancelled: 0 });
    expect(sends(f)).toHaveLength(1);
    expect(await row(runId)).toMatchObject({ status: 'sent', send_unclear: false });
  });

  it('past the limit: cancelled with its reason and line, nothing sent (the sweep closes it before the claim)', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await stop(campaignId, 25, 'stopped');
    const f = fake();
    await worker(f).tick();
    expect(sends(f)).toEqual([]);
    expect(await row(runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop', detail: LINE, finished_at: expect.any(Date) });
  });

  it('the configured limit decides: 2 hours after the Stop is past a 1-hour limit', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await stop(campaignId, 2);
    const f = fake();
    await worker(f, 1).tick();
    expect(sends(f)).toEqual([]);
    expect(await row(runId)).toMatchObject({
      status: 'cancelled', reason: 'unclear_send_after_stop',
      detail: `${unclearAfterStopDetail(1)}. An earlier try may already have sent this message.`,
    });
  });

  it('a run waiting out a backoff or a deferral far ahead is closed by the sweep at once, not when it comes due', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId, 'pending', "now() + interval '30 hours'");
    await stop(campaignId, 24);
    await worker(fake()).tick();
    expect(await row(runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop' });
  });

  it('past the limit, a send whose safety read was made inside it is refused by the renewal: nothing sent', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await stop(campaignId, 23);
    const f = fake();
    // The judge reads the facts while the Stop is 23 hours old; the Stop is then moved past the
    // limit before the send's renewal, as a long pass would see it.
    const safety = createActionRunSendSafety();
    const late = new ActionRunWorker({
      safety: {
        async beforeSend(run, now) {
          const verdict = await safety.beforeSend(run, now);
          await q(`UPDATE agency_campaigns SET stopping_at = stopping_at - interval '2 hours' WHERE id = $1::uuid`, [campaignId]);
          return verdict;
        },
      },
      transport: f, resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }), isEnabled: async () => true, random: () => 0.5,
    });
    expect(await late.tick()).toMatchObject({ claimed: 1, sent: 0, cancelled: 1, fenced: 0 });
    expect(sends(f)).toEqual([]);
    expect(await row(runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop', detail: LINE });
  });

  it('a clear run after the Stop is still campaign_stopped, whatever the time (MV55); a running campaign\'s unclear run is sent', async () => {
    const stopped = await world();
    await q(`UPDATE agency_action_runs SET next_attempt_at = now() WHERE id = $1::uuid`, [stopped.runId]);
    await stop(stopped.campaignId, 30);
    // The Stop's own cancel already closed it (MV48): it was waiting and not unclear.
    expect(await row(stopped.runId)).toMatchObject({ status: 'cancelled', reason: 'campaign_stopped' });
    const running = await world();
    await unclear(running.runId);
    const f = fake();
    expect(await worker(f).tick()).toMatchObject({ sent: 1 });
  });
});

describe('ActionRunRepository: the renewal and the sweep (MV98)', () => {
  it('renewLease with the limit: renewed inside it, cancelled past it, fenced under another claim', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId, 'in_lease');
    await stop(campaignId, 23);
    const guard = { hours: 24, detail: LINE };
    expect(await actionRunRepository.renewLease(runId, 2, 'link_1:1', guard)).toBe('fenced');
    expect(await actionRunRepository.renewLease(runId, 1, 'link_1:1', guard)).toBe('renewed');
    expect(await row(runId)).toMatchObject({ status: 'sending', send_unclear: true });
    await q(`UPDATE agency_campaigns SET stopping_at = stopping_at - interval '1 hour' WHERE id = $1::uuid`, [campaignId]);
    // Without the limit (as before MV98): renewed.
    expect(await actionRunRepository.renewLease(runId, 1, 'link_1:1')).toBe('renewed');
    expect(await actionRunRepository.renewLease(runId, 1, 'link_1:2', guard)).toBe('unclear_send_after_stop');
    expect(await row(runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop', detail: LINE, key_ref: 'link_1:1' });
    // A finished run is fenced.
    expect(await actionRunRepository.renewLease(runId, 1, 'link_1:1', guard)).toBe('fenced');
  });

  it('renewLease past the limit leaves a run whose last send was definite to the judge: renewed', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId, 'in_lease');
    await q('UPDATE agency_action_runs SET send_unclear = false WHERE id = $1::uuid', [runId]);
    await stop(campaignId, 30);
    expect(await actionRunRepository.renewLease(runId, 1, 'link_1:1', { hours: 24, detail: LINE })).toBe('renewed');
  });

  it('the sweep: unclear waiting and lapsed runs past the limit only; never in lease, inside the limit, running, or not unclear', async () => {
    const past = await world();
    const lapsed = await world();
    const inLease = await world();
    const inside = await world();
    const clear = await world();
    const running = await world();
    await unclear(past.runId);
    await unclear(lapsed.runId, 'lapsed');
    await unclear(inLease.runId, 'in_lease');
    await unclear(inside.runId);
    await unclear(clear.runId, 'in_lease');
    await q('UPDATE agency_action_runs SET send_unclear = false WHERE id = $1::uuid', [clear.runId]);
    await unclear(running.runId);
    for (const w of [past, lapsed, inLease, clear]) await stop(w.campaignId, 25);
    await stop(inside.campaignId, 23);
    expect(await actionRunRepository.cancelUnclearAfterStop(24, LINES, ACTION_RUN_LEASE_MS)).toBe(2);
    expect(await row(past.runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop', detail: LINE });
    expect(await row(lapsed.runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop' });
    expect(await row(inLease.runId)).toMatchObject({ status: 'sending' });
    expect(await row(inside.runId)).toMatchObject({ status: 'pending' });
    expect(await row(clear.runId)).toMatchObject({ status: 'sending' });
    expect(await row(running.runId)).toMatchObject({ status: 'pending' });
    // Idempotent: nothing left to close.
    expect(await actionRunRepository.cancelUnclearAfterStop(24, LINES, ACTION_RUN_LEASE_MS)).toBe(0);
  });

  it("the sweep closes an automation's unclear start in an automation's words", async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await q(`UPDATE agency_action_runs SET action_kind = 'run_automation',
                    payload = '{"kind":"run_automation","automationId":"auto_1","eventName":"call.dispositioned","variables":{}}'::jsonb
              WHERE id = $1::uuid`, [runId]);
    await stop(campaignId, 25);
    expect(await actionRunRepository.cancelUnclearAfterStop(24, LINES, ACTION_RUN_LEASE_MS)).toBe(1);
    expect(await row(runId)).toMatchObject({ status: 'cancelled', reason: 'unclear_send_after_stop', detail: AUTOMATION_LINE });
  });

  it('the sweep: a stopped campaign with no Stop time on record counts as past; a campaign trigger\'s run is left alone', async () => {
    const { campaignId, runId } = await world();
    await unclear(runId);
    await stop(campaignId, 0, 'stopped');
    await q('UPDATE agency_campaigns SET stopping_at = NULL, ended_at = NULL WHERE id = $1::uuid', [campaignId]);
    const { rows: [transition] } = await q(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, trigger, action_kind, call_type, transition_at,
                                       payload, rule, status, send_unclear, next_attempt_at)
       SELECT tenant_id, account_id, campaign_id, 'on_stop', 'campaign.stopped', action_kind, call_type, now(),
              payload, rule, 'pending', true, now()
         FROM agency_action_runs WHERE id = $1::uuid RETURNING id::text`, [runId]);
    expect(await actionRunRepository.cancelUnclearAfterStop(24, LINES, ACTION_RUN_LEASE_MS)).toBe(1);
    expect(await row(runId)).toMatchObject({ status: 'cancelled' });
    expect(await row(transition.id as string)).toMatchObject({ status: 'pending' });
  });
});

describe("the sweep's own statement on 0085's index (MV98)", () => {
  it('the repository\'s sweep picks its runs on idx_agency_action_runs_unclear', async () => {
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${ACTION_RUN_UNCLEAR_SWEEP_SQL}`, [24, LINE, ACTION_RUN_LEASE_MS, 500, AUTOMATION_LINE]);
      // The pick (`r`) reads the index, not only the UPDATE's own match on `t`.
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/Index (Only )?Scan using idx_agency_action_runs_unclear on agency_action_runs r\b/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
