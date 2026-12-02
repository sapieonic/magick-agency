import { describe, expect, it } from 'vitest';
import { COMPARE_INTERVAL_Z } from '@magick-agency/contracts/api/agency/compare';
import { rateDifferenceInterval, wilsonInterval } from '../../../src/agent-compare/wilson';

describe('wilsonInterval', () => {
  it.each([
    // [successes, trials, low, high], worked by hand from the closed form at z = 1.96.
    [10, 20, 0.29929, 0.70071],
    [5, 29, 0.07598, 0.34549],
    [38, 196, 0.14464, 0.25489],
    [0, 25, 0, 0.13320],
    [25, 25, 0.86680, 1],
  ])('%i of %i → [%f, %f]', (k, n, low, high) => {
    const interval = wilsonInterval(k, n);
    expect(interval).not.toBeNull();
    expect(interval![0]).toBeCloseTo(low, 4);
    expect(interval![1]).toBeCloseTo(high, 4);
  });

  it('stays inside [0, 1] and holds the point estimate', () => {
    for (const [k, n] of [[0, 1], [1, 1], [1, 3], [99, 100], [1, 1000]] as const) {
      const [low, high] = wilsonInterval(k, n)!;
      expect(low).toBeGreaterThanOrEqual(0);
      expect(high).toBeLessThanOrEqual(1);
      expect(low).toBeLessThanOrEqual(k / n);
      expect(high).toBeGreaterThanOrEqual(k / n);
    }
  });

  it('narrows as the calls grow at the same rate', () => {
    const width = (k: number, n: number) => { const [a, b] = wilsonInterval(k, n)!; return b - a; };
    expect(width(20, 100)).toBeLessThan(width(2, 10));
    expect(width(200, 1000)).toBeLessThan(width(20, 100));
  });

  it('defaults to the contract z, and a wider z gives a wider interval', () => {
    expect(COMPARE_INTERVAL_Z).toBe(1.96);
    expect(wilsonInterval(10, 20, COMPARE_INTERVAL_Z)).toEqual(wilsonInterval(10, 20));
    const [a95, b95] = wilsonInterval(10, 20)!;
    const [a99, b99] = wilsonInterval(10, 20, 2.576)!;
    expect(a99).toBeLessThan(a95);
    expect(b99).toBeGreaterThan(b95);
  });

  it.each([
    [0, 0], [1, 0], [1, -5], [-1, 10], [11, 10], [Number.NaN, 10], [1, Number.POSITIVE_INFINITY],
  ])('null on %f of %f: nothing to measure, or a broken read', (k, n) => {
    expect(wilsonInterval(k, n)).toBeNull();
  });
});

describe('rateDifferenceInterval (docs/talking-style.md §5.2, §5.3)', () => {
  it.each([
    // §5.3, to one decimal of a point: the worked examples on the page.
    [212, 884, 131, 842, 0.084, 0.047, 0.121],
    [19, 96, 14, 88, 0.039, -0.074, 0.149],
  ])('%i of %i against %i of %i → %f, likely %f to %f', (kA, nA, kB, nB, d, low, high) => {
    const r = rateDifferenceInterval(kA, nA, kB, nB)!;
    expect(r.difference).toBeCloseTo(d, 3);
    expect(r.interval[0]).toBeCloseTo(low, 3);
    expect(r.interval[1]).toBeCloseTo(high, 3);
  });

  it('is built from the two Wilson intervals: lower uses A\'s low end and B\'s high end, upper the reverse', () => {
    const [lA, uA] = wilsonInterval(212, 884)!;
    const [lB, uB] = wilsonInterval(131, 842)!;
    const pA = 212 / 884;
    const pB = 131 / 842;
    const r = rateDifferenceInterval(212, 884, 131, 842)!;
    expect(r.interval[0]).toBeCloseTo(pA - pB - Math.hypot(pA - lA, uB - pB), 12);
    expect(r.interval[1]).toBeCloseTo(pA - pB + Math.hypot(uA - pA, pB - lB), 12);
  });

  it('is symmetric: swapping the rates negates the difference and mirrors the interval', () => {
    const ab = rateDifferenceInterval(19, 96, 14, 88)!;
    const ba = rateDifferenceInterval(14, 88, 19, 96)!;
    expect(ba.difference).toBeCloseTo(-ab.difference, 12);
    expect(ba.interval[0]).toBeCloseTo(-ab.interval[1], 12);
    expect(ba.interval[1]).toBeCloseTo(-ab.interval[0], 12);
  });

  it('holds the point difference inside its interval, and two equal rates straddle zero', () => {
    const r = rateDifferenceInterval(50, 100, 50, 100)!;
    expect(r.difference).toBe(0);
    expect(r.interval[0]).toBeLessThan(0);
    expect(r.interval[1]).toBeGreaterThan(0);
  });

  it.each([[0, 0, 5, 10], [5, 10, 0, 0], [11, 10, 1, 10]])('null when either rate has nothing to measure (%i/%i, %i/%i)', (kA, nA, kB, nB) => {
    expect(rateDifferenceInterval(kA, nA, kB, nB)).toBeNull();
  });
});
