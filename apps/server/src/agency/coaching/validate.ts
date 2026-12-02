/**
 * Talking style coaching's request rules (docs/talking-style.md §10.1, §10.6; the field rules are the
 * contract's doc comments, `packages/contracts/src/api/agency/coaching.ts`). Pure: the routes parse a
 * body or query with the schemas here (a body that fails one is the generic agency 400), look up the
 * campaign, then ask these functions which coaching refusal, if any, applies, in the order the
 * contract lists them. The result's rules are Compare's (`resolveCompareMetric`) plus the coaching
 * one (`coachingResultProblem`), and the window is every Reports tab's (`checkReportWindow`), so the
 * console and the server cannot disagree.
 *
 * The English fallback copy of every refusal is here (`COACHING_ERROR_MESSAGES`): simple Indian
 * English, British spelling (AS15); the console keys off the code and shows its own words.
 */
import { z } from 'zod';
import {
  STYLE_MOMENT_VERDICTS,
  STYLE_PLAN_EVIDENCE_MAX,
  STYLE_PLAN_FOCUS_MAX,
  STYLE_PLAN_NOTE_MAX,
  STYLE_PLAN_STATUSES,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_MODEL_FACET_KEYS,
  coachingResultProblem,
  type AgencyCoachingErrorCode,
  type AgencyCoachingPlanAim,
  type AgencyCoachingPlanEvidence,
  type AgencyCoachingResultRef,
  type StyleMomentVerdict,
  type StylePlanStatus,
  type TalkingStyleFacetKey,
  type TalkingStyleModelFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareMetricInfo, AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import { REPORT_MAX_WINDOW_DAYS } from '@magick-agency/contracts/api/agency/reports';
import { resolveCompareMetric } from '@magick-agency/domain/agent-compare';
import { UUID_RE } from '../../utils/uuid.js';
import type { CoachingResultSource } from '../../db/repositories/agency.repository.js';
import { checkReportWindow, cleanMetricRef } from '../compare/validate.js';

/** English fallback copy per code (AS15). The console shows its own words for a known code. */
export const COACHING_ERROR_MESSAGES: Readonly<Record<AgencyCoachingErrorCode, string>> = Object.freeze({
  coaching_campaign_required: 'Choose a campaign to compare its agents.',
  coaching_campaign_not_found: 'Campaign not found in this account.',
  coaching_agents_invalid: 'Pick two different agents to compare.',
  coaching_agent_not_in_cohort: 'An agent you picked made no calls on this campaign in these dates.',
  coaching_result_invalid: 'Choose a result this campaign records: promises made, success, or a set of outcomes where more is better.',
  coaching_window_invalid: `Choose dates ending today or earlier, at most ${REPORT_MAX_WINDOW_DAYS} days or one calendar month.`,
  coaching_timezone_invalid: 'The time zone is missing or not recognised.',
  coaching_analysis_off: 'Call analysis is off for this account, so there is nothing to read.',
  coaching_busy: 'Too many comparisons are running right now. Try again in a moment.',
  coaching_timed_out: 'This took too long. Try a shorter date range.',
  coaching_plan_not_found: 'Coaching plan not found.',
  coaching_plan_invalid: 'The coaching plan is not valid.',
  coaching_plan_exists: 'This agent already has an active coaching plan on this campaign.',
  coaching_call_not_found: 'Call not found.',
  coaching_moment_invalid: 'That line was not read for talking style on this call.',
});

const uuid = z.string().regex(UUID_RE, 'must be a UUID');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

/** An id as the routes accept it: a UUID, lower-cased; null for anything else. */
export function uuidOf(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/**
 * `POST /coaching/query` body, shape only: `campaign_id`, `agent_ids`, `result` and `timezone` have
 * coaching codes of their own, so they are checked by the route, not here.
 */
export const coachingQueryBodySchema = z.object({
  campaign_id: z.unknown().optional(),
  agent_ids: z.unknown().optional(),
  result: z.unknown().optional(),
  from: z.string(),
  to: z.string(),
  timezone: z.string().optional(),
});
export type CoachingQueryBody = z.infer<typeof coachingQueryBodySchema>;

/** `GET /coaching/options` query. */
export const coachingOptionsQuerySchema = z.object({
  campaign_id: z.string().optional(),
  from: z.string(),
  to: z.string(),
  timezone: z.string().optional(),
});

/** `GET /coaching/settings` query. */
export const coachingSettingsQuerySchema = z.object({
  timezone: z.string().optional(),
});

/** `GET /coaching/plans` query: ids validated at the edge (the generic 400 for a malformed one). */
export const coachingPlanListQuerySchema = z.object({
  campaign_id: uuid.optional(),
  agent_user_id: uuid.optional(),
  status: z.enum(STYLE_PLAN_STATUSES).optional(),
  timezone: z.string().optional(),
});

/** `POST /coaching/calls/:callId/feedback` body, shape only (the moment's rules are the route's, `coaching_moment_invalid`). */
export const coachingFeedbackBodySchema = z.object({
  facet: z.string(),
  turn_index: z.number(),
  verdict: z.string(),
});

const aimSchema = z.object({ facet: z.string(), target: z.number() });
const evidenceSchema = z.object({
  call_id: z.string(),
  call_kind: z.string().optional(),
  facet: z.string(),
  turn_index: z.number(),
  start_seconds: z.number().nullable().optional(),
  kind: z.string(),
});

/** `POST /coaching/plans` body, shape only: the plan's rules are {@link checkPlanContent}'s and the query's codes. */
export const coachingPlanCreateSchema = z.object({
  campaign_id: z.unknown().optional(),
  agent_user_id: z.unknown().optional(),
  compared_with_agent_id: z.unknown().optional(),
  result: z.unknown().optional(),
  from: z.string(),
  to: z.string(),
  timezone: z.string().optional(),
  focus_facets: z.array(z.string()),
  aims: z.array(aimSchema).optional(),
  review_on: z.string().optional(),
  note: z.string().nullable().optional(),
  evidence: z.array(evidenceSchema).optional(),
});
export type CoachingPlanCreateBody = z.infer<typeof coachingPlanCreateSchema>;

/** `PATCH /coaching/plans/:id` body, shape only. */
export const coachingPlanPatchSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('review'),
    decision: z.enum(['keep_going', 'complete', 'change_focus']),
    review_on: z.string().optional(),
    review_note: z.string().nullable().optional(),
    focus_facets: z.array(z.string()).optional(),
    aims: z.array(aimSchema).optional(),
    timezone: z.string().optional(),
  }),
  z.object({
    action: z.literal('cancel'),
    review_note: z.string().nullable().optional(),
  }),
]);
export type CoachingPlanPatchBody = z.infer<typeof coachingPlanPatchSchema>;

/** `agent_ids`: exactly two distinct UUIDs (TS1, D6), lower-cased; null otherwise (`coaching_agents_invalid`). */
export function coachingAgentIds(value: unknown): [string, string] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [a, b] = value.map(uuidOf);
  if (a === null || a === undefined || b === null || b === undefined || a === b) return null;
  return [a, b];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The result against the campaign's CURRENT catalog (TS6, D4): its shape and the coaching rule
 * (`coachingResultProblem`: promises, success, or a higher-is-better outcome set), then Compare's
 * catalog rules (`resolveCompareMetric`: a code not in the catalog, promises on a catalog that
 * records none). Null: `coaching_result_invalid`.
 */
export function checkCoachingResult(value: unknown, codes: readonly AgencyCompareOutcomeCode[]): AgencyCompareMetricInfo | null {
  if (!isObject(value)) return null;
  const ref = value as unknown as AgencyCoachingResultRef;
  try {
    if (coachingResultProblem(ref) !== null) return null;
  } catch {
    return null;
  }
  const resolved = resolveCompareMetric(ref, codes);
  if (!resolved.ok) return null;
  return { ...resolved.metric, ref: cleanMetricRef(resolved.metric.ref) };
}

/** What the SQL converts a call on, from a resolved result. */
export function resultSource(metric: AgencyCompareMetricInfo): CoachingResultSource {
  const ref = metric.ref;
  if (ref.kind === 'outcomes') return { kind: 'outcomes', codes: [...ref.codes] };
  return ref.key === 'promises_rate' ? { kind: 'promises' } : { kind: 'success' };
}

/** {@link checkReportWindow} with the coaching codes (`coaching_timezone_invalid`, `coaching_window_invalid`). */
export function checkCoachingWindow(
  q: { from: string; to: string; timezone: string | undefined },
  databaseZone: string | null,
  todayIn: (zone: string) => string,
): { ok: true; timezone: string; databaseTimezone: string } | { ok: false; code: AgencyCoachingErrorCode } {
  return checkReportWindow(q, databaseZone, todayIn, { zone: 'coaching_timezone_invalid', window: 'coaching_window_invalid' });
}

/** A feedback body's moment (TS24): a model facet, a turn of 0 or more, a verdict of the list; null: `coaching_moment_invalid`. */
export function checkFeedback(body: { facet: string; turn_index: number; verdict: string }):
  { facet: TalkingStyleModelFacetKey; turnIndex: number; verdict: StyleMomentVerdict } | null {
  if (!(TALKING_STYLE_MODEL_FACET_KEYS as readonly string[]).includes(body.facet)) return null;
  if (!Number.isInteger(body.turn_index) || body.turn_index < 0) return null;
  if (!(STYLE_MOMENT_VERDICTS as readonly string[]).includes(body.verdict)) return null;
  return { facet: body.facet as TalkingStyleModelFacetKey, turnIndex: body.turn_index, verdict: body.verdict as StyleMomentVerdict };
}

/** Why a plan's content is invalid: field → reason, for `coaching_plan_invalid`'s `details`. */
export type PlanProblems = Record<string, string>;

const JUDGED: ReadonlySet<string> = new Set(
  (Object.keys(TALKING_STYLE_FACETS) as TalkingStyleFacetKey[]).filter((k) => TALKING_STYLE_FACETS[k].kind === 'judged'),
);

/**
 * The focus facets (1 to `STYLE_PLAN_FOCUS_MAX` distinct judged facets, TS28) and their aims (each a
 * facet in focus, at most one per facet; a share facet's target in [0, 1], `longest_stretch`'s a
 * number of seconds over 0 and at most 3,600). Problems are added to `problems`.
 */
export function checkFocus(
  focus: readonly string[],
  aims: ReadonlyArray<{ facet: string; target: number }>,
  problems: PlanProblems,
): { focus: TalkingStyleFacetKey[]; aims: AgencyCoachingPlanAim[] } {
  if (focus.length < 1 || focus.length > STYLE_PLAN_FOCUS_MAX) problems['focus_facets'] = `pick 1 to ${STYLE_PLAN_FOCUS_MAX} habits`;
  else if (new Set(focus).size !== focus.length) problems['focus_facets'] = 'a habit is picked twice';
  else if (!focus.every((f) => JUDGED.has(f))) problems['focus_facets'] = 'a habit cannot be a focus';
  const seen = new Set<string>();
  for (const aim of aims) {
    if (!focus.includes(aim.facet) || seen.has(aim.facet)) { problems['aims'] = 'an aim is for a habit not in focus, or twice'; break; }
    seen.add(aim.facet);
    const seconds = JUDGED.has(aim.facet) && TALKING_STYLE_FACETS[aim.facet as TalkingStyleFacetKey].unit === 'seconds';
    const ok = Number.isFinite(aim.target) && (seconds ? aim.target > 0 && aim.target <= 3600 : aim.target >= 0 && aim.target <= 1);
    if (!ok) { problems['aims'] = 'an aim is out of range'; break; }
  }
  return { focus: focus as TalkingStyleFacetKey[], aims: aims.map((a) => ({ facet: a.facet as TalkingStyleFacetKey, target: a.target })) };
}

/** A note: trimmed, empty is none, at most `STYLE_PLAN_NOTE_MAX` characters. */
export function checkNote(note: string | null | undefined, field: string, problems: PlanProblems): string | null {
  if (note === null || note === undefined) return null;
  const trimmed = note.trim();
  if (trimmed === '') return null;
  if ([...trimmed].length > STYLE_PLAN_NOTE_MAX) problems[field] = `at most ${STYLE_PLAN_NOTE_MAX} characters`;
  return trimmed;
}

/** A review date: `YYYY-MM-DD`, a real date, today or later in the zone. */
export function checkReviewOn(value: string | undefined, today: string, field: string, problems: PlanProblems): string | null {
  if (value === undefined) return null;
  const parsed = date.safeParse(value);
  const real = parsed.success && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!real) { problems[field] = 'not a date'; return null; }
  if (value < today) { problems[field] = 'in the past'; return null; }
  return value;
}

/** The evidence items' shape (at most `STYLE_PLAN_EVIDENCE_MAX`; ids, facets, turns and kinds); their calls are checked against the store by the route. */
export function checkEvidenceShape(
  items: ReadonlyArray<{ call_id: string; facet: string; turn_index: number; start_seconds?: number | null | undefined; kind: string }>,
  problems: PlanProblems,
): Array<Omit<AgencyCoachingPlanEvidence, 'call_kind' | 'attempt_id'>> {
  if (items.length > STYLE_PLAN_EVIDENCE_MAX) { problems['evidence'] = `at most ${STYLE_PLAN_EVIDENCE_MAX} calls`; return []; }
  const out: Array<Omit<AgencyCoachingPlanEvidence, 'call_kind' | 'attempt_id'>> = [];
  for (const item of items) {
    const callId = uuidOf(item.call_id);
    const ok = callId !== null && JUDGED.has(item.facet) && Number.isInteger(item.turn_index) && item.turn_index >= 0
      && (item.kind === 'done' || item.kind === 'missed')
      && (item.start_seconds === undefined || item.start_seconds === null || (Number.isFinite(item.start_seconds) && item.start_seconds >= 0));
    if (!ok) { problems['evidence'] = 'a call is not valid'; return []; }
    out.push({
      call_id: callId, facet: item.facet as TalkingStyleFacetKey, turn_index: item.turn_index,
      start_seconds: item.start_seconds ?? null, kind: item.kind as 'done' | 'missed',
    });
  }
  return out;
}

/** A plan status filter as the list takes it. */
export type PlanStatusFilter = StylePlanStatus | undefined;
