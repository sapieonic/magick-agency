# CLAUDE.md

Guidance for Claude Code in this repo. This file holds only what applies everywhere. Each app and
package has its own `CLAUDE.md` with its rules, commands and gotchas; Claude Code loads it when
you work in that directory, so do not copy area detail up here.

Magick Agency: an outbound power dialer for human agents, as one self-contained application.
Start with `docs/README.md` (status, doc map, reading order). Docs and comments describe this repo
only; never cite another system, repo or external design doc. Two exceptions (B17, amended
2026-11-28 and 2026-12-31): MagickVoice may be named as the integration and dependency it is, with its SDK
`@magickvoice/sdk` and its public v1 API (`docs/integrations.md`), and GosSIP as
the dependency it is, with its SDK `@magick-comms/gossip-sdk` (`docs/gossip.md`); never cite their
repositories, their docs or their paths.

| Doc | Read it when |
|---|---|
| `docs/status.md` | you need where things stand, open decisions |
| `docs/architecture.md` | you need how the pieces fit |
| `docs/modules.md` | you are looking for a module and the tests that cover it |
| `docs/decisions.md` | a comment cites an ID (B16, Q6, SP3, ...) |
| `docs/seams.md` | you move a file, add config, a route plugin, a bootstrap or touch a seam |
| `docs/softphone.md`, `docs/mobile.md` | you work on the soft phone or the agent app |
| `docs/theming.md` | you change a colour, a token or the look of either web UI or the agent app: palettes, the token contract (`packages/web-ui/src/theme/`), Newsprint and Classic, how a brand pack overrides a palette, adding a palette, the app's generated colours (§7), and the hand-kept copies outside them (the mail accent, the app's native screens) (B29) |
| `docs/insights.md` | you work on the campaign Insights tab, its rollup or the pacing history |
| `docs/compare-agents.md` | you work on the Compare agents tab of Reports (lenses, the metric catalog, the findings rules, its read) |
| `docs/team-performance.md` | you work on the Team performance tab of Reports (the team's tiles, the per-day chart, the outcome bars, one row per agent; rulings TP1–TP21, its read and its measured cost) |
| `docs/talking-style.md` | you work on talking style coaching: the Coaching tab of Reports (two agents of a campaign, the verdict, the facets, the links, the pointers), a call's talking style reading (the enqueue gate, the spread daily cap, the checklist on the analysis request, the runner's write), "Not right?", coaching plans, Settings › Talking style; decisions D1–D15 (§0) win, rulings TS1–TS34 |
| `docs/predictive.md` | you work on predictive dialling: a campaign's dialling mode (power or predictive), the pacing strategy and the brake, the no-agent action, the carrier capabilities it needs, choosing the mode in New campaign, the live estimates and their gauges, the simulator and the go/no-go script; decisions PD1–PD12, the three build phases (§6), phase 1 as built (§8), its go/no-go (§9), phase 2 as built (§11), phase 3 as built and the two proposals pending Manas (§13), rulings PR1–PR62 (§10, §12, §14), the decision brief for Manas (§15) |
| `docs/campaign-templates.md` | you work on campaign templates (organisation and account templates, New campaign's fill-in, the soft phone's outcomes when it follows a template); rulings CT1–CT23 |
| `docs/customer-history.md` | you work on the customer-history search (one number across campaigns), the inbound calls in it included |
| `docs/call-log.md` | you work on a list of calls (the campaign Call log, My calls, All calls), a call's type or campaign, a campaign's figures by call type (Calls by type, the inbound figures, "Outbound connect rate") or the "Every call must belong to a campaign" setting, Export with fields (the call analysis and call details added to the campaign call export, §10), or retrying a call's summary (one call or a list's failed ones, supervisors only, §11): the model, phases P1–P6 and their status (all built; §9 says what waits for Manas), rulings CL1–CL60 |
| `docs/integrations.md` | you work on the account's link to MagickVoice (Settings › Integrations, the sealed key, the transport port and its fetch and fake transports, `agency_automations_enabled`; rulings MV1–MV19) or the automations built on it (the rules, their run log and outbox, the worker; rulings MV20–MV41) |
| `docs/tenant-access.md` | you work on a tenant's access level (a super-admin's hold: read-only, its message, the request gate and its allow-list, auto-pause, the bottom guard); rulings TA1–TA51 |
| `docs/security.md` | you work on a security control from the 2026-12-19 audit (DNC override, calling-hours ceiling, destination limits, offboarding, session age, super-admin MFA, security headers, recordings access, upload limits, retention and erasure, audit durability, IAM, KMS); the findings F1–F35 and rulings SEC1–SEC159 |
| `docs/carriers.md` | you add or change a carrier, or touch which carrier account a campaign, number or call is on (service account vs a tenant's own; rulings CR1–CR15) |
| `docs/twilio.md` | you work on Twilio as a carrier (the service's account and tenants' own, outbound and inbound, the path-token stream, its callbacks, signatures and recordings); rulings TW1–TW33, the build plan as built, the staging check (TW30) that gates setting `TWILIO_WEBHOOK_BASE_URL` in production |
| `docs/gossip.md` | you work on GosSIP as a carrier (its trunks and their sealed passwords, the trunk sync, the dial, its signed callbacks and media upgrades, a dropped media socket, predictive dialling on it); rulings GS1–GS15 |
| `docs/inbound.md` | you work on inbound calls (Plivo and Twilio callbacks to agency numbers, sticky agent, queue, follow-ups); §12 is the build plan and status |
| `docs/listening.md` | you work on live call listening (the live calls list, the listener tap and socket, listen sessions) |
| `docs/agent-station.md` | you work on the agent station (console or app) or its data: the redesign's rulings AS1–AS22 (AS19: the card's chosen facts, with its review rulings R1–R13 and S1–S16; AS20: More details, the row's other columns under the card), the build plan and status; spec, backend plan and mock-ups in `docs/agent-station/` |
| `docs/campaign-setup.md` | you work on New campaign or a campaign's Settings (the four setup steps, their shared parts, How to dial, rulings CS1–CS49) |
| `docs/reports.md` | you work on report exports (agent, campaign, account PDFs and workbooks, subscriptions, the renderer) |
| `REPORTS_SETUP.md` | you set reports up for the first time, on a dev machine or in a deployment (the renderer, the Lambda, the flag) |
| `db-hygiene.md` | you touch the pg pool's session settings, write a migration on a large table, or run database maintenance (backups, statistics, timeouts) |
| `docs/e2e.md` | you run or add to the golden end-to-end suite (`apps/e2e`: Playwright, simulated carrier and vendors, on demand only), or a change alters a flow its specs drive |
| `docs/operations.md`, `DEPLOYMENT.md` | you run, release or deploy it |

## Layout

```
apps/server/         one Fastify process, single replica: platform, agency, voice, analysis
apps/console/        Vite + React: agent station, soft phone, supervisor, team, invites, settings
apps/super-admin/    Vite + React: tenants, users, numbers, limits, credentials, flags, usage
apps/report-renderer/ report PDFs and workbooks from a dataset; runs as a Lambda or in the server (RP15)
apps/mobile/         Flutter agent app (Android + iOS); not a pnpm package
apps/e2e/            golden end-to-end suite: Playwright + a simulated carrier and vendors; on demand only
packages/contracts/  wire contract shared by server, UIs and (through fixtures) the mobile app
packages/domain/     pure dialer rules: leaf modules, no imports beyond contracts and other leaves
packages/db/         pg pool, shared repositories and models, the migrations
packages/observability/  logger, OTel tracing, metric declarations per module area
packages/web-ui/     components, hooks and helpers shared by both web UIs (B23)
grafana/             alert rules + dashboard (Terraform, own state key in the S3 state bucket; grafana/README.md)
aws/                 S3 bucket, IAM user, optional VM per environment; aws/state the Terraform state bucket (aws/README.md)
tooling/             test-env resolver, release-please guard, contract-literal extractor, palette generator (the app's colours)
```

## Rules that are not negotiable

- **Test counts are evidence.** A run without printed counts is not a run. Never
  `--reporter=basic` (Vitest 4: runs nothing, exits 0). Run a package's tests from inside its
  directory (dotenv resolves from cwd). Record counts only from a green run; a run with failures
  is reported as its failures, not as a count. Counts go in the PR description, never in the docs:
  a shared log in `docs/status.md` that every PR appended to made every PR conflict.
- **Real Postgres for repository and SQL tests.** A mocked pool hides SQL drift.
- **Ports:** Postgres 5436, Redis 6383 (db 0 dev, dbs 1-4 test, db 15 e2e), server 3021, console 5175,
  super-admin 5176; the e2e stack 3031 / 5185 / 5186 and its simulator 3041. Never 5432/5433/5434/6379/6380/6381 (other local stacks use them).
- **Never two integration runs on one database.** Integration global setup drops and re-migrates
  it; files run in parallel, worker N on Redis db `redisDb + N - 1` and on its own copy of the
  database (`<db>_w<N>`), made afresh from it before each file, so no file sees what another
  left. Up to 4 workers (`TEST_WORKERS`; 1 runs files one at a time). Each other git worktree
  sets an untracked `.test-env.local.json` at the repo root with a database and a Redis range of
  its own, `workers` included (`{ "dbName": "magick_agency_test_<x>", "redisDb": 5, "workers": 4 }`
  owns dbs 5-8; a name may not end in `_w<N>`), or worktrees truncate each other's rows. The
  server's integration run holds its Redis dbs and refuses to start while another client is on
  one of them.
  Guards refuse any other port, a DB not named `magick_agency_test*`, or Redis db 0
  (`tooling/test-env.ts`). Parallel agents that run integration tests each work in their own git
  worktree with its own `.test-env.local.json`; agents sharing one worktree run integration one at
  a time.
- **Verify the server's integration the way CI does:** `INTEGRATION_LANE=rest` and
  `INTEGRATION_LANE=wall-clock` as separate runs. The unsplit run is not what CI checks
  (`cluster/mobile-stations.test.ts` fails in it and passes in its lane).
- **Shared files change deliberately**, with their consumers and tests in the same commit:
  `packages/contracts`, `packages/db/migrations`, `apps/server/src/seams/**`,
  `apps/server/src/{app.ts,app-context.ts,index.ts}`,
  `apps/server/src/config/{index,load,schema,env}.ts`, `apps/server/src/config/blocks/base.ts`,
  root config, CI (`.github/workflows/`) and the release-please config. For `packages/contracts`
  the consumers include the hand-written Dart wire types in `apps/mobile/packages/agency_wire`:
  run its `dart test` before committing a contract change. Never edit or renumber an applied
  migration; add a new one.
- **Tenant access (on hold):** every tenant-scoped non-GET is refused 423 on a read-only tenant
  unless it is in `apps/server/src/tenant-access/write-allow-list.ts` (docs/tenant-access.md). A
  new write route is refused by default.
- **Mutation-check guard tests.** When a test is claimed to guard something, break the code, watch
  it go red, restore. Commit before mutating, so restoring with `git checkout` cannot lose work.
- **Releases are release-please's** (B24, `docs/operations.md` "Releases and versioning"). PR
  titles are Conventional Commits (`feat(console): …`, `fix(server)!: …`); they become the squash
  commit that picks each component's next version. Never hand-edit a `package.json` `version`, the
  mobile `pubspec.yaml` `version:`, a `CHANGELOG.md` or `.release-please-manifest.json`. A new
  workspace package gets a component in `release-please-config.json` and a manifest entry in the
  same commit (`pnpm test:release`).
- **Scoped git:** `git add <paths>` only; no `git add -A`, no `git stash`. Nothing is pushed
  without Manas; a request from Manas to push or to open a PR is that go-ahead.
- **User-facing copy is simple Indian English with British spelling** (cancelled, dialled,
  redialled; "20 Nov", "3:00 PM"; ₹1,25,000 on amounts typed as money, but no ₹ on a promised
  amount, PT5), in every app and in server messages (AS15). Wire codes and identifiers are never
  respelled (`canceled`, `redialed`).

## Commands

pnpm 10 workspace, Node 24 (`.nvmrc`). Full first-run setup is in `README.md`.

```bash
pnpm install
pnpm infra:up                 # Postgres 5436 + Redis 6383 (docker/docker-compose.dev.yml)
cp apps/server/.env.example apps/server/.env
pnpm migrate:up               # DATABASE_URL from your shell
pnpm --filter @magick-agency/server dev        # :3021 (tsx watch)
pnpm --filter @magick-agency/console dev       # :5175, proxies the API to :3021
pnpm --filter @magick-agency/super-admin dev   # :5176

pnpm lint                # tsc --noEmit over src AND test, every package
pnpm test                # unit, all packages
pnpm test:integration    # real Postgres/Redis (needs infra:up); packages one after another, files in parallel
pnpm build
pnpm test:grafana        # alert rules + dashboard vs metric declarations
pnpm test:release        # release-please config vs workspace packages, the mobile app and versions
pnpm test:tooling        # CI scope rules vs what each package's suites read
pnpm e2e                 # golden end-to-end suite, whole stack simulated (on demand; docs/e2e.md)

docker build -f docker/Dockerfile -t magick-agency-server .     # production server image
docker build -f docker/web.Dockerfile -t magick-agency-web .     # nginx + both web UIs
```

The mobile app builds with Flutter, not pnpm: see `apps/mobile/CLAUDE.md`.

CI: `.github/workflows/ci.yml` (lint, unit, grafana, release guard, build; integration as four
parallel jobs: db, db on production's Postgres major, server, server wall-clock), `mobile.yml` (on `apps/mobile`,
`packages/contracts`, the literal extractor and the domain rules the Dart port mirrors: the number rule and the AS19 fact rules), `pr-title.yml`, `release-please.yml`.
On a mobile release, `release-please.yml` calls `mobile-release.yml`: a signed staging APK on the
GitHub Release (`docs/mobile.md` "The release APK").
On a pull request and on a push to `main`, `ci.yml` and `mobile.yml` run only what the diff reaches (`tooling/ci-scope.mjs`, `pnpm test:tooling`;
`docs/operations.md` "What CI runs"); the `full-ci` label, a manual run and the weekly scheduled run run everything. A test that reads files
outside its package needs a `READ_BY` rule or a server repository guard in `ci-scope.mjs`;
`test:tooling` fails on the reads it can see (`../` paths, `join`/`resolve` with `'..'`), not on
paths built with `dirname`.

The repo's `.mcp.json` adds the Grafana Cloud MCP server (stack `sapieonic`) for live metrics,
logs and alerts.
