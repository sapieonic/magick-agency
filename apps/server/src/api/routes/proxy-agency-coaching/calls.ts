/*
 * A call's talking style (docs/talking-style.md §8.6, TS24): `GET /coaching/calls/:callId` (the call
 * page's panel; `:callId` is the call leg, the `agency_calls` id) and
 * `POST /coaching/calls/:callId/feedback` ("Right" / "Not right?" on a cited moment; 204; audited).
 * Part of `proxy-agency-coaching.routes.ts`.
 *
 * A malformed id, a call of another account, an inbound call (never read, D7), a call with no
 * reading, and any call of an account whose `analyze_calls` is off (a reading is the call's analysis,
 * withheld as the transcript is) are one answer: `404 coaching_call_not_found`. Feedback names a moment the call's reading
 * actually cited (its facet and turn), or `400 coaching_moment_invalid`; one answer per call, facet
 * and supervisor, a second replacing the first.
 */
import type { FastifyInstance } from 'fastify';
import { checkFeedback, coachingFeedbackBodySchema, uuidOf } from '../../../agency/coaching/validate.js';
import { callStyleToWire } from '../../../agency/coaching/call-style.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { coachingGuards, sendCoachingRefusal, type CoachingRouteDeps } from './shared.js';

export async function registerCoachingCallRoutes(app: FastifyInstance, deps: CoachingRouteDeps): Promise<void> {
  // ── GET /coaching/calls/:callId ─────────────────────────────────────────────
  app.get<{ Params: { callId: string } }>('/coaching/calls/:callId', coachingGuards(deps), async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const callId = uuidOf(request.params.callId);
    if (callId === null) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const tenantId = request.tenantId!;
    // A reading is the call's analysis: withheld, as the transcript is, when the account's
    // `analyze_calls` is off (the same answer as no reading).
    if (!(await deps.analyticsGranted(tenantId, accountId))) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const row = await deps.styles.findForCall({ tenantId, accountId }, callId);
    if (row === null) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const mine = request.user?.id ? await deps.styles.myFeedback({ tenantId }, callId, request.user.id) : [];
    return reply.send(callStyleToWire(row, mine));
  });

  // ── POST /coaching/calls/:callId/feedback ───────────────────────────────────
  app.post<{ Params: { callId: string } }>('/coaching/calls/:callId/feedback', coachingGuards(deps), async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const callId = uuidOf(request.params.callId);
    if (callId === null) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const parsed = parseOr400(coachingFeedbackBodySchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const tenantId = request.tenantId!;
    const userId = request.user?.id;
    if (!userId) return sendCoachingRefusal(reply, 'coaching_call_not_found');

    if (!(await deps.analyticsGranted(tenantId, accountId))) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const row = await deps.styles.findForCall({ tenantId, accountId }, callId);
    if (row === null) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    const moment = checkFeedback(parsed.data);
    const cited = moment !== null && row.status === 'scored'
      && row.moments.some((m) => m.facet === moment.facet && m.turn_index === moment.turnIndex);
    if (moment === null || !cited) return sendCoachingRefusal(reply, 'coaching_moment_invalid');

    const written = await deps.styles.upsertFeedback({
      tenantId, accountId, callId, facet: moment.facet, turnIndex: moment.turnIndex, verdict: moment.verdict,
      rubricVersion: row.rubric_version, createdBy: userId,
    });
    // The reading went between the read and the write (an erasure): the same answer as none.
    if (!written) return sendCoachingRefusal(reply, 'coaching_call_not_found');
    // A facet whose answers now pass the threshold is recorded as demoted, for good on this checklist
    // version (TS24): the answers may go with their readings, the demotion does not.
    await deps.styles.recordDemotionIfCrossed(tenantId, row.rubric_version, moment.facet);
    deps.audit({
      tenant_id: tenantId,
      account_id: accountId,
      ...requestAuditActor(request),
      action: 'agency_call.style_feedback_given',
      resource_type: 'agency_call',
      resource_id: callId,
      details: { facet: moment.facet, turn_index: moment.turnIndex, verdict: moment.verdict, rubric_version: row.rubric_version },
    });
    return reply.code(204).send();
  });
}
