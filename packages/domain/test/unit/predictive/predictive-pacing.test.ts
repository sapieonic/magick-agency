import { describe, expect, it } from 'vitest';
import { loneCampaignDials, powerPacing } from '../../../src/predictive/pacing-strategy';
import { PredictivePacing } from '../../../src/predictive/predictive-pacing';
import { seededRandom } from '../../../src/predictive/seeded-random';
import { intIn, PROPERTY_SEEDS } from './sim-fixtures';

/*
 * Predictive pacing (docs/predictive.md §4): under ring-first dialling, the calls the ratio wants
 * in flight for the free agents, less those already in flight:
 * MAX(0, FLOOR(ratio × MAX(0, idle − waiting)) − ringing).
 */
describe('PredictivePacing', () => {
  it('is the predictive mode', () => {
    expect(new PredictivePacing(1.5).mode).toBe('predictive');
  });

  it.each([
    // [ratio, idle, ringing, waiting, demand]
    [1, 10, 0, 0, 10],
    [2, 10, 0, 0, 20],
    [2, 10, 5, 0, 15],
    [2, 10, 25, 0, 0], // more ringing than wanted: never negative
    [1.5, 1, 0, 0, 1], // rounds down: half a call is no call
    [1.5, 2, 0, 0, 3],
    [1.15, 20, 0, 0, 23], // 22.999… in binary, read as 23
    [2, 10, 0, 3, 14], // waiting customers each take a free agent first
    [2, 2, 0, 5, 0],
    [1, 0, 0, 0, 0],
  ])('ratio %d, %i idle, %i ringing, %i waiting → %i', (ratio, idle, ringing, waiting, demand) => {
    expect(new PredictivePacing(ratio).demand({ idleAgents: idle, ringing, waiting })).toBe(demand);
  });

  it.each([
    [0.5, 1],
    [-2, 1],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 1],
    [7, 3],
  ])('a ratio of %d is read as %d', (given, read) => {
    expect(new PredictivePacing(given).ratio).toBe(read);
  });

  it('reads counts as the power rule does: whole, never negative, missing as 0', () => {
    expect(new PredictivePacing(2).demand({ idleAgents: 3.9 })).toBe(6);
    expect(new PredictivePacing(2).demand({ idleAgents: -4, ringing: -3 })).toBe(0);
    expect(new PredictivePacing(2).demand({ idleAgents: Number.NaN })).toBe(0);
  });

  it('stays inside the account headroom like any strategy', () => {
    expect(loneCampaignDials(new PredictivePacing(2), { limit: 30, occupied: 25 }, { idleAgents: 10 })).toBe(5);
  });
});

describe('PredictivePacing properties (seeded)', () => {
  const seeds = Array.from({ length: PROPERTY_SEEDS }, (_, i) => i + 1);

  it('at ratio 1 with nothing ringing or waiting it equals power pacing', () => {
    for (const seed of seeds) {
      const random = seededRandom(seed);
      const idleAgents = intIn(random, 0, 500);
      const limit = intIn(random, 0, 600);
      const occupied = intIn(random, 0, 600);
      const inputs = { idleAgents, ringing: 0, waiting: 0 };
      expect(new PredictivePacing(1).demand(inputs), `seed ${seed}`).toBe(powerPacing.demand(inputs));
      expect(loneCampaignDials(new PredictivePacing(1), { limit, occupied }, inputs), `seed ${seed}`).toBe(
        loneCampaignDials(powerPacing, { limit, occupied }, inputs),
      );
    }
  });

  it('calls in flight never exceed the ratio times the free agents, and demand grows with the ratio', () => {
    for (const seed of seeds) {
      const random = seededRandom(seed);
      const ratio = 1 + random() * 2;
      const idleAgents = intIn(random, 0, 200);
      const ringing = intIn(random, 0, 400);
      const waiting = intIn(random, 0, 20);
      const demand = new PredictivePacing(ratio).demand({ idleAgents, ringing, waiting });
      expect(demand, `seed ${seed}`).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(demand), `seed ${seed}`).toBe(true);
      if (demand > 0) expect(demand + ringing, `seed ${seed}`).toBeLessThanOrEqual(ratio * Math.max(0, idleAgents - waiting) + 1e-6);
      expect(new PredictivePacing(Math.min(3, ratio + 0.3)).demand({ idleAgents, ringing, waiting }), `seed ${seed}`).toBeGreaterThanOrEqual(demand);
    }
  });
});

describe('PredictivePacing on float edges and absurd counts', () => {
  it('1.15 × 100 free agents is 115 calls, though 1.15 × 100 is 114.99999999999999 in binary', () => {
    expect(1.15 * 100).toBeLessThan(115);
    expect(new PredictivePacing(1.15).demand({ idleAgents: 100 })).toBe(115);
  });

  it('an absurd count never becomes an infinite demand', () => {
    expect(new PredictivePacing(3).demand({ idleAgents: 1e308 })).toBe(Number.MAX_SAFE_INTEGER);
  });
});
