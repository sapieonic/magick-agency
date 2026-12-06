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

function forEachStep(assert: (step: Step, settings: BrakeSettings, where: string) => void): void {
  for (const seed of seeds) {
    const { settings, trace } = randomRun(seed);
    trace.forEach((step, i) => assert(step, settings, `seed ${seed}, step ${i} (${step.kind})`));
  }
}

describe('brake properties (seeded)', () => {
  it('the ratio is never above the ceiling or below 1', () => {
    forEachStep((step, settings, where) => {
      expect(step.after.ratio, where).toBeGreaterThanOrEqual(1);
      expect(step.after.ratio, where).toBeLessThanOrEqual(settings.ceiling);
      const paced = brakeRatio(step.after, step.agents, settings);
      expect(paced, where).toBeGreaterThanOrEqual(1);
      expect(paced, where).toBeLessThanOrEqual(settings.ceiling);
    });
  });

  it('the ratio pacing reads is 1 whenever agents are under the minimum (PD9)', () => {
    let seen = 0;
    forEachStep((step, settings, where) => {
      if (step.agents < settings.minimumAgents) {
        seen++;
        expect(brakeRatio(step.after, step.agents, settings), where).toBe(1);
        if (step.kind === 'adjust') expect(step.after.ratio, where).toBe(1);
      }
    });
    expect(seen).toBeGreaterThan(1000);
  });

  it('at a check whose day rate is over the target with enough answered, the ratio drops to 1 and stays there', () => {
    let seen = 0;
    forEachStep((step, settings, where) => {
      if (step.kind !== 'check') return;
      const { answered, abandoned } = step.today;
      if (answered >= settings.enforceFromAnswered && (abandoned / answered) * 100 > settings.targetAbandonedPct) {
        seen++;
        expect(step.after.ratio, where).toBe(1);
        expect(step.after.heldAtOne, where).toBe(true);
        expect(brakeRatio(step.after, step.agents, settings), where).toBe(1);
      }
    });
    expect(seen).toBeGreaterThan(500);
  });

  it('while held, the 15 s rule never raises it', () => {
    forEachStep((step, settings, where) => {
      if (step.kind === 'adjust' && step.before.heldAtOne) {
        expect(step.after.ratio, where).toBe(1);
        expect(brakeRatio(step.after, step.agents, settings), where).toBe(1);
      }
    });
  });

  it('neither abandonment rule acts before enough answered calls today', () => {
    let seen = 0;
    forEachStep((step, settings, where) => {
      if (step.kind === 'check' && step.today.answered < settings.enforceFromAnswered) {
        seen++;
        expect(step.after.ratio, where).toBe(step.before.ratio);
        expect(step.after.heldAtOne, where).toBe(false);
      }
    });
    expect(seen).toBeGreaterThan(500);
  });

  it('a check never raises the ratio', () => {
    forEachStep((step, settings, where) => {
      if (step.kind === 'check') expect(step.after.ratio, where).toBeLessThanOrEqual(Math.max(1, step.before.ratio));
    });
  });

  it('one adjustment moves the ratio by at most one step', () => {
    forEachStep((step, settings, where) => {
      if (step.kind !== 'adjust' || step.agents < settings.minimumAgents || step.before.heldAtOne) return;
      const delta = step.after.ratio - Math.min(step.before.ratio, settings.ceiling);
      expect(delta, where).toBeLessThanOrEqual(settings.stepUp + 0.006);
      expect(delta, where).toBeGreaterThanOrEqual(-settings.stepDown - 0.006);
    });
  });
});
