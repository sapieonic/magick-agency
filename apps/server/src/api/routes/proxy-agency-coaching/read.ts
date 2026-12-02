/*
 * `POST /coaching/query` and `GET /coaching/options`: the Coaching page's read (contracts
 * `api/agency/coaching.ts`, docs/talking-style.md §10.5, §10.6). Part of
 * `proxy-agency-coaching.routes.ts`.
 */
import type { FastifyInstance } from 'fastify';
import { STYLE_RUBRIC_VERSION, type AgencyCoachingOptions } from '@magick-agency/contracts/api/agency/coaching';
import { catalogRecordsPromises } from '@magick-agency/domain/agent-compare';
import { withoutExcerpts } from '../../../agency/coaching/assemble.js';
import { checkCoachingResult, coachingAgentIds, coachingOptionsQuerySchema, coachingQueryBodySchema } from '../../../agency/coaching/validate.js';
import { clientGoneSignal } from '../proxy-agency-compare/shared.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import {
  coachingGuards,
  resolveCoachingCampaign,
  resolveCoachingWindow,
  sendCoachingRefusal,
  sendReadRefusal,
  type CoachingRouteDeps,
} from './shared.js';

export async function registerCoachingReadRoutes(app: FastifyInstance, deps: CoachingRouteDeps): Promise<void> {
  // ── POST /coaching/query ────────────────────────────────────────────────────
  app.post('/coaching/query', coachingGuards(deps), async (request, reply) => {
    const gone = clientGoneSignal(reply);
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const parsed = parseOr400(coachingQueryBodySchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const body = parsed.data;
    const tenantId = request.tenantId!;

    // The contract's order: the campaign, the agents, the result, the zone and window, analysis.
    const campaign = await resolveCoachingCampaign(deps, reply, { tenantId, accountId, campaignId: body.campaign_id });
    if (!campaign) return reply;
    const agentIds = coachingAgentIds(body.agent_ids);
    if (agentIds === null) return sendCoachingRefusal(reply, 'coaching_agents_invalid');
    const result = checkCoachingResult(body.result, campaign.codes);
    if (result === null) return sendCoachingRefusal(reply, 'coaching_result_invalid');
    const scope = await resolveCoachingWindow(deps, reply, { tenantId, accountId, campaignId: campaign.id, from: body.from, to: body.to, timezone: body.timezone });
    if (!scope) return reply;
    if (!(await deps.analysisOn(tenantId, accountId))) return sendCoachingRefusal(reply, 'coaching_analysis_off');

    try {
      const outcome = await deps.reads.query({ ...scope, agentIds, result, codes: campaign.codes }, gone);
      if (outcome.kind === 'not_in_cohort') return sendCoachingRefusal(reply, 'coaching_agent_not_in_cohort');
      // The evidence's lines follow the call page's transcript rule: the account's `analyze_calls`
      // (read per request, never cached with the answer).
      const lines = await deps.analyticsGranted(tenantId, accountId);
      return reply.send(lines ? outcome.response : withoutExcerpts(outcome.response));
    } catch (err) {
      return sendReadRefusal(err, reply);
    }
  });

  // ── GET /coaching/options ───────────────────────────────────────────────────
  app.get('/coaching/options', coachingGuards(deps), async (request, reply) => {
    const gone = clientGoneSignal(reply);
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const parsed = parseOr400(coachingOptionsQuerySchema, request.query ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const q = parsed.data;
    const tenantId = request.tenantId!;

    const campaign = await resolveCoachingCampaign(deps, reply, { tenantId, accountId, campaignId: q.campaign_id });
    if (!campaign) return reply;
    const scope = await resolveCoachingWindow(deps, reply, { tenantId, accountId, campaignId: campaign.id, from: q.from, to: q.to, timezone: q.timezone });
    if (!scope) return reply;

    try {
      // Analysis off is not a refusal here: the page shows that state from `analysis_on`.
      const analysisOn = await deps.analysisOn(tenantId, accountId);
      const agents = await deps.reads.cohort(scope, gone);
      const started = await deps.styles.firstScoredAt(tenantId);
      const body: AgencyCoachingOptions = {
        campaign_id: campaign.id,
        campaign_name: campaign.name,
        agents,
        outcome_codes: campaign.codes,
        records_promises: catalogRecordsPromises(campaign.codes),
        records_calls: campaign.records_calls,
        analysis_on: analysisOn,
        style_started_at: started === null ? null : new Date(started).toISOString(),
        rubric_version: STYLE_RUBRIC_VERSION,
      };
      return reply.send(body);
    } catch (err) {
      return sendReadRefusal(err, reply);
    }
  });
}
