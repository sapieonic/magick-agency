import { describe, expect, it } from 'vitest';
import type { AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import { planCoaching, type CoachingSnapshot } from '../../../../src/agency/coaching/assemble.js';
import { checkCoachingResult } from '../../../../src/agency/coaching/validate.js';
import type { StyleAgentCounts, StyleCoverageRow } from '../../../../src/db/repositories/agency.repository.js';

/*
 * TS15's coverage ratio through the answer the route serves (`planCoaching`, docs/talking-style.md
 * §7.1): each agent's analysed share is of their ELIGIBLE conversations, so calls too short to
 * score never hold a judged facet back as `coverage_apart`. Mutation-checked with
 * `styleEligibleConversations` counting `too_short` (the review's example turns red).
 */
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const CODES: AgencyCompareOutcomeCode[] = [{ code: 'will_pay', label: 'Will pay', is_success: false, requires_promise: true }];

const counts = (agent: string, scored: number, acknowledged: number): StyleAgentCounts => ({
  agent_user_id: agent,
  scored, timed: scored, opening_n: 0, opening_k: 0, right_party_n: 0, right_party_k: 0,
  open_question_early_n: 0, open_question_early_k: 0, acknowledged_n: scored, acknowledged_k: acknowledged,
  empathy_n: 0, empathy_k: 0, objection_calls: 0, objections_raised: 0, objections_answered: 0,
  language_match_n: 0, language_match_k: 0, commitment_asked_n: 0, commitment_asked_k: 0,
  next_step_confirmed_n: 0, next_step_confirmed_k: 0, stretch_n: 0, stretch_median: null,
  pauses_n: 0, pauses_sum: 0, share_n: 0, share_median: null, inband_k: 0, mood_n: 0, mood_calmer: 0,
});
const coverage = (agent: string, scored: number, capped: number, tooShort: number): StyleCoverageRow => ({
  agent_user_id: agent, scored, older_version: 0, too_short: tooShort, capped, not_sampled: 0, unreadable: 0, queued: 0,
});
const sources = (agent: string, promises: number, conversations: number) => ({
  agent_user_id: agent,
  roster: { attempts: conversations, connected: conversations, successes: 0, talk_seconds: 0, wrapup_seconds: 0, measured_wrapups: 0, human_connects: conversations, first_dials: conversations },
  occupancy: null, rollup: null, promises: { promises, amount: 0, other_conversations: 0 }, callbacks: null, break_overruns: null,
});

/** The review's example: A 200 conversations, 120 under 30 s, 40 scored; B 200 all long, 90 scored. */
function snapshot(tooShortA: number): CoachingSnapshot {
  return {
    asOf: new Date('2026-12-01T12:00:00Z'),
    result: checkCoachingResult({ kind: 'builtin', key: 'promises_rate' }, CODES)!,
    cohort: [{ agent_user_id: A, sources: sources(A, 40, 200) }, { agent_user_id: B, sources: sources(B, 50, 200) }],
    names: new Map([[A, 'Ananya'], [B, 'Rohit']]),
    style: [counts(A, 40, 20), counts(B, 90, 60)],
    pace: [],
    links: [],
    band: null,
    stretchMedian: null,
    coverage: [coverage(A, 40, 200 - 40 - tooShortA, tooShortA), coverage(B, 90, 110, 0)],
    cappedDays: 0,
    mix: [
      { agent_user_id: A, band: 'first_dial', conversations: 200, conversions: 40, before_2pm: 100, talk_seconds: 20_000 },
      { agent_user_id: B, band: 'first_dial', conversations: 200, conversions: 50, before_2pm: 100, talk_seconds: 30_000 },
    ],
    demoted: [],
  };
}

const plan = (snap: CoachingSnapshot) => planCoaching(snap, { campaignId: 'c', from: '2026-11-01', to: '2026-11-28', timezone: 'Asia/Kolkata', picked: [A, B] })!;

describe('TS15\'s coverage ratio in the answer: of eligible conversations, never the calls too short to score', () => {
  it('120 of A\'s 200 conversations under 30 s: 40 of 80 eligible (50%) against 90 of 200 (45%) is not apart', () => {
    const r = plan(snapshot(120)).response;
    expect(r.agents[0].coverage).toMatchObject({ conversations: 200, scored: 40, too_short: 120, capped: 40 });
    for (const agent of r.agents) {
      expect(agent.facets.acknowledged).toMatchObject({ reportable: true, withheld: null });
    }
    expect(r.findings.some((f) => f.code === 'too_few' && f.facet === 'acknowledged')).toBe(false);
  });

  it('the same 40 scored with none too short (40 of 200 eligible, 20%) against 45% is apart: both withheld', () => {
    const r = plan(snapshot(0)).response;
    for (const agent of r.agents) expect(agent.facets.acknowledged).toMatchObject({ reportable: false, withheld: 'coverage_apart' });
    expect(r.findings.filter((f) => f.facet === 'acknowledged').map((f) => f.code)).toEqual(['too_few', 'too_few']);
  });
});
