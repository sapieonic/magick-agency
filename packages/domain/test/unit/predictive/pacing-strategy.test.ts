import { describe, expect, it } from 'vitest';
import {
  loneCampaignDials,
  powerPacing,
  type PacingInputs,
  type PacingStrategy,
} from '../../../src/predictive/pacing-strategy';

/** The power law the pacing engine applied before it asked a strategy (MC1, a lone campaign). */
function oldPowerLaw(limit: number, occupied: number, idle: number): number {
  return Math.max(0, Math.min(limit - occupied, idle));
}

/** mulberry32: a tiny seeded PRNG, so a red case is reproducible from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A non-negative whole number: a third of draws in 0..3 (zeros and the edges, often), the rest
 * in 0..max, so `occupied > limit` and `idle > headroom` both come up often.
 */
function count(rand: () => number, max: number): number {
  return rand() < 1 / 3 ? Math.floor(rand() * 4) : Math.floor(rand() * (max + 1));
}

/** `PACING_SEED` replays one run; by default a fixed seed, so the suite is deterministic. */
const SEED = process.env.PACING_SEED !== undefined ? Number(process.env.PACING_SEED) : 20261206;
const CASES = 5000;

describe('powerPacing (PD1)', () => {
  it('is the power mode', () => {
    expect(powerPacing.mode).toBe('power');
  });

  it('asks one dial per free agent', () => {
    expect(powerPacing.demand({ idleAgents: 0 })).toBe(0);
    expect(powerPacing.demand({ idleAgents: 1 })).toBe(1);
    expect(powerPacing.demand({ idleAgents: 7 })).toBe(7);
  });

  it('ignores ringing and waiting calls: each already holds its agent', () => {
    expect(powerPacing.demand({ idleAgents: 3, ringing: 10, waiting: 4 })).toBe(3);
    expect(powerPacing.demand({ idleAgents: 0, ringing: 5, waiting: 5 })).toBe(0);
  });

  it('reads a count that is not a whole non-negative number as whole, never negative', () => {
    expect(powerPacing.demand({ idleAgents: -2 })).toBe(0);
    expect(powerPacing.demand({ idleAgents: Number.NaN })).toBe(0);
    expect(powerPacing.demand({ idleAgents: Number.POSITIVE_INFINITY })).toBe(0);
    expect(powerPacing.demand({ idleAgents: 2.9 })).toBe(2);
  });

  it('is frozen: no caller can swap its rule', () => {
    expect(Object.isFrozen(powerPacing)).toBe(true);
  });
});

describe('loneCampaignDials (MC1, a campaign alone on its account)', () => {
  it('is the demand when the account has room for it', () => {
    expect(loneCampaignDials(powerPacing, { limit: 10, occupied: 2 }, { idleAgents: 3 })).toBe(3);
  });

  it('is the headroom when the demand is larger', () => {
    expect(loneCampaignDials(powerPacing, { limit: 5, occupied: 3 }, { idleAgents: 4 })).toBe(2);
  });

  it('is 0, never negative, when the account is full or over its limit', () => {
    expect(loneCampaignDials(powerPacing, { limit: 5, occupied: 5 }, { idleAgents: 4 })).toBe(0);
    expect(loneCampaignDials(powerPacing, { limit: 2, occupied: 6 }, { idleAgents: 4 })).toBe(0);
  });

  it('bounds whatever demand the strategy states, not only power\'s', () => {
    const asksTen: PacingStrategy = { mode: 'predictive', demand: () => 10 };
    expect(loneCampaignDials(asksTen, { limit: 8, occupied: 1 }, { idleAgents: 2 })).toBe(7);
    expect(loneCampaignDials(asksTen, { limit: 30, occupied: 1 }, { idleAgents: 2 })).toBe(10);
  });
});

describe('power pacing is the old power law (seeded property)', () => {
  it(`MAX(0, MIN(limit − occupied, idle)) for ${CASES} random accounts, ringing and waiting changing nothing (seed ${SEED})`, () => {
    const rand = mulberry32(SEED);
    for (let i = 0; i < CASES; i++) {
      const limit = count(rand, 60);
      const occupied = count(rand, 80);
      const idle = count(rand, 60);
      const ringing = count(rand, 40);
      const waiting = count(rand, 40);
      const at = `seed ${SEED}, case ${i}: limit ${limit}, occupied ${occupied}, idle ${idle}, ringing ${ringing}, waiting ${waiting}`;

      const bare = loneCampaignDials(powerPacing, { limit, occupied }, { idleAgents: idle });
      expect(bare, at).toBe(oldPowerLaw(limit, occupied, idle));

      const busy: PacingInputs = { idleAgents: idle, ringing, waiting };
      expect(loneCampaignDials(powerPacing, { limit, occupied }, busy), at).toBe(bare);
      expect(powerPacing.demand(busy), at).toBe(powerPacing.demand({ idleAgents: idle }));
    }
  });

  it('the draws reach the edges the law turns on (zeros, a full account, an account over its limit)', () => {
    const rand = mulberry32(SEED);
    let zeroIdle = 0, full = 0, over = 0, headroomBinds = 0, idleBinds = 0;
    for (let i = 0; i < CASES; i++) {
      const limit = count(rand, 60);
      const occupied = count(rand, 80);
      const idle = count(rand, 60);
      count(rand, 40);
      count(rand, 40);
      if (idle === 0) zeroIdle++;
      if (occupied === limit) full++;
      if (occupied > limit) over++;
      if (limit - occupied >= 0 && limit - occupied < idle) headroomBinds++;
      if (idle > 0 && idle < limit - occupied) idleBinds++;
    }
    for (const [name, n] of Object.entries({ zeroIdle, full, over, headroomBinds, idleBinds })) {
      expect(n, `seed ${SEED}: ${name}`).toBeGreaterThan(20);
    }
  });
});
