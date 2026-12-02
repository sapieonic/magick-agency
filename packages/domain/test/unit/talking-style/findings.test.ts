import { describe, expect, it } from 'vitest';
import type { TalkingStyleFacetKey } from '@magick-agency/contracts/api/agency/coaching';
import {
  styleCoverageApart,
  styleEligibleConversations,
  styleFacetStatus,
  styleFindings,
  type StyleCoverage,
  type StyleFacetFigure,
  type StyleFindingsInput,
} from '../../../src/talking-style/findings';

/*
 * styleFindings (docs/talking-style.md §7.1, TS15). Mutation-checked: the coverage-ratio guard,
 * the 40-call floor, the six-agent guard, the ratio's denominator (eligible conversations, never
 * the calls too short to score).
 */

const share = (agent: string, k: number, n: number): StyleFacetFigure => ({ agent_user_id: agent, value: k / n, numerator: k, denominator: n, calls: n });
const seconds = (agent: string, median: number, calls = 100): StyleFacetFigure => ({ agent_user_id: agent, value: median, numerator: null, denominator: calls, calls });
/** Six other agents at 60% (300 of 500 each). */
const REST = Array.from({ length: 6 }, (_, i) => share(`r${i}`, 300, 500));
/** Coverage rows by status: `scored` of `eligible`, the rest of the eligible ones capped, plus `too_short`. */
const cov = (scored: number, eligible: number, too_short = 0): StyleCoverage => ({
  scored, older_version: 0, capped: eligible - scored, not_sampled: 0, unreadable: 0, queued: 0, too_short,
});
const EVEN: [StyleCoverage, StyleCoverage] = [cov(700, 900), cov(650, 850)];

const run = (facet: TalkingStyleFacetKey, cohort: StyleFacetFigure[], extra: Partial<StyleFindingsInput> = {}) =>
  styleFindings({ facets: [{ facet, cohort }], picked: ['x', 'y'], coverage: EVEN, ...extra });

const codes = (findings: ReturnType<typeof run>, agent: string) => findings.filter((f) => f.agent_user_id === agent).map((f) => f.code);

describe('styleFindings against the team', () => {
  it('behind_team: the interval wholly below the rest\'s pooled share by the facet\'s gap (Compare\'s clear_gap)', () => {
    const f = run('acknowledged', [share('x', 100, 250), share('y', 150, 250), ...REST]);
    const x = f.find((g) => g.agent_user_id === 'x' && g.code === 'behind_team')!;
    expect(x.value).toBeCloseTo(0.4, 12);
    expect(x.baseline).toBeCloseTo((150 + 1800) / (250 + 3000), 12);
    expect(x.interval![1]).toBeLessThan(x.baseline!);
    expect(x.count).toBe(250);
  });

  it('not_clear: a big enough gap whose interval still reaches the rest', () => {
    expect(codes(run('acknowledged', [share('x', 25, 50), share('y', 150, 250), ...REST]), 'x')).toEqual(['not_clear']);
  });

  it('ahead: the interval wholly above the rest by the gap (Compare\'s stands_out)', () => {
    expect(codes(run('acknowledged', [share('x', 150, 250), share('y', 200, 250), ...REST]), 'y')).toEqual(['ahead']);
  });

  it('a gap under the facet\'s smallest gap is nothing, however clear', () => {
    // 0.53 against 0.60 is 7 points; acknowledged needs 10.
    expect(codes(run('acknowledged', [share('x', 1590, 3000), share('y', 1800, 3000), ...REST]), 'x')).toEqual([]);
    // language_match needs 8: the same 7 points is still nothing, 9 is behind.
    expect(codes(run('language_match', [share('x', 1530, 3000), share('y', 1800, 3000), ...REST]), 'x')).toEqual(['behind_team', 'behind_other']);
  });

  it('GUARD six agents: with five rated, no team finding (the other agent can still be compared)', () => {
    const f = run('acknowledged', [share('x', 100, 250), share('y', 200, 250), ...REST.slice(0, 3)]);
    expect(codes(f, 'x')).toEqual(['behind_other']);
    expect(codes(f, 'y')).toEqual([]);
  });

  it('talk_share is judged on the share of calls inside the band, higher being better', () => {
    expect(codes(run('talk_share', [share('x', 55, 250), share('y', 150, 250), ...REST]), 'x')).toEqual(['behind_team', 'behind_other']);
  });

  it('longest_stretch: 1.5 × the cohort median is behind, from 1.25 × not clear, never ahead', () => {
    const cohort = (x: number, y = 40) => [seconds('x', x), seconds('y', y), ...Array.from({ length: 6 }, (_, i) => seconds(`r${i}`, 40))];
    expect(codes(run('longest_stretch', cohort(60)), 'x')).toEqual(['behind_team', 'behind_other']);
    expect(codes(run('longest_stretch', cohort(59)), 'x')).toEqual(['not_clear']);
    expect(codes(run('longest_stretch', cohort(49)), 'x')).toEqual([]);
    expect(codes(run('longest_stretch', cohort(40, 10)), 'y')).toEqual([]);
    const behind = run('longest_stretch', cohort(60)).find((g) => g.code === 'behind_team')!;
    expect([behind.value, behind.baseline, behind.interval]).toEqual([60, 40, null]);
  });
});

describe('styleFindings against the other agent', () => {
  it('behind_other: the difference wholly above zero by the gap; the interval is of value − baseline', () => {
    const f = run('acknowledged', [share('x', 150, 250), share('y', 200, 250), ...REST]);
    const b = f.find((g) => g.code === 'behind_other')!;
    expect(b).toMatchObject({ agent_user_id: 'x', facet: 'acknowledged', count: 250 });
    expect(b.value).toBeCloseTo(0.6, 12);
    expect(b.baseline).toBeCloseTo(0.8, 12);
    expect(b.interval![1]).toBeLessThan(0);
  });

  it('not when the other is under the floor', () => {
    expect(codes(run('acknowledged', [share('x', 150, 250), share('y', 35, 39), ...REST]), 'x')).toEqual([]);
  });
});

describe('the coverage guards (TS15)', () => {
  it('GUARD 40 calls: 39 is too few, 40 is judged', () => {
    const at = (n: number) => run('acknowledged', [share('x', Math.round(n * 0.2), n), share('y', 150, 250), ...REST]);
    expect(codes(at(39), 'x')).toEqual(['too_few']);
    expect(at(39).find((f) => f.code === 'too_few')).toMatchObject({ value: 39, baseline: 40, count: 39 });
    expect(codes(at(40), 'x')).toEqual(['behind_team', 'behind_other']);
  });

  it('GUARD the ratio: an analysed share just under half the other\'s withholds BOTH agents\' facets', () => {
    const cohort = [share('x', 100, 250), share('y', 200, 250), ...REST];
    const justOver: [StyleCoverage, StyleCoverage] = [cov(300, 1000), cov(600, 1000)];
    const justUnder: [StyleCoverage, StyleCoverage] = [cov(299, 1000), cov(600, 1000)];
    expect(codes(run('acknowledged', cohort, { coverage: justOver }), 'x')).toEqual(['behind_team', 'behind_other']);
    const under = run('acknowledged', cohort, { coverage: justUnder });
    expect(codes(under, 'x')).toEqual(['too_few']);
    expect(codes(under, 'y')).toEqual(['too_few']);
    // Either way round.
    expect(codes(run('acknowledged', cohort, { coverage: [justUnder[1], justUnder[0]] }), 'y')).toEqual(['too_few']);
  });

  it('GUARD the ratio is of ELIGIBLE conversations: calls too short to score never count against an agent (TS15)', () => {
    // A: 200 conversations, 120 under 30 s, 40 scored of the 80 eligible (50%). B: 200 long
    // conversations, 90 scored (45%). Of all conversations it would be 20% against 45%: apart.
    const a = cov(40, 80, 120);
    const b = cov(90, 200);
    expect(styleEligibleConversations(a)).toBe(80);
    expect(styleCoverageApart(a, b)).toBe(false);
    const cohort = [share('x', 16, 40), share('y', 54, 90), ...REST];
    expect(codes(run('acknowledged', cohort, { coverage: [a, b] }), 'x')).not.toContain('too_few');
    expect(codes(run('acknowledged', cohort, { coverage: [a, b] }), 'y')).not.toContain('too_few');
  });

  it('eligible: every status but too_short, older checklists, the cap, the sample, unreadable and queued included', () => {
    expect(styleEligibleConversations({ scored: 1, older_version: 2, capped: 4, not_sampled: 8, unreadable: 16, queued: 32, too_short: 64 })).toBe(63);
  });

  it('styleCoverageApart: half is enough; nothing analysed on both sides is not apart', () => {
    expect(styleCoverageApart(cov(300, 1000), cov(600, 1000))).toBe(false);
    expect(styleCoverageApart(cov(299, 1000), cov(600, 1000))).toBe(true);
    expect(styleCoverageApart(cov(0, 100), cov(0, 100))).toBe(false);
    expect(styleCoverageApart(cov(0, 0), cov(10, 100))).toBe(true);
  });

  it('styleFacetStatus: the same guards as a figure\'s reportable and withheld', () => {
    expect(styleFacetStatus({ value: 0.5, calls: 40 }, { judged: true, coverage_apart: false })).toEqual({ reportable: true, withheld: null });
    expect(styleFacetStatus({ value: 0.5, calls: 39 }, { judged: true, coverage_apart: false })).toEqual({ reportable: false, withheld: 'too_few' });
    expect(styleFacetStatus({ value: 0.5, calls: 400 }, { judged: true, coverage_apart: true })).toEqual({ reportable: false, withheld: 'coverage_apart' });
    expect(styleFacetStatus({ value: 0.5, calls: 400 }, { judged: false, coverage_apart: true })).toEqual({ reportable: true, withheld: null });
    expect(styleFacetStatus({ value: null, calls: 0 }, { judged: true, coverage_apart: false })).toEqual({ reportable: false, withheld: 'none_applicable' });
  });
});

describe('what is judged at all', () => {
  it('shown facets and demoted facets yield nothing (TS9, TS24)', () => {
    const cohort = [share('x', 100, 250), share('y', 200, 250), ...REST];
    expect(run('mood_shift', cohort)).toEqual([]);
    expect(run('acknowledged', cohort, { demoted: ['acknowledged'] })).toEqual([]);
  });

  it('orders agent, then facet catalog order, then code order', () => {
    const cohort = [share('x', 100, 250), share('y', 200, 250), ...REST];
    const f = styleFindings({
      facets: [{ facet: 'acknowledged', cohort }, { facet: 'opening_complete', cohort }],
      picked: ['x', 'y'], coverage: EVEN,
    });
    expect(f.map((g) => `${g.agent_user_id}:${g.facet}:${g.code}`)).toEqual([
      'x:opening_complete:behind_team', 'x:opening_complete:behind_other',
      'x:acknowledged:behind_team', 'x:acknowledged:behind_other',
      'y:opening_complete:ahead', 'y:acknowledged:ahead',
    ]);
  });
});
