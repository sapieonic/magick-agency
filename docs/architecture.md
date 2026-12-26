# Architecture

How Magick Agency is built, concretely: the packages, how the server process is composed and
started, how the public API layer reaches the internal handlers, and how each subsystem (identity,
the dialer runtime, the voice engine, analysis, DNC, audit, the UIs) works, with file paths. Read
it before changing anything structural, and as the map when you first open the code. Why things
are the way they are is in [`decisions.md`](decisions.md) (cited by ID); what each module contains
and which tests cover it is in [`modules.md`](modules.md). Checked against the tree on 2026-10-09.

Comments in the code cite decisions by ID ("decision B8") and mark Manas's rulings with
`Q<n> (Manas, 2026-10-09)`.

## Monorepo layout

pnpm 10 workspace, Node 24 (`package.json`, `.nvmrc`). Workspace packages are consumed as
TypeScript source (B2); `tsc --noEmit` covers `src` and tests in each package (B1).

| Package | Responsibility |
|---|---|
| `apps/server` | The one Fastify process: identity, tenancy, super-admin auth, the HTTP API, the station WebSocket, carrier webhooks and the media WebSocket, the voice engine, concurrency guard, dialer runtime, analysis worker, sweeps and retention. Bundled by esbuild to `dist/index.js` (`scripts/build.mjs`, CommonJS, B5) |
| `apps/console` | Vite + React SPA: agent station, supervisor pages, team, invites, accounts, settings, customer history. Imports `packages/domain` for the customer-search number rule (the live preview runs the server's rule) and the agent station's customer-card rules (AS19: the name guess, the phone rule, the chosen tiles, the script's keys), so `docker/web.Dockerfile` copies it into the web build |
| `apps/super-admin` | Vite + React SPA (the super-admin console): tenants and their accounts, users, admins, phone numbers, feature flags, usage, audit |
| `packages/contracts` | Wire contract shared by the server and both UIs: dialer types (`agency.ts`, a barrel over `agency/`, including the campaign config defaults and rate floors), console wire types (`api/`, re-exported or derived from the dialer types), error-code unions (`errors.ts`), feature flags (`flags.ts`), roles and permissions (`rbac.ts`) |
| `packages/domain` | Pure dialer rules with no imports beyond contracts: abandonment predicate, break manager, the customer-search number rule (`customer-search-number.ts`, run by the server's search and the console's preview, ported to Dart in `agency_wire`), a roster row's hero fields (`context-hero.ts`, the contact panel's rule, used by the customer-history summary and the agent's own-contacts list), the agent station's customer card (AS19, `docs/agent-station.md`; ported to Dart in `agency_wire` and held to `packages/contracts/fixtures/agent/fact-rules.json`): the shared column readings (`context-columns.ts`), the parse of a column's value by type (`context-facts.ts`), the customer's name and place, by role or by guess (`customer-name.ts`, also every name shown beside a call), the phone rule, in full and masked (`fact-phone.ts`), the chosen facts' tiles (`fact-tiles.ts`) and the facts' keys, default names, legacy pre-fill and the script's reading of braces (`fact-fields.ts`); More details, the row's other columns and the loose phone reading (`more-details.ts`, AS20; not ported: the server builds them and the app draws what it sent), keyset cursor, rates, retry bounds and summary, success disposition, timers, and which catalog codes may be an automatic outcome (`auto-disposition.ts`). Imported by the server and the console |
| `packages/db` | pg pool (`connection.ts`), shared repositories and models, the baseline migration, `BASELINE.md` |
| `packages/observability` | pino logger, log context, PII masking, OTel meter and `@Traced`, metric declarations per module area under `src/metrics/` |
| `packages/web-ui` | UI pieces shared by both SPAs, consumed as TypeScript source: the 15 common components and `AppVersion` (the sidebar version footer) with their CSS modules, `ToastContext`, `global.css`, the palettes and colour token contract (`theme/`, B29, `docs/theming.md`), error and format helpers, `parseApiErrorBody` (both API clients), the telephony-provider aliases, `mapWithConcurrency`, `useAsyncResource`, `useDialogFocus` (the one focus trap). React, the router and `lucide-react` are peer dependencies; its own no-parent-brand scan (B17). Decision B23 |
| `tooling/` | `test-env.ts` (per-worktree test database), the Vitest decorator transform, the release-please config guard (`release-please.test.mjs`, B24), the CI scope rules (`ci-scope.mjs`), the contract-literal extractor (`contracts-literals.mjs`) and the palette generator (`palette-dart.mjs`: the agent app's colours from the web palettes, B29, `docs/theming.md` §7) |
| `docker/` | Dev Postgres and Redis (`docker-compose.dev.yml`); production: the server image (`Dockerfile`, `entrypoint.sh`), nginx with both UIs (`web.Dockerfile`, `nginx.conf`, and `mobile-app-links.sh`, which writes the mobile app-link files at start) and `docker-compose.prod.yml` (see [`operations.md`](operations.md)) |

Inside `apps/server/src`, the module areas are: `api/` (plugins, routes, middleware), `auth/`,
`rbac/`, `settings/`, `invites/`, `notifications/`, `audit/`, `cache/`, `feature-flags/` (the
platform layer); `agency/` and `db/` (the dialer runtime and campaign management); `core/`,
`telephony/`, `audio/`, `tts/`, `storage/` (the voice engine); `ai/`, `analysis/`, `transcription/`,
`maintenance/` (call analysis and retention); `config/`, `bootstrap/`, `seams/` (composition).
The agency repository lives in `apps/server/src/db/` rather than `packages/db` to avoid a package
cycle (B12). Boundaries are described in [`seams.md`](seams.md).

## Runtime picture

```
 browsers: agent / supervisor (console :5175)      super-admin console (:5176)
          │ Firebase ID token, X-Tenant-Id / X-Account-Id   │ super-admin JWT
          ▼                                                 ▼
 ┌──────────────────────── apps/server (one process, :3021) ───────────────────────┐
 │ app-wide: CORS* · rate limiter · error handler + 5xx mask · websocket · probes │
 │                                                                                │
 │ platformPlugin   /auth /tenants /accounts /users /invites /notifications       │
 │                  /feature-flags /client-config /super-admin/*                  │
 │ agencyPlugin     /proxy/agency/* /dnc /phone-numbers /proxy/call-analysis-...  │
 │      │  callCore() ──inject──► internal handler instance (never listens)       │
 │      │                          /api/v1/agency, /agency-campaigns, /agency-agents│
 │      └ station WS /proxy/agency/station/:sessionId                             │
 │ voicePlugin      /api/v1/webrtc-call/:id/pstn-stream (WS) · /api/v1/webhooks/… │
 │ analysisPlugin   /api/v1/webrtc-recordings/:id (HMAC-signed)                   │
 │                                                                                │
 │ background: audit buffers + partitions │ guard host + WebRTC bridge + sweeps   │
 │             dialer runtime (pacing, dialer, stations, reaper, wrap-up)         │
 │             analysis worker + retention purge                                  │
 └──────┬──────────────┬───────────────┬──────────────────────────────┬───────────┘
        ▼              ▼               ▼                              ▼
   Postgres         Redis        VoiceLink (dial API,          Firebase Auth, Mailjet,
   (5436 dev)    (6383 dev)      media WS, webhooks,           S3, Gemini / OpenAI /
                                 recording host)               Sarvam, PostHog
```

\* CORS only with the API on its own host (`CORS_ALLOWED_ORIGINS`, decision B27).

## Server composition

**Config blocks are feature flags.** `apps/server/src/config/` parses the environment once
(`config/index.ts` exits the process on any issue). Each module area owns one block in
`config/blocks/` (`base`, `platform`, `agency`, `voice`, `analysis`), and the blocks must declare
disjoint top-level keys (`config/schema.ts` checks at module load). Several blocks exist only when
their key env var is set, and the subsystem behind them is then registered or skipped:

| Block present when | Effect when absent |
|---|---|
| `SUPER_ADMIN_JWT_SECRET` | `/super-admin/*` routes are not registered (`api/platform.plugin.ts`) |
| `FIREBASE_PROJECT_ID` | Every Firebase verify fails closed (401); in production the platform plugin refuses to boot |
| `MAILJET_API_KEY` | No mail is sent |
| `S3_AUDIO_BUCKET` | No S3 client (clips, customer file uploads) |
| `DIALER_ANALYSIS_ENABLED` (plus a transcriber and an LLM key) | No analysis worker; the bridge's analysis hooks stay no-ops (`bootstrap/analysis.ts`) |
| `TELEPHONY_ENABLED_PROVIDERS=voicelink` or `NODE_ENV=production` | VoiceLink fields become required at boot |

**`AppContext`** (`app-context.ts`) is what every plugin and bootstrap receives: `config`, the pg
`pool`, the ioredis client. `buildApp({ ctx: null })` builds a routing-only app for tests.

**`buildApp`** (`app.ts`) registers, in order: CORS, only when `CORS_ALLOWED_ORIGINS` is set (B27;
`api/middleware/cors.ts`), and it must stay before the rate limiter, because its `OPTIONS *` route
registered after the limiter would be charged to a bucket; the rate limiter (app scope, so every route is in a
bucket) and the per-user bucket the session middleware charges; the error handler with the `22P02 → 400` backstop and the 5xx error mask (no driver text
or SQL reaches a client); `/healthz` and `/readyz` (Postgres `SELECT 1` and Redis `PING`); the
feature-flag service; one `@fastify/websocket`; then the four plugins: platform, agency, voice,
analysis. `trustProxy` is a hop-count function from `TRUST_PROXY_HOPS` (Q9). Request ids come from
`x-request-id`, else the OTel trace id, else a UUID, so the request id in a masked 5xx body is
unique.

**Start and stop** (`index.ts`):

1. Create the pg pool (TLS only in production, verified, Q1) and the Redis client.
2. `initAnalytics()` (PostHog, a no-op unless enabled).
3. `buildApp`.
4. Install SIGTERM / SIGINT handlers before any background work, so a signal during a slow start
   runs the stops collected so far.
5. Bootstraps in order, each returning a stop function: `startPlatform` (audit buffers, audit
   partition maintenance, cache-invalidation subscriber on `<REDIS_KEY_PREFIX>cache:invalidate:db<N>`,
   scoped to the Redis db because pub/sub is server-wide); `startVoice` (S3, clip cache and sweeper,
   decode scratch reap, guard host and bridge, startup self-heal); `startAgency` (ingest reaper, then
   `AgencyRuntime.start()`, which runs the startup reaper, then closes every listen session row a
   previous process left open (`server_restarted`, before any listener can attach; live call
   listening, [`listening.md`](listening.md) §4) and arms the listen registry's re-check, before
   the pacing supervisor; then the listen revocation's subscription to membership changes
   (`onMembershipChanged`, `rbac/membership-changed.ts`), the
   insights rollup job, then the report pipeline: assembler and reports tick, `docs/reports.md`);
   `startAnalysis` (worker, retention purge). Voice starts before agency so the bridge's self-heal
   finishes before any pacing tick.
6. `app.listen`, only after the bootstraps, so no request lands before the startup reap.

Shutdown closes HTTP first (`app.close()`; as it closes, the listener route's `preClose` hook,
`proxy-agency-listen.routes.ts`, ends every listen this process holds `server_shutdown` with its
row closed, after the WebSocket plugin has closed the sockets), then runs the stops in reverse:
analysis; agency (the listen revocation hook unregistered at once; the report pipeline first: the assembler's run in flight, the tick, the inline renderer's queue; then the insights rollup job's batch in flight; then pacing, waiting up to 5 s for ticks and owner sweeps in flight; then any listen still held ends `server_shutdown`, its row closed while the bridge and the pool still run; then reaper, sweeps, dialer and wrap-up
timers; completion notices drained up to 30 s); voice (the bridge ends live calls, then the guard host, then the PostHog flush); platform
(both audit buffers flushed last). Then Redis and the pool close. Pinned by
`apps/server/test/integration/agency/runtime-boot-order.test.ts`.

**Seams.** Cross-module interfaces in `apps/server/src/seams/`, wired at boot:
`bridge-analysis-hooks.ts` (the bridge tells analysis that a call finalised or a recording is ready;
a no-op by default), `concurrency-control.ts` (super-admin concurrency writes reach the guards;
throws until wired), `inbound-call-router.ts` (inbound carrier callbacks reach the agency inbound
router) and `push-sender.ts` (Mode B: the agency area rings an away agent's phone through the
platform's FCM and APNs senders; unconfigured until `bootstrap/platform.ts` registers them). The bridge members the dialer runtime calls are pinned by a type-level test.
See [`seams.md`](seams.md).

## Public API layer and internal handler instance (B16)

- **Public API layer.** The route handlers in `apps/server/src/api/routes/` (`proxy-agency-*`,
  `dnc`, `phone-number`, `call-analysis-profiles`, the platform and super-admin routes) serve the
  paths the console calls: `/proxy/agency/...`, `/dnc`, `/phone-numbers`,
  `/proxy/call-analysis-profiles`, `/super-admin/...`. They own authentication, tenancy, RBAC,
  validation and enrichment (names, omission counts). The `/proxy` prefix is cosmetic.
- **Internal handler instance.** The dialer's handlers (`agency.routes.ts` with `agency/`,
  `agency-campaigns.routes.ts` with `agency-campaigns/`, `agency-agents.routes.ts`) are registered on a private Fastify
  instance that never listens and is not in the app's route table (`api/core-handlers.ts`), under
  `/api/v1/agency`, `/api/v1/agency-campaigns` and `/api/v1/agency-agents`.
- **`callCore()`** (`api/core-dispatch.ts`) runs an internal handler through `inject`: it encodes
  the query, sends a JSON body only for POST / PUT / PATCH, decodes JSON (or returns a raw Buffer),
  refuses path traversal, and sets the internal tenancy headers `x-mgkvc-tenant` /
  `x-mgkvc-account` from the public layer's tenant context only, never from forwarded headers.
  Its typed `provenCampaignId` sets `x-mgkvc-proven-campaign` (`<tenant>:<account>:<campaign>`),
  which the internal spine handler honours only on an exact match; the header is stripped from
  forwarded headers. Its typed `templateApply` (a campaign template's apply, CT16) sets
  `x-mgkvc-template-apply`, the templates whose record the internal campaign PATCH stores with the
  settings; it too is stripped from forwarded headers. `forwardCore` / `forwardCoreVia` (the pass-through forwarders) live beside it.
- **Route families.** A large route file is `<family>.routes.ts` (the plugin function, its hooks)
  plus a `<family>/` folder of `register…(app)` functions on the same instance, e.g.
  `proxy-agency-campaigns/`, `proxy-agency-performance/`, `proxy-agency-staffing/`,
  `super-admin/`; helpers shared by route files are in `api/routes/helpers/` (`parseOr400` keeps
  the three 400 shapes apart).

A request goes: app-wide limiter → session (Firebase) → tenant context → RBAC → public handler →
`callCore` → internal handler → repository.

A few families read repositories directly, with no internal handler hop, because their reads
span what one internal call covers: insights, contact assignment, staffing, DNC, and customer
history (`proxy-agency-customers`, `docs/customer-history.md`), which searches one number across
every account the caller belongs to (CH2) where every internal handler is single-account.

## Identity and tenancy

- **Firebase.** `auth/firebase.ts` initialises `firebase-admin` with only the project id
  (`FIREBASE_PROJECT_ID`), no service account: `verifyIdToken` checks the signature against
  Google's public keys. `auth/session.middleware.ts` verifies the ID token.
- **Session.** `POST /auth/session` (`api/routes/auth.routes.ts`) signs a user in by one of three
  paths: an existing Firebase uid; a verified email matching a `pending_` stub (created by a
  super-admin or an invite); or a re-registered uid adopted by a proven email. A user who matches
  none and holds no membership gets 403 `no_membership`: there is no self sign-up. No lookup by email
  address ever binds an unverified address (`users.email_unverified`, `findByProvenEmail`). The
  payload carries the per-account settings map (`auth/session-payload.ts`).
- **Mobile number sign-in** (`docs/mobile-number-sign-in.md`). A fourth path, for agents without an
  email address: a sign-in that just proved a mobile number (`auth/session-phone.ts`) is matched to
  `users.phone_e164` and must accept its open invitations first. `auth/phone-sign-in.ts` binds it, for
  `POST /auth/session` and for the claim of an invitation to a number alike; every write starts by
  locking the person's row (`db/repositories/phone-identity.repository.ts`). A phone-only person's
  seats are paused once the number goes unproved (`auth/seat-pause.ts`, hourly from
  `bootstrap/platform.ts`, and at each sign-in before the proof is recorded).
- **Tenancy.** `api/middleware/tenant-context.middleware.ts` reads `X-Tenant-Id` /
  `X-Account-Id` and checks memberships, cached in Redis (`cache/redis-cache.ts`; revocations are
  retried, Q5).
- **RBAC.** One module for the server and both UIs: `packages/contracts/src/rbac.ts`. A linear
  hierarchy `agent 5 < viewer 10 < operator 20 < account_admin 30 < tenant_admin 40 <
  tenant_owner 50`, and a permission matrix of minimum roles. `agent` sits below `viewer` on
  purpose: it reaches only the agent surfaces, `/auth/session`, `/accounts/mine`, notification
  preferences, the flag map and the uplink probe (`POST /client-config/uplink-probe`, any verified
  user). Enforced by `rbac/rbac.middleware.ts`. A `tenant_admin` does everything a supervisor
  (`account_admin`) does, and the organisation's own writes: creating accounts (AA1), keeping the
  organisation's campaign templates (CT3, `agency.campaign_templates.manage` with the role floor
  `tenant_admin` checked by the routes) and changing or removing people's roles. Both organisation
  writes also need an organisation-wide seat (`api/routes/helpers/tenant-wide-seat.ts`; a seat
  scoped to one account is refused 403 `tenant_wide_membership_required`).
- **Accounts.** A tenant starts with one account, `Default`, written with the tenant. More are added
  by a tenant admin or owner on a tenant-wide seat (`POST /accounts`, `account.create`, the console's
  Accounts page) or by a super admin (`POST /super-admin/tenants/:id/accounts`), both through
  `api/routes/helpers/create-account.ts`: one transaction under a `FOR NO KEY UPDATE` lock on the
  tenant row, a name unique in the tenant ignoring case, a slug derived from it. A tenant admin's
  account gets `max_concurrent_calls = 0` until a super admin sets its limit; a super admin's takes
  the default. Accounts list oldest first, so the console's default selection stays on `Default`
  (decisions AA1–AA6). An organisation admin renames an account (`PUT /accounts/:id`, `account.update`,
  AX1–AX3, the same tenant lock and name rule); there is no delete. Which accounts a member opens,
  and their role in each, is changed after they join with `GET`/`PUT /users/:id/access`
  (`api/routes/user/access.ts`, judged by `rbac/account-access.ts`, written in one transaction by
  `membershipRepository.replaceAccess`; AX4–AX9, AX14).
- **Settings.** `settings/agency-account-settings.ts` resolves the per-account row to effective
  values (`allow_recording` and `analyze_calls` default `false`, `max_concurrent_calls` 5,
  `webrtc_max_duration_seconds` 1800).
- **Invites.** `api/routes/invites.routes.ts`, `invites/`, `notifications/invite-mailer.ts`; token
  hashes in `membership_invites`, TTL `INVITE_TOKEN_TTL_DAYS` (default 7). Revoking a membership
  closes the agent's campaign staffing. An invitation to a mobile number (`invites/phone-invite.ts`)
  writes the person, the seats and the invitation in one transaction and sends nothing.
- **Super-admin** is a separate auth tree: the `super_admins` table, a JWT signed with
  `SUPER_ADMIN_JWT_SECRET` (`auth/super-admin.middleware.ts`), routes under `/super-admin`, and its
  own SPA, which keeps the token in `sessionStorage`. Changes to Firebase sign-in do not touch it.
  Its writes are audited in `super_admin_audit_log` (failures logged at error).

## The dialer runtime

`apps/server/src/agency/runtime.ts` (`AgencyRuntime`) assembles the dialer and owns its lifecycle;
`bootstrap/agency.ts` creates it on first use and starts it.

- **Agent state machine** (`agency/agent-state-machine.ts`). States `offline`, `available`,
  `reserved`, `on_call`, `wrapup`, `break` (`packages/contracts/src/agency.ts`). **Redis is the
  authority**; the `agency_agent_sessions.state` row is a best-effort mirror. Each state is a Redis
  key with a lease written by Lua compare-and-set scripts: `reserved_predial` 10 s,
  `reserved_dialing` 15 s, `on_call` 15 s, `wrapup` / `available` / `break` 45 s; the owning
  replica renews `reserved` and `on_call` every 5 s, and the station heartbeat renews `available`,
  `break`, and a `wrapup` the process vouches for (a wrap-up `WrapupManager` holds, or an inbound
  outcome owed: `heartbeatLeaseMs`, `station-socket.ts`). Leases detect liveness; they are never
  business timers. A lapsed lease
  on reconnect puts the agent in `break` (`rehydrateAgent`). Four break codes are **reserved**
  (`RESERVED_BREAK_REASONS`, `packages/contracts/src/agency/breaks.ts`: `soft_phone`,
  `device_away`, `phone_call`, `away_ring`): no campaign catalog may list them (the campaign-config
  write refuses them, `resolveBreakReasons` drops them).
  `soft_phone` is entered only through the soft-phone switch. `device_away` is what the mobile app
  sends on `POST /sessions/:id/break` the moment it is backgrounded (`api/routes/agency/device-away.ts`):
  from `available` it applies at once by CAS (a reservation that lands first wins, and the request
  is queued instead); from `reserved` / `on_call` / `wrapup` it is queued like any break, unless
  another break is already queued, which it never replaces; on any other break, `offline`, no
  lease, or a soft-phone session it changes nothing and answers the current state (200, and no
  audit row). The return is the ordinary `/available`; `break/cancel` withdraws a queued one.
  `phone_call` (a cellular call while available, IQ51) follows the same rules. `away_ring` (Mode B,
  [`inbound.md`](inbound.md) §6.1) is the app's away break when the agent opted in to having the
  phone rung for inbound callers: the same rules plus its refusals, and the one lease that is not a
  liveness detector (`ring = 1` on the agent hash, TTL'd to `AGENCY_AWAY_RING_MAX_MS`, never renewed
  by a heartbeat, kept by the station close, re-seeded or ended by a reconcile at boot and every
  60 s, `agency/away-ring.ts`). The inbound connector rings such an agent's phone as an offer on
  channel `push`.
- **Joining** (`POST /proxy/agency/sessions`, internal `api/routes/agency/sessions.ts`). One live
  session per agent across every tenant (`uq_agency_agent_live_agent`, 0035, OS1): `409
  session_on_other_campaign` (or `session_on_softphone`) in this tenant, `409
  session_in_other_tenant` (naming the tenant only) in another. A
  NEW session needs an active staffing row on the campaign (`agency_campaign_agents`, the rows
  `GET /proxy/agency/my-assignments` lists), else `403 not_staffed`, unless the caller's role holds
  `agency.supervise` (the public layer reads it from the membership and sends `supervise`).
  Re-bootstrapping the agent's own live session on that campaign is not refused: unassigning closes
  the staffing row and touches no live session, so an agent unassigned mid-shift keeps that session
  (a reload, an app resume) until they leave it, or until it has been offline for 2 h (OS9).
  Staffing narrows where a session may start; it
  grants nothing.
- **One station per agent: the device that holds it** (OS3–OS8, contracts
  `agency/station-device.ts`). The join, the soft-phone open and the token mint carry the client's
  `device_id` (one console page load, one app install) and, on the agent's own action only,
  `take_over`. The session keeps the holder (`agency_agent_sessions.station_device_id`); a request
  from another device without `take_over` is `409 station_on_other_device` and changes nothing,
  so a device whose socket dropped (a laptop asleep, a phone out of signal) cannot reconnect onto a
  station the agent moved elsewhere. The claim is one statement that writes only on a change
  (`claimStationDevice`, through `claimStationOrReply`, which skips it when the row just read
  already names this device), made after the join's upsert and before its rehydrate and mint (the join
  and the soft-phone open also pre-check read-only, so a join refused by the pre-check writes
  nothing). A take-over moves the holder and mints a token that replaces the old one; the new
  socket supersedes the old (4409) on attach. A join with no `device_id` (an older client) is
  allowed and clears the holder; a mint with none is refused while a device holds it (OS6). A join
  refused by the agent's session in another tenant ends that session first when nothing is there
  (no station attached, nothing in flight: `endIdleSessionElsewhere`, OS7) and tries again. A
  session `offline` for 2 h with nothing in it is ended by the idle-session sweep, by the same rule
  (`agency/idle-session-sweep.ts`, OS9), dated to when it went offline.
- **Stations** (`station-registry.ts`, `station-socket.ts`, `station-token.ts`,
  `station-upgrade.ts`). The browser console or the agent mobile app opens a WebSocket at
  `/proxy/agency/station/:sessionId` (`station_ws_url`, a path relative to the API origin) with a
  single-use token (2 min TTL, consumed in Lua) minted over
  authenticated HTTP. Only the session's own agent can mint its token (Q8). The upgrade query names
  the app and its media encoding, `client=web|mobile` and `media=pcm16|alaw8` (defaults `web`,
  `pcm16`); an unknown value is refused 1008 before the token is consumed
  (`parseStationUpgradeQuery`). Every attach writes the app to `agency_agent_sessions.client_kind`
  (0006), folded into the attach's own session read and only when it changes
  (`readForStationAttach`), so a session continued on another device follows it; the supervisor's
  floor marks mobile agents with it. Liveness is the registry entry's `lastSeen`, renewed by the
  client's app-level `ping` and by the server's own probe, and held to a **per-station grace**
  (`packages/domain/src/timers.ts`): 30 s for the web, 10 s (`MOBILE_STATION_HEARTBEAT_GRACE_MS`) for
  the mobile app. Every station is sent an RFC 6455 ping by the registry's probe, every 3 s to a
  phone (`MOBILE_STATION_PROBE_MS`) and every 10 s to a console (`WEB_STATION_PROBE_MS`), and every
  protocol pong, or ping from the client, renews `lastSeen`; the probe's timer and listeners go
  with the socket (detach, supersede or close). The app `ping` also renews the Redis ownership key
  and the agent's lease (after the left-session check). A phone's pongs renew nothing else, but a
  console's do the same, and a console's ping and pong share one throttle: at most one renewal
  per 8 s (`WEB_STATION_PRESENCE_RENEW_MS`; a ping inside it is still answered and still counts as
  the app's sign of life): Chrome runs a hidden tab's timers about once a minute, so a hidden console
  pings once a minute, past its 30 s grace and its 45 s `available` lease, while the browser
  still answers pongs at once. A pong cannot show the page's script is alive, so a console also
  has an app-silence backstop: one whose app has not pinged for 3 minutes
  (`WEB_STATION_APP_SILENCE_MS`, `stationSilence`) is closed 4408 like a silent one. The
  silent-station sweep runs every 5 s, so a silent console is closed 4408 30–35 s after its last
  sign of life (pong or ping), and a silent phone is dropped 10–15 s after
  with `terminate`, never `close` (on a dead transport `close` waits out `ws`'s 30 s closing
  timeout, leaving the agent attached and dialable; the app treats any close as a reconnect). A
  console with a live attempt is never closed by the sweep (the bridge's deferred hangup owns the
  call). A phone silent on a call the agent can see is dropped the same way and the 8 s deferred
  hangup decides the call (M1); on either app an unbound dial is not closed but gets its pre-bind
  grace armed for the silence it found (`AgencyDialer.noteStationSilent`), and any later sign of
  life on the same socket disarms it (`noteStationAlive`: an app ping either silence, a pong only
  an unanswered one, since a pong is what an app-silent console still sends). A close takes over a
  silence-armed grace on its original deadline and is never disarmed. A station back after a drop
  lands in `break` (a named break it was on is resumed), also inside the 45 s `offline` lease the
  close wrote (`rehydrateAgent`). A live soft-phone call follows the same rule (M1 as amended): a console is never
  closed, a silent phone is dropped, and the bridge's rule for a manual leg decides (an immediate
  hangup before the answer, the 8 s deferred hangup after it). The join (`X-Client`, parsed by
  `utils/client-header.ts`) serves the mobile app `heartbeat_grace_ms` 10 000. The `media=` format
  is the agent leg's audio for the socket's life: the handler routes frames on `ws`'s `isBinary`
  (binary is `alaw8` audio, text is JSON control) and tags the socket for the bridge
  (`core/bridge/browser-leg-media.ts`).
- **Send back-pressure** (`utils/ws-backpressure.ts`). Every write to a station socket (the
  registry's `send` / `broadcast`, the bridge's relay and status frames on the borrowed leg) and
  the bridge's media relay to the carrier read `ws.bufferedAmount` first. Media past a soft limit
  of about 3 s of the leg's own audio (128 KiB `pcm16`, 24 KiB `alaw8`, 40 KiB carrier) is dropped
  and counted (`websocket_send_backpressure_total`, `droppedBrowserMediaFrames` /
  `droppedPstnMediaFrames` on the call's end line); control frames are never dropped. A station
  past the 1 MiB hard cap is not reading at all and is closed 4408 `station_send_backlog` (then
  terminated if it has not closed 5 s later); the carrier's stream has no hard cap, because closing
  it hangs the call up.
- **Pacing** (`pacing-engine.ts`, with `pacing/`: leader lease, caller-ID pool, campaign announcer,
  in-flight tracking). One leader per campaign via a Redis lease (15 s, renewed every
  5 s; a supervise pass every 2 s takes leadership); the leader runs one ROUND every 250 ms over
  the campaigns it leads. The lease is only for efficiency. Correctness is the `FOR UPDATE SKIP LOCKED` claim in
  `AgencyContactRepository.claimDialable` (`apps/server/src/db/repositories/agency/contact.repository.ts`)
  plus the `uq_agency_attempt_live` unique index, so two leaders cannot dial one contact.
  The claim also keeps one live call per number across the ACCOUNT (MC4): it skips a contact whose
  number is already `in_flight` or `connected` on another contact of any campaign of the account
  (a retry child and its parent, or two rosters sharing a number), and takes at most one contact
  per number in a tick (a roster deduped on a loan number can hold one borrower twice). Claims for
  one account's campaigns run one at a time in the engine, so the read probe is enough against
  other pacing ticks. The agent's own dial (`claimForAgentDial`) and the soft phone's pre-dial
  check the account the same way but run outside that lock; that millisecond race, and an
  untagged soft-phone call (which claims no contact), are closed where the call is placed: every
  outbound dial takes the account's per-number dial lock first (`dial-lock.ts`, SEC7–SEC9 in
  `docs/security.md` §1.1), and a dial that finds it held is let go before the carrier.
  `pre-dial-gates.ts` checks phone validity, then calling hours, then DNC (fail closed).
  `stop()` waits up to 5 s (`TICK_DRAIN_TIMEOUT_MS`) for ticks in flight, and every dial site
  re-checks `mayDial`, so no tick dials after shutdown begins.
- **Pacing rounds, skips and invalidation** (`pacing-engine.ts` `runRound`, `pacing/round.ts`,
  `pacing/invalidation-bus.ts`, `pacing/read-cache.ts`). A round starts a tick for every led
  campaign together, so campaigns of one account read the account limit and its live calls once
  per round (the live-call count is never carried into the next round). An account may run several
  campaigns at once (MC1–MC7 in `decisions.md`; migration 0015 dropped `uq_agency_campaign_running`,
  and Start and Resume no longer answer 409 `another_campaign_running`), and the round splits the
  account's headroom between them rather than first come, first served: each tick states its demand
  and its own live calls, and each free slot goes to the campaign with the fewest live calls that
  can still use one, a campaign that cannot use its share leaving it to the others (MC1). Every
  campaign a scheduled round starts joins its account's split before any tick runs, a drain-only
  (`stopping`) one or one whose last full tick found it not running joining without contending.
  Once every member has reported or withdrawn the headroom is split among those that reported; if
  some have not reported 1 s after the account's first report, the split runs without them and
  stays open (MC2). An account has at most one open split: while it is open, rounds start no tick
  for that account's campaigns, and it closes when every member has reported or withdrawn, or,
  once open past `max(5 s, the wait)`, at the next round's start with a warning. A member reporting
  while the split is open after it ran gets `min(demand, leftover)`, first come first served; one
  reporting after the close gets 0, is held back (not quiescent) and takes part in the next split.
  Dials a split granted that are not yet attempt rows are held per tick in a per-account ledger
  (released per inserted attempt and at the latest when the tick ends; a hold with no progress for
  60 s stops counting, with a warning) and added to every later round's live read, so with one
  open split at a time no headroom is granted twice (MC2). A contended tick that claimed fewer
  contacts than its grant has its demand capped at what it claimed (at least 1) in later contended
  rounds, until it fills a grant (MC5); one held back while the account had headroom is not
  quiescent (MC5). With one running campaign the rule is the old `MAX(0, MIN(limit − live, idle))`.
  A forced `tickOnce` is exempt from the split (no production caller; the concurrency guard refuses
  any excess). While two processes lead campaigns of one account (a leader failover or a deploy
  overlap; an old leader learns it lost a lease only at its next renewal) each splits the account's
  headroom, and the concurrency guard refuses the excess (MC3). `agency_campaign_slots_in_use` and
  `agency_campaign_slots_allocated` (set only after a contended report) and
  `agency_pacing_share_withheld_total` (contention) show the split (dashboard *Pacing Share*
  panels, `agy-pacing-share-starved`). A campaign whose last full tick
  was QUIESCENT (no agent available, no account slot, no usable caller ID, or not running) is
  skipped with no database or Redis work until an event wakes it or the safety tick
  (`PACING_SAFETY_TICK_MS`, 1 s) comes due; a campaign that planned a dial ticks every round.
  The events go over `PacingInvalidationBus`, plain JSON so a child-process IPC implementation can
  replace the in-process one: `campaign_changed` (every
  campaign repository write), `account_limit_changed` (the `ConcurrencyControl` seam's limit
  invalidations, wrapped by `startAgency`), `account_capacity_freed` (attempt and manual-call
  ends), `agent_available` (a state write into `available`, a station attach), `contacts_changed`
  (ingest chunks, owner sweeps), `station_ready` (a `ready` sent on a `strict` / `preferred`
  campaign: the engine forgets the session's last `queue` frame and sends it again),
  `dedications_changed` (a dedicated caller ID set, replaced or released, or an agent's staffing
  on the campaign closed; wakes nothing). The campaign row, the account limit and the campaign's
  dedicated caller-ID map (`pacing/dedicated-caller-ids.ts`, DN4, which the runtime's other dial
  paths share and which reads through while the engine is not listening, as in a media worker)
  are cached between full ticks in a generation-guarded TTL cache (2 s backstop), dropped by their
  events; the row is also re-primed by the supervise pass. A dialling batch reads the dedication
  map before it reserves an agent; a failed read dials nothing (`dedications_unavailable`). `tickOnce` is a forced full tick that reads everything fresh. Measured by
  `test/integration/load/pacing-statements.test.ts`; `agency_pacing_ticks_total` and
  `agency_pacing_missed_wakeups_total` show the skip ratio and any wake-up the bus missed.
- **Pacing strategy** (`pacing/pacing-strategy.ts`, `packages/domain/src/predictive/pacing-strategy.ts`;
  `docs/predictive.md` §4, §8, §11). `planTick` asks `pacingStrategyFor(campaign)` for the campaign's
  demand and bounds it as before (MC5, the dialable contacts, the dial scopes, the round's split,
  MC1–MC2). A power campaign is `powerPacing` (one per free agent), clamped to `[0, pickable]`
  (PR4). A predictive campaign takes one of two paths each tick (`predictive/runtime-conditions.ts`,
  shared with the health read): **1:1 by the power path** (an agent reserved before each dial) while
  predictive cannot run (the flag off, media workers, a carrier without `cancelsRinging`: PD10) or
  with fewer agents than its minimum (PD9), the reason served as the stall `predictive_one_to_one`;
  otherwise **ring first**: `PredictivePacing` at the brake's ratio (PR14) with what is ringing, PR4's
  upper clamp lifted, the contacts claimed inside the account's claim lock (MC4), each dial placed
  through the dialer's `dialPooled` with no agent (`dialPooledUpTo`). The brake runs per led
  predictive campaign in memory (`pacing/predictive-pacing-state.ts`: adjust every 15 s, check every
  60 s from one statement, `predictive-brake.repository.ts`), and surplus ringing above
  `FLOOR(ratio × (free + 1))` for 2 s is cancelled on a carrier that can (PR21). The engine hands the
  dialer its candidate source for the answer's pick (the campaign's stations this process holds now,
  and the inbound hold-back, which the pick's script applies on the agents' state at the answer). On a fall back to 1:1 with pooled calls still ringing, one free agent
  is held back for each and the surplus at ratio 1 is cancelled where the carrier can (PR31).
- **Predictive estimates** (`predictive-estimates-metrics.ts`, `db/repositories/agency/predictive-window.repository.ts`,
  `packages/domain/src/predictive/estimates.ts`; `docs/predictive.md` §8, PR12). Every 15 s, one
  statement over every running campaign's last 10 minutes of dials and freed agents, and one
  pipelined Redis read of their sessions' states, published as the `agency_predictive_*` gauges
  (answer probability, time to answer, handle time, busy agents and when they become free).
  Started and stopped by the agency runtime beside the live-concurrency refresh; nothing in the
  server dials on them (PR14). A Redis read that fails as a whole publishes no busy figure for that
  interval (`getMany`'s failed batch, `batchReadFailed`).
- **Pacing history** (`pacing/pacing-history.ts`, `agency_campaign_pacing_minutes`, 0013; IN2,
  `docs/insights.md`). Why a campaign did or did not dial, kept per campaign per UTC minute for the
  insights page. The engine counts into an in-memory accumulator next to every
  `agency_tick_idle_total` and `agency_predial_gate_total` increment (pinned together by
  `pacing-history-pin.test.ts`), every tick on a running campaign (full or skipped; also whether
  the campaign's own window was closed) and every paced dial, and flushes one additive upsert
  (`x = t.x + EXCLUDED.x`) every 15 s, when it gives a campaign up and on `halt()` (bounded, 3 s).
  Best effort: a failed flush is kept for the next one, and beyond 10,000 unwritten minutes the
  oldest are dropped (`agency_pacing_history_dropped_total`); a write never fails a tick. Events
  outside the tick are one single-row upsert each, from whichever process has them: a wrap-up
  redial refused at the limit (the media worker holding the station) and every our-fault
  retirement (`countOurFaultRetirement`, beside `agency_our_fault_retirement_total`). The read
  and its stall rule are `AgencyInsightsPacingRepository.pacingHistory`.
- **The insights rollup** (`insights-rollup-job.ts`, `agency_insights_rollup_*`, 0012;
  `docs/insights.md` "The rollup"). The range numbers of the Insights tab, per campaign per
  15-minute UTC bucket, rebuilt from the attempts and never incremented. Statement-level triggers
  on `agency_call_attempts` (and row triggers on a recording arriving and on a zone change) append
  a dirty mark per bucket a write touches; every `agency.insightsRollup.intervalMs` (15 s) the job
  claims up to `batchSize` marks oldest first (`MATERIALIZED` + `SKIP LOCKED`), locks the buckets'
  header rows in key order and recomputes them from a later snapshot, deleting exactly the marks
  it claimed. Started by `bootstrap/agency.ts` in the main process only (once per deployment);
  passes never overlap; `stop()` waits for the batch in flight. A failed batch keeps its marks.
  Backlog, oldest mark, recompute time and failures are metrics (`agency_insights_rollup_*`).
- **The reopen flag.** An agent's reopen ("Retry not reached") sets
  `agency_contacts.agent_reopen_pending`; the pacing tick's attempt insert consumes it in the same
  statement and stamps that attempt `agent_reopened`, so exactly the first paced dial after a
  reopen carries it. The agent's own dial of the contact clears it (its undo gives it back), and a
  paced attempt abandoned before its dial (dispatch refused, lease lost after the insert) restores
  it with the contact.
- **Dialer** (`agency-dialer.ts`, `dial-dispatcher.ts`, with `dialer/`: live-attempt record, contact
  settlement). Reserves the agent before the dial, re-asserts the lease and asks the pacing engine
  (`stillAuthorised`) right before `createBridgedCall`, registers the lifecycle listener before
  dialing, writes the agent's panel and binds the audio with no `await` between, and stamps
  `answered_at` and `bridged_at` independently. A dial the carrier refused is settled once: the
  bridge emits `ended` before `createBridgedCall` rejects, and the `ended` arm settles it,
  except an outcome-unknown one (`TELEPHONY_INIT_OUTCOME_UNKNOWN`), which it leaves to the dial's
  failure path (`abandonBeforeDial`: `failed`, redial held 15 min); that path abandons nothing
  the `ended` arm already settled. Any other end while the dial is in flight and unanswered (a
  hang-up or a station teardown racing `add_lead`) settles the row and the agent at once and
  leaves the contact claimed until the dial returns (`LiveAttempt.dialSettled`): outcome
  unknown, it is held too. The hold is one statement with an our-fault charge
  (`holdOutcomeUnknownContact` in `dialer/contact-settlement.ts`, over the reaper's
  `requeueOrphaned`), so the our-fault bound ends a run of such dials. A dial that fails in the bridge
  before the carrier is asked (the row INSERT, or the steps after the
  session is registered: the max-duration timer, the socket attach, the carrier tokens, the
  carrier request's inputs) gets no `ended`, so the same failure path settles it: `failed`,
  uncharged, dialable again after 1 min (`PRE_CARRIER_FAILURE_REDIAL_DELAY_MS`, so a failure
  that repeats cannot redial one contact on every tick; a delay, not an our-fault charge, so a
  systemic failure retires nobody). A dial called off before the bridge (the agent's socket or
  lease went, pacing stopped), or refused admission for capacity (back-pressure, not a fault:
  pacing already bounds it by the account limit), returns its contact at once. So does a dial
  refused a calls-per-second slot (`carrier_rate_limited`), and one refused because the
  campaign's carrier account cannot dial (`carrier_auth_rejected`, `telephony_credential_unavailable`),
  which first pauses the campaign `carrier_auth` or `carrier_account_unavailable`
  (`carrier-account-pause.ts`; "The voice engine", Plivo; the same for Twilio). A campaign on a tenant credential whose
  carrier refuses five dials in a row with none placed is paused `carrier_refusing_calls`
  (`carrier-refusal-breaker.ts`, PL11).
  **Late binding** (`FF_AGENCY_LATE_BINDING`, flag comment in `packages/contracts/src/flags.ts`):
  the panel is built at the dial and held, the leg is placed with no socket
  (`createUnboundBridgedCall`), and `reserved` and the bind go out together at the carrier answer;
  a dial that is never answered sends the agent no `reserved` and no `released`. What the agent
  IS told is `dial_activity` (`AgencyDialActivity`): `ringing: true` once the carrier has taken
  the dial (never for one refused before or by the carrier) and `ringing: false` when it ends
  unseen, with how many hidden dials in a row went unanswered and nothing about the call (no
  contact, number or attempt id). Sent to that agent's socket only, two frames at most per dial;
  the count lives in process memory (`AgencyDialer`'s `unansweredInARow`, a `TtlCache`), counts only a dial no customer
  answered (not one ended because the station stayed gone, or cancelled by the customer ringing
  in), and starts again from 0 at the next campaign call the agent is shown (`reserved`; an
  inbound or soft-phone call does not reset it). `ready` carries the same state at a reconnect,
  and says `available`, not `reserved`, while only a hidden dial holds the agent, as they were
  last told. Early binding and wrap-up redials never send it, so the clients need not know the flag.
  **Ring first, pick the agent at the answer** (predictive, `docs/predictive.md` §11). A pooled dial
  (`dialPooled`, the contract in `predictive/pooled-dialing.ts`) is placed unbound with no agent
  reserved and an agent-neutral panel; its attempt has `reserved_agent_id` NULL and nobody is told
  anything while it rings. At the answer one Lua script (`RESERVE_POOLED_SCRIPT`) picks the
  longest-waiting `available` agent among pacing's candidates and reserves them in the same step;
  then, in the same turn, `reserved` and the bind, as late binding does, and the agent is written on
  the row after the bind. Nobody free: the no-agent action, `no_agent_available`. A picked agent
  whose station fails at the bind is released and the customer gets the no-agent action
  (`station_lost`, `bind_failed`). Surplus ringing dials pacing cancels end `canceled`, their
  contacts back at once and uncharged (`endCancelledRinging`).
- **Abandonment.** A call the customer answered and no agent reached. `abandonAnsweredCall` marks
  it abandoned and runs the campaign's no-agent action (`no-agent-actions.ts`, PD2; the kinds in
  `packages/domain/src/predictive/no-agent-action.ts`), the campaign's `no_agent_action`, today always `static_audio`:
  `abandon-clip.ts` resolves the campaign's uploaded clip, played then hung up
  (`playClipToCarrierThenHangUp`), or a bare forced end; the attempt is settled only by the
  bridge's `ended` event; the predicate is a leaf
  module shared by SQL and code (`packages/domain/src/abandonment-predicate.ts`);
  `abandonment-guardrail.ts` auto-pauses a campaign over its ceiling (default 3%) on the 60 s
  refresh of the rolling 24 h rate.
- **Wrap-up** (`wrapup-manager.ts`). An in-process countdown plus the attempt row
  (`wrapup_seconds`, `ended_at`), never a Redis TTL; not resumed after a restart (agents return in
  `break` and a sweep closes the attempt).
- **Wrap-up redial** (`wrapup-redial.ts`, `POST /sessions/:id/redial`, decisions WR1–WR13). On a
  campaign with `allow_wrapup_redial`, an agent in a wrap-up that owes an outcome may redial the
  same customer, at most `AGENCY_WRAPUP_REDIAL_LIMIT` (2) times per call; the `wrapup` frame's
  `redial_remaining` says how many are left. Everything that can refuse runs first, so a refusal
  leaves the wrap-up and its countdown as they were: the rows, the station, a caller ID and the
  pre-dial gates (which mint the clearance the dispatcher checks, as for a paced dial). Then the
  wrap-up is taken synchronously (`takeForRedial`: the countdown stops, so auto-return cannot fire
  during the redial), the agent moves `wrapup → reserved` by CAS (`reserveFromWrapup`), and one
  transaction (`beginWrapupRedial`) locks the redialled attempt, takes the customer back
  `connected → in_flight` while still parked for it, stamps it `redialed` and inserts the redial
  (`redial_of_attempt_id`, `redial_number`). The dial goes through the dispatcher to
  `executeDial`, always early-bound. Whatever the redial's outcome, the customer stays held for the
  outcome (`parkRedialContact` through the guarded `parkForWriteUp`, no retry charge) and the
  agent lands in wrap-up on the redial; a failure after the take reopens the wrap-up (a fresh
  window). Where wrap-up cannot reopen, `releaseOwingOutcome` holds the agent on `break` (or
  `offline` with no station), never the pool. From the take until wrap-up reopens,
  `/available`, force-available and `/leave` refuse (`hasRedialInFlight`, WR11); a station
  reconnect mid-wrap-up comes back `wrapup` so the first Redial works. A redial whose dial
  outcome is unknown reopens wrap-up with no further redial offered (WR9). Stats count each
  conversation once (`CONVERSATION_ATTEMPT_SQL`) and report redials as `attempts_redialed`
  (WR12). In media-worker mode the redial dispatches in the worker that owns the station (WR13).
- **Contact assignment** (decisions CA1–CA15; flag `agency_contact_assignment_enabled` gates the
  surface, never the runtime). Each contact may have an owner (`agency_contacts.assigned_user_id`),
  and every move is a row in `agency_contact_assignment_events` under its operation's `batch_id`.
  *Supervisor*: `proxy-agency-assignment.routes.ts` previews an operation and commits it with the
  preview's token (`db/repositories/agency/assignment.repository.ts`: one SQL planner for every
  kind; the commit locks the rows, re-plans and writes only when the plan still matches the token,
  else `409 preview_stale`), and reads progress per agent and a contact's owner history. *Pacing*:
  on a `strict` or `preferred` campaign, the tick pairs by agent (`claimForAgents`, one statement,
  a `LATERAL ... LIMIT 1` per agent), never reserves an agent with nothing due (in `preferred`
  mode the pool's due contacts count for as many agents without own work, longest idle first,
  as there are such contacts), and tells the
  station why with a `queue` frame on a change (`pacing/agent-queue.ts`, the one reading shared
  with the join bootstrap, `ready` and the My contacts summary; after a `ready` the next tick
  sends the frame again, so a reconnect cannot keep a stale or missing queue); the leader sweeps due callbacks
  whose owner is away past the grace back to the pool, and the open contacts of owners no longer
  staffed on the campaign (`pacing/callback-fallback.ts`), every 30 s per campaign, in the
  background: the tick starts the sweep and plans without waiting for it, one sweep per campaign
  runs at a time, a move wakes the campaign (`contacts_changed`), and `stop()` waits for one in
  flight within the tick drain bound. The supervisor's "Give to free agents" (LF7, LF21) is one more
  operation on the same routes, `late_callbacks_to_live_agents`: the sweep's selection with no grace
  (`lateCallbackSql` in `assignment-sql.ts`, the one selection both read, the sweep passing its grace:
  overdue callbacks whose owner has no session present on the campaign), dealt
  to the staffed agents present on it, fewest callbacks due first (`lateCallbackQuotas`, read inside
  the commit's transaction), planned, locked, gated and written by the one planner; refused on
  `pool` (`409 late_callbacks_pool_mode`). It and the sweep never both move a callback: the commit
  locks its rows `FOR NO KEY UPDATE`, which the sweep's `SKIP LOCKED` pick passes over, and a
  callback the sweep took first is in the pool, outside the re-plan, so the commit is stale.
  *Agent*:
  the My contacts reads, the set-based reopen of not-reached contacts
  (`agent-retry.repository.ts`) and the per-contact call, which runs in the process holding the
  station (`agency/my-contact-call.ts`, `session_param`) on the campaign's normal dial path with
  `agent_manual` on the attempt. *Outcomes*: the disposition write grants a catalog entry's
  `override` and assigns a pooled callback to the agent who took it (CA4); a settlement or
  disposition that would exhaust a contact spends an extra attempt instead
  (`markExhaustedOrSpendExtraAttempt`); the agent's call spends a retry-delay or calling-hours
  override (`agency/contact-overrides.ts`, the pre-dial gate's `callingHoursOverride`). *Unstaff*:
  every path that closes a staffing row runs `assignment/unstaff.ts` (CA6). One SQL definition of
  a contact's bucket and its retry eligibility (`db/repositories/agency/assignment-sql.ts`) serves
  every read.
- **Reaper** (`reaper.ts`). On startup and every 60 s, closes attempts nobody owns: liveness is
  decided by ownership, with a 5-minute age floor for the window between inserting an attempt and
  dispatching it. A reaped attempt's contact is requeued on the our-fault ledger in one guarded
  statement, and only while it is still that attempt's (no newer attempt, no soft-phone claim).
  The stranded-contact sweep (a contact `in_flight` with no live attempt for 5 min) requeues the
  same way and, in that statement, keeps it until `dialed_at` + 15 min when one of its dials was
  sent and never answered or ended by a carrier answer, so an outcome-unknown hold whose own
  write failed is not cut short. The lapsed-wrap-up sweep (`findLapsedWrapups`, then `closeLapsedWrapup` per row) stamps
  `no_disposition` when one was owed and releases the contact through the outcome policy, in one
  statement that locks both rows and writes only while the attempt has no disposition and the
  contact is still parked `connected` for it (no newer attempt, no soft-phone claim); it counts
  only the closes that landed. An un-dispositioned wrap-up redial is swept like a connected call.
  Lapsed is not abandoned: a wrap-up held for a required outcome has no time limit, so the sweep
  spares one that opened and has not ended while its agent's session is live and reads `wrapup`,
  or `offline` (a dropped station) for under 5 minutes, with no later call for it that is live or
  was dialled (the two arms of `heldWrapupSql`, each on a partial index of
  `agency_call_attempts`; a reservation refused before its dial never held the agent, so it does
  not end the hold). The close applies the same fragment again, so an agent back on the outcome
  screen since the read keeps the call. A left session, a station gone longer or a restart makes
  it abandoned, and it is closed as before; an agent who comes back to such a call is released by
  the disposition route and `/available` (`attempt_auto_closed`). **No upper bound:** a wrap-up
  held at an open, connected station is never closed by the sweep, however long it sits. It parks
  its contact (`connected`, not redialled) until the agent saves or leaves, or a supervisor steps
  in (saves it on the agent's behalf, or force-available, which ends the wrap-up so the sweep
  closes it). Inbound and soft-phone wrap-ups are in their own tables, so a later call of those
  kinds does not end the hold.
- **Disposition** (`api/routes/agency/attempts.ts`). `recordDisposition` is one guarded UPDATE:
  the same code again is a successful replay, a different code a 409. The contact write after it
  (`AgencyContactRepository.releaseFromDisposition`) is one statement that lands only while the
  contact is still the attempt's: no newer attempt, no soft-phone claim held or taken since the
  attempt, and the contact parked `connected` for it (or `pending` on the same code, the replay
  that corrects a callback time, or DNC-suppressed, where only `last_disposition` lands). A late
  replay of an old attempt's disposition therefore answers the same 200 and leaves a contact a
  later call settled, or pacing or the soft phone re-claimed, as it is.
- **Automatic outcomes for unanswered calls** (`auto-disposition.ts`, decisions OD1–OD8). A
  campaign's `outcome_dispositions` maps `no_answer`, `busy`, `unreachable` (SO1), `failed`, `invalid`,
  `abandoned` and `machine` to a code of its catalog. `settleContact`, on the path that charges the customer's allowance,
  stamps the mapped code on the attempt (`auto_disposition_code`, one guarded statement:
  ended, same outcome, none stamped yet), beside the contact's charge. A label only: the retry
  policy routes the contact exactly as without a mapping, and `disposition_code` and the
  contact's `last_disposition` stay what a person recorded, so no rate, count or wrap-up rule
  reads it. Not on connected calls, wrap-up redials, our-fault outcomes, outcome-unknown dials
  or the soft phone. A failed stamp is logged and never holds up the contact. The write-time
  rule (`validateOutcomeDispositions`, on the shared `autoDispositionRefusal` in `packages/domain`, which the console's editor also runs) refuses a map naming a code the effective catalog lacks or
  one that suppresses or is terminal, and a catalog edit that would break a stored mapping.
- **Soft phone** (`softphone/`, [`softphone.md`](softphone.md)). Manual calls outside pacing:
  `ManualDialer` dials agent-first through the bridge with a `manual` correlation and owns the
  call until it ends; `SoftphoneService` (`runtime.softphone`) is the API layer's surface. The
  soft phone is a `break/soft_phone`, a Lua-guarded `manual` claim on the agent hash keeps the
  session out of `available` while a call is live or awaiting its outcome, pacing headroom counts
  the whole account's live calls (`countLiveForAccount`), and the reaper's orphan and lapse
  sweeps close what nobody owns. Both clients have it on the same routes and station frame: the
  console's `/dialer/phone` and the agent app's Phone tab ([`mobile.md`](mobile.md)).
- **Completion notice** (`campaign-completion-notice.ts`). When a campaign finishes, mails holders
  of `agency.supervise`, linking to the campaign under its own tenant and account (B26).

## The voice engine

- **Bridge** (`core/webrtc-bridge-manager.ts`, `core/webrtc-bridge-session.ts`, with `core/bridge/`:
  admission, the exported types, the per-call WS tokens). Bridges the agent's browser leg (the
  station) to the carrier's PSTN leg. Its constructor takes the `TelephonyGuardHost`. A dial
  (`placeOutboundLeg`) that throws after its session is registered and before the carrier request
  (the max-duration timer, the socket attach, the carrier tokens, and what the request is built
  from: the webhook base, the provider's adapter, the carrier URLs) is torn down there (terminal row `failed`/`BRIDGE_SETUP_FAILED`, timer, socket listeners, slots,
  lease entry, tokens) with no `ended`, and the original error rejects the dial; a teardown that
  lands in that window stops the dial before the carrier is asked. Once the carrier has accepted
  the dial, a failed `provider_call_id` write is logged and the call carries on.
- **Browser leg media** (`core/bridge/browser-leg-media.ts`, contracts `AgencyStationMediaFormat`).
  The station socket says how the agent leg speaks: `pcm16` (JSON `media` frames, base64 PCM16
  16 kHz) or `alaw8` (binary messages of raw G.711 A-law 8 kHz: any whole number of 20 ms /
  160-byte frames up to 1 s in, exactly one 160-byte frame per message out). The mobile app always
  asks for `alaw8`; the console asks for it unless the tenant's `agency_console_alaw8` flag is off
  (default on), and turns to `pcm16` for the rest of that station if the server refuses `alaw8`
  (1008 `invalid_media`) or answers it with JSON `media`. The console makes its A-law in the
  capture AudioWorklet (half-band low-pass, 16 → 8 kHz) and decodes and interpolates the downlink
  to its 16 kHz playback context, with filter state kept across frames (`utils/alaw8/g711.js`). The station handler tags its socket with the format at upgrade; the session reads the tag
  at every attach (`adoptBorrowedBrowserLeg`: dial-time, late bind, re-attach), so it is a
  synchronous field read on the bind path and a reconnect that chose another format switches the
  relay with it. The bridge's borrowed-socket listener routes on `isBinary`; media in the other
  format is dropped and counted (`ignoredBrowserMediaFrames` on the call's end line). When the
  carrier module's `wireFormat` matches (`alaw8` on VoiceLink) the relay is **passthrough**: the
  agent's bytes go out base64 in the carrier's frame and the carrier's decoded bytes go to the
  agent as `Buffer` views, with no codec either way. A carrier with another wire format transcodes
  through A-law ⇄ PCM16 16 kHz and its own codec. The only other reader of the browser leg's
  audio is the live-listening tap (`core/bridge/listen-tap.ts`, [`listening.md`](listening.md)),
  which copies each frame after the relay has sent it and never writes to the call: recordings
  are the carrier's, analysis reads the recording, and the abandon clip
  (`playClipToCarrierThenHangUp`) and any other playback go to the carrier leg only.
- **Concurrency guard** (`core/telephony-guard-host.ts`, `core/concurrency-guard.ts`,
  `account-concurrency-guard.ts`, `provider-concurrency-guard.ts`). Global, account and provider
  scopes in Redis; startup and demand-driven self-heal reconcile; a stale-call sweep. Limits come
  from super-admin settings through the concurrency seam.
- **VoiceLink** (`telephony/voicelink/`). The adapter places dials; the carrier's media arrives on
  the WebSocket `/api/v1/webrtc-call/:id/pstn-stream`, and status on
  `POST /api/v1/webhooks/voicelink/webrtc-status/:callId` (`api/voice.plugin.ts`). Both are
  unauthenticated carrier surfaces protected by purpose-bound tokens in Redis. A missing token is
  refused when Redis answered and accepted when Redis is down; the webhook token lives 2 h past the
  call end for late recording posts (Q6). `voicelink-carrier.fixture.json` pins the carrier's
  payload shapes.
- **Carrier modules** (`telephony/carrier-modules.ts`). Each carrier declares its media-stream
  protocol (start negotiation, codec, wire format, framing, clip encoding), its hangup style, where
  the stream URL goes (`mediaUrlInDialRequest`: in the dial for VoiceLink, in the answer XML for
  Plivo, in the answer TwiML for Twilio), where the stream URL carries its token and media worker
  hint (`streamTokenIn`: in the query for VoiceLink and Plivo, as path segments for Twilio, whose
  `<Stream url>` drops a query: `…/pstn-stream/<token>[/<w>]`, the segment redacted in every log
  line, TW8), whether a hang-up stops a ringing call (`cancelsRinging`, the adapter's `cancelRinging`
  stated where no adapter is built; the soft phone's `can_cancel_ringing` reads it), a `lifecycle` reader of its status events, and two optional flags (Twilio declares both):
  `recoversMissingRecordings` (a recorded call that ends with no recording URL is fetched from the
  carrier later, TW31) and `limitsInboundCallDuration` (an inbound leg is given a time limit on the
  carrier's side once bound); the bridge asks the session's module
  rather than branching on a provider name (B18), and reads every carrier's ring, answer,
  terminal and recording events through `lifecycle` (`handleCarrierStatus`, late terminals,
  `finalizeEnding`).
- **Tenant carrier credentials** (`telephony/credentials/`, B18–B22). A tenant may dial on its own
  carrier account (Plivo, VoiceLink or Twilio, as each carrier's catalogue entry allows, CR1). Super-admins add the credential; it is checked with the carrier, then
  sealed (AES-256-GCM envelope under the `TELEPHONY_CREDENTIAL_KEYS` keyring) into
  `telephony_credential_secrets`. Calls and campaigns pin `telephony_credential_id` (composite FKs
  keep it to their own tenant and provider). `getForCredentialId` peeks the pinned credential on
  every use (row checks only, nothing opened), refuses one of another tenant or provider before
  any secret is opened, and calls `resolve` only on a cache miss (the cache is keyed by the
  versions the peek listed). Only a `CredentialUnavailableError` drops cached adapters; a
  transient error is rethrown unchanged. It never falls back to the service's own account: the
  bridge's teardown (`hangupProviderLeg`) hangs a pinned call up through it (`call_control`, the
  call's tenant), and an unresolvable credential is logged at ERROR and the hangup skipped; a call
  with no credential stays on `get(provider)`. A disabled credential still hangs up its live
  calls, and a rotation keeps the old secret for 24 h for webhooks signed with it (opened best
  effort: a grace version that will not open is skipped with a warning). A revoked credential is
  shredded only once every pinned call is terminal and ended more than 2 h ago (Q6). The routes'
  error codes are `TELEPHONY_CREDENTIAL_ERROR_CODES` in the contracts: `credential_store_unavailable`
  (503) means no keyring is configured; `secret_unavailable` (409, not retryable) means this
  credential's secret is shredded, missing, or sealed under a key the keyring lacks.
  Only ciphertext reaches SQL, and pg spans carry query text, never parameter values
  (`decisions.md`, rulings of 2026-10-16).
- **Plivo** (`telephony/plivo/`, decisions B18–B22 and PL1–PL16). Dialled only on a tenant's own
  account, with no Plivo account in env. A call flows like this:
  - *Which account.* A campaign names its carrier (`telephony_provider`) and, for Plivo, the
    credential it is pinned to (`telephony_credential_id`); `agency/campaign-carrier.ts` checks at
    create, PATCH and retry that the carrier is an active provider, the credential is this
    tenant's and `active` (404 `telephony_credential_not_found`, 409
    `telephony_credential_not_active`) and every caller ID the write adds is one of the
    credential's active synced numbers (on the same account, a stored number since retired may
    stay). Start and resume answer 409 `telephony_credential_not_active` while it is not
    `active`, 409 `carrier_not_ready` while the carrier cannot dial from this server (no
    webhook base, `telephony/carrier-dial-readiness.ts`, PL12), and 409
    `campaign_caller_ids_unavailable` while none of its caller IDs is still on the account. At the dial `agency/campaign-dialability.ts` narrows the pool to the stored
    numbers still active on the credential and available to the account (PL13; cached 15 s,
    cleared by a sync, retire, delete or unassign); a service-account campaign is not read.
    That narrowed pool is what the dedicated caller-ID rule (`resolveCallerId`, DN2) decides
    over on every dial path, so a retired dedicated number falls back to the rotation.
    Start and resume also answer 409 `carrier_capacity_unallocated` when the account splits its
    concurrency by carrier and gives the campaign's carrier no lines (PL14), any carrier.
    The campaign health strip (`agency/campaign-health.ts`) names an automatic carrier pause
    (`auto_paused_carrier`, any reason on the contract's `CARRIER_ACCOUNT_PAUSE_REASONS`, the
    console's copy a table keyed by it, so a new pause reason needs only its sentence) and, for
    a running campaign, `no_dialable_caller_ids` (PL13) and `no_carrier_capacity` (PL14), ranked
    right after the abandonment pause; the advice says "contact support", since the service's
    super-admins, not the tenant's, fix a carrier account.
    The console's carrier choice reads `GET /proxy/agency/carriers` (the service's carrier plus
    the tenant's active credentials on a carrier that can dial, PL12; floor `agency.campaigns.read`, so a read-only viewer of the
    settings is told "Carrier: …" when there is more than one). A soft-phone call takes its
    tag's carrier account, or untagged the account of the chosen caller ID's number.
  - *Numbers.* `TelephonyCredentialService.syncNumbers` (super-admin "Sync numbers", `POST
    /super-admin/telephony-credentials/:id/sync-numbers`) pages the account's numbers from
    Plivo's fixed API host and writes them to `phone_numbers` pinned to the credential
    (`telephony_credential_id`, migration 0019), assigned to the tenant untagged; numbers gone
    from the account are retired. `findAvailableForAccount` offers a synced number only while its
    credential is `active` (PL4, PL5). The sync answer lists the live campaigns still naming the
    credential's retired numbers (`campaigns_holding_retired`), for the operator to raise with the
    tenant.
  - *Dial.* The bridge inserts the call row pinning the credential, in a statement that re-checks
    it is `active` (`EXISTS … FOR SHARE`), resolves the adapter with
    `getForCredentialId(provider, id, 'dial', tenantId)`, and asks `PlivoAdapter.initiateCall`.
    The adapter takes a slot from the per-account calls-per-second gate (`plivo-dial-rate.ts`: a
    sliding 1000 ms window, an atomic Lua script over a ZSET of admission times in Redis keyed by
    the account's auth id, shared by every process and expiring once the account is idle; a
    refused dial sleeps until the oldest admission ages out; in memory, same window, while Redis
    errors), then POSTs create-call to the fixed API host with Basic auth, no
    redirects and `PLIVO_REQUEST_TIMEOUT_MS`, numbers as digits only, `time_limit` (the call's max
    duration) and `ring_timeout`, and answer, ring and hangup URLs that must be on
    `PLIVO_WEBHOOK_BASE_URL`'s origin. Plivo answers only a `request_uuid`, which the bridge keeps
    on the session and in `provider_request_id`; the `call_uuid` arrives on the callbacks. A 401
    is `CarrierAuthRejectedError`, a 429 or no slot in time `CarrierRateLimitedError`, a timeout,
    an unreadable 2xx or a network error after the request may have been written (a reset, a
    closed socket) an unknown outcome (never retried), any other status (a 403 included, PL1) a
    plain refusal. A dial the adapter will not send (a malformed number or caller ID, no webhook
    base, a callback URL off it, no max duration, or the API unreachable before the request was
    written: DNS, connect, TLS) is `CarrierDialNotSentError` with its reason (`configuration`,
    `destination`, `network`). Each counts in `carrier_dial_refusals_total{provider,kind}`
    (`not_sent` for the last). `PLIVO_WEBHOOK_BASE_URL` is validated at load: empty, or an
    absolute `https:` URL with no query or fragment.
  - *Refusals with nothing placed* (`core/bridge/dial-refusals.ts`) tear the leg down with no
    `ended` and their own `WebRtcRejectReason`: `telephony_credential_unavailable` (the
    credential cannot dial, at the insert or the resolve; never the service's account instead),
    `carrier_rate_limited`, `carrier_auth_rejected` and `carrier_dial_not_sent` (the adapter's
    `CarrierDialNotSentError`, or an empty webhook base for the carrier, row
    `CARRIER_DIAL_NOT_SENT`, or `CARRIER_DIAL_INVALID_NUMBER` for the contact's number (the paced dial then suppresses that contact `invalid`, uncharged);
    `seams.md` §3.1). The dialler treats a rate limit as back-pressure, pauses the campaign on
    the credential's two (below), and returns a not-sent dial's contact uncharged after
    `PRE_CARRIER_FAILURE_REDIAL_DELAY_MS`.
  - *Callbacks* (`api/routes/webhooks/plivo.ts`): `POST /api/v1/webhooks/plivo/webrtc-answer/:callId`,
    `webrtc-status/:callId` (ring and hangup) and `webrtc-recording/:callId`. Each needs the
    purpose-bound webhook token in its URL (Q6) and a V3 signature (`plivo-signature.ts`) from the
    account the call was placed on, checked against the pinned credential resolved for
    `call_control` (its current token, or the previous one inside the 24 h rotation grace) over the
    URL the dial handed Plivo, rebuilt by the dial's own builder (`carrierCallbackUrl`): the whole
    `PLIVO_WEBHOOK_BASE_URL` as written (a path prefix included), the route, the call id and the
    request's query; never a `Host` header and never the path the request arrived on (a reverse
    proxy may strip a prefix of it). A callback after teardown reads the credential off the call
    row. A verified callback's nonce is then recorded for its call in Redis (`claimCallbackNonce`,
    one set per call shared by every process, kept past the webhook token's life), and a repeat
    of the same (call, nonce) is refused like a bad signature (a replay of a captured callback);
    a callback that fails to process gives its nonce back so Plivo's retry is not refused, and a
    Redis fault accepts it, logged.
  - *Answer.* The answer callback replies `text/xml` (`answerCarrierCall`): a whole-session
    `<Record>` when the call records (its `callbackUrl` the recording callback), then a
    bidirectional μ-law `<Stream keepCallAlive>` to the stream URL kept on the session. A bad token
    or signature, an unknown call or one tearing down gets the hangup XML.
  - *Media.* Plivo opens `/api/v1/webrtc-call/:id/pstn-stream` (the provider token in the URL;
    under the same path prefix as the callbacks when the webhook base is
    `<prefix>/api/v1/webhooks/<carrier>`, `buildCarrierUrls`, so a proxy that strips a prefix
    for the callbacks does so for the stream too),
    negotiates with `start` (`audio/x-mulaw`, 8000), sends `media` frames and takes `playAudio`
    frames. No browser leg speaks μ-law, so every Plivo call transcodes (`MulawTranscoder`,
    μ-law 8 kHz ⇄ PCM16 16 kHz, `utils/audio-fir.ts`).
  - *Status and recording.* Status callbacks drive ring, answer and terminal through the module's
    `lifecycle` reader (outcomes pinned by `plivo-carrier.fixture.json`); the recording callback
    persists `recording_url` and fires recording-ready, after teardown too
    (`handleCarrierRecording`), only for a call that asked for a recording (RC1: any other is
    discarded, logged and counted; `recording_discarded_unrequested_total`).
  - *Ending.* Before the answer a teardown cancels the dial by its request id (`DELETE
    …/Request/{request_uuid}/`, `cancelDialRequest`); after it, hangs up by the call id (`DELETE
    …/Call/{call_uuid}/`); neither with an empty or malformed id (PL8). So a soft-phone hang-up
    while a Plivo call rings stops the ringing; a VoiceLink one cannot (SP3). The live soft-phone
    call carries which (`can_cancel_ringing`), and the console and the agent app warn only on the latter. A
    hangup claim is taken only once the adapter is resolved, and given back if the hangup fails (unless
    Plivo's terminal arrived meanwhile), so a later callback for the leg can still hang it up.
    The ring deadline: an adapter that declares its carrier's ring timeout
    (`capabilities.ringTimeoutSeconds`, Plivo's `PLIVO_RING_TIMEOUT_SECONDS`) has a call with
    neither its answer nor its terminal seen 30 s past it ended here (`ringDeadlinePassed`):
    the carrier's state asked first by the call id when named, settled as it ended, else ended
    `no_answer` and cancelled or hung up (PL8). VoiceLink declares none. Plivo's state is its call
    detail record (`GET Call/{call_uuid}/`, `readPlivoCallDetailRecord`): its `call_state`, else
    `answer_time` and `hangup_cause_name`; the live-call field `call_status` is not that
    endpoint's. A 404 there (no CDR: the call is still live) is not an end.
  - *Automatic pauses* (`agency/carrier-account-pause.ts`). A campaign dial refused
    `carrier_auth_rejected` pauses the campaign `carrier_auth`; one refused
    `telephony_credential_unavailable` pauses it `carrier_account_unavailable`. Running campaigns
    only, on the first refusal, with an ERROR line and an `agency_campaign.auto_paused` audit row
    carrying the reason (Insights reads it as a system pause); the contact goes back at once,
    uncharged. A third reason, `carrier_refusing_calls`, is the refusal breaker's
    (`agency/carrier-refusal-breaker.ts`, PL11): 5 carrier refusals in a row (a 4xx other than 401
    and 429, never a 5xx or a refusal without a status, or a dial not sent for the carrier's
    configuration) with no call placed in between,
    counted per campaign in Redis with a TTL; a placed call resets it. Nothing resumes it
    automatically.
  - *Recordings* (`telephony/recording-access.ts`, B21). Every recording fetch (the attempt and
    soft-phone recording proxies, signed playback and the analysis fetch) asks a per-carrier table
    with the call row's provider, pinned credential and tenant. VoiceLink: the configured hosts,
    nothing attached. Plivo: `media.plivo.com` and its subdomains (the regional media hosts,
    `aps1.media.plivo.com`; never `api.plivo.com`; PL6 as amended 2026-11-18), with Basic auth
    from the credential resolved for `recording`, on the first request only; `fetchWithAllowedRedirects` sends request
    headers to the first URL only, so a redirect hop carries nothing but `Range`, for every carrier.
    A missing, revoked or foreign credential is a typed refusal with no fallback.
  - *Media workers.* Plivo's callbacks carry the `w` hint like VoiceLink's posts; the primary
    forwards them over IPC (`carrier.plivo_callback`: the public URL, the form params and only the
    two signature headers) to the worker holding the call, which runs the same checks and returns
    the XML (`scaling.md` §3.2, §4.3).
- **Twilio** (`telephony/twilio/`, [`twilio.md`](twilio.md), TW1–TW33). A third carrier on both
  account modes: the service's own account, optional (`TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`,
  read through the catalogue's `serviceAccountReady`, TW3), and tenants' own accounts (the Account
  SID and the sealed Auth Token, TW4). A call flows as Plivo's, with Twilio's names:
  - *Readiness.* Nothing is offered, started or dialled on Twilio while `TWILIO_WEBHOOK_BASE_URL` is
    unset (`carrierDialReady`); the service's account also needs its pair (`serviceAccountDialReady`).
    `0095` activates the provider row; the base is what switches Twilio on (TW30).
  - *Dial.* `TwilioAdapter.initiateCall` takes a slot at the neutral calls-per-second gate
    (`telephony/dial-rate.ts`, `twilio:<owner sid>`: a subaccount counts in its parent's window,
    `twilio-account-owner.ts`, TW12), then POSTs create-call to the fixed
    `https://api.twilio.com` (TW5) with the answer `Url`, the status callback for `ringing` and
    `completed`, `Timeout` and `TimeLimit`. The answer's Call SID is the provider call id at once,
    so a ringing leg is hung up by id like a live one (`Status=completed`; 404 and 21220 are
    already gone, TW10). Errors map onto the same classes as Plivo's (TW12).
  - *Callbacks* (`api/routes/webhooks/twilio.ts`): `webrtc-answer`, `webrtc-status` and
    `webrtc-recording` under `/api/v1/webhooks/twilio`, each checked by the purpose-bound token,
    then `X-Twilio-Signature` (HMAC-SHA1 with the Auth Token of the account the call was placed on,
    current or inside the 24 h rotation grace) over the URL rebuilt from env. Twilio signs no nonce,
    so the replay key of a status or recording callback is its signature's hash. Every status and
    recording callback URL carries connection overrides as its fragment (`#rc=2&rp=ct,5xx`,
    `TWILIO_CALLBACK_RETRY_OVERRIDES`), so Twilio retries one we answer 5xx; the fragment is never
    signed or sent (TW9).
  - *Answer and media.* The answer callback replies TwiML: `<Start><Recording>` when the call
    records, then a bidirectional `<Connect><Stream>` to the path-token stream URL. Twilio's Media
    Streams protocol (`connected`, `start`, `media`, `stop`, μ-law 8 kHz) runs through the same
    `onPstnMessage` loop and transcoder as Plivo's.
  - *Recordings.* The stored URL is built by us from the validated Recording SID
    (`…/Accounts/{sid}/Recordings/{RE…}.mp3`); access needs HTTP Basic, so both modes go through the
    recording proxy, which also bounds the URL's path (`urlAllowed`, TW14). A recording whose
    callback never comes is fetched later by the main process's sweep (`recording-recovery.ts`,
    TW31).
  - *Inbound* (tenants' accounts only, TW19–TW22): a TwiML App per credential through the
    carrier-neutral inbound service and registry (`telephony/inbound/`), answered on
    `api/routes/webhooks/twilio-inbound.ts` ([`inbound.md`](inbound.md) §3). No App is ever set on a
    number on a SIP trunk (TW33).
  - *Media workers.* Twilio's callbacks carrying `w` are forwarded as `carrier.twilio_callback` (the
    public URL, the form params and Twilio's one signature header), as Plivo's are.
- **Audio** (`audio/decode.ts`, `core/paced-audio-streamer.ts`, `tts/tts-file-cache.ts`). Uploaded
  abandon clips are decoded to PCM and cached on disk; there is no TTS (launch decision 4).
  A campaign's abandon clip (`abandon_announcement_id`, also what the predictive `static_audio`
  action plays, [`predictive.md`](predictive.md) PR16) is one of the account's active audio
  announcements. The console lists, uploads and previews them at `/proxy/agency/abandon-clips`
  (`api/routes/proxy-agency-campaigns/abandon-clips.ts`, wire in the contract's
  `api/agency/abandon-clips.ts`): `GET` (`{ clips: [{ id, name, duration_seconds, created_at }],
  upload_available }`, `agency.campaigns.read`), `POST` (multipart `name` then `file`, →
  201 `{ clip }`, `agency.campaigns.write`, audited `agency_abandon_clip.uploaded`) and
  `GET /:id/audio` (the bytes, `private, no-store`, `agency.campaigns.read`); all behind
  `agency_dialer_enabled`, none behind the inbound flag, none an agent reaches. The upload is the
  inbound recording's pipeline (limits, decoder, the object under the account's
  `inbound-audio/` key, deleted again when the record fails) and writes the audio file and the
  announcement in one transaction (`409 abandon_clip_name_taken` when the account has a
  recording or an active clip of that name). Another account's, an inactive or unknown id is
  `404 announcement_not_found`, as the campaign create and PATCH answer it.
- **Calls** are rows in `agency_calls` (`packages/db/src/repositories/agency-call.repository.ts`).

## Call analysis and transcripts

- **Worker** (`core/dialer-analysis-worker.ts`): a slot pool. Up to `DIALER_ANALYSIS_CONCURRENCY`
  (default 8) jobs run at once; when one finishes its slot claims the next at once, a short
  claim arms a timer for the next due job (settle delay, backoff), and `wake()` fills free slots.
  A sweep every 60 s (self-dormant when idle) promotes → expires → fills slots → recovers stale
  claims, and is the safety net. Jobs in `dialer_analysis_jobs`, claimed with
  `FOR UPDATE SKIP LOCKED`, so several processes can share the queue. Before claiming, a slot
  reserves a worst-case recording on the recording byte budget
  (`core/recording-byte-budget.ts`, `DIALER_ANALYSIS_MEMORY_BUDGET_BYTES`); the runner shrinks
  it to the real size. A wait nobody wants leaves the line at once (a released lease's grow, a
  slot's budget wait at shutdown), so it never holds up the waiters behind it. A vendor rate limit opens a process-wide pause with one probe after it
  (`core/vendor-rate-limit-breaker.ts`). Shutdown stops new claims, then requeues the jobs in
  flight, generation-matched.
- **Runner** (`core/dialer-analysis-runner.ts`): load the call, take config from the job's profile
  snapshot, resume an existing transcript or fetch and transcribe the recording, persist, run the
  LLM analysis, complete in one transaction. A call whose talk time is under
  `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` (unset: 30 s; 0: none) stops after the persist: the job
  ends `skipped` with `ANALYSIS_TOO_SHORT` (the call row `skipped`, its transcript kept and shown,
  the transcribed seconds recorded in `analysis_audio_seconds` so usage counts still meter them),
  no analysis request and no talking style reading (the enqueue does not run the style gate for it,
  so it takes no place from the daily cap; a job enqueued with a style rubric before the threshold
  was set or raised gives its `queued` place back, best effort); not a failure, never retried. Truncation (a carrier serving
  the file before it is finished) is judged against the call's expected length,
  `recording_duration_seconds ?? talk_time_seconds`, and by the downloaded FILE's own length
  where it can be read, before anything is transcribed (decision TR2; `audio/audio-length.ts`,
  `measureRecordingLength`, no decoder): an MP3 by walking its Layer III frames (exact for CBR
  and VBR; a Xing header frame holds no audio and is not counted; the walk must reach the end
  of the file, short of a cut-short last frame and an ID3v1 tag, or nothing is read), a WAV
  (sniffed by its `RIFF…WAVE` magic) by the `data` bytes present (not the size its header
  declares, which a cut-short file keeps). A file holding under 80 % of the call and more than
  2 s short of it (`FILE_MIN_COVERAGE_RATIO`, `FILE_SHORTFALL_GRACE_SECONDS`) is truncated and
  is not transcribed; any other file is transcribed and analysed however early the speech in
  it ends (goodbyes, trailing silence). A file whose length cannot be read (OGG, FLAC, M4A,
  unrecognised bytes, an MP3 the walk cannot follow) falls back to the transcript: its last
  word ending before 80 % of the call (`TRANSCRIPT_MIN_COVERAGE_RATIO`) is truncated, and the
  same bytes get one more transcription before that is believed (TR1). A truncated fetch is
  re-fetched in the same attempt (`DIALER_ANALYSIS_RECORDING_FETCH_RETRIES`, default 2, delay
  doubling from `DIALER_ANALYSIS_RECORDING_FETCH_RETRY_DELAY_SECONDS`). Each fetch is
  fingerprinted (length and SHA-256). Identical bytes found truncated again fail the job as a
  non-retryable `AUDIO_TOO_SHORT`, with no requeue, whatever attempts are left (TR2: the
  carrier is not changing the file). By the file measure a re-fetch is only a download, so
  the same short file is fetched again on every in-attempt re-fetch (a CDN can serve the same
  partial object for a while), the attempt is requeued, and only the next attempt's fetch of
  the very same bytes, after the job's backoff, is final: an unchanged short file is requeued
  at most once. By the transcript fallback each verdict is a paid transcription, so the second
  short transcript of the same bytes is final at once, within the attempt too. A file still
  changing and still short when the re-fetches are spent is requeued `AUDIO_TOO_SHORT`, an
  attempt used. The fingerprint travels
  in the requeued job's `error_message` (`[recording sha256=… bytes=… covered=…s shortCount=N
  from=file|transcript]`; a tag without `shortCount` or `from`, written before them, reads as
  1 and `transcript`), read back only under `error_code = AUDIO_TOO_SHORT` and only while the
  call's current expected length still finds it short, so a rate-limited requeue or a manual
  retry judges afresh, as does any other ending in between. A tag from the transcript measure
  on bytes the file measure can read is measured again: a complete file earlier failed by its
  early speech is analysed. Loki (component `dialer-analysis-runner`): "Dialer recording file is
  shorter than the call; not transcribed" (`fileSeconds`, `expectedSeconds`,
  `fileCoverageRatio`, `recordingFormat`, `recordingUnchanged`) per short file; "Dialer
  recording still truncated after in-attempt retries" (retryable) and "Dialer recording
  unchanged since it was found truncated; failing without retry" (final) carry `lengthFrom`,
  `coverageRatio`, `transcriptions` and, for the transcript measure, `shortTranscriptions`;
  "Dialer recording re-fetch succeeded" carries `lengthFrom` and `recordingUnchanged` (a
  second transcription of the same bytes rescued a transcriber's miss).
- **AI client layer** (`ai/`): the one place AI requests go out. `createAiClient` builds an
  `AiClient` for `openai_compatible` (OpenAI or any Chat Completions endpoint), `azure_openai`,
  `gemini` (native SDK, Files API) or `anthropic` (Anthropic's SDK, text only: post-call analysis
  on the transcript); each does one request (the OpenAI and Anthropic SDKs' own retries are off)
  and returns a neutral response. Retries, windowing and prompts stay with the callers. The
  Anthropic client sends the analysis schema rewritten to fit Anthropic's structured output limits
  without changing what it accepts (`ai/anthropic-schema.ts`: the talking style checklist has more
  nullable fields than they allow), never a temperature, and thinking off unless configured. An
  `AiError` carries a `kind`: the runner requeues `rate_limited` without using an attempt and
  fails `unsupported_input`, `unsupported_operation`, `invalid_config`, `refused` (the model
  declined) and `output_truncated` (the answer hit the output cap) at once. Sarvam (speech-to-text only) calls its API directly.
- **Transcribers** (`transcription/`): Gemini (default `gemini-3.5-flash`, 600 s windows, through
  the `ai/` gemini client) or Sarvam.
  `recording-fetcher.ts` fetches only from the hosts `telephony/recording-access.ts` allows for the
  call's carrier (VoiceLink: `VOICELINK_RECORDING_HOSTS`, default `recording.app.voicelink.co.in`;
  Plivo: `media.plivo.com` and its regional subdomains on the tenant's credential; Twilio:
  `api.twilio.com` only, with the first URL also held to the account's own recording path by the
  entry's `urlAllowed`, TW14, and redirect hops only to `TWILIO_RECORDING_REDIRECT_HOSTS`), checked on
  every redirect hop. A refused
  access fails the job without a retry; a keyring fault is retried.
- **LLM analysis** (`analysis/`): any `ai/` provider (`POST_CALL_ANALYSIS_PROVIDER`), on the transcript,
  with an optional second provider (`POST_CALL_ANALYSIS_FALLBACK_PROVIDER`, transcript only) asked
  once the first has failed the call for good (refused, an error a retry cannot fix, or three
  failed requests; never a failed heartbeat or a rate limit; a rate-limited fallback leaves the
  job to the primary's outcome, using an attempt, and never pauses the worker: docs/operations.md
  "Rate limits", with what a fallback can cost); `_meta` records the provider and model that
  answered, `fallback_used` and the first one's failure. Or with
  `POST_CALL_ANALYSIS_INPUT=audio` (gemini) on the recording plus the transcript: the runner
  hands over the bytes it fetched (a resumed run fetches them again, from the transcript's
  `source_url`), the service uploads them once and deletes the upload after, and heartbeats the
  job's claim before every request so a slow run is not recovered from under it; profiles in
  `call_analysis_profiles`, served at `/proxy/call-analysis-profiles`. The stored analysis's
  `_meta` has `prompt_tokens`, `completion_tokens` and, when the provider reports them,
  `thinking_tokens` (absent on older rows; Gemini bills them as output on top of
  `completion_tokens`). `_meta` is the service's own: a tenant's call detail gets the analysis
  without it, and `transcript_meta` without the transcriber's provider, model and `source_url`
  (`webrtc-call.response.ts`). Every answered request logs one line, "Post-call analysis response"
  (component `post-call-analysis`: `callId`, `provider`, `model`, `modelVersion`, `purpose`,
  `input`, `outcome`, `finishReason`, `durationMs`, `promptTokens`, `candidateTokens`,
  `thoughtTokens`, `totalTokens`; with a fallback configured, `fallback` and the provider and
  model of the client that answered), the counterpart of the transcriber's "Gemini transcription
  window response"; never the prompt, the answer or a vendor message. `outcome` is `ok`, or why a
  billed answer was not used: `empty`, `invalid_json`, `refused`, `output_truncated`.
  `candidateTokens` is the billed output: thinking included on Anthropic and OpenAI, not on
  Gemini, whose `thoughtTokens` are billed on top, so sum `candidateTokens + thoughtTokens` for
  Gemini lines only. A request that got no answer (an HTTP error, a timeout) is not billed and is
  logged by the retry ("Analysis LLM call retry") or the runner instead. The span's
  `analysis.provider` and `analysis.model` name the client that answered too.
- **Why a summary is waiting** (decision AD1): a call's `analysis_status` stays `pending` for as
  long as its job is `queued`, which includes every day the AI vendor refuses (a rate-limited
  requeue uses no attempt). The call reads (the attempt detail, the soft-phone detail's media leg
  and list rows) add `analysis_delay`: `vendor_unavailable` while the job is queued and the
  vendor's newest answer was a refusal, else null: the newest refusal of a queued job
  (`vendor_refused_at`, stamped only by `requeueRateLimited` with `error_code = 'RATE_LIMITED'`) is
  newer than the newest completion (`completed_at`, stamped by `completeWithAnalysis`), each read
  from the end of a partial index (0054, 0055; `analysisDelaySql` in
  `dialer-analysis-job.repository.ts`). The first summary written after the last refusal clears it
  while the refused jobs, claimed last, still drain; a graceful requeue or stale recovery keeps a
  refusal's time. The breaker lives in the analysis worker's process, so the routes read the
  database rather than its state. The console then says the
  summary is delayed until the AI service is back, instead of that it is being written. Only the
  category leaves the server; the vendor's words stay in `error_message` and the logs.
- **Playback**: `/api/v1/webrtc-recordings/:id` with an HMAC-signed query (`utils/recording-url.ts`,
  `RECORDING_URL_SIGNING_SECRET`), fetched through the same per-carrier access; a refused access
  answers 404 `recording_unavailable`.
- **Retention** (`maintenance/retention-purge.ts`, scheduled in `bootstrap/analysis.ts`):
  transcripts nulled after `AGENCY_TRANSCRIPT_RETENTION_DAYS` (default 30); customer rows (calls,
  attempts, soft-phone and inbound calls, contacts, roster uploads, settled DNC messages, removed DNC
  entries) deleted past each tenant's period (`AGENCY_RETENTION_DAYS`, default 180, or the tenant's
  own, never under `RETENTION_MIN_DAYS`; `retention-periods.ts`, `retention-tenant-rows.ts`; docs/security.md
  SEC100, SEC100a, SEC103), and roster files no import names past a week
  (`retention-abandoned-uploads.ts`, SEC103a). Runs 60 s
  after boot, then daily. "Erase this number" (`agency/customer-erasure.ts`, SEC111–SEC117) deletes
  one number's rows on request.

## DNC (B8)

One table, `dnc_entries`. Ingest drops suppressed numbers before they enter a roster. At dial time
`agency/dnc-registry.ts` does one indexed read (`idx_dnc_entries_tenant_phone`), widened by scope
(tenant, account, campaign), and **fails closed**: a database error halts the dial and aborts the
claimed batch. An agent's mark (`agency/dnc-mark.ts`) is the call's account by default (SEC5, `docs/security.md`
§1.1; it was the campaign's under B8) and written in
the same transaction as the attempt bookkeeping. Operators manage the list at `/dnc`
(`dnc/dnc.service.ts`, E.164 required), choosing every campaign, one account or one campaign for
each add (DS1–DS4: every campaign needs a membership of the whole organisation; a campaign add is
stored as the station's mark is; a number a wider entry already blocks is reported
`already_covered`, not written). An account admin lists and removes what belongs to their account,
its campaigns' entries included (DS6). Scope is shown in the same words everywhere (DS7).

## Audit (B7) and notifications

- **Audit.** Two monthly-partitioned tables: `audit_logs` (`audit/audit-logger.ts`, dialer events,
  the "Dialer" half of a campaign's activity trail) and `platform_audit_log` (`audit/platform/`,
  console and admin actions, the "Console" half). Both writers buffer and flush every 500 ms, at 100
  rows or on an error row; `bootstrap/platform.ts` starts and flushes them. Partition maintenance
  (`audit/audit-partition-maintenance.ts`) creates months ahead and drops partitions older than
  `AUDIT_RETENTION_DAYS` (default 85), once at boot and daily. Super-admin actions go to
  `super_admin_audit_log`.
- **Notifications** (`notifications/`): Mailjet client, an engine (audience, catalog, delivery), the
  invite templates (one shared layout; the agent invitation linking `/agency/join/:token`, the
  workspace invitation for every other role linking `/join/:token`) and campaign completion;
  `user_notification_preferences` and `notification_deliveries` (claim-before-send dedupe).

## Rate limiting and client IP

`api/middleware/rate-limit.middleware.ts`, registered once at app scope, in `onRequest` (before any
auth). Each request is charged to one bucket, and each bucket has its own key namespace so one
counter never holds two ceilings:

| Bucket | Key | Default / min | Who |
|---|---|---|---|
| `webhook` | `wh:<ip>` | 5000 (`RATE_LIMIT_WEBHOOK_MAX`) | `/api/v1/webhooks/*` |
| `carrier_media` | `cm:<ip>` | 2000 (`RATE_LIMIT_CARRIER_MEDIA_MAX`) | media sockets, TTS clips, both WebRTC legs |
| `station` | `st:<ip>` | 3600 (`RATE_LIMIT_STATION_MAX`) | the station socket upgrade, `/proxy/agency/station/*` (a single-use query token, not a bearer): a floor behind one NAT walking the reconnect ladder at once must not spend the plain bucket or 429 a mid-call reconnect |
| `internal` | `int:<ip>` | 1000 (`RATE_LIMIT_INTERNAL_MAX`) | `/internal/*` (none served) |
| `ip_auth` | `ipa:<ip>` | 20 000 (`RATE_LIMIT_IP_AUTH_MAX`) | any other request carrying `Authorization: Bearer` |
| `ip` | `<ip>` | 2000 (`RATE_LIMIT_MAX`) | everything else, unauthenticated: sign-in refusals, invites (own 20/min cap), `GET /client-config` |
| `exempt` | none | unlimited | `/healthz`, `/readyz` (exact paths) |

Then, inside every authenticated route, `sessionMiddleware` charges the **per-user** bucket once it
has verified the caller: key `u:<user id>`, default 600/min (`RATE_LIMIT_USER_MAX`, platform config
block), same window and store. That one binds authenticated traffic: agents behind one carrier-grade
NAT (Jio, Airtel) share an IP but never a user bucket, and the IP bucket for bearer traffic is
deliberately coarse. Only the PRESENCE of a bearer picks `ip_auth`; it is not verified there and its
value is never a key, so a forged bearer buys the larger coarse bucket and is then refused 401 (Q9,
amended 2026-11-01). A route may add its own tighter per-user cap in its own namespace
(`createUserRateLimit`): `POST /client-config/uplink-probe` allows 6 per user per window (`up:<id>`),
charged with its authentication in `preParsing`, so no body is read for a caller who fails either;
customer history's search and export share `AGENCY_CUSTOMER_SEARCH_PER_MINUTE` a minute per user
(`chs:<id>`), whose 429 carries the route's own `message` (the optional `message` option; the
default reads "Rate limit exceeded. Try again in N seconds.").
Super-admin routes (their own JWT, no `request.user`) stay on the IP buckets.

The defaults are sized for ~500 agents and ~50 supervisors behind one office NAT, at 500
concurrent calls (~510 dials and ~170 answers a minute); the arithmetic per bucket is in
`api/middleware/rate-limit-defaults.ts`, which the middleware and both config blocks read.
Per-route limits (super-admin login 5/min, public invite routes 20/min) are honoured, each keyed on
the IP alone (the route pins its `keyGenerator`; an inherited one would split a bearer and a
non-bearer request into two counters). A 429 from any
bucket has the same body and `retry-after`, and counts `rate_limit_rejected_total{bucket_kind}`
(`user` for the per-user bucket). No bucket is keyed on a client-supplied header. The IP buckets
key on `request.ip`, which trusts exactly `TRUST_PROXY_HOPS` proxies (Q9).

`X-Client` reads like a User-Agent, `<app>/<version>[ <detail>]` (`utils/client-header.ts`). The
mobile app sends `magick-agency-mobile/<semver>+<build> (<ios|android> <osver>; <model>)` and is
`mobile`; the console and super-admin send `<originator>/<version>` (`clientHeaders`,
`packages/web-ui`) and are `web` with the name and version read; any other app named that way is
read the same, as the caller's claim, and a header in no such shape is a bare `web`. An app-wide `onRequest` hook (`api/middleware/client-log-context.ts`)
puts it on every log line the request produces as `client`, with `clientApp` / `clientVersion` for
an app that names itself and `clientPlatform` for the mobile app, through the ambient log context.
It is never a rate-limit key and never an auth input.

## Data layer

- One Postgres. The schema is the baseline migration, `packages/db/migrations/0001_baseline.sql`
  (node-pg-migrate, one transaction; 33 tables plus default partitions for the two audit tables),
  and the numbered migrations after it (0002: the two telephony-credential tables; 0003: the
  dialer's attempt and contact indexes; 0004: the in-flight contacts index the reaper's
  stranded-contact sweep reads; 0005: the soft phone; 0006: `agency_agent_sessions.client_kind`;
  0007: `agency_ingest_jobs.dedupe_column` (superseded by 0031's `dedupe_columns`); 0008: wrap-up redial, `agency_campaigns.allow_wrapup_redial`
  and the attempt's `redial_of_attempt_id` / `redial_number`; 0009: contact assignment, the
  campaign's assignment and agent-retry settings, the contact's owner and override columns,
  `agency_contact_assignment_events`, and the attempt's `agent_manual` / `override_applied` /
  `override_note`; 0010: validates 0009's contact and attempt CHECKs and builds the assignee
  index, outside 0009's ACCESS EXCLUSIVE),
  all inventoried in `packages/db/BASELINE.md`. Tenant, account and user ids are UUIDs.
- Repositories use raw `pg` (`packages/db/src/repositories/`, plus the agency repository in
  `apps/server/src/db/repositories/`: `agency.repository.ts`, a barrel over `agency/`). Repository
  tests run on real Postgres. Transactions go through `withTransaction`
  (`packages/db/src/utils/transaction.ts`) where adopted: one BEGIN / COMMIT / ROLLBACK / release
  shape, a client whose ROLLBACK failed is destroyed, and `client` joins a caller's transaction.
- Redis holds agent leases, leader leases, station and call tokens, the membership cache and the
  guard counters. It must not evict (see [`operations.md`](operations.md)).

## UIs

- **Console** (`apps/console`). Firebase web sign-in (`VITE_FIREBASE_*`), `AgencyLoginPage` and
  `AgencyJoinPage` (no self sign-up), the agent station, campaigns, roster, activity, DNC, analysis
  profiles, team, accounts, email notifications and the other settings. Permissions come from `packages/contracts/src/rbac.ts`.
  Brand pack `brands/magick-agency/` (B17); a branding guard test
  (`src/__tests__/branding/noParentBrand.test.ts`). In dev, Vite proxies every API prefix to `:3021`
  (`vite.config.ts`), and `devProxyPrefixes.test.ts` fails for any API segment the proxy misses.
- **One console shell** (decision B28). Every signed-in page outside the agent's full-viewport
  surfaces (`/station`, `/dialer/*`) renders in `ConsoleLayout` (`components/layout/`), mounted
  by `ConsoleShell` in `App.tsx`. The sidebar has the tenant and account context block (the
  existing switchers), Live floor (Home, B28a, redesigned: LF1–LF10), the work sections Campaigns,
  Callbacks, Inbound, Reports and Do Not Call, Take
  calls (a link out to `/dialer` for whoever takes calls without supervising), then Settings at
  the foot of the same Main landmark, and the version; the top bar has a breadcrumb (on a phone
  the current page with a back arrow to the nearest crumb above it that is not this page), one search field and the profile
  menu (a disclosure: name, email, ids, theme, sign out). The field and ⌘K open `GlobalSearch` on
  every page: pages, Settings, campaigns, each campaign's own pages (its tabs, History, Soft-phone
  calls), the campaign Settings sections its page has and a phone number's customer history, each
  offered under its destination's gate (`utils/consoleSearch.ts`, which reads `consoleNav.ts`;
  the campaign list is kept per tenant and account for the session, `hooks/useSearchCampaigns.ts`).
  Escape closes only the topmost layer (search, then the phone's drawer). A section that groups
  pages shows an in-page tab bar (`AgencyArea`, `SectionTabs`): Campaigns and All calls,
  Missed calls and Summary, Analytics and Exports, each tab gated as its page. The navigation
  model, with every entry's gate, is `utils/consoleNav.ts`; `navRouteGates.test.ts` checks every
  offer against the route it opens, for every role and flag. Settings is a hub at `/settings/*`
  grouped by who a setting affects (you, this account, people and access), with an "Applies to"
  line per page (people and access says the account for a seat scoped to one); `/settings`
  reopens the page last visited (per viewer, `utils/settingsLastVisited.ts`), else Team for whoever
  has it, else the first entry, and on a phone the sub-nav is one picker. The old `/app/<page>`
  URLs redirect to `/settings/<page>` (`LegacyAppRedirect`); `/app` itself is the home decision
  (`AppHomeRedirect`). `AgentLanding` keeps a dedicated agent out of the shell on Settings and
  `/app` while the dialer is on, so neither the sidebar nor search offers them Settings then; the
  `/agency` pages send an agent to their own `/dialer/*` twin. PostHog's `product` stays
  `'agency'` on `/agency` and `'ai'` elsewhere (`productSurfaceForPath`).
- **Live call listening** ([`listening.md`](listening.md) §9, §12). `ConsoleLayout` mounts
  `ListenProvider` around the shell, keyed by the account, with the listening bar (`ListenBar`)
  under `<main>`, so one listen persists across the shell's pages. The Campaigns section has "Live
  calls" (`/agency/live`) and "Listening history" (`/agency/listening-history`), and a campaign's
  Calls tab a "Summary | Live" control; Settings has a read-only "Live call listening" line; the
  call pages show "Listened to by". All behind `agency.supervise` and the flag
  `agency_live_listen_enabled`. The agent's station and soft phone show the "Monitoring and
  recording" line while the flag is on.
- **Live floor**, Home until LF1 (`/agency/home`, `pages/agency/HomePage.tsx` over
  `pages/agency/live-floor/*` and the pure rules in `utils/agency/liveFloor.ts`; B28, LF1). A supervisor's landing
  (`AgencyHomeRedirect` sends whoever passes `HOME_GATE`, `agency.supervise`, there, so an account
  switch lands there too; a dedicated agent lands on `/dialer`, a viewer or operator on the campaign
  list, `agencyLandingPath` in `utils/consoleNav.ts`) and the first sidebar entry, with a badge
  counting the dangers and warnings on its list (not a waiting campaign, and not the missed calls
  the Inbound badge carries).
  A header with the date, a minute clock, a campaign filter (client side over the board, kept in
  `?campaign=`) and New campaign; five tiles (agents working, calls today, customers reached as a
  share of dials, successes, late callbacks linking to Callbacks); **Needs you now** beside one card
  per active campaign (calls live, list done, its stall, Pause or Resume through the header's
  `useCampaignLifecycle`); and the agents' state chips with a link to each campaign's Agents tab.
  The chips and the cards share one state each (`FLOOR_CARD_STATES`): On a call, Call coming (a
  `reserved` session with no connected call, LF42, in `st-coming`), Ready, Choosing outcome, On
  soft phone, Break, Offline; Need help is a chip of its own.
  Needs you now is ordered by LF9 (`HOME_RANKS`), groups the campaigns on the default calling hours
  into one row, and offers a coming-soon "Give to free agents" on late callbacks whose owner is
  away. Phase 2 (B28b) adds the account's floor (`hooks/useAgentFloor.ts`, `GET /proxy/agency/floor`
  every 5 s on this page alone): a card per agent (`live-floor/AgentGrid.tsx`, the campaign floor's
  risk rules per row in `utils/agency/liveFloorAgents.ts`) filtered by the state chips, Listen,
  Make available and the coming-soon Talk, Join call and Send reminder; breaks over 30 minutes in
  Needs you now (not on the sidebar badge, which reads the board alone); Agents working "of N
  assigned"; and today's promises (`hooks/usePromisesToday.ts`) as Will pay and each card's "N will
  pay", with who paused a campaign from the board's `status_changed`. **Callbacks** (`/agency/callbacks`, `pages/agency/CallbacksPage.tsx`, Live floor's gate)
  lists each active campaign's late callbacks from the same board, with a danger-tone sidebar badge.
  Before LF1 the page had three sections: **Needs your attention**, one row per live condition (a campaign's top stall,
  every row of the campaign Overview's "Needs your attention" run over the board with today for its
  range figures (`attentionFrom`, shared, not copied), the account's open missed calls), each
  linking to the campaign tab or page that fixes it, derived on every refresh
  (`utils/agency/home.ts`, `homeAttention`), with the information rows (a campaign waiting for its
  hours or a retry, today's carrier failures, calling hours left at the default) shown apart as
  "For your information"; **Floor right
  now**, a row per running campaign (and per paused one with agents on it) from the stats'
  `agents_by_state`, linking to its Agents tab; **Today so far**, one grouped read (`grouped-stats`,
  `group_by=campaign`, the viewer's local midnight to now) summed into dials, conversations,
  successes (with the success rate) and talk time. Reads (`hooks/useHomeBoard.ts`): one request,
  `GET /proxy/agency/home` (`api/agencyHome.ts`; the server's `agency/home-board.ts`, served from
  the insights route family), answering the active campaigns, at most 25 running first, each with
  the fields of `/stats` Home reads, the allocation's staffing and attention figures, today's
  carrier failures and recording and the recording and calling-hours settings; every 10 s and on
  return. The server reuses a still campaign's stats while its floor holds, and the allocation and
  today's figures, for a minute. The stats route itself shares each campaign's two SQL reads
  (`stats()`, `healthInputs()`) between the requests for it (`agency/campaign-stats-reads.ts`): a
  read in flight is joined, a settled one served for `AGENCY_CAMPAIGN_STATS_CACHE_MS` (2 s), so N
  supervisors on one campaign no longer cost N scans of its contacts and attempts every 10 s. The
  rest of the payload (DNC, concurrency, liveness, calling hours, the campaign row) is read per
  request, after the route's ownership guard. A campaign row write (`campaign_changed`), a
  force-available and a completed roster upload drop the shared read (the last two over the
  cache-invalidation channel, `cache/cache-invalidation.ts`, which a media worker relays to the
  primary as `cache.invalidate`), so a supervisor's re-read after their own action is fresh.
  Contacts arriving (`contacts_changed`, one per roster chunk) only mark it stale: a read in flight
  is still joined and not kept, so a burst never overlaps two scans. Home keeps a still campaign's
  stats only from a read that began after its floor read: when the route answers with a read
  another request began, Home reads once more past it (an in-process header), leaving the shared
  read to the supervisors. The
  sidebar badge reads the same board (one per tenant and account, `useHomeBadgeCount`): its
  readers share one read at the fastest period any of them asks for, so on Home the badge adds no
  request and elsewhere the board is read once a minute, never while the tab is hidden.
- **Console URLs carry the tenant and account** (decision B26). Signed-in pages live under
  `/t/:tenantId/a/:accountId/…`, so a copied link opens the same tenant and account for whoever
  receives it. `UrlScopeProvider` (`contexts/UrlScopeContext.tsx`) owns the browser history;
  `ScopedRouter` (`components/routing/`) is a `<Router>` over it whose basename is that prefix, so
  routes, links and `navigate()` are written without it and `useLocation()` reads the app path.
  `TenantContext` takes the active tenant and account from the URL; a switch reloads the console
  at the new account's home, so nothing built for the old account carries over. The choice saved in `localStorage` is only the fallback for an unscoped
  URL (an old bookmark, `/` after sign-in). `ScopeGate`, the layout route around every signed-in
  route, scopes an unscoped URL to the active account and refuses a link to a tenant or account the
  viewer cannot open rather than showing another one. Sign-in, invite and email-verification pages
  stay unscoped (`isUnscopedPagePath` in `utils/returnPath.ts`). `/t` and `/a` because `/tenants` and
  `/accounts` are API prefixes in nginx and the Vite proxy. PostHog sees the prefix as
  `/t/:tenant/a/:account` (`analytics/redact.ts`); the ids travel as its `tenant` and `account`
  groups. The prefix's shape is `packages/contracts` (`api/platform/console-urls.ts`), which the
  server's campaign-completion link builds with too.
- **Super-admin console** (`apps/super-admin`). Tenants (and their accounts), users, admins, phone
  numbers, feature flags, usage and audit; `saFetch` with the JWT in `sessionStorage`; a dev proxy for `/super-admin`. Same
  branding guard.
- **Shared UI** (`packages/web-ui`). The components, toast context, stylesheet and helpers both SPAs
  import by path; it has its own branding guard (`packages/web-ui/test/noParentBrand.test.ts`), as
  the apps' guards scan only their own `src/`.
- **Server branding guard**: `apps/server/test/unit/branding/no-parent-brand.test.ts` scans
  `apps/server/src` and `packages/*/src` with comments stripped.

  **Live floor (server reads, B28b).** The page that replaces Home reads, besides the board (which
  now names who paused or stopped each campaign and when, `status_changed`), two account-wide reads
  from `api/routes/proxy-agency-floor.routes.ts`: `GET /proxy/agency/floor?from=` (one row per
  person: every open session in the account and every agent staffed on an active campaign with
  none; the call in progress from the live calls list's own read, with the customer's name and
  never the number, listenable only while listening is on; conversations since `from` as the grouped
  stats count them; on-shift and assigned people), served through `callCore` by the internal
  `api/routes/agency/floor.ts` over `db/repositories/agency/floor.repository.ts`; and
  `GET /proxy/agency/promises/summary?from=&to=` (the promises to pay recorded in the window on
  the three call tables, per campaign, summed exactly, on the indexes `0050_promise_summary_indexes.sql` adds; and the active
  campaigns that record promises), over `db/repositories/agency/promise-summary.repository.ts`.
  Measured on a seeded account of 540 agents over 25 running campaigns in a deployment of 600,000
  attempts: the floor's rows 5–7 ms, its calls 1.5 ms, today's conversations 35 ms (the window's
  attempts; kept 30 s per account), the promises summary under 2 ms.

  **Live floor Phase 3, floor assist (LF4, LF5, LF11–LF19).** Behind `agency_floor_assist_enabled`
  (off by default). `api/routes/proxy-agency-floor-assist.routes.ts` serves the agent's Need help
  (`POST`/`DELETE /proxy/agency/sessions/:id/help`, `agency.station.connect`, the caller's own session)
  and a supervisor's message (`POST /proxy/agency/sessions/:id/messages`, `agency.supervise`), each
  through `callCore` to `api/routes/agency/floor-assist.ts`, which runs in the process holding the
  agent's station (owners `session_param` and `body_session`, `api/core-owners.ts`). The rules and
  side effects are one service per process, `agency/floor-assist.ts` (`runtime.floorAssist`): every
  Need help transition is one statement on the session row
  (`db/repositories/agency/floor-assist.repository.ts`, `0052_floor_assist.sql`), and only a row it
  returned gets its frame (`help_answered`, `help_cleared`), audit row and metric, so a request ends
  exactly once whoever races for it. Supervisors learn of a request from the floor read's `help` (read
  with the floor's rows, `FLOOR_ROWS_SQL`; the console's 5 s poll), never a push. A listen answers it when the listener socket goes live
  (`listen-socket.ts`'s `onListenLive`), a message when the agent's station took its
  `supervisor_message` frame; the session ending clears it in `leaveSession`; the 15-minute expiry is
  applied on every read against the database's clock, and a sweep in the primary every 15 s
  (`bootstrap/agency.ts`) clears the expired ones, sending the frame and writing the row. The floor
  assist frames go only to a station that can receive them (`floor_assist` in `StationRegistry`'s
  `caps`: a console, or a phone declaring `caps=floor_assist`, as the app does), so a message with no such station is `409 agent_not_live`. Messages are
  kept in `agency_supervisor_messages` and deleted after 90 days by the retention purge
  (`maintenance/retention-purge.ts`, every run). With media workers the sweep's frames reach the
  worker holding the station through the station directory (`cluster/station-directory.ts`'s
  `send`, IPC `station.send`).

  **Live floor Phase 3 (server, break limits and callbacks; LF6, LF7, LF20–LF22).** A break reason
  may carry `limit_minutes` (1–240, `campaign-config.ts`'s `validateBreakReasons`, at the write;
  the built-ins give Tea 15 and Lunch 30, served at read time, so a campaign's saved list is never
  rewritten); the floor row carries the limit of the reason each agent is on
  (`break_limit_minutes`, `breakLimitMinutes` in `packages/domain/src/break-manager.ts`) and the
  station's bootstrap carries every reason's, so the console's long-break risk and the agent's
  countdown read the same number (30 minutes without one). The account's callbacks list,
  `GET /proxy/agency/callbacks` (`api/routes/proxy-agency-callbacks.routes.ts`, its own plugin, SQL
  only), reads the account's active campaigns, then one keyset page of their open callbacks by due
  time (`db/repositories/agency/callbacks.repository.ts`: per campaign a LATERAL on
  `idx_agency_contacts_callbacks`, the 0053 migration's index of the pending contacts that may be
  callbacks), naming the customer, never the number, and whether each owner is live (the CA5
  rule). Measured on 25 active campaigns of 40,000 contacts: 38 ms for the overdue page, 2 ms for
  today's (3.4 s for the overdue page before the index).

## Several processes on one host (`MEDIA_WORKERS`, `ANALYSIS_WORKERS`)

Off by default: with neither set, everything above is one process, exactly as described (apart
from the short-lived child process an Excel upload is converted in, IM8, `agency-xlsx-runner.ts`). Design
and every rule: [`scaling.md`](scaling.md). In short (`apps/server/src/cluster/`):

- **The primary** is the process `index.ts` starts. It keeps the HTTP listener, the public API
  layer, the rate limiter, pacing, the reaper and every leader-only sweep, and the guard's
  self-heal. With `MEDIA_WORKERS=N` it forks N media workers after the startup reap, so no
  worker exists while the reap's "every non-terminal row is dead" premise must hold.
- **A media worker** is a dialer-runtime shard. It owns the sessions with
  `slotFor(sessionId) mod N == slot`: their station sockets, live attempts, wrap-up, breaks and
  soft-phone call, and both legs and the audio relay of their calls. No audio frame crosses a
  process boundary.
- **Upgrades** are routed through the primary's Fastify hooks (the rate limiter charges them
  there) and handed to the owner with the socket handle (`ws-handoff.plugin.ts`). The worker
  completes the handshake (`ws-adopt.ts`, `worker-app.ts`). The station socket goes to its
  session's slot; the carrier's stream and status posts go to the slot written into the URLs
  the worker gave the carrier (`&w=<slot>`, or a path segment on Twilio's stream URL). Plivo's and
  Twilio's answer, status and recording callbacks are forwarded the same way, as IPC requests the
  worker answers (`carrier.plivo_callback`, `carrier.twilio_callback`; the answer XML or TwiML comes
  back with the reply).
- **Dials** go from pacing to the owner over IPC (`IpcDialDispatcher`, `dial.execute`), with a
  leadership grant the worker checks synchronously.
- **Session-owned internal handlers** (`api/core-owners.ts`) are forwarded by `callCore`'s
  injector to the owning worker; every other handler runs in the primary.
- **IPC** is Node's `child_process` channel, with one decoder per message type
  (`ipc-protocol.ts`) and deadline-bound requests (`ipc-channel.ts`). Redis keeps only its old
  roles. A worker's pacing events reach the primary's bus as `pacing.invalidate`; an in-process
  cache entry its write made stale (today the shared campaign stats read, after a
  force-available) reaches the primary as `cache.invalidate` (`cache/cache-invalidation.ts`).
- **A worker that dies** is reaped by slot before it is re-forked (`cluster/primary.ts`
  `reapSlot`): its call slots are released, its attempts are ended `orphaned` with their
  contacts requeued, and its agents are written offline. More than 5 exits of one slot in
  5 minutes makes the primary exit and the container restart.
- **Analysis children** (`ANALYSIS_WORKERS=K`) run only the slot pool, on the shared
  `SKIP LOCKED` queue, each with its own budget. A vendor rate limit in one is relayed by the
  primary to all of them.

## Observability

- **OpenTelemetry SDK** (`apps/server/src/instrumentation.ts`, the first import of `src/index.ts`):
  a NodeSDK that exports traces, metrics and logs over OTLP (http/protobuf, push only) when
  `OTEL_ENABLED=true`, `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_SERVICE_NAME` are all set. Otherwise
  nothing starts and every metric and span is a no-op. Metric views, resource and reader settings
  are in `apps/server/src/utils/otel-sdk-config.ts`. Shutdown flushes it last, capped at 5 s.
- **Logs**: pino (`packages/observability/src/logger.ts`), service name `magick-agency`, PII masking,
  secret-bearing headers redacted. JSON to stdout; with the SDK running, also OTLP through its
  `instrumentation-pino` bridge.
- **No request log.** Fastify's own logger is off (`buildApp`'s `logger` defaults to `false` in
  `apps/server/src/app.ts`, and `src/index.ts` passes `false`), so no line per request is written
  and no request body is ever logged. The error handler (`api/middleware/error-handler.middleware.ts`)
  logs the method and the URL (through `redactUrl`) of an error it handles, never the body, and
  pg spans carry no bound parameter values (`enhancedDatabaseReporting: false`,
  `utils/otel-sdk-config.ts`). A route that carries personal data keeps it in the body for this
  reason (customer history's number, CH6).
- **Metrics and traces**: declared per module area in `packages/observability/src/metrics/`; spans
  via `@Traced` plus the SDK's auto-instrumentations (http, undici, pg, ioredis, …). Credentials in
  URLs (`?token=`, `sig=`, `*verify_token=`, signed-URL keys, media-stream path tokens) are
  redacted on spans as in logs (`apps/server/src/utils/redact-url.ts`).
- **Product analytics**: PostHog (`analytics/posthog.ts`), off unless `POSTHOG_ENABLED`.

## Testing

- **Real infrastructure.** Postgres on 5436 and Redis on 6383 only. Guards in
  `packages/db/test/helpers/test-db.ts` and `apps/server/test/helpers/test-redis.ts` refuse any other
  port, a database not named `magick_agency_test*`, or Redis db 0.
- **Per-worktree databases.** `tooling/test-env.ts` reads an untracked `.test-env.local.json`
  (`{ "dbName": "magick_agency_test_<x>", "redisDb": 5, "workers": 4 }`); integration global setup
  drops and re-migrates that database on every run, so never run two integration runs on one
  database.
- **Parallel integration files.** Before each file, `packages/db/test/helpers/worker-env.ts` makes
  the worker's database afresh from the migrated one (`CREATE DATABASE <db>_w<N> TEMPLATE <db>`,
  `worker-db.ts`, about a quarter of a second) and points worker N at it and at Redis db
  `redisDb + N - 1`, so a file's `truncateAll` and `FLUSHDB` reach only its own targets and no
  file sees the rows, dead pages or statistics another left (a plan test would otherwise depend on
  which files a worker ran first). Up to 4 workers by default (`TEST_WORKERS`); a worktree owns the
  Redis range `redisDb`..`redisDb + workers - 1`, which the server's global setup holds for the run
  and refuses to start on while another client is there. Four workers peak near 100 Postgres
  connections, so the dev compose file and CI run Postgres with `max_connections` 300.
- **Unit vs integration.** `pnpm test` is unit; `pnpm test:integration` runs the server and
  `packages/db` suites, files in parallel, against the real stack. Run from inside the package
  directory.
- **Chaos suites** (`apps/server/test/integration/agency/chaos/`): abandonment counter vs table,
  predicate agreement, attempt-number collision, DNC self-heal loop, lease renewer killed, network
  drop during ring, Redis expired wholesale, restart mid-bridge, roster exactly-once.
- **Load, soak and scenario suites** (`apps/server/test/{unit,integration}/load/`): a full floor
  over real sockets, Postgres and Redis, sized by `LOAD_SCALE` and seeded by `LOAD_SEED`
  (`apps/server/test/helpers/load-scale.ts`). Mocks in `apps/server/test/mocks/`: a scriptable
  VoiceLink carrier (REST with faults, plus a media-WS *client* that dials the server), a
  scriptable Plivo carrier (below), a scriptable Twilio carrier (below) and a simulated
  agent-console fleet, all Node-native on `ws`.
  Open defects are pinned as `it.fails`.
- **Plivo end to end** (`apps/server/test/integration/telephony/`, rest lane): real Postgres and
  Redis, the app listening on loopback, pacing, the bridge and `PlivoAdapter`, the credential
  service with a real sealer over a test keyring, against the mock Plivo carrier
  (`test/mocks/plivo/`: Plivo's REST paths with Basic auth and per-route faults, V3-signed
  callbacks, the answer XML fetched and followed, the μ-law media socket). Plivo's API host is
  fixed, so tests reach the mock through `setPlivoTransportForTests`, which accepts only that
  host; no env or config can point the adapter elsewhere. `plivo-call-e2e.test.ts` covers a full
  call, a cancel while ringing, refused callbacks, both automatic pauses and the rotation grace;
  `plivo-cluster-forwarding.test.ts` the forwarding to a media worker (and, with two, to the one its route hint names).
- **Twilio end to end** (`apps/server/test/integration/telephony/twilio-*.test.ts` and
  `live-listen-twilio-e2e.test.ts`, rest lane; the ring deadline in the wall-clock lane): the same rig against the mock Twilio carrier
  (`test/mocks/twilio/`, written from [`twilio.md`](twilio.md) §2 and Twilio's documents rather than
  from the adapter: REST with Basic auth and faults, signed callbacks retried as their connection
  overrides ask, the answer TwiML followed, the path-token media socket with `connected`, `start`,
  `media` and `stop`, our outbound media checked, a number's App and SIP trunk excluding each other,
  absent or late recording callbacks, an inbound call to a linked number). Twilio's API host is fixed;
  tests reach the mock through `setTwilioTransportForTests`. The suites cover a call on a tenant's
  and on the service's account, the cluster forwarding, the shared dial rate, the retried callbacks
  and the rotation grace, the recovery of a recording whose callback never came, inbound end to end
  and live listening.
- **End to end**: `runtime-e2e.test.ts` (real app, station socket, real bridge, fake carrier,
  through disposition, analysis and completion) and `runtime-boot-order.test.ts`.
- **Contract and guard tests**: route tables enumerated from `onRoute`
  (`apps/server/test/unit/api/*route-table*.test.ts`, the agent-reach tests); config blocks disjoint;
  the bridge seam contract; the VoiceLink, Plivo and Twilio carrier fixtures; the carrier conformance
  test (`carrier-conformance.test.ts`, CR14); branding guards in all three apps and
  `packages/web-ui`; the
  console dev-proxy test; the error-code unions in `packages/contracts/test/` (including
  `TELEPHONY_CREDENTIAL_ERROR_CODES`, held equal to its union by an exhaustiveness guard).
- **Console** tests run in two Vitest projects (`*.timezone.test.ts(x)` and the rest), with TZ and
  locale pinned in `vite.config.ts`.

## CI

`.github/workflows/ci.yml`, on pull requests, pushes to `main` and a weekly schedule. A scope job
runs `tooling/ci-scope.mjs` over the pull request's diff (or the push's) and picks what the rest
run ([`operations.md`](operations.md), "What CI runs"); on a manual run, on the weekly run and on
a pull request labelled `full-ci` it picks everything. Job 1 installs `mpg123` and `sndfile-programs`
(when the server's suite is in scope), then runs `pnpm install --frozen-lockfile`, and `lint`,
`test` and `build` filtered to the packages in scope; `pnpm test:grafana` and `pnpm test:release`
when their inputs change; and the server's repository guards on their own when the server's
suite is not in scope. The integration job runs as four parallel jobs, each against its own
Postgres and Redis 8 service containers mapped to 5436 and 6383: `packages/db` on Postgres 19 and
again on production's major (17), the server suite, and the server's wall-clock lane (the files that wait on real timers, listed in
`apps/server/vitest.config.integration.ts` and selected by `INTEGRATION_LANE`); a lane whose
package is not in scope skips its steps.

`.github/workflows/pr-title.yml` fails a PR whose title is not a Conventional Commit, and
`.github/workflows/release-please.yml` runs release-please on every push to `main`: one release PR
with each component's next version and changelog, and tags plus GitHub Releases once it is merged
(B24; [`operations.md`](operations.md), "Releases and versioning"). `.github/workflows/mobile.yml`
analyses, tests and builds the Flutter app (`apps/mobile`), and on a mobile release
`release-please.yml` calls `.github/workflows/mobile-release.yml`, which attaches a signed staging
APK to that GitHub Release ([`mobile.md`](mobile.md), "The release APK").
