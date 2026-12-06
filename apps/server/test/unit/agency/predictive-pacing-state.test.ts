// The brake's live half (`pacing/predictive-pacing-state.ts`): the surplus rule, the surplus count
// and what the cadence publishes. The engine's own suite drives it through ticks
// (`pacing-engine-predictive.test.ts`); this one holds the pure rules on their edges.
import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import {
  PredictivePacingState,
  SURPLUS_CANCEL_HOLD_MS,
  brakeSettingsOf,
  surplusPlaced,
  surplusToCancel,
} from '../../../src/agency/pacing/predictive-pacing-state.js';
import * as metrics from '@magick-agency/observability/metrics/agency';

describe('surplusToCancel', () => {
  const base = { ringing: 10, ratio: 2, freeAgents: 1, cancelsRinging: true, now: 1_000 };

  it('never cancels on a carrier that cannot cancel a ringing call', () => {
    expect(surplusToCancel({ ...base, excessSince: 0, now: 1_000_000 })).toEqual({ cancel: 4 + 2, excessSince: null });
    expect(surplusToCancel({ ...base, cancelsRinging: false, excessSince: 0, now: 1_000_000 })).toEqual({ cancel: 0, excessSince: null });
  });

  it('starts the hold clock, then cancels everything over FLOOR(ratio × (free + 1)) once it has lasted', () => {
    const first = surplusToCancel({ ...base, excessSince: null });
    expect(first).toEqual({ cancel: 0, excessSince: 1_000 });
    expect(surplusToCancel({ ...base, excessSince: 1_000, now: 1_000 + SURPLUS_CANCEL_HOLD_MS - 1 })).toEqual({ cancel: 0, excessSince: 1_000 });
    // allowed = FLOOR(2 × 2) = 4; 10 ringing → 6.
    expect(surplusToCancel({ ...base, excessSince: 1_000, now: 1_000 + SURPLUS_CANCEL_HOLD_MS })).toEqual({ cancel: 6, excessSince: null });
  });

  it('one agent\'s worth of slack: at or under the allowance resets the clock', () => {
    expect(surplusToCancel({ ...base, ringing: 4, excessSince: 1 })).toEqual({ cancel: 0, excessSince: null });
    expect(surplusToCancel({ ...base, ringing: 3, ratio: 1.5, freeAgents: 1, excessSince: null })).toEqual({ cancel: 0, excessSince: null });
    expect(surplusToCancel({ ...base, ringing: 2, ratio: 1, freeAgents: 0, excessSince: null }).excessSince).toBe(1_000);
  });
});

describe('surplusPlaced', () => {
  it('counts the dials that took the calls in flight above the free agents, once each', () => {
    expect(surplusPlaced(0, 4, 4)).toBe(0);
    expect(surplusPlaced(0, 8, 4)).toBe(4);
    expect(surplusPlaced(3, 5, 4)).toBe(4);
    expect(surplusPlaced(6, 2, 4)).toBe(2);
    expect(surplusPlaced(0, 0, 4)).toBe(0);
  });
});

describe('PredictivePacingState', () => {
  const row = {
    id: 'c1', tenant_id: 't1', default_timezone: 'Asia/Kolkata',
    predictive_ceiling: 2, predictive_target_abandoned_pct: 1.5, predictive_min_agents: 3,
  } as never;
  let clock = 0;
  beforeEach(() => { clock = 0; });

  it('reads its settings from the campaign\'s columns, strings included', () => {
    expect(brakeSettingsOf({ predictive_ceiling: '2.5' as never, predictive_target_abandoned_pct: 1, predictive_min_agents: 7 }))
      .toMatchObject({ ceiling: 2.5, targetAbandonedPct: 1, minimumAgents: 7 });
  });

  it('publishes ratio, reason, the day\'s rate and the target on the cadence', async () => {
    const set = vi.spyOn(metrics, 'setAgencyPredictivePacing');
    const counts = vi.fn(async () => new Map([['c1', { today: { answered: 80, abandoned: 1 }, lastMinute: { answered: 1, abandoned: 0 } }]]));
    const s = new PredictivePacingState({ now: () => clock, counts, takeWaiting: () => 0 });
    s.track(row);
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 15_000;
    await s.cadence();
    expect(counts).toHaveBeenCalledWith([{ id: 'c1', timezone: 'Asia/Kolkata' }]);
    expect(set).toHaveBeenLastCalledWith([{
      tenant_id: 't1', campaign_id: 'c1', ratio: 1.1, oneToOneReason: null, dayAbandonedPct: 1.25, targetAbandonedPct: 1.5,
    }]);
    s.observe('c1', { oneToOne: 'flag_off', freeAgents: 2, agents: 5 });
    clock = 30_000;
    await s.cadence();
    // The minute check is not due again; a PD10 path is published at 1 with its reason.
    expect(counts).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenLastCalledWith([expect.objectContaining({ ratio: 1, oneToOneReason: 'flag_off' })]);
    expect(s.brakeOf('c1')!.ratio).toBe(1);
    set.mockRestore();
  });

  it('does not adjust a campaign no tick observed since the last adjustment', async () => {
    const takeWaiting = vi.fn(() => 0);
    const s = new PredictivePacingState({ now: () => clock, counts: async () => new Map(), takeWaiting });
    s.track(row);
    await s.cadence();
    expect(takeWaiting).not.toHaveBeenCalled();
    expect(s.brakeOf('c1')!.ratio).toBe(1);
  });
});
