import { API_BASE } from '../config';
import { apiFetch } from './client';
import { toQuery } from './agencySpine';
import { errorFamily } from './errorFamily';
import { COMPARE_WINDOW_RULE } from '../utils/agency/compare/compareUrl';
import {
  STYLE_PLAN_FOCUS_MAX,
  STYLE_PLAN_NOTE_MAX,
  type AgencyCallStyle,
  type AgencyCoachingErrorCode,
  type AgencyCoachingOptions,
  type AgencyCoachingOptionsQuery,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanDetail,
  type AgencyCoachingPlanList,
  type AgencyCoachingPlanListQuery,
  type AgencyCoachingQuery,
  type AgencyCoachingResponse,
  type AgencyCoachingSettings,
  type AgencyCreateCoachingPlanRequest,
  type AgencyStyleMomentFeedbackRequest,
  type AgencyUpdateCoachingPlanRequest,
} from '@magick-agency/contracts/api/agency/coaching';

/**
 * Talking style coaching (`docs/talking-style.md` §10.6): one function per route of the fixed
 * surface.
 *
 *   POST  /proxy/agency/coaching/query                  → the two-agent comparison (a POST: the result is structured; it changes nothing)
 *   GET   /proxy/agency/coaching/options                → the cohort's agents, the outcome codes, whether the campaign records calls
 *   GET   /proxy/agency/coaching/calls/:callId          → one call's reading (the call pages read `style` off their own detail)
 *   POST  /proxy/agency/coaching/calls/:callId/feedback → 204: Right, or Not right? (TS24)
 *   GET   /proxy/agency/coaching/plans                  → the plans
 *   POST  /proxy/agency/coaching/plans                  → 201 plan
 *   GET   /proxy/agency/coaching/plans/:id              → a plan with its progress
 *   PATCH /proxy/agency/coaching/plans/:id              → plan (review, cancel)
 *   GET   /proxy/agency/coaching/settings               → Settings › Talking style
 *
 * Every route is account-scoped (the account header), floored at `agency.supervise` (D1) and
 * behind `agency_talking_style_enabled`: off, each answers `403 feature_disabled`. Refusals are
 * `ApiError`s whose body is `{ error, code, message }`; `coachingErrors.message` turns one into the
 * console's words, keyed off `code` (the server's `message` is English fallback copy, AS15).
 */

const COACHING = `${API_BASE}/proxy/agency/coaching`;
const PLANS = `${COACHING}/plans`;

const enc = encodeURIComponent;
const withSignal = (signal?: AbortSignal): RequestInit => (signal ? { signal } : {});

export function queryCoaching(
  query: AgencyCoachingQuery,
  tenantId?: string,
  accountId?: string,
  signal?: AbortSignal,
): Promise<AgencyCoachingResponse> {
  return apiFetch<AgencyCoachingResponse>(
    `${COACHING}/query`,
    { method: 'POST', body: JSON.stringify(query), ...withSignal(signal) },
    tenantId,
    accountId,
  );
}

export function getCoachingOptions(
  query: AgencyCoachingOptionsQuery,
  tenantId?: string,
  accountId?: string,
  signal?: AbortSignal,
): Promise<AgencyCoachingOptions> {
  return apiFetch<AgencyCoachingOptions>(
    `${COACHING}/options${toQuery({ campaign_id: query.campaign_id, from: query.from, to: query.to, timezone: query.timezone })}`,
    withSignal(signal),
    tenantId,
    accountId,
  );
}

export function getCallStyle(callId: string, tenantId?: string, accountId?: string): Promise<AgencyCallStyle> {
  return apiFetch<AgencyCallStyle>(`${COACHING}/calls/${enc(callId)}`, {}, tenantId, accountId);
}

export function sendStyleFeedback(
  callId: string,
  body: AgencyStyleMomentFeedbackRequest,
  tenantId?: string,
  accountId?: string,
): Promise<void> {
  return apiFetch<void>(`${COACHING}/calls/${enc(callId)}/feedback`, { method: 'POST', body: JSON.stringify(body) }, tenantId, accountId);
}

export function listCoachingPlans(
  query: AgencyCoachingPlanListQuery,
  tenantId?: string,
  accountId?: string,
  signal?: AbortSignal,
): Promise<AgencyCoachingPlanList> {
  return apiFetch<AgencyCoachingPlanList>(
    `${PLANS}${toQuery({ campaign_id: query.campaign_id, agent_user_id: query.agent_user_id, status: query.status, timezone: query.timezone })}`,
    withSignal(signal),
    tenantId,
    accountId,
  );
}

export function createCoachingPlan(
  request: AgencyCreateCoachingPlanRequest,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyCoachingPlan> {
  return apiFetch<AgencyCoachingPlan>(PLANS, { method: 'POST', body: JSON.stringify(request) }, tenantId, accountId);
}

export function getCoachingPlan(planId: string, tenantId?: string, accountId?: string, signal?: AbortSignal): Promise<AgencyCoachingPlanDetail> {
  return apiFetch<AgencyCoachingPlanDetail>(`${PLANS}/${enc(planId)}`, withSignal(signal), tenantId, accountId);
}

export function updateCoachingPlan(
  planId: string,
  patch: AgencyUpdateCoachingPlanRequest,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyCoachingPlan> {
  return apiFetch<AgencyCoachingPlan>(`${PLANS}/${enc(planId)}`, { method: 'PATCH', body: JSON.stringify(patch) }, tenantId, accountId);
}

export function getCoachingSettings(timezone: string, tenantId?: string, accountId?: string, signal?: AbortSignal): Promise<AgencyCoachingSettings> {
  return apiFetch<AgencyCoachingSettings>(`${COACHING}/settings${toQuery({ timezone })}`, withSignal(signal), tenantId, accountId);
}

// ─── Refusals, in the console's words ──────────────────────────────────────

/** The codes a coaching route can refuse with: the family's, plus the flag gate's. */
export type CoachingRefusalCode = AgencyCoachingErrorCode | 'feature_disabled';

/**
 * What the console says for each refusal (simple Indian English, British spelling, AS15). Keyed
 * by the wire code, so a code added to the contract fails to compile here until it has words.
 */
export const COACHING_ERROR_MESSAGES: Record<CoachingRefusalCode, string> = {
  coaching_campaign_required: 'Choose a campaign to compare two of its agents.',
  coaching_campaign_not_found: 'That campaign isn’t one of this account’s. Choose another campaign.',
  coaching_agents_invalid: 'Pick two different agents to compare.',
  coaching_agent_not_in_cohort:
    'One of the agents didn’t take calls on this campaign in this window. Pick another agent or choose a longer window.',
  coaching_result_invalid:
    'That result can’t be compared on this campaign. Its outcomes may have changed. Choose the result again.',
  coaching_window_invalid: `Those dates don’t make a valid window. ${COMPARE_WINDOW_RULE}`,
  coaching_timezone_invalid: 'Your browser’s time zone isn’t recognised, so the days can’t be worked out.',
  coaching_analysis_off: 'Calls are not being transcribed for this account, so there is nothing to read. Ask your administrator to turn on call analysis.',
  // One limiter with Compare agents (TS31): the words name neither page.
  coaching_busy: 'Too many comparisons are running right now. Try again in a few seconds.',
  coaching_timed_out: 'This took too long. Try a shorter window.',
  coaching_plan_not_found: 'That coaching plan no longer exists.',
  coaching_plan_invalid: `The plan couldn’t be saved. Pick 1 to ${STYLE_PLAN_FOCUS_MAX} habits, a review date from today on, and a note of at most ${STYLE_PLAN_NOTE_MAX} characters.`,
  coaching_plan_exists: 'This agent already has an active plan on this campaign. Open it, or close it before starting another.',
  coaching_call_not_found: 'That call has no talking style reading.',
  coaching_moment_invalid: 'That line can no longer be marked. Reload the page and try again.',
  feature_disabled: 'Talking style coaching isn’t turned on for this organisation.',
};

/** The family's helpers: Try again only for `coaching_busy` and `coaching_timed_out` among the codes (Compare's rule). */
export const coachingErrors = errorFamily<CoachingRefusalCode>({
  messages: COACHING_ERROR_MESSAGES,
  retryable: ['coaching_busy', 'coaching_timed_out'],
  forbidden: 'You don’t have permission to use coaching.',
});
