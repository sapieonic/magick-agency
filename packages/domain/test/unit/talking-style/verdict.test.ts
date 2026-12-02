import { describe, expect, it } from 'vitest';
import { COMPARE_BUILTIN_METRICS, type AgencyCompareMetricInfo } from '@magick-agency/contracts/api/agency/compare';
import type { StyleMixBand } from '@magick-agency/contracts/api/agency/coaching';
import { mergeMixBands, standardisedDifference, type StyleMixCounts } from '../../../src/talking-style/standardise';
import { styleStanding, styleVerdict, type StyleVerdictAgent } from '../../../src/talking-style/verdict';

/*
 * styleVerdict (docs/talking-style.md §5). Mutation-checked: the interval end used (and the point
 * estimate in its place), the mix step, the gap threshold, the reason under the smallest gap.
 */

const MIN_GAP = 0.05;
const count = (numerator: number, denominator: number) => ({ numerator, denominator });

/** All conversations in one band (first dials): the mix check then compares like with like. */
const oneBand = (agent: string, k: number, n: number, extra: Partial<StyleVerdictAgent> = {}): StyleVerdictAgent => ({
  agent_user_id: agent, numerator: k, denominator: n, bands: { first_dial: count(k, n) }, ...extra,
});

const verdict = (a: StyleVerdictAgent, b: StyleVerdictAgent, agents_rated = 14) => styleVerdict({ agents: [a, b], agents_rated, min_gap: MIN_GAP });

/** §5.3's clear example, with a call mix (52% and 47% first dials) that sums to the totals. */
const ANANYA: StyleVerdictAgent = {
  agent_user_id: 'ananya', numerator: 212, denominator: 884,
  bands: { first_dial: count(130, 460), second_third: count(60, 300), fourth_plus: count(16, 100), soft_phone: count(6, 24) },
};
const ROHIT: StyleVerdictAgent = {
  agent_user_id: 'rohit', numerator: 131, denominator: 842,
  bands: { first_dial: count(80, 396), second_third: count(35, 300), fourth_plus: count(12, 120), soft_phone: count(4, 26) },
};

describe('styleVerdict (§5.2)', () => {
  it('clear: §5.3\'s Ananya and Rohit, Rohit weaker, gap 8.4 likely 4.7 to 12.1, and it holds on the same mix', () => {
    const v = verdict(ANANYA, ROHIT);
    expect(v).toMatchObject({ code: 'clear', reason: null, leading_agent_id: 'ananya', weaker_agent_id: 'rohit', notes: [] });
    expect(v.gap).toBeCloseTo(0.084, 3);
    expect(v.interval![0]).toBeCloseTo(0.047, 3);
    expect(v.interval![1]).toBeCloseTo(0.121, 3);
    expect(v.adjusted_gap!).toBeGreaterThanOrEqual(MIN_GAP);
    expect(v.adjusted_interval![0]).toBeGreaterThan(0);
    expect(v.checks).toEqual({ floor: 'pass', chance: 'pass', size: 'pass', mix: 'pass' });
  });

  it('is oriented from the leading agent whatever the page order', () => {
    const v = verdict(ROHIT, ANANYA);
    expect(v).toMatchObject({ code: 'clear', leading_agent_id: 'ananya', weaker_agent_id: 'rohit' });
    expect(v.gap).toBeCloseTo(0.084, 3);
  });

  it('not clear: §5.3\'s one-week example (3.9 points, likely −7.4 to 14.9) is chance, and NOT "about level"', () => {
    const v = verdict(oneBand('sana', 19, 96), oneBand('imran', 14, 88));
    expect(v).toMatchObject({ code: 'not_clear', reason: 'could_be_chance', leading_agent_id: 'sana', weaker_agent_id: null });
    expect(v.gap).toBeCloseTo(0.039, 3);
    expect(v.interval![0]).toBeCloseTo(-0.074, 3);
    expect(v.interval![1]).toBeCloseTo(0.149, 3);
    expect(v.adjusted_gap).toBeNull();
    // Both the chance and the size step fail on 3.9 points; the mix check is never reached.
    expect(v.checks).toEqual({ floor: 'pass', chance: 'fail', size: 'fail', mix: 'not_reached' });
  });

  it('GUARD the interval end: a gap over 5 points whose LOWER end reaches zero is chance (upper and point are above it)', () => {
    // 26/150 against 15/150: 7.3 points, likely −0.5 to 15.2.
    const v = verdict(oneBand('a', 26, 150), oneBand('b', 15, 150));
    expect(v.gap).toBeGreaterThan(MIN_GAP);
    expect(v.interval![0]).toBeLessThan(0);
    expect(v.interval![1]).toBeGreaterThan(0);
    expect(v).toMatchObject({ code: 'not_clear', reason: 'could_be_chance', weaker_agent_id: null });
    expect(v.checks).toEqual({ floor: 'pass', chance: 'fail', size: 'pass', mix: 'not_reached' });
    // The same gap with the lower end above zero is clear.
    expect(verdict(oneBand('a', 30, 150), oneBand('b', 15, 150))).toMatchObject({ code: 'clear', weaker_agent_id: 'b' });
  });

  it('GUARD the gap threshold: exactly 5 points (0.30 − 0.25 in floating point) is clear; 4.9 is not', () => {
    expect(verdict(oneBand('a', 3000, 10_000), oneBand('b', 2500, 10_000))).toMatchObject({ code: 'clear', weaker_agent_id: 'b' });
    // 4.9 points with an interval reaching past 5: not clear, and not "about level" either. Its
    // interval is clear of zero, so the reason is the size, not chance.
    expect(verdict(oneBand('a', 2990, 10_000), oneBand('b', 2500, 10_000))).toMatchObject({ code: 'not_clear', reason: 'under_min_gap' });
  });

  it('GUARD the reason under the smallest gap: more than chance but under it is under_min_gap, never could_be_chance', () => {
    // 480/2000 against 400/2000: 4 points, likely 1.4 to 6.6. Chance holds, size does not, and the
    // interval reaches 5 points, so it is neither weaker nor about level.
    const v = verdict(oneBand('a', 480, 2000), oneBand('b', 400, 2000));
    expect(v.gap).toBeCloseTo(0.04, 3);
    expect(v.interval![0]).toBeCloseTo(0.0143, 3);
    expect(v.interval![1]).toBeCloseTo(0.0656, 3);
    expect(v).toMatchObject({ code: 'not_clear', reason: 'under_min_gap', weaker_agent_id: null, adjusted_gap: null });
    expect(v.checks).toEqual({ floor: 'pass', chance: 'pass', size: 'fail', mix: 'not_reached' });
    // With an interval reaching zero as well, the same small gap is chance.
    const w = verdict(oneBand('a', 48, 200), oneBand('b', 40, 200));
    expect(w).toMatchObject({ code: 'not_clear', reason: 'could_be_chance' });
    expect(w.checks).toEqual({ floor: 'pass', chance: 'fail', size: 'fail', mix: 'not_reached' });
  });

  it('level: a gap under 5 points whose whole interval lies within 5 points either way', () => {
    const v = verdict(oneBand('ananya', 212, 1000), oneBand('kavita', 200, 1000));
    expect(v).toMatchObject({ code: 'level', reason: null, weaker_agent_id: null, adjusted_gap: null });
    expect(v.gap).toBeCloseTo(0.012, 3);
    expect(v.checks).toEqual({ floor: 'pass', chance: 'fail', size: 'fail', mix: 'not_reached' });
  });

  it('level with a gap clear of zero: chance holds, size does not', () => {
    // 21.2% of 10,000 against 20% of 10,000: 1.2 points, likely 0.1 to 2.3.
    const v = verdict(oneBand('a', 2120, 10_000), oneBand('b', 2000, 10_000));
    expect(v.code).toBe('level');
    expect(v.checks).toEqual({ floor: 'pass', chance: 'pass', size: 'fail', mix: 'not_reached' });
  });

  it('GUARD the mix step: a raw gap of 9 points that is their call mix is mix_differs (§5.3 "Mix differs")', () => {
    // Sana 70% first dials, Imran 30%; within each band they are 2 points apart.
    const sana: StyleVerdictAgent = { agent_user_id: 'sana', numerator: 246, denominator: 1000, bands: { first_dial: count(210, 700), second_third: count(36, 300) } };
    const imran: StyleVerdictAgent = { agent_user_id: 'imran', numerator: 154, denominator: 1000, bands: { first_dial: count(84, 300), second_third: count(70, 700) } };
    const v = verdict(sana, imran);
    expect(v.gap).toBeCloseTo(0.092, 3);
    expect(v.interval![0]).toBeGreaterThan(0);
    expect(v).toMatchObject({ code: 'not_clear', reason: 'mix_differs', leading_agent_id: 'sana', weaker_agent_id: null });
    expect(v.adjusted_gap).toBeCloseTo(0.02, 3);
    expect(v.checks).toEqual({ floor: 'pass', chance: 'pass', size: 'pass', mix: 'fail' });
  });

  it('GUARD the mix interval: a big adjusted gap whose interval reaches zero is still mix_differs', () => {
    // Each took 12 calls of the other's usual kind: weighted to their combined mix, those thin bands
    // count for half, and the adjusted interval (19.2 points, lower end −0.5) reaches zero.
    const a: StyleVerdictAgent = { agent_user_id: 'a', numerator: 165, denominator: 312, bands: { first_dial: count(160, 300), second_third: count(5, 12) } };
    const b: StyleVerdictAgent = { agent_user_id: 'b', numerator: 74, denominator: 312, bands: { first_dial: count(4, 12), second_third: count(70, 300) } };
    const v = verdict(a, b);
    expect(v.interval![0]).toBeGreaterThan(0);
    expect(v.adjusted_gap!).toBeGreaterThan(MIN_GAP);
    expect(v.adjusted_interval![0]).toBeLessThan(0);
    expect(v).toMatchObject({ code: 'not_clear', reason: 'mix_differs', weaker_agent_id: null });
  });

  it('the mix check can flip a raw gap\'s sign: still mix_differs', () => {
    const a: StyleVerdictAgent = { agent_user_id: 'a', numerator: 290, denominator: 1000, bands: { first_dial: count(270, 900), second_third: count(20, 100) } };
    const b: StyleVerdictAgent = { agent_user_id: 'b', numerator: 190, denominator: 1000, bands: { first_dial: count(35, 100), second_third: count(155, 900) } };
    const v = verdict(a, b);
    expect(v.gap).toBeCloseTo(0.1, 3);
    expect(v.adjusted_gap!).toBeLessThan(0);
    expect(v).toMatchObject({ code: 'not_clear', reason: 'mix_differs' });
  });

  it.each([
    ['an agent under the floor of 20', oneBand('a', 10, 19), oneBand('b', 5, 100), 14],
    ['fewer than six rated agents', oneBand('a', 60, 200), oneBand('b', 20, 200), 5],
  ])('too_few: %s; nothing compared', (_name, a, b, rated) => {
    expect(verdict(a, b, rated)).toEqual({
      code: 'too_few', reason: null, leading_agent_id: null, weaker_agent_id: null,
      gap: null, interval: null, adjusted_gap: null, adjusted_interval: null, notes: [],
      checks: { floor: 'fail', chance: 'not_reached', size: 'not_reached', mix: 'not_reached' },
    });
  });

  it('six rated agents and 20 conversations each are enough to compare', () => {
    expect(verdict(oneBand('a', 10, 20), oneBand('b', 2, 20), 6).code).not.toBe('too_few');
  });

  it('notes different hours above a 25-point gap in calls before 2:00 PM, on any verdict', () => {
    const at = (share: number) => ({ before_2pm_share: share });
    expect(verdict({ ...ANANYA, ...at(0.62) }, { ...ROHIT, ...at(0.36) }).notes).toEqual(['different_hours']);
    expect(verdict({ ...ANANYA, ...at(0.6) }, { ...ROHIT, ...at(0.35) }).notes).toEqual([]);
    expect(verdict({ ...ANANYA, ...at(0.6) }, ROHIT).notes).toEqual([]);
    expect(verdict(oneBand('a', 10, 19, at(0.9)), oneBand('b', 5, 100, at(0.1)), 14)).toMatchObject({ code: 'too_few', notes: ['different_hours'] });
  });

  it('equal rates: no leading agent, about level', () => {
    expect(verdict(oneBand('a', 200, 1000), oneBand('b', 200, 1000))).toMatchObject({ code: 'level', leading_agent_id: null, gap: 0 });
  });
});

describe('mergeMixBands and standardisedDifference (§5.2 step 4)', () => {
  const bands = (o: Partial<Record<StyleMixBand, [number, number]>>): StyleMixCounts =>
    Object.fromEntries(Object.entries(o).map(([k, [num, den]]) => [k, count(num, den)]));

  it('keeps every band where both agents have at least 10', () => {
    const groups = mergeMixBands(bands({ first_dial: [5, 10], second_third: [5, 10], fourth_plus: [5, 10], soft_phone: [5, 10] }),
      bands({ first_dial: [5, 10], second_third: [5, 10], fourth_plus: [5, 10], soft_phone: [5, 10] }));
    expect(groups.map((g) => g.bands)).toEqual([['first_dial'], ['second_third'], ['fourth_plus'], ['soft_phone']]);
  });

  it('merges a band under 10 for EITHER agent into the next band; the last band into the one before', () => {
    const a = bands({ first_dial: [3, 9], second_third: [5, 40], fourth_plus: [5, 40], soft_phone: [1, 30] });
    const b = bands({ first_dial: [5, 40], second_third: [5, 40], fourth_plus: [5, 40], soft_phone: [1, 4] });
    const groups = mergeMixBands(a, b);
    expect(groups.map((g) => g.bands)).toEqual([['first_dial', 'second_third'], ['fourth_plus', 'soft_phone']]);
    expect(groups[0]!.a).toEqual(count(8, 49));
    expect(groups[1]!.b).toEqual(count(6, 44));
  });

  it('merges until one group is left when the agents are thin everywhere', () => {
    const thin = bands({ first_dial: [1, 3], second_third: [1, 3], fourth_plus: [1, 3], soft_phone: [1, 3] });
    expect(mergeMixBands(thin, thin).map((g) => g.bands)).toEqual([['first_dial', 'second_third', 'fourth_plus', 'soft_phone']]);
  });

  it('one band: the weighted difference is the raw difference', () => {
    const r = standardisedDifference(bands({ first_dial: [30, 100] }), bands({ first_dial: [20, 100] }))!;
    expect(r.difference).toBeCloseTo(0.1, 12);
    const se = Math.sqrt((0.3 * 0.7) / 100 + (0.2 * 0.8) / 100);
    expect(r.interval[0]).toBeCloseTo(0.1 - 1.96 * se, 12);
  });

  it('weights each band by the two agents\' combined share of conversations', () => {
    const r = standardisedDifference(bands({ first_dial: [210, 700], second_third: [36, 300] }), bands({ first_dial: [84, 300], second_third: [70, 700] }))!;
    // Weights 0.5 and 0.5: (0.30 − 0.28) / 2 + (0.12 − 0.10) / 2.
    expect(r.difference).toBeCloseTo(0.02, 12);
  });

  it('null with no conversations at all', () => {
    expect(standardisedDifference({}, {})).toBeNull();
  });
});

describe('styleStanding (Compare\'s own clear_gap and stands_out)', () => {
  const metric: Pick<AgencyCompareMetricInfo, 'id' | 'ref' | 'definition'> = {
    id: 'promises_rate', ref: { kind: 'builtin', key: 'promises_rate' }, definition: COMPARE_BUILTIN_METRICS.promises_rate,
  };
  const fig = (agent: string, k: number, n: number) => ({ agent_user_id: agent, numerator: k, denominator: n, value: k / n, reportable: n >= 20 });
  const cohort = [fig('low', 30, 300), fig('high', 120, 300), ...Array.from({ length: 6 }, (_, i) => fig(`r${i}`, 60, 300))];

  it('below, above, or no clear gap', () => {
    expect(styleStanding({ metric, cohort }, 'low')).toBe('below');
    expect(styleStanding({ metric, cohort }, 'high')).toBe('above');
    expect(styleStanding({ metric, cohort }, 'r0')).toBe('no_clear_gap');
  });

  it('under Compare\'s six-agent guard: no clear gap', () => {
    expect(styleStanding({ metric, cohort: cohort.slice(0, 5) }, 'low')).toBe('no_clear_gap');
  });
});
