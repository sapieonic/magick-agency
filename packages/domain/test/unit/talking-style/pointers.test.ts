import { describe, expect, it } from 'vitest';
import type { AgencyStyleFinding, StyleLinkStatus, TalkingStyleFacetKey } from '@magick-agency/contracts/api/agency/coaching';
import { stylePointers, styleShortfall, type StylePointersInput } from '../../../src/talking-style/pointers';

/*
 * stylePointers (docs/talking-style.md §7.2, TS14, TS16). Mutation-checked: `behind_other` alone is
 * never a pointer; at most three; linked before adjacent.
 */

const finding = (agent: string, facet: TalkingStyleFacetKey, code: AgencyStyleFinding['code'], value: number, baseline: number | null = null): AgencyStyleFinding => ({
  code, agent_user_id: agent, facet, value, baseline, interval: null, count: 400,
});

/** §8.3's Rohit: the team medians and Rohit's figures. */
const MEDIAN: Partial<Record<TalkingStyleFacetKey, number>> = {
  opening_complete: 0.82, talk_share: 0.49, open_question_early: 0.58, acknowledged: 0.61, empathy_shown: 0.55,
  objections_answered: 0.66, commitment_asked: 0.72, next_step_confirmed: 0.6, right_party: 0.91, language_match: 0.96,
};
const link = (status: StyleLinkStatus, difference: number | null = null) => ({ status, difference });
const LINKS: StylePointersInput['links'] = {
  open_question_early: link('linked', 0.094),
  objections_answered: link('linked', 0.1),
  talk_share: link('linked', 0.08),
  opening_complete: link('not_linked', 0.01),
  acknowledged: link('linked', 0.05),
  empathy_shown: link('not_enough'),
  commitment_asked: link('adjacent', 0.2),
  next_step_confirmed: link('adjacent', 0.2),
};
const ROHIT_BEHIND = [
  finding('rohit', 'opening_complete', 'behind_team', 0.61, 0.8),
  finding('rohit', 'talk_share', 'behind_team', 0.22, 0.5),
  finding('rohit', 'open_question_early', 'behind_team', 0.34, 0.6),
  finding('rohit', 'empathy_shown', 'behind_team', 0.41, 0.56),
  finding('rohit', 'objections_answered', 'behind_team', 0.52, 0.67),
  finding('rohit', 'commitment_asked', 'behind_team', 0.58, 0.73),
  finding('rohit', 'next_step_confirmed', 'behind_team', 0.44, 0.61),
];
const FIGURES: StylePointersInput['figures'] = {
  rohit: { right_party: { value: 0.9, reportable: true }, language_match: { value: 0.96, reportable: true }, opening_complete: { value: 0.61, reportable: true } },
  ananya: {
    right_party: { value: 0.93, reportable: true }, language_match: { value: 0.97, reportable: true },
    acknowledged: { value: 0.66, reportable: true }, open_question_early: { value: 0.71, reportable: true },
  },
};
const CLEAR = { code: 'clear', weaker_agent_id: 'rohit' } as const;

const run = (o: Partial<StylePointersInput> = {}) => stylePointers({
  verdict: CLEAR, picked: ['ananya', 'rohit'], findings: ROHIT_BEHIND, links: LINKS, team_median: MEDIAN, figures: FIGURES, ...o,
});

describe('stylePointers with a clear verdict (the weaker agent\'s)', () => {
  it('linked facets by plausible lift; then "Also worth a look" from the rest, adjacent ones not repeated', () => {
    const r = run();
    // Lifts: talk share (0.49 − 0.22) × 0.08 = 0.0216; open question (0.58 − 0.34) × 0.094 = 0.0226;
    // objections (0.66 − 0.52) × 0.10 = 0.014.
    expect(r.pointers).toEqual([
      { agent_user_id: 'rohit', facet: 'open_question_early', rank: 1, basis: 'linked' },
      { agent_user_id: 'rohit', facet: 'talk_share', rank: 2, basis: 'linked' },
      { agent_user_id: 'rohit', facet: 'objections_answered', rank: 3, basis: 'linked' },
    ]);
    // Not linked by the shortfall: opening (0.21), then empathy (0.14).
    expect(r.also).toEqual([{ agent_user_id: 'rohit', facet: 'opening_complete' }, { agent_user_id: 'rohit', facet: 'empathy_shown' }]);
  });

  it('adjacent facets come after linked ones, by the shortfall alone, and never by lift', () => {
    const r = run({ findings: ROHIT_BEHIND.filter((f) => f.facet !== 'talk_share' && f.facet !== 'objections_answered') });
    expect(r.pointers.map((p) => [p.facet, p.basis])).toEqual([
      // Shortfalls: next step 0.60 − 0.44 = 0.16, then a date and an amount 0.72 − 0.58 = 0.14.
      ['open_question_early', 'linked'], ['next_step_confirmed', 'adjacent'], ['commitment_asked', 'adjacent'],
    ]);
  });

  it('GUARD at most three pointers and two "also" lines', () => {
    const all = run({ links: { ...LINKS, opening_complete: link('linked', 0.05), empathy_shown: link('linked', 0.05) } });
    expect(all.pointers).toHaveLength(3);
    expect(all.also.map((a) => a.facet)).toEqual(['opening_complete', 'empathy_shown']);
  });

  it('GUARD behind the other agent alone is never a pointer (nor an "also" line)', () => {
    const onlyBehindOther = [finding('rohit', 'open_question_early', 'behind_other', 0.34, 0.71), finding('rohit', 'objections_answered', 'behind_other', 0.52, 0.74)];
    expect(run({ findings: onlyBehindOther })).toMatchObject({ pointers: [], also: [] });
  });

  it('"nothing differs": clear, but behind the team on nothing, gives no pointer', () => {
    expect(run({ findings: [] })).toMatchObject({ pointers: [], also: [] });
  });

  it('demoted facets are not pointers (TS24)', () => {
    expect(run({ demoted: ['open_question_early'] }).pointers.map((p) => p.facet)).toEqual(['talk_share', 'objections_answered', 'next_step_confirmed']);
  });

  it('the other agent\'s behind_team facets are not offered for the weaker one', () => {
    const r = run({ findings: [finding('ananya', 'acknowledged', 'behind_team', 0.4, 0.6)] });
    expect(r.pointers).toEqual([]);
  });
});

describe('stylePointers when nobody is clearly weaker ("Habits worth a look")', () => {
  it.each(['not_clear', 'level', 'too_few'] as const)('%s: either agent\'s behind_team facets, all tiers, at most three, no "also"', (code) => {
    const findings = [...ROHIT_BEHIND, finding('ananya', 'acknowledged', 'behind_team', 0.4, 0.6)];
    const r = run({ verdict: { code, weaker_agent_id: null }, findings });
    expect(r.pointers.map((p) => [p.agent_user_id, p.facet, p.basis])).toEqual([
      ['rohit', 'open_question_early', 'linked'], ['rohit', 'talk_share', 'linked'], ['rohit', 'objections_answered', 'linked'],
    ]);
    expect(r.also).toEqual([]);
  });

  it('practice pointers when no habit is linked', () => {
    const r = run({ verdict: { code: 'not_clear', weaker_agent_id: null }, findings: [finding('rohit', 'opening_complete', 'behind_team', 0.61), finding('ananya', 'empathy_shown', 'behind_team', 0.4)] });
    expect(r.pointers.map((p) => [p.agent_user_id, p.facet, p.basis, p.rank])).toEqual([
      ['rohit', 'opening_complete', 'practice', 1], ['ananya', 'empathy_shown', 'practice', 2],
    ]);
  });
});

describe('what is working (strengths)', () => {
  it('ahead facets first, by margin; then at or above the team\'s median with no gap; at most two', () => {
    const findings = [
      ...ROHIT_BEHIND,
      finding('ananya', 'objections_answered', 'ahead', 0.74, 0.62),
      finding('ananya', 'open_question_early', 'ahead', 0.71, 0.55),
    ];
    const r = run({ findings });
    expect(r.strengths.ananya).toEqual(['open_question_early', 'objections_answered']);
    // Rohit is ahead on nothing: the language (0.96, median 0.96) and the right person (0.90 against 0.91 is below).
    expect(r.strengths.rohit).toEqual(['language_match']);
  });

  it('a facet with any other finding for the agent is not a strength', () => {
    const r = run({ findings: [finding('ananya', 'right_party', 'not_clear', 0.93, 0.9)] });
    expect(r.strengths.ananya).toEqual(['open_question_early', 'acknowledged']);
  });
});

describe('styleShortfall', () => {
  it('share facets: the team median minus the agent, never negative', () => {
    expect(styleShortfall('acknowledged', 0.49, 0.61)).toBeCloseTo(0.12, 12);
    expect(styleShortfall('acknowledged', 0.7, 0.61)).toBe(0);
  });
  it('longest_stretch: the share by which the agent\'s median would have to shrink', () => {
    expect(styleShortfall('longest_stretch', 80, 40)).toBeCloseTo(0.5, 12);
    expect(styleShortfall('longest_stretch', 30, 40)).toBe(0);
  });
});
