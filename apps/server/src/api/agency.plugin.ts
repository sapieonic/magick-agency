import type { FastifyPluginAsync } from 'fastify';
import { INTEGRATION_WEBHOOK_PREFIX } from '../agency/integrations/integration-link-service.js';
import type { AppContext } from '../app-context.js';
import { ensureVoiceEngine } from '../bootstrap/voice.js';
import { ensureAgencyRuntime, getAgencyRuntime } from '../bootstrap/agency.js';
import type { AgencyRuntime } from '../agency/runtime.js';
import { proxyAgencyAgentRoutes } from './routes/proxy-agency-agent.routes.js';
import { proxyAgencyStationRoutes } from './routes/proxy-agency-station.routes.js';
import { proxyAgencyListenRoutes } from './routes/proxy-agency-listen.routes.js';
import { proxyAgencyLiveCallsRoutes } from './routes/proxy-agency-live-calls.routes.js';
import { proxyAgencyFloorRoutes } from './routes/proxy-agency-floor.routes.js';
import { proxyAgencyCallbacksRoutes } from './routes/proxy-agency-callbacks.routes.js';
import { proxyAgencyCallSettingsRoutes } from './routes/proxy-agency-call-settings.routes.js';
import { proxyAgencyIntegrationsRoutes } from './routes/proxy-agency-integrations.routes.js';
import { proxyAgencyAutomationRunsRoutes } from './routes/proxy-agency-automation-runs.routes.js';
import { proxyAgencyMyDayRoutes } from './routes/proxy-agency-my-day.routes.js';
import { proxyAgencyCallListsRoutes } from './routes/proxy-agency-call-lists.routes.js';
import { proxyAgencyFloorAssistRoutes } from './routes/proxy-agency-floor-assist.routes.js';
import { proxyAgencyListenHistoryRoutes } from './routes/proxy-agency-listen-history.routes.js';
import { dncAvailabilityProbe } from '../agency/dnc-availability.js';
import { buildCoreHandlers } from './core-handlers.js';
import { getCoreHandlers, setCoreHandlers } from './core-dispatch.js';
import { rejectMalformedIdParams, rejectMalformedTenantHeader } from './agency-id-guard.js';
import { dncRoutes } from './routes/dnc.routes.js';
import { phoneNumberRoutes } from './routes/phone-number.routes.js';
import { proxyAgencyCampaignsRoutes } from './routes/proxy-agency-campaigns.routes.js';
import { proxyAgencyStaffingRoutes } from './routes/proxy-agency-staffing.routes.js';
import { proxyAgencyAssignmentRoutes } from './routes/proxy-agency-assignment.routes.js';
import { proxyAgencyInsightsRoutes } from './routes/proxy-agency-insights.routes.js';
import { proxyAgencyCustomersRoutes } from './routes/proxy-agency-customers.routes.js';
import { proxyAgencyPerformanceRoutes } from './routes/proxy-agency-performance.routes.js';
import { proxyAgencyCallsRoutes } from './routes/proxy-agency-calls.routes.js';
import { proxyAgencyAnalysisRetryRoutes } from './routes/proxy-agency-analysis-retry.routes.js';
import { proxyAgencySoftphoneRoutes } from './routes/proxy-agency-softphone.routes.js';
import { proxyAgencyReportsRoutes } from './routes/proxy-agency-reports.routes.js';
import { proxyAgencyCompareRoutes } from './routes/proxy-agency-compare.routes.js';
import { proxyAgencyTeamPerformanceRoutes } from './routes/proxy-agency-team-performance.routes.js';
import { proxyAgencyCoachingRoutes } from './routes/proxy-agency-coaching.routes.js';
import { proxyAgencyCampaignTemplatesRoutes } from './routes/proxy-agency-campaign-templates.routes.js';
import { proxyAgencyInboundRoutes } from './routes/proxy-agency-inbound.routes.js';
import { proxyAgencyPushDeviceRoutes } from './routes/proxy-agency-push-devices.routes.js';
import { proxyAgencyInboundRingRoutes } from './routes/proxy-agency-inbound-ring.routes.js';
import { inboundRefusalBody } from './routes/agency/inbound-answer.js';
import { reportRenderedWebhookRoutes } from './routes/webhooks/report-rendered.js';
import { integrationEventsWebhookRoutes } from './routes/webhooks/integration-events.js';
import { agencyConfigSchema } from '../config/blocks/agency.js';
import type { AgencyCampaignRouteDeps } from './routes/agency-campaigns.routes.js';
import { callAnalysisProfilesRoutes } from './routes/call-analysis-profiles.routes.js';
import { platformProfileRouteAuth } from './profile-route-auth.js';
import { agencyCampaignRepository } from '../db/repositories/agency.repository.js';

/**
 * Every prefix the agency API is served under — the paths the console calls (decision
 * B16). The route-table tests read this list rather than a copy of it.
 */
export const AGENCY_ROUTE_PREFIXES = {
  /** The agency plugins on one prefix. */
  proxyAgency: '/proxy/agency',
  /** The soft phone (`proxy-agency-softphone.routes.ts`, docs/softphone.md §6). */
  proxyAgencySoftphone: '/proxy/agency/softphone',
  /** The station socket (`proxy-agency-station.routes.ts`). */
  proxyAgencyStation: '/proxy/agency/station',
  /** The supervisor's listener socket (`proxy-agency-listen.routes.ts`, docs/listening.md). */
  proxyAgencyListen: '/proxy/agency/listen',
  /** The DNC list. */
  dnc: '/dnc',
  /** Call-analysis profiles (the console's `ENDPOINTS.proxy.callAnalysisProfiles`). */
  callAnalysisProfiles: '/proxy/call-analysis-profiles',
  /** The caller-ID list (`GET` only; see the route file). */
  phoneNumbers: '/phone-numbers',
} as const;

/** The campaign handlers' `requireOwned` 404 (`agency-campaigns.routes.ts`). */
const CAMPAIGN_NOT_FOUND = {
  status: 404,
  body: { error: 'Not Found', code: 'campaign_not_found', message: 'Campaign not found' },
} as const;

/**
 * The agency API: the public API layer's agency route plugins at the console's paths,
 * reaching the internal handler instance in-process (`core-dispatch.ts`, decision B16).
 *
 * Scope-local, because this plugin is NOT `fastify-plugin` wrapped:
 *  - the `X-Tenant-Id` shape check (`agency-id-guard.ts`);
 *  - the internal handler instance (`core-handlers.ts`), closed with the app.
 *
 * `errorHandler` (with the 22P02 backstop) and the 5xx error mask are app-wide (`app.ts`).
 *
 * Each family is registered in its own wrapper scope, so a malformed-id guard answers
 * with THAT family's not-found body, and families whose route file already validates its
 * ids (staffing, performance, calls: their own 400s) get none.
 */
export const agencyPlugin: FastifyPluginAsync<{ ctx: AppContext | null }> = async (app, opts) => {
  app.addHook('preHandler', rejectMalformedTenantHeader());

  // The agency runtime, which both agency handler plugins use. Created here with a
  // context; every READ of it is a lookup per request (`getAgencyRuntime()`), never a reference captured at registration,
  // so a runtime replaced after `buildApp` (tests reset it) is the one a request sees.
  // Without a context (route-table tests) there is none, and a runtime-backed handler
  // answers through its own error path (the strip's `bestEffort`, a 500 elsewhere).
  const ctx = opts.ctx;
  if (ctx) ensureAgencyRuntime(ctx.redis, ctx.config.redis.keyPrefix);

  const campaignDeps: AgencyCampaignRouteDeps = {
    runtime: {
      // The same `DncRegistry` the pre-dial gate reads (`runtime.dnc`), probed — B8.
      dnc: {
        appliedVersion: (tenantId: string) =>
          dncAvailabilityProbe(getAgencyRuntime()?.dnc).appliedVersion(tenantId),
      },
      // The runtime's station registry. Without a runtime the strip
      // degrades to `connected: null` ("unknown") through the handler's own `bestEffort`.
      stations: {
        connectedBySession: (sessionIds: readonly string[]) => liveRuntime().stations.connectedBySession(sessionIds),
        inboundCapabilityBySession: (sessionIds: readonly string[]) => liveRuntime().stations.inboundCapabilityBySession(sessionIds),
      },
      // The leader's brake, read per request: null where this process's pacing has no brake.
      predictive: {
        ratioNow: (campaignId: string) => getAgencyRuntime()?.pacing.predictive?.ratioNow(campaignId) ?? null,
        holdReasonNow: (campaignId: string) => getAgencyRuntime()?.pacing.predictive?.holdReasonNow(campaignId) ?? null,
      },
    },
    // The voice engine's guard host owns `accountConcurrencyGuard`. Without a
    // context (route-table tests) the read degrades to `null`, as a Redis fault would.
    callManager: opts.ctx
      ? ensureVoiceEngine(opts.ctx.redis).guardHost
      : {
          accountConcurrencyGuard: {
            getDistributedAccountCount: async () => ({ status: 'unavailable' as const }),
          },
        },
    campaignRunning: async (campaign) => { await getAgencyRuntime()?.dialer.forgetTrunkTrouble(campaign); },
    // How long a campaign's stats read is shared (`AGENCY_CAMPAIGN_STATS_CACHE_MS`), from this
    // context's config; without a context the route reads the loaded config's.
    ...(ctx ? { statsCacheMs: ctx.config.agency.campaignStatsCacheMs } : {}),
  };
  // `agencyRoutes(app, agencyRuntime)` (sessions and attempts) gets the runtime as a
  // per-access lookup (`lazyRuntime`), so the handler module keeps its plain signature.
  const core = await buildCoreHandlers({ campaigns: campaignDeps, agency: { runtime: lazyRuntime() } });
  setCoreHandlers(core);
  app.addHook('onClose', async () => {
    if (getCoreHandlers() === core) setCoreHandlers(null);
    await core.close();
  });

  const P = AGENCY_ROUTE_PREFIXES;

  // ── Campaigns: CRUD, config, stats, series, activity, spine, retry, lifecycle, ingest ──
  await app.register(async (scope) => {
    // A malformed campaign id is the `campaign_not_found` 404 an unknown id gets (never a
    // `22P02` 500). Only under `/campaigns/`: this plugin's `/ingest/jobs/:id` is an ingest
    // job, which the handler answers itself (`isIngestJobId` → 404 `Import not found.`).
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: CAMPAIGN_NOT_FOUND },
      { onlyUnder: `${P.proxyAgency}/campaigns/` },
    ));
    await scope.register(proxyAgencyCampaignsRoutes, { prefix: P.proxyAgency });
  });

  // ── Staffing (its own zod 400 for `:id` / `:userId`) ───────────────────────────────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyStaffingRoutes, { prefix: P.proxyAgency });
  });

  // ── Contact assignment (its own 404s for `:id` / `:contactId`) ─────────────────────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyAssignmentRoutes, { prefix: P.proxyAgency });
  });

  // ── Campaign insights (its own 404 for `:id`, `proxy-agency-insights.routes.ts`) ────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyInsightsRoutes, { prefix: P.proxyAgency });
  });

  // ── Customer history (`proxy-agency-customers.routes.ts`, docs/customer-history.md) ──
  // No path params: the search is named by a `search_id` in the body. Gets the context for its
  // config and its Redis search store.
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCustomersRoutes, { prefix: P.proxyAgency, ctx });
  });

  // ── Reports (`proxy-agency-reports.routes.ts`, docs/reports.md; its own 404s for ids) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyReportsRoutes, { prefix: P.proxyAgency, ctx });
  });

  // ── Compare agents (`proxy-agency-compare.routes.ts`, docs/compare-agents.md; its own 404s for ids) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCompareRoutes, { prefix: P.proxyAgency });
  });

  // ── Team performance (`proxy-agency-team-performance.routes.ts`, docs/team-performance.md; its own 400 for ids) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyTeamPerformanceRoutes, { prefix: P.proxyAgency });
  });

  // ── Talking style coaching (`proxy-agency-coaching.routes.ts`, docs/talking-style.md; its own 404s for ids) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCoachingRoutes, { prefix: P.proxyAgency });
  });

  // ── Campaign templates (`proxy-agency-campaign-templates.routes.ts`, docs/campaign-templates.md; its own 404s for ids) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCampaignTemplatesRoutes, { prefix: P.proxyAgency });
  });

  // ── Agent performance (its own 400 for `:userId`) ──────────────────────────────────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyPerformanceRoutes, { prefix: P.proxyAgency });
  });

  // ── The agency call read (`requireUuidPathParams`, 400) ─────────────────────────────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCallsRoutes, { prefix: P.proxyAgency });
  });

  // ── Retrying a call's analysis (`proxy-agency-analysis-retry.routes.ts`, docs/call-log.md §11;
  //    its own 404 for a malformed call id, `call_not_found`) ──────────────────────────────────
  await app.register(async (scope) => {
    await scope.register(proxyAgencyAnalysisRetryRoutes, { prefix: P.proxyAgency });
  });

  // ── The soft phone (`proxy-agency-softphone.routes.ts`) ─────────────────────────────
  await app.register(async (scope) => {
    // A malformed id is the not-found answer an unknown one gets (never a `22P02`): the
    // call routes' `call_not_found`, the two switch routes' `Session not found`.
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: { status: 404, body: { error: 'Not Found', code: 'call_not_found', message: 'Call not found.' } } },
      { onlyUnder: `${P.proxyAgencySoftphone}/calls/` },
    ));
    scope.addHook('preHandler', rejectMalformedIdParams(
      // The session routes' own not-found (`requireOwnedSession`), as on the agent plugin.
      { id: { status: 404, body: { error: 'Not Found', message: 'Session not found' } } },
      { onlyUnder: `${P.proxyAgency}/sessions/` },
    ));
    await scope.register(proxyAgencySoftphoneRoutes, { prefix: P.proxyAgency });
  });

  // ── Inbound calls (`proxy-agency-inbound.routes.ts`, docs/inbound.md §7, §8.1) ──────
  await app.register(async (scope) => {
    // A malformed id is the not-found answer an unknown one gets (never a `22P02`), by path
    // family: a route's `inbound_route_not_found`, a Missed row's `inbound_missed_call_not_found`,
    // an answered call's `inbound_call_not_found`.
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: inboundRefusalBody({ code: 'inbound_route_not_found' }) },
      { onlyUnder: `${P.proxyAgency}/inbound/routes/` },
    ));
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: inboundRefusalBody({ code: 'inbound_missed_call_not_found' }) },
      { onlyUnder: `${P.proxyAgency}/inbound/missed/` },
    ));
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: inboundRefusalBody({ code: 'inbound_call_not_found' }) },
      { onlyUnder: `${P.proxyAgency}/inbound/calls/` },
    ));
    await scope.register(proxyAgencyInboundRoutes, { prefix: P.proxyAgency });
  });

  // ── Live calls and listening (`proxy-agency-live-calls.routes.ts`, docs/listening.md) ─────
  // Its own refusals for ids: a malformed call id is the uniform `404 listen_call_not_live`.
  await app.register(async (scope) => {
    await scope.register(proxyAgencyLiveCallsRoutes, { prefix: P.proxyAgency });
  });

  // ── The Live floor (`proxy-agency-floor.routes.ts`, decision B28b): the floor and the promises ──
  // summary. No path params; the query is validated by the routes (400 with their own codes).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyFloorRoutes, { prefix: P.proxyAgency });
  });

  // ── Floor assist: Need help and supervisor messages (`proxy-agency-floor-assist.routes.ts`, LF4, LF5) ──
  // Under the agent's session paths; a malformed session id is the agent routes' own not-found.
  await app.register(async (scope) => {
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: { status: 404, body: { error: 'Not Found', message: 'Session not found' } } },
      { onlyUnder: `${P.proxyAgency}/sessions/` },
    ));
    await scope.register(proxyAgencyFloorAssistRoutes, { prefix: P.proxyAgency });
  });

  // ── The account's callbacks (`proxy-agency-callbacks.routes.ts`, decisions LF1, LF22): the Live ──
  // floor's Callbacks page. No path params; the query is validated by the route (400 with its code).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCallbacksRoutes, { prefix: P.proxyAgency });
  });

  // ── The account's call settings (`proxy-agency-call-settings.routes.ts`, docs/call-log.md §5): ──
  // "Every call must belong to a campaign", and the routes that file unknown callers under a
  // campaign. Its one path param (`/campaigns/:id/inbound-default-routes`) is checked by the route (404).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCallSettingsRoutes, { prefix: P.proxyAgency });
  });

  // ── The account's MagickVoice link (`proxy-agency-integrations.routes.ts`, docs/integrations.md ──
  // §2): connect, re-check, replace the key, disconnect. No path params; behind
  // `agency_automations_enabled` (each route's own preHandlers, after the permission).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyIntegrationsRoutes, { prefix: P.proxyAgency });
  });

  // ── A campaign's automation run log (`proxy-agency-automation-runs.routes.ts`, docs/integrations.md ──
  // §7, MV56–MV63): `GET /campaigns/:id/automation-runs`, the Call log's floor and scope, not
  // behind `agency_automations_enabled`. Its one path id is checked by the route (the uniform 404).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyAutomationRunsRoutes, { prefix: P.proxyAgency });
  });

  // ── The agent's own day (`proxy-agency-my-day.routes.ts`, agent station BE-1 to BE-3): My day ──
  // on the station. No path params; the query is validated by the route (400 with its code).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyMyDayRoutes, { prefix: P.proxyAgency });
  });

  // ── The account's All calls and the agent's My calls (`proxy-agency-call-lists.routes.ts`, ──
  // docs/call-log.md §7). No path params; each route validates its query (400).
  await app.register(async (scope) => {
    await scope.register(proxyAgencyCallListsRoutes, { prefix: P.proxyAgency });
  });

  // ── The account's listening history (`proxy-agency-listen-history.routes.ts`, docs/listening.md §12) ──
  await app.register(async (scope) => {
    await scope.register(proxyAgencyListenHistoryRoutes, { prefix: P.proxyAgency });
  });

  // ── The ring of an away agent's phone (Mode B; `proxy-agency-inbound-ring.routes.ts`) ─────
  // Its own scope: `answering` and `decline` carry only the offer token (no Firebase session), and
  // every refusal there, a malformed id included, is the uniform 404 `ring_not_offered`.
  await app.register(async (scope) => {
    await scope.register(proxyAgencyInboundRingRoutes, {
      prefix: P.proxyAgency,
      ringTenancy: (callId: string) => getAgencyRuntime()?.inbound?.ringTenancy(callId) ?? null,
    });
  });

  // ── The agent app's push devices (Mode B; `proxy-agency-push-devices.routes.ts`) ─────────
  // Its own 404 for a malformed `:deviceId` (OS3's station device id pattern); no uuid cast.
  await app.register(async (scope) => {
    await scope.register(proxyAgencyPushDeviceRoutes, { prefix: P.proxyAgency });
  });

  // ── Call-analysis profiles ─────────────────────────────────────────────────────────
  await app.register(async (scope) => {
    // The handlers answer an unknown profile with 404 `Analysis profile not found`; a
    // malformed id gets the same answer instead of a `22P02`.
    scope.addHook('preHandler', rejectMalformedIdParams({
      id: { status: 404, body: { error: 'Not Found', message: 'Analysis profile not found' } },
    }));
    await scope.register(callAnalysisProfilesRoutes, {
      prefix: P.callAnalysisProfiles,
      auth: platformProfileRouteAuth(),
      // The agency repository carries both methods the reference check reads
      // (`findLiveDependentsOnAnalysisProfile`, `countLiveCampaignsInheritingAccountDefault`);
      // without it PUT/DELETE answer 503 rather than retire a profile unguarded.
      dependents: agencyCampaignRepository,
    });
  });

  // ── DNC (no internal handler hop) ──────────────────────────────────────────────────
  await app.register(async (scope) => {
    // `dnc.routes.ts` DELETE answers 404 `DNC entry not found` for an id it cannot
    // find in the caller's scope; a malformed id is the same answer.
    scope.addHook('preHandler', rejectMalformedIdParams({
      id: { status: 404, body: { error: 'Not Found', message: 'DNC entry not found' } },
    }));
    await scope.register(dncRoutes, { prefix: P.dnc });
  });

  // ── The caller-ID list (no internal handler hop; no path params) ─────────────────────
  await app.register(async (scope) => {
    await scope.register(phoneNumberRoutes, { prefix: P.phoneNumbers });
  });

  // ── Agent and supervisor actions (`proxy-agency-agent.routes.ts`) ────────────────────
  await app.register(async (scope) => {
    // The handlers answer an id they cannot find with 404 `Session not found` / `Attempt not
    // found` (`requireOwnedSession` / `requireOwnedAttempt`); a malformed id is the same answer rather than a `uuid`-cast 22P02.
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: { status: 404, body: { error: 'Not Found', message: 'Session not found' } } },
      { onlyUnder: `${P.proxyAgency}/sessions/` },
    ));
    scope.addHook('preHandler', rejectMalformedIdParams(
      { id: { status: 404, body: { error: 'Not Found', message: 'Attempt not found' } } },
      { onlyUnder: `${P.proxyAgency}/attempts/` },
    ));
    await scope.register(proxyAgencyAgentRoutes, { prefix: P.proxyAgency });
  });

  // ── The agent station socket, at the console's path ────────────────────────────────
  // Served only at `/proxy/agency/station/:sessionId`: the route hands the socket to
  // `handleStationSocket`. `/api/v1/agency/station` is not registered (see the route).
  await app.register(proxyAgencyStationRoutes, {
    prefix: P.proxyAgencyStation,
    getRuntime: () => (ctx ? getAgencyRuntime() : null),
  });

  // ── The supervisor's listener socket (docs/listening.md §3) ─────────────────────────
  // Authenticated by the grant's single-use token, like the station by its own.
  await app.register(proxyAgencyListenRoutes, {
    prefix: P.proxyAgencyListen,
    getRuntime: () => (ctx ? getAgencyRuntime() : null),
  });
};

/**
 * The agency area's session-less surfaces: the report renderer's signed callback,
 * `POST /webhooks/reports/rendered` (`routes/webhooks/report-rendered.ts`, docs/reports.md RP13),
 * and MagickVoice's signed events for a link, `POST /api/v1/webhooks/<provider>/:linkId`
 * (`routes/webhooks/integration-events.ts`, docs/integrations.md MV111). Their own plugin,
 * registered by `app.ts` beside {@link agencyPlugin}, because everything that plugin registers is a
 * console route behind a session (the agent-reach and route-table suites hold it to that); each is
 * authenticated by its HMAC signature alone.
 */
export const AGENCY_WEBHOOK_PREFIX = '/webhooks';

export const agencyWebhooksPlugin: FastifyPluginAsync<{ ctx: AppContext | null }> = async (app, opts) => {
  const reports = opts.ctx?.config.agency.reports ?? agencyConfigSchema.parse({}).agency.reports;
  await app.register(reportRenderedWebhookRoutes, {
    prefix: AGENCY_WEBHOOK_PREFIX,
    callbackSecret: reports.callbackSecret,
    previousCallbackSecret: reports.callbackSecretPrevious,
    retentionDays: reports.retentionDays,
  });
  await app.register(integrationEventsWebhookRoutes, { prefix: INTEGRATION_WEBHOOK_PREFIX });
};

/** The prefix MagickVoice's events are posted under, as the receiver URL is built (`integration-link-service.ts`). */
export { INTEGRATION_WEBHOOK_PREFIX };

/** The running runtime, or a throw a handler turns into its own error answer. */
function liveRuntime(): AgencyRuntime {
  const runtime = getAgencyRuntime();
  if (!runtime) throw new Error('agency runtime is not running');
  return runtime;
}

/**
 * An `AgencyRuntime` whose every member is read from the current runtime at access time.
 * `agencyRoutes` takes the runtime object once at registration; this keeps that
 * signature without pinning whichever instance existed then.
 */
function lazyRuntime(): AgencyRuntime {
  return new Proxy({} as AgencyRuntime, {
    get(_target, prop) {
      const runtime = liveRuntime();
      const value = Reflect.get(runtime, prop, runtime) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(runtime) : value;
    },
  });
}
