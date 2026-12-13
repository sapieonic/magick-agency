# Tenant access

A super admin can put an organisation's account **on hold**. While it is on hold the
organisation's people can still sign in, read everything and finish what is already in progress,
but they cannot change anything, no new call starts, the running campaigns pause, and nothing
resumes by itself when access is restored. Planned 2026-12 ("Tenant access controls, phase 1"); the
lead's rulings on the plan are binding. This doc holds the rulings TA1–TA18, the storage, the wire
and how a change reaches every process. Later work packages add their own parts: the allow-list
and the denied routes (the request gate), inbound and background, and the three UIs.

In the code and on the wire the level is `read_only`; people are told the account is "on hold".

## 1. What it does

- A super admin opens a tenant in the super-admin console, previews what a hold would touch
  (running campaigns, calls in progress, agents online, numbers that take inbound calls) and puts
  the account on hold with a reason and a message. An agent message (optional; else the standard
  line) and an internal note (super admins only) go with it.
- From that moment every process refuses the tenant's writes (423), places no new call for it,
  answers its inbound callers with the closed message, and runs none of its background work.
  Calls already in progress are never cut. Every running campaign is paused with the reason
  `account_on_hold`.
- The super admin can change the hold's text while it is on hold (its `since` is kept) or restore
  the account. Restore resumes nothing: a supervisor resumes each campaign.

## 2. Rulings

Every ruling is decided: the plan was accepted as written by the lead, D1 (423), D2 (the invite
claim refused), D3 (Need help and supervisor messages allowed), R4 (both audit logs, the internal
note only in the super admin's), R5 (queued automations cancelled) and R6 (report periods skipped,
no catch-up) included.

| ID | Topic | Rule | Status |
|---|---|---|---|
| TA1 | Storage | One row per tenant in `tenant_access`. No row means `active`. `tenants.status` is never used for this; `suspended` stays a separate thing | **Decided** |
| TA2 | Levels | The wire vocabulary is `active \| read_only` (`TENANT_ACCESS_LEVELS`). The table stores only non-active levels, so its CHECK is `read_only` only. `notice` and `locked` are reserved names, added later to the list and the CHECK; every switch over the level stays exhaustive so the compiler finds them (§6) | **Decided** |
| TA3 | Read-only allows | Sign in; every GET; the read-type POSTs and exports on the allow-list; finishing calls in progress (hang up, wrap-up, outcome, notes, DNC, an inbound call's campaign); leave, break, cancel a queued break, return from the soft phone, Need help, a supervisor's message to an agent; pause or stop a campaign; one's own notification preferences and push-device registration. Password changes are Firebase's, on the client | **Decided** |
| TA4 | Read-only refuses | Every other non-GET tenant-scoped request, default-deny, by a fixed allow-list (the request gate's part of this doc) | **Decided** |
| TA5 | Refusal | HTTP 423 `{ error: 'Locked', code: 'tenant_read_only', message: TENANT_ACCESS_REFUSAL_MESSAGE }` (`TenantAccessRefusalBody`). The body never carries the super admin's message | **Decided** (D1) |
| TA6 | No outbound dial | Three layers: the request gate refuses the request; the pacing reconciler pauses and drops the campaign; the bottom guard in `placeOutboundLeg` refuses the leg (reason `tenant_read_only`). Calls in progress are never cut | **Decided** |
| TA7 | Pause on hold | On the switch to read-only every `running` campaign of the tenant is paused with `pause_reason = 'account_on_hold'`. A `stopping` campaign drains as normal. Restore never resumes anything | **Decided** |
| TA8 | Resume refused | Resume and start are refused while read-only by the request gate. A campaign found `running` anyway is paused again by the pacing reconciler within one supervise pass | **Decided** |
| TA9 | Inbound | The caller hears the closed message and the call ends. A Missed row is written with `closed_cause = 'account_on_hold'`; no voicemail is taken. This cause is checked before every other closed cause | **Decided** |
| TA10 | Background | No new call summary or talking style enqueue (queued jobs finish). No scheduled report sends: the period is skipped, no catch-up; on-demand exports still run. No new automation runs; queued runs are cancelled with the server reason `account_on_hold` | **Decided** (R5, R6) |
| TA11 | Who | Any super admin may set or restore. A reason is required to set. Changing the message while already read-only is a set, and `since` is kept | **Decided** |
| TA12 | Audit | Every set or restore writes a `super_admin_audit_log` row (`tenant_access_set` / `tenant_access_restored`) with the whole before and after, the internal note included, and a `platform_audit_log` row (`tenant.access_changed`, resource `tenant`, the system actor) with the level, reason and message, never the internal note or who | **Decided** (R4) |
| TA13 | Audiences | `message` goes to every role but agents. `agent_message` goes to agents; when it is null they get `TENANT_ACCESS_STANDARD_AGENT_MESSAGE`. `internal_note` and `set_by` never leave the super-admin API. A user with any non-agent membership in a tenant is `staff` there | **Decided** |
| TA14 | Wire | `SessionResponse.access` and `MeResponse.access` carry a `TenantAccessView` for every non-active tenant of the user, `{}` when all are active. Every tenant-scoped answer carries `x-tenant-access: active` or `read_only; v=<version>`. Agent stations get `{ event: 'tenant_access', access }`, always the agent view | **Decided** |
| TA15 | Propagation | The process serving the super-admin API applies a change at once. Media workers get it over IPC (`tenant_access.changed`). Every process also reloads the whole table every 30 s (other hosts, a lost message). An unwired seam allows everything | **Decided** |
| TA16 | Clients update live | Stations by the frame; every other page on its next request (the header or a 423) or poll. No new socket or SSE | **Decided** |
| TA17 | Invite claim | `POST /invites/:token/claim` into a read-only tenant is refused with the 423 body | **Decided** (D2) |
| TA18 | Copy | Simple Indian English, British spelling. The fixed strings are the contract's (§4.1) | **Decided** |

## 3. Storage (`0101_tenant_access.sql`)

`packages/db/migrations/0101_tenant_access.sql`; the model is
`packages/db/src/models/tenant-access.model.ts`, the SQL `packages/db/src/repositories/tenant-access.repository.ts`
(`TenantAccessRepository`, singleton `tenantAccessRepository`).

| Column | Rule |
|---|---|
| `tenant_id` | Primary key, `REFERENCES tenants ON DELETE CASCADE` |
| `level` | `ck_tenant_access_level`: `read_only` only (TA2) |
| `reason` | `ck_tenant_access_reason`: `payment_due`, `trial_ended`, `compliance_review`, `customer_request`, `other` |
| `message` | 1–500 characters, measured trimmed (`ck_tenant_access_message`) |
| `agent_message` | NULL (the standard line) or 1–300 trimmed |
| `internal_note` | NULL or up to 2000 |
| `since` | When the current level began; kept when only the text changes (TA11) |
| `set_by` | `REFERENCES super_admins ON DELETE SET NULL` |
| `created_at`, `updated_at` | `updated_at` is set by the repository on every write (no trigger). Its epoch milliseconds are the view's `version` and the header's `v=` |

The same migration adds `account_on_hold` to `agency_campaigns.pause_reason` (a small table: the
CHECK dropped and added again, validated) and to `agency_inbound_calls.closed_cause` (`NOT VALID`,
as 0098: widening cannot make a row invalid). Its down deletes the table, writes
`supervisor` over any `account_on_hold` pause (the nearest reason the old CHECK knows: still paused,
a supervisor resumes it) and restores both CHECKs as 0021 and 0030 left them.

The repository's reads and writes all join the setter's email (`set_by_email`). `lockByTenant`
locks an existing row `FOR UPDATE`; `upsert` keeps `since` when the level is unchanged; `delete`
answers the row as it was; `impact` counts what a hold would touch now. Its "calls in progress" are
`TENANT_ACCESS_LIVE_CALL_STATUSES` (`initiating`, `ringing`, `in_progress`), pinned to
`ck_webrtc_status` by its test. Inbound numbers are counted through their carrier credential's
tenant (`phone_numbers` has no tenant; only a linked credential's number takes inbound calls).

## 4. Wire

### 4.1 Contracts (`packages/contracts/src/api/platform/tenant-access.ts`)

- `TENANT_ACCESS_LEVELS` / `TenantAccessLevel`, `StoredTenantAccessLevel` (without `active`),
  `TENANT_ACCESS_REASONS` / `TenantAccessReason`, `TENANT_ACCESS_AUDIENCES` /
  `TenantAccessAudience`.
- `TENANT_ACCESS_HEADER` (`x-tenant-access`) and `parseTenantAccessHeader(value)`: `active` →
  `{ level: 'active', version: null }`, `read_only; v=<digits>` → the level and the version, anything
  else null.
- `TenantAccessView` `{ level, since, message, reason, audience, version }`: `reason` is null for an
  agent.
- `TenantAccessRefusalBody` (TA5) and the error family `TenantAccessErrorCode` /
  `TENANT_ACCESS_ERROR_CODES` (`tenant_read_only`) in `errors.ts`.
- Copy: `TENANT_ACCESS_STANDARD_AGENT_MESSAGE` ("Your organisation’s account is on hold. Please
  speak to your supervisor."), `TENANT_ACCESS_REFUSAL_MESSAGE` ("Not available while your
  organisation’s account is on hold."), and the limits `TENANT_ACCESS_MESSAGE_MAX` (500),
  `TENANT_ACCESS_AGENT_MESSAGE_MAX` (300), `TENANT_ACCESS_INTERNAL_NOTE_MAX` (2000).
- Elsewhere: `SessionResponse.access`, `MeResponse.access` (`api/platform/auth.ts`); the station
  frame `AgencyStationTenantAccessFrame` (`agency/station.ts`, also in the console's frame union,
  never capability-filtered); `account_on_hold` in `AgencyCampaignPauseReason`,
  `AGENCY_AUTOMATION_PAUSE_REASONS`, `AGENCY_INBOUND_CLOSED_CAUSES` and the automation run reasons;
  the stall `auto_paused_account_on_hold`, first in `AGENCY_STALL_PRIORITY`; `SuperAdminTenant.access_level`
  and the super-admin shapes below; the audit resource type `tenant` ("Organisation").
- The mobile app's mirror is `apps/mobile/packages/agency_wire` (`TenantAccessLevel`,
  `TenantAccessReason`, `TenantAccessAudience`, `TenantAccessErrorCode`, `TenantAccessView`,
  `TenantAccessFrame`, `MeResponse.access`, `ErrorBody.tenantAccessCode`); `literals.json` holds the
  four vocabularies.

### 4.2 What each surface carries

| Surface | Carries |
|---|---|
| `POST /auth/session`, `POST /invites/:token/claim`, `GET /auth/me` | `access`: a view per held tenant of the user's memberships, in the user's audience there (`buildAccessMap`, `auth/session-payload.ts`). Read from the process's cache, no query |
| Every tenant-scoped answer | `x-tenant-access` (written by the request gate). Exposed to the console by CORS (`CORS_EXPOSED_HEADERS`); the console reads it as the literal `'x-tenant-access'` so the CORS guard test sees it |
| The station socket | `{ event: 'tenant_access', access }` on every change, `null` on restore; always the agent view |
| A refused write | 423 `TenantAccessRefusalBody` |

### 4.3 The super-admin API (`api/routes/super-admin/tenant-access.ts`)

| Method and path | Body | Answer |
|---|---|---|
| `GET /super-admin/tenants/:id/access` | | `SuperAdminTenantAccess` (from the table, the internal note and who included) |
| `GET /super-admin/tenants/:id/access/impact` | | `SuperAdminTenantAccessImpact` |
| `PUT /super-admin/tenants/:id/access` | `SetTenantAccessBody` | `SetTenantAccessResponse`: the access and `campaigns_paused` (non-empty only on active → on hold) |
| `POST /super-admin/tenants/:id/access/restore` | `RestoreTenantAccessBody` | `RestoreTenantAccessResponse`; restoring an active tenant is a 200 no-op |

Text is trimmed before it is measured (`setTenantAccessSchema`); a blank internal note is null. The
errors are the super-admin dialect `tenants.ts` answers: a bad body is
`400 { error: 'Bad Request', details }` (zod issues, no code), and a malformed, unknown or deleted
tenant `404 { error: 'Not Found', message: 'Tenant not found' }`. `GET /super-admin/tenants` and the
tenant detail carry `access_level`.

## 5. Propagation

`apps/server/src/tenant-access/`:

- `TenantAccessService` holds the whole table in a Map. Its reads (`get`, `level`, `blocksWrites`,
  `refusesOutbound`, `refusesInbound`, `allowsBackground`) are synchronous; no row is active.
- `load()` replaces the Map from `listAll()`. The boot load may throw: a process that cannot read
  the holds does not start. `start()` reloads every 30 s (unref'd); a failed reload keeps the cache
  and logs at warn. A reload emits `onChange` for every tenant whose version changed, except on the
  first load. A tenant `apply`'d while a reload's read was in flight keeps the applied entry.
- `apply(tenantId, state)` replaces one entry and emits only when the version changed. A listener
  that throws is logged; the others still run.
- One service per process (`index.ts`: `initTenantAccessService`, idempotent;
  `getTenantAccessService`, which throws when it was never built; `peekTenantAccessService`, null
  meaning allow).

**Where it is built.** The primary (or the single process) in `bootstrap/platform.ts`: built,
loaded, its reload started and registered on the seam, before `startVoice`, `startAgency` and
`listen`; its stop stops the reload. Each media worker in `cluster/media-child-main.ts` `boot()`,
after the flag service, before the runtime. Analysis children build none.

**The relay.** `cluster/primary.ts` subscribes to the primary's `onChange` and broadcasts
`tenant_access.changed { tenant_id, state }` (`state` the `TenantAccessWire`, dates as ISO strings,
null on restore; `media-cluster.ts` `broadcastTenantAccess`). Each worker's `media-child.ts` applies it.
The decoder refuses a body whose state does not read back (`stateFromWire`) or names another tenant.
Workers never broadcast.

**The seam.** `seams/tenant-access-gate.ts` (`docs/seams.md` §3.7): the voice engine, inbound
and the background workers read the service only through it. Unwired, it allows everything.

**A set, in its pinned order (TA7).**

1. One transaction: the tenant row locked (`FOR NO KEY UPDATE`; an unknown or deleted tenant throws
   `TenantNotFoundError`, the route's 404), `lockByTenant`, `upsert`, and the platform audit row
   through `auditRepository.insertBatch(…, client)`, so the row and its audit commit together.
2. The super-admin audit row (`recordSuperAdminAudit`, fire-and-forget).
3. `apply`: every gate in this process reads "on hold"; `onChange` relays it to the workers and
   (once the agency side registers it) the stations.
4. Only on active → on hold: the hold hook (`setTenantHoldHook`, registered by the agency area),
   which pauses the running campaigns and answers their ids. A failing hook is logged at error and
   answers none; the pacing reconciler is the backstop.

A restore mirrors it: the delete with its platform audit row (none when there was no row), the
super-admin row, `apply(null)`. It resumes nothing.

## 6. Adding a level (`notice`, `locked`)

1. Add it to `TENANT_ACCESS_LEVELS` (contracts) and regenerate `literals.json`; add it to the Dart
   `TenantAccessLevel`.
2. A new migration widens `ck_tenant_access_level` (never edit 0101).
3. Build and fix every place the compiler then names: `formatTenantAccessHeader` (its switch is
   exhaustive over the stored levels), the gates in `TenantAccessService` (today every non-active
   level refuses everything), `stateFromWire`, the super-admin schema's `level` and the UIs' copy.
4. Decide what the new level allows, as a ruling here.

## 7. Tests

| What | Where |
|---|---|
| The vocabularies, copy, header parser, type-level shapes | `packages/contracts/test/tenant-access.test.ts`, `errors.test.ts`, `agent-fixtures.test.ts`, `stall.test.ts` |
| The table's CHECKs, cascade, SET NULL, the pause and closed-cause CHECKs, down and up | `packages/db/test/integration/db/tenant-access-migration.test.ts`, `baseline-down-up.test.ts` |
| The repository (upsert keeps `since`, the lock, the email, delete, impact) | `packages/db/test/integration/repositories/tenant-access.repository.test.ts` |
| Views, header, session map, the super admin view | `apps/server/test/unit/tenant-access/views.test.ts` |
| The IPC form | `apps/server/test/unit/tenant-access/types.test.ts`, `test/unit/cluster/ipc-protocol.test.ts` |
| The cache, the reload, the set and restore order | `apps/server/test/unit/tenant-access/tenant-access.service.test.ts` |
| The wiring | `test/unit/bootstrap/platform.test.ts`, `test/unit/cluster/child-mains.test.ts`, `test/unit/cluster/media-child-invalidations.test.ts`, `test/unit/seams/tenant-access-gate.test.ts` |
| The stall | `test/unit/agency/campaign-health.test.ts`, `insights.test.ts`, `insights-health.test.ts` |
| The super-admin routes, both audit rows, `access_level` | `test/integration/api/super-admin-tenant-access.test.ts` (rest lane) |
| The session's and `/me`'s `access` | `test/integration/api/auth.routes.test.ts` (rest lane) |
| The Dart mirror | `apps/mobile/packages/agency_wire/test/{platform,station,fixtures,literals}_test.dart` |

## 8. Build status

| Package | What | Status |
|---|---|---|
| (a) Foundation | Contracts, `0101_tenant_access.sql`, repository, service, seam, relay, super-admin routes, session `access`, CORS, audit catalog, the compile-forced consumers, the Dart mirror | Built |
| (b) Request gate and auto-pause | The 423 gate and its allow-list, the header, the invite claim refusal, `account-hold-pause.ts` and the hold hook, the pacing reconciler, the station frame | Not started |
| (c) Bottom guard, inbound, background | `placeOutboundLeg`'s guard, inbound's closed message, analysis, reports, automations | Not started |
| (d), (e), (f) | The super-admin console, the console, the agent app | Not started |
