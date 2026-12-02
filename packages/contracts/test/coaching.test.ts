import { describe, expect, it } from 'vitest';
import {
  COACHING_RESULT_BUILTIN_KEYS,
  STYLE_CALL_KINDS,
  STYLE_CALL_STATUSES,
  STYLE_CAP_TAKEN_STATUSES,
  STYLE_MIN_COVERAGE_RATIO,
  STYLE_MIN_SCORED_CALLS,
  STYLE_MIN_TALK_SECONDS,
  STYLE_LINK_MIN_ARM,
  STYLE_MEASURE_VERSION,
  STYLE_POINTERS_MAX,
  STYLE_RUBRIC_VERSION,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  TALKING_STYLE_MODEL_FACET_KEYS,
  coachingResultDefinition,
  coachingResultProblem,
  coachingWindowProblem,
  isJudgedStyleFacet,
  type AgencyCoachingQuery,
  type AgencyCoachingResultRef,
  type AgencyCoachingVerdict,
  type StyleCallKind,
} from '../src/api/agency/coaching';
import type * as Coaching from '../src/api/agency/coaching';
import { COMPARE_MIN_RATED_COHORT } from '../src/api/agency/compare';
import { AgencyApi } from '../src/index';
import type { Equals } from './type-equals';

/*
 * Talking style coaching's contract (docs/talking-style.md §4.2, §10.1; decisions D1–D15). The
 * catalog and the vocabularies are snapshots written out by hand: a change is a deliberate edit here.
 */

// ── Type-level guards (fail `pnpm lint`) ─────────────────────────────────────

// D4: the result is REQUIRED; the supervisor always chooses.
const _resultRequired: Equals<AgencyCoachingQuery['result'], AgencyCoachingResultRef> = true;
// @ts-expect-error a query without a result is not a query (D4).
const _noResult: AgencyCoachingQuery = { campaign_id: 'c', agent_ids: ['a', 'b'], from: '2026-11-01', to: '2026-11-28', timezone: 'Asia/Kolkata' };
// TS1, D6: exactly two agents.
const _twoAgents: Equals<AgencyCoachingQuery['agent_ids'], [string, string]> = true;
// D5: the verdict names the weaker agent.
const _weaker: Equals<AgencyCoachingVerdict['weaker_agent_id'], string | null> = true;
// D7: dialler and soft phone only, never inbound.
const _callKinds: Equals<StyleCallKind, 'campaign' | 'manual'> = true;
// A result is promises, success or a higher-is-better outcome set.
// @ts-expect-error a neutral outcome set is not a result (TS6).
const _neutralSet: AgencyCoachingResultRef = { kind: 'outcomes', codes: ['will_pay'], better: 'neutral' };
// @ts-expect-error a built-in that is not an outcome rate is not a result.
const _avgCall: AgencyCoachingResultRef = { kind: 'builtin', key: 'avg_call' };
// D1: no agent's view in this release. Each of these fails lint the day it is added (the
// expect-error goes unused), so adding one is a deliberate edit here, with the agent's view.
// @ts-expect-error no My coaching answer (D1).
type _NoMyCoaching = Coaching.AgencyMyCoaching;
// @ts-expect-error a plan is not shared with the agent in this release (D1).
type _NoSharedAt = Coaching.AgencyCoachingPlan['shared_at'];
// @ts-expect-error nor acknowledged by them (D1).
type _NoAcknowledgedAt = Coaching.AgencyCoachingPlan['acknowledged_at'];
// D9: no conduct flag on a call.
// @ts-expect-error no conduct flag (D9).
type _NoConductFlag = Coaching.AgencyCallStyle['conduct_flag'];
void [_resultRequired, _noResult, _twoAgents, _weaker, _callKinds, _neutralSet, _avgCall];

describe('the facet catalog (§4.2)', () => {
  it('is fourteen facets in page order, every one defined (SNAPSHOT)', () => {
    expect([...TALKING_STYLE_FACET_KEYS]).toEqual([
      'opening_complete', 'right_party', 'talk_share', 'longest_stretch', 'pace_wpm', 'long_pauses',
      'open_question_early', 'acknowledged', 'empathy_shown', 'objections_answered', 'language_match',
      'commitment_asked', 'next_step_confirmed', 'mood_shift',
    ]);
    expect(Object.keys(TALKING_STYLE_FACETS)).toEqual([...TALKING_STYLE_FACET_KEYS]);
    expect(Object.isFrozen(TALKING_STYLE_FACETS)).toBe(true);
  });

  it('kinds, directions, gaps and sources (SNAPSHOT, written out by hand)', () => {
    const table = Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((k) => {
      const d = TALKING_STYLE_FACETS[k];
      return [k, [d.group, d.kind, d.adjacent, d.unit, d.better, d.min_gap, d.min_ratio, d.source, d.counted_over]];
    }));
    expect(table).toEqual({
      opening_complete: ['opening', 'judged', false, 'share', 'higher', 0.08, null, 'model', 'scored_calls'],
      right_party: ['opening', 'judged', false, 'share', 'higher', 0.08, null, 'model', 'applicable_calls'],
      talk_share: ['balance', 'judged', false, 'share', 'band', 0.15, null, 'measured', 'scored_calls'],
      longest_stretch: ['balance', 'judged', false, 'seconds', 'lower', null, 1.5, 'measured', 'timed_calls'],
      pace_wpm: ['balance', 'shown', false, 'wpm', 'none', null, null, 'measured', 'timed_calls'],
      long_pauses: ['balance', 'shown', false, 'per_call', 'none', null, null, 'measured', 'timed_calls'],
      open_question_early: ['finding_out', 'judged', false, 'share', 'higher', 0.1, null, 'model', 'scored_calls'],
      acknowledged: ['listening', 'judged', false, 'share', 'higher', 0.1, null, 'model', 'scored_calls'],
      empathy_shown: ['listening', 'judged', false, 'share', 'higher', 0.1, null, 'model', 'hardship_calls'],
      objections_answered: ['handling', 'judged', false, 'share', 'higher', 0.1, null, 'model', 'objection_calls'],
      language_match: ['handling', 'judged', false, 'share', 'higher', 0.08, null, 'model', 'scored_calls'],
      commitment_asked: ['closing', 'judged', true, 'share', 'higher', 0.1, null, 'model', 'scored_calls'],
      next_step_confirmed: ['closing', 'judged', true, 'share', 'higher', 0.1, null, 'model', 'scored_calls'],
      mood_shift: ['customer', 'shown', false, 'share', 'none', null, null, 'derived', 'mood_calls'],
    });
  });

  it('eleven judged (two outcome-adjacent), three shown only; no conduct flag (D9)', () => {
    const judged = TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'judged');
    expect(judged).toHaveLength(11);
    expect(TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'shown')).toEqual(['pace_wpm', 'long_pauses', 'mood_shift']);
    expect(TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].adjacent)).toEqual(['commitment_asked', 'next_step_confirmed']);
    expect(TALKING_STYLE_FACET_KEYS as readonly string[]).not.toContain('conduct_flag');
  });

  it('a shown facet has no direction and no gap; a judged one has exactly one of a gap or a ratio', () => {
    for (const k of TALKING_STYLE_FACET_KEYS) {
      const d = TALKING_STYLE_FACETS[k];
      if (d.kind === 'shown') {
        expect([d.better, d.min_gap, d.min_ratio], k).toEqual(['none', null, null]);
      } else {
        expect(d.better, k).not.toBe('none');
        expect((d.min_gap === null) !== (d.min_ratio === null), k).toBe(true);
      }
    }
  });

  it('the model facets are exactly the catalog\'s `model` source', () => {
    expect([...TALKING_STYLE_MODEL_FACET_KEYS]).toEqual(TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].source === 'model'));
  });

  it('isJudgedStyleFacet: judged and not demoted', () => {
    expect(isJudgedStyleFacet('acknowledged')).toBe(true);
    expect(isJudgedStyleFacet('acknowledged', ['acknowledged'])).toBe(false);
    expect(isJudgedStyleFacet('pace_wpm')).toBe(false);
  });
});

describe('constants (§10.1, D8)', () => {
  it('versions, floors and limits (SNAPSHOT)', () => {
    expect({
      STYLE_RUBRIC_VERSION, STYLE_MEASURE_VERSION, STYLE_MIN_TALK_SECONDS, STYLE_MIN_SCORED_CALLS,
      STYLE_MIN_COVERAGE_RATIO, STYLE_LINK_MIN_ARM, STYLE_POINTERS_MAX,
    }).toEqual({
      STYLE_RUBRIC_VERSION: 1, STYLE_MEASURE_VERSION: 1, STYLE_MIN_TALK_SECONDS: 30, STYLE_MIN_SCORED_CALLS: 40,
      STYLE_MIN_COVERAGE_RATIO: 0.5, STYLE_LINK_MIN_ARM: 100, STYLE_POINTERS_MAX: 3,
    });
    // The six-agent guard is Compare's own, not a second constant (TS2).
    expect(COMPARE_MIN_RATED_COHORT).toBe(6);
  });

  it('call kinds are dialler and soft phone, never inbound (D7); statuses include capped and not_sampled', () => {
    expect([...STYLE_CALL_KINDS]).toEqual(['campaign', 'manual']);
    expect([...STYLE_CALL_STATUSES]).toEqual(['queued', 'scored', 'no_speakers', 'too_short', 'capped', 'not_sampled', 'failed']);
    // The daily cap counts the calls TAKEN: queued and every reading's outcome, never those decided at enqueue.
    expect([...STYLE_CAP_TAKEN_STATUSES]).toEqual(['queued', 'scored', 'no_speakers', 'failed']);
  });

  it('is in the console layer, as Compare is', () => {
    expect(AgencyApi.TALKING_STYLE_FACETS).toBe(TALKING_STYLE_FACETS);
    expect(AgencyApi.coachingResultProblem).toBe(coachingResultProblem);
  });
});

describe('the result (TS6, D4)', () => {
  it('offers promises and success as built-ins', () => {
    expect([...COACHING_RESULT_BUILTIN_KEYS]).toEqual(['promises_rate', 'success_rate']);
  });

  it.each([
    [{ kind: 'builtin', key: 'promises_rate' }, null],
    [{ kind: 'builtin', key: 'success_rate' }, null],
    [{ kind: 'outcomes', codes: ['will_pay', 'part_paid'], better: 'higher' }, null],
    [{ kind: 'outcomes', codes: ['will_pay'], better: 'higher', label: 'Will pay' }, null],
    [{ kind: 'outcomes', codes: ['refused'], better: 'lower' }, 'not_a_result'],
    [{ kind: 'outcomes', codes: ['refused'], better: 'neutral' }, 'not_a_result'],
    [{ kind: 'builtin', key: 'avg_call' }, 'not_a_result'],
    [{ kind: 'builtin', key: 'connect_rate' }, 'not_a_result'],
    [{ kind: 'builtin', key: 'nope' }, 'key_unknown'],
    [{ kind: 'outcomes', codes: [], better: 'higher' }, 'codes_empty'],
    [{ kind: 'outcomes', codes: ['Will Pay'], better: 'higher' }, 'code_malformed'],
    [{ kind: 'metric' }, 'kind_invalid'],
  ])('%j → %s', (ref, problem) => {
    expect(coachingResultProblem(ref as AgencyCoachingResultRef)).toBe(problem);
  });

  it('takes its smallest gap from Compare\'s catalog: five points on every result', () => {
    expect(coachingResultDefinition({ kind: 'builtin', key: 'promises_rate' }).min_gap).toBe(0.05);
    expect(coachingResultDefinition({ kind: 'builtin', key: 'success_rate' }).min_gap).toBe(0.05);
    const set = coachingResultDefinition({ kind: 'outcomes', codes: ['will_pay'], better: 'higher' });
    expect(set).toMatchObject({ unit: 'rate', better: 'higher', min_gap: 0.05, min_denominator: 20 });
  });

  it('the window is the reports\' rule', () => {
    expect(coachingWindowProblem('2026-11-01', '2026-11-28')).toBeNull();
    expect(coachingWindowProblem('2026-11-28', '2026-11-01')).toBe('coaching_window_invalid');
    expect(coachingWindowProblem('2026-09-01', '2026-11-28')).toBe('coaching_window_invalid');
  });
});
