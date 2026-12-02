/*
 * Coaching plans (docs/talking-style.md §8.7, §8.8, TS28, D1, D11, D14; supervisors only):
 * `GET /coaching/plans`, `POST /coaching/plans` (201, audited), `GET /coaching/plans/:id` (with its
 * progress and recent calls), `PATCH /coaching/plans/:id` (review, complete, cancel; audited). Part
 * of `proxy-agency-coaching.routes.ts`.
 *
 * A plan's `baseline` and `shown` are rebuilt from the server's own read of the comparison the page
 * showed (the same snapshot, usually cached), never taken from the body (TS28, CP4). Its evidence calls
 * are kept only when each was read for talking style on the campaign in the account, with the kind
 * the store says. One active plan per agent and campaign: a second is `409 coaching_plan_exists`
 * with the plan that won.
 */
import type { FastifyInstance } from 'fastify';
import {
  STYLE_PLAN_REVIEW_DEFAULT_DAYS,
  coachingResultDefinition,
  coachingResultProblem,
  type AgencyCoachingPlanDetail,
  type AgencyCoachingPlanEvidence,
  type AgencyCoachingPlanList,
  type AgencyCoachingResultRef,
} from '@magick-agency/contracts/api/agency/coaching';
import { compareMetricId, type AgencyCompareMetricInfo } from '@magick-agency/contracts/api/agency/compare';
import { agencyCoachingPlansTotal } from '@magick-agency/observability/metrics/agency';
import {
  checkCoachingResult,
  checkEvidenceShape,
  checkFocus,
  checkNote,
  checkReviewOn,
  coachingPlanCreateSchema,
  coachingPlanListQuerySchema,
  coachingPlanPatchSchema,
  uuidOf,
  type PlanProblems,
} from '../../../agency/coaching/validate.js';
import { changeFocusAims, planBand, planCall, planContrastCalls, planRecord, planToWire, planWeeks, type StoredPlanBaseline } from '../../../agency/coaching/plans.js';
import { outcomeLabeller } from '../../../agency/coaching/evidence.js';
import type { CoachingPlanChange, CoachingPlanRecord } from '../../../db/repositories/agency.repository.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { localDateOf, localInstant } from '../../../agency/reports/schedule.js';
import { isRequestZone } from '../../../agency/zone.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { clientGoneSignal } from '../proxy-agency-compare/shared.js';
import {
  coachingGuards,
  resolveCoachingCampaign,
  resolveCoachingWindow,
  sendCoachingRefusal,
  sendReadRefusal,
  type CoachingCampaign,
  type CoachingRouteDeps,
} from './shared.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** A plan's progress reaches back two weeks before its start (§8.8: W-2, W-1). */
const WEEKS_BEFORE = 2;
/** And forward at most this many weeks: a plan left open for months shows its first half-year. */
const WEEKS_AFTER_MAX = 26;
/** "Calls since the plan started", at most (`AgencyCoachingPlanDetail.recent_calls`). */
const RECENT_CALLS = 20;

/** A date `days` after a `YYYY-MM-DD`. */
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The plan's result: as Compare resolves it against the campaign's catalog now, or, when the catalog
 * has moved on (a code gone), as it was stored, with the coaching definition (`coachingResultDefinition`).
 */
function planResult(plan: CoachingPlanRecord, campaign: CoachingCampaign | null): AgencyCompareMetricInfo | null {
  const ref = (plan.baseline as unknown as StoredPlanBaseline).result;
  if (!ref || typeof ref !== 'object' || coachingResultProblem(ref) !== null) return null;
  const resolved = checkCoachingResult(ref, campaign?.codes ?? []);
  if (resolved !== null) return resolved;
  return {
    id: compareMetricId(ref), ref, label: ref.kind === 'outcomes' ? ref.label ?? null : null,
    definition: coachingResultDefinition(ref), flaggable: true,
  };
}

export async function registerCoachingPlanRoutes(app: FastifyInstance, deps: CoachingRouteDeps): Promise<void> {
  /** The names a plan shows: its agent and who made it. */
  const namesOf = (rows: ReadonlyArray<Pick<CoachingPlanRecord, 'agent_user_id' | 'created_by'>>, tenantId: string) =>
    deps.names([...new Set(rows.flatMap((r) => [r.agent_user_id, r.created_by]))], tenantId);

  // ── GET /coaching/plans ─────────────────────────────────────────────────────
  app.get('/coaching/plans', coachingGuards(deps), async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const parsed = parseOr400(coachingPlanListQuerySchema, request.query ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const q = parsed.data;
    const tenantId = request.tenantId!;
    const zone = isRequestZone(q.timezone) ? q.timezone : 'UTC';
    const rows = await deps.plans.list({ tenantId, accountId }, {
      ...(q.campaign_id ? { campaignId: q.campaign_id.toLowerCase() } : {}),
      ...(q.agent_user_id ? { agentUserId: q.agent_user_id.toLowerCase() } : {}),
      ...(q.status ? { status: q.status } : {}),
    });
    const names = await deps.names([...new Set(rows.map((r) => r.agent_user_id))], tenantId);
    const today = deps.today(zone);
    const body: AgencyCoachingPlanList = {
      plans: rows.map((r) => ({
        id: r.id,
        campaign_id: r.campaign_id,
        campaign_name: r.campaign_name,
        agent_user_id: r.agent_user_id,
        agent_name: names.get(r.agent_user_id) ?? null,
        status: r.status,
        focus_facets: [...r.focus_facets],
        created_at: new Date(r.created_at).toISOString(),
        review_on: r.review_on,
        review_due: r.status === 'active' && r.review_on <= today,
      })),
    };
    return reply.send(body);
  });

  // ── POST /coaching/plans ────────────────────────────────────────────────────
  app.post('/coaching/plans', coachingGuards(deps), async (request, reply) => {
    const gone = clientGoneSignal(reply);
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const parsed = parseOr400(coachingPlanCreateSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const body = parsed.data;
    const tenantId = request.tenantId!;
    const userId = request.user?.id;
    if (!userId) return sendCoachingRefusal(reply, 'coaching_plan_invalid');

    // The query's codes, in its order, then the plan's own rules.
    const campaign = await resolveCoachingCampaign(deps, reply, { tenantId, accountId, campaignId: body.campaign_id });
    if (!campaign) return reply;
    const agentId = uuidOf(body.agent_user_id);
    const otherId = uuidOf(body.compared_with_agent_id);
    if (agentId === null || otherId === null || agentId === otherId) return sendCoachingRefusal(reply, 'coaching_agents_invalid');
    const result = checkCoachingResult(body.result, campaign.codes);
    if (result === null) return sendCoachingRefusal(reply, 'coaching_result_invalid');
    const scope = await resolveCoachingWindow(deps, reply, { tenantId, accountId, campaignId: campaign.id, from: body.from, to: body.to, timezone: body.timezone });
    if (!scope) return reply;
    if (!(await deps.analysisOn(tenantId, accountId))) return sendCoachingRefusal(reply, 'coaching_analysis_off');

    const problems: PlanProblems = {};
    const focus = checkFocus(body.focus_facets, body.aims ?? [], problems);
    const note = checkNote(body.note, 'note', problems);
    const today = deps.today(scope.timezone);
    const reviewOn = checkReviewOn(body.review_on, today, 'review_on', problems) ?? addDays(today, STYLE_PLAN_REVIEW_DEFAULT_DAYS);
    const evidenceShape = checkEvidenceShape(body.evidence ?? [], problems);
    if (Object.keys(problems).length > 0) return sendCoachingRefusal(reply, 'coaching_plan_invalid', { details: problems });

    // The record is the server's own read of what the page showed (TS28, CP4).
    let record;
    let contrasts: ReadonlySet<string>;
    try {
      const outcome = await deps.reads.query({ ...scope, agentIds: [agentId, otherId], result, codes: campaign.codes }, gone);
      if (outcome.kind === 'not_in_cohort') return sendCoachingRefusal(reply, 'coaching_agent_not_in_cohort');
      record = planRecord(outcome.response, agentId, result.ref as AgencyCoachingResultRef);
      contrasts = planContrastCalls(outcome.response, agentId);
    } catch (err) {
      return sendReadRefusal(err, reply);
    }

    // Evidence: the plan agent's own scored calls on the campaign, or a contrast call the page showed
    // for one of their pointers; anything else is refused. The kind, the attempt and the soft-phone call
    // are the store's, never the body's (the plan page links a dialler call by its attempt, a soft-phone
    // call by its manual call: neither page loads a call by its leg).
    const kinds = await deps.callKinds({ tenantId, accountId, campaignId: campaign.id, callIds: evidenceShape.map((e) => e.call_id) });
    const allowed = (callId: string): boolean => {
      const k = kinds.get(callId);
      return k !== undefined && k.scored && (k.agent_user_id === agentId || contrasts.has(callId));
    };
    if (!evidenceShape.every((e) => allowed(e.call_id))) {
      return sendCoachingRefusal(reply, 'coaching_plan_invalid', {
        details: { evidence: 'a call is not one of this agent\'s scored calls on this campaign, nor a contrast call shown for them' },
      });
    }
    const evidence: AgencyCoachingPlanEvidence[] = evidenceShape.map((e) => {
      const k = kinds.get(e.call_id)!;
      return { ...e, call_kind: k.call_kind, attempt_id: k.attempt_id, manual_call_id: k.manual_call_id };
    });

    const created = await deps.plans.create({ tenantId, accountId }, {
      campaignId: campaign.id, agentUserId: agentId, createdBy: userId, focusFacets: focus.focus, aims: focus.aims,
      baseline: record.baseline as unknown as Record<string, unknown>, shown: record.shown as unknown as Record<string, unknown>,
      note, evidence, reviewOn,
    });
    if (!created.ok) return sendCoachingRefusal(reply, 'coaching_plan_exists', { planId: created.planId });
    agencyCoachingPlansTotal.inc({ event: 'created' });
    deps.audit({
      tenant_id: tenantId,
      account_id: accountId,
      ...requestAuditActor(request),
      action: 'agency_coaching_plan.created',
      resource_type: 'agency_coaching_plan',
      resource_id: created.plan.id,
      details: { campaign_id: campaign.id, agent_user_id: agentId, focus_facets: focus.focus, review_on: reviewOn, evidence_calls: evidence.length },
    });
    return reply.code(201).send(planToWire(created.plan, await namesOf([created.plan], tenantId)));
  });

  // ── GET /coaching/plans/:id ─────────────────────────────────────────────────
  app.get<{ Params: { id: string } }>('/coaching/plans/:id', coachingGuards(deps), async (request, reply) => {
    const gone = clientGoneSignal(reply);
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const id = uuidOf(request.params.id);
    if (id === null) return sendCoachingRefusal(reply, 'coaching_plan_not_found');
    const tenantId = request.tenantId!;
    const plan = await deps.plans.find({ tenantId, accountId }, id);
    if (plan === null) return sendCoachingRefusal(reply, 'coaching_plan_not_found');

    const campaign = await deps.campaign(tenantId, accountId, plan.campaign_id);
    const result = planResult(plan, campaign);
    const baseline = plan.baseline as unknown as StoredPlanBaseline;
    const zone = isRequestZone(baseline.timezone) ? baseline.timezone : 'UTC';
    const startDate = localDateOf(new Date(plan.created_at), zone);
    const start = localInstant(zone, startDate);
    const until = plan.closed_at === null ? deps.now() : new Date(plan.closed_at);
    const lastWeek = Math.min(WEEKS_AFTER_MAX, Math.max(0, Math.floor((until.getTime() - start.getTime()) / WEEK_MS)));
    const from = new Date(start.getTime() - WEEKS_BEFORE * WEEK_MS);
    const to = new Date(start.getTime() + (lastWeek + 1) * WEEK_MS);
    const names = await namesOf([plan], tenantId);
    const wire = planToWire(plan, names);
    if (result === null) {
      const body: AgencyCoachingPlanDetail = { plan: wire, progress: { weeks: [] }, recent_calls: [] };
      return reply.send(body);
    }
    try {
      const read = await deps.reads.plan({
        tenantId, accountId, campaignId: plan.campaign_id, agentId: plan.agent_user_id,
        start, from, to, result, band: planBand(plan), recentLimit: RECENT_CALLS,
      }, gone);
      const labelOf = outcomeLabeller(campaign?.codes ?? []);
      const stretchMedian = baseline.facets?.longest_stretch?.team_median ?? null;
      const body: AgencyCoachingPlanDetail = {
        plan: wire,
        progress: {
          weeks: planWeeks({
            plan, result, weeks: read.weeks, conversions: read.conversions, firstWeek: -WEEKS_BEFORE, lastWeek,
            dateOf: (offset) => addDays(startDate, offset * 7),
          }),
        },
        recent_calls: read.recent.map((r) => planCall(r, plan.focus_facets, planBand(plan), stretchMedian, labelOf)),
      };
      return reply.send(body);
    } catch (err) {
      return sendReadRefusal(err, reply);
    }
  });

  // ── PATCH /coaching/plans/:id ───────────────────────────────────────────────
  app.patch<{ Params: { id: string } }>('/coaching/plans/:id', coachingGuards(deps), async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const id = uuidOf(request.params.id);
    if (id === null) return sendCoachingRefusal(reply, 'coaching_plan_not_found');
    const parsed = parseOr400(coachingPlanPatchSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const body = parsed.data;
    const tenantId = request.tenantId!;
    const plan = await deps.plans.find({ tenantId, accountId }, id);
    if (plan === null) return sendCoachingRefusal(reply, 'coaching_plan_not_found');
    if (plan.status !== 'active') return sendCoachingRefusal(reply, 'coaching_plan_invalid', { details: { status: 'the plan is no longer active' } });

    const zone = isRequestZone((plan.baseline as unknown as StoredPlanBaseline).timezone) ? (plan.baseline as unknown as StoredPlanBaseline).timezone : 'UTC';
    const today = deps.today(zone);
    const problems: PlanProblems = {};
    const reviewNote = checkNote(body.review_note, 'review_note', problems);
    let change: CoachingPlanChange;
    if (body.action === 'cancel') {
      change = { kind: 'cancel', reviewNote };
    } else if (body.decision === 'complete') {
      change = { kind: 'complete', reviewNote };
    } else {
      const reviewOn = checkReviewOn(body.review_on, today, 'review_on', problems);
      if (reviewOn === null && problems['review_on'] === undefined) problems['review_on'] = 'a review date is needed';
      if (body.decision === 'keep_going') {
        change = { kind: 'keep_going', reviewOn: reviewOn ?? today, reviewNote };
      } else {
        const focusFacets = body.focus_facets ?? [];
        const focus = checkFocus(focusFacets, changeFocusAims(body.aims, plan.aims, focusFacets), problems);
        change = { kind: 'change_focus', focusFacets: focus.focus, aims: focus.aims, reviewOn: reviewOn ?? today, reviewNote };
      }
    }
    if (Object.keys(problems).length > 0) return sendCoachingRefusal(reply, 'coaching_plan_invalid', { details: problems });

    const updated = await deps.plans.update({ tenantId, accountId }, id, change);
    // Closed between the read and the write (another supervisor's review).
    if (updated === null) return sendCoachingRefusal(reply, 'coaching_plan_invalid', { details: { status: 'the plan is no longer active' } });
    const event = change.kind === 'complete' ? 'completed' : change.kind === 'cancel' ? 'cancelled' : 'reviewed';
    agencyCoachingPlansTotal.inc({ event });
    deps.audit({
      tenant_id: tenantId,
      account_id: accountId,
      ...requestAuditActor(request),
      action: `agency_coaching_plan.${event}`,
      resource_type: 'agency_coaching_plan',
      resource_id: id,
      details: {
        campaign_id: plan.campaign_id,
        agent_user_id: plan.agent_user_id,
        decision: change.kind,
        ...(change.kind === 'keep_going' || change.kind === 'change_focus' ? { review_on: change.reviewOn } : {}),
        ...(change.kind === 'change_focus' ? { focus_facets: change.focusFacets } : {}),
      },
    });
    return reply.send(planToWire(updated, await namesOf([updated], tenantId)));
  });
}
