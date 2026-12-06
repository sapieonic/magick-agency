import type { CampaignFigures } from '../../../src/predictive/figures';
import { seededRandom } from '../../../src/predictive/seeded-random';

/** How many random seeds a property test runs; the failing seed is printed in its message. */
export const PROPERTY_SEEDS = 300;

/** Whole numbers in [lo, hi]. */
export function intIn(random: () => number, lo: number, hi: number): number {
  return lo + Math.floor(random() * (hi - lo + 1));
}

/**
 * Made-up but plausible figures from a seed: rings of 5–30 s, unanswered dials of 10–45 s, talk
 * with a long tail (20 s plus an exponential of the given mean), wrap-up of 3–20 s.
 */
export function randomFigures(
  seed: number,
  overrides: { answerProbability?: number; meanTalkSec?: number; agents?: number } = {},
): CampaignFigures {
  const random = seededRandom(seed ^ 0x5eed);
  const answerProbability = overrides.answerProbability ?? 0.1 + random() * 0.8;
  const meanTalk = overrides.meanTalkSec ?? 30 + random() * 150;
  const sample = <T>(n: number, f: () => T): T[] => Array.from({ length: n }, f);
  return {
    dials: 1000,
    answerProbability,
    timeToAnswerSec: sample(50, () => 5 + random() * 25),
    noAnswerSec: sample(50, () => 10 + random() * 35),
    connected: sample(50, () => ({ talkSec: 20 + -Math.log(1 - random()) * meanTalk, wrapupSec: 3 + random() * 17 })),
    agents: overrides.agents ?? intIn(random, 1, 40),
    periodSec: 3600,
    talkSec: 0,
  };
}

/** A realistic busy campaign: a quarter of dials answered, 20 agents, two-minute calls. */
export function busyFigures(seed: number): CampaignFigures {
  return randomFigures(seed, { answerProbability: 0.25, meanTalkSec: 100, agents: 20 });
}
