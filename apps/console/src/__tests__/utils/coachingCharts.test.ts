import { describe, it, expect } from 'vitest';
import {
  DOT_OFFSET,
  DOT_RADIUS,
  TRACK_HEIGHT,
  facetScaleMax,
  headlineGeometry,
  niceAxisMax,
  progressGeometry,
  rateAxisMax,
  talkSplit,
  trackGeometry,
} from '../../utils/coaching/coachingCharts';

/**
 * Coaching's charts are drawn to scale (`docs/talking-style.md` §8.3, §8.8): every mark's position
 * is the figure's share of the axis, the axis holds every mark, and nothing is coloured by the team.
 */

describe('axes', () => {
  it('tops a rate axis at the next 10 points past the largest mark', () => {
    expect(rateAxisMax(0.269)).toBe(0.3);
    expect(rateAxisMax(0.34)).toBe(0.4);
    expect(rateAxisMax(0.95)).toBe(1);
    expect(rateAxisMax(0)).toBe(0.1);
  });

  it('tops any other unit at a clean number past the largest figure', () => {
    expect(niceAxisMax(74)).toBe(100);
    expect(niceAxisMax(168)).toBe(200);
    expect(niceAxisMax(0.7)).toBe(1);
    expect(niceAxisMax(0)).toBe(1);
  });

  it('runs a share facet from 0 to 100%, and a time facet past its figures', () => {
    expect(facetScaleMax('opening_complete', [0.2, 0.3])).toBe(1);
    expect(facetScaleMax('longest_stretch', [38, 74, 55, null])).toBe(100);
  });
});

describe('the headline (Region D)', () => {
  const rows = [
    { value: 0.24, reportable: true, interval: [0.213, 0.269] as [number, number] },
    { value: 0.156, reportable: true, interval: [0.133, 0.182] as [number, number] },
  ];

  it('draws both bars from 0 on one axis, to scale, with each likely range and the team', () => {
    const g = headlineGeometry({ width: 608, rows, team: 0.206 });
    expect(g.max).toBe(0.3);
    const scale = (v: number) => g.left + ((g.right - g.left) * v) / g.max;
    expect(g.rows[0]!.barWidth).toBeCloseTo(scale(0.24) - g.left, 0);
    expect(g.rows[1]!.barWidth).toBeCloseTo(scale(0.156) - g.left, 0);
    // Ratios hold: the longer bar is 24 / 15.6 times the shorter.
    expect(g.rows[0]!.barWidth! / g.rows[1]!.barWidth!).toBeCloseTo(0.24 / 0.156, 1);
    expect(g.rows[0]!.whisker!.x1).toBeCloseTo(scale(0.213), 0);
    expect(g.rows[0]!.whisker!.x2).toBeCloseTo(scale(0.269), 0);
    expect(g.teamX).toBeCloseTo(scale(0.206), 0);
    expect(g.ticks.map((t) => t.value)).toEqual([0, 0.1, 0.2, 0.3]);
    // Every mark inside the SVG.
    for (const row of g.rows) expect(row.whisker!.x2).toBeLessThanOrEqual(g.width);
  });

  it('draws no bar for an agent under the floor, and no team line when there is none', () => {
    const g = headlineGeometry({ width: 400, rows: [rows[0]!, { value: null, reportable: false, interval: null }], team: null });
    expect(g.rows[1]!.barWidth).toBeNull();
    expect(g.teamX).toBeNull();
  });
});

describe('a facet’s track (Region F)', () => {
  it('places the band, the median and both dots to scale, the dots apart so equal figures both show', () => {
    const g = trackGeometry({
      width: 212,
      max: 1,
      band: { p25: 0.76, median: 0.82, p75: 0.87 },
      dots: [
        { value: 0.88, interval: [0.85, 0.9] },
        { value: 0.61, interval: [0.57, 0.65] },
      ],
    });
    const x = (v: number) => g.x0 + (g.x1 - g.x0) * v;
    expect(g.x0).toBe(DOT_RADIUS + 1);
    expect(g.band!.x).toBeCloseTo(x(0.76), 0);
    expect(g.band!.width).toBeCloseTo(x(0.87) - x(0.76), 0);
    expect(g.median!.x).toBeCloseTo(x(0.82), 0);
    expect(g.dots[0]!.cx).toBeCloseTo(x(0.88), 0);
    expect(g.dots[1]!.cx).toBeCloseTo(x(0.61), 0);
    expect(g.dots[0]!.whisker).toEqual({ x1: expect.closeTo(x(0.85), 0), x2: expect.closeTo(x(0.9), 0) });
    expect(g.dots[0]!.cy).toBe(TRACK_HEIGHT / 2 - DOT_OFFSET);
    expect(g.dots[1]!.cy).toBe(TRACK_HEIGHT / 2 + DOT_OFFSET);
  });

  it('draws no dot without a figure, and no band without the team', () => {
    const g = trackGeometry({ width: 200, max: 100, band: null, dots: [{ value: null, interval: null }, { value: 74, interval: null }] });
    expect(g.dots[0]).toBeNull();
    expect(g.dots[1]!.cx).toBeCloseTo(g.x0 + (g.x1 - g.x0) * 0.74, 0);
    expect(g.band).toBeNull();
    expect(g.median).toBeNull();
  });

  it('keeps a figure past the top of the scale at the track’s end', () => {
    const g = trackGeometry({ width: 200, max: 1, band: null, dots: [{ value: 1.4, interval: null }] });
    expect(g.dots[0]!.cx).toBe(g.x1);
  });
});

describe('a plan’s progress (S5)', () => {
  const weeks = [
    { offset: -2, value: 0.5, interval: null, hollow: false },
    { offset: -1, value: 0.53, interval: null, hollow: false },
    { offset: 0, value: 0.52, interval: [0.47, 0.57] as [number, number], hollow: false },
    { offset: 1, value: 0.58, interval: null, hollow: true },
    { offset: 2, value: 0.63, interval: [0.57, 0.69] as [number, number], hollow: false },
  ];

  it('draws weeks evenly, a share from 0 to 100%, the aim and the band to scale, and hollow points', () => {
    const g = progressGeometry({ width: 300, height: 150, share: true, weeks, band: { low: 0.6, high: 0.71 }, aim: 0.6 });
    const y = (v: number) => g.plotBottom - (g.plotBottom - g.plotTop) * v;
    expect(g.max).toBe(1);
    expect(g.xs[0]).toBe(g.plotLeft);
    expect(g.xs[4]).toBe(g.plotRight);
    expect(g.xs[2]! - g.xs[1]!).toBeCloseTo(g.xs[1]! - g.xs[0]!, 0);
    expect(g.points[4]!.y).toBeCloseTo(y(0.63), 0);
    expect(g.points[4]!.whisker).toEqual({ y1: expect.closeTo(y(0.69), 0), y2: expect.closeTo(y(0.57), 0) });
    expect(g.points[3]!.hollow).toBe(true);
    expect(g.aimY).toBeCloseTo(y(0.6), 0);
    expect(g.band!.y).toBeCloseTo(y(0.71), 0);
    expect(g.band!.height).toBeCloseTo(y(0.6) - y(0.71), 0);
    expect(g.startX).toBe(g.xs[2]);
    expect(g.path.startsWith('M')).toBe(true);
  });

  it('breaks the line on a week with no figure', () => {
    const g = progressGeometry({ width: 300, height: 150, share: true, weeks: [weeks[0]!, { ...weeks[1]!, value: null }, weeks[2]!], band: null, aim: null });
    expect(g.points[1]).toBeNull();
    expect(g.path.match(/M/g)).toHaveLength(2);
  });
});

describe('the call page’s talk split (S3)', () => {
  it('splits a bar by the agent’s share, with a 2px gap', () => {
    expect(talkSplit(0.68, 302)).toEqual({ agent: 204, customer: 96, gap: 2 });
    expect(talkSplit(1, 300)).toEqual({ agent: 300, customer: 0, gap: 0 });
  });
});
