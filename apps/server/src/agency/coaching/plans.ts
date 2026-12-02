/**
 * Coaching plans' pure parts (docs/talking-style.md §8.7, §8.8, TS28, CP4): the record a plan keeps of
 * what it was made from (`baseline` and `shown`, built from the SERVER's own read of the comparison,
 * never the client's body), the plan on the wire, and its progress week by week with the same
 * guards as the page.
 *
 *  - **Baseline**: the window, the result, the planned agent's conversion, and every judged facet's
 *    figure with the team's band then; plus, beside the wire's fields, the talk-share band the plan
 *    was made with (`talk_share_band`), so the weeks are judged against the same band.
 *  - **Shown**: the agent compared with, the verdict, the planned agent's findings, the pointers and
 *    "Also worth a look" as codes and numbers (CP4's record).
 *  - **Progress** (`StyleProgressCode`): weeks of seven days from the plan's start, two before it to
 *    the current one. A week under `STYLE_PROGRESS_WEEK_MIN_CALLS` calls is `too_few`; a share facet
 *    whose week interval lies wholly above the start figure is `clear_improvement`, better but not
 *    clear `moving_up`, else `not_moving`; `longest_stretch` (seconds, no interval) is `moving_up` when
 *    shorter than at the start, else `not_moving`. Weeks before the start carry no code.
 */
import {
  STYLE_PROGRESS_WEEK_MIN_CALLS,
  STYLE_RUBRIC_VERSION,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanBaseline,
  type AgencyCoachingPlanCall,
  type AgencyCoachingPlanFacetFigure,
  type AgencyCoachingPlanShown,
  type AgencyCoachingPlanWeek,
  type AgencyCoachingResponse,
  type AgencyCoachingResultRef,
  type AgencyStyleFacetValue,
  type StyleProgressCode,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareMetricInfo } from '@magick-agency/contracts/api/agency/compare';
import { compareValue, wilsonInterval } from '@magick-agency/domain/agent-compare';
import type { CoachingPlanRecord, StyleRecentCallRow, StyleWeekConversion, StyleWeekCounts } from '../../db/repositories/agency.repository.js';
import { facetFigure } from './assemble.js';

/** The baseline as stored: the wire's fields and the band the plan was made with. */
export interface StoredPlanBaseline extends AgencyCoachingPlanBaseline {
  talk_share_band: { low: number; high: number } | null;
}

const JUDGED = TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'judged');

/**
 * The contrast calls the comparison showed for `agentId`'s pointers: the only calls of another agent a
 * plan for them may keep as evidence (docs/talking-style.md §8.7).
 */
export function planContrastCalls(response: AgencyCoachingResponse, agentId: string): ReadonlySet<string> {
  return new Set(response.pointers.filter((p) => p.agent_user_id === agentId && p.contrast !== null).map((p) => p.contrast!.call_id));
}

/** The plan's record of the comparison it was made from (module note), for `agentId` compared with the other picked agent. */
export function planRecord(response: AgencyCoachingResponse, agentId: string, resultRef: AgencyCoachingResultRef):
  { baseline: StoredPlanBaseline; shown: AgencyCoachingPlanShown } {
  const agent = response.agents.find((a) => a.agent_user_id === agentId)!;
  const other = response.agents.find((a) => a.agent_user_id !== agentId)!;
  const facets: Partial<Record<TalkingStyleFacetKey, AgencyCoachingPlanFacetFigure>> = {};
  for (const facet of JUDGED) {
    const v = agent.facets[facet];
    const team = response.cohort.per_facet[facet];
    facets[facet] = {
      value: v.value, numerator: v.numerator, denominator: v.denominator, calls: v.calls,
      team_p25: team.p25, team_median: team.median, team_p75: team.p75,
    };
  }
  return {
    baseline: {
      from: response.from,
      to: response.to,
      timezone: response.timezone,
      rubric_version: response.rubric_version,
      result: resultRef,
      conversion: { value: agent.conversion.value, numerator: agent.conversion.numerator, denominator: agent.conversion.denominator ?? 0 },
      facets,
      talk_share_band: response.cohort.talk_share_band,
    },
    shown: {
      compared_with_agent_id: other.agent_user_id,
      verdict: response.verdict,
      findings: response.findings.filter((f) => f.agent_user_id === agentId),
      pointers: response.pointers.filter((p) => p.agent_user_id === agentId).map((p) => ({ facet: p.facet, rank: p.rank, basis: p.basis })),
      also: response.also.filter((a) => a.agent_user_id === agentId).map((a) => a.facet),
    },
  };
}

/** A stored plan on the wire (the baseline's own fields only). */
export function planToWire(
  row: CoachingPlanRecord,
  names: ReadonlyMap<string, string | null>,
): AgencyCoachingPlan {
  const { talk_share_band: _band, ...baseline } = row.baseline as unknown as StoredPlanBaseline;
  return {
    id: row.id,
    campaign_id: row.campaign_id,
    agent_user_id: row.agent_user_id,
    agent_name: names.get(row.agent_user_id) ?? null,
    created_by: { user_id: row.created_by, name: names.get(row.created_by) ?? null },
    status: row.status,
    focus_facets: [...row.focus_facets],
    aims: row.aims,
    baseline,
    shown: row.shown as unknown as AgencyCoachingPlanShown,
    note: row.note,
    // A plan saved before `attempt_id` or `manual_call_id` existed carries none: null (the page then
    // says the call and does not link it).
    evidence: row.evidence.map((e) => ({ ...e, attempt_id: e.attempt_id ?? null, manual_call_id: e.manual_call_id ?? null })),
    review_on: row.review_on,
    review_note: row.review_note,
    reviewed_at: row.reviewed_at === null ? null : new Date(row.reviewed_at).toISOString(),
    closed_at: row.closed_at === null ? null : new Date(row.closed_at).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/**
 * A "Change focus" review's aims (`PATCH`, docs/talking-style.md §8.8): the aims it sends replace the
 * plan's (an empty list clears them); left out, the plan keeps its aims for the habits still in focus
 * and drops those of the habits taken off.
 */
export function changeFocusAims<A extends { facet: string }>(sent: readonly A[] | undefined, stored: readonly A[], focus: readonly string[]): A[] {
  return sent !== undefined ? [...sent] : stored.filter((a) => focus.includes(a.facet));
}

/** The band a stored plan was made with. */
export function planBand(row: CoachingPlanRecord): { low: number; high: number } | null {
  const band = (row.baseline as Partial<StoredPlanBaseline>).talk_share_band;
  return band && typeof band.low === 'number' && typeof band.high === 'number' ? band : null;
}

/** A week's figure against the start figure (module note). */
export function progressCode(facet: TalkingStyleFacetKey, week: AgencyStyleFacetValue, start: number | null): StyleProgressCode | null {
  if (week.calls < STYLE_PROGRESS_WEEK_MIN_CALLS || week.value === null) return 'too_few';
  if (start === null) return null;
  if (TALKING_STYLE_FACETS[facet].unit === 'seconds') return week.value < start ? 'moving_up' : 'not_moving';
  if (week.interval !== null && week.interval[0] > start) return 'clear_improvement';
  return week.value > start ? 'moving_up' : 'not_moving';
}

/** One week's figure on a facet, under the week's floor (`STYLE_PROGRESS_WEEK_MIN_CALLS`). */
function weekValue(facet: TalkingStyleFacetKey, counts: StyleWeekCounts): AgencyStyleFacetValue {
  const fig = facetFigure(facet, counts, { inband: counts.inband_k, pace: null });
  const interval = TALKING_STYLE_FACETS[facet].unit === 'share' && fig.numerator !== null ? wilsonInterval(fig.numerator, fig.denominator) : null;
  const reportable = fig.value !== null && fig.calls >= STYLE_PROGRESS_WEEK_MIN_CALLS;
  return {
    ...fig, interval, reportable,
    withheld: reportable ? null : fig.calls <= 0 || fig.value === null ? 'none_applicable' : 'too_few',
  };
}

const EMPTY_WEEK = (week: number): StyleWeekCounts => ({
  week, scored: 0, timed: 0, opening_n: 0, opening_k: 0, right_party_n: 0, right_party_k: 0,
  open_question_early_n: 0, open_question_early_k: 0, acknowledged_n: 0, acknowledged_k: 0,
  empathy_n: 0, empathy_k: 0, objection_calls: 0, objections_raised: 0, objections_answered: 0,
  language_match_n: 0, language_match_k: 0, commitment_asked_n: 0, commitment_asked_k: 0,
  next_step_confirmed_n: 0, next_step_confirmed_k: 0, stretch_n: 0, stretch_median: null,
  pauses_n: 0, pauses_sum: 0, share_n: 0, share_median: null, inband_k: 0, mood_n: 0, mood_calmer: 0,
});

/**
 * The plan's weeks from `firstWeek` (−2) to `lastWeek`, each with its focus facets' figures and codes
 * and the result that week (context, never a target). `dateOf(offset)` is the week's first local day.
 */
export function planWeeks(o: {
  plan: CoachingPlanRecord;
  result: AgencyCompareMetricInfo;
  weeks: readonly StyleWeekCounts[];
  conversions: readonly StyleWeekConversion[];
  firstWeek: number;
  lastWeek: number;
  dateOf: (offset: number) => string;
}): AgencyCoachingPlanWeek[] {
  const byWeek = new Map(o.weeks.map((w) => [w.week, w]));
  const convBy = new Map(o.conversions.map((c) => [c.week, c]));
  const baseline = o.plan.baseline as unknown as StoredPlanBaseline;
  const out: AgencyCoachingPlanWeek[] = [];
  for (let offset = o.firstWeek; offset <= o.lastWeek; offset++) {
    const counts = byWeek.get(offset) ?? EMPTY_WEEK(offset);
    const facets: AgencyCoachingPlanWeek['facets'] = {};
    for (const facet of o.plan.focus_facets) {
      const value = weekValue(facet, counts);
      const start = baseline.facets?.[facet]?.value ?? null;
      facets[facet] = { ...value, progress: offset < 0 ? null : progressCode(facet, value, start) };
    }
    const conv = convBy.get(offset) ?? { conversations: 0, conversions: 0 };
    out.push({
      start: o.dateOf(offset),
      end: previousDay(o.dateOf(offset + 1)),
      offset,
      facets,
      conversion: compareValue(o.result, conv.conversions, conv.conversations),
    });
  }
  return out;
}

function previousDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** A recent call with the focus facets' ticks: done, missed, or not applicable (null). */
export function planCall(row: StyleRecentCallRow, focus: readonly TalkingStyleFacetKey[], band: { low: number; high: number } | null, stretchMedian: number | null, labelOf: (code: string | null) => string | null): AgencyCoachingPlanCall {
  const r = row.row;
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const tick = (facet: TalkingStyleFacetKey): boolean | null => {
    switch (facet) {
      case 'opening_complete': {
        const parts = [r['greeted'], r['gave_name'], r['gave_company'], r['gave_reason']].map(bool);
        return parts.some((p) => p === null) ? null : parts.every((p) => p === true);
      }
      case 'right_party': return r['right_party'] === null || r['right_party'] === undefined ? null : Number(r['right_party']) === 1;
      case 'empathy_shown': return r['hardship'] === true ? bool(r['empathy_shown']) : null;
      case 'objections_answered': {
        const raised = r['objections_raised'];
        const answered = r['objections_answered'];
        return typeof raised === 'number' && raised > 0 && typeof answered === 'number' ? answered === raised : null;
      }
      case 'talk_share': return band === null || row.share === null ? null : row.share >= band.low && row.share <= band.high;
      case 'longest_stretch': {
        const s = r['longest_stretch_seconds'];
        return stretchMedian === null || r['timing_ok'] !== true || s === null || s === undefined ? null : Number(s) < stretchMedian * 1.5;
      }
      default: return bool(r[facet]);
    }
  };
  return {
    call_id: row.call_id,
    call_kind: row.call_kind,
    attempt_id: row.call_kind === 'campaign' ? row.attempt_id : null,
    manual_call_id: row.call_kind === 'manual' ? row.manual_call_id : null,
    started_at: row.call_started_at.toISOString(),
    outcome_label: labelOf(row.disposition_code),
    converted: row.converted,
    facets: Object.fromEntries(focus.map((f) => [f, tick(f)])),
  };
}

/** The checklist version a plan's figures were read with: the current one (a plan of an older one shows its baseline only). */
export const PLAN_RUBRIC_VERSION = STYLE_RUBRIC_VERSION;
