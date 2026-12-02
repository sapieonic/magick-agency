import {
  COMPARE_BUILTIN_METRICS,
  compareMetricId,
  type AgencyCompareMetricInfo,
} from '@magick-agency/contracts/api/agency/compare';
import {
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  type AgencyCallStyle,
  type AgencyCoachingAgent,
  type AgencyCoachingOptions,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanDetail,
  type AgencyCoachingResponse,
  type AgencyCoachingResultRef,
  type AgencyStyleCohortFacet,
  type AgencyStyleEvidenceCall,
  type AgencyStyleFacetValue,
  type AgencyStyleLink,
  type StyleProgressCode,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';

/**
 * Talking style coaching wire fixtures (`packages/contracts/src/api/agency/coaching.ts`), with the
 * sample data of `docs/talking-style.md` §8.3: campaign "Personal loan EMI – November", Ananya Iyer
 * (slot 1) and Rohit Kulkarni (slot 2), 1 Nov to 28 Nov, promises.
 */

export const CAMPAIGN = 'camp-emi';
export const ANANYA = 'u-ananya';
export const ROHIT = 'u-rohit';
export const PROMISES: AgencyCoachingResultRef = { kind: 'builtin', key: 'promises_rate' };

export function resultInfo(ref: AgencyCoachingResultRef = PROMISES): AgencyCompareMetricInfo {
  return {
    id: compareMetricId(ref),
    ref,
    label: ref.kind === 'outcomes' ? (ref.label ?? 'Will pay') : null,
    definition: ref.kind === 'builtin' ? COMPARE_BUILTIN_METRICS[ref.key] : { ...COMPARE_BUILTIN_METRICS.success_rate, better: 'higher' },
    flaggable: true,
  };
}

export function coachingOptions(over: Partial<AgencyCoachingOptions> = {}): AgencyCoachingOptions {
  return {
    campaign_id: CAMPAIGN,
    campaign_name: 'Personal loan EMI – November',
    agents: [
      { agent_user_id: ANANYA, name: 'Ananya Iyer', conversations: 884, scored: 702, reportable: true, active: true },
      { agent_user_id: ROHIT, name: 'Rohit Kulkarni', conversations: 842, scored: 655, reportable: true, active: true },
      { agent_user_id: 'u-sana', name: 'Sana Qureshi', conversations: 610, scored: 480, reportable: true, active: true },
      { agent_user_id: 'u-farhan', name: 'Farhan Shaikh', conversations: 12, scored: 9, reportable: false, active: true },
    ],
    outcome_codes: [
      { code: 'ptp', label: 'Promise to pay', is_success: true, requires_promise: true },
      { code: 'paid', label: 'Paid', is_success: true, requires_promise: false },
      { code: 'refused', label: 'Refused', is_success: false, requires_promise: false },
    ],
    records_promises: true,
    records_calls: true,
    analysis_on: true,
    style_started_at: '2026-10-01T03:30:00.000Z',
    rubric_version: 1,
    ...over,
  };
}

/** A share facet's value. */
function share(numerator: number, denominator: number, interval: [number, number] | null = null, over: Partial<AgencyStyleFacetValue> = {}): AgencyStyleFacetValue {
  return {
    value: denominator > 0 ? numerator / denominator : null,
    numerator,
    denominator,
    calls: denominator,
    median: null,
    interval,
    reportable: denominator >= 40,
    withheld: denominator >= 40 ? null : 'too_few',
    ...over,
  };
}

function plain(value: number, calls: number): AgencyStyleFacetValue {
  return { value, numerator: null, denominator: calls, calls, median: null, interval: null, reportable: true, withheld: null };
}

/** The two agents' facets of §8.3 Region F. */
const FIGURES: Record<TalkingStyleFacetKey, [AgencyStyleFacetValue, AgencyStyleFacetValue, AgencyStyleCohortFacet]> = {
  opening_complete: [share(618, 702, [0.85, 0.9]), share(400, 655, [0.57, 0.65]), cohortOf(0.76, 0.82, 0.87, 0.81)],
  right_party: [share(653, 702, [0.91, 0.95]), share(590, 655, [0.88, 0.92]), cohortOf(0.88, 0.91, 0.94, 0.91)],
  talk_share: [share(428, 702, [0.57, 0.65], { median: 0.54 }), share(144, 655, [0.19, 0.25], { median: 0.68 }), cohortOf(0.38, 0.49, 0.6, 0.48)],
  longest_stretch: [plain(38, 690), plain(74, 640), cohortOf(36, 44, 55, null)],
  pace_wpm: [plain(142, 690), plain(168, 640), cohortOf(138, 150, 160, null)],
  long_pauses: [plain(0.5, 690), plain(0.4, 640), cohortOf(0.3, 0.5, 0.7, null)],
  open_question_early: [share(498, 702, [0.67, 0.74]), share(223, 655, [0.31, 0.38]), cohortOf(0.49, 0.58, 0.65, 0.57)],
  acknowledged: [share(463, 702, [0.62, 0.69]), share(321, 655, [0.45, 0.53]), cohortOf(0.55, 0.61, 0.66, 0.6)],
  empathy_shown: [share(151, 240, [0.57, 0.69]), share(87, 212, [0.35, 0.48]), cohortOf(0.48, 0.55, 0.61, 0.55)],
  objections_answered: [share(298, 402, [0.7, 0.78]), share(202, 388, [0.47, 0.57]), cohortOf(0.6, 0.66, 0.71, 0.66)],
  language_match: [share(681, 702, [0.95, 0.98]), share(629, 655, [0.94, 0.97]), cohortOf(0.94, 0.96, 0.97, 0.96)],
  commitment_asked: [share(569, 702, [0.78, 0.84]), share(380, 655, [0.54, 0.62]), cohortOf(0.66, 0.72, 0.78, 0.71)],
  next_step_confirmed: [share(484, 702, [0.65, 0.72]), share(288, 655, [0.4, 0.48]), cohortOf(0.54, 0.6, 0.66, 0.6)],
  mood_shift: [share(218, 702, [0.28, 0.35]), share(144, 655, [0.19, 0.25]), cohortOf(0.23, 0.27, 0.3, 0.27)],
};

function cohortOf(p25: number, median: number, p75: number, pooled: number | null): AgencyStyleCohortFacet {
  return { p25, median, p75, pooled, agents_rated: 14 };
}

function facetsOf(i: 0 | 1): Record<TalkingStyleFacetKey, AgencyStyleFacetValue> {
  return Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((k) => [k, FIGURES[k][i]])) as Record<TalkingStyleFacetKey, AgencyStyleFacetValue>;
}

function agent(i: 0 | 1, over: Partial<AgencyCoachingAgent> = {}): AgencyCoachingAgent {
  const [id, name, k, n, interval, firsts, before2, avg, scored] =
    i === 0
      ? ([ANANYA, 'Ananya Iyer', 212, 884, [0.213, 0.269], 0.52, 0.58, 192, 702] as const)
      : ([ROHIT, 'Rohit Kulkarni', 131, 842, [0.133, 0.182], 0.47, 0.51, 220, 655] as const);
  return {
    agent_user_id: id,
    agent_name: name,
    conversion: { value: k / n, numerator: k, denominator: n, reportable: true, interval: [interval[0], interval[1]], withheld: null },
    vs_team: i === 0 ? 'no_clear_gap' : 'below',
    coverage: { conversations: n, scored, older_version: 0, too_short: 20, capped: 60, not_sampled: 0, unreadable: 10, queued: 2 },
    alike: { first_dial_share: firsts, before_2pm_share: before2, avg_call_seconds: avg, soft_phone_share: 0 },
    facets: facetsOf(i),
    strengths: i === 0 ? ['objections_answered', 'open_question_early'] : ['language_match', 'right_party'],
    ...over,
  };
}

function link(status: AgencyStyleLink['status'], withRate: [number, number], withoutRate: [number, number], difference: number | null): AgencyStyleLink {
  return {
    status,
    with: { numerator: withRate[0], denominator: withRate[1], rate: withRate[0] / withRate[1] },
    without: { numerator: withoutRate[0], denominator: withoutRate[1], rate: withoutRate[0] / withoutRate[1] },
    difference,
    interval: difference === null ? null : [difference - 0.03, difference + 0.03],
  };
}

export function evidenceCall(over: Partial<AgencyStyleEvidenceCall> = {}): AgencyStyleEvidenceCall {
  return {
    call_id: 'call-1',
    call_kind: 'campaign',
    attempt_id: 'att-1',
    manual_call_id: null,
    agent_user_id: ROHIT,
    started_at: '2026-11-24T06:12:00.000Z',
    talk_seconds: 245,
    outcome_code: null,
    outcome_label: null,
    converted: false,
    moment: { turn_index: 7, start_seconds: 78, kind: 'missed' },
    excerpt: [
      { turn_index: 6, role: 'customer', content: 'Maine to pichhle hafte hi payment kar diya tha.', cited: false },
      { turn_index: 7, role: 'agent', content: 'Sir, aapki EMI abhi bhi pending dikh rahi hai, aaj hi bhar dijiye.', cited: true },
      { turn_index: 8, role: 'customer', content: 'Arre, bola na kar diya hai…', cited: false },
    ],
    ...over,
  };
}

/** S1: "Rohit is weaker than Ananya on promises". */
export function coachingResponse(over: Partial<AgencyCoachingResponse> = {}): AgencyCoachingResponse {
  const links: AgencyCoachingResponse['links'] = {};
  for (const k of TALKING_STYLE_FACET_KEYS) {
    if (TALKING_STYLE_FACETS[k].kind !== 'judged') continue;
    links[k] = TALKING_STYLE_FACETS[k].adjacent ? link('adjacent', [1900, 7000], [300, 1630], 0.1) : link('not_linked', [1540, 7000], [342, 1630], 0.01);
  }
  links.objections_answered = link('linked', [780, 3000], [352, 2200], 0.094);
  links.open_question_early = link('linked', [1560, 6000], [421, 2630], 0.094);
  links.talk_share = link('linked', [960, 4000], [741, 4630], 0.08);
  return {
    campaign_id: CAMPAIGN,
    from: '2026-11-01',
    to: '2026-11-28',
    timezone: 'UTC',
    as_of: '2026-11-28T13:10:00.000Z',
    result: resultInfo(PROMISES),
    rubric_version: 1,
    measure_version: 1,
    demoted: [],
    excerpts_available: true,
    agents: [agent(0), agent(1)],
    verdict: {
      code: 'clear',
      reason: null,
      leading_agent_id: ANANYA,
      weaker_agent_id: ROHIT,
      gap: 0.084,
      interval: [0.047, 0.121],
      adjusted_gap: 0.081,
      adjusted_interval: [0.043, 0.119],
      notes: [],
      checks: { floor: 'pass', chance: 'pass', size: 'pass', mix: 'pass' },
    },
    cohort: {
      agents: 14,
      result: { p25: 0.17, median: 0.2, p75: 0.23, pooled: 0.206, agents_rated: 14 },
      per_facet: Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((k) => [k, FIGURES[k][2]])) as Record<TalkingStyleFacetKey, AgencyStyleCohortFacet>,
      talk_share_band: { low: 0.48, high: 0.58 },
      coverage: { conversations: 11366, scored: 8630, older_version: 0, capped: 0, capped_days: 0 },
    },
    links,
    findings: [
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'opening_complete', value: 0.61, baseline: 0.82, interval: [0.57, 0.65], count: 655 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'talk_share', value: 0.22, baseline: 0.49, interval: [0.19, 0.25], count: 655 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'longest_stretch', value: 74, baseline: 44, interval: null, count: 640 },
      { code: 'ahead', agent_user_id: ANANYA, facet: 'open_question_early', value: 0.71, baseline: 0.57, interval: [0.67, 0.74], count: 702 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'open_question_early', value: 0.34, baseline: 0.58, interval: [0.31, 0.38], count: 655 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'acknowledged', value: 0.49, baseline: 0.61, interval: [0.45, 0.53], count: 655 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'empathy_shown', value: 0.41, baseline: 0.55, interval: [0.35, 0.48], count: 212 },
      { code: 'ahead', agent_user_id: ANANYA, facet: 'objections_answered', value: 0.74, baseline: 0.66, interval: [0.7, 0.78], count: 402 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'objections_answered', value: 0.52, baseline: 0.66, interval: [0.47, 0.57], count: 388 },
      // As the domain sends it: the interval of value − baseline, wholly below zero (the gap's is [0.15, 0.29]).
      { code: 'behind_other', agent_user_id: ROHIT, facet: 'objections_answered', value: 0.52, baseline: 0.74, interval: [-0.29, -0.15], count: 388 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'commitment_asked', value: 0.58, baseline: 0.72, interval: [0.54, 0.62], count: 655 },
      { code: 'behind_team', agent_user_id: ROHIT, facet: 'next_step_confirmed', value: 0.44, baseline: 0.6, interval: [0.4, 0.48], count: 655 },
    ],
    pointers: [
      {
        agent_user_id: ROHIT,
        facet: 'objections_answered',
        rank: 1,
        basis: 'linked',
        evidence: [
          evidenceCall(),
          evidenceCall({ call_id: 'call-2', attempt_id: 'att-2', started_at: '2026-11-21T09:37:00.000Z', talk_seconds: 170, outcome_label: 'Call back', moment: { turn_index: 4, start_seconds: 52, kind: 'missed' } }),
          evidenceCall({ call_id: 'call-3', attempt_id: 'att-3', started_at: '2026-11-19T04:45:00.000Z', talk_seconds: 331, outcome_label: 'Refused', moment: { turn_index: 12, start_seconds: 160, kind: 'missed' } }),
        ],
        contrast: evidenceCall({
          call_id: 'call-9',
          attempt_id: 'att-9',
          agent_user_id: ANANYA,
          started_at: '2026-11-22T06:40:00.000Z',
          talk_seconds: 228,
          outcome_label: 'Promise to pay',
          converted: true,
          moment: { turn_index: 5, start_seconds: 65, kind: 'done' },
          excerpt: [
            { turn_index: 4, role: 'customer', content: 'I already paid last week.', cited: false },
            { turn_index: 5, role: 'agent', content: 'Thank you, sir. Could you tell me the date and how you paid, so I can check it right now?', cited: true },
          ],
        }),
      },
      { agent_user_id: ROHIT, facet: 'open_question_early', rank: 2, basis: 'linked', evidence: [evidenceCall({ call_id: 'call-4', attempt_id: 'att-4' })], contrast: null },
      { agent_user_id: ROHIT, facet: 'talk_share', rank: 3, basis: 'linked', evidence: [], contrast: null },
    ],
    also: [
      { agent_user_id: ROHIT, facet: 'opening_complete' },
      { agent_user_id: ROHIT, facet: 'empathy_shown' },
    ],
    ...over,
  };
}

/** S2: Sana and Imran over one week, "Not clear yet". */
export function notClearResponse(): AgencyCoachingResponse {
  const base = coachingResponse();
  return {
    ...base,
    from: '2026-11-22',
    agents: [
      agent(0, { agent_name: 'Sana Qureshi', conversion: { value: 19 / 96, numerator: 19, denominator: 96, reportable: true, interval: [0.131, 0.289], withheld: null }, vs_team: 'no_clear_gap' }),
      agent(1, { agent_name: 'Imran Sheikh', conversion: { value: 14 / 88, numerator: 14, denominator: 88, reportable: true, interval: [0.097, 0.25], withheld: null }, vs_team: 'no_clear_gap' }),
    ],
    verdict: { code: 'not_clear', reason: 'could_be_chance', leading_agent_id: ANANYA, weaker_agent_id: null, gap: 0.039, interval: [-0.074, 0.149], adjusted_gap: null, adjusted_interval: null, notes: [],
      checks: { floor: 'pass', chance: 'fail', size: 'fail', mix: 'not_reached' } },
    findings: [{ code: 'behind_team', agent_user_id: ROHIT, facet: 'acknowledged', value: 0.4, baseline: 0.61, interval: [0.33, 0.47], count: 60 }],
    pointers: [{ agent_user_id: ROHIT, facet: 'acknowledged', rank: 1, basis: 'practice', evidence: [], contrast: null }],
    also: [],
  };
}

/** S3: the call page's reading (§8.6). */
export function callStyle(over: Partial<AgencyCallStyle> = {}): AgencyCallStyle {
  return {
    call_id: 'webrtc-1',
    call_kind: 'campaign',
    status: 'scored',
    rubric_version: 1,
    measure_version: 1,
    scored_at: '2026-11-24T06:20:00.000Z',
    detected_language: 'Hindi',
    measured: {
      timing_ok: true,
      agent_talk_seconds: 167,
      customer_talk_seconds: 78,
      talk_share: 0.68,
      agent_words: 480,
      customer_words: 190,
      longest_stretch_seconds: 74,
      longest_stretch_at: 125,
      long_pauses: 0,
      pace_wpm: 171,
    },
    checklist: {
      greeted: true,
      gave_name: true,
      gave_company: true,
      gave_reason: false,
      opening_complete: false,
      right_party: true,
      open_questions: 0,
      closed_questions: 6,
      open_question_early: false,
      acknowledged: false,
      hardship: false,
      empathy_shown: null,
      objections_raised: 2,
      objections_answered: 0,
      language_match: true,
      commitment_asked: false,
      next_step_confirmed: false,
    },
    mood_shift: -0.4,
    moments: [
      { facet: 'opening_complete', kind: 'missed', turn_index: 0, start_seconds: 6 },
      { facet: 'right_party', kind: 'done', turn_index: 1, start_seconds: 9 },
      { facet: 'acknowledged', kind: 'missed', turn_index: 5, start_seconds: 62 },
      { facet: 'objections_answered', kind: 'missed', turn_index: 7, start_seconds: 78 },
      { facet: 'objections_answered', kind: 'missed', turn_index: 11, start_seconds: 164 },
    ],
    transcript_kept: true,
    my_feedback: [],
    ...over,
  };
}

export function coachingPlan(over: Partial<AgencyCoachingPlan> = {}): AgencyCoachingPlan {
  return {
    id: 'plan-1',
    campaign_id: CAMPAIGN,
    agent_user_id: ROHIT,
    agent_name: 'Rohit Kulkarni',
    created_by: { user_id: 'sup-1', name: 'Meenal Deshpande' },
    status: 'active',
    focus_facets: ['objections_answered', 'open_question_early', 'talk_share'],
    aims: [{ facet: 'objections_answered', target: 0.6 }],
    baseline: {
      from: '2026-11-01',
      to: '2026-11-28',
      timezone: 'UTC',
      rubric_version: 1,
      result: PROMISES,
      conversion: { value: 0.156, numerator: 131, denominator: 842 },
      facets: {
        objections_answered: { value: 0.52, numerator: 202, denominator: 388, calls: 388, team_p25: 0.6, team_median: 0.66, team_p75: 0.71 },
        open_question_early: { value: 0.34, numerator: 223, denominator: 655, calls: 655, team_p25: 0.49, team_median: 0.58, team_p75: 0.65 },
        talk_share: { value: 0.22, numerator: 144, denominator: 655, calls: 655, team_p25: 0.48, team_median: 0.53, team_p75: 0.58 },
      },
    },
    shown: { compared_with_agent_id: ANANYA, verdict: coachingResponse().verdict, findings: [], pointers: [], also: [] },
    note: 'Rohit, you connect well and customers stay on the line with you.',
    evidence: [{ call_id: 'call-1', call_kind: 'campaign', attempt_id: 'att-1', manual_call_id: null, facet: 'objections_answered', turn_index: 7, start_seconds: 78, kind: 'missed' }],
    review_on: '2026-12-12',
    review_note: null,
    reviewed_at: null,
    closed_at: null,
    created_at: '2026-11-28T13:20:00.000Z',
    updated_at: '2026-11-28T13:20:00.000Z',
    ...over,
  };
}

export function coachingPlanDetail(over: Partial<AgencyCoachingPlan> = {}): AgencyCoachingPlanDetail {
  const week = (offset: number, start: string, v: number | null, calls: number, progress: StyleProgressCode | null) => ({
    start,
    end: start,
    offset,
    facets: {
      objections_answered: { ...share(Math.round((v ?? 0) * calls), calls, v === null ? null : [v - 0.06, v + 0.06]), reportable: calls >= 20, withheld: calls >= 20 ? null : ('too_few' as const), progress },
    },
    conversion: { value: 0.156 + offset * 0.014, numerator: 30, denominator: 190, reportable: true, interval: [0.141, 0.236] as [number, number], withheld: null },
  });
  return {
    plan: coachingPlan(over),
    progress: {
      weeks: [
        week(-2, '2026-11-14', 0.5, 90, null),
        week(-1, '2026-11-21', 0.53, 95, null),
        week(0, '2026-11-28', 0.52, 92, null),
        week(1, '2026-12-05', 0.58, 15, 'too_few'),
        week(2, '2026-12-12', 0.63, 88, 'clear_improvement'),
      ],
    },
    recent_calls: [
      { call_id: 'call-r1', call_kind: 'campaign', attempt_id: 'att-r1', manual_call_id: null, started_at: '2026-12-01T05:00:00.000Z', outcome_label: 'Promise to pay', converted: true, facets: { objections_answered: true, open_question_early: false, talk_share: null } },
    ],
  };
}
