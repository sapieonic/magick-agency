import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The campaign repository's status change when the automation hook's module cannot be loaded
 * (docs/integrations.md MV130 amended): the lazy import rejecting never refuses the change. It is
 * logged, counted on `agency_action_run_hook_failures_total{site}` with the transition's site, and
 * the change is the one statement it would be with no hook. Both the gate's path (the rules read
 * found a rule that may fire) and its fail-open path (the rules read failed) load the module.
 */

const { pool, hookFailures, errors } = vi.hoisted(() => ({
  pool: { query: vi.fn(), connect: vi.fn() },
  hookFailures: [] as string[],
  errors: [] as unknown[],
}));
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: (o: unknown) => { errors.push(o); }, debug: vi.fn() }),
}));
vi.mock('@magick-agency/observability/metrics/agency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability/metrics/agency')>()),
  trackActionRunHookFailure: (site: string) => { hookFailures.push(site); },
}));
vi.mock('../../../../src/config/index.js', () => ({ config: { redis: { keyPrefix: '' }, telephony: {} } }));
vi.mock('@magick-agency/db', () => ({ getPool: () => pool }));
vi.mock('../../../../src/agency/pacing/invalidation-bus.js', () => ({ publishPacingInvalidation: vi.fn() }));
// The module the repository imports lazily: loading it rejects.
vi.mock('../../../../src/agency/integrations/transition-hook.js', () => {
  throw new Error('module failed to load (test)');
});

const { AgencyCampaignRepository } = await import('../../../../src/db/repositories/agency.repository.js');

const PAUSED_RULE = { id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.paused' }, action: { kind: 'run_automation', automation_id: 'a1', variables: {} } };
const COMPLETED_RULE = { ...PAUSED_RULE, trigger: { kind: 'campaign.completed' } };
const MOVED = { id: 'camp-1', status: 'paused', pause_reason: 'supervisor', paused_at: new Date() };

const updates = () => pool.query.mock.calls.filter(([text]) => String(text).includes('UPDATE agency_campaigns'));
const isGateRead = (text: unknown) => String(text).includes('SELECT tenant_id::text AS tenant_id');

function answer(rules: unknown[], moved: Record<string, unknown>) {
  pool.query.mockImplementation(async (text: string) => (isGateRead(text)
    ? { rows: [{ tenant_id: 't1', account_id: 'a1', automation_rules: rules }] }
    : { rows: [moved] }));
}

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  hookFailures.length = 0;
  errors.length = 0;
});

describe('a hook module that cannot be loaded never refuses the status change (MV130)', () => {
  it("the gate's rules read found a rule that may fire: the pause lands, logged and counted on campaign_paused", async () => {
    answer([PAUSED_RULE], MOVED);
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(updates()).toHaveLength(1);
    expect(pool.connect).not.toHaveBeenCalled();
    expect(hookFailures).toEqual(['campaign_paused']);
    expect(errors).toHaveLength(1);
  });

  it("the gate's rules read failed (fail open): the completion lands, counted on campaign_completed", async () => {
    pool.query.mockImplementation(async (text: string) => {
      if (isGateRead(text)) throw new Error('read failed');
      return { rows: [{ ...MOVED, status: 'completed', ended_at: new Date() }] };
    });
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'completed')).toMatchObject({ status: 'completed' });
    expect(updates()).toHaveLength(1);
    expect(hookFailures).toEqual(['campaign_completed']);
  });

  it("the guardrail's automatic pause lands too", async () => {
    answer([PAUSED_RULE], { ...MOVED, pause_reason: 'abandonment_ceiling' });
    expect(await new AgencyCampaignRepository().pauseForAbandonment('camp-1', 7.5)).toMatchObject({ status: 'paused' });
    expect(hookFailures).toEqual(['campaign_paused']);
  });

  it('a campaign with no rule on the trigger never loads the module: nothing counted', async () => {
    answer([COMPLETED_RULE], MOVED);
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(hookFailures).toEqual([]);
    expect(errors).toEqual([]);
  });
});
