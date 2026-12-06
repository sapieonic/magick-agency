import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CampaignFigures } from '../../../src/predictive/figures';
import { seededRandom } from '../../../src/predictive/seeded-random';
import { compare, simulate, type SimulationSettings } from '../../../src/predictive/simulator';
import { busyFigures, intIn, randomFigures } from './sim-fixtures';

/*
 * The simulator (docs/predictive.md §6, stage 2; PD11): deterministic for a seed, power never
 * abandons, a ceiling of 1.0 is power, and predictive talks more than power on a busy campaign.
 * The property runs are shorter than the default hour so the suite stays fast.
 */
const PROPERTY_RUNS = 150;
const runSeeds = Array.from({ length: PROPERTY_RUNS }, (_, i) => 1000 + i);

/** Random settings for a seed: 1–40 agents, 5–20 minutes, the brake's settings varied. */
function randomRun(seed: number): { figures: CampaignFigures; settings: SimulationSettings } {
  const random = seededRandom(seed);
  const figures = randomFigures(seed);
  return {
    figures,
    settings: {
      agents: figures.agents,
      durationSec: intIn(random, 300, 1200),
      graceMs: intIn(random, 1, 5) * 1000,
      brake: {
        ceiling: 1 + Math.round(random() * 20) / 10,
        targetAbandonedPct: 1 + random() * 4,
        minimumAgents: random() < 0.5 ? 10 : intIn(random, 1, 20),
      },
    },
  };
}

/** Fixed figures: every dial answers after 10 s and talks 60 s with a 10 s wrap-up. */
const ALWAYS: CampaignFigures = {
  dials: 1,
  answerProbability: 1,
  timeToAnswerSec: [10],
  noAnswerSec: [],
  connected: [{ talkSec: 60, wrapupSec: 10 }],
  agents: 1,
  periodSec: 0,
  talkSec: 0,
};

describe('simulate: worked cases', () => {
  it('one agent, every dial answered: rings 10 s, talks 60 s, wraps 10 s, dials again on the next tick', () => {
    const r = simulate(ALWAYS, { agents: 1, durationSec: 300 }, 'power', 1);
    // Cycles start at 0, 80, 160, 240 (the tick after each wrap-up ends): 4 dials.
    expect(r).toMatchObject({ dials: 4, answered: 4, connected: 4, abandoned: 0, truncated: false });
    // Talk 10–70, 90–150, 170–230, 250–300 (cut at the end): 230 s.
    expect(r.talkSec).toBe(230);
    expect(r.wrapupSec).toBe(30);
    expect(r.agentWaitSec).toBe(40);
    expect(r.talkShare).toBeCloseTo(230 / 300, 10);
    expect(r.ratio).toMatchObject({ min: 1, max: 1, mean: 1 });
  });

  it('predictive with one agent never leaves the 1:1 minimum (PD9), so it is power', () => {
    const power = simulate(ALWAYS, { agents: 1, durationSec: 300 }, 'power', 1);
    const predictive = simulate(ALWAYS, { agents: 1, durationSec: 300 }, 'predictive', 1);
    expect({ ...predictive, mode: 'power', ratio: power.ratio, events: power.events }).toEqual(power);
    expect(predictive.ratio.max).toBe(1);
  });

  it('predictive over the ratio abandons a customer not joined within the grace', () => {
    // 10 agents, minimum 1, ceiling 3: the brake climbs, every dial answers, so customers outnumber agents.
    const r = simulate(ALWAYS, { agents: 10, durationSec: 600, brake: { ceiling: 3, minimumAgents: 1 } }, 'predictive', 1);
    expect(r.ratio.max).toBeGreaterThan(1);
    expect(r.abandoned).toBeGreaterThan(0);
    expect(r.abandoned + r.connected).toBeLessThanOrEqual(r.answered);
  });

  it('refuses figures it cannot draw from', () => {
    expect(() => simulate({ ...ALWAYS, timeToAnswerSec: [] }, { agents: 1 }, 'power', 1)).toThrow(RangeError);
    expect(() => simulate({ ...ALWAYS, answerProbability: 0.5 }, { agents: 1 }, 'power', 1)).toThrow(RangeError);
    expect(() => simulate({ ...ALWAYS, answerProbability: 1.2 }, { agents: 1 }, 'power', 1)).toThrow(RangeError);
  });

  it('stops at the event cap and says so', () => {
    const r = simulate(ALWAYS, { agents: 5, durationSec: 3600, maxEvents: 100 }, 'power', 1);
    expect(r.truncated).toBe(true);
    expect(r.events).toBe(100);
    expect(r.durationSec).toBeLessThan(3600);
  });

  it('bounds the run: at most eight hours', () => {
    const r = simulate(ALWAYS, { agents: 1, durationSec: 100 * 3600 }, 'power', 1);
    expect(r.durationSec).toBe(8 * 3600);
  });

  it('records the ratio once a minute in predictive', () => {
    const r = simulate(busyFigures(3), { agents: 20, durationSec: 600 }, 'predictive', 3);
    expect(r.ratio.series.map((p) => p.atSec)).toEqual([60, 120, 180, 240, 300, 360, 420, 480, 540]);
  });
});

describe('simulate properties (seeded)', () => {
  it('is deterministic for a seed', () => {
    for (const seed of runSeeds.slice(0, 40)) {
      const { figures, settings } = randomRun(seed);
      for (const mode of ['power', 'predictive'] as const) {
        expect(simulate(figures, settings, mode, seed), `seed ${seed} ${mode}`).toEqual(simulate(figures, settings, mode, seed));
      }
    }
  });

  it('power never abandons; the counts add up in both modes; the ratio stays within [1, ceiling]', () => {
    for (const seed of runSeeds) {
      const { figures, settings } = randomRun(seed);
      const { power, predictive } = compare(figures, settings, seed);
      const where = `seed ${seed}`;
      expect(power.abandoned, where).toBe(0);
      expect(power.connected, where).toBe(power.answered);
      expect(power.ratio.max, where).toBe(1);
      for (const r of [power, predictive]) {
        expect(r.answered, where).toBeLessThanOrEqual(r.dials);
        expect(r.connected + r.abandoned, where).toBeLessThanOrEqual(r.answered);
        expect(r.talkShare, where).toBeGreaterThanOrEqual(0);
        expect(r.talkShare, where).toBeLessThanOrEqual(1);
        expect(r.truncated, where).toBe(false);
      }
      expect(predictive.ratio.min, where).toBeGreaterThanOrEqual(1);
      expect(predictive.ratio.max, where).toBeLessThanOrEqual(settings.brake?.ceiling ?? 2);
      if (figures.agents < (settings.brake?.minimumAgents ?? 10)) expect(predictive.ratio.max, where).toBe(1);
    }
  });

  it('predictive with a ceiling of 1.0 talks as much as power (within 1%) and never abandons', () => {
    for (const seed of runSeeds) {
      const { figures, settings } = randomRun(seed);
      const { power, predictive } = compare(figures, { ...settings, brake: { ...settings.brake, ceiling: 1 } }, seed);
      const where = `seed ${seed}`;
      expect(predictive.ratio.max, where).toBe(1);
      expect(predictive.abandoned, where).toBe(0);
      expect(Math.abs(predictive.talkSec - power.talkSec), where).toBeLessThanOrEqual(0.01 * Math.max(1, power.talkSec));
    }
  });

  it('predictive talks at least as much as power on a busy campaign (a quarter answered, 20 agents)', () => {
    for (const seed of runSeeds.slice(0, 60)) {
      const { power, predictive, talkGain } = compare(busyFigures(seed), { durationSec: 1800 }, seed);
      const where = `seed ${seed}: power ${power.talkSec}s, predictive ${predictive.talkSec}s`;
      expect(predictive.talkSec, where).toBeGreaterThanOrEqual(power.talkSec);
      expect(talkGain, where).toBeGreaterThan(0);
    }
  });
});

describe('the brake in the simulator', () => {
  it('holds predictive under the 3% pause limit on a campaign that answers 70% (15 agents, ceiling 3, ten hours pooled)', () => {
    let answered = 0;
    let abandoned = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const figures = randomFigures(seed, { answerProbability: 0.7, agents: 15, meanTalkSec: 90 });
      const r = simulate(figures, { agents: 15, durationSec: 3600, brake: { ceiling: 3 } }, 'predictive', seed);
      expect(r.ratio.max, `seed ${seed}`).toBeGreaterThan(1);
      answered += r.answered;
      abandoned += r.abandoned;
    }
    expect(abandoned).toBeGreaterThan(0);
    expect(abandoned / answered).toBeLessThanOrEqual(0.03);
  });
});

describe('compare', () => {
  it('gives the talk gain and predictive’s abandoned rate over the same seed', () => {
    const c = compare(busyFigures(11), {}, 11);
    expect(c.power.agents).toBe(20);
    expect(c.power.durationSec).toBe(3600);
    expect(c.talkGain).toBeCloseTo(c.predictive.talkSec / c.power.talkSec - 1, 12);
    expect(c.predictiveAbandonedRate).toBe(c.predictive.abandonedRate);
  });

  it('a gain of 0 when neither mode talks', () => {
    const silent: CampaignFigures = { ...ALWAYS, answerProbability: 0, noAnswerSec: [30] };
    expect(compare(silent, { durationSec: 120 }, 1).talkGain).toBe(0);
  });
});

describe('the predictive rules are leaf modules', () => {
  const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../src/predictive');
  const ALLOWED = [/^\.\/[a-z-]+$/, /^\.\.\/abandonment-predicate$/];

  it.each(['brake.ts', 'predictive-pacing.ts', 'seeded-random.ts', 'simulator.ts'])('%s imports only its siblings and the abandonment grace, and reads no clock', (file) => {
    const source = readFileSync(join(DIR, file), 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)[^'"]*from\s+'([^']+)'/gm)].map((m) => m[1] as string);
    for (const s of specifiers) expect(ALLOWED.some((re) => re.test(s)), `${file}: ${s}`).toBe(true);
    expect(source).not.toMatch(/\bDate\.now\(|new Date\(|Math\.random\(|process\.|fetch\(|performance\./);
  });
});
