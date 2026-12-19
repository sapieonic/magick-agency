# apps/server

One Fastify process, single replica. Deep detail: `docs/architecture.md` (composition, dialer
runtime, voice engine, analysis), `docs/seams.md` (where files go, the seams), `docs/modules.md`
(every module and its tests). SQL and migration rules: `packages/db/CLAUDE.md`.

## Shape

**Four module areas** (B4), each with exactly one file of each kind. Add to an area only here:

| Kind | Where |
|---|---|
| Config | `src/config/blocks/<area>.ts` (top-level keys must be disjoint: enforced at load and by `test/unit/config/blocks-disjoint.test.ts`; the key table is in `docs/seams.md` §2) |
| Routes | `src/api/<area>.plugin.ts` |
| Background work | `src/bootstrap/<area>.ts` |
| Metrics | `packages/observability/src/metrics/<area>.ts` |

- **platform**: identity (Firebase), tenancy, super-admin auth, RBAC, invites, settings, flags,
  notifications, audit, tenant access (`src/auth`, `src/rbac`, `src/invites`, `src/settings`,
  `src/feature-flags`, `src/notifications`, `src/audit`, `src/tenant-access`).
- **agency** (`src/agency/`): the dialer runtime (pacing engine, dial dispatcher, agent state
  machine, station socket, wrap-up, reaper) and campaign management (roster ingest, dispositions,
  DNC, retries, staffing, stats). The soft phone (manual calls outside pacing) is
  `src/agency/softphone/` (`docs/softphone.md`, rulings SP1–SP7). Live call listening (the
  listener socket, its registry, tokens, access check, row upkeep and revocation) is
  `src/agency/listen/` (`docs/listening.md`, rulings LS1–LS22); its tap is the voice area's
  (`src/core/bridge/listen-tap.ts`, the seam member `openListenTap`).
- **voice** (`src/core/`, `src/telephony/`): the WebRTC bridge (`src/core/webrtc-bridge-manager.ts`,
  `src/core/bridge/`), carrier modules (VoiceLink and Twilio on the service's account or a tenant's own; Plivo on tenants' own
  accounts; B18–B22, `docs/carriers.md`, `docs/twilio.md`) and the credential store, concurrency guards, audio.
- **analysis**: post-call transcription and analysis worker, retention. Every AI request goes
  through the client factory in `src/ai/` (`openai_compatible`, `azure_openai`, `gemini`, `anthropic`).

**Start order** (`src/index.ts`): platform → voice → agency → analysis, then listen. Shutdown
closes HTTP first, halts pacing, runs the drains together (media workers, analysis), then stops the
rest in reverse (`src/cluster/shutdown-order.ts`). Voice starts before agency so the bridge's startup
self-heal finishes before any pacing tick.

**`src/app.ts`** (`buildApp`) registers the app-wide pieces once (CORS when `CORS_ALLOWED_ORIGINS`
is set, rate limiter, error handler and 5xx mask, `@fastify/websocket`, health probes) before the
four plugins. CORS stays ahead of the rate limiter, or its `OPTIONS *` preflight route would be
charged to a bucket (`src/api/middleware/cors.ts`). `buildApp({ ctx: null })`
builds a routing-only app for tests.

**Public API layer → internal handlers (B16).** Public route handlers (auth, tenancy, RBAC,
validation, enrichment) call the dialer's handlers in-process through `callCore`
(`src/api/core-dispatch.ts`) on a private Fastify instance that never listens
(`src/api/core-handlers.ts`).

**Seams** (`src/seams/`, `docs/seams.md` §3): bridge → dialer runtime (the `WebRtcBridgeManager`
member set, pinned by a type-level test), bridge → analysis hooks, super-admin → concurrency
control, super-admin credential routes → carrier credential service, inbound carrier callbacks → the
agency inbound router (`seams/inbound-call-router.ts`), agency → the push senders that ring an away
agent's phone (`seams/push-sender.ts`, Mode B), voice engine / inbound / background work / the join
routes → tenant access (`seams/tenant-access-gate.ts`, docs/tenant-access.md). Change a seam in one commit
with its consumers and its pinning test, never by adapting one side to the other.

**Large route plugins:** the plugin function, its hooks and module note stay in
`src/api/routes/<family>.routes.ts`; the routes go in `src/api/routes/<family>/` as
`register…(app)` functions. Helpers shared by several route files: `src/api/routes/helpers/`.

**The agency repository** lives here, not in `packages/db` (B12): `src/db/repositories/agency.repository.ts`,
a barrel over `src/db/repositories/agency/`. Callers and `vi.mock` use the barrel path.

**Station socket** `/proxy/agency/station/:sessionId`: `client=web|mobile` (liveness, written
to `agency_agent_sessions.client_kind`) and `media=pcm16|alaw8`. An unknown value is refused 1008
before the single-use token is spent (`parseStationUpgradeQuery`). `caps=` (`inbound`, `floor_assist`) is
never refused: unknown values are ignored. A phone takes inbound calls only with `caps=inbound`, kept
on the live socket (`StationRegistry`'s `caps`), never the session row (IQ46,
`docs/inbound.md` §6 "Mobile stations"). Detail: `docs/mobile.md`.

## Rules

- Tenant access (on hold): every tenant-scoped non-GET is refused 423 on a read-only tenant unless
  it is in `src/tenant-access/write-allow-list.ts` (docs/tenant-access.md). A new write route is
  refused by default.
- Enumerate routes from Fastify's `onRoute` hook (`buildApp({ onRoute })`), never by grep.
- Validate ids at the edge: a non-UUID string reaching a `uuid` cast is `22P02`.
- Zod `.refine` runs on a dirty result: guard `BigInt` / `JSON.parse` inside it.
- A new feature flag is declared in `packages/contracts/src/flags.ts` and registered in
  `src/feature-flags/registry.ts`.
- Redis holds leases, station and call tokens; it must not evict (`.env.example`).
- `scripts/build.mjs` bundles `dist/index.js`, `dist/migrate.js`, `dist/create-super-admin.js`, the read-only AN2 report
  `dist/report-service-campaign-caller-ids.js`, the one-off SEC128 key move
  `dist/rewrap-telephony-credentials.js`, the
  one-off CR9 clean-up `dist/cleanup-service-campaign-pinned-caller-ids.js` (`docs/operations.md`) and
  `dist/xlsx-worker.js`, the child process an Excel upload is converted in (IM8,
  `agency-xlsx-runner.ts`). The worker is forked with only `PATH` and its own heap cap; keep its
  imports to the converter (no config, no pool, no logger setup).

## Tests

Run from this directory (dotenv resolves from cwd):

```bash
pnpm vitest run test/unit/agency/pacing-engine.test.ts
pnpm vitest run -c vitest.config.integration.ts test/integration/agency/<file>.test.ts
pnpm vitest run -t "<test name>"
INTEGRATION_LANE=rest pnpm test:integration        # skip the ~2 min wall-clock files
```

- Unit config excludes `test/integration/**`. Integration runs files in parallel, each worker on
  its own Redis db and its own copy of the test database, made afresh before each file
  (`tooling/test-env.ts`; `TEST_WORKERS=1` runs them one at a time).
  `test/setup/integration-global-setup.ts` claims those Redis dbs for the run (refusing while
  another client is on one), then `packages/db/test/helpers/global-setup.ts` drops and re-migrates
  the test DB; `packages/db/test/helpers/worker-env.ts` (the first setup file) copies it for the
  file and points the worker at the copy. A test may not read server-wide state as its own
  (`INFO commandstats`, `pg_stat_activity` without `datname = current_database()`): other workers
  run beside it.
- `INTEGRATION_LANE=wall-clock|rest` splits off the files that wait on real timers (Redis
  TTLs, the mobile liveness grace; listed in `vitest.config.integration.ts`); unset runs everything.
  `pnpm test:integration` runs the wall-clock lane in two parts (`scripts/test-integration.mjs`):
  its files in parallel, then the ones that measure the process itself (the listen load check)
  alone, as CI does; a file named on the command line runs as given.
- **Chaos suites:** `test/integration/agency/chaos/`, run with integration.
- **Load, soak and scenario suites:** `test/{unit,integration}/load/` and `test/unit/scenarios/`.
  `LOAD_SCALE` multiplies their sizes for a deliberate soak; `LOAD_SEED` reproduces a red run
  (`test/helpers/load-scale.ts`). Mocks in `test/mocks/`: scriptable VoiceLink, Plivo and Twilio
  carriers and a simulated station fleet. Plivo's REST host is fixed: tests reach the mock
  through `setPlivoTransportForTests(carrier.fetch)` (Twilio's: `setTwilioTransportForTests`), never a configurable host. Open defects are pinned as `it.fails`: when you fix one, flip it to
  `it` and say so.
- `test/unit/audio/decode.test.ts`, `test/integration/api/inbound-clips-routes.test.ts` and
  `test/integration/api/abandon-clips-routes.test.ts` need
  `mpg123` and `sndfile-programs` installed (CI installs them in the unit job and the server
  integration jobs); they fail rather than skip without them.
- First super-admin (no seeded credentials):
  `SUPER_ADMIN_PASSWORD=… pnpm tsx scripts/create-super-admin.ts --email … --name …`
  (password 12+). Sign-in is in two steps and needs a credential key set (`TELEPHONY_CREDENTIAL_KEYS` or
  `TELEPHONY_CREDENTIAL_KMS_KEY_ID`, SEC53): the first
  sets up an authenticator (docs/security.md §3). `--reset-mfa --email …` clears an admin's
  two-step sign-in (break-glass, SEC46). Integration tests sign in through
  `test/helpers/super-admin-sign-in.ts`; unit route tests sign a session with
  `test/helpers/super-admin-token.ts`.

**Guard tests to keep green:** route tables (`test/unit/api/*route-table*.test.ts`,
`test/unit/agency/proxy-agency-route-table.test.ts`), agent-reach
(`test/unit/api/*-agent-reach.test.ts`), `test/unit/config/blocks-disjoint.test.ts`, the bridge
seam contract (`test/unit/core/webrtc-bridge-seam-contract.test.ts`,
`webrtc-bridge-manager.seams.test.ts`), the VoiceLink carrier fixture
(`test/unit/telephony/voicelink/voicelink-carrier.fixture.test.ts`), the branding guard
(`test/unit/branding/no-parent-brand.test.ts`, scans `src` and `packages/*/src` with comments
stripped).
