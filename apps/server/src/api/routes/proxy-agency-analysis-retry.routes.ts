/*
 * Retrying a call's AI analysis (docs/call-log.md §11; contracts `api/agency/analysis-retry.ts`),
 * served at the console's paths under `/proxy/agency` (decision B16). The public layer, SQL only
 * (the repositories here, as the account's call settings are): nothing touches runtime state.
 *
 *  - `POST /calls/:id/retry-analysis`: one call's "Try again", from its page (a dialled, inbound or
 *    soft-phone call; `:id` is its `agency_calls` row). Requeues the job with
 *    `requeueForManualRetry`, the repository's one manual retry.
 *  - `GET /calls/analysis-failures`: how many of the account's (or one campaign's) analyses
 *    "Retry failed summaries" would requeue.
 *  - `POST /calls/analysis-failures/retry`: requeue them, the least-tried and then the newest
 *    failure first, at most `AGENCY_ANALYSIS_RETRY_BULK_MAX` at a time. The worker takes them
 *    only after every other due job (`bulk_retry_at`, CL56), so a press never holds back new
 *    calls' summaries, this tenant's or anyone's.
 *
 * ── Who may ──────────────────────────────────────────────────────────────────
 * `agency.supervise` on every route: a supervisor (`account_admin`) or above, in their own
 * accounts. It is the floor that reads a call's recording, transcript and summary, so whoever can
 * see a failed summary can retry it and nobody else can: an agent, a viewer and an operator are
 * refused 403 before anything is read. A retry spends the AI vendor's money, and the bulk one up
 * to two thousand calls' worth, which is a supervisory act in its own right.
 *
 * ── The gates, in order ──────────────────────────────────────────────────────
 *  1. The permission (403), then the account scope (`400 account_scope_required`), then the
 *     dialler flag (`403 feature_disabled`, `helpers/dialer-gate.ts`), as on the call lists and
 *     the call pages: an account without the dialler has no calls to retry here.
 *  2. Per call: the call is the caller's tenant's and account's (`404 call_not_found`, an unknown
 *     id and another account's alike). Bulk: the campaign, when named, likewise
 *     (`404 campaign_not_found`).
 *  3. The account's `agency_call_analysis` flag (`403 analysis_not_enabled`): the one switch that
 *     sends its calls for analysis (`bridge-analysis-hooks.ts`), read through `analysisFlagFor` so
 *     the two cannot disagree about which flag owns it.
 *  4. The account's "Analyse calls" setting (`analyze_calls`, `403 capability_disabled`): without
 *     it the call pages withhold the analysis (`proxy-agency-calls.routes.ts`), so a supervisor
 *     could not see what the retry wrote.
 *  5. The server runs call analysis (`503 analysis_unavailable`), the bridge hooks' own test.
 *  6. Per call, the job (`409`): `failed`, or `expired` on a call that has a recording; under the
 *     lifetime ceiling (`DIALER_ANALYSIS_MAX_ATTEMPTS_TOTAL`). The bulk read applies the same
 *     rule in SQL (`failedRetryWhere`), over the last `AGENCY_ANALYSIS_RETRY_DAYS` days.
 *
 * A retry gives the job a fresh `DIALER_ANALYSIS_MAX_ATTEMPTS` and never resets its lifetime
 * count. A job whose transcript was kept repeats only the summary (the runner resumes from it).
 * The worker is woken: in this process directly, or each analysis child process over IPC
 * (`analysis.wake`, `bootstrap/analysis.ts`). Each retry is audited (`agency_call.analysis_retried`, `_bulk`), with the call's or
 * the asked campaign so it is on the campaign's History too.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AGENCY_ANALYSIS_RETRY_BULK_MAX,
  AGENCY_ANALYSIS_RETRY_DAYS,
  type AgencyAnalysisBulkRetryResponse,
  type AgencyAnalysisFailuresResponse,
  type AgencyAnalysisRetryResponse,
} from '@magick-agency/contracts/api/agency/analysis-retry';
import { createChildLogger } from '@magick-agency/observability';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { analysisFlagFor, webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { dialerAnalysisJobRepository } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';
import { config } from '../../config/index.js';
import { getDialerAnalysisWorker } from '../../core/dialer-analysis-worker-handle.js';
import { agencyCampaignRepository } from '../../db/repositories/agency.repository.js';
import { getFeatureFlagService } from '../../feature-flags/index.js';
import { DEFAULT_ANALYZE_CALLS } from '../../settings/agency-account-settings.js';
import { createTranscriber } from '../../transcription/index.js';
import { UUID_RE } from '../../utils/uuid.js';
import { accountCampaignOrRefuse, accountOrRefuse } from './helpers/account-scope.js';
import { dialerEnabled } from './helpers/dialer-gate.js';
import { noStoreHook } from './helpers/no-store.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { sendRefusal } from './helpers/refusal.js';

const log = createChildLogger({ component: 'proxy-agency-analysis-retry' });

/** The days `since` reaches back, as a date. */
const retryWindowStart = (now: Date = new Date()): Date =>
  new Date(now.getTime() - AGENCY_ANALYSIS_RETRY_DAYS * 24 * 3_600_000);

const campaignQuerySchema = z.object({ campaign_id: z.string().optional() }).strip();
const bulkBodySchema = z.object({ campaign_id: z.string().nullable().optional() }).strip();

/**
 * Gates 3 to 5 (the module note): the account's flag, its "Analyse calls" setting and this
 * server's analysis. Sends the refusal and answers false when one fails. Reads fail closed: a
 * setting that cannot be read refuses, as the call pages withhold the analysis then.
 */
async function analysisRetryAllowed(
  request: FastifyRequest,
  reply: FastifyReply,
  tenantId: string,
  accountId: string,
): Promise<boolean> {
  const flagOn = await getFeatureFlagService().isEnabled(analysisFlagFor('agency'), { tenantId, accountId });
  if (!flagOn) {
    void sendRefusal(reply, 403, 'analysis_not_enabled', 'Call analysis is not switched on for this account.');
    return false;
  }
  let analyzeCalls = false;
  try {
    const row = await accountSettingsRepository.findByTenantAndAccount(tenantId, accountId);
    analyzeCalls = (row?.analyze_calls ?? DEFAULT_ANALYZE_CALLS) === true;
  } catch (err) {
    log.error({ err, tenantId, accountId }, 'account settings read failed; refusing the analysis retry');
  }
  if (!analyzeCalls) {
    void reply.code(403).send({
      error: 'capability_disabled',
      code: 'capability_disabled',
      capability: 'agency.analytics',
      message: 'Call analysis is switched off in this account’s settings.',
    });
    return false;
  }
  if (!config.dialerAnalysis?.enabled || !createTranscriber(config)) {
    // A fixed body this route owns: let it past the 5xx mask so the console can say why.
    request.preserveReviewedUpstreamError = true;
    void sendRefusal(reply, 503, 'analysis_unavailable', 'Call analysis is not running on this server.');
    return false;
  }
  return true;
}

/** Wake the worker: in this process, or each analysis child over IPC; none registered, its poll finds the job. */
function wakeWorker(): void {
  getDialerAnalysisWorker()?.wake();
}

export async function proxyAgencyAnalysisRetryRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  app.addHook('onRequest', noStoreHook);

  // ── POST /calls/:id/retry-analysis ────────────────────────────────────────
  app.post<{ Params: { id: string } }>(
    '/calls/:id/retry-analysis',
    { preHandler: [requirePermission('agency.supervise')] },
    async (request, reply) => {
      const accountId = accountOrRefuse(request.accountId, reply, 'A call belongs to one account. Send X-Account-Id.');
      if (!accountId) return reply;
      if (!(await dialerEnabled(request, reply))) return reply;
      const tenantId = request.tenantId!;
      const callId = request.params.id.toLowerCase();

      // Gate 2: an id that is not a UUID never reaches the read (`22P02`), and another account's
      // call is as unknown as one that does not exist.
      const call = UUID_RE.test(callId) ? await webrtcCallRepository.findById(callId) : null;
      if (!call || call.tenant_id !== tenantId || call.account_id !== accountId) {
        return sendRefusal(reply, 404, 'call_not_found', 'Call not found.');
      }
      if (!(await analysisRetryAllowed(request, reply, tenantId, accountId))) return reply;

      // Gate 6: what the job is now.
      const cfg = config.dialerAnalysis!;
      const job = await dialerAnalysisJobRepository.findByCallId(callId);
      const status = call.analysis_status ?? null;
      if (!job || status === 'deleted' || (job.status !== 'failed' && job.status !== 'expired')) {
        return sendRefusal(reply, 409, 'analysis_not_retryable', 'This call has no failed summary to retry.', {
          details: { analysis_status: status },
        });
      }
      if (job.status === 'expired' && !call.recording_url) {
        return sendRefusal(reply, 409, 'analysis_no_recording', 'This call has no recording, so it cannot be summarised.');
      }
      if (job.attempts_total >= cfg.maxAttemptsTotal) {
        return sendRefusal(reply, 409, 'analysis_retry_limit_reached', 'This call’s summary has been tried the most times it can be.');
      }

      const requeued = await dialerAnalysisJobRepository.requeueForManualRetry(callId, {
        extraAttempts: cfg.maxAttempts,
        attemptsTotalCeiling: cfg.maxAttemptsTotal,
        settleSeconds: 0,
      });
      if (!requeued) {
        // Another retry or the worker moved it in between: say what it is now.
        const now = await webrtcCallRepository.findById(callId);
        return sendRefusal(reply, 409, 'analysis_not_retryable', 'This call has no failed summary to retry.', {
          details: { analysis_status: now?.analysis_status ?? null },
        });
      }
      wakeWorker();
      platformAuditLogger.log({
        tenant_id: tenantId,
        account_id: accountId,
        ...requestAuditActor(request),
        action: 'agency_call.analysis_retried',
        resource_type: 'agency_call',
        resource_id: callId,
        ...(call.campaign_id ? { campaign_id: call.campaign_id } : {}),
        details: { from_status: job.status, attempts_total: job.attempts_total },
      });
      const body: AgencyAnalysisRetryResponse = { call_id: callId, analysis_status: 'pending' };
      return reply.code(202).send(body);
    },
  );

  // ── GET /calls/analysis-failures ──────────────────────────────────────────
  app.get(
    '/calls/analysis-failures',
    { preHandler: [requirePermission('agency.supervise')] },
    async (request, reply) => {
      const accountId = accountOrRefuse(request.accountId, reply, 'Failed summaries are counted and retried per account. Send X-Account-Id.');
      if (!accountId) return reply;
      if (!(await dialerEnabled(request, reply))) return reply;
      const parsed = parseOr400(campaignQuerySchema, request.query, reply, 'agency');
      if (!parsed) return reply;
      const tenantId = request.tenantId!;
      const campaignId = await campaignOrRefuse(reply, parsed.data.campaign_id ?? null, tenantId, accountId);
      if (campaignId === undefined) return reply;
      if (!(await analysisRetryAllowed(request, reply, tenantId, accountId))) return reply;

      const retryable = await dialerAnalysisJobRepository.countRetryableFailed({
        tenantId, accountId, campaignId, since: retryWindowStart(), attemptsTotalCeiling: config.dialerAnalysis!.maxAttemptsTotal,
      });
      const body: AgencyAnalysisFailuresResponse = { campaign_id: campaignId, retryable, days: AGENCY_ANALYSIS_RETRY_DAYS };
      return reply.send(body);
    },
  );

  // ── POST /calls/analysis-failures/retry ───────────────────────────────────
  app.post(
    '/calls/analysis-failures/retry',
    { preHandler: [requirePermission('agency.supervise')] },
    async (request, reply) => {
      const accountId = accountOrRefuse(request.accountId, reply, 'Failed summaries are counted and retried per account. Send X-Account-Id.');
      if (!accountId) return reply;
      if (!(await dialerEnabled(request, reply))) return reply;
      const parsed = parseOr400(bulkBodySchema, request.body ?? {}, reply, 'agency');
      if (!parsed) return reply;
      const tenantId = request.tenantId!;
      const campaignId = await campaignOrRefuse(reply, parsed.data.campaign_id ?? null, tenantId, accountId);
      if (campaignId === undefined) return reply;
      if (!(await analysisRetryAllowed(request, reply, tenantId, accountId))) return reply;

      const cfg = config.dialerAnalysis!;
      const scope = { tenantId, accountId, campaignId, since: retryWindowStart(), attemptsTotalCeiling: cfg.maxAttemptsTotal };
      const requeued = await dialerAnalysisJobRepository.requeueFailedForRetry(scope, {
        extraAttempts: cfg.maxAttempts,
        settleSeconds: 0,
        limit: AGENCY_ANALYSIS_RETRY_BULK_MAX,
      });
      const remaining = await dialerAnalysisJobRepository.countRetryableFailed(scope);
      if (requeued.length > 0) {
        wakeWorker();
        platformAuditLogger.log({
          tenant_id: tenantId,
          account_id: accountId,
          ...requestAuditActor(request),
          action: 'agency_call.analysis_retried_bulk',
          resource_type: 'agency_call',
          ...(campaignId ? { campaign_id: campaignId } : {}),
          details: { requeued: requeued.length, remaining, days: AGENCY_ANALYSIS_RETRY_DAYS },
        });
      }
      const body: AgencyAnalysisBulkRetryResponse = { campaign_id: campaignId, requeued: requeued.length, remaining };
      return reply.code(202).send(body);
    },
  );
}

/**
 * The campaign a bulk read names, lower-cased, when it is the caller's tenant's and account's;
 * null when none is named (the whole account); undefined once it has replied
 * `404 campaign_not_found`.
 */
async function campaignOrRefuse(
  reply: FastifyReply,
  campaignId: string | null,
  tenantId: string,
  accountId: string,
): Promise<string | null | undefined> {
  if (campaignId === null || campaignId === '') return null;
  const id = campaignId.toLowerCase();
  const campaign = await accountCampaignOrRefuse(reply, (c) => agencyCampaignRepository.findById(c), id, tenantId, accountId);
  return campaign ? id : undefined;
}
