# Magick Agency docs: start here

The entry point to the project's documentation: what Magick Agency is, where it stands on one
screen, a map of every doc, and what to read first depending on why you are here. Status claims
are as of 2026-11-17.

## What Magick Agency is

Magick Agency is an outbound power dialer for human agents. Supervisors load campaigns, the dialer
paces calls to the number of available agents, and each answered call is bridged to an agent's
browser over WebRTC and VoiceLink (the service's account or a tenant's own) or a tenant's own Plivo account, with the contact's details
already on screen. It is one
self-contained application: a Fastify server, a Postgres database, Redis, an agent and supervisor
console, and a super-admin console, depending only on vendors (VoiceLink, Firebase Authentication,
Mailjet, S3, Gemini / OpenAI, PostHog).

## Status on one screen

**Done.** Delivery phases 1–9 on the code side: scaffold, contracts and schema, the platform layer
(identity, tenancy, RBAC, invites, settings, super-admin, notifications, audit), the dialer domain
and data, the voice engine, the dialer runtime, call analysis, the public API, the console and the
super-admin console. Manas's 2026-10-09 rulings on the open questions and branding are implemented.
Last full run (2026-10-09): lint clean in 7 packages; server 6412 unit / 1172 integration;
console 4367; super-admin 366; builds OK. Unit re-run 2026-10-10: server 6507, console 4374;
2026-10-11 (brand logo): console 4389, super-admin 374. After the 2026-10-16/17 tidy-up (shared
`packages/web-ui`, migrations 0003 and 0004, split modules, a batch-claim over-claim bug fixed): server 6703
unit + 42 skipped / 1211 integration; db 426 / 469; console 4410; super-admin 421; web-ui 231
(`status.md`). The 2026-10-23 load and scenario suites (a full floor over real sockets, a mock
VoiceLink carrier and agent fleet) fixed 11 defects and pinned 12 more as `it.fails` for decision:
server 6755 unit + 4 expected fail / 1288 integration + 10 expected fail. The 2026-11-02 scaling
work for 400–500 simultaneous calls on one host (phase A: a faster bridge transcoder, the console
on binary A-law, WebSocket and carrier bounds, sized ceilings, a continuous analysis worker,
cheaper pacing) leaves server 7430 unit / 1511 integration + 10 expected fail; phase B (media and
analysis worker processes over IPC) is next. Contact assignment (2026-11-03, behind a flag: supervisors
assign contacts, agents work their own queue, agent retry and outcome overrides, decisions
CA1–CA15) leaves server 7876 unit / 1732 integration + 9 expected fail; console 5136; app 1392. Customer history
(2026-11-06: one number searched across the tenant's campaigns, CH1–CH13, reviewed and fixed the
same day; a search measured at 15 ms median on a 1M-contact tenant) is built on the server, the
console and the app, and the app's Dart side has not run yet.
A dedicated caller ID per agent (2026-11-06, behind the contact-assignment flag: a supervisor gives
a staffed agent one of the campaign's caller IDs and every dial to a contact they own goes out from
it, decisions DN1–DN10) leaves server 8207 unit / 2037 integration + 9 expected fail; db 428 / 573;
console 5434.
Plivo on tenants' own accounts (B18–B22, PL1–PL16: credentials super-admins add, campaigns pinned
to one, number sync, signed callbacks, two automatic pauses) is built through step 4 (2026-11-07)
and tested end to end against a mock Plivo carrier: server 8582 unit / 2075 integration + 9
expected fail; step 5, a real Plivo call, needs a Plivo account. Merged with `main` the same day:
the dedicated caller ID decides over the campaign's dialable numbers (PL13's addendum), and this
branch's migrations are 0019–0021 after `main`'s 0018; server 8837 unit / 2150 + 15 integration
+ 9 expected fail, db 428 / 612, console 5685.
Automatic outcomes for unanswered calls (2026-11-07: a campaign maps no answer, busy, failed,
invalid number and abandoned to one of its outcomes, filed on the call as a label only, OD1–OD8)
is merged over Plivo the same day (its migration is 0022): db unit 428, console 5742.

Reports (2026-11-08: agent performance reviews, campaign and account reports as PDF and Excel,
ad hoc or on a schedule, behind a flag, RP1–RP16) are built through the server, a renderer app that
runs as a Lambda or in process, the console and the infrastructure, reviewed independently twice
and re-run: server 9123 unit / 2278 + 15 integration + 9 expected fail, db 428 / 632, console 5876,
renderer 86 ([`reports.md`](reports.md)). They have not run on AWS or
in CI.

Inbound calls on Plivo numbers, and since 2026-12-03 on Twilio numbers too (2026-11-09: IB1–IB8 decided by Manas, the build's rulings IQ1–IQ24,
the fix pass's decisions IQ25–IQ45; 2026-11-10: IQ46–IQ47, decided) are built through P1 (every call
answered on a linked number, what the caller hears, the Missed list and the inbound callback) and P2
(callers put through to agents on console stations, one process: the queue, sticky routing, the
in-flight clash, voicemail), behind a flag. An independent engineering, product and QA review was
fixed in two rounds (our standard recordings, recording upload, the kill switch, monitoring,
Missed-row follow-up, the inbound summary; [`inbound.md`](inbound.md) §12). P3's mobile app frames
are built too (2026-11-10, reviewed twice): a phone whose station declares `caps=inbound` is offered
callers as a console is, and the agent app takes them on its station and lists the agent's Missed
calls with Call back into the soft phone (not yet run on a phone or a carrier). Not done: P0, the
live Plivo checks (needs a Plivo account; until then the carrier's shapes are the mock's); the rest
of P3 (pickups from break and the soft phone, the media-worker handover, inbound in Insights,
reports and customer history, "press 1 for a callback"); P4 (VoiceLink inbound).

Mode B (2026-11-12, IQ58–IQ74 and N1–N5, defaults pending Manas): an agent who opts in on the app
has their phone rung for an inbound caller while they are away from the app, by an FCM push to a
self-managed Telecom call on Android, and answering it puts the caller through to the app
([`inbound.md`](inbound.md) §6.1, [`mobile.md`](mobile.md) "Ringing while away (Mode B)"). Built on
the server and Android, behind the flag `agency_inbound_ring_enabled`; iOS is designed only. The
Android native code has not been compiled under Gradle, and nothing has run on a phone, FCM or APNs.

One station per agent (2026-11-11, OS1–OS8): an agent is live in one place only, one console
window or the app, across every tenant they belong to (`0035_one_station_per_agent.sql`). A device
that lost its socket can no longer reconnect onto a station the agent moved elsewhere; only the
agent's own "Use it here" / "Use this phone" moves it ([`status.md`](status.md)).

Live call listening (2026-11-16/17, decisions LS1–LS22, every one decided by Manas): supervisors
see an account's calls in progress and listen in silently from the console, through a tap on our
own bridge in the process that owns the call. Built end to end behind the consent flag
`agency_live_listen_enabled` (off by default, turned on per tenant through the enablement checklist
in [`operations.md`](operations.md)): the tap, the listener socket, revocation, the console's Live
calls and listening bar, "Listened to by", the account's Listening history and its CSV, the
consent gate's guard rails, the agent's standing line on the console and the app, and the inbound
notice's monitoring words; load-checked at 6 and 20 listeners on 100 calls, and its reviews fixed
([`listening.md`](listening.md) §10). Not yet run in a real browser,
against a real carrier, on a phone or with its alerts applied.

Live floor (2026-11-18, LF1–LF10 and B28b, defaults pending Manas): the supervisor's Home is
rebuilt as the Live floor: tiles, Needs you now beside the active campaigns, an agent card grid
from one account-wide floor read, promises to pay and "Will pay", who paused a campaign, and a
Callbacks section. Phase 3 (Need help, messages to agents, break limits, giving late callbacks to
free agents) is built (2026-11-19, LF4–LF7 decided, its defaults pending Manas), with its follow-ups
LF39 (Need help on every soft phone screen, a message vibration in the app, Need help and message
telemetry) decided and built on 2026-11-24; Phase 4 (Join call, whisper) is a Coming soon control
([`status.md`](status.md)).

Archived campaigns (2026-11-21, AR1–AR7, defaults pending Manas): a draft or stopped campaign can
be archived off the Campaigns page onto its own Archived campaigns screen and restored; archiving
is a flag beside the status, so nothing that reads the status changes ([`status.md`](status.md)).

Tenant access, phase 1 (2026-12-13, rulings TA1–TA51): a super admin can put an organisation's
account on hold from the super-admin console. Its people can still sign in, read and finish what
is in progress, but every other write is refused (423, by a fixed allow-list), no call starts,
running campaigns pause, inbound callers are told the service is not available, background work
stops, and nothing resumes by itself on restore. Built and reviewed on the server, the super-admin
console, the console and the agent app. The notice level, a scheduled freeze, feature
entitlements and an IP allow-list (phases 2–4) are not built ([`tenant-access.md`](tenant-access.md)).

Palettes (2026-12-19, B29): every colour both web consoles and the agent app paint comes from one
palette; Newsprint (black ink, white paper, one Klein blue, lime for live) is the default, Classic
the old look kept for rollback. The app's colours are generated from the same files, guards refuse
a colour literal in any of the four, and Live floor shows a ringing call as Call coming (LF42).
Nothing has run on a real phone ([`theming.md`](theming.md), [`status.md`](status.md)).

**Not done.** The launch (importing existing tenants and data, the DNC rollback mirror, dashboards).
Agency's alert rules and dashboard are written (`grafana/`) but not applied to Grafana yet. The production image and compose file exist (`docker/`)
but have not been verified end to end on a real host. `aws/terraform` provisions the S3 bucket and
IAM user per environment and, optionally, the VM with its security group and Elastic IP, applied
by hand from any machine with AWS access (its state, and the Grafana module's, is in an S3 bucket
that `aws/state` makes); a staging VM exists (`status.md`, next steps). Nothing has run against a real carrier, a real Firebase sign-in or
production data.

**Needs Manas.** Ratify the launch defaults and Q3; `supervisor_hold`; shutdown grace (45 s,
now in the production compose file) and the 5 s wait for in-flight pacing ticks; the tidy-up
defaults (including the `en-IN` display locale) and the 25 vs 20 rate floors; B15 roster supersede; vendor setup; the gated checks (real
VoiceLink call, real recording analysed, Playwright happy path, parity check, dark pilot); launch
decisions. Archived campaigns: AR1–AR7. For inbound: a Plivo account for P0, the fix pass's defaults (IQ25–IQ45), a listening
and licence sign-off of the standard recordings, and the voicemail and call retention for a UK
pilot.

Details and next steps: [`status.md`](status.md).

## Map

| Doc | What it holds |
|---|---|
| [`status.md`](status.md) | Where it is: phase table with evidence, what is not built, open decisions and owners, deployment invariants, pre-deploy checklist, next steps |
| [`intent-and-plan.md`](intent-and-plan.md) | What it is for, the settled product decisions, why it is built this way, the delivery phases, invariants, out of scope |
| [`architecture.md`](architecture.md) | How it is built: packages, server composition and start/stop order, the public API layer and internal handler instance, identity, dialer runtime, voice engine, analysis, DNC, audit, UIs, observability, tests, CI |
| [`modules.md`](modules.md) | Every module and file group, what it does, and which test files cover it |
| [`decisions.md`](decisions.md) | Every decision by ID: settled S1–S8, launch decisions, build decisions B1–B29, rulings Q1–Q9 and later rulings (inbound's are IB1–IB8, IQ1–IQ74 and Mode B's N1–N5; live call listening's LS1–LS22; tenant access's TA1–TA51, indexed there and in full in `tenant-access.md`), still open with owner |
| [`seams.md`](seams.md) | Where files go, module-area files and config keys, the cross-module seams, shared infrastructure |
| [`mobile.md`](mobile.md) | The agent mobile app (`apps/mobile`, Flutter): V1 scope, the foreground rule and `device_away`, how it talks to the server and the station socket (`client=mobile`, `media=alaw8`, `caps=inbound`), the soft phone, Missed calls and inbound calls on the phone, ringing the phone while away (Mode B: the Android native ring, the ring channel, the iOS design), the app's structure, builds and releases, what is not verified |
| [`theming.md`](theming.md) | Palettes and the colour token contract for both web UIs and the agent app (`packages/web-ui/src/theme/`): Newsprint (the default) and Classic, what stays outside them (report PDFs, the mail accent, the app's native screens), the guards, adding a palette and changing or rolling back the default, how a brand pack overrides one, the app's colours generated from them (§7), what is open (B29) |
| [`softphone.md`](softphone.md) | The soft phone: manual calls outside pacing, the campaign tag, roster settlement, DNC and hours overrides, the switch from a campaign; Manas's rulings SP1–SP7 |
| [`campaign-templates.md`](campaign-templates.md) | Campaign templates (designed 2026-11-21, rulings locked 2026-11-22, behind `agency_campaign_templates_enabled`): named templates at the organisation and at each account, New campaign filled in from the default chain section by section, each campaign keeping its own copy, the soft phone's outcomes following the account's default template; rulings CT1–CT23, the sections, the data model, the routes, the console, the build plan and its status |
| [`customer-history.md`](customer-history.md) | Customer history: one phone number searched across the tenant's campaigns and the soft phone, and the calls the number made to us (inbound calls, CL39–CL42); decisions CH1–CH14, the number rule shared by console, server and app, the API (the number only in `POST` bodies, a short-lived search id), the summary and the timeline, visibility, audit and rate limit, the v2 key-column design |
| [`call-log.md`](call-log.md) | One call log per campaign (approved 2026-11-22; all six phases built; what waits for Manas and what was left out in its §9): a call's type (Dialler, Soft phone, Inbound) and campaign as columns of one combined list; the campaign Call log with type chips, To follow up and its JSON route; inbound calls filed under a campaign, how each filter reads on each type, a missed call and its call back, the inbound Call page; the account's setting "Every call must belong to a campaign" (where it lives, what it enforces and where, an inbound route's campaign for unknown callers, Do Not Call from a call that is only filed, the catch-all campaign rule, Settings › Calls); a campaign's Calls by type on Insights and the campaign report (the inbound figures, outcomes by type, "Outbound connect rate", one row one call one type); the agent's My calls as one list and the account's All calls (one read at three scopes, numbers masked by the server on My calls, To follow up, "No campaign" and "Before the rule"); inbound calls in customer history (which calls are rows, who sees what); where the work stands; decisions CL1–CL42 |
| [`reports.md`](reports.md) | Reports: agent performance reviews, campaign and account reports as PDF and Excel, ad hoc or on a schedule; decisions RP1–RP16, the contracts and datasets (every figure the screens' own), the pipeline (assembler, SQS or in-process renderer, the signed callback, the tick), who may run what, config, S3 keys |
| [`tenant-access.md`](tenant-access.md) | Tenant access (phase 1 built and reviewed 2026-12-13; phases 2–4 not built): a super admin puts an organisation's account on hold (read-only): its users can read and finish what is in progress but not change anything, no call starts, running campaigns pause and nothing resumes by itself; rulings TA1–TA51, the `tenant_access` table, the wire (the session's `access`, the `x-tenant-access` header, the station frame, the 423), how a change reaches every process, how to add a level, the five gates (the request gate and its allow-list, auto-pause and the bottom guard, inbound, background, the apps), the super-admin Access tab, the console and the agent app, the tests, what is not built yet |
| [`integrations.md`](integrations.md) | Integrations (2026-11-28; phase 1 built behind `agency_automations_enabled`, not yet run against a real MagickVoice account): an account admin links the account to MagickVoice with an integration key, checked with MagickVoice's public v1 API and sealed; the link's table, re-check, Replace key (same integration only), Disconnect, the transport port with its fetch and fake transports, Settings › Integrations, config and flag; rulings MV1–MV19; then the automations built on the link: a campaign's automation rules, their run log and outbox and the worker that sends from it, its backoff and retention, the rules and the flag; rulings MV20–MV41 |
| [`carriers.md`](carriers.md) | Carriers (2026-11-25): the carrier catalogue and its account modes (the service's own account from env, tenants' own accounts, or both), VoiceLink on a tenant's own account, numbers added by hand and pinned to a credential, the conformance test, decisions CR1–CR15 (CR6, CR10 and CR11 amended by Twilio's TW16, TW3 and TW19) and what adding a carrier means |
| [`twilio.md`](twilio.md) | Twilio, the third carrier (2026-12-03; TW-A to TW-G built against the mock carrier, not yet run on a real Twilio account, which the staging check (TW30) must do before `TWILIO_WEBHOOK_BASE_URL` is set in production; TW-H, BYOC trunks, not built): on the service's own account (optional) and tenants' own, outbound and inbound; the catalogue entry, the credential, placing and ending a call, media with the token in the path, callbacks and signatures, recordings on the API host with the path bound, numbers, inbound through a TwiML App; rulings TW1–TW33 (default, pending Manas), the build plan as built and the questions for Manas |
| [`gossip.md`](gossip.md) | GosSIP, our own SIP edge, as a carrier for outbound calls by human agents (design 2026-12-30, built, off by default, never yet run on a real carrier): the service's own account only, trunks entered by a super admin, sealed passwords, keeping the edge equal to the database, what it cannot do, predictive dialling on it (§7a), a dial's answers, signed callbacks and media upgrades, a dropped media socket; rulings GS1–GS15 (default, pending Manas) |
| [`inbound.md`](inbound.md) | Inbound calls (2026-11-09; P1 and P2 built and reviewed, P3's mobile app frames built 2026-11-10, Mode B (ringing an away agent's phone) built on the server and Android 2026-11-12, P0's live Plivo checks open, the rest of P3 and P4 not built): answering customers who ring back on Plivo numbers linked to inbound, the sticky agent and its fallbacks, the queue and pacing priority, off hours, follow-ups (Missed inbound list, inbound callbacks), mobile stations, ringing an away phone (§6.1), who configures what, decisions IB1–IB8 (the build's rulings, the fix pass's, the mobile app's, the pilot's and Mode B's, IQ1–IQ74 and N1–N5, are in `decisions.md`), the phased build plan and its status |
| [`listening.md`](listening.md) | Live call listening (2026-11-16/17; all six phases built, the load check run, its reviews fixed, every decision ratified; not yet run in a real browser, on a real carrier or a phone): supervisors see an account's calls in progress and listen in silently from the console; decisions LS1–LS22, the architecture (a tap on our own bridge in the process that owns the call), the listener socket's wire format and close codes, the session lifecycle, revocation, the tap's error handling, the session table and its retention, permission, flags, config, metrics and alerts, the console and the agent's line, the phase status and what is not verified, the Listening history and the consent gate's guard rails (§12) |
| [`agent-station.md`](agent-station.md) | The agent station redesign (2026-11-20; phases 0 to 2 built and reviewed; not yet run on a real phone, carrier or with real agents): one state per screen with a coloured band, picture tiles and one main button, on the console and the app; rulings AS1–AS20 (AS19, 2026-11-21: supervisors choose up to 4 facts for the customer card, with its review rulings R1–R13 and S1–S16; AS20, 2026-11-24: More details, every other column under the card), the build plan by stream and its status. The design spec, the backend plan and the mock-ups are in [`agent-station/`](agent-station/) |
| [`compare-agents.md`](compare-agents.md) | Compare agents (designed and phase 1 built 2026-11-21, behind `agency_compare_enabled`): up to three agents of one campaign side by side against the campaign's agents, metrics chosen through lenses and outcome sets the supervisor picks, findings that name an agent only when chance cannot explain the gap; rulings CP1–CP18, the metric catalog, the findings rules, where the read runs and its guards, the contract, the build plan |
| [`team-performance.md`](team-performance.md) | Team performance (designed and built 2026-11-27, behind `agency_team_performance_enabled`): Reports' first tab for supervisors, how the whole team did over a period on one campaign or all of them (five tiles, the main outcome per working day, what happened on the calls, one row per agent with the ones worth a look marked), on Compare agents' definitions; rulings TP1–TP20, the read and its guards, its measured cost (a month of All campaigns at the budget: the live read kept for now, daily pre-processing to follow) |
| [`talking-style.md`](talking-style.md) | Talking style coaching (designed 2026-12-01, decisions of 2026-12-02 in §0; server built 2026-12-02, behind `agency_talking_style_enabled`, per tenant only): two agents of one campaign compared on the result the supervisor chooses, how each talks on calls (a checklist read with the analysis, cited line by line), which habits go with the result, pointers with the agent's own calls as evidence, "Not right?", coaching plans; supervisors only in this release (D1); rulings TS1–TS34, the server as built in §10.9 |
| [`predictive.md`](predictive.md) | Predictive dialling (designed 2026-12-04, decisions of 2026-12-06; phase 1 of 3 built, its go/no-go and rulings PR1–PR14 with Manas): power or predictive chosen per campaign behind a flag, the no-agent action (static audio now, a MagickVoice AI agent and a reserve agent's phone later), Plivo only through carrier capabilities, shared lists only, single process only, answering-machine detection as an option; decisions PD1–PD12, choosing the mode in New campaign, the extension points, the settings, the build plan; phase 1 as built (the live estimates and their gauges, the brake, the simulator), the go/no-go's method and results, rulings PR1–PR14 |
| [`insights.md`](insights.md) | The campaign's analytic tabs (Overview, Calls, Agents, Callbacks, Health): decisions IN1–IN13, the shape (as-of-now reads, the 15-minute rollup recomputed from attempts, pacing history per minute), the API routes and their guards, the drill-downs whose list totals equal the numbers, costs at 1M |
| [`scaling.md`](scaling.md) | Several processes on one host (`MEDIA_WORKERS`, `ANALYSIS_WORKERS`; built 2026-11-02, off by default): a primary that accepts every request and hands WebSocket upgrades to media workers over `child_process` IPC, analysis worker processes, the call's life across processes, the IPC protocol, failure and shutdown, config, tests, build plan, and where the build departed from the design |
| [`e2e.md`](e2e.md) | The golden end-to-end suite (`apps/e2e`, on demand only: `pnpm e2e` or the manual E2E workflow): Playwright over the real server and built UIs with the carrier, sign-in, mail, S3 and AI simulated and no service code changed; the simulated customer's personas, seeding, what the specs cover and what they do not, how to add a spec |
| [`operations.md`](operations.md) | Config essentials and defaults, deployment invariants, shutdown, migrations, recordings, TLS, proxy count, releases and per-component versioning |
| [`../DEPLOYMENT.md`](../DEPLOYMENT.md) | Deploying to the cloud step by step: VM, Supabase Postgres, S3, DNS and TLS for your domain, vendor wiring, verification, day-2 work, troubleshooting |
| [`../REPORTS_SETUP.md`](../REPORTS_SETUP.md) | Setting reports up for the first time, on a development machine (the in-process renderer) and in a deployment (the Lambda, the queue, the server's settings, the flag), with the first report and what to check when it fails |
| [`../db-hygiene.md`](../db-hygiene.md) | Keeping the production Postgres safe and measurable: building indexes before a deploy, point-in-time recovery and restore drills, the statistics and logs to turn on, the pool's session timeouts and the order to enable them, migration locking practice |
| [`../README.md`](../README.md) | Dev setup: prerequisites, infra, env, migration, first super-admin, running everything |
| [`../CLAUDE.md`](../CLAUDE.md) | Rules for agents working in this repo; each app and package has its own `CLAUDE.md` with its area's rules |
| `../packages/db/BASELINE.md` | The baseline schema inventory |
| `../packages/contracts/src/api/agency/CONTRACT-DIFF.md` | Where the dialer contract and the console wire types differ |

## Reading order

**A new engineer:** this page → [`intent-and-plan.md`](intent-and-plan.md) →
[`architecture.md`](architecture.md) → the root [`README.md`](../README.md) to get it running →
[`seams.md`](seams.md) before moving files or adding config → [`modules.md`](modules.md) to find a
module and its tests → [`decisions.md`](decisions.md) when a comment cites an ID.

**A reviewer:** [`status.md`](status.md) → [`decisions.md`](decisions.md) (especially B7, B8, B15,
B16, Q1, Q6, Q8, Q9) → [`architecture.md`](architecture.md) → [`modules.md`](modules.md) for the
files under review.

**Whoever runs the launch:** [`status.md`](status.md) (not built, invariants, checklist) →
[`operations.md`](operations.md) → [`../DEPLOYMENT.md`](../DEPLOYMENT.md) → phase 10 in [`intent-and-plan.md`](intent-and-plan.md) →
[`decisions.md`](decisions.md) §2 and §5 (launch decisions still open; Q4 maps imported `api_key`
audit rows to `system`).
