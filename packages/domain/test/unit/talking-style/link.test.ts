import { describe, expect, it } from 'vitest';
import { bandedRateDifference, styleLink, styleTalkShareBand, styleTalkShareBandOf, type StyleLinkAgentArms, type StyleLinkBand } from '../../../src/talking-style/link';
import { rateDifferenceInterval } from '../../../src/agent-compare/wilson';

/* styleLink (docs/talking-style.md §6.1) and the talk-share band (§6.2). */

const c = (numerator: number, denominator: number) => ({ numerator, denominator });
const band = (w: [number, number], wo: [number, number]): StyleLinkBand => ({ with: c(...w), without: c(...wo) });
const agent = (id: string, w: [number, number], wo: [number, number]): StyleLinkAgentArms => ({ agent_user_id: id, with: c(...w), without: c(...wo) });

/** Three agents with 30+ calls in each arm, all converting more with the habit. */
const AGREE = [agent('a', [12, 40], [5, 40]), agent('b', [12, 40], [5, 40]), agent('c', [12, 40], [5, 40])];

describe('styleLink (§6.1)', () => {
  it('linked: a clear difference of 3 points or more, most agents agreeing', () => {
    const l = styleLink({ facet: 'open_question_early', bands: [band([300, 1000], [150, 1000])], agents: AGREE });
    expect(l.status).toBe('linked');
    expect(l.with).toEqual({ numerator: 300, denominator: 1000, rate: 0.3 });
    expect(l.without).toEqual({ numerator: 150, denominator: 1000, rate: 0.15 });
    expect(l.difference).toBeCloseTo(0.15, 12);
    // One band: the banded interval IS rateDifferenceInterval.
    expect(l.interval).toEqual(rateDifferenceInterval(300, 1000, 150, 1000)!.interval);
  });

  it('arm size: 99 calls in an arm is not enough; 100 is', () => {
    expect(styleLink({ facet: 'acknowledged', bands: [band([40, 99], [10, 400])], agents: AGREE }).status).toBe('not_enough');
    expect(styleLink({ facet: 'acknowledged', bands: [band([40, 100], [10, 400])], agents: AGREE }).status).toBe('linked');
  });

  it('the interval must clear zero', () => {
    const l = styleLink({ facet: 'acknowledged', bands: [band([24, 100], [20, 100])], agents: AGREE });
    expect(l.interval![0]).toBeLessThan(0);
    expect(l.status).toBe('not_linked');
  });

  it('a clear difference under 3 points is not linked', () => {
    const l = styleLink({ facet: 'acknowledged', bands: [band([2050, 10_000], [1800, 10_000])], agents: AGREE });
    expect(l.interval![0]).toBeGreaterThan(0);
    expect(l.difference).toBeCloseTo(0.025, 12);
    expect(l.status).toBe('not_linked');
  });

  it('two in three agents: 2 of 3 agreeing is enough, 1 of 3 is not; agents under 30 in an arm do not count', () => {
    const against = agent('x', [5, 40], [12, 40]);
    const thin = agent('t', [1, 29], [20, 400]);
    const bands = [band([300, 1000], [150, 1000])];
    expect(styleLink({ facet: 'acknowledged', bands, agents: [AGREE[0]!, AGREE[1]!, against, thin] }).status).toBe('linked');
    expect(styleLink({ facet: 'acknowledged', bands, agents: [AGREE[0]!, against, { ...against, agent_user_id: 'y' }] }).status).toBe('not_linked');
    expect(styleLink({ facet: 'acknowledged', bands, agents: [thin] }).status).toBe('not_enough');
  });

  it('call length: a pooled gap that is only long calls having more of everything is not linked', () => {
    // Short calls: 10% either way. Long calls: 40% either way. Long calls mostly have the habit.
    const bands = [band([10, 100], [90, 900]), band([360, 900], [40, 100])];
    const l = styleLink({ facet: 'acknowledged', bands, agents: AGREE });
    expect(l.with.rate! - l.without.rate!).toBeCloseTo(0.24, 12);
    expect(l.difference).toBeCloseTo(0, 12);
    expect(l.status).toBe('not_linked');
  });

  it('outcome-adjacent facets are adjacent whatever the arithmetic (TS14)', () => {
    const l = styleLink({ facet: 'commitment_asked', bands: [band([300, 1000], [150, 1000])], agents: AGREE });
    expect(l.status).toBe('adjacent');
    expect(l.difference).toBeCloseTo(0.15, 12);
  });

  it('bands with an empty arm are left out and the weights re-normalised', () => {
    const r = bandedRateDifference([band([30, 100], [20, 100]), band([5, 10], [0, 0])])!;
    expect(r.difference).toBeCloseTo(0.1, 12);
    expect(bandedRateDifference([band([0, 0], [1, 2])])).toBeNull();
    expect(styleLink({ facet: 'acknowledged', bands: [], agents: AGREE })).toMatchObject({ status: 'not_enough', difference: null, interval: null });
  });
});

describe('styleTalkShareBand (§6.2)', () => {
  it('the middle half of converting calls\' talk share', () => {
    const b = styleTalkShareBand([0.7, 0.3, 0.5, 0.4, 0.6])!;
    expect(b.low).toBeCloseTo(0.4, 12);
    expect(b.high).toBeCloseTo(0.6, 12);
  });

  it('widened about its middle to 10 points, inside [0, 1]', () => {
    const b = styleTalkShareBand([0.5, 0.52, 0.53, 0.54])!;
    expect(b.high - b.low).toBeCloseTo(0.1, 12);
    expect((b.low + b.high) / 2).toBeCloseTo((0.515 + 0.5325) / 2, 12);
    const top = styleTalkShareBand([0.99, 1, 1])!;
    expect(top.low).toBeCloseTo(0.9, 12);
    expect(top.high).toBeCloseTo(1, 12);
  });

  it('null with no converting call', () => {
    expect(styleTalkShareBand([])).toBeNull();
  });

  it('styleTalkShareBandOf takes the two percentiles the server read in SQL, and widens alike', () => {
    expect(styleTalkShareBandOf(0.4, 0.6)).toEqual({ low: 0.4, high: 0.6 });
    const narrow = styleTalkShareBandOf(0.515, 0.5325)!;
    expect(narrow.high - narrow.low).toBeCloseTo(0.1, 12);
    expect((narrow.low + narrow.high) / 2).toBeCloseTo((0.515 + 0.5325) / 2, 12);
    expect(styleTalkShareBandOf(null, 0.6)).toBeNull();
    expect(styleTalkShareBandOf(0.4, null)).toBeNull();
  });
});
