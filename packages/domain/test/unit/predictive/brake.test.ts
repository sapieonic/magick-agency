import { describe, expect, it } from 'vitest';
import {
  adjustBrake,
  brakeRatio,
  brakeSettings,
  checkBrake,
  DEFAULT_BRAKE_SETTINGS,
  initialBrakeState,
  MIN_BRAKE_STEP,
  type BrakeObservation,
  type BrakeState,
} from '../../../src/predictive/brake';

/*
 * The brake's rules one by one (docs/predictive.md PD8, PD9, §5). The seeded property tests that
 * hold them over random sequences are in `brake-properties.test.ts`.
 */
const S = brakeSettings();
const AGENTS = 20;

function obs(atMs: number, freeAgents: number, waiting: number, agents = AGENTS): BrakeObservation {
  return { atMs, freeAgents, waiting, agents };
}

/** Run `n` adjustments 15 s apart from `start`, all with the same counts. */
function adjustN(state: BrakeState, n: number, free: number, waiting: number, start = 15_000, agents = AGENTS): BrakeState {
  let s = state;
  for (let i = 0; i < n; i++) s = adjustBrake(s, obs(start + i * 15_000, free, waiting, agents), S);
  return s;
}

function at(ratio: number, heldAtOne = false): BrakeState {
  return { ...initialBrakeState(), ratio, heldAtOne };
}

describe('brake settings (§5)', () => {
  it('defaults: ceiling 2.0, target 2%, 10 agents, 15 s, 60 s, 50 answered, 20 in a burst, steps 0.1 up and 0.2 down', () => {
    expect(S).toEqual(DEFAULT_BRAKE_SETTINGS);
    expect(S).toMatchObject({
      ceiling: 2,
      targetAbandonedPct: 2,
      minimumAgents: 10,
      adjustIntervalMs: 15_000,
      smoothingWindowMs: 60_000,
      enforceFromAnswered: 50,
      burstMinAnswered: 20,
      stepUp: 0.1,
      stepDown: 0.2,
    });
  });

  it.each([
    [5, 3],
    [3, 3],
    [0.5, 1],
    [1, 1],
    [1.7, 1.7],
    [Number.NaN, 2],
  ])('a ceiling of %d is read as %d (allowed 1.0–3.0)', (given, read) => {
    expect(brakeSettings({ ceiling: given }).ceiling).toBe(read);
  });
});

describe('the 15 s adjustment (PD8)', () => {
  it('starts at 1:1', () => {
    expect(initialBrakeState().ratio).toBe(1);
    expect(brakeRatio(initialBrakeState(), AGENTS, S)).toBe(1);
  });

  it('moves up 0.1 while agents wait and nobody is waiting', () => {
    const s = adjustBrake(initialBrakeState(), obs(15_000, 3, 0), S);
    expect(s.ratio).toBe(1.1);
    expect(s.reason).toBe('up');
    expect(adjustN(initialBrakeState(), 5, 3, 0).ratio).toBe(1.5);
  });

  it('does not move up with fewer than one agent free on average', () => {
    expect(adjustBrake(initialBrakeState(), obs(15_000, 0.5, 0), S).ratio).toBe(1);
  });

  it('moves down 0.2 when customers wait', () => {
    const s = adjustBrake(at(1.8), obs(15_000, 0, 2), S);
    expect(s.ratio).toBe(1.6);
    expect(s.reason).toBe('down');
  });

  it('moves down whenever a customer waited, even with agents free (ring-first joins a free agent at once)', () => {
    expect(adjustBrake(at(1.5), obs(15_000, 4, 0.05), S).ratio).toBe(1.3);
  });

  it('holds when nobody waited and nobody was free', () => {
    const s = adjustBrake(at(1.5), obs(15_000, 0, 0), S);
    expect(s.ratio).toBe(1.5);
    expect(s.reason).toBe('hold');
  });

  it('never goes above the ceiling', () => {
    const s = adjustN(initialBrakeState(), 40, 5, 0);
    expect(s.ratio).toBe(2);
    expect(s.reason).toBe('at_ceiling');
    const three = brakeSettings({ ceiling: 3 });
    let t = initialBrakeState();
    for (let i = 1; i <= 40; i++) t = adjustBrake(t, obs(i * 15_000, 5, 0), three);
    expect(t.ratio).toBe(3);
  });

  it('a lowered ceiling pulls a higher ratio down to it', () => {
    expect(adjustBrake(at(2), obs(15_000, 0, 0), brakeSettings({ ceiling: 1.5 })).ratio).toBe(1.5);
    expect(brakeRatio(at(2), AGENTS, brakeSettings({ ceiling: 1.5 }))).toBe(1.5);
  });

  it('never goes below 1', () => {
    const s = adjustN(at(1.3), 10, 0, 4);
    expect(s.ratio).toBe(1);
  });

  it('keeps two decimals: ten steps up from 1 are exactly 2', () => {
    const s = adjustN(initialBrakeState(), 10, 5, 0);
    expect(s.ratio).toBe(2);
  });

  it('smooths over the last minute: one waiting sample keeps the ratio coming down until it is a minute old', () => {
    // At 15 s: a customer waiting, nobody free → down (from 2 to 1.8).
    let s = adjustBrake(at(2), obs(15_000, 0, 1), S);
    expect(s.ratio).toBe(1.8);
    // 30 s, 45 s, 60 s: agents free, nobody waiting, but the window still holds the 15 s sample.
    s = adjustBrake(s, obs(30_000, 3, 0), S);
    s = adjustBrake(s, obs(45_000, 3, 0), S);
    s = adjustBrake(s, obs(60_000, 3, 0), S);
    expect(s.ratio).toBe(1.2);
    expect(s.reason).toBe('down');
    // 75 s: the 15 s sample is a minute old and leaves the window → up.
    s = adjustBrake(s, obs(75_000, 3, 0), S);
    expect(s.samples.map((x) => x.atMs)).toEqual([30_000, 45_000, 60_000, 75_000]);
    expect(s.ratio).toBe(1.3);
    expect(s.reason).toBe('up');
  });
});

describe('too few agents means 1:1 (PD9)', () => {
  it('below the minimum the adjustment sets 1, and pacing reads 1 at once', () => {
    expect(adjustBrake(at(1.8), obs(15_000, 5, 0, 9), S).ratio).toBe(1);
    expect(adjustBrake(at(1.8), obs(15_000, 5, 0, 9), S).reason).toBe('agents_below_minimum');
    expect(brakeRatio(at(1.8), 9, S)).toBe(1);
    expect(brakeRatio(at(1.8), 10, S)).toBe(1.8);
  });

  it('climbs again from 1 once enough agents are back', () => {
    let s = adjustBrake(at(1.8), obs(15_000, 5, 0, 4), S);
    s = adjustBrake(s, obs(30_000, 5, 0, 10), S);
    expect(s.ratio).toBe(1.1);
  });

  it('follows the campaign’s own minimum', () => {
    const five = brakeSettings({ minimumAgents: 5 });
    expect(brakeRatio(at(1.8), 5, five)).toBe(1.8);
    expect(brakeRatio(at(1.8), 4, five)).toBe(1);
  });
});

describe('the minute check: the day’s rate (PD8)', () => {
  it('over the target drops straight to 1:1 and holds it there', () => {
    const s = checkBrake(at(2), { answered: 100, abandoned: 3 }, { answered: 10, abandoned: 0 }, S);
    expect(s).toMatchObject({ ratio: 1, heldAtOne: true, reason: 'day_rate_over_target' });
    // The 15 s rule does not climb while held.
    const held = adjustN(s, 8, 5, 0);
    expect(held).toMatchObject({ ratio: 1, heldAtOne: true, reason: 'held_day_rate' });
    expect(brakeRatio({ ...held, ratio: 1.7 }, AGENTS, S)).toBe(1);
  });

  it('at the target is not over it', () => {
    const s = checkBrake(at(2), { answered: 100, abandoned: 2 }, { answered: 10, abandoned: 0 }, S);
    expect(s).toMatchObject({ ratio: 2, heldAtOne: false });
  });

  it('is released once the rate recovers, and the 15 s rule climbs from 1', () => {
    let s = checkBrake(at(2), { answered: 100, abandoned: 3 }, { answered: 10, abandoned: 0 }, S);
    s = checkBrake(s, { answered: 140, abandoned: 3 }, { answered: 10, abandoned: 0 }, S); // 2.14%: still over
    expect(s).toMatchObject({ ratio: 1, heldAtOne: true });
    s = checkBrake(s, { answered: 150, abandoned: 3 }, { answered: 10, abandoned: 0 }, S); // 2%: recovered
    expect(s).toMatchObject({ ratio: 1, heldAtOne: false, reason: 'day_rate_recovered' });
    expect(adjustBrake(s, obs(15_000, 3, 0), S).ratio).toBe(1.1);
  });

  it('follows the campaign’s own target', () => {
    const five = brakeSettings({ targetAbandonedPct: 5 });
    expect(checkBrake(at(2), { answered: 100, abandoned: 4 }, { answered: 0, abandoned: 0 }, five).ratio).toBe(2);
    expect(checkBrake(at(2), { answered: 100, abandoned: 6 }, { answered: 0, abandoned: 0 }, five).ratio).toBe(1);
  });
});

describe('the minute check: the burst (PD8)', () => {
  const calmDay = { answered: 500, abandoned: 5 }; // 1%, under the target

  it('more than half of at least 20 answers abandoned halves the ratio at once', () => {
    const s = checkBrake(at(2), calmDay, { answered: 20, abandoned: 11 }, S);
    expect(s).toMatchObject({ ratio: 1, heldAtOne: false, reason: 'burst_halved' });
    expect(checkBrake(at(3), calmDay, { answered: 30, abandoned: 16 }, brakeSettings({ ceiling: 3 })).ratio).toBe(1.5);
  });

  it('a half is not more than half', () => {
    expect(checkBrake(at(2), calmDay, { answered: 20, abandoned: 10 }, S).ratio).toBe(2);
  });

  it('needs at least 20 answers in the minute', () => {
    expect(checkBrake(at(2), calmDay, { answered: 19, abandoned: 19 }, S).ratio).toBe(2);
  });

  it('never halves below 1', () => {
    expect(checkBrake(at(1.4), calmDay, { answered: 40, abandoned: 40 }, S).ratio).toBe(1);
  });
});

describe('nothing is enforced before 50 answered calls in the day (PD8, literal reading)', () => {
  it('49 answered, all abandoned, a burst in the last minute: the ratio is untouched', () => {
    const s = checkBrake(at(2), { answered: 49, abandoned: 49 }, { answered: 30, abandoned: 30 }, S);
    expect(s).toMatchObject({ ratio: 2, heldAtOne: false, reason: 'not_enforced_yet' });
  });

  it('at 50 answered both rules act', () => {
    expect(checkBrake(at(2), { answered: 50, abandoned: 2 }, { answered: 0, abandoned: 0 }, S).ratio).toBe(1);
    expect(checkBrake(at(2), { answered: 50, abandoned: 1 }, { answered: 20, abandoned: 11 }, S).ratio).toBe(1);
  });

  it('the 15 s rule still moves the ratio before 50 answered', () => {
    const s = checkBrake(adjustN(initialBrakeState(), 5, 3, 0), { answered: 10, abandoned: 9 }, { answered: 10, abandoned: 9 }, S);
    expect(s.ratio).toBe(1.5);
  });

  it('a new day (answered back under 50) releases a 1:1 hold', () => {
    const held = checkBrake(at(2), { answered: 100, abandoned: 10 }, { answered: 0, abandoned: 0 }, S);
    expect(held.heldAtOne).toBe(true);
    expect(checkBrake(held, { answered: 0, abandoned: 0 }, { answered: 0, abandoned: 0 }, S).heldAtOne).toBe(false);
  });
});

describe('the brake on counts it cannot read, and on steps too small to move', () => {
  const settings = brakeSettings();
  const held = checkBrake(initialBrakeState(), { answered: 100, abandoned: 10 }, { answered: 0, abandoned: 0 }, settings);

  it.each([
    ['answered today NaN', { answered: Number.NaN, abandoned: 0 }, { answered: 0, abandoned: 0 }],
    ['abandoned today negative', { answered: 100, abandoned: -1 }, { answered: 0, abandoned: 0 }],
    ['the last minute infinite', { answered: 100, abandoned: 0 }, { answered: Number.POSITIVE_INFINITY, abandoned: 0 }],
  ])('%s: nothing changes, a 1:1 hold included (never read as 0 and released)', (_name, today, lastMinute) => {
    expect(held.heldAtOne).toBe(true);
    const next = checkBrake(held, today, lastMinute, settings);
    expect(next).toMatchObject({ heldAtOne: true, ratio: held.ratio, reason: 'counts_unreadable' });
    expect(brakeRatio(next, 20, settings)).toBe(1);
  });

  it('a step under 0.01 is raised to 0.01, so the ratio still moves (it is kept to two decimals)', () => {
    const s = brakeSettings({ stepUp: 0.004, stepDown: 0 });
    expect(s.stepUp).toBe(MIN_BRAKE_STEP);
    expect(s.stepDown).toBe(DEFAULT_BRAKE_SETTINGS.stepDown);
    const up = adjustBrake(initialBrakeState(), { atMs: 15_000, freeAgents: 5, waiting: 0, agents: 20 }, s);
    expect(up).toMatchObject({ ratio: 1.01, reason: 'up' });
  });

  it('under the 50-answer gate the ratio is still held inside a lowered ceiling', () => {
    const high = { ...initialBrakeState(), ratio: 2.5 };
    const next = checkBrake(high, { answered: 10, abandoned: 0 }, { answered: 0, abandoned: 0 }, brakeSettings({ ceiling: 1.5 }));
    expect(next.ratio).toBe(1.5);
  });
});
