import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
// The hook-failure counter, watched (MV130: a failed enqueue is counted with its site).
const { hookFailures } = vi.hoisted(() => ({ hookFailures: [] as string[] }));
vi.mock('@magick-agency/observability/metrics/agency', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@magick-agency/observability/metrics/agency')>();
  return {
    ...actual,
    trackActionRunHookFailure: (site: Parameters<typeof actual.trackActionRunHookFailure>[0]) => {
      hookFailures.push(site);
      actual.trackActionRunHookFailure(site);
    },
  };
});
// The render, watched: the action the hook rendered for a campaign trigger's `run_automation` run,
// read here beside the payload the run stores (MV117).
const { rendered } = vi.hoisted(() => ({ rendered: [] as Array<{ event: unknown; result: unknown }> }));
vi.mock('@magick-agency/domain/automation-rules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@magick-agency/domain/automation-rules')>();
  return {
    ...actual,
    renderRuleAction: (rule: Parameters<typeof actual.renderRuleAction>[0], event: Parameters<typeof actual.renderRuleAction>[1]) => {
      const result = actual.renderRuleAction(rule, event);
      rendered.push({ event, result });
      return result;
    },
  };
});

const { insertAgencyCampaign } = await import('./agency-factories.js');
const { actionRunRepository, agencyCampaignRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { cancelWaitingRunsForCampaign } = await import('../../../src/db/repositories/agency/action-run-cancel-sql.js');
const { enqueueRunsForTransition } = await import('../../../src/agency/integrations/action-run-enqueue.js');
const { createActionRunSendSafety } = await import('../../../src/agency/integrations/action-run-send-safety.js');
const { getFeatureFlagService, FLAGS } = await import('../../../src/feature-flags/index.js');
const { campaignTransitionHook } = await import('../../../src/agency/integrations/transition-hook.js');
const { setCampaignTransitionHook } = await import('../../../src/db/repositories/agency/campaign.repository.js');
// Registered as `bootstrap/agency.ts` does at boot (MV130).
setCampaignTransitionHook(campaignTransitionHook);
type AgencyAutomationRule = import('@magick-agency/contracts/agency').AgencyAutomationRule;
type CampaignTrigger = import('@magick-agency/contracts/agency').AgencyAutomationCampaignTriggerKind;

/**
 * The campaign triggers on real Postgres (docs/integrations.md §9, MV130–MV135): every status
 * change that reaches `paused` (a supervisor's Pause, the abandonment guardrail's, the carrier
 * account's), `stopped` (the leader's `stopping → stopped`; never the Stop press itself) or
 * `completed` enqueues the campaign's rules on that trigger in its own transaction, keyed on the
 * row's instant, carrying the pause's reason.
 *
 * `run_automation` is live (MV117, MV75 superseded), and a campaign trigger can only start an
 * automation (MV26): each run here is written `pending`, its payload the rendered action with the
 * event's `data` (the campaign, the status reached and when, a pause's reason), and the action it
 * rendered is also read off the render.
 *
 * Mutation-checked (each removed, its case red, restored): the hook in `moveStatus` (every case
 * that expects a run), the pause reason passed to the enqueue, the instant read from the row (pause
 * → resume → pause), the de-dup key, the gate's rule read (no flag read), the savepoint, and the
 * Stop cancel's `attempt_id IS NOT NULL`.
 */

beforeEach(async () => {
  await truncateAll();
  rendered.length = 0;
  hookFailures.length = 0;
});
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

function rule(kind: CampaignTrigger, id = `on_${kind.slice('campaign.'.length)}`): AgencyAutomationRule {
  return {
    id, enabled: true, call_types: ['campaign'], trigger: { kind },
    action: {
      kind: 'run_automation', automation_id: 'auto_1',
      variables: {
        name: { source: 'fact', fact: 'campaign_name' },
        status: { source: 'fact', fact: 'transition' },
        ...(kind === 'campaign.paused' ? { why: { source: 'fact', fact: 'pause_reason' } } : {}),
      },
    },
  };
}

const ALL_RULES = [rule('campaign.paused'), rule('campaign.stopped'), rule('campaign.completed')];

async function setFlag(tenantId: string, on: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [tenantId]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
           VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`, [tenantId, JSON.stringify(on)]);
  await getFeatureFlagService().invalidate({ tenantId });
}

async function campaign(o: { status?: string; rules?: unknown[]; flag?: boolean; name?: string } = {}) {
  const row = await insertAgencyCampaign({
    status: o.status ?? 'running', automation_rules: JSON.stringify(o.rules ?? ALL_RULES), ...(o.name ? { name: o.name } : {}),
  });
  if (o.flag !== false) await setFlag(row.tenant_id as string, true);
  else await setFlag(row.tenant_id as string, false);
  return { id: row.id as string, tenantId: row.tenant_id as string, name: row.name as string };
}

async function runs() {
  const { rows } = await q(`SELECT id::text, rule_id, trigger, status, reason, attempt_id, transition_at, payload, rule, call_type, action_kind
                              FROM agency_action_runs ORDER BY created_at, id`);
  return rows as Array<Record<string, unknown> & { transition_at: Date; id: string }>;
}

async function row(id: string) {
  const { rows } = await q(`SELECT status, pause_reason, paused_at, ended_at FROM agency_campaigns WHERE id = $1`, [id]);
  return rows[0] as { status: string; pause_reason: string | null; paused_at: Date | null; ended_at: Date | null };
}

/** The instant a run is keyed on is the row's, to the millisecond (MV31). */
const ms = (d: Date | null) => (d ? Math.trunc(d.getTime()) : null);

/** The actions the hook rendered for `kind`, as the enqueue stores them in the payload. */
function renderedFor(kind: string) {
  return rendered.filter((r) => (r.event as { kind: string }).kind === kind).map((r) => r.result);
}

const TRANSITION_OF: Record<string, string> = { 'campaign.paused': 'paused', 'campaign.stopped': 'stopped', 'campaign.completed': 'completed' };

/**
 * A run as the hook writes it with `run_automation` live (MV117): `pending`, its payload the
 * rendered action (the rule's variables) and the event's `data`, with the pause's reason on a pause.
 */
const pendingRun = (trigger: string, ruleId: string, c: { id: string; name: string }, pauseReason?: string) => {
  const transition = TRANSITION_OF[trigger]!;
  return expect.objectContaining({
    rule_id: ruleId, trigger, call_type: 'campaign', action_kind: 'run_automation', attempt_id: null,
    status: 'pending', reason: null,
    payload: {
      kind: 'run_automation', automationId: 'auto_1', eventName: trigger,
      variables: { name: c.name, status: transition, ...(pauseReason ? { why: pauseReason } : {}) },
      data: {
        campaign_id: c.id, campaign_name: c.name, transition, transition_at: expect.any(String), trigger,
        ...(trigger === 'campaign.paused' ? { pause_reason: pauseReason ?? null } : {}),
      },
    },
    rule: expect.objectContaining({ id: ruleId, trigger: { kind: trigger } }),
  });
};

describe('campaign.paused (MV130, MV132)', () => {
  it('a supervisor\'s Pause: one run in the transition\'s transaction, keyed on paused_at, its reason rendered', async () => {
    const c = await campaign();
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toMatchObject({ status: 'paused' });
    const after = await row(c.id);
    const written = await runs();
    expect(written).toEqual([pendingRun('campaign.paused', 'on_paused', c, 'supervisor')]);
    expect(ms(written[0]!.transition_at)).toBe(ms(after.paused_at));
    expect(hookFailures).toEqual([]);
    expect(renderedFor('campaign.paused')).toEqual([{
      ok: true,
      action: { kind: 'run_automation', automationId: 'auto_1', eventName: 'campaign.paused', variables: { name: c.name, status: 'paused', why: 'supervisor' } },
    }]);
  });

  it('the abandonment guardrail\'s pause: its reason abandonment_ceiling', async () => {
    const c = await campaign();
    expect(await agencyCampaignRepository.pauseForAbandonment(c.id, 7.5)).toMatchObject({ status: 'paused', pause_reason: 'abandonment_ceiling' });
    const written = await runs();
    expect(written).toEqual([pendingRun('campaign.paused', 'on_paused', c, 'abandonment_ceiling')]);
    expect(ms(written[0]!.transition_at)).toBe(ms((await row(c.id)).paused_at));
    expect(renderedFor('campaign.paused')).toEqual([expect.objectContaining({ action: expect.objectContaining({ variables: expect.objectContaining({ why: 'abandonment_ceiling' }) }) })]);
  });

  it.each(['carrier_auth', 'carrier_account_unavailable', 'carrier_refusing_calls'] as const)('the carrier account\'s pause (%s): its reason the row\'s', async (reason) => {
    const c = await campaign();
    expect(await agencyCampaignRepository.pauseForCarrierAccount(c.id, reason)).toMatchObject({ status: 'paused', pause_reason: reason });
    expect(await runs()).toEqual([pendingRun('campaign.paused', 'on_paused', c, reason)]);
    expect(renderedFor('campaign.paused')).toEqual([expect.objectContaining({ action: expect.objectContaining({ variables: expect.objectContaining({ why: reason }) }) })]);
  });

  it('a refused pause enqueues nothing: the wrong status, and the automatic pauses of a campaign not running', async () => {
    const c = await campaign({ status: 'paused' });
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toBeNull();
    expect(await agencyCampaignRepository.pauseForAbandonment(c.id, 9)).toBeNull();
    expect(await agencyCampaignRepository.pauseForCarrierAccount(c.id, 'carrier_auth')).toBeNull();
    expect(await runs()).toEqual([]);
  });

  it('a retried transition is one run: the same instant enqueued again is a duplicate, and the Pause again is refused', async () => {
    const c = await campaign();
    await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused');
    const after = await row(c.id);
    // The hook again for the same transition, by the row's Date and by its text: the de-dup key holds (MV31).
    expect(await enqueueRunsForTransition({ campaignId: c.id, status: 'paused', transitionAt: after.paused_at!, pauseReason: 'supervisor' }))
      .toEqual({ pending: 0, skipped: 0, duplicates: 1 });
    const { rows: [text] } = await q(`SELECT paused_at::text AS t FROM agency_campaigns WHERE id = $1`, [c.id]);
    expect(await enqueueRunsForTransition({ campaignId: c.id, status: 'paused', transitionAt: text.t as string, pauseReason: 'supervisor' }))
      .toEqual({ pending: 0, skipped: 0, duplicates: 1 });
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toBeNull();
    expect(await runs()).toHaveLength(1);
  });

  it('the de-dup holds on an instant with microseconds, as now() stamps it: its text and its Date are one key (MV31)', async () => {
    const c = await campaign();
    const text = '2026-11-30 10:00:00.123456+00';
    expect(await enqueueRunsForTransition({ campaignId: c.id, status: 'completed', transitionAt: text }))
      .toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    expect(await enqueueRunsForTransition({ campaignId: c.id, status: 'completed', transitionAt: new Date('2026-11-30T10:00:00.123Z') }))
      .toEqual({ pending: 0, skipped: 0, duplicates: 1 });
    expect(await runs()).toHaveLength(1);
  });

  it('pause → resume → pause is two runs, each keyed on its own pause', async () => {
    const c = await campaign();
    await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused');
    const first = (await row(c.id)).paused_at;
    await agencyCampaignRepository.transitionStatus(c.id, ['paused'], 'running');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await agencyCampaignRepository.pauseForAbandonment(c.id, 8);
    const second = (await row(c.id)).paused_at;
    const written = await runs();
    expect(written).toEqual([pendingRun('campaign.paused', 'on_paused', c, 'supervisor'), pendingRun('campaign.paused', 'on_paused', c, 'abandonment_ceiling')]);
    expect(written.map((r) => ms(r.transition_at))).toEqual([ms(first), ms(second)]);
    expect(ms(first)).not.toBe(ms(second));
    // The resume fired nothing.
    expect(renderedFor('campaign.paused')).toHaveLength(2);
    expect(rendered).toHaveLength(2);
  });
});

describe('campaign.stopped and campaign.completed (MV130, MV133)', () => {
  it('Stop: nothing at the press (stopping), one campaign.stopped run when the leader writes stopped, keyed on ended_at', async () => {
    const c = await campaign();
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'stopping')).toMatchObject({ status: 'stopping' });
    expect(await runs()).toEqual([]);
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped')).toMatchObject({ status: 'stopped' });
    const written = await runs();
    expect(written).toEqual([pendingRun('campaign.stopped', 'on_stopped', c)]);
    expect(ms(written[0]!.transition_at)).toBe(ms((await row(c.id)).ended_at));
    expect(renderedFor('campaign.stopped')).toEqual([{
      ok: true,
      action: { kind: 'run_automation', automationId: 'auto_1', eventName: 'campaign.stopped', variables: { name: c.name, status: 'stopped' } },
    }]);
    // A second `stopped` is refused (stopping is left once): still one run.
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped')).toBeNull();
    expect(await runs()).toHaveLength(1);
  });

  it('completion: one campaign.completed run, keyed on ended_at; a start fires nothing', async () => {
    const c = await campaign({ status: 'draft' });
    await agencyCampaignRepository.transitionStatus(c.id, ['draft'], 'running');
    expect(await runs()).toEqual([]);
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'completed')).toMatchObject({ status: 'completed' });
    const written = await runs();
    expect(written).toEqual([pendingRun('campaign.completed', 'on_completed', c)]);
    expect(ms(written[0]!.transition_at)).toBe(ms((await row(c.id)).ended_at));
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'completed')).toBeNull();
    expect(await runs()).toHaveLength(1);
  });

  it('a stopped campaign\'s own run is left by the Stop\'s cancel and passes the send\'s Stop check (MV134)', async () => {
    const c = await campaign();
    await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'stopping');
    await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped');
    const [own] = await runs();
    // Written `pending` with `run_automation` live (MV117): waiting to be sent.
    expect(own).toEqual(pendingRun('campaign.stopped', 'on_stopped', c));
    expect(await cancelWaitingRunsForCampaign(getTestPool(), c.id)).toBe(0);
    expect((await actionRunRepository.findById(own!.id))!.status).toBe('pending');
    const [claimed] = await actionRunRepository.claimDue(25, 120_000);
    expect(claimed!.id).toBe(own!.id);
    expect(await createActionRunSendSafety().beforeSend(claimed!, new Date())).toEqual({ kind: 'clear' });
  });

  it('a campaign.paused run still waiting is left by the Stop, at the press and at stopped (MV134)', async () => {
    const c = await campaign();
    await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused');
    const [paused] = await runs();
    expect(paused!.status).toBe('pending');
    await agencyCampaignRepository.transitionStatus(c.id, ['paused'], 'stopping');
    await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped');
    expect((await actionRunRepository.findById(paused!.id))!.status).toBe('pending');
  });
});

describe('the gate, the flag and the savepoint (MV130, MV47)', () => {
  it('no rule on the trigger: no flag read, the change as before', async () => {
    const c = await campaign({ rules: [rule('campaign.completed')] });
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled');
    try {
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toMatchObject({ status: 'paused' });
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['paused'], 'stopping')).toMatchObject({ status: 'stopping' });
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped')).toMatchObject({ status: 'stopped' });
      expect(spy.mock.calls.filter(([flag]) => flag === FLAGS.agency_automations_enabled)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([]);
  });

  it('a rule switched off is no rule: no flag read', async () => {
    const c = await campaign({ rules: [{ ...rule('campaign.paused'), enabled: false }] });
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled');
    try {
      await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused');
      expect(spy.mock.calls.filter(([flag]) => flag === FLAGS.agency_automations_enabled)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([]);
  });

  it('the flag off: the change, no run', async () => {
    const c = await campaign({ flag: false });
    expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(await runs()).toEqual([]);
  });

  it('a flag read that throws enqueues anyway (fail open)', async () => {
    const c = await campaign();
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled').mockRejectedValueOnce(new Error('flags down'));
    try {
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'completed')).toMatchObject({ status: 'completed' });
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([pendingRun('campaign.completed', 'on_completed', c)]);
  });

  it('the read of the rules before the change failing enqueues anyway (fail open): the change and its run', async () => {
    const c = await campaign();
    const pool = getTestPool();
    const real = pool.query.bind(pool);
    const spy = vi.spyOn(pool, 'query').mockImplementation(((text: unknown, values?: unknown) =>
      (typeof text === 'string' && text.includes('automation_rules') && text.includes('FROM agency_campaigns WHERE id = $1') && !text.includes('::uuid') && !text.includes('UPDATE')
        ? Promise.reject(new Error('read failed'))
        : real(text as string, values as unknown[]))) as typeof pool.query);
    try {
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toMatchObject({ status: 'paused' });
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([pendingRun('campaign.paused', 'on_paused', c, 'supervisor')]);
  });

  it('an enqueue that throws is rolled back to its savepoint: the transition commits, no run', async () => {
    const c = await campaign();
    // A real Postgres error on the transaction: without the savepoint it would abort the change too.
    const spy = vi.spyOn(actionRunRepository, 'insertMany').mockImplementationOnce(async (_runs, opts) => {
      await opts!.client!.query('SELECT 1 / 0');
      return [];
    });
    try {
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).toMatchObject({ status: 'paused' });
    } finally {
      spy.mockRestore();
    }
    expect((await row(c.id)).status).toBe('paused');
    expect(await runs()).toEqual([]);
    expect(hookFailures).toEqual(['campaign_paused']);
  });

  it('a stop whose enqueue throws still cancels the waiting call runs and commits', async () => {
    const c = await campaign();
    await agencyCampaignRepository.transitionStatus(c.id, ['running'], 'stopping');
    const [call] = await actionRunRepository.insertMany([{
      tenant_id: c.tenantId, account_id: (await q(`SELECT account_id::text AS a FROM agency_campaigns WHERE id = $1`, [c.id])).rows[0].a,
      campaign_id: c.id, attempt_id: '00000000-0000-4000-8000-000000000001', transition_at: null,
      rule: rule('campaign.paused'), trigger: 'call.dispositioned', call_type: 'campaign', action_kind: 'run_automation',
      payload: { kind: 'run_automation' }, status: 'pending',
    }]);
    const spy = vi.spyOn(actionRunRepository, 'insertMany').mockImplementationOnce(async (_runs, opts) => {
      await opts!.client!.query('SELECT 1 / 0');
      return [];
    });
    try {
      expect(await agencyCampaignRepository.transitionStatus(c.id, ['stopping'], 'stopped')).toMatchObject({ status: 'stopped' });
    } finally {
      spy.mockRestore();
    }
    expect((await actionRunRepository.findById(call!.id))!.status).toBe('cancelled');
    expect((await runs()).filter((r) => r.trigger === 'campaign.stopped')).toEqual([]);
    expect(hookFailures).toEqual(['campaign_stopped']);
  });

  it('a transition whose transaction fails at COMMIT, after the hook, leaves neither the change nor a run', async () => {
    const c = await campaign({ name: 'fail-at-commit' });
    await q(`CREATE OR REPLACE FUNCTION test_fail_campaign_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'failed at commit (test)'; END $$`);
    await q(`DROP TRIGGER IF EXISTS test_fail_campaign_commit ON agency_campaigns`);
    await q(`CREATE CONSTRAINT TRIGGER test_fail_campaign_commit AFTER UPDATE ON agency_campaigns
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.name = 'fail-at-commit') EXECUTE FUNCTION test_fail_campaign_commit()`);
    try {
      await expect(agencyCampaignRepository.transitionStatus(c.id, ['running'], 'paused')).rejects.toThrow(/failed at commit/);
    } finally {
      await q(`DROP TRIGGER IF EXISTS test_fail_campaign_commit ON agency_campaigns`);
    }
    // The hook ran inside the transaction (it rendered), and its run went with the change.
    expect(renderedFor('campaign.paused')).toHaveLength(1);
    expect((await row(c.id)).status).toBe('running');
    expect(await runs()).toEqual([]);
  });
});
