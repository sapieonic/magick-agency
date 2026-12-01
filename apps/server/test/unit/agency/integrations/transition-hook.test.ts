import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * `transition-hook.ts`'s enqueue half over doubles (docs/integrations.md MV130, MV131): a row the
 * status change wrote with no instant writes nothing, touches no transaction and is counted as a
 * hook failure on its site. The savepoint's failure is pinned on real Postgres
 * (`test/integration/agency/automation-transition-hooks.test.ts`).
 */

const { hookFailures, enqueue } = vi.hoisted(() => ({ hookFailures: [] as string[], enqueue: vi.fn() }));
vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@magick-agency/observability/metrics/agency', () => ({
  trackActionRunHookFailure: (site: string) => { hookFailures.push(site); },
}));
vi.mock('../../../../src/agency/integrations/action-run-enqueue.js', () => ({
  enqueueRunsForTransition: enqueue,
  underSavepoint: async (_client: unknown, _name: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../../../../src/agency/integrations/outcome-hook.js', () => ({ readAutomationGate: vi.fn(async () => true) }));

const { campaignTransitionHook, enqueueTransitionRuns, transitionInstantOf } = await import('../../../../src/agency/integrations/transition-hook.js');

beforeEach(() => {
  hookFailures.length = 0;
  enqueue.mockReset();
  enqueue.mockResolvedValue({ pending: 1, skipped: 0, duplicates: 0 });
});

describe('enqueueTransitionRuns: a row with no instant (MV131)', () => {
  it.each([
    ['paused', 'campaign_paused', { id: 'c1', paused_at: null, ended_at: '2026-11-30T10:00:00Z' }],
    ['stopped', 'campaign_stopped', { id: 'c1', paused_at: '2026-11-30T10:00:00Z', ended_at: null }],
    ['completed', 'campaign_completed', { id: 'c1' }],
  ] as const)('%s with no instant: null, no statement, no enqueue, counted on %s', async (status, site, row) => {
    const client = { query: vi.fn() };
    expect(transitionInstantOf(row, status)).toBeNull();
    expect(await enqueueTransitionRuns(client, row, status)).toBeNull();
    expect(client.query).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(hookFailures).toEqual([site]);
  });

  it('a row with its instant enqueues with it and the pause reason, and counts nothing', async () => {
    const client = { query: vi.fn() };
    const row = { id: 'c1', paused_at: '2026-11-30T10:00:00Z', pause_reason: 'supervisor' };
    expect(await enqueueTransitionRuns(client, row, 'paused')).toEqual({ pending: 1, skipped: 0, duplicates: 0 });
    expect(enqueue).toHaveBeenCalledWith(
      { campaignId: 'c1', status: 'paused', transitionAt: '2026-11-30T10:00:00Z', pauseReason: 'supervisor' },
      { client },
    );
    expect(hookFailures).toEqual([]);
  });

  it('the row the change wrote carries the campaign: its facts go to the enqueue, which then reads nothing again (E2)', async () => {
    const client = { query: vi.fn() };
    const rules = [{ id: 'r1' }];
    const row = { id: 'c1', ended_at: '2026-11-30T10:00:00Z', tenant_id: 't1', account_id: 'a1', name: 'Collections', automation_rules: rules };
    await enqueueTransitionRuns(client, row, 'completed');
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ campaignId: 'c1', status: 'completed' }), {
      client, facts: { campaign_id: 'c1', tenant_id: 't1', account_id: 'a1', campaign_name: 'Collections', automation_rules: rules },
    });
    // A row without its account (never, for a live campaign) leaves the read to the enqueue.
    enqueue.mockClear();
    await enqueueTransitionRuns(client, { ...row, account_id: null }, 'completed');
    expect(enqueue.mock.calls[0]![1]).toEqual({ client, facts: undefined });
  });

  it('an enqueue that throws: null, counted on its site', async () => {
    enqueue.mockRejectedValueOnce(new Error('boom'));
    expect(await enqueueTransitionRuns({ query: vi.fn() }, { id: 'c1', ended_at: '2026-11-30T10:00:00Z' }, 'completed')).toBeNull();
    expect(hookFailures).toEqual(['campaign_completed']);
  });
});

describe('campaignTransitionHook: what the repository asks at a status change (MV130)', () => {
  it('fires on paused, stopped and completed only', () => {
    expect(['paused', 'stopped', 'completed', 'stopping', 'running', 'draft'].map((t) => campaignTransitionHook.fires(t)))
      .toEqual([true, true, true, false, false, false]);
  });

  it('the rules read failing: the gate says yes (fail open); no rule that may fire: no', async () => {
    expect(await campaignTransitionHook.gate('c1', 'paused', undefined, new Error('read failed'))).toBe(true);
    expect(await campaignTransitionHook.gate('c1', 'paused', { tenant_id: 't1', account_id: 'a1', automation_rules: [] }, undefined)).toBe(false);
    expect(await campaignTransitionHook.gate('c1', 'paused', undefined, undefined)).toBe(false);
  });

  it('a gate that threw is counted on the transition\'s site', () => {
    campaignTransitionHook.failed(new Error('x'), 'c1', 'stopped');
    expect(hookFailures).toEqual(['campaign_stopped']);
  });
});
