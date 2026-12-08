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
  const base = { ringing: 10, cancellable: 10, ratio: 2, freeAgents: 1, cancelsRinging: true, now: 1_000 };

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

  it('dials still being placed count towards the excess but are not cancelled; the clock runs on until the rest is placed (PR21)', () => {
    // 3 being placed and 1 placed, allowed FLOOR(1 × (1 + 1)) = 2, excess 2.
    const held = { ringing: 4, cancellable: 1, ratio: 1, freeAgents: 1, cancelsRinging: true };
    const over = 1_000 + SURPLUS_CANCEL_HOLD_MS;
    // Only the placed one can go; the excess has lasted the hold, so its clock is kept.
    expect(surplusToCancel({ ...held, excessSince: 1_000, now: over })).toEqual({ cancel: 1, excessSince: 1_000 });
    // Next tick: the cancelled one is no longer counted, the 3 are placed and 1 still over: it goes
    // at once, not after another full hold, and the excess cancelled in full restarts the clock.
    expect(surplusToCancel({ ...held, ringing: 3, cancellable: 3, excessSince: 1_000, now: over + 100 }))
      .toEqual({ cancel: 1, excessSince: null });
    // Nothing placed yet: nothing is cancelled, and the clock is kept.
    expect(surplusToCancel({ ...held, cancellable: 0, excessSince: 1_000, now: over })).toEqual({ cancel: 0, excessSince: 1_000 });
    // A fresh excess still waits the hold, however much of it is placed.
    expect(surplusToCancel({ ...held, cancellable: 4, excessSince: null, now: over })).toEqual({ cancel: 0, excessSince: over });
    // Back within the allowance before the rest is placed: the kept clock goes.
    expect(surplusToCancel({ ...held, ringing: 2, cancellable: 0, excessSince: 1_000, now: over + 100 }))
      .toEqual({ cancel: 0, excessSince: null });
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

  it('a campaign forgotten stops reporting at once, not at the next cadence', async () => {
    const set = vi.spyOn(metrics, 'setAgencyPredictivePacing');
    const s = new PredictivePacingState({ now: () => clock, counts: async () => new Map(), takeWaiting: () => 0 });
    s.track(row);
    s.track({ ...(row as object), id: 'c2' } as never);
    clock = 15_000;
    await s.cadence();
    expect((set.mock.lastCall![0] as ReadonlyArray<{ campaign_id: string }>).map((x) => x.campaign_id).sort()).toEqual(['c1', 'c2']);
    set.mockClear();
    s.forget('c1');
    expect(set).toHaveBeenCalledTimes(1);
    expect((set.mock.lastCall![0] as ReadonlyArray<{ campaign_id: string }>).map((x) => x.campaign_id)).toEqual(['c2']);
    // Forgetting one not tracked publishes nothing.
    s.forget('c1');
    expect(set).toHaveBeenCalledTimes(1);
    set.mockRestore();
  });

  it('ratioNow: the published ratio of a campaign it tracks (1 on a 1:1 path), null for one it does not (PR18)', async () => {
    const s = new PredictivePacingState({ now: () => clock, counts: async () => new Map(), takeWaiting: () => 0 });
    expect(s.ratioNow('c1')).toBeNull();
    s.track(row);
    expect(s.ratioNow('c1')).toBe(1);
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 15_000;
    await s.cadence();
    expect(s.ratioNow('c1')).toBe(1.1);
    expect(s.ratioNow('c1')).toBe(s.samples()[0]!.ratio);
    s.observe('c1', { oneToOne: 'media_workers', freeAgents: 2, agents: 5 });
    expect(s.ratioNow('c1')).toBe(1);
    s.forget('c1');
    expect(s.ratioNow('c1')).toBeNull();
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

describe('PredictivePacingState: short fallbacks and a new campaign\'s first check (final review)', () => {
  const row = (id: string) => ({
    id, tenant_id: 't1', default_timezone: null,
    predictive_ceiling: 2, predictive_target_abandoned_pct: 2, predictive_min_agents: 3,
  } as never);
  const quiet = async () => new Map<string, never>();

  it('a 1:1 spell shorter than the cadence still restarts the climb from 1 (PR10, PR20)', async () => {
    let clock = 0;
    const s = new PredictivePacingState({ now: () => clock, counts: quiet, takeWaiting: () => 0 });
    s.track(row('c1'));
    for (let i = 1; i <= 10; i++) {
      s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
      clock = i * 15_000;
      await s.cadence();
    }
    expect(s.ratio('c1', 5)).toBe(2);
    // Between two adjustments: one tick under the minimum, then back above it.
    s.observe('c1', { oneToOne: 'agents_below_minimum', freeAgents: 2, agents: 2 });
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock += 15_000;
    await s.cadence();
    expect(s.ratio('c1', 5)).toBe(1);
  });

  it('holdReasonNow: the day over its target, then a burst until the next check, then nothing; null untracked', async () => {
    let clock = 0;
    let minute = { today: { answered: 100, abandoned: 5 }, lastMinute: { answered: 2, abandoned: 0 } };
    const s = new PredictivePacingState({ now: () => clock, counts: async () => new Map([['c1', minute]]), takeWaiting: () => 0 });
    expect(s.holdReasonNow('c1')).toBeNull();
    s.track(row('c1'));
    expect(s.holdReasonNow('c1')).toBeNull();
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    await s.cadence();
    // 5% of 100 answered today, over the 2% target: held at 1:1 by the day's rule.
    expect(s.holdReasonNow('c1')).toBe('day_over_target');
    // Back under the target, and more than half of 30 answers in the last minute abandoned.
    minute = { today: { answered: 1000, abandoned: 16 }, lastMinute: { answered: 30, abandoned: 16 } };
    clock = 60_000;
    await s.cadence();
    expect(s.holdReasonNow('c1')).toBe('burst');
    // The 15 s rule runs in between: still the burst until the minute is judged again.
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 75_000;
    await s.cadence();
    expect(s.holdReasonNow('c1')).toBe('burst');
    // Counts unreadable judge nothing: the reading stands.
    minute = { today: { answered: Number.NaN, abandoned: 0 }, lastMinute: { answered: 0, abandoned: 0 } };
    clock = 120_000;
    await s.cadence();
    expect(s.holdReasonNow('c1')).toBe('burst');
    minute = { today: { answered: 1000, abandoned: 16 }, lastMinute: { answered: 30, abandoned: 1 } };
    clock = 180_000;
    await s.cadence();
    expect(s.holdReasonNow('c1')).toBeNull();
    s.forget('c1');
    expect(s.holdReasonNow('c1')).toBeNull();
  });

  it('judges a campaign tracked since the last check at its first cadence, not a minute later', async () => {
    let clock = 0;
    const counts = vi.fn(async (asked: ReadonlyArray<{ id: string }>) => new Map(asked.map((c) => [c.id, {
      today: { answered: 100, abandoned: 5 }, lastMinute: { answered: 2, abandoned: 0 },
    }])));
    const s = new PredictivePacingState({ now: () => clock, counts, takeWaiting: () => 0 });
    s.track(row('c1'));
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 15_000;
    await s.cadence();
    expect(counts).toHaveBeenCalledTimes(1);
    // A second campaign starts 15 s into the minute, on a day already over its target.
    s.track(row('c2'));
    s.observe('c2', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 30_000;
    await s.cadence();
    expect(counts).toHaveBeenCalledTimes(2);
    expect(counts).toHaveBeenLastCalledWith([{ id: 'c2', timezone: null }]);
    expect(s.brakeOf('c2')).toMatchObject({ heldAtOne: true });
    // The first campaign is not judged twice in one minute.
    s.observe('c1', { oneToOne: null, freeAgents: 2, agents: 5 });
    s.observe('c2', { oneToOne: null, freeAgents: 2, agents: 5 });
    clock = 45_000;
    await s.cadence();
    expect(counts).toHaveBeenCalledTimes(2);
  });
});

describe('the day rate published for the near-target alert', () => {
  it('is absent under 50 answered today, as the brake gates its day rule (PD8)', async () => {
    const set = vi.spyOn(metrics, 'setAgencyPredictivePacing');
    let answered = 3;
    const counts = vi.fn(async () => new Map([['c1', { today: { answered, abandoned: 1 }, lastMinute: { answered: 1, abandoned: 0 } }]]));
    let clock = 0;
    const s = new PredictivePacingState({ now: () => clock, counts, takeWaiting: () => 0 });
    s.track({ id: 'c1', tenant_id: 't1', default_timezone: null, predictive_ceiling: 2, predictive_target_abandoned_pct: 2, predictive_min_agents: 1 } as never);
    s.observe('c1', { oneToOne: null, freeAgents: 1, agents: 2 });
    clock = 15_000;
    await s.cadence();
    expect(set).toHaveBeenLastCalledWith([expect.objectContaining({ dayAbandonedPct: null })]);
    answered = 50;
    s.observe('c1', { oneToOne: null, freeAgents: 1, agents: 2 });
    clock = 15_000 + 60_000;
    await s.cadence();
    expect(set).toHaveBeenLastCalledWith([expect.objectContaining({ dayAbandonedPct: 2 })]);
  });
});
