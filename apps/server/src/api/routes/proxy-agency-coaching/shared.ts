/*
 * What the coaching routes share: their dependencies (injectable for tests), the guards (RBAC, then
 * the flag), the refusal body, the campaign and window resolvers. Part of
 * `proxy-agency-coaching.routes.ts`.
 */
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import {
  AGENCY_COACHING_ERROR_STATUS,
  COACHING_BUSY_RETRY_AFTER_SECONDS,
  type AgencyCoachingErrorCode,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import { compareOutcomeCodes } from '@magick-agency/domain/agent-compare';
import { analysisFlagFor } from '@magick-agency/db/repositories/agency-call.repository';
import { getPool } from '@magick-agency/db';
import { createChildLogger } from '@magick-agency/observability';
import { getFeatureFlagService, FLAGS } from '../../../feature-flags/index.js';
import {
  agencyCallStyleRepository,
  agencyCampaignRepository,
  agencyCoachingPlanRepository,
  agencyCoachingReadRepository,
  type AgencyCallStyleRepository,
  type AgencyCoachingPlanRepository,
  type StyleEvidenceCallKind,
} from '../../../db/repositories/agency.repository.js';
import { agentNamesOrNone } from '../../../agency/agency-agent-identity.js';
import { CoachingAborted, CoachingReads, CoachingRefusal, type CoachingWindowScope } from '../../../agency/coaching/read.js';
import { checkCoachingWindow, COACHING_ERROR_MESSAGES, uuidOf } from '../../../agency/coaching/validate.js';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { effectiveCatalog } from '../../../agency/disposition-policy.js';
import { localDateOf, localDayBounds } from '../../../agency/reports/schedule.js';
import { isRequestZone, postgresZoneName } from '../../../agency/zone.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { sendRefusal } from '../helpers/refusal.js';
import { readAccountMediaGrants } from '../helpers/account-media-grants.js';
import { CLIENT_CLOSED_STATUS } from '../proxy-agency-compare/shared.js';
import { campaignRecordsCalls } from '../../../agency/campaign-recording.js';

const log = createChildLogger({ component: 'proxy-agency-coaching' });

/** The flag gate's refusal: the dialer gate's body shape (`helpers/dialer-gate.ts`), for this page. */
export const COACHING_DISABLED_BODY = {
  error: 'Feature Not Enabled', code: 'feature_disabled', message: 'Talking style coaching is not enabled for this organisation.',
} as const;

/** A flag store that cannot be read (§3.2: the listening routes' rule): 503, never a guess either way. */
export const COACHING_FLAGS_UNREADABLE_BODY = {
  error: 'Service Unavailable', message: 'Talking style coaching cannot be checked right now. Try again in a moment.',
} as const;

/** A campaign of the context account, as the coaching routes read it. */
export interface CoachingCampaign {
  id: string;
  name: string;
  /** Its CURRENT outcome catalog (the default when it stores none), in catalog order. */
  codes: AgencyCompareOutcomeCode[];
  records_calls: boolean;
}

/** The tenant's talking style number flags (Settings › Talking style). */
export interface CoachingTenantFlags {
  samplePercent: number;
  dailyCap: number;
}

/** Everything the coaching routes read or write, injectable for tests. */
export interface CoachingRouteDeps {
  reads: CoachingReads;
  plans: Pick<AgencyCoachingPlanRepository, 'create' | 'find' | 'list' | 'update' | 'activeFor'>;
  styles: Pick<AgencyCallStyleRepository, 'findForCall' | 'myFeedback' | 'upsertFeedback' | 'recordDemotionIfCrossed'>;
  /** The plan's evidence calls that were read for talking style on the campaign: their kinds, dialler attempts, agents and whether scored. */
  callKinds(q: { tenantId: string; accountId: string; campaignId: string; callIds: readonly string[] }):
    Promise<Map<string, StyleEvidenceCallKind>>;
  /** `agency_talking_style_enabled` for the tenant; REJECTS when the store cannot be read (503). */
  styleEnabled(tenantId: string): Promise<boolean>;
  /** The tenant's number flags; REJECTS when the store cannot be read. */
  tenantFlags(tenantId: string): Promise<CoachingTenantFlags>;
  /** `agency_call_analysis` for the account (TS5). */
  analysisOn(tenantId: string, accountId: string): Promise<boolean>;
  /**
   * The account's `analyze_calls` (account settings): off, a call's reading and the evidence's lines
   * are withheld, as the call page withholds the transcript. Fails closed (false) when unreadable.
   */
  analyticsGranted(tenantId: string, accountId: string): Promise<boolean>;
  /** The campaign if it is the tenant's AND the account's, else null. */
  campaign(tenantId: string, accountId: string, campaignId: string): Promise<CoachingCampaign | null>;
  names(userIds: readonly string[], tenantId: string): Promise<Map<string, string | null>>;
  databaseZone(zone: string): Promise<string | null>;
  today(zone: string): string;
  now(): Date;
  audit: typeof platformAuditLogger.log;
}

/** The production dependencies; `reads` is one per registration, on Compare's limiter (TS31). */
export function defaultCoachingRouteDeps(): CoachingRouteDeps {
  return {
    reads: CoachingReads.shared(),
    plans: agencyCoachingPlanRepository,
    styles: agencyCallStyleRepository,
    callKinds: (q) => agencyCoachingReadRepository.callKinds(getPool(), q),
    async styleEnabled(tenantId) {
      const flags = await getFeatureFlagService().strictSnapshot({ tenantId });
      return flags.isEnabled(FLAGS.agency_talking_style_enabled);
    },
    async tenantFlags(tenantId) {
      const flags = await getFeatureFlagService().strictSnapshot({ tenantId });
      return {
        samplePercent: flags.getValue(FLAGS.agency_talking_style_sample_percent),
        dailyCap: flags.getValue(FLAGS.agency_talking_style_daily_cap),
      };
    },
    analysisOn: (tenantId, accountId) => getFeatureFlagService().isEnabled(analysisFlagFor('agency'), { tenantId, accountId }),
    async analyticsGranted(tenantId, accountId) {
      const grants = await readAccountMediaGrants(tenantId, accountId, (err) => {
        log.error({ err, tenantId }, 'coaching: account settings resolve failed — excerpts and readings withheld (fail closed)');
      });
      return grants.analytics;
    },
    async campaign(tenantId, accountId, campaignId) {
      const row = await agencyCampaignRepository.findById(campaignId);
      if (!row || row.tenant_id !== tenantId || row.account_id !== accountId) return null;
      return {
        id: row.id,
        name: row.name,
        codes: compareOutcomeCodes(effectiveCatalog(row.disposition_catalog)),
        records_calls: campaignRecordsCalls(row),
      };
    },
    names: (ids, tenantId) => agentNamesOrNone(ids, tenantId, 'coaching'),
    databaseZone: postgresZoneName,
    today: (zone) => localDateOf(new Date(), zone),
    now: () => new Date(),
    audit: (input) => platformAuditLogger.log(input),
  };
}

/**
 * `{ error, code, message }` with the code's status, through `sendRefusal`. `coaching_busy` carries
 * `Retry-After`; `coaching_timed_out` (503) is a fixed, reviewed body sent through the error mask's
 * reviewed opt-out. Extra fields: `plan_id` on `coaching_plan_exists`, `details` on `coaching_plan_invalid`.
 */
export function sendCoachingRefusal(
  reply: FastifyReply,
  code: AgencyCoachingErrorCode,
  extra: { planId?: string | null; details?: Record<string, string> } = {},
): FastifyReply {
  const status = AGENCY_COACHING_ERROR_STATUS[code];
  if (status >= 500) reply.request.preserveReviewedUpstreamError = true;
  if (extra.planId !== undefined) {
    return reply.code(status).send({ error: 'Conflict', code, message: COACHING_ERROR_MESSAGES[code], ...(extra.planId ? { plan_id: extra.planId } : {}) });
  }
  return sendRefusal<AgencyCoachingErrorCode>(
    reply, status, code, COACHING_ERROR_MESSAGES[code],
    {
      ...(code === 'coaching_busy' ? { retryAfterSeconds: COACHING_BUSY_RETRY_AFTER_SECONDS } : {}),
      ...(extra.details ? { details: extra.details } : {}),
    },
  );
}

/** A read guard's refusal as its answer (busy, timed out, the client gone); anything else propagates. */
export function sendReadRefusal(err: unknown, reply: FastifyReply): FastifyReply {
  if (err instanceof CoachingAborted) return reply.code(CLIENT_CLOSED_STATUS).send();
  if (!(err instanceof CoachingRefusal)) throw err;
  return sendCoachingRefusal(reply, err.code);
}

/**
 * The route-level guards every coaching route runs (the Compare order): RBAC `agency.supervise`
 * first (an agent never reaches the flag), then `agency_talking_style_enabled` for the tenant,
 * `403 feature_disabled` when off, `503` when its store cannot be read; both before any body is read.
 */
export function coachingGuards(deps: CoachingRouteDeps): { preHandler: preHandlerAsyncHookHandler[] } {
  const flagGate: preHandlerAsyncHookHandler = async (request, reply) => {
    let on: boolean;
    try {
      on = await deps.styleEnabled(request.tenantId!);
    } catch (err) {
      log.warn({ err, tenantId: request.tenantId }, 'coaching: the talking style flag could not be read');
      request.preserveReviewedUpstreamError = true;
      return reply.code(503).send(COACHING_FLAGS_UNREADABLE_BODY);
    }
    if (!on) return reply.code(403).send(COACHING_DISABLED_BODY);
  };
  return { preHandler: [requirePermission('agency.supervise'), flagGate] };
}

/** The campaign (`coaching_campaign_required`, `coaching_campaign_not_found`). Null once it has replied. */
export async function resolveCoachingCampaign(
  deps: CoachingRouteDeps,
  reply: FastifyReply,
  q: { tenantId: string; accountId: string; campaignId: unknown },
): Promise<CoachingCampaign | null> {
  if (q.campaignId === undefined || q.campaignId === null || q.campaignId === '') {
    sendCoachingRefusal(reply, 'coaching_campaign_required');
    return null;
  }
  const campaignId = uuidOf(q.campaignId);
  const campaign = campaignId === null ? null : await deps.campaign(q.tenantId, q.accountId, campaignId);
  if (campaign === null) {
    sendCoachingRefusal(reply, 'coaching_campaign_not_found');
    return null;
  }
  return campaign;
}

/** The zone, then the window (`coaching_timezone_invalid`, `coaching_window_invalid`). Null once it has replied. */
export async function resolveCoachingWindow(
  deps: CoachingRouteDeps,
  reply: FastifyReply,
  q: { tenantId: string; accountId: string; campaignId: string; from: string; to: string; timezone: string | undefined },
): Promise<CoachingWindowScope | null> {
  const databaseTimezone = isRequestZone(q.timezone) ? await deps.databaseZone(q.timezone) : null;
  const window = checkCoachingWindow({ from: q.from, to: q.to, timezone: q.timezone }, databaseTimezone, deps.today);
  if (!window.ok) {
    sendCoachingRefusal(reply, window.code);
    return null;
  }
  const { start, end } = localDayBounds(q.from, q.to, window.timezone);
  return {
    tenantId: q.tenantId, accountId: q.accountId, campaignId: q.campaignId,
    from: q.from, to: q.to, timezone: window.timezone, databaseTimezone: window.databaseTimezone, start, end,
  };
}
