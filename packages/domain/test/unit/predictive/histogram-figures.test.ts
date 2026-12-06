import { describe, expect, it } from 'vitest';
import { figuresFromHistograms, histogramSamples } from '../../../src/predictive/histogram-figures.js';

describe('histogramSamples', () => {
  it('spreads each bucket evenly inside its bounds, ascending', () => {
    expect(histogramSamples({ le: [10, 20, '+Inf'], count: [2, 3, 3] })).toEqual([2.5, 7.5, 15]);
  });

  it('places the +Inf bucket at infAt times the last finite bound', () => {
    expect(histogramSamples({ le: [10, '+Inf'], count: [0, 2] }, 2)).toEqual([20, 20]);
  });

  it('keeps every call: as many samples as the +Inf count, all inside their buckets', () => {
    const h = { le: [1, 5, 10, '+Inf'] as const, count: [3, 7, 7, 9] };
    const s = histogramSamples(h);
    expect(s).toHaveLength(9);
    expect(s.filter((x) => x <= 1)).toHaveLength(3);
    expect(s.filter((x) => x > 1 && x <= 5)).toHaveLength(4);
    expect(s.filter((x) => x > 10)).toHaveLength(2);
  });

  it('refuses counts that are not cumulative and mismatched lengths', () => {
    expect(() => histogramSamples({ le: [1, 2], count: [3, 2] })).toThrow(/cumulative/);
    expect(() => histogramSamples({ le: [1, 2], count: [3] })).toThrow(/same/);
  });
});

describe('figuresFromHistograms', () => {
  const base = {
    connectedHold: { le: [30, 60, '+Inf'] as const, count: [0, 4, 4] },
    unansweredHold: [{ le: [30, '+Inf'] as const, count: [6, 6] }, { le: [10, '+Inf'] as const, count: [2, 2] }],
    answerLatency: { le: [10, 20, '+Inf'] as const, count: [2, 4, 4] },
    wrapup: { le: [10, '+Inf'] as const, count: [4, 4] },
    dials: 12,
    agents: 5,
    periodSec: 3600,
  };

  it('answer probability is answered over dials', () => {
    expect(figuresFromHistograms(base).answerProbability).toBeCloseTo(4 / 12);
  });

  it('talk is the connected hold less the median time to answer, never below 1 s', () => {
    const f = figuresFromHistograms(base);
    // answer samples 2.5, 7.5, 12.5, 17.5 → median 10; holds 33.75, 41.25, 48.75, 56.25
    expect(f.connected.map((c) => c.talkSec)).toEqual([23.75, 31.25, 38.75, 46.25]);
    expect(f.talkSec).toBeCloseTo(140);
    const short = figuresFromHistograms({ ...base, connectedHold: { le: [5, '+Inf'], count: [2, 2] } });
    expect(short.connected.every((c) => c.talkSec === 1)).toBe(true);
  });

  it('pairs every wrap-up exactly once, and joins the unanswered outcomes ascending', () => {
    const f = figuresFromHistograms(base);
    expect(f.connected.map((c) => c.wrapupSec).sort()).toEqual([1.25, 3.75, 6.25, 8.75]);
    expect(f.noAnswerSec).toHaveLength(8);
    expect([...f.noAnswerSec]).toEqual([...f.noAnswerSec].sort((a, b) => a - b));
    expect(f).toMatchObject({ dials: 12, agents: 5, periodSec: 3600 });
  });
});

describe('histogramSamples on counts from increase() and on a +Inf-only histogram', () => {
  it('fractional cumulative counts give as many samples as their rounded total, never more', () => {
    expect(histogramSamples({ le: [1, 2, 3, 4, '+Inf'], count: [0.5, 1, 1.5, 2, 2] })).toHaveLength(2);
  });

  it('refuses calls in +Inf with no finite bound to place them by', () => {
    expect(() => histogramSamples({ le: ['+Inf'], count: [3] })).toThrow(/no finite bound/);
    expect(histogramSamples({ le: ['+Inf'], count: [0] })).toEqual([]);
  });
});
