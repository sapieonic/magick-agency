import { describe, expect, it } from 'vitest';
import {
  adjustBrake,
  brakeRatio,
  brakeSettings,
  checkBrake,
  initialBrakeState,
  type BrakeSettings,
  type BrakeState,
} from '../../../src/predictive/brake';
import { seededRandom } from '../../../src/predictive/seeded-random';
import { intIn, PROPERTY_SEEDS } from './sim-fixtures';

/*
 * Seeded property tests of the brake (PD8, PD9): for each seed, random settings and a random day
 * of 15 s adjustments and minute checks, with the invariants checked after every step. A failure
 * names its seed and step; rerun one with `seeds = [n]`.
 */
const seeds = Array.from({ length: PROPERTY_SEEDS }, (_, i) => i + 1);

function randomSettings(random: () => number): BrakeSettings {
  return brakeSettings({
    ceiling: 1 + Math.round(random() * 20) / 10, // 1.0–3.0
    targetAbandonedPct: 0.5 + random() * 4.5,
    minimumAgents: intIn(random, 1, 15),
    enforceFromAnswered: random() < 0.8 ? 50 : intIn(random, 1, 100),
    burstMinAnswered: random() < 0.8 ? 20 : intIn(random, 1, 40),
    stepUp: random() < 0.5 ? 0.1 : 0.05 + random() * 0.5,
    stepDown: random() < 0.5 ? 0.2 : 0.05 + random() * 0.8,
  });
}

interface Step {
  readonly before: BrakeState;
  readonly after: BrakeState;
  readonly kind: 'adjust' | 'check';
  readonly agents: number;
  readonly today: { answered: number; abandoned: number };
  readonly lastMinute: { answered: number; abandoned: number };
}

/** A random run: 15 s adjustments, a check every fourth, counts that grow through a day. */
function randomRun(seed: number, steps = 240): { settings: BrakeSettings; trace: Step[] } {
  const random = seededRandom(seed);
  const settings = randomSettings(random);
  const trace: Step[] = [];
  let state = initialBrakeState();
  let today = { answered: 0, abandoned: 0 };
  let agents = intIn(random, 0, 30);
  for (let i = 1; i <= steps; i++) {
    if (random() < 0.05) agents = intIn(random, 0, 30);
    const free = random() < 0.3 ? 0 : random() * agents;
    const waiting = random() < 0.6 ? 0 : random() * 5;
    let before = state;
    state = adjustBrake(state, { atMs: i * 15_000, freeAgents: free, waiting, agents }, settings);
    trace.push({ before, after: state, kind: 'adjust', agents, today, lastMinute: { answered: 0, abandoned: 0 } });
    if (i % 4 === 0) {
      const answered = intIn(random, 0, 40);
      const abandonShare = random() < 0.7 ? random() * 0.05 : random();
      const abandoned = Math.min(answered, Math.round(answered * abandonShare));
      if (random() < 0.02) today = { answered: 0, abandoned: 0 }; // a new day
      today = { answered: today.answered + answered, abandoned: today.abandoned + abandoned };
      const lastMinute = { answered, abandoned };
      before = state;
      state = checkBrake(state, today, lastMinute, settings);
      trace.push({ before, after: state, kind: 'check', agents, today, lastMinute });
    }
  }
  return { settings, trace };
}

/** The runs, made once for every property below. */
let runs: { seed: number; settings: BrakeSettings; trace: Step[] }[] | undefined;
function allRuns(): { seed: number; settings: BrakeSettings; trace: Step[] }[] {
  runs ??= seeds.map((seed) => ({ seed, ...randomRun(seed) }));
  return runs;
}

/**
 * Checks every step of every run; `check` returns a message when the property fails. Plain
 * comparisons rather than one `expect` per step (some 2.5 million of them would be slow); the
 * first failures are asserted empty, so the message names the seed and the step.
 */
function expectEveryStep(check: (step: Step, settings: BrakeSettings) => string | undefined): void {
  const failures: string[] = [];
  for (const { seed, settings, trace } of allRuns()) {
    trace.forEach((step, i) => {
      const failure = check(step, settings);
      if (failure !== undefined && failures.length < 5) failures.push(`seed ${seed}, step ${i} (${step.kind}): ${failure}`);
    });
  }
  expect(failures).toEqual([]);
}

/** How many steps of all runs match: each property must meet its case often enough to mean something. */
function countSteps(match: (step: Step, settings: BrakeSettings) => boolean): number {
  let n = 0;
  for (const { settings, trace } of allRuns()) for (const step of trace) if (match(step, settings)) n++;
  return n;
}

const overTarget = (step: Step, settings: BrakeSettings): boolean =>
  step.kind === 'check' &&
  step.today.answered >= settings.enforceFromAnswered &&
  (step.today.abandoned / step.today.answered) * 100 > settings.targetAbandonedPct;

const underGate = (step: Step, settings: BrakeSettings): boolean =>
  step.kind === 'check' && step.today.answered < settings.enforceFromAnswered;

describe('brake properties (seeded)', () => {
  it('the ratio is never above the ceiling or below 1', () => {
    expectEveryStep((step, settings) => {
      const paced = brakeRatio(step.after, step.agents, settings);
      for (const [name, r] of [['state', step.after.ratio], ['paced', paced]] as const) {
        if (!(r >= 1 && r <= settings.ceiling)) return `${name} ratio ${r} outside [1, ${settings.ceiling}]`;
      }
      return undefined;
    });
  });

  it('the ratio pacing reads is 1 whenever agents are under the minimum (PD9)', () => {
    expect(countSteps((step, settings) => step.agents < settings.minimumAgents)).toBeGreaterThan(1000);
    expectEveryStep((step, settings) => {
      if (step.agents >= settings.minimumAgents) return undefined;
      const paced = brakeRatio(step.after, step.agents, settings);
      if (paced !== 1) return `paced ${paced} with ${step.agents} agents under ${settings.minimumAgents}`;
      if (step.kind === 'adjust' && step.after.ratio !== 1) return `state ${step.after.ratio} after an adjustment`;
      return undefined;
    });
  });

  it('at a check whose day rate is over the target with enough answered, the ratio drops to 1 and is held', () => {
    expect(countSteps(overTarget)).toBeGreaterThan(500);
    expectEveryStep((step, settings) => {
      if (!overTarget(step, settings)) return undefined;
      if (step.after.ratio !== 1 || !step.after.heldAtOne) return `ratio ${step.after.ratio}, held ${step.after.heldAtOne}`;
      if (brakeRatio(step.after, step.agents, settings) !== 1) return 'pacing does not read 1';
      return undefined;
    });
  });

  it('while held, the 15 s rule never raises it', () => {
    expectEveryStep((step, settings) =>
      step.kind === 'adjust' && step.before.heldAtOne && (step.after.ratio !== 1 || brakeRatio(step.after, step.agents, settings) !== 1)
        ? `ratio ${step.after.ratio} while held`
        : undefined,
    );
  });

  it('neither abandonment rule acts before enough answered calls today', () => {
    expect(countSteps(underGate)).toBeGreaterThan(500);
    expectEveryStep((step, settings) =>
      underGate(step, settings) && (step.after.ratio !== step.before.ratio || step.after.heldAtOne)
        ? `${step.today.answered} answered: ratio ${step.before.ratio} → ${step.after.ratio}, held ${step.after.heldAtOne}`
        : undefined,
    );
  });

  it('a check never raises the ratio', () => {
    expectEveryStep((step) =>
      step.kind === 'check' && step.after.ratio > Math.max(1, step.before.ratio)
        ? `ratio ${step.before.ratio} → ${step.after.ratio}`
        : undefined,
    );
  });

  it('one adjustment moves the ratio by at most one step', () => {
    expectEveryStep((step, settings) => {
      if (step.kind !== 'adjust' || step.agents < settings.minimumAgents || step.before.heldAtOne) return undefined;
      const delta = step.after.ratio - Math.min(step.before.ratio, settings.ceiling);
      return delta > settings.stepUp + 0.006 || delta < -settings.stepDown - 0.006 ? `moved ${delta}` : undefined;
    });
  });
});
