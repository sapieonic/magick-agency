import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The campaign repository's hook slot at a status change (docs/integrations.md MV130): the hook
 * registered at boot is asked; a gate that throws never refuses the change (the hook's `failed`
 * logs and counts it, and the change is the one statement it would be with no hook); an unset slot
 * is no hook at all (no rules read); a status that fires no trigger reads nothing; a gate that says
 * no leaves the change on the pool, with no transaction.
 */

const { pool } = vi.hoisted(() => ({ pool: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../src/config/index.js', () => ({ config: { redis: { keyPrefix: '' }, telephony: {} } }));
vi.mock('@magick-agency/db', () => ({ getPool: () => pool }));
vi.mock('../../../../src/agency/pacing/invalidation-bus.js', () => ({ publishPacingInvalidation: vi.fn() }));

const { AgencyCampaignRepository } = await import('../../../../src/db/repositories/agency.repository.js');
const { setCampaignTransitionHook } = await import('../../../../src/db/repositories/agency/campaign.repository.js');
type Hook = import('../../../../src/db/repositories/agency/campaign.repository.js').CampaignTransitionHook;

const RULES = [{ id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.paused' }, action: { kind: 'run_automation', automation_id: 'a1', variables: {} } }];
const MOVED = { id: 'camp-1', status: 'paused', pause_reason: 'supervisor', paused_at: new Date() };

const updates = () => pool.query.mock.calls.filter(([text]) => String(text).includes('UPDATE agency_campaigns'));
const isGateRead = (text: unknown) => String(text).includes('SELECT tenant_id::text AS tenant_id');
const gateReads = () => pool.query.mock.calls.filter(([text]) => isGateRead(text));

function hook(over: Partial<Hook> = {}): Hook & { [K in keyof Hook]: ReturnType<typeof vi.fn> } {
  return {
    fires: vi.fn((to: string) => to === 'paused' || to === 'stopped' || to === 'completed'),
    gate: vi.fn(async () => true),
    enqueue: vi.fn(async () => null),
    failed: vi.fn(),
    ...over,
  } as never;
}

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  pool.query.mockImplementation(async (text: string) => (isGateRead(text)
    ? { rows: [{ tenant_id: 't1', account_id: 'a1', automation_rules: RULES }] }
    : { rows: [MOVED] }));
  pool.connect.mockResolvedValue({
    query: async (sql: string, params?: unknown[]) => (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) ? { rows: [] } : pool.query(sql, params)),
    release: vi.fn(),
  });
});
afterEach(() => setCampaignTransitionHook(null));

describe('the hook slot at a campaign status change (MV130)', () => {
  it('a gate that throws never refuses the change: the hook is told, and the change lands on the pool', async () => {
    const h = hook({ gate: vi.fn(async () => { throw new Error('gate broke (test)'); }) });
    setCampaignTransitionHook(h);
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(updates()).toHaveLength(1);
    expect(pool.connect).not.toHaveBeenCalled();
    expect(h.failed).toHaveBeenCalledWith(expect.any(Error), 'camp-1', 'paused');
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('the guardrail\'s automatic pause lands too when the gate throws', async () => {
    const h = hook({ gate: vi.fn(async () => { throw new Error('gate broke (test)'); }) });
    setCampaignTransitionHook(h);
    expect(await new AgencyCampaignRepository().pauseForAbandonment('camp-1', 7.5)).toMatchObject({ status: 'paused' });
    expect(h.failed).toHaveBeenCalledTimes(1);
  });

  it('the rules read failing is handed to the gate (fail open), and its yes runs the enqueue on the transaction', async () => {
    const h = hook();
    setCampaignTransitionHook(h);
    pool.query.mockImplementation(async (text: string) => {
      if (isGateRead(text)) throw new Error('read failed');
      return { rows: [{ ...MOVED, status: 'completed', ended_at: new Date() }] };
    });
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'completed')).toMatchObject({ status: 'completed' });
    expect(h.gate).toHaveBeenCalledWith('camp-1', 'completed', undefined, expect.any(Error));
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'camp-1' }), 'completed');
  });

  it('a gate that says no: no transaction, the change the one statement on the pool', async () => {
    const h = hook({ gate: vi.fn(async () => false) });
    setCampaignTransitionHook(h);
    await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'paused');
    expect(h.gate).toHaveBeenCalledWith('camp-1', 'paused', { tenant_id: 't1', account_id: 'a1', automation_rules: RULES }, undefined);
    expect(pool.connect).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('a status that fires no trigger reads nothing and asks nothing', async () => {
    const h = hook();
    setCampaignTransitionHook(h);
    await new AgencyCampaignRepository().transitionStatus('camp-1', ['paused'], 'running');
    expect(gateReads()).toHaveLength(0);
    expect(h.gate).not.toHaveBeenCalled();
  });

  it('an unset slot is no hook: no rules read, no transaction', async () => {
    expect(await new AgencyCampaignRepository().transitionStatus('camp-1', ['running'], 'paused')).toMatchObject({ status: 'paused' });
    expect(gateReads()).toHaveLength(0);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
