# Seams and module boundaries

The module boundaries inside `apps/server` and the fixed interfaces between them: which files
each module area owns, which config keys each declares, where shared infrastructure lives, and the
cross-module seams. Read it before moving a file, adding a config key, route plugin or
bootstrap, or changing anything under `apps/server/src/seams/`. Source comments cite this file.
Checked against the tree on 2026-10-09; §3.1 on 2026-10-30; §3.1, §3.4, §4 and §5 on 2026-11-07
(Plivo steps 3 and 4); §2 and §3.6 on 2026-11-12 (Mode B); §3.1 on 2026-11-16 (live call listening); §4's listen revocation and §3.1's `hasActiveCall` on 2026-11-17; §2's campaign templates family on 2026-11-22; §2's integrations family and `agency.magickvoice` keys on 2026-11-28; §2's automation run log and `agency.automations` keys on 2026-11-29; §2's Twilio keys, §3.5 and §5 on 2026-12-03 (Twilio, docs/twilio.md).

The rule for the seams below: change the interface deliberately, in one commit with its consumers
and its pinning test, never by adapting one side to the other.

## 1. Where files go

| Kind of file | Where |
|---|---|
| Server modules | `apps/server/src/<area>/...` |
| Repositories and models used by more than one area | `packages/db/src/repositories/`, `packages/db/src/models/` |
| The agency repository and its model (they import about fifteen `apps/server/src/agency/` modules) | `apps/server/src/db/repositories/agency.repository.ts`, a barrel over one file per repository class in `apps/server/src/db/repositories/agency/` (callers and `vi.mock` use the barrel path); `apps/server/src/db/models/` (decision B12) |
| Logger, log context, crypto, metric instruments, tracing (`Traced`, `withSpan`) | `packages/observability/src/` |
| Metric declarations | `packages/observability/src/metrics/<area>.ts` |
| The dialer's wire contract | `packages/contracts/src/agency.ts`, a barrel over `packages/contracts/src/agency/` |
| UI components, hooks and helpers used by both SPAs | `packages/web-ui/src/` (decision B23) |
| Colour tokens and palettes for both SPAs (never colour values in `global.css`) | the contract `packages/web-ui/src/theme/tokens.ts`, one palette per file in `packages/web-ui/src/theme/palettes/`, registered in its `index.ts` (decision B29, `docs/theming.md`); the agent app's colours are generated from them by `tooling/palette-dart.mjs` into `apps/mobile/lib/app/theme/palettes.g.dart`, never written by hand |
| Leaf dialer rules (no imports, or only contracts and other leaves: abandonment predicate, timers, rates, keyset cursor, success disposition, ...) | `packages/domain/src/` |
| A route plugin's routes, once it is large | the exported plugin function, its hooks and module note stay in `apps/server/src/api/routes/<family>.routes.ts`; the routes go in `apps/server/src/api/routes/<family>/` as `register…(app)` functions it calls on the same instance, so its hooks apply to them and the area plugin does not change |
| Helpers shared by several route files (ownership probe, parse-or-400, CSV attachment, page drain, ...) | `apps/server/src/api/routes/helpers/` |
| Composition for several processes on one host: process roles, the IPC protocol and channel, the child supervisor, the socket handoff, the media and analysis worker entries, the readiness and shutdown order (`docs/scaling.md`). Composition like `bootstrap/` and `seams/`, not a fifth module area | `apps/server/src/cluster/` |
| Unit and integration tests | the package's `test/unit/<path>` and `test/integration/<path>`, mirroring `src/<path>` |

## 2. Module-area files in the shared server

Each module area (decision B4) has one file of each kind:

| Kind | Platform | Agency | Voice | Analysis |
|---|---|---|---|---|
| Config block | `apps/server/src/config/blocks/platform.ts` | `.../agency.ts` | `.../voice.ts` | `.../analysis.ts` |
| Routes | `apps/server/src/api/platform.plugin.ts` | `.../agency.plugin.ts` | `.../voice.plugin.ts` | `.../analysis.plugin.ts` |
| Background work | `apps/server/src/bootstrap/platform.ts` | `.../agency.ts` | `.../voice.ts` | `.../analysis.ts` |
| Metrics | `packages/observability/src/metrics/platform.ts` | `.../agency.ts` | `.../voice.ts` | `.../analysis.ts` |

An area's routes plugin registers one route plugin per family, each in its own scope. The latest
in the agency plugin is `api/routes/proxy-agency-floor.routes.ts` (decision B28b): the Live floor's
`GET /proxy/agency/floor` and `GET /proxy/agency/promises/summary`, no path params (the routes
validate their query with their own 400s), its hooks the session, the tenant context and
`Cache-Control: no-store`; the floor reaches the internal `GET /api/v1/agency/floor` (owner `none`
in `api/core-owners.ts`) through `callCore`. The newest is `api/routes/proxy-agency-my-day.routes.ts` (BE-1, the agent's own day on a
campaign); before it `api/routes/proxy-agency-floor-assist.routes.ts` (LF4,
LF5): Need help's `POST`/`DELETE /proxy/agency/sessions/:id/help` and a supervisor's
`POST /proxy/agency/sessions/:id/messages`, in a scope of their own whose malformed-id guard answers
the agent routes' `Session not found`; its hooks the session and the tenant context; they reach the
internal `POST /api/v1/agency/sessions/:id/help`, `…/help/cancel` (owner `session_param`) and
`POST /api/v1/agency/supervisor-messages` (owner `body_session`) through `callCore`. Its background
work is the Need help expiry sweep, started and stopped by `bootstrap/agency.ts` (the primary
only). No seam is added or changed: the floor assist frames ride the station registry's `send`, and
with media workers the station directory's (`station.send` over IPC), both typed
`AgencyStationServerFrame`, of which they are members.
Beside it, `api/routes/proxy-agency-callbacks.routes.ts`
(decisions LF1, LF22): the account's `GET /proxy/agency/callbacks`, with the same hooks and gate,
served by the public layer from SQL (no `callCore`), its query validated with its own 400.
`api/routes/proxy-agency-call-lists.routes.ts` (docs/call-log.md §7) is the same kind:
`GET /proxy/agency/calls` (`agency.supervise`) and `GET /proxy/agency/my-calls`
(`agency.station.connect`), no path params, its hooks the session, the tenant context and
`Cache-Control: no-store`, behind the dialer's flag, served from SQL (the call log read at the
account's and an agent's scope); each validates its query with its own 400. No seam, config key
or bootstrap is added.
`api/routes/proxy-agency-analysis-retry.routes.ts` (docs/call-log.md §11) is the same kind:
`POST /proxy/agency/calls/:id/retry-analysis`, `GET /proxy/agency/calls/analysis-failures` and
`POST /proxy/agency/calls/analysis-failures/retry` (`agency.supervise`), its hooks the session,
the tenant context and `Cache-Control: no-store`, behind the dialer's flag and the call analysis
flag, served from SQL (the analysis job repository; no `callCore`); its path id and its campaign
are checked by the route (404). It reaches the analysis worker only through the existing handle
(`getDialerAnalysisWorker()?.wake()`), which wakes analysis child processes over IPC too. No seam,
config key or bootstrap is added.
`api/routes/proxy-agency-call-settings.routes.ts` (docs/call-log.md §5) is the same kind:
`GET` / `PUT /proxy/agency/call-settings` (`agency.calls.manage`) and
`GET /proxy/agency/campaigns/:id/inbound-default-routes` (`agency.supervise`), its hooks the
session and the tenant context, behind no flag, served from SQL; its one path id is checked by
the route (404). No seam, config key or bootstrap is added: the setting is read by the agency
area's own repository where calls are made and saved.
`api/routes/proxy-agency-compare.routes.ts` (Compare agents, docs/compare-agents.md §8) is the same
kind: `POST /proxy/agency/compare/query`, `GET /proxy/agency/compare/options` and the saved views
(`GET|POST /compare/views`, `PATCH|DELETE /compare/views/:id`), its hooks the session, the tenant
context and `Cache-Control: no-store`, `agency.supervise` then the `agency_compare_enabled` flag
(each route's own preHandlers, `compareGuards` in `proxy-agency-compare/shared.ts`, before any body is
read), served from SQL by `agency/compare/` (no `callCore`), its ids validated by its own routes (no wrapper
id guard). It owns one `CompareReads` per registration (the read's caches and its limiter: per
tenant and process-wide), cleared when the app closes. No config key, bootstrap or seam is added.
`api/routes/proxy-agency-team-performance.routes.ts` (Team performance, docs/team-performance.md
§4) is the same kind: `GET /proxy/agency/team-performance`, its hooks the session, the tenant
context and `Cache-Control: no-store`, `agency.supervise` then the `agency_team_performance_enabled`
flag, served from SQL by `agency/team-performance/` (no `callCore`), its campaign id validated by its
own query schema. It owns one `TeamPerformanceReads` per registration (its cache and its limiter: per
tenant and Compare's process-wide share), cleared when the app closes. No config key, bootstrap or
seam is added; its limits are constants in the contract.
`api/routes/proxy-agency-coaching.routes.ts` (talking style coaching, docs/talking-style.md §10.6)
is the same kind, its routes in `api/routes/proxy-agency-coaching/` (`read.ts`, `calls.ts`,
`plans.ts`, `settings.ts`, with `shared.ts`): `POST /coaching/query`, `GET /coaching/options`,
`GET /coaching/calls/:callId`, `POST /coaching/calls/:callId/feedback`, `GET|POST /coaching/plans`,
`GET|PATCH /coaching/plans/:id`, `GET /coaching/settings`, its hooks the session, the tenant
context and `Cache-Control: no-store`, `agency.supervise` then `agency_talking_style_enabled`
(`coachingGuards`), served from SQL by `agency/coaching/` (no `callCore`), its ids validated by its
own routes (a malformed one is the family's 404). Its `CoachingReads` (one per registration) takes
the process's ONE limiter with Compare's (`compareFamilyLimiter`, `BudgetedReads`' `limiter`), so
the two pages are counted together. Its one config key is the analysis block's `talkingStyle` (the
reading's, below). No seam or bootstrap is added: the reading rides the analysis hooks' existing
enqueue (`analysis/talking-style-gate.ts`, the seam's signature unchanged; guarded, so a gate that
throws never fails the enqueue) and the runner's
completion transaction (`dialerAnalysisJobRepository.completeWithAnalysis`'s `alongside` write, a
`packages/db` repository option, not a seam).
`api/routes/proxy-agency-campaign-templates.routes.ts` (campaign templates, docs/campaign-templates.md
§6) is the same kind, its routes in `api/routes/proxy-agency-campaign-templates/` (`read.ts`,
`write.ts`, `apply.ts`, with `shared.ts` and `validate.ts`): the twelve
`/proxy/agency/campaign-templates*` routes (list, `effective`, one template, its versions and one
version, create, replace, make and clear the default, archive, restore, apply), its hooks the
session, the tenant context and `Cache-Control: no-store`, then each route's own preHandlers
(`templateGuards` in `shared.ts`: the RBAC floor, then the `agency_campaign_templates_enabled`
flag, before any body is read), served from SQL by `AgencyCampaignTemplateRepository` (no
`callCore`), its ids validated by its own routes (a malformed id is the uniform 404; no wrapper id
guard). Only apply reaches the internal handler, through the campaign settings PATCH as one
function, `api/routes/helpers/campaign-patch.ts` (`patchCampaignConfig`, its checks and its
`config_changed` audit), which `PATCH /proxy/agency/campaigns/:id` now calls too, so an apply can
never write what the PATCH would refuse. An apply names the templates it applies in `callCore`'s
typed `templateApply`, which sets the internal `x-mgkvc-template-apply` header (base64url JSON of
the template and its based-on), so the internal PATCH stores the campaign's `template_source` in
the settings' own transaction; `callCore` strips that header from forwarded headers, as it does
the tenancy and proven-campaign ones, so a client can never send it (`test/unit/api/core-dispatch.test.ts`).
Beside it in `helpers/`, `tenant-wide-seat.ts`
(`tenantWideSeatRefused`, AA1's organisation-wide seat check) is shared by `POST /accounts` and the
organisation template writes (CT3), and `campaign-template-refusal.ts` (the template refusal body,
its words and status per code) by the template routes and the campaign create, whose `template_id`
can be refused (CT8). No config key, bootstrap or seam is added.

The automation rules' outbox (`docs/integrations.md` §8, MV36) adds background work to the agency
area: `bootstrap/agency.ts` starts the worker (`agency/integrations/action-run-worker.ts`) in the
primary only, beside the sweeps, and stops it with them, once its three injections are set by
`configureAutomationWorker` (the `IntegrationTransport`, the account's key, the tenant's gate;
unset, it is not started). Its metrics are the agency area's (`agency_action_run*`). No route, config
key or seam is added; the port it sends through is the MagickVoice link's
(`agency/integrations/integration-transport.ts`). Phase 2 (MV74) starts the messages' status check
(`agency/integrations/action-run-status-check.ts`) by the same call (`startAutomationWorker`), with
the worker's injections, in the primary only, and stops it with the worker. It adds two routes to the
link's plugin (`api/routes/proxy-agency-integrations.routes.ts`: `GET /proxy/agency/integrations/magickvoice/connections` and
`/proxy/agency/integrations/magickvoice/templates`, MV77) and `0083_action_run_sends.sql` with `0084_action_run_sends_validate.sql`; no config key, plugin or seam.

Config blocks must declare **disjoint top-level keys** (enforced at load by `config/schema.ts` and
by `test/unit/config/blocks-disjoint.test.ts`). The keys each block declares:

| Block | Top-level keys |
|---|---|
| `base.ts` | `server`, `db`, `redis`, `otel`, `processes` |
| `platform.ts` | `firebase`, `superAdmin`, `mailjet`, `brand`, `invites`, `localCache`, `consoleBaseUrl`, `auditPartitions`, `userRateLimit`, `mobile`, `push`, `dialling` (docs/security.md SEC10, SEC14: `DIALLING_DEFAULT_CEILING`, `DIALLING_DEFAULT_CALLING_CODES`), `sessions` (docs/security.md §2: `AUTH_SESSION_MAX_AGE_HOURS`, `FIREBASE_AUTH_EMULATOR_HOST`), `auditNumberHashSecret` (docs/security.md SEC102: `AUDIT_NUMBER_HASH_SECRET`) |
| `agency.ts` | `agency` |
| `voice.ts` | `concurrency`, `telephony`, `telephonyCredentials`, `rateLimit`, `s3`, `staticCallTts`, `audio`, `analytics` |
| `analysis.ts` | `postCallAnalysis`, `dialerAnalysis`, `voicelinkRecording`, `plivoRecording`, `twilioRecording`, `recordingUrlSigningSecret`, `retention`, `talkingStyle` (docs/talking-style.md §10.7: `TALKING_STYLE_MIN_TALK_SECONDS`, `TALKING_STYLE_MAX_MOMENTS`) |

A module that needs S3 reads `config.s3` rather than declaring its own key.

Twilio (docs/twilio.md, TW-A to TW-E) adds keys inside existing top-level keys and one top-level key:

- `voice.ts`: `telephony.twilio` (`webhookBaseUrl`, `accountSid`, `authToken`, `callsPerSecond`,
  `dialRateMaxWaitMs`, `requestTimeoutMs`, `ringTimeoutSeconds`, `inboundFallbackUrl`; the
  `TWILIO_*` names in `operations.md`) and `telephony.requireTwilio` (set when
  `TELEPHONY_ENABLED_PROVIDERS` names `twilio`), under the block's `telephony` key. The service's
  Twilio account is optional: both halves or neither, refused at load otherwise (TW3).
- `analysis.ts`: `twilioRecording` (`redirectHosts`, `TWILIO_RECORDING_REDIRECT_HOSTS`), a new
  top-level key beside `plivoRecording`.
- The inbound registry, `telephony/inbound/inbound-carriers.ts` (TW19): each inbound carrier's
  client factory, settings, error reading and operator copy, read by the inbound operator service,
  its wiring (`telephony/credentials/index.ts`) and the inbound monitor, so none of them imports a
  carrier. Inside the voice area; not a seam.
- The IPC request `carrier.gossip_callback` and the events `gossip.request_sync` (worker to main) and `gossip.edge_restarted` (main to workers) (`cluster/ipc-protocol.ts`;
  docs/scaling.md §3.2).
- The IPC message `carrier.twilio_callback` (`cluster/ipc-protocol.ts`): Twilio's answer, status
  and recording callbacks forwarded by the primary to the media worker their URL's `w` names, the
  same shape as `carrier.plivo_callback` with Twilio's one signature header
  (`x-twilio-signature`); the worker runs `handleTwilioCallback` (`api/routes/webhooks/twilio.ts`).
  The forwarder is `MediaCluster.twilioCallbackForwarder` (`cluster/media-cluster.ts`).
- The path-token stream routes (TW8): `GET /api/v1/webrtc-call/:id/pstn-stream/:token` and
  `…/:token/:w` beside the query form (`PSTN_STREAM_ROUTES`, `api/routes/webrtc-call.routes.ts`),
  for a carrier module that says `streamTokenIn: 'path'`. The same handler, the same handoff (the
  hint read from the `:w` segment, `wsOwner.hintParam`), the media-leg rate-limit bucket and the
  frame-size table; the token segment is redacted in log lines and spans (`utils/redact-url.ts`)
  and in request logs (`packages/observability/src/url-scrub.ts`).

No bootstrap or seam is added: the calls-per-second gate moved to `telephony/dial-rate.ts` and is
still set at voice bootstrap; Twilio's inbound routes call the same `InboundCallRouter` (§3.5).

GosSIP's trunks (docs/gossip.md §2, §3) add:

- `voice.ts` config: `telephony.gossip` (`baseUrl`, `consumer`, `token`, `callbackSecrets`,
  `webhookBaseUrl`, `ringTimeoutSeconds`, `reconnectWindowMs`; the `GOSSIP_*` names in
  `operations.md`), under the block's `telephony` key; the first five are set together or not at all.
- `api/routes/super-admin-gossip-trunks.routes.ts`, registered by `api/platform.plugin.ts`:
  `GET|POST /super-admin/gossip/trunks`, `PUT|DELETE /super-admin/gossip/trunks/:id` and
  `POST /super-admin/gossip/trunks/sync`; and `POST /super-admin/phone-numbers/:id/trunk` in the phone routes.
  They reach the voice area directly (§3.4).
- Background work: `startGossipSync` in `bootstrap/voice.ts` (the main process only) starts the trunk
  sync when the settings are there, refuses to boot without Redis, and stops it on shutdown.
- `telephony/gossip/gossip-sync-seam.ts` (`setGossipSync`, `getGossipSync`): a slot inside the voice
  area, filled by `startGossipSync`, through which the edge's callbacks and a dial that finds its
  trunk missing reach the sync. In a media worker it forwards to the main process over IPC (`installIpcGossipSync`); null in the main process while the carrier is off. Not a seam of §3.

`api/routes/proxy-agency-integrations.routes.ts` (the account's MagickVoice link, docs/integrations.md
§2) is the same kind: `GET`, `POST` and `DELETE /proxy/agency/integrations/magickvoice` and `POST
…/verify` and `…/rotate`, no path params, its hooks the session, the tenant context and
`Cache-Control: no-store`, then each route's own preHandlers (`agency.integrations.manage`, then the
account scope, and on the `POST`s the `agency_automations_enabled` flag; Fastify has parsed the body by then, but no
handler uses it until they pass), served from SQL
and the integration port by `agency/integrations/` (no `callCore`). It adds the agency block's
`agency.magickvoice` keys (`baseUrl`, `timeoutMs`, `transport`; `AGENCY_MAGICKVOICE_*`, MV18) under the
block's one top-level key, so no top-level key; no bootstrap or seam is added. Every call to
MagickVoice goes through the `IntegrationTransport` port; `agency/integrations/magickvoice-fetch-transport.ts`
is the one file that calls it (MV15, MV16). The automations' safety limits are the block's `agency.automations` keys
(`contactCap`, `contactCapHours`, `sendsPerMinute`, `startsPerMinute`; `AGENCY_AUTOMATION_CONTACT_CAP`,
`AGENCY_AUTOMATION_CONTACT_CAP_HOURS`, `AGENCY_AUTOMATION_SENDS_PER_MINUTE`,
`AGENCY_AUTOMATION_STARTS_PER_MINUTE`; docs/integrations.md MV53, MV54, MV164), with the status check's first look (`statusFirstCheckSeconds`,
`AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, MV99) and the limit on an unclear send after a Stop
(`unclearAfterStopHours`, `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS`, MV98), under the same one top-level key; no seam is added: the outcome-save hooks are calls inside the
agency area (`agency/integrations/outcome-hook.ts`), and so are the campaign-transition hooks
(`agency/integrations/transition-hook.ts`, asked by `campaign.repository.ts`'s status changes through the hook slot
`setCampaignTransitionHook`, which `bootstrap/agency.ts`'s `startAgency` fills at boot, MV130; a slot inside the agency area, not a seam).
`api/routes/proxy-agency-automation-runs.routes.ts` (a campaign's automation run log, docs/integrations.md
§7, MV56–MV63) is the same kind: `GET /proxy/agency/campaigns/:id/automation-runs`, its hooks the
session, the tenant context and `Cache-Control: no-store`, `agency.supervise` then the account scope and
the dialer's flag (not `agency_automations_enabled`, MV57), its one path id checked by the route
(`accountCampaignOrRefuse`: the uniform 404; no wrapper id guard), served from SQL by
`ActionRunLogRepository` (no `callCore`), its query validated with its own 400. It adds one index
(`0081`); no config key, bootstrap or seam.
Phase 3 (docs/integrations.md §10, MV105–MV119) adds to the link's plugin `PUT` and `DELETE
/proxy/agency/integrations/magickvoice/signing-secret` (the link's permission and account scope;
`PUT` behind the flag, `DELETE` not, MV19), and a second session-less agency surface,
`api/routes/webhooks/integration-events.ts`: MagickVoice's signed events at
`POST /api/v1/webhooks/<provider>/:linkId`, registered by `agencyWebhooksPlugin` (`api/agency.plugin.ts`,
beside the report renderer's callback) under the carrier webhooks' prefix, so the limiter's
`webhook` bucket. Its own encapsulated JSON parser keeps the raw bytes (the signature is over
them), as the report callback's does; the route table lists it as a server-only surface
(`test/unit/api/agency-route-table.test.ts`), and the voice route table leaves it out. It adds the
agency block's `agency.magickvoice.webhookBaseUrl` key (`AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL`, MV106)
under the block's one top-level key, `0086` and `0087`, and a retention-purge step (MV114); no
bootstrap or seam.
Phase 3's A2 (docs/integrations.md §11, MV120–MV129) adds background work to the agency area's
bootstrap: the events sweep (`agency/integrations/integration-event-sweep.ts`), started by the same
call as the worker and the status check (`startAutomationWorker`, `bootstrap/agency.ts`), with their
injections, in the primary only, and stopped with them. It adds the agency block's
`agency.automations` keys `eventsSweepSeconds`, `eventsPageSize` and `eventsMaxPages`
(`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, `AGENCY_AUTOMATION_EVENTS_PAGE_SIZE`,
`AGENCY_AUTOMATION_EVENTS_MAX_PAGES`, MV128; `eventsSweepSeconds` 0 is off, the sweep not started) under the block's one top-level key, an optional
`eventsFlowing` injection of the worker and the status check (MV125), and `0088` (with `0089`, MV157); no route, plugin
or seam.

The platform area's super-admin routes (`api/routes/super-admin.routes.ts`) register one family per
file under `api/routes/super-admin/`, each inside the one authenticated scope. The newest is
`super-admin/tenant-access.ts` (docs/tenant-access.md TA11, TA12): `GET`/`PUT
/super-admin/tenants/:id/access`, `GET /super-admin/tenants/:id/access/impact` and `POST
/super-admin/tenants/:id/access/restore`, writing through the platform's `TenantAccessService`
(`apps/server/src/tenant-access/`); `tenants.ts`'s list and detail carry each tenant's
`access_level`. That service's background work (its boot load and 30 s reload) is started and
stopped by `bootstrap/platform.ts`, and by the media child's boot in a worker; migration `0101`. Its
seam is §3.7.

Keys inside a block are the block's own. One the seams below rely on: `agency.awayRingMaxMs`
(`AGENCY_AWAY_RING_MAX_MS`, default 4 h, 1 min to 24 h; Mode B, IQ67), how long one absence on
the `away_ring` break may last. It is the Redis key's TTL, and the away-ring reconcile
(`agency/away-ring.ts`, run by `bootstrap/agency.ts` at boot and every minute) ends an absence past
it. The push senders' credentials (`PUSH_*`) are the platform block's (§3.6).

Composition files that every area depends on, changed with care: `packages/contracts/**`,
`packages/db/migrations/**`, `apps/server/src/seams/**`,
`apps/server/src/{app.ts,app-context.ts,index.ts}`,
`apps/server/src/config/{index,load,schema,env}.ts`, `apps/server/src/config/blocks/base.ts`, the
shared infrastructure in §4, root config and CI.

## 3. Seams

### 3.1 Voice engine → dialer runtime

The dialer runtime calls the bridge through exactly these members of `WebRtcBridgeManager`
(`apps/server/src/core/webrtc-bridge-manager.ts`):

```ts
class WebRtcBridgeManager {
  onLifecycle(listener: WebRtcLifecycleListener): () => void;
  createBridgedCall(params: WebRtcBridgedCallParams): Promise<WebRtcCallRecord>;
  createUnboundBridgedCall(params: Omit<WebRtcBridgedCallParams, 'browserSocket'>): Promise<WebRtcCallRecord>;
  bindBorrowedBrowserLeg(correlationId: string, ws: WebSocket): boolean;
  isCallEnding(correlationId: string): boolean;
  reattachBorrowedBrowserLeg(correlationId: string, ws: WebSocket): boolean;
  forceEndWithOutcome(correlationId: string, outcome: string, opts?: { onlyWhileRinging?: true }): Promise<boolean>;
  playClipToCarrierThenHangUp(correlationId: string,
    opts: { clipHash: string; outcome: string; status?: WebRtcCallStatus }): Promise<boolean>;
  getActiveCallIds(): string[];
  hasActiveCall(callId: string): boolean;
  gracefulShutdown(): Promise<void>;
  // Inbound calls (docs/inbound.md §3), P1:
  acceptInboundCall(params: WebRtcInboundCallParams): Promise<WebRtcInboundAcceptance>;
  playClipSequenceThenHangUp(correlationId: string,
    opts: { clipHashes: readonly string[]; outcome: string }): Promise<ClipSequenceResult>;
  // Connecting inbound callers (docs/inbound.md §5), P2:
  playInboundHold(correlationId: string, opts: InboundHoldOptions): Promise<InboundHoldResult>;
  stopInboundHold(correlationId: string): void;
  recordInboundAudio(correlationId: string, opts: InboundRecordOptions): Promise<InboundAudioRecording>;
  // Live call listening (docs/listening.md, LS8):
  openListenTap(callId: string, sink: ListenSink, options?: ListenTapOpenOptions): OpenListenTapResult;
}
export class WebRtcCallError extends Error {}
export interface WebRtcOutboundParams {}
export type WebRtcCallCorrelation =
  | { kind: 'attempt'; campaignId: string; agencyAttemptId: string }
  | { kind: 'manual'; manualCallId: string };
export interface WebRtcBridgedCallParams {} // WebRtcOutboundParams + browserSocket, correlation, browserCloseGraceMs?
export interface WebRtcLifecycleEvent {}
export type WebRtcLifecycleListener = (event: WebRtcLifecycleEvent) => void;
```

`WebRtcOutboundParams` names the carrier (`provider`) and, for a carrier dialled on a
tenant's own account, the credential (`telephonyCredentialId`, decisions B18–B20): the bridge
pins it on the call row (an insert that re-checks it is `active`) and dials on it, never on the
service's own account. The refusals with nothing placed at the carrier each have their own
`WebRtcRejectReason` and emit no `ended`: the admission refusals, `station_socket_unavailable`,
`telephony_credential_unavailable` (the credential cannot dial; the dialer pauses the campaign
`carrier_account_unavailable`), `carrier_rate_limited` (a
calls-per-second limit) and `carrier_auth_rejected` (the carrier refused the credential, HTTP
401; the bridge marks the credential `invalid` against the secret version that dialled, and
the dialer pauses the campaign `carrier_auth`) and `carrier_dial_not_sent` (the adapter
would not send the dial: no webhook base, a malformed number or caller ID, the carrier's API
unreachable; `CarrierDialNotSentError`). `telephony_init_failed` is the carrier refusing a
dial: it ends the call first, with an `ended`.

`machineDetection` asks the carrier for answering-machine detection (docs/predictive.md stage 8),
honoured only where the carrier declares `machineDetection` (`carrierDetectsMachines`). Detection
is synchronous: the carrier's answer callback carries its verdict. A machine's is ended at once,
status `completed` and outcome `machine`, never answer-anchored, so the call emits no `answered`
and no `bridged`, only its `ended` (`answered: false`); a person's is answered as any call.

What a carrier may add to its `CarrierModule` (`telephony/carrier-module.ts`) and its adapter, all
optional and absent on VoiceLink, Plivo and Twilio (docs/gossip.md GS10):

- `InitiateCallResult.settled`: the far side refused before it rang and the dial's own answer says
  how. `createBridgedCall` then returns with the call already over: its `ended` (`answered: false`)
  is emitted before the promise resolves, no hang-up is sent and no ring deadline armed.
- `CarrierTerminalOutcome.fault` (`'trunk'`, `'busy'` for a full one, or `'edge'`): nobody was reached and it was not the contact's
  doing. The bridge puts it on the `ended` event of an unanswered call (a trunk's only while the phone
  had not rung) and the settlement uses the our-fault ledger; `lifecycle.noteFault` counts it, and is
  told the caller ID, which a full trunk's rests. `CarrierTerminalOutcome.trunkRefusal` (`'busy'` or `'refused'`)
  goes on the same event, rung or not, and `noteFault` is told `'refused'` where there is no fault: the dialler counts it
  toward the campaign's pause.
- `CarrierTerminalOutcome.answered`: the person had picked up, by the carrier's word. If no media ever came, the
  bridge settles the call as answered and `edge_lost`, and `ended` carries `carrierMedia: 'never'` (`'came'` otherwise,
  on a carrier with `tellsUnheardAnswers`) and `answeredUnheard` when no `answered` was emitted. The dialler clears a campaign's
  rows on `bridged`, not on `answered`, for such a carrier.
- `lifecycle.classifyStop(frame)`: why the media stream's `stop` ended the call; null leaves the end to the terminal
  callback. Absent, a `stop` ends the call `pstn_stream_stopped`.
- `hangupWaitMs`: how long a teardown waits for its hang-up request before `ended`; absent, to its end.
- `lifecycle.noteUnknownDial` is told the caller ID of a dial given up with no clear answer.
- `CarrierDialNotSentError.about` (`'trunk'` or `'number'`): the trunk did not answer the call request, or may
  not dial this one number. `CarrierRateLimitedError.about` (`'trunk'`): the limit is the trunk's own answer, not the edge's.
- `namedMeansPlaced`: a dial of unknown outcome whose call a callback or the stream already named is
  placed. Absent, such a dial is given up as before.
- `WebRtcBridgeManager.endCallsLostByCarrier(provider)`: after the carrier restarted, reads the state of each
  of this process's calls on it and ends those it no longer knows.
- In the catalogue entry, for the dialler: `holdsBusyCallerIds`, `unknownDialSpendsAttempt` and
  `trunkFaultsPauseCampaign` (docs/gossip.md §5).
- `media.readInbound(frame)`: the audio of a media frame; absent, `media.payload`.
- `media.reconnectWindowMs(telephony)`: the carrier opens a dropped socket again, so a close is not the
  end. The relay stays shut until a `start` names the same carrier call; the end of the wait
  ends the call (`pstn_stream_closed`) and hangs up, as does a stream that never starts (`edge_lost`, answered).
- `mediaUpgrade`: the carrier signs the upgrade request. `WebRtcBridgeManager.checkPstnUpgrade`
  checks it, the token and the call before the 101, in the process that completes the upgrade.

`correlation` says what a leg belongs to: a campaign attempt (the dialer) or a soft-phone call
(`agency_manual_calls`, `docs/softphone.md` §4.3). The `agency_calls` insert writes `campaign_id` +
`agency_attempt_id` with `origin = 'campaign'` for an attempt, and `origin = 'manual'` +
`manual_call_id` with no campaign or attempt id for a manual call (`ck_agency_calls_manual_correlation`).
The session's `correlationId`, which lifecycle events carry and every correlation-keyed member above
takes, is the attempt id or the manual call id. A `manual` leg honours `browserCloseGraceMs` only once
the carrier has answered: a station close while the phone still rings hangs up at once.

The browser leg's media format (`pcm16` or `alaw8`, contracts `AgencyStationMediaFormat`) is not a
parameter of these members: it travels on the socket. The station handler calls
`setBrowserLegMediaFormat(ws, format)` (`apps/server/src/core/bridge/browser-leg-media.ts`) at the
upgrade, and every member that attaches a socket reads it with `browserLegMediaFormatOf(ws)`
(untagged ⇒ `pcm16`). The two functions are pinned in the seam contract test below.

The exported types and `WebRtcCallError` are defined in `apps/server/src/core/bridge/bridge-types.ts`
and re-exported unchanged from `webrtc-bridge-manager.ts`, which stays the seam's module path (import
them from there). `WebRtcCallRecord` and `WebRtcCallStatus` come from `packages/db/src/models/agency-call.model.ts`.
The constructor takes the `TelephonyGuardHost` (`apps/server/src/core/telephony-guard-host.ts`),
which provides the concurrency guard (`acquireTelephonyConcurrency`, `releaseTelephonyLease`,
`wakeSelfHeal`). A type-level test, `apps/server/test/unit/core/webrtc-bridge-seam-contract.test.ts`,
checks that `WebRtcBridgeManager` satisfies an interface listing exactly these members, so a
signature change fails `tsc`.

The two inbound members take in a call a customer placed, whose `origin = 'inbound'` leg the
inbound answer webhook wrote: `acceptInboundCall` registers its session (answered at once, a media
deadline in place of the ring deadline, no browser leg), takes the shared slots and returns the
stream URL the answer XML names; admission never refuses it (IB5: `capacity` is `admitted`,
`account_full` (held with no slot), `no_capacity` (global or carrier scope full: held with no slot
to hear why) or `not_requested`), and a retried answer gets the live session's stream.
`playClipSequenceThenHangUp` waits for the carrier's media, plays the clips paced, then hangs up
under the outcome (`completed`); a caller who leaves mid-clip stops it with no hangup of ours
(`aborted`); `no_media`, `not_found` otherwise. The session's `correlationId` is the inbound call's
id. `WebRtcInboundCallParams`, `WebRtcInboundAcceptance` and `ClipSequenceResult` are in
`bridge-types.ts`, pinned by the same contract test.

P2 puts inbound callers through to agents. `WebRtcInboundCallParams` names `connectable`,
`browserCloseGraceMs`, `parkedSeconds` and `record` (P1's messages-only calls pass `false`, 0, 0,
`false`; a voicemail that is not connectable passes its budget floor as `parkedSeconds`, and the
call's budget is the longer of it and the account's max duration). A **connectable** call is parked: its browser leg is borrowed and unbound, so
`bindBorrowedBrowserLeg` (keyed on the inbound call's id) can put the agent's station socket on it
and a dropped socket after that is held `browserCloseGraceMs` for `reattachBorrowedBrowserLeg`. Its
budget is `parkedSeconds` (at least the media deadline) plus the account's max duration: the
answer's `maxDurationSeconds` (so the answer XML's stream timeout) and the slot and token lifetimes
are that sum, and the bridge's own timer ends a call still unbound after `parkedSeconds`
(`max_duration_reached`, a backstop behind the caller's queue). The bind is where the agent takes
over, synchronously and before the relay attaches: whatever the bridge plays to the caller stops (no
frame of it follows the bind), the max duration is re-armed in full and talk time counts from the
bind (0 for a call no agent took). With `record` (under the account's `allow_recording`), the call
is recorded from the `bridged` moment through the carrier's record-on-demand API
(`ProviderCapabilities.recordsOnDemand`, Plivo's Record API), with a `webhook` token minted then for
the recording callback (`…/webrtc-recording/:callId`, whose reader takes the `<Record>` element's
params and the Record API's alike); the hold is never recorded.

- `playInboundHold` waits for the carrier's media, plays `preambleClipHashes` once, then loops the
  hold clip (none, or one not on this replica: the built-in generated hold tone,
  `core/bridge/hold-tone.ts`) until it is stopped. It never hangs up. `released`: stopped with the
  caller still on (the bind, `stopInboundHold`, a recording, a later hold); `aborted`: the caller
  left; `no_media`, `not_found`. `onPreambleDone` (optional) is called once, synchronously, when
  the preamble has played and the loop starts: the inbound connector queues the caller from it,
  so no agent is bound during the greeting or the recording notice (docs/inbound.md §2, IQ5).
- `stopInboundHold` stops what the bridge plays to the caller, synchronously: an overflow message or
  a voicemail prompt can follow at once.
- `isCallEnding` answers whether the call keyed on the correlation id is over or tearing down (no
  session by that id, or one tearing down): what the inbound connector asks after a refused
  `bindBorrowedBrowserLeg`, so an ending call is left to its `ended` while one refused for any
  other reason has its offer cancelled.
- `recordInboundAudio` stops the hold, plays `promptClipHashes` once and, with `beep`, a 400 ms
  beep, then records the caller through a carrier tap installed only for the recording and fed
  before the relay's no-browser-leg drop, bounded to `maxSeconds` of audio and of wall clock. It
  never hangs up. It answers PCM16 at 16 kHz: `completed` (the maximum), `caller_left` (what was
  captured until the caller hung up), `no_media`, `not_found`.

`InboundHoldOptions`, `InboundHoldResult`, `InboundRecordOptions` and `InboundAudioRecording` are in
`bridge-types.ts`, pinned by the contract test.

`openListenTap` attaches a supervisor's sink to a call this process bridges, keyed on the call id
(`agency_calls.id`, the bridge session's id), for live call listening ([`listening.md`](listening.md)
§2, LS8). It is synchronous and never waits. It answers a `ListenTapHandle` (`callId`, `listenId`,
`attached`, `stats()`, `detach()`) or `{ refused }`: `not_found` (no session for the call here),
`ending` (it is settling), `not_bridged` (never bridged: still ringing, an inbound caller parked on
hold with no agent bound, or a carrier the bridge relays no audio for). Once bridged a call stays
listenable through an agent's dropped socket and its re-attach. The sink (`ListenSink`) is the
agency's listener socket: `send(message)` takes one tagged 20 ms A-law message and answers
`ListenSendResult` (`sent`, `dropped`, `backlog`, `closed`), and `close(reason, stats)` is called
at most once when the bridge ends it, with a `ListenTapEndReason` (`call_ended`, `tap_error`,
`send_backlog`, `listener_disconnected`) and the frames sent and dropped (`ListenTapStats`);
neither may throw or wait, and the bridge guards both. `call_ended` comes as the call starts to
settle (a VoiceLink hangup's `ending`, the top of the terminal teardown), before the session is
gone (LS15 f). A sink detached by its owner is never closed by the bridge. The caps (per call, per process, per supervisor) are the caller's,
and so is the tap's fault budget: `options` (`ListenTapOpenOptions { faultBudget }`, read when the
call's tap is made by its first sink) carries the agency's `AGENCY_LISTEN_FAULT_BUDGET`, so the
voice area reads no agency config; absent, `LISTEN_TAP_DEFAULT_FAULT_BUDGET` (50, the setting's
default; LS22). On a tap that ended under the attach the handle comes back detached
(`attached: false`) with the sink already closed, which the caller treats as the call gone.
`hasActiveCall(callId)` answers whether this process holds a bridge session for the call (a lookup
on the session map, never a copy of every id as `getActiveCallIds` makes): the listen grant asks it
before it mints, so a grant names only a call this process bridges.
`sendToListenerSocket(ws, message)` (`core/bridge/listen-tap.ts`) is the socket-backed `send`,
under `LISTENER_LIMITS` (`utils/ws-backpressure.ts`). The types are in `bridge-types.ts`, pinned by
the contract test, which also holds `ListenTapEndReason` inside the contract's
`AgencyListenEndReason`.

### 3.2 Voice engine → analysis

`apps/server/src/seams/bridge-analysis-hooks.ts`. The bridge calls
`getBridgeAnalysisHooks().onCallFinalized(facts)` when a call finalises (fire-and-forget; the bridge
never awaits analysis) and `.onRecordingReady(callId)` when the recording URL arrives (awaited;
the implementation swallows its own errors). Implementations catch and log rather than throw into
the bridge. The implementation is `apps/server/src/analysis/bridge-analysis-hooks.ts`, registered in
`apps/server/src/bootstrap/analysis.ts` only when the analysis worker is enabled; otherwise the hooks
stay no-ops. Tests cover both sides: the hooks are called with the right facts at both sites, and the
implementation enqueues correctly.

### 3.3 Super-admin concurrency writes → guard

`apps/server/src/seams/concurrency-control.ts`. The super-admin concurrency routes
(`api/routes/super-admin/concurrency.ts`) write the
allocation through the shared repository, then invalidate in order: settings cache, account guard,
provider guard (the two guard calls go through `getConcurrencyControl()`). The utilization read
(`getAccountCount`) and the provider-mode migration's drain check (`getDistributedAccountCount`, on
the account guard) go through it too. The voice engine registers the implementation in
`apps/server/src/bootstrap/voice.ts`; until then every call throws, so a write before wiring fails
loudly. `apps/server/test/integration/app/concurrency-seam-wiring.test.ts` proves the wiring through
`buildApp`. `startAgency` then wraps the registered implementation (`agency/pacing/limit-invalidation.ts`):
each `invalidateAccountLimit` / `invalidateProviderLimits` also publishes `account_limit_changed` on
the pacing invalidation bus, so the pacing engine's cached limit is dropped at the same point as the
guards'. The interface does not change; the agency stop unwraps it.

The super-admin credential routes use the same seam for a credential's own cap (`docs/carriers.md`
CR13): `PATCH /super-admin/telephony-credentials/:id/concurrency` writes the cap, then calls
`invalidateCredentialLimit` (the guard's 5 s cap cache, and media workers through the IPC event
`concurrency.invalidate_credential`); the credential list's `concurrent_calls_in_use` is read with
`getCredentialCounts`. Pacing reads the live counts the dial will be admitted against through the same seam
(`getProviderCount` for an account's carrier share, `getCredentialCounts` for a carrier account's cap;
CR15), and `withPacingInvalidation` also publishes `credential_limit_changed` on the pacing bus when a
cap changes.

### 3.4 Super-admin credential routes → carrier credential service

The super-admin telephony-credential routes (`api/routes/super-admin-telephony-credentials.routes.ts`,
registered by the platform plugin) call the voice area's `TelephonyCredentialService`
(`apps/server/src/telephony/credentials/`) directly through `getTelephonyCredentialService()`,
not through a registered seam. This is deliberate: the service holds no runtime state that
bootstrap must start (it is built lazily from the `telephonyCredentials` config block and the
shared repository, so it works the same before and after voice bootstrap), and the only
background work, the hourly sweep, is started from `bootstrap/voice.ts`. Route tests inject a
fake through the plugin's `service` option. If the service ever gains state that needs
bootstrap ordering, move it behind a seam like §3.3. Number sync
(`POST /super-admin/telephony-credentials/:id/sync-numbers`, `syncNumbers`) goes the same way, and so
does inbound on a credential (docs/inbound.md §8): the routes in
`api/routes/super-admin-telephony-credentials/inbound.ts`, registered by the same plugin, call
`TelephonyInboundService` through `getTelephonyInboundService()` (`telephony/credentials/`, built on
the credential service, which opens the secrets; tests inject a fake through the plugin's `inbound`
option). The super-admin phone routes call its §8.2 cascade (`reconcileNumber`) after an unassign,
retire or delete, the same way.

The super-admin SIP trunk routes and the phone routes call `GossipTrunkService`
(`telephony/gossip/gossip-trunk-service.ts`) the same way. It does have a part that bootstrap starts,
the trunk sync, and asks for it at each request: with none running an edit is saved and reads "not
sent yet".

The other readers of the credential store outside the voice area import it directly too, for the
same reason (no bootstrap state), and none of them opens a secret except through the service:

- campaign management (`agency/campaign-carrier.ts`) reads the voice area's carrier catalogue
  (`telephony/carrier-catalog.ts`: which account modes a carrier supports, docs/carriers.md CR1)
  and the shared credential repository, to check a campaign's carrier, credential and caller IDs;
- the super-admin phone routes read the catalogue and the credential specs
  (`telephony/carrier-number-source.ts`: are a carrier's tenant numbers synced or added by hand)
  to accept a number by hand on the service's account or pinned to a credential (CR6) and to
  refuse a pinned number assigned to another tenant (CR7);
- every recording fetch (the attempt and soft-phone recording proxies, signed playback, the
  analysis runner) asks `telephony/recording-access.ts` for the call's hosts and headers, which
  resolves the pinned credential through the service lazily (`getRecordingAccessResolver`).

### 3.5 Voice engine (inbound carrier callbacks) → agency (inbound router)

`apps/server/src/seams/inbound-call-router.ts`. The voice area owns the carrier-facing surface of
an inbound call, one route file per inbound carrier (`api/routes/webhooks/plivo-inbound.ts` under
`/api/v1/webhooks/plivo`: the credential's purpose token, the V3 signature over the URL stored on
the credential plus the query, the per-credential nonce, the XML Plivo runs;
`api/routes/webhooks/twilio-inbound.ts` under `/api/v1/webhooks/twilio`: the same token, Twilio's
signature over the stored URL plus the query, the status callback's signature hash as its replay
key, the TwiML Twilio runs, docs/twilio.md §2.10). The router is carrier-neutral: Twilio's route
renders the same decisions as TwiML (`spoken` as `<Say language="en-GB">`); what the call means is the agency area's, reached
only through `InboundCallRouter`: `answer(arrival, { signal })` returns a decision (`stream` with
the URL; `spoken` with an `InboundSpokenMessage`, `closed`, `callback` or `busy`, whose XML is the
voice area's, `PLIVO_INBOUND_SPOKEN_XML`, saying the words of the standard recordings the agency area
plays on its stream, `AGENCY_INBOUND_STANDARD_WORDS` in the contract; `hangup`; `fallback`), and the route aborts
`signal` when the answer's budget runs out and it has answered the fallback message, after which
the router places nothing more and leaves no follow-up; `ended(hangup)` settles the call (and records
the carrier's `durationSeconds`, Plivo's `Duration`, on it when the hangup carries one) and
returns its media leg, which the route then hands to the bridge as a carrier hangup
(`handleCarrierStatus`). The
implementation is `agency/inbound/inbound-call-router.ts`, registered by `bootstrap/agency.ts`
(`startInboundCalls` in `agency/inbound/start.ts`, after the startup sweep) and cleared at its stop; until then an arriving call
is answered with the fixed fallback message and nothing is written. Tests:
`test/unit/api/routes/plivo-inbound-webhooks.test.ts` (the route with a stub router, the unwired
default included, each spoken message, the signal), `test/integration/agency/inbound-call-router.test.ts`
(the router on real Postgres with a fake bridge) and `test/integration/telephony/plivo-inbound-e2e.test.ts`
(through `buildApp` and the bootstraps). Twilio's: `test/unit/api/routes/twilio-inbound-webhooks.test.ts`,
`test/integration/telephony/twilio-inbound-e2e.test.ts` and `twilio-inbound-connect-bridge.test.ts`.

### 3.6 Agency (ringing an away phone) → platform (push senders)

`apps/server/src/seams/push-sender.ts` (Mode B, IQ58–IQ74; `docs/mobile.md` "The ring channel
(Mode B)"). The platform area owns the carriers of a push (FCM HTTP v1 for Android, APNs VoIP for
iOS: credentials, signing, the HTTP calls, the error mapping, the metrics; `notifications/push/`);
what a push means (which device, when a phone rings, why it stops) is the agency area's, reached
only through `PushSender`:

- `send(device, payload, { ttlMs })`: `device` is a `PushSenderDevice` (the push device row's `id`,
  `platform`, `fcm_token`, `voip_token`; `pushTokenOf` in `@magick-agency/db/models/push-device.model`
  picks the token), `payload` the contract's `AgencyRingPush` (IQ61: never a name or a number),
  `ttlMs` how long the carrier may hold it. It answers `{ ok: true }` or `{ ok: false, reason,
  scope? }`, the reason one of the contract's `AGENCY_PUSH_FAILURE_REASONS` (`unregistered`,
  `invalid`, `rate_limited`, `unavailable`, `unconfigured`), and never throws. Whose trouble a
  failure is (`pushFailureScope`): `device` for `unregistered` and `invalid` (a token refused for
  good, which revokes the device: `pushFailureRevokes`) and for a failure the sender scoped to one
  device (`scope: 'device'`: an APNs 429, or a send held by the Retry-After one set); `service` for
  the rest (`unavailable`, `unconfigured`, an FCM 429, or a send held by the Retry-After one set). Only a `service` failure pauses ringing for the whole
  process.
- `configured(platform)`: whether the deployment has that platform's credentials.

`setPushSender` / `getPushSender` / `resetPushSender` (tests), as §3.5's router. Until an
implementation is registered, the unwired default answers every send `unconfigured` and no platform
is configured, so `away_ring` is refused `push_unavailable` and nobody is rung.

The implementation is `notifications/push/push-sender.ts` (`RoutingPushSender`, one sender per
configured platform), registered by `bootstrap/platform.ts` when the `push` config block configures
at least one platform and cleared and closed at its stop (platform stops last, after every area that
rings); boot logs which platforms can be rung. Config (`config/blocks/platform.ts`, parsed into keys
at load, so a broken credential fails boot naming the env key, never its value):

| Key | Meaning |
|---|---|
| `PUSH_FCM_SERVICE_ACCOUNT_JSON_B64` | Android. The base64 of a service account key file of the app's Firebase project (`project_id`, `client_email`, an RSA `private_key`). |
| `PUSH_APNS_KEY_P8_B64` | iOS, all five or none. The base64 of the team's APNs auth key (`.p8`, EC P-256). |
| `PUSH_APNS_KEY_ID`, `PUSH_APNS_TEAM_ID` | The key's id and the Apple team id (10 characters each). |
| `PUSH_APNS_BUNDLE_ID` | The app's bundle id, without `.voip` (the topic is `{bundle}.voip`). |
| `PUSH_APNS_ENV` | `sandbox` or `production`, no default: a debug build's token sent to production is refused `BadDeviceToken`, which revokes the device. |

- **FCM HTTP v1** (`fcm-sender.ts`): an RS256 assertion traded at `oauth2.googleapis.com` for an
  access token cached 55 minutes (single flight; a 401 drops it and sends once more). The platform
  bootstrap starts the sender (`RoutingPushSender.start`): the token is traded at boot and again
  5 minutes before it ends, in the background, so a ring never waits on the exchange (a failed one
  is logged and tried again a minute later). Each request is bounded by `AbortSignal.timeout` and,
  for a transport that ignores it, `withTimeoutOr`. A data-only
  message (`android.priority: HIGH`, `android.ttl` the ring window). `UNREGISTERED` →
  `unregistered` (a bare 404 never revokes: `unavailable`); 429/`QUOTA_EXCEEDED` → `rate_limited`
  (no scope: FCM does not say whether the device's or the project's quota was hit);
  `SENDER_ID_MISMATCH` and `INVALID_ARGUMENT` on `message.token` → `invalid`; 401/403, a bare 404,
  5xx, any other 4xx (a message refused as malformed), network, a failed token exchange and the
  5 s timeout → `unavailable`.
- **APNs VoIP** (`apns-sender.ts`): one reused HTTP/2 session to `api.push.apple.com` or
  `api.sandbox.push.apple.com`, dropped and reopened after a GOAWAY, an error, a close or a peer that
  answers neither the send nor a PING; an ES256 provider token minted every 50 minutes (and again
  on `ExpiredProviderToken`). Only `ring` and `test_ring` are sent (every VoIP push must report a
  call to CallKit); `ring_cancel` and `ring_off` answer `{ ok: true }` unsent. 410,
  `BadDeviceToken`, `Unregistered`, `ExpiredToken` → `unregistered`; `DeviceTokenNotForTopic` →
  `invalid`; 429 (`TooManyRequests`, per token) → `rate_limited`, scope `device`; 403, 5xx, any
  other 4xx, network and the timeout → `unavailable`. A stream refused unprocessed is sent once
  more; nothing that may have reached the phone is.
- A 429 holds sends back (`rate_limited`, unsent) until its `Retry-After` (10 s without one):
  nothing is retried inside a ring. The hold is as wide as the scope of the 429 that set it, and a
  held send answers that scope (`RetryAfterGate`): `device` for APNs (per token: that device alone),
  `service` for FCM (the project's quota: every Android send). Logs name the device row id, the push type and the call id,
  never a token. Metrics (`packages/observability/src/metrics/platform.ts`):
  `agency_push_sends_total{platform,result}` (`result`: `ok`, `skipped`, or the failure reason) and
  `agency_push_send_seconds{platform}`.
- The carriers' hosts are fixed. Tests reach the mock carrier (`test/mocks/push/`,
  `MockPushCarrier`: FCM as an in-process `fetch`, APNs as a loopback h2c server, both checking the
  signatures, with scripted answers per token or platform) through `createPushSender`'s transports
  or `setPushTransportsForTests`, never a configurable host.

**The agency side** reaches the seam only through `getPushSender()`: `AwayRingService`
(`agency/away-ring.ts`: `configured` in the `away_ring` refusals, `send` for `ring_off` and the test
ring, recording a failure on the device row, which revokes it on `unregistered` or `invalid`), the inbound
ring (`agency/inbound/inbound-ring.ts`: `ring` and `ring_cancel`; it never calls the seam itself, every
Mode B dependency of the inbound connector goes through `AwayRingService` as its `InboundAwayRing`
port, which also answers who may be rung, `configured` included) and the push-device routes
(`push_configured` in the device status). What it sends is the contract's `AgencyRingPush`; the
device rows are `agency_push_devices` (`0036_inbound_ring.sql`, read through
`db/repositories/agency/push-device.repository.ts`, the model in `@magick-agency/db`).
`AGENCY_AWAY_RING_MAX_MS` (§2) is the agency block's, not the push block's.

Tests: `test/unit/seams/push-sender.test.ts` (the interface at type level, the unwired default, set
and reset), `test/unit/notifications/push/*.test.ts` (the senders against the mock carrier, the
routing, the JWTs), `test/unit/config/push-config.test.ts`, `test/unit/bootstrap/platform.test.ts`
(the wiring).

### 3.7 Voice engine, inbound and background work → platform (tenant access)

`apps/server/src/seams/tenant-access-gate.ts` (docs/tenant-access.md TA6, TA8–TA10, TA15). Whether a
tenant's account is on hold is the platform area's (`apps/server/src/tenant-access/`: the
`tenant_access` table, its cache, the super-admin writes); the voice engine (`core/`), the inbound
router and the background workers ask only through `TenantAccessGate`:

- `refusesOutbound(tenantId)`: no new outbound call may start (TA6).
- `refusesInbound(tenantId)`: an inbound call is answered with the closed message (TA9).
- `allowsBackground(tenantId)`: automations, report periods and new summaries may run (TA10).

Each is a synchronous read of the process's in-memory copy, safe on the bridge's hot path.
`setTenantAccessGate` / `getTenantAccessGate` / `resetTenantAccessGate` (tests), as §3.5's router.
Until an implementation is registered the default allows everything, the behaviour of a tenant with
no hold.

The implementation is the process's `TenantAccessService`, registered by `bootstrap/platform.ts`
after its boot load (before `startVoice` and `startAgency`, so before any call or `listen`) and, in a
media worker, by `cluster/media-child-main.ts` after its own load. The primary relays every change to
its workers (`tenant_access.changed` over IPC, `cluster/primary.ts` → `media-child.ts`); each process
also reloads the table every 30 s. The request gate and the session payload read the service itself
(`peekTenantAccessService()`, null = allow), since they are in the platform area.

Call sites (docs/tenant-access.md §7): the bottom guard, the first statement of
`core/webrtc-bridge-manager.ts` `placeOutboundLeg`; the inbound router's decision
(`agency/inbound/inbound-call-router.ts` `decide`); the analysis enqueue
(`analysis/bridge-analysis-hooks.ts` `maybeEnqueueAnalysis`); the automation gate
(`agency/integrations/outcome-hook.ts` `readAutomationGate`) and worker
(`agency/integrations/action-run-worker.ts`); the reports tick (`agency/reports/tick.ts`); the
join routes' rehydrate-only check (`api/routes/agency/helpers.ts` `refuseNewSessionOnHold`, TA48);
the return from the soft phone (`agency/softphone/softphone-service.ts` `returnFromSoftphone`,
TA51); and the pacing reconciler (`agency/pacing-engine.ts` `superviseInner`), so pacing tests can
stub it. The
agency area's other two links use the service itself, through `tenant-access/index.ts`:
`bootstrap/agency.ts` registers the hold hook (`setTenantHoldHook`, the auto-pause in
`agency/account-hold-pause.ts`), and the station relay (`ensureTenantAccessStationRelay`,
`agency/station-registry.ts`, called by `startAgency` and by `agency/station-socket.ts` at each
attach) sends the `tenant_access` frame. The request gate (`tenant-access/request-gate.ts`) runs as
the last step of `api/middleware/tenant-context.middleware.ts`.

Tests: `test/unit/seams/tenant-access-gate.test.ts` (the default, set and reset),
`test/unit/bootstrap/platform.test.ts` and `test/unit/cluster/child-mains.test.ts` (the wiring and
its order), `test/unit/cluster/media-child-invalidations.test.ts` and
`test/unit/cluster/ipc-protocol.test.ts` (the relay), `test/unit/bootstrap/agency-tenant-access-wiring.test.ts`
(the hold hook and the station relay); each call site's tests are in docs/tenant-access.md §9.

### 3.8 Every dial path and the bridge → platform (dialling policy)

`apps/server/src/seams/dialling-policy.ts` (docs/security.md SEC10–SEC19). A tenant's dialling
policy (the calling ceiling, the allowed countries, the highest pause limit, the countries already
called) is the platform area's (`apps/server/src/dialling-policy/`: the `tenant_dialling_policy`
table, its 30 s cache, the super-admin routes); the agency dial paths, the guardrail and the voice
engine ask only through `DiallingPolicyReader`:

- `forTenant(tenantId)`: the policy resolved over the platform's defaults (`config.dialling`).
  Rejects only when it cannot be read and nothing is cached: the caller places no call.
- `noteDialledCode(tenantId, code)`: a call to a non-home country is being placed; true when it is
  the tenant's first (the caller audits it).

`setDiallingPolicyReader` / `getDiallingPolicyReader` / `resetDiallingPolicyReader` (tests). Until
one is registered the default reads the platform's defaults alone. `callingCeilingForDisplay`
answers a ceiling for a read that must not fail (the queue, the stats, a callback's time, My
contacts' queue fallback), falling back to `AGENCY_PLATFORM_CALLING_CEILING` only when the
tenant's cannot be read (a tenant's own may be wider, up to 8 AM–9 PM, SEC19a).
`maxAbandonmentPctFailClosed(tenantId, site)` answers the tenant's highest pause limit for the
guardrail, the predictive brake and New campaign's fill-in, failing closed to 0.5% when it cannot
be read and nothing is cached (SEC18; counted on `dialling_abandonment_max_unread_total{site}`).
The seam also re-exports `admitOutboundLeg`,
the bridge's check: the first statement after the tenant-access guard in
`core/webrtc-bridge-manager.ts` `placeOutboundLeg` (SEC12).

The implementation is the process's `DiallingPolicyService`, registered by `bootstrap/platform.ts`
and, in a media worker, by `cluster/media-child-main.ts`.

Tests: `test/unit/core/bridge-dialling-policy-guard.test.ts` (the bridge's check),
`test/unit/agency/pre-dial-gates-policy.test.ts`, `test/unit/agency/calling-ceiling.test.ts`,
`test/unit/agency/abandonment-tenant-maximum.test.ts`, and
`packages/db/test/integration/db/tenant-dialling-policy-migrations.test.ts`.

## 4. Shared infrastructure

Read or written by more than one module area, so it has one home (decision B10):

- Repositories in `packages/db/src/repositories/`: `agency-call.repository.ts` and its model;
  `account-settings.repository.ts`; `provider-concurrency.repository.ts`;
  `agency-campaign-agent.repository.ts` (staffing; membership revocation calls `closeAllForUser`);
  `feature-flag.repository.ts`; the two audit repositories; `telephony-credential.repository.ts`
  (voice resolves credentials through it; the super-admin routes manage them through the voice
  service, §3.4); `phone-number.repository.ts` and `tenant-phone-assignment.repository.ts` (the
  phone and super-admin routes, the voice area's number sync, and the agency area's caller-ID
  checks and soft phone, through `findAvailableForAccount`, which offers a synced number only while
  its credential is `active`).
- `apps/server/src/feature-flags/`: the flag service, with the registry in
  `@magick-agency/contracts/flags`. The super-admin override routes are built on it.
- `apps/server/src/audit/`: `auditLogger` (→ `audit_logs`, the "Dialer" half of the activity trail)
  and the platform audit logger with its catalog, vocabulary and actor types (→ `platform_audit_log`,
  the "Console" half). Both tables are kept (decision B7).

**The token-only ring routes reach the agency runtime before `callCore`.** Every other public route
gets its tenancy from the Firebase session and the tenant headers, then calls the internal handler
(B16). `POST /proxy/agency/inbound/calls/:id/ring/answering` and `…/ring/decline` carry no session
(native Android code posts them at the tap with the offer token alone, IQ71), so the public layer
asks the connector which tenant and account hold the call:
`getAgencyRuntime()?.inbound?.ringTenancy(callId)`, wired in `api/agency.plugin.ts` and passed to
`proxyAgencyInboundRingRoutes` as `ringTenancy`. A call the connector does not hold is the uniform
404 `ring_not_offered` and never reaches `callCore`; the token itself is checked by the internal
handler. The same lookup keys the routes' rate limit (per IP and ringing call). Pinned by
`test/unit/api/routes/proxy-agency-inbound-ring.routes.test.ts` (the lookup before `callCore`, no
Bearer) and `test/unit/api/agency-agent-reach.test.ts` (`TOKEN_ONLY_ROUTES`: the only agency HTTP
routes without a session).

**Platform's member routes reach agency's listen revocation.** Every platform route that changes
a membership calls `membershipAdded` or `membershipRevoked(tenantId, userId)`
(`rbac/membership-changed.ts`), which clears the membership cache and then calls its subscribers
without waiting for them (they run off the request path, LS22 w; each is told whether the change was
`added` or `revoked`), so a supervisor who may no longer listen is cut off at once
(docs/listening.md LS10): in `api/routes/user.routes.ts` the role change, the member removal and
`POST /users/invite` (a seat added, LS22 l); in `api/routes/invites.routes.ts` the invite's claim
(LS22 l); in `api/routes/super-admin/tenants.ts` the super-admin's add-user
(`POST /super-admin/tenants/:id/users`, LS22 l), role change and member removal (LS16 t). It is a hook (`onMembershipChanged`), not a reference to
the agency: the agency bootstrap subscribes the registry's `revokeUser` (`startAgency`) and the
primary of a multi-process server its `listen.revoke` broadcast to the media workers
(`startMediaWorkers`); with none subscribed only the cache is cleared, and a subscriber's failure
is logged, never thrown. Tests wait for the subscribers with `membershipNotificationsSettled()`. Pinned through the
real routes by `test/integration/agency/live-listen-e2e.test.ts` and, across processes,
`test/integration/cluster/live-listen.test.ts`; the super-admin's three by
`test/unit/api/routes/super-admin-memberships.test.ts`.

## 5. Known gaps

- **One real call on a VoiceLink sandbox** and **one real recording analysed** need vendor accounts
  that have not been provisioned. Not attempted. See [`status.md`](status.md).
- **One real Plivo call and recording** (Plivo step 5) needs a tenant's Plivo account. Every Plivo
  path has run only against the mock carrier (`apps/server/test/mocks/plivo/`).
- **One real Twilio call, inbound and outbound, with recording** (the staging check of
  docs/twilio.md TW30) needs a Twilio account. Every Twilio path has run only against the mock
  carrier (`apps/server/test/mocks/twilio/`).
