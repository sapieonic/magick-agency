# Tenant access

A super admin can put an organisation's account **on hold**. While it is on hold the
organisation's people can still sign in, read everything and finish what is already in progress,
but they cannot change anything, no new call starts, the running campaigns pause, and nothing
resumes by itself when access is restored. Phase 1 ("Tenant access controls, phase 1") is built
(2026-12-13); the lead's rulings on the plan are binding. This doc holds the rulings TA1–TA51, the
storage, the wire, how a change reaches every process, the server's gates, the three apps, the
tests, where the work stands and what is not built yet.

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

The hold is enforced at five gates. The server's 423 is the enforcement; the apps only say why.

| Gate | What it does | Where |
|---|---|---|
| 1. The request gate | Refuses every tenant-scoped write not on the allow-list (423) and stamps `x-tenant-access` on every tenant-scoped answer | §7.1 |
| 2. The dialler | Pauses the running campaigns on the hold, pauses again any found running, and refuses every outbound leg at the bridge | §7.2 |
| 3. Inbound | Answers callers with the closed message; no queue, agent, recording or voicemail | §7.3 |
| 4. Background | No new summaries, no scheduled report sends, no automation runs | §7.4 |
| 5. The apps and live channels | The session's `access`, the header, the station frame; banners and controls turned off | §5, §8 |

## 2. Rulings

### 2.1 The plan's rulings (TA1–TA18)

Every ruling here is decided: the plan was accepted as written by the lead, D1 (423), D2 (the
invite claim refused), D3 (Need help and supervisor messages allowed), R4 (both audit logs, the
internal note only in the super admin's), R5 (queued automations cancelled) and R6 (report periods
skipped, no catch-up) included (§2.3).

| ID | Topic | Rule | Status |
|---|---|---|---|
| TA1 | Storage | One row per tenant in `tenant_access`. No row means `active`. `tenants.status` is never used for this; `suspended` stays a separate thing | **Decided** |
| TA2 | Levels | The wire vocabulary is `active \| read_only` (`TENANT_ACCESS_LEVELS`). The table stores only non-active levels, so its CHECK is `read_only` only. `notice` and `locked` are reserved names, added later to the list and the CHECK; every switch over the level stays exhaustive so the compiler finds them (§6) | **Decided** |
| TA3 | Read-only allows | Sign in; every GET; the read-type POSTs and exports on the allow-list; finishing calls in progress (hang up, wrap-up, outcome, notes, DNC, an inbound call's campaign); leave, break, cancel a queued break, return from the soft phone, Need help, a supervisor's message to an agent; pause or stop a campaign; one's own notification preferences and push-device registration. Password changes are Firebase's, on the client | **Decided** |
| TA4 | Read-only refuses | Every other non-GET tenant-scoped request, default-deny, by a fixed allow-list (§7.1) | **Decided** |
| TA5 | Refusal | HTTP 423 `{ error: 'Locked', code: 'tenant_read_only', message: TENANT_ACCESS_REFUSAL_MESSAGE }` (`TenantAccessRefusalBody`). The body never carries the super admin's message | **Decided** (D1) |
| TA6 | No outbound dial | Three layers: the request gate refuses the request; the pacing reconciler pauses and drops the campaign; the bottom guard in `placeOutboundLeg` refuses the leg (reason `tenant_read_only`). Calls in progress are never cut | **Decided** |
| TA7 | Pause on hold | On the switch to read-only every `running` campaign of the tenant is paused with `pause_reason = 'account_on_hold'`. A `stopping` campaign drains as normal. Restore never resumes anything | **Decided** |
| TA8 | Resume refused | Resume and start are refused while read-only by the request gate. A campaign found `running` anyway is paused again by the pacing reconciler within one supervise pass | **Decided** |
| TA9 | Inbound | The caller hears the closed message and the call ends. A Missed row is written with `closed_cause = 'account_on_hold'`; no voicemail is taken. This cause is checked before every other closed cause | **Decided** |
| TA10 | Background | No new call summary or talking style enqueue (queued jobs finish). No scheduled report sends: the period is skipped, no catch-up; on-demand exports still run. No new automation runs; queued runs are cancelled with the server reason `account_on_hold` | **Decided** (R5, R6) |
| TA11 | Who | Any super admin may set or restore. A reason is required to set. Changing the message while already read-only is a set, and `since` is kept | **Decided** |
| TA12 | Audit | Every set or restore writes a `super_admin_audit_log` row (`tenant_access_set` / `tenant_access_restored`) with the whole before and after, the internal note included, and a `platform_audit_log` row (`tenant.access_changed`, resource `tenant`, the system actor) with the level, reason and message, never the internal note or who. A restore of a tenant that is already active writes neither | **Decided** (R4) |
| TA13 | Audiences | `message` goes to every role but agents. `agent_message` goes to agents; when it is null they get `TENANT_ACCESS_STANDARD_AGENT_MESSAGE`. `internal_note` and `set_by` never leave the super-admin API. A user with any non-agent membership in a tenant is `staff` there | **Decided** |
| TA14 | Wire | `SessionResponse.access` and `MeResponse.access` carry a `TenantAccessView` for every non-active tenant of the user, `{}` when all are active. Every tenant-scoped answer carries `x-tenant-access: active` or `read_only; v=<version>`. Agent stations get `{ event: 'tenant_access', access }`, always the agent view (R3) | **Decided** |
| TA15 | Propagation | The process serving the super-admin API applies a change at once. Media workers get it over IPC (`tenant_access.changed`). Every process also reloads the whole table every 30 s (other hosts, a lost message). An unwired seam allows everything | **Decided** |
| TA16 | Clients update live | Stations by the frame; every other page on its next request (the header or a 423) or an existing poll. No new socket or SSE | **Decided** |
| TA17 | Invite claim | `POST /invites/:token/claim` into a read-only tenant is refused with the 423 body | **Decided** (D2) |
| TA18 | Copy | Simple Indian English, British spelling. The fixed strings are the contract's (§4.1) and the apps' (§8) | **Decided** |

### 2.2 The build's rulings (TA19–TA51)

The calls each work package made while building, numbered on from TA18 in one sequence; the
package's own ID is kept in brackets. The lead reviewed every one and accepted it; the owner may still overturn any of them.

| ID | Topic | Rule | Status |
|---|---|---|---|
| TA19 (TA-B1) | The away ring | `POST /proxy/agency/inbound/calls/:id/ring/accept` is **allowed** under TA3's "finishing calls already in progress". Gate 3 refuses every new inbound call for a held tenant, so the only ring it can accept was offered before the hold; a web station connects such a call with no HTTP call, so refusing it on the phone would be inconsistent and leave a waiting caller unanswered | **Decided** (lead) |
| TA20 (TA-B2) | Writes near the line | `POST …/push-devices/:deviceId/test-ring`, `…/integrations/magickvoice/verify` (writes its result), `…/campaign-templates/:id/apply` (writes campaigns), saved Compare views and "Not right?" feedback are denied: none is TA3 | Decided (lead) |
| TA21 (TA-B3) | The reconciler's pause | The pacing reconciler awaits the pause (it never throws) rather than `void`ing it, and announces the pause itself, because the campaign is relinquished in the same pass and no tick would announce it | Decided (lead) |
| TA22 (TA-B4) | `pauseForAccountHold`'s answer | It answers the row (or null), like its neighbours `pauseForCarrierAccount` and `pauseForAbandonment`, not a boolean: the audit row needs the account | Decided (lead) |
| TA23 (TA-B5) | Where the station relay starts | The station relay is registered in `startAgency` and at each station attach, not only in `startAgency`, which never runs in a media worker | Decided (lead) |
| TA24 (TA-B6) | The invite claim's metric | A refused invite claim is not counted in `invite_claims_total` (a new result would change the observability package and the Grafana guard); it is logged at info | Decided (lead) |
| TA25 (TA-B7) | What the allow-list test covers | It classifies every registered write, not only the console's: the agent app's routes (push devices, the ring) are classified too | Decided (lead) |
| TA26 (package c) | The automation worker's check | The worker reads the seam directly rather than through a new dependency in `agency/integrations/index.ts` (`defaultAutomationWorkerDeps`), so every way the worker is built, tests included, gets the check and `index.ts` is unchanged. The hold check comes before the `isEnabled` branch, so a held tenant's flag is never read | Decided (lead) |
| TA27 (package c) | The soft phone's 423 | `SoftphoneRefusal` (`agency/softphone/types.ts`) gains `{ code: 'tenant_read_only' }` with the message `TENANT_ACCESS_REFUSAL_MESSAGE`, so the soft-phone service can answer the hold's refusal | Decided (lead) |
| TA28 (package c) | The cancelled-run label | `ActionRunCancelReason` (`packages/observability/src/metrics/agency.ts`) gains `'account_on_hold'`, so the cancelled counter has a label for it. A type-only change | Decided (lead) |
| TA29 (package c) | Inbound on hold is the kill switch | Beyond "settle closed, speak closed", inbound on hold takes the kill switch's two arms: the carrier speaks the closed message (never the route's closed recording) and the route's `max_concurrent` does not turn it into "all lines are busy". Without them a route with a closed recording would stream it, and a route at its cap would say busy | Decided (lead) |
| TA30 (D-d1) | The level control | The super-admin level control picks the target level; Restore lives under Active, so a held tenant opens on Read-only with its stored text | Decided (lead) |
| TA31 (D-d2) | A blank message | "Untouched" includes a blank message: a cleared box is filled by the next reason, as there is nothing to lose | Decided (lead) |
| TA32 (D-d3) | A stored message | A stored hold's message counts as touched, so changing its reason keeps it unless it is still that reason's default | Decided (lead) |
| TA33 (D-d4) | When the impact confirm shows | The impact confirm is for Put on hold only; Save changes on a held tenant sends at once | Decided (lead) |
| TA34 (D-d5) | The impact sentences | They take the singular for a count of one ("1 running campaign will be paused."); the fixed copy is otherwise unchanged | Decided (lead) |
| TA35 (D-d6) | The super admin's routes | `saRoutes.ts` is a list of `{ method, path }`, not named functions; the four access routes are entries there. They left `SERVER_ONLY_ALLOWLIST` (super-admin) and the server-only list of `agency-route-table.test.ts`, and are now `served` entries in `apps/server/test/fixtures/console-paths.json`, as every other route the super-admin UI calls | Decided (lead) |
| TA36 (E1) | Fail open outside the provider | The console's gating is only how it looks; the server's 423 is the enforcement. Outside the provider `useTenantAccess()` answers "not on hold" | Decided (lead) |
| TA37 (E2) | The header's last value | The console keeps the last header value per tenant, not once, so a person switching between a held and an active organisation does not re-read on every switch's first answer | Decided (lead) |
| TA38 (E3) | The station frame in the console | The frame holds until the next session read, then the session wins (the frame carries the agent view, R3; staff see their own once the read lands) | Decided (lead) |
| TA39 (E4) | How a control is turned off | `disabled` where the control is a plain button; `aria-disabled` on the soft phone's Call, which already works that way (AS1, "say why, don't hide"); every one carries the title | Decided (lead) |
| TA40 (E5) | A 423 with no header | It still signals (a null header), and disagrees only with a null view | Decided (lead) |
| TA41 (E6) | The foundation's copy polished | The automation run reason reads "Not run: the account was on hold." (was "The account was put on hold before it was sent."; its comment cited TA8, now TA10), and the pause words read "paused because the account was put on hold". The stall label, `STALL_ROUTE` and the missed closed-cause label are unchanged | Decided (lead) |
| TA42 (F1) | The app keeps access in memory | The session's access lives in memory in `session_store.dart`, never in `shared_preferences`: a stale copy would keep a restored agent locked out | Decided (lead) |
| TA43 (F2) | The app reads the header | The app reads the header too, not only the frame and 423s: without it an agent off the station would keep the banner and the turned-off controls after a restore until the app restarted | Decided (lead) |
| TA44 (F3) | The frame in the app | The frame applies at once and is followed by a session read (R3) | Decided (lead) |
| TA45 (F4) | Off, not hidden | Controls the hold refuses are turned off rather than hidden, with the fixed line beside them; My contacts' Call follows its own gate, which hides the button and says the reason | Decided (lead) |
| TA46 (F5) | Missed in the app | Missed's Mark handled, Reopen and Claim are off too: the server refuses all three and the console turns them off, so the app matches. The soft phone's Close stays on | **Decided** (lead) |
| TA47 (F6) | Joining on the pre-flight | Joining is turned off on the pre-flight too (its Start work is the join), not only on My campaigns | Decided (lead) |
| TA48 (G1) | Rejoin to finish a call | The join (`POST /proxy/agency/sessions`) and the soft-phone open (`POST /proxy/agency/softphone/sessions`) pass the request gate. While on hold their routes rehydrate only the agent's live session they name (`refuseNewSessionOnHold`, `api/routes/agency/helpers.ts`), so a station reloaded or reconnected mid-call or in wrap-up gets its call back and files the outcome (TA3). A new session is refused 423 with the gate's body, before staffing and before the soft-phone flag, so the reason given is the hold | Decided (lead) |
| TA49 (G2) | The on-hold inbound words | A caller to a held organisation hears "Thank you for calling. This service is not available right now. Please try again later. Goodbye." (`AGENCY_INBOUND_ON_HOLD_WORDS`, the proposal's sentence), not the closed message: "call again during our opening hours" would not help while the hold lasts. Spoken by the carrier only (`{ kind: 'spoken', message: 'on_hold' }`), so no recording of it exists | Decided (lead) |
| TA50 (G3) | The hold's words where pacing speaks | While on hold the station's paused line reads "Calls are paused while your organisation’s account is on hold." (not "for a short while"), and a paused campaign on the agent's home (console and app) reads "Paused: account on hold". After a restore, a campaign the hold paused shows **Paused while on hold** until it is resumed; the health strip, Home's Needs you now, the floor and campaign cards and Insights' stall line follow the badge | Decided (lead) |
| TA51 (PR review) | Return from the soft phone on hold | `POST /proxy/agency/sessions/:id/softphone/return` stays on the allow-list, but while the tenant's outbound is refused (`refusesOutbound`) it only withdraws a switch still queued (no state changes). Once the soft-phone break has started, the return would make the agent `available`, which asks pacing for calls (the transition `…/sessions/:id/available` is refused for), so `returnFromSoftphone` answers `{ code: 'tenant_read_only' }`, the route 423 with the gate's body, before anything is written: the agent stays on the soft-phone break. Decided in the service, from the same reads the write would act on, after the queued branch and the call-in-progress refusal. The console's Return to campaign and the app's show the hold's sentence; neither turns the button off, so a queued switch can still be withdrawn | Decided (lead) |

### 2.3 The plan's review IDs (D1–D3, R1–R13)

The review of the plan named its owner decisions D1–D3 and its risks R1–R13. Code comments cite
some of them (R3, R9), so each is kept here with where it now lives. All were accepted with the
plan.

| ID | What it says | Where |
|---|---|---|
| D1 | 423, not 403: 403 `feature_disabled` already drives console branches (`agencySpine`, `abandonClips`), so reusing it would show the wrong thing; a client that treats any non-2xx as a generic error still shows the server's message | TA5 |
| D2 | The invite claim into a held tenant is refused, rather than letting new users onto it | TA17 |
| D3 | Need help and a supervisor's message to an agent are allowed: they are communication, not work | TA3, §7.1 |
| R1 | GETs with side effects pass the gate, which is method-based; the bottom guard covers any dial | §7.1 "GETs that write" |
| R2 | Every change to a literal needs the Dart mirror's tests green (`apps/mobile/packages/agency_wire`) | The root `CLAUDE.md`'s shared-files rule |
| R3 | The station frame always carries the agent view, even for a supervisor at a station; staff see their own view from the session after the read the frame triggers | TA14, TA38, TA44 |
| R4 | Both audit logs, the internal note only in the super admin's | TA12 |
| R5 | Queued automations are cancelled, not deferred; nothing is replayed on restore | TA10, §7.4 |
| R6 | Scheduled report periods are skipped with no catch-up; a weekly report due during the hold is lost | TA10, §7.4 |
| R7 | The inbound summary had no `account_on_hold` counter at first, so its Calls tile did not add up; the PR's review added one (`AgencyInboundSummary.account_on_hold`, "40 while on hold"). Missed rows show the cause | §7.3 |
| R8 | The propagation window: immediate within a host, up to about 30 s elsewhere | §5.2 |
| R9 | Supervisors cannot clear Missed (handled, reopen, assign, claim) while on hold, by default-deny. Intended | §7.1, §8.2, TA46 |
| R10 | After an outcome the server may put an agent back to available. Harmless: no campaign is running, no inbound call comes, and the bottom guard covers any dial | §7.2 |
| R11 | The hold hook's pause runs in the process serving the super-admin API; the leader's next tick tells the agents | §7.2 |
| R12 | A new fixed seam file needs `docs/seams.md` and decision B11 | `docs/seams.md` §3.7 |
| R13 | Allow-list keys depend on the exact registered patterns: a renamed route is silently refused on hold until its key is fixed, and the test names the stale key | §7.1 "A new route" |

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
| `created_at`, `updated_at` | `updated_at` is set by the repository on every write (no trigger): the clock at the write, and at least a millisecond past the previous value, so every write changes the version. Its epoch milliseconds are the view's `version` and the header's `v=` |

The same migration adds `account_on_hold` to `agency_campaigns.pause_reason` (a small table: the
CHECK dropped and added again, validated) and to `agency_inbound_calls.closed_cause` (`NOT VALID`,
as 0098: widening cannot make a row invalid). Its down deletes the table, writes
`supervisor` over any `account_on_hold` pause (the nearest reason the old CHECK knows: still paused,
a supervisor resumes it), writes `switched_off` over any `account_on_hold` inbound row (a NOT VALID
CHECK still applies on UPDATE, so the row would otherwise refuse every later update) and restores
both CHECKs as 0021 and 0030 left them.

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
  four vocabularies. It has no header helper: the app ports `parseTenantAccessHeader` (§8.3).

### 4.2 What each surface carries

| Surface | Carries |
|---|---|
| `POST /auth/session`, `POST /invites/:token/claim`, `GET /auth/me` | `access`: a view per held tenant of the user's memberships, in the user's audience there (`buildAccessMap`, `auth/session-payload.ts`). Read from the process's cache, no query |
| Every tenant-scoped answer | `x-tenant-access` (written by the request gate, §7.1). Exposed to the console by CORS (`CORS_EXPOSED_HEADERS`); the console reads it as the literal `'x-tenant-access'` so the CORS guard test sees it |
| The station socket | `{ event: 'tenant_access', access }` on every change, `null` on restore; always the agent view (§5.1) |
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
`tenant_access.changed { tenant_id, state }` (`state` the `TenantAccessState`, its dates crossing as
ISO strings in the `TenantAccessWire` form, null on restore; `media-cluster.ts` `broadcastTenantAccess`).
The decoder revives the state once (`stateFromWire`) and refuses a body whose state does not read back
or names another tenant; each worker's `media-child.ts` applies the decoded state.
Workers never broadcast.

**The seam.** `seams/tenant-access-gate.ts` (`docs/seams.md` §3.7): the voice engine, inbound
and the background workers read the service only through it. Unwired, it allows everything. The
request gate, the session payload and the agency area's station relay and hold hook use the service
itself (`index.ts`).

**A set, in its pinned order (TA7).**

1. One transaction: the tenant row locked (`FOR NO KEY UPDATE`; an unknown or deleted tenant throws
   `TenantNotFoundError`, the route's 404), `lockByTenant`, `upsert`, and the platform audit row
   through `auditRepository.insertBatch(…, client)`, so the row and its audit commit together.
2. The super-admin audit row, written in the same transaction since docs/security.md SEC105
   (`writeSuperAdminAudit`; it was fire-and-forget after the commit).
3. `apply`: every gate in this process reads "on hold"; `onChange` relays it to the workers and
   the stations (§5.1).
4. Only on active → on hold: the hold hook (`setTenantHoldHook`, registered by the agency area,
   §7.2), which pauses the running campaigns and answers their ids. A failing hook is logged at
   error and answers none; the pacing reconciler is the backstop.

A restore mirrors it: the delete with its platform audit row (none when there was no row), the
super-admin row, `apply(null)`. It resumes nothing.

### 5.1 To the stations (TA14, TA16)

- `StationRegistry.sessionIdsForTenant(tenantId)`: every station of the tenant this process
  holds, campaign and soft-phone sessions alike.
- `ensureTenantAccessStationRelay(registry)` (`agency/station-registry.ts`): subscribes the
  process's service `onChange` and sends `{ event: 'tenant_access', access }` to each of the
  tenant's stations: `agentView(state)` on a hold or a change of its text, `null` on restore.
  Always the agent view (R3); the frame has no capability, so every station gets it. Idempotent per
  registry and service. Called by `startAgency` (the primary or single process) and by the station
  socket before each attach, which covers a media worker: its stations live there and its service
  is updated by the primary's IPC relay (TA23).
- `agency/station-socket.ts`: right after `ready` (sent to that socket only), the frame with the
  agent view when the tenant is on hold; nothing for an active tenant.

### 5.2 The propagation window (R8)

The process serving the super-admin API applies a hold at once. Media workers on the same host get
it over IPC within milliseconds. Any process without that IPC path (another host, or a lost
message) sees it on its next 30-second reload. So the worst-case window is about 30 s.

During that window another process may still let things through:

- the request gate may allow a write;
- the pacing reconciler may not yet pause a campaign (it also catches a campaign another host
  resumed inside the window);
- an inbound call may be answered as open;
- a background item may start.

The bottom guard does not close the window across processes, because each process reads its own
cache. What it does guarantee is that no process places a leg once **that** process knows of the
hold. That includes a dial queued before the hold reached it (a wrap-up redial, a my-contact
dispatch, a pooled dial already planned), which a request-level gate cannot stop. A leg placed
inside the window is a call in progress, and TA6 never cuts those.

The same holds the other way round on restore: for up to about 30 s a process may still refuse.

## 6. Adding a level (`notice`, `locked`)

1. Add it to `TENANT_ACCESS_LEVELS` (contracts) and regenerate `literals.json`; add it to the Dart
   `TenantAccessLevel`.
2. A new migration widens `ck_tenant_access_level` (never edit 0101).
3. Build and fix every place the compiler then names, each exhaustive over the levels:
   `LEVEL_POLICY` in `tenant-access.service.ts` (what the level allows at each gate),
   `formatTenantAccessHeader`, `evaluateTenantRequest` (the request gate), `SETTABLE_LEVELS` in
   `api/validators/super-admin.validator.ts` (whether a super admin can set it) and the console's
   `levelBlocksWrites`.
4. By hand, since no compiler sees them: `stateFromWire` accepts any listed level as it is; the
   apps' copy; the Dart app treats only `read_only` as on hold, so decide what it shows; the
   super-admin form's level control.
5. Decide what the new level allows, as a ruling here.

## 7. The server's gates

### 7.1 The request gate (gate 1; TA3–TA5, TA14, TA17)

`apps/server/src/tenant-access/request-gate.ts`, called as the last step of
`tenantContextMiddleware` (`api/middleware/tenant-context.middleware.ts`), after the membership,
the account check and `request.tenantId`. Every tenant-scoped public route runs that middleware
exactly once (plugin `preHandler` hooks, `profile-route-auth.ts`, the per-route uses in
`tenant.routes.ts`, `POST /invites/resend` and the ring `accept`); the internal handler instance behind
`callCore` never does, and super-admin routes never do. A root hook cannot be used: in Fastify 5
parent hooks run first, before the tenant is known.

- `applyTenantAccessGate(request, reply)`: no service in the process (`peekTenantAccessService()`
  null, e.g. a unit test): allow, no header. Otherwise it sets `x-tenant-access`
  (`formatTenantAccessHeader`) on the reply, allowed or refused, then decides.
- `evaluateTenantRequest(level, method, routeKey)`, exhaustive over the levels: `active` allows
  everything; `read_only` allows GET, HEAD and OPTIONS, and any other method only when
  `routeKey` is on `TENANT_WRITE_ALLOW_LIST`.
- `routeKeyOf(request)` is `'<METHOD> <request.routeOptions.url>'`: the registered pattern, param
  names included (`:id` is not `:callId`).
- A refusal is the TA5 body (`TENANT_ACCESS_REFUSAL_BODY`, `sendTenantAccessRefusal`), logged at
  info with the tenant and the route key.

**The invite claim (TA17).** `POST /invites/:token/claim` runs no tenant context, so it has its own
check in `invites.routes.ts`: after the invite is found and known to be pending, and before the
Firebase token check or the bind, `peekTenantAccessService()?.blocksWrites(invite.tenant_id)`
answers the same 423 body with the header. Nothing is spent: the invite stays pending and can be
claimed once access is restored. The refusal is not counted in `invite_claims_total` (TA24).

**Socket frames.** Station client frames are `ping`, `media` and `hangup` only; all stay allowed
(hang-up ends a call). Going ready is HTTP (`available`) and is refused. The listen socket only
receives. Nothing else needed gating.

#### The allow-list (`apps/server/src/tenant-access/write-allow-list.ts`)

Default-deny: a write not here is refused. Each key is copied from the route table.

| Route | TA3 reason |
|---|---|
| `POST /proxy/agency/sessions` | Finishing a call in progress: the route rehydrates the agent's live session on this campaign only; a new join is refused 423 by the route (TA48) |
| `POST /proxy/agency/softphone/sessions` | The same for the soft phone: its live session in this account only (TA48) |
| `POST /proxy/agency/sessions/:id/station-token` | Finishing a call in progress: a dropped station re-mints its token to reattach mid-call |
| `POST /proxy/agency/sessions/:id/leave` | Leave |
| `POST /proxy/agency/sessions/:id/break` | Break |
| `POST /proxy/agency/sessions/:id/break/cancel` | Cancel a queued break |
| `POST /proxy/agency/sessions/:id/softphone/return` | Return from the soft phone: a switch still queued is withdrawn; ending a break that has started is refused 423 by the route, since the agent would become `available` (TA51) |
| `POST /proxy/agency/sessions/:id/help` | Need help (D3) |
| `DELETE /proxy/agency/sessions/:id/help` | Need help withdrawn (D3) |
| `POST /proxy/agency/sessions/:id/messages` | A supervisor's message to an agent (D3) |
| `POST /proxy/agency/attempts/:id/hangup` | Finishing a call in progress: hang up |
| `POST /proxy/agency/attempts/:id/disposition` | Finishing a call in progress: outcome |
| `POST /proxy/agency/attempts/:id/notes` | Finishing a call in progress: notes |
| `POST /proxy/agency/attempts/:id/dnc` | Finishing a call in progress: DNC |
| `PATCH /proxy/agency/softphone/calls/:id` | Finishing a manual call: notes and the outcome draft |
| `POST /proxy/agency/softphone/calls/:id/hangup` | Finishing a manual call: hang up |
| `POST /proxy/agency/softphone/calls/:id/disposition` | Finishing a manual call: outcome |
| `POST /proxy/agency/softphone/calls/:id/dnc` | Finishing a manual call: DNC |
| `PATCH /proxy/agency/inbound/calls/:id` | Finishing an inbound call: notes |
| `POST /proxy/agency/inbound/calls/:id/hangup` | Finishing an inbound call: hang up |
| `POST /proxy/agency/inbound/calls/:id/disposition` | Finishing an inbound call: outcome |
| `POST /proxy/agency/inbound/calls/:id/dnc` | Finishing an inbound call: DNC |
| `POST /proxy/agency/inbound/calls/:id/campaign` | An inbound call's campaign tag |
| `POST /proxy/agency/inbound/calls/:id/ring/accept` | Finishing a call in progress: take an away ring offered before the hold (TA19) |
| `POST /proxy/agency/campaigns/:id/pause` | Pause a campaign |
| `POST /proxy/agency/campaigns/:id/stop` | Stop a campaign |
| `POST /proxy/agency/customers/search` | A read that is a POST (customer history) |
| `POST /proxy/agency/customers/timeline` | A read that is a POST (customer history) |
| `POST /proxy/agency/compare/query` | A read that is a POST (Compare agents) |
| `POST /proxy/agency/coaching/query` | A read that is a POST (Coaching) |
| `POST /proxy/agency/campaigns/:id/assignments/preview` | A read that is a POST (assignment preview; nothing written) |
| `POST /proxy/agency/live-calls/:callId/listen` | A read that is a POST (a supervisor listens; the tap only receives) |
| `POST /proxy/agency/customers/export` | An export |
| `POST /proxy/agency/reports` | An export: an on-demand report run |
| `POST /proxy/agency/reports/:id/retry` | An export: retry an on-demand run |
| `PUT /notifications/preferences` | Own notification preferences |
| `PUT /proxy/agency/push-devices/:deviceId` | Own push device: register |
| `PATCH /proxy/agency/push-devices/:deviceId` | Own push device: ring opt-in and opt-out |
| `DELETE /proxy/agency/push-devices/:deviceId` | Own push device: removed on sign-out |
| `POST /proxy/agency/customers/erase` | Not a TA3 reason: a legal obligation. A customer's request to erase their data is owed whatever the account's standing (docs/security.md SEC115) |

No supervisor route that only ends a call in progress exists (there is no live-call hang-up for a
supervisor), so none was added under "ending is allowed, starting is not".

#### Denied by default

Refused because they are not on the allow-list; listed (with the reason each is not TA3) in
`apps/server/test/helpers/tenant-access-write-classification.ts` (`DENIED_EXPECTED`), which the
tests hold true of the real app (TA25).

| Area | Routes | Why not TA3 |
|---|---|---|
| Starting work or a call (TA6) | `…/sessions/:id/available`, `…/sessions/:id/force-available`, `…/sessions/:id/redial`, `…/sessions/:id/softphone`, `POST /proxy/agency/softphone/calls`, `POST /proxy/agency/my-contacts/:contactId/call`, `POST /proxy/agency/my-contacts/retry`, `POST /proxy/agency/push-devices/:deviceId/test-ring` | Each starts a session, asks for calls or places one |
| Campaign lifecycle and setup (TA8) | `POST /proxy/agency/campaigns`, `PATCH …/campaigns/:id`, `…/:id/start`, `…/:id/resume`, `…/:id/archive`, `…/:id/unarchive`, `…/:id/retry`, `…/:id/agents` (POST; DELETE `…/:id/agents/:userId`), `…/:id/agents/:userId/caller-id` (PUT, DELETE), `…/:id/assignments`, `POST /proxy/agency/abandon-clips` | Start and resume refused (TA8); the rest change setup |
| Roster ingest | `…/ingest/upload`, `…/ingest/analyze`, `…/ingest/jobs`, `…/ingest/jobs/:id/import`, `…/ingest/jobs/:id/cancel` | Adding customers; `analyze` is its first step |
| Campaign templates | create, `PUT`, `apply`, `archive`, `restore`, `default` (POST, DELETE) | `apply` writes the campaigns (TA20) |
| Inbound setup and Missed (R9) | `…/inbound/missed/:id/{handled,reopen,assign,claim}`, `…/inbound/routes` (POST, PATCH, DELETE), `…/inbound/clips` (POST, DELETE) | Supervisors cannot clear Missed while on hold (R9) |
| Analysis and coaching (TA10) | `…/calls/:id/retry-analysis`, `…/calls/analysis-failures/retry`, `/proxy/call-analysis-profiles` (POST, PUT, DELETE), `…/coaching/calls/:callId/feedback`, `…/coaching/plans` (POST, PATCH), `…/compare/views` (POST, PATCH, DELETE) | No new analysis; the rest are writes |
| Report subscriptions (TA10) | `…/report-subscriptions` (POST, PATCH, DELETE), `…/report-subscriptions/:id/run-now` | `run-now` is a scheduled send out of turn |
| Integrations (TA10) | `…/integrations/magickvoice` (POST, DELETE), `…/rotate`, `…/verify`, `…/signing-secret` (PUT, DELETE) | `verify` writes its result on the link (TA20) |
| Settings | `PUT /proxy/agency/call-settings`, `PUT /proxy/agency/softphone/settings` | Settings changes |
| DNC page | `POST /dnc`, `DELETE /dnc/:id` | The DNC of a call in progress goes through its wrap-up route |
| People and accounts | `POST /users/invite`, `POST /invites/resend`, `PUT /users/:id/role`, `DELETE /users/:id/membership`, `PUT /users/:id/access` (AX12), `POST /accounts`, `PUT /accounts/:id` (AX12), `PUT /phone-numbers/organisation/:assignmentId/accounts` (AN14) | Writes |

**Not tenant-scoped** (never run the gate; `NOT_TENANT_SCOPED` in the same file): every
`/super-admin/*` route, every carrier or vendor webhook (`/api/v1/webhooks/*`, `/webhooks/*`),
`POST /auth/session` (sign in, TA3), `POST /invites/:token/claim` (its own check, TA17),
`POST /client-config/uplink-probe` (a body sink), and the token-only ring routes
`…/inbound/calls/:id/ring/answering` and `…/ring/decline` (no ring reaches a held tenant, TA9).

#### A new route: the checklist

1. Is it a GET (or HEAD, OPTIONS)? It is allowed on a held tenant; check it writes nothing that
   matters (see "GETs that write" below).
2. Is it a write on a tenant-scoped route? It is refused 423 while on hold. That is the default
   and usually right.
3. If it must work on hold, it has to be one of TA3's kinds (finishing a call in progress, leave,
   break, Need help, pause or stop, a read that is a POST, an export, one's own preferences or
   push device). Add its exact key (copy it from the route table, param names included) to
   `write-allow-list.ts` with a one-line comment naming the TA3 reason, and add it to the pinned
   list in `write-allow-list.test.ts`. "Ending is allowed, starting is not."
4. Otherwise add it to `DENIED_EXPECTED` (with why) in
   `test/helpers/tenant-access-write-classification.ts`. If it runs no tenant context, add it to
   `NOT_TENANT_SCOPED` with what covers it instead.
5. `write-allow-list.test.ts` fails until step 3 or 4 is done; `tenant-access-gate.test.ts` then
   checks the real app refuses each denied route and serves each allowed one.

A route renamed or re-paramed silently becomes a refusal on hold until its key is fixed (R13);
the unit test names the stale key.

#### GETs that write (R1)

The gate is method-based, so a GET with side effects passes it. A scan of every GET handler in
`apps/server/src/api/routes/**` (and the internal handlers) for inserts, updates, audit writes,
enqueues and mints found:

| GET | What it writes | Why it is acceptable |
|---|---|---|
| `GET /proxy/agency/campaigns/:id/attempts.csv`, `GET /proxy/agency/campaigns/:id/contacts.csv` | A platform audit row (`agency_attempts.exported`, `agency_contacts.exported`) | An export is allowed (TA3); the row is its trail |
| `GET /proxy/agency/station/:sessionId` (the station WebSocket upgrade; no tenant context, token only) | The session's `client_kind` at attach, its presence and lease, the offline mirror on close | Keeping a station is how an agent finishes a call in progress and leaves; going ready is HTTP and refused |
| `GET /proxy/agency/listen/:sessionId/:listenId` (the listen WebSocket) | The listen session's row upkeep | Listening is allowed (TA3, a read) |
| `GET /api/v1/webrtc-recordings/:id` (signed, no session) | Nothing in the tenant's data | Not tenant-scoped |

No GET was found that starts a call, changes a campaign or enqueues background work. The bottom
guard (§7.2) covers any dial whatever the route.

### 7.2 The dialler (gate 2; TA6–TA8)

#### Auto-pause on hold (TA7)

`apps/server/src/agency/account-hold-pause.ts`, written like `carrier-account-pause.ts`:

- `pauseCampaignForAccountHold(campaignId, tenantId)`: the gate first (an in-memory read: a
  restore this process has applied pauses nothing and runs no query), then
  `agencyCampaignRepository.pauseForAccountHold` (`UPDATE … SET status='paused',
  pause_reason='account_on_hold', paused_at=now(), actor cleared … WHERE id=$1 AND
  status='running' AND EXISTS (SELECT 1 FROM tenant_access ta WHERE ta.tenant_id =
  agency_campaigns.tenant_id AND ta.level = 'read_only')`, through `moveStatus`, so the transition
  hook and the pacing invalidation ride on it; it answers the row or null, TA22), a WARN `campaign
  auto-paused: account on hold`, and an `agency_campaign.auto_paused` audit row (`severity 'warn'`,
  `actor 'system:tenant-access'`, `eventData { campaign_id, reason: 'account_on_hold', tenant_id }`).
  Answers whether it paused. Never throws.
- **The hold is in the pause's own statement.** The gate read alone left a window: a restore could
  commit after it and before the UPDATE (the hook still walking its list, a reconciler pass whose
  cache was older, a restore made on another host), and a supervisor resuming straight after the
  restore would then be paused again. With the `EXISTS`, a restore that has committed is never
  overwritten. `pauseForCarrierAccount` shares the UPDATE without the condition.
- `pauseCampaignsForAccountHold(tenantId)`: `listRunningIdsForTenant` (every account), then the
  above for each; answers the ids it paused. Never throws (a failed listing answers none; the
  reconciler is the backstop).
- `startAgency` registers it: `setTenantHoldHook(pauseCampaignsForAccountHold)` before anything
  can change a campaign's status; its stop clears it. The service calls it only on active → on
  hold, after `apply`, so the automation gate already reads "on hold" and no `campaign.paused`
  rule runs (TA10). A `stopping` campaign is not `running`, so it drains. Restore resumes nothing.
- The hook runs in the process serving the super-admin API (R11). The agents are told by the
  leader's next tick, which announces any pause it did not make from `pause_reason`
  (`campaignChangeReasonFor`: `auto_paused`).
- After an outcome the server may put an agent back to available (R10). That is harmless: no
  campaign is running, no inbound call comes, and the bottom guard covers any dial.

#### The pacing reconciler (TA6, TA8)

`pacing-engine.ts` `superviseInner`, after the `stopping` branch and before the flag read: a
`running` campaign whose tenant `getTenantAccessGate().refusesOutbound(…)` (the seam, so tests stub
it) is paused with `pauseCampaignForAccountHold` and left out of `active`, so it is relinquished in
that same pass, as a flag-gated campaign is. When this pass paused it, the engine announces
`campaign_state` (`status: 'paused'`, `reason: 'auto_paused'`, `dialing: false`) to its agents
itself and notes the status, since a relinquished campaign gets no tick to announce it (TA21). A
`stopping` campaign is untouched and drains. It catches a campaign the hook missed (the hook
failed, or another host resumed it inside the 30 s window, R8).

#### The bottom guard (TA6)

The last of TA6's three layers. Whatever asked for a dial (pacing, a wrap-up redial, a pooled or
late-bound dial, the soft phone, a my-contact call), every outbound leg goes through
`WebRtcBridgeManager.placeOutboundLeg` (`apps/server/src/core/webrtc-bridge-manager.ts`). Its
**first statement** asks the seam:

```ts
if (getTenantAccessGate().refusesOutbound(params.tenantId)) {
  throw new WebRtcCallError(TENANT_ACCESS_REFUSAL_MESSAGE, 'tenant_read_only', 423);
}
```

It comes before the recording-ceiling read, `admitBridgeCall` (the concurrency slots) and the
`agency_calls` insert. So a refused leg holds no slot, writes no row, emits no `ended`, has nothing
to tear down and never reaches the carrier. The read is the process's in-memory cache through
`seams/tenant-access-gate.ts`. The voice area never imports `tenant-access/`, and an unwired seam
allows everything. `createBridgedCall` still checks the station socket first: a dead socket is
`station_socket_unavailable` whatever the hold.

The vocabulary:

- `WebRtcRejectReason` gains `'tenant_read_only'` (`core/bridge/bridge-types.ts`). The bridge seam
  contract test pins the union (`test/unit/core/webrtc-bridge-seam-contract.test.ts`).
- `DialRefusal` gains `{ kind: 'tenant_read_only' }`, and `classifyDialRefusal` maps the code to it
  (`core/bridge/dial-refusals.ts`). It is not a capacity refusal and not a carrier-account refusal.

How each caller shows it:

| Caller | What it does with `tenant_read_only` | Where |
|---|---|---|
| Paced dialler (early, late-bound and pooled dials, wrap-up redials) | The same as an admission refusal: fate `return_now`. The attempt ends `failed` and the contact is unclaimed at once and **uncharged** (no `chargeAttempt`, no `chargeOurFaultAttempt`). Nothing is paused here: the pacing reconciler pauses the campaign `account_on_hold` within one supervise pass | `agency/agency-dialer.ts` `settleRejectedDial` |
| Carrier refusal breaker (PL11, CR4) | Never counted in either streak (`refusalStreakOf` answers null): it is our refusal, not the carrier's, so it must never pause a campaign `carrier_refusing_calls` | `agency/carrier-refusal-breaker.ts` |
| Soft phone | `ManualDialFailure` gains `'tenant_read_only'` (`manualDialFailureFor`). The call is abandoned unplaced as for any refusal before the carrier. The service's refusal `{ code: 'tenant_read_only' }` (a tenant access family code, allowed beside `inbound_call_live` by the `SoftphoneRefusal` type guard, TA27) is answered **423** with exactly `TenantAccessRefusalBody` by `softphoneRefusalBody`. The public route passes it on unmasked (`sendCoreRefusal`). The return from the soft phone answers the same refusal, from the seam, for a break that has started (TA51) | `agency/softphone/manual-dialer.ts`, `agency/softphone/types.ts`, `api/routes/agency/softphone-answer.ts` |
| Wrap-up redial, my-contact call | No change. They dispatch asynchronously; the request gate refuses their routes, and the guard catches any dispatch already queued, which then settles as the paced dialler's row above | |

In normal running the request gate refuses the soft phone's `POST …/softphone/calls` before the
bridge, so the soft phone's 423 from the guard is only seen within the propagation window (§5.2).

### 7.3 Inbound on hold (gate 3; TA9)

`AgencyInboundCallRouter.decide` (`agency/inbound/inbound-call-router.ts`) reads
`getTenantAccessGate().refusesInbound(tenantId)` once, after the caller is identified and before
anything is written. It is checked first in both branches:

- **No account** (the tenant default, `docs/inbound.md` §8.3): the Missed row's `closed_cause` is
  `account_on_hold` instead of `no_route`, the call settles `closed`, and the carrier speaks the
  on-hold words (TA49).
- **An account's route**: `account_on_hold` heads the closed-cause chain, ahead of
  `credential_inactive`, `no_route`, `switched_off` and `hours`. The plan is then `closed`. It is
  treated like the kill switch (TA29):
  - the carrier speaks the on-hold words (`{ kind: 'spoken', message: 'on_hold' }`, TA49), never
    the route's own closed recording, so nothing streams and no capacity is used;
  - the route's `max_concurrent` does not turn it into "all lines are busy";
  - no queue, no agent and no recording;
  - no voicemail: only `hours` takes the after-hours voicemail, and an `overflow` voicemail needs an
    open plan.

  The leg ends `completed` / `inbound_closed`, and the row ends `closed` with an open follow-up
  (`follow_up_reason = 'closed'`).

An unlinked number is still refused with a hang-up, as before: the hold changes nothing there. The
inbound summary counts these calls apart (`account_on_hold` in `AgencyInboundSummary`, a `FILTER`
in `summaryTotals` beside the other closed causes; outside the rates, as every closed call is), and
its Calls tile says "· 40 while on hold" with a While on hold tile, when there were any (R7). Missed
rows show the cause.

### 7.4 Background work on hold (gate 4; TA10)

Each skip is an in-memory read through the seam (`allowsBackground`).

| Work | On hold | Already queued | Where |
|---|---|---|---|
| Post-call analysis (and talking style, which rides the same enqueue) | `maybeEnqueueAnalysis` returns right after the `agency_call_analysis` flag gate, logging `analysis skipped: account on hold` at debug. No job is made, no style place is taken, and `analysis_status` stays NULL, the same as analysis switched off: it says nothing about the call | Untouched: queued jobs finish. Manual and bulk summary retries are refused by the request gate | `analysis/bridge-analysis-hooks.ts` |
| Scheduled report subscriptions | The tick's subscription handler takes the reports-disabled skip right after the `agency_reports_enabled` check: no run, `next_run_at` moves to `nextRunAt(now)` (strictly after now), logged with `reason: 'on_hold'`. There is no new wire value or metric result. **No catch-up** (R6): after the restore the next send is the next period's, and a weekly report due during the hold is lost | Runs already made carry on (assembled, rendered, emailed) | `agency/reports/tick.ts` |
| On-demand report exports | Still run: the assembler and the renderer are untouched. The request gate's allow-list keeps the export POSTs | Run | (no change) |
| Automations: new runs | `readAutomationGate` answers false for a held tenant before the flag read. It cannot throw, so it does not fail open. This covers the outcome-save hook (disposition, DNC mark, lapsed wrap-up) and the campaign transition hook, including the hold's own auto-pause: no `campaign.paused` run | | `agency/integrations/outcome-hook.ts` |
| Automations: queued runs | The worker cancels each claimed run of a held tenant with the server reason `account_on_hold` and the line "the account is on hold". This happens before the flag read, so no flag is read and no key is opened (TA26). It is a stop, as with the flag off (MV39): nothing is replayed on restore (R5). It is counted as `agency_action_runs_cancelled_total{reason="account_on_hold"}` (TA28) | Cancelled | `agency/integrations/action-run-worker.ts` |

## 8. The apps (gate 5)

The server's 423 is the enforcement; everything in the apps is how the hold looks: a control that
is off says why, and a write the hold refused says so in one sentence.

**Fixed copy.** Each app keeps its own copy file (the console's `utils/tenantAccessCopy.ts`, the
app's `core/access/tenant_access_copy.dart`, the super admin's `tenantAccessCopy.ts`); the strings
are these.

| Use | Text |
|---|---|
| Control hint, tooltip and disabled title | Not available while on hold |
| A refused write | `TENANT_ACCESS_REFUSAL_MESSAGE` ("Not available while your organisation’s account is on hold.") |
| Staff banner | The super admin's message, then "On hold since 13 Dec 2026, 3:00 PM" |
| Agent banner | `view.message` (already the agent line) |
| Campaign status | Paused: account on hold |
| Stall label | Paused: account on hold |
| Missed cause | Account on hold |
| Automation run reason | Not run: the account was on hold. (TA41) |
| Automation pause words | paused because the account was put on hold (TA41) |

### 8.1 The super-admin screens

Where a super admin sees and changes an organisation's access. Root `apps/super-admin/src`.

**Where it shows.**

- **Tenants list** (`pages/super-admin/SATenantsPage.tsx`): an amber **On hold** chip beside the
  tenant's status when `access_level` is not `active`. A hold is not a `status` (TA1), so the two
  sit side by side: a suspended tenant can also be on hold.
- **Tenant page header** (`SATenantDetailPage.tsx`): the same chip, from `GET /super-admin/tenants/:id`'s
  `access_level`. A save on the Access tab refreshes it (a silent reload of the tenant).
- **Access tab** (`?tab=access`, `pages/super-admin/tenant-access/`): the summary and the form.

**The Access tab.**

| Part | File | What it does |
|---|---|---|
| Tab | `SATenantAccessTab.tsx` | Reads `GET …/access` (internal note and `set_by` included). The summary: **Active**, "Full access."; or **On hold**, "Read-only since {date}", the reason, "Set by {email}" ("a removed super-admin" when `set_by` is null), the internal note. A save answers the stored row, which replaces what is shown, and a success line says what happened |
| Form | `TenantAccessForm.tsx` | The level control and the hold's fields, below |
| Impact | `TenantAccessImpact.tsx` | The four counts from `GET …/access/impact`, as sentences; a failed read shows the error and Retry |
| Copy and rules | `tenantAccessCopy.ts` | `REASON_LABELS`, `DEFAULT_MESSAGES`, the restore confirm, and the pure rules the form uses: `messageAfterReasonChange`, `inferAgentMessageMode`, `agentMessageFor`, `impactSentences`, `holdStartedNote` |

**The level control** (a two-way radiogroup, Active / Read-only) picks what the account should be;
the button under it applies it (TA30).

| Stored level | Control on | Shows | Button |
|---|---|---|---|
| active | Active | "This account has full access…" | none |
| active | Read-only | The hold's fields | **Put on hold** → the impact confirm |
| read_only | Read-only (the default) | The hold's fields, filled from the stored row | **Save changes**, live only when the body would differ from the stored row; no confirm (the campaigns are already paused, TA33) |
| read_only | Active | "Note (optional)", "Only super-admins see this." | **Restore access** → "Restore full access? Paused campaigns stay paused until a supervisor resumes them." |

**The hold's fields.**

| Field | Rule |
|---|---|
| Reason | Required. Choosing one fills **Message to supervisors and admins** with its default only while the message is untouched, blank, or still exactly the previous reason's default (TA31). Text the operator typed, or a stored hold's own message, is never replaced (TA32) |
| Message to supervisors and admins | 1–500 after trim; a counter shows the trimmed length and turns red past 500 |
| Message to agents | Standard (sends `null`; the line `TENANT_ACCESS_STANDARD_AGENT_MESSAGE` is shown under it), Same as above (sends the message), Custom (sends its own text, 1–300, with a counter). On load the mode is read from the row: `null` is Standard, equal to the message is Same, anything else is Custom with its text in the box. A new hold starts on Standard |
| Internal note | Up to 2,000, "Only super-admins see this."; blank sends `null` |

The form checks these before anything is sent ("Choose a reason.", "Enter the message to agents, or
choose another option.", the length lines). The server's own refusals are shown on the form as the
neighbouring tabs show them: `saFetch` turns a 400 `{ error: 'Bad Request', details }` into the
field sentence (`message: Too big`), and a 404 reads "Tenant not found" (a failed first read of
the tab is a full `ErrorAlert` with Retry).

**The impact confirm** ("Put {tenant} on hold?", "Its users can still sign in, view and export their
data.") reads `/impact` when it opens. Confirm waits for the read; after a failed read it is still
allowed, with the error on screen, so a hold is never blocked by a count. The sentences are fixed,
with the singular for a count of one (TA34):

> 3 running campaigns will be paused. 2 calls in progress will finish. 12 agents online cannot take
> new calls. Callers to 4 inbound numbers will hear “Thank you for calling. This service is not
> available right now. Please try again later. Goodbye.”

The last sentence quotes `AGENCY_INBOUND_ON_HOLD_WORDS` (TA49), so it cannot drift from what callers hear.

After a hold the success line counts `campaigns_paused` ("Account put on hold. 3 campaigns
paused."); after a text change "Changes saved."; after a restore "Full access restored. Paused
campaigns stay paused until a supervisor resumes them."

**Copy.** The default messages are shown to the tenant's users, so they follow the console's copy
rules (simple Indian English, British spelling); the labels only the operator sees stay
operational. Counts are grouped the Indian way (1,25,000).

**Routes.** The four API functions are entries in `api/saRoutes.ts` (TA35).

### 8.2 The console

What a person in the console sees while their organisation's account is on hold, and how the
console knows. Root `apps/console/src`.

#### How the console knows (TA14, TA16)

No socket of its own and no request of its own. Four sources, one place that decides:

| Source | Where | What happens |
|---|---|---|
| The session | `contexts/AuthContext.tsx` keeps `access` (`SessionResponse.access`, `MeResponse.access`) on every session read | `TenantAccessContext` reads `access[currentTenantId]`: the hold's view, or none (active) |
| Any tenant-scoped answer | `api/client.ts` `apiFetch` reads `x-tenant-access` (the literal, for the CORS guard) | `noteTenantAccessHeader` emits when the value differs from the last one seen **for that tenant** (TA37); an answer with no header says nothing |
| A refused write | `apiFetch`, before it throws: 423 with body `code: 'tenant_read_only'` | Always emits, header or not (a null header means "on hold, version unknown", TA40) |
| The station frame | `hooks/useAgencyStation.ts`, `case 'tenant_access'` | The view is validated (`utils/tenantAccessFrame.ts`; a malformed one is logged as `tenant_access_malformed` and dropped), then `applyStationAccess(frame.access)` |

`api/tenantAccessSignal.ts` is the pub-sub (`emitTenantAccessSignal(header, tenantId)`,
`onTenantAccessSignal`, `resetTenantAccessSignal` for tests). The one listener is
`contexts/TenantAccessContext.tsx`:

- **A signal that disagrees** with the view on screen (`signalDisagrees`: `active` while a view is
  held; `read_only; v=…` with no view, another level or another version; a null header with no
  view) re-reads the session (`refreshSession`, `GET /auth/me`) **once**, 1 s after the first such
  signal (`REFRESH_DEBOUNCE_MS`); signals in that second join the same read. A signal that agrees
  does nothing, so a held account's every answer does not re-read. A value this build cannot
  parse says nothing. A signal for another tenant, or while signed out, is ignored.
- **The station frame** shows at once: its view replaces the session's until a session read
  started after it lands, and it schedules that read (TA38). The provider numbers each read it
  starts; the frame holds until a higher-numbered read lands, so a read already in flight when it
  came (from before the hold) never takes it off screen, and a failed read leaves it. The frame always carries the agent
  view (R3), so a staff member at the station sees the agent line for about a second, then their
  own.
- **Focus while held:** `window` `focus` and `visibilitychange` to visible schedule a read, so a
  restore shows on a page that makes no request of its own (still no new socket, TA16).
- **Sign-out** cancels a scheduled read and drops the frame; a read that lands after it changes
  nothing (`AuthContext`'s `refreshSession` keeps its answer only for the person it started for).
- **Raw fetches** (the customer file upload, the audio upload and read) report through
  `signalTenantAccess` (`api/client.ts`), as `apiFetch` does.
- **Outside the provider** (a component test, a page mounted alone) `useTenantAccess()` answers
  "not on hold" (fail open, TA36): the server still refuses.

The provider sits inside `GovernanceProvider` in `App.tsx`, around the router, so every route
(shell, station, `/dialer/*`) reads it. `useTenantAccess()` gives `{ view, readOnly,
applyStationAccess }`; `readOnly` is `levelBlocksWrites(view.level)`, exhaustive over the levels.

#### The banner (TA13)

`components/layout/TenantAccessBanner.tsx`: `role="status"`, no dismiss, nothing while active.

| Who | Reads |
|---|---|
| Staff (`audience: 'staff'`) | The super admin's message, then "On hold since 13 Dec 2026, 3:00 PM" (`formatOnHoldSince`; no date line when `since` does not parse) |
| Agent (`audience: 'agent'`) | `view.message` (the agent message, or the standard agent line), no date |

| Where | How |
|---|---|
| The console shell | `ConsoleLayout.tsx`, above `SupervisorAlerts`: a sticky amber strip |
| The agent station (`/station`) | `AgentConsolePage.tsx`, first in the station frame's banners (and the side view's): `appearance="station"`, a `StationBanner` of tone `problem` |
| The agent's `/dialer/*` pages | `App.tsx` `AgentFrame`, around the `ProductSurface` of each (home, performance, attempts, phone, reports, a report run, customer history, missed calls); they render outside the shell |

#### What is off while on hold (TA3, TA4, TA6, TA8)

The controls that start a call or work (the table) stay in place, disabled, with the title **"Not
available while on hold"** (`ON_HOLD_CONTROL_HINT`; TA39). Other writes (settings, New campaign,
contact upload, invites, templates, the DNC upload) stay enabled and answer with the refusal's
sentence when used (§8.2, "A refused write"): the server's 423 is the enforcement, and turning off
every form would add nothing. Leaving, hanging up, saving an outcome, Pause and Stop stay on
(TA3).

| Control | File | How |
|---|---|---|
| Start work (station 01), Start calls again (after a break) | `pages/agency/AgentConsolePage.tsx` | `disabled` and the title; the click handler and `startWork` also return. Enter on Start of day does nothing |
| Go available | `pages/agency/useAgencyConsole.ts` | `goAvailable` returns while `readOnly`; `readOnly` is on the console state |
| The `A` shortcut | `pages/agency/station/useStationShortcuts.ts` | Does nothing (recorded as an unused shortcut) |
| Wrap-up Redial | `hooks/useWrapupRedial.ts`, the station | `held` (offered and on hold): the button shows, disabled, with the title |
| My contacts: Call, Retry, Retry confirm, Call from a note | `components/agency/MyContactsPanel.tsx` | `disabled` and the title |
| Soft phone Call | `hooks/useSoftphone.ts` (`onHold`, `dialUnavailableReason`), `components/softphone/StationSoftphone.tsx` | The hint is the dial's first reason (before a call starts; a call already on finishes): `aria-disabled` as the station does (AS1), the title, the hint under the pad; a click and Enter do nothing |
| Missed calls: Call back, Mark handled, Reassign (and its Save), Reopen, Claim | `components/agency/inbound/MissedCallsList.tsx` | `disabled` and the title (R9) |
| Campaign Start and Resume (Pause and Stop stay) | `pages/agency/campaign-detail/CampaignDetailHeader.tsx`, `useCampaignLifecycle.tsx` | The control's `disabledReason` becomes the hint (the title and the reason beside it); `runAction` returns for start and resume |
| Live floor campaign card's Start or Resume | `pages/agency/live-floor/CampaignsPanel.tsx` | `lifecycle.heldReason(action)`: disabled with the title |

#### A refused write (TA5)

The 423 body's `message` is already `TENANT_ACCESS_REFUSAL_MESSAGE`, and `ApiError.message` is the
body's message, so every catch path that shows `err.message` (or `getErrorMessage`) already reads
right. The paths that word a refusal by its code (AS15) or show fixed copy answer the hold first:

- `api/client.ts`: `isTenantReadOnlyError(err)` (read by shape: a numeric `statusCode` and
  `details.code`), and `apiErrorMessage(err, otherwise)`.
- `utils/agency/stationCopy.ts`: `tenant_read_only` first in the help, leave, presence, join,
  soft-phone switch, back-to-calls, break, hang-up, DNC, redial and save lines; the switch line
  for a rejoin keeps "You left {name}, but this work did not open." before it.
- `utils/softphone/refusalCopy.ts` (an `unknown` refusal whose `raw_code` is `tenant_read_only`),
  `utils/agencyMyContactsCopy.ts` `agentRetryRefusal`, `utils/agencyDncCopy.ts` (hang-up adds
  "You are still connected."), `utils/listen/listenCopy.ts`, `api/abandonClips.ts`,
  `api/analysisRetry.ts`, `api/integrations.ts`.
- Inbound: `api/inbound.ts` `InboundRefusal.held`, read by `inboundRefusalCopy`, the missed calls'
  reopen, reassign and claim copy, and `hooks/useInboundCall.ts`.

#### "Paused: account on hold" (TA7)

- `pages/agency/AgencyCampaignStatusBadge.tsx`: a paused campaign with `pause_reason =
  'account_on_hold'` reads **Paused: account on hold** while the account is on hold, with a tooltip
  saying it stays paused after a restore until someone resumes it, and **Paused while on hold**
  once access is restored ("Access is restored: resume the campaign to start calls again.", TA50);
  `agencyCampaignStatusLabel(status, pauseReason, onHold)` gives the same words (the lifecycle
  toast). Passed by the campaign header, the campaigns list row, the active campaign card,
  Analytics and the contact page. The live floor's card has no `pause_reason` on its read, so it says Paused.
- Insights: `CampaignFacts` ("Paused automatically: your organisation’s account was put on hold.
  Calls start again only after access is restored and you resume the campaign.") and
  `InsightsHeadline` ("Paused by The account hold").
- Activity log: `agency_campaign.auto_paused` with that reason reads in those words, never
  "Reason: account_on_hold".
- The health strip's stall label and advice follow the hold (TA50): "Paused: account on hold" and
  "Paused automatically — your organisation’s account is on hold." while it lasts, then "Paused
  while on hold" and "Paused while your organisation’s account was on hold. Access is restored:
  resume the campaign to start calls again." (`stallLabel`, `stallCopy`'s `onHold`), on the strip,
  Home's Needs you now, the floor and campaign cards and Insights' stall line. Insights' Paused panel
  says "Access is restored: resume the campaign to start calls again." in place of "Calls start again
  only after access is restored…" (`accountHoldPause`). `STALL_ROUTE` was reviewed and kept.
- The station's No calls right now line reads "Calls are paused while your organisation’s account
  is on hold." while held (`ON_HOLD_STATION_PAUSED`, `noCallsSubtitle`), and the agent's home reads
  a paused campaign as "Paused: account on hold" (`workStatus`, `workTile`; TA50).

### 8.3 The agent app

How the Flutter agent app (`apps/mobile`) shows an organisation's account on hold and stops the
agent starting work it would only be refused. Root `apps/mobile/lib`. The wire types are
`packages/agency_wire`'s (§4.1).

#### What the agent sees

- **The banner** (`TenantAccessBanner`, `features/station/parts/banners.dart`): the hold's
  `message`, which for an agent is the agent message or the standard line
  (`TENANT_ACCESS_STANDARD_AGENT_MESSAGE`). A user who is staff in that workspace (any non-agent
  membership, TA13) sees the super admin's message and, under it, "On hold since 13 Dec 2026,
  3:00 PM" (d MMM yyyy, h:mm a, the phone's zone). Amber, a live region (the web's
  `role="status"`), with no close button: it stays while the hold does and goes the moment access
  is restored. Never the reason, never the internal note (the server sends neither to an agent).
- **Where it shows:** on every screen: first under the band on every station screen
  (`StationPage`), and on the soft phone when the station is switched to it; My campaigns (under
  the header); the pre-flight (first in the body); the Phone tab (above whatever it shows); Missed
  (above the filters, in the Calls tab and the on-duty sheet); My contacts (above the counts); My
  calls (above the chips); customer search and customer history; My performance; Me.
- **Controls turned off**, each with "Not available while on hold" beside it (`OnHoldNote`, or the
  screen's own reason line where it has one; TA45):

| Screen | Control | Why |
|---|---|---|
| My campaigns | Enter station (Back to your station stays; so does Enter station for the campaign the agent is live on, TA48) | A new join is refused (TA48) |
| Pre-flight | Start work (on for the campaign the agent is live on: it rejoins without going ready, TA48) | Join and go ready (TA47) |
| Station: Start of day | Start work | `available` is refused |
| Station: On break, Break over | Start calls again (Finish work for today stays) | `available` |
| Station: Paused (left the app) | Start calls again (Take a break instead stays) | `available` |
| Station: What happened? | Call again (Save stays) | `redial` is refused |
| Station: No calls right now | (the line) "Calls are paused while your organisation’s account is on hold." in place of "for a short while" or "have not started yet" (TA50) | The hold has no end |
| Phone tab | Open the soft phone, unless the agent's live soft-phone session in this account is named (`liveHere`; Use it on this phone and Close it there stay on: both rehydrate or end a live session, TA48) | A new soft-phone session is refused |
| Soft phone (Phone tab and station) | Call, and the pad's Go | Soft-phone call create |
| Missed | Call back, Mark handled (Open tab), Reopen (Handled tab), Claim (Team view); the line shows on every row | Call back starts a soft-phone call; the server refuses handled, reopen and claim (§7.1, "Denied by default"), and the console turns them off (TA46) |
| My contacts | Call (the call gate closes with the line; the buttons go, as for any closed gate), Retry not reached, Retry selected | `POST /proxy/agency/my-contacts/:contactId/call`, `POST /proxy/agency/my-contacts/retry` |
| My calls, To follow up | Call back, Mark handled; the line on each row | As Missed (TA46) |
| My campaigns | (the line) a paused campaign reads "Paused: account on hold" (TA50) | The wire has no pause reason; on hold, the hold is why |
| Me, ring settings | Send a test ring (the ring toggle stays: registering the phone is allowed) | `…/push-devices/:deviceId/test-ring` is refused |

  Everything TA3 allows stays on: hang up, mute, notes, outcome and Save, Don't call again, a
  break, leave, Need help, an inbound call's campaign. A live session is rehydrated whatever the
  hold (TA48): the session-gone reconnect, the soft phone's resume at start or return, and the
  ring station's first join all still go out. A ring station whose join failed is not retried
  every 30 s while on hold (each would be refused and read the session); it is asked for again on
  restore. Missed's actions are all off, as on the
  console: a button the server always refuses is not offered.
- **A refusal says the server's words.** A 423 `tenant_read_only` shows
  `ApiHttpError.userMessage`, which is the server's `TENANT_ACCESS_REFUSAL_MESSAGE`. Screens that
  word refusals by code ask `onHoldRefusal(error)` first: the station's Start work, Start calls
  again, Call again and its generic action line (`stationErrorCopy`), the join (pre-flight), and
  Missed's Reopen. Elsewhere the screens already showed the server's sentence for a code they do
  not know (the soft phone's `refusalCopy`, Missed's Mark handled and Claim, My contacts' Call and
  Retry). A refusal is what the agent sees when the app has not yet heard of the hold (no frame,
  no header since it began); once it has, the controls are off and nothing is sent. This is the
  one place the station shows a server sentence (AS15's exception, documented on
  `stationErrorCopy`).
- "Not available while on hold" says "available" in plain English, not the agent state; it is the
  fixed string (§8), kept in `TenantAccessCopy` outside the station's jargon-checked copy.

#### How the app knows (`core/access/tenant_access.dart`)

| Piece | What it does |
|---|---|
| `sessionAccessProvider` (`core/session/session_store.dart`, `SessionAccessStore`) | The session's `access` map and the workspace the app is in. Memory only, never on the device (TA42). The app gate adopts the map from `POST /auth/session` (and the invite claim), enters the workspace it picks, enters none when the agent must pick, and clears it on sign-out |
| `tenantAccessProvider` | The current workspace's `TenantAccessView`, or null when active. The banner reads it |
| `tenantOnHoldProvider` | `tenantAccessProvider != null`. The controls read it |
| `TenantAccessSync` (`tenantAccessSyncProvider`) | Keeps the map current from three signals, below. Reads `GET /auth/me` (`SessionApi.me`, not tenant-scoped) and adopts its `access` whole |
| `ApiClient.onTenantAccess` | Every tenant-scoped answer's `x-tenant-access` header, and every 423, reported with the workspace the request was sent for (`TenantAccessSeen`). Wired on the app's client and on every client built from it (the station's and the soft phone's per-account clients, the per-workspace account list). A sink that throws never fails the request |
| `stationTenantAccessSinkProvider` (`core/station/station_deps.dart`) | Where the station controller sends the `tenant_access` frame |

**The three signals (TA16):**

1. **The station frame** (`TenantAccessFrame`, `StationEvent.tenantAccess`): applied at once to the
   workspace the agent is in (null is restored), so the banner and the controls change on the
   frame, not a round trip later. Then the session is read again, so a user who is staff there gets
   their own view (R3, TA44). Nothing on the station itself changes: a call in progress finishes,
   an available agent stays available (no calls come: the campaigns are paused, TA7) and the server
   refuses the next `available`.
2. **The header** (TA43): only a change per workspace is looked at; one that disagrees with what
   the app holds (`active` while it holds a hold, or another version) reads the session again. An
   unreadable header is ignored. The grammar is the contract's (`parseTenantAccessHeader`, ported
   here because `agency_wire` has no header helper).
3. **A 423 `tenant_read_only`**: reads the session again, so a hold the app had not heard of shows
   after the first refused press.

Reads coalesce (one out at a time, one more after it if asked meanwhile). A read that started
before a frame is dropped (a generation count), so an answer from before the hold never undoes the
frame; the frame's own read follows. A failed read changes nothing and logs at warn; the next
signal tries again. A 401 on it goes to the gate as any other.

Off the station, a restore reaches the app on its next tenant-scoped request (the header says
`active`): opening My campaigns, Missed or My contacts, or pulling to refresh. The app adds no
polling of its own (TA16).

## 9. Tests

Paths starting `test/` are under `apps/server/`. Integration files marked "rest
lane" run in `INTEGRATION_LANE=rest`.

### 9.1 The foundation

| What | Where |
|---|---|
| The vocabularies, copy, header parser, type-level shapes | `packages/contracts/test/tenant-access.test.ts`, `errors.test.ts`, `agent-fixtures.test.ts`, `stall.test.ts` |
| The table's CHECKs, cascade, SET NULL, the pause and closed-cause CHECKs, down and up | `packages/db/test/integration/db/tenant-access-migration.test.ts`, `baseline-down-up.test.ts` |
| The repository (upsert keeps `since`, the lock, the email, delete, impact) | `packages/db/test/integration/repositories/tenant-access.repository.test.ts` |
| Views, header, session map, the super admin view | `test/unit/tenant-access/views.test.ts` |
| The IPC form | `test/unit/tenant-access/types.test.ts`, `test/unit/cluster/ipc-protocol.test.ts` |
| The cache, the reload, the set and restore order | `test/unit/tenant-access/tenant-access.service.test.ts` |
| The wiring | `test/unit/bootstrap/platform.test.ts`, `test/unit/cluster/child-mains.test.ts`, `test/unit/cluster/media-child-invalidations.test.ts`, `test/unit/seams/tenant-access-gate.test.ts` |
| The stall | `test/unit/agency/campaign-health.test.ts`, `insights.test.ts`, `insights-health.test.ts` |
| The super-admin routes, both audit rows, `access_level` | `test/integration/api/super-admin-tenant-access.test.ts` (rest lane) |
| The session's and `/me`'s `access` | `test/integration/api/auth.routes.test.ts` (rest lane) |
| The Dart mirror | `apps/mobile/packages/agency_wire/test/{platform,station,fixtures,literals}_test.dart` |

### 9.2 The request gate, auto-pause and the station frame

| What | Where |
|---|---|
| The decision table; the gate on a real route (header, 423 body, handler not run, no service → allow) | `test/unit/tenant-access/request-gate.test.ts` |
| Every key a registered route, no GET, the pinned list, every registered write and every served console write classified | `test/unit/tenant-access/write-allow-list.test.ts` (with `test/helpers/tenant-access-write-classification.ts`) |
| `startAgency` registers the hook and the relay; the stop clears the hook | `test/unit/bootstrap/agency-tenant-access-wiring.test.ts` |
| Through the real app: 423 on join, resume, a manual call, an invite; 2xx on an outcome in wrap-up, pause, customer search and export; ring accept not refused; GETs; the header on both; an active tenant unaffected; invite claim 423; every denied route 423 and no allowed route 423; `/auth/me` audiences | `test/integration/api/tenant-access-gate.test.ts` (rest lane) |
| The frame after `ready`, on a change, `null` on restore; none for an active tenant | `test/integration/api/tenant-access-station-frame.test.ts` (rest lane) |
| The hold hook: running campaigns paused `account_on_hold` (every account), stopping, a supervisor pause and another tenant untouched; a text change pauses nothing; restore resumes nothing; the pause's UPDATE changes nothing without the `tenant_access` row, so a restore committed elsewhere and a resume after it are not overwritten | `test/integration/agency/account-hold-pause.test.ts` (rest lane) |
| The return from the soft phone on hold (TA51): a queued switch withdrawn (200, state unchanged); a started break refused 423 with the gate's body, still `break` in Redis and the row, no audit row, no frame; active again, it returns | `test/integration/api/softphone-routes.test.ts` (rest lane) |
| The reconciler: paused and relinquished in one pass, agents told, audited, no dial; idempotent; re-paused after a resume; led again once restored and resumed | `test/integration/agency/tenant-access-pacing.test.ts` (rest lane) |

### 9.3 The bottom guard, inbound and background

| What | Where |
|---|---|
| The bottom guard: a held tenant's bridged and unbound dials throw `tenant_read_only` / 423 with the refusal message, and neither `admitBridgeCall`, the recording-ceiling read, the insert nor the carrier is called (spied). An active tenant and the unwired seam dial as before | `test/unit/core/bridge-tenant-access-guard.test.ts` |
| The reject reason in the seam union | `test/unit/core/webrtc-bridge-seam-contract.test.ts` |
| `classifyDialRefusal` reads it as `tenant_read_only`, not capacity or a carrier account | `test/unit/core/dial-refusals.test.ts` |
| The paced dialler returns the contact at once, uncharged, pauses nothing, breaker not called | `test/unit/agency/dialer-carrier-refusals.test.ts` |
| The breaker counts it in neither streak | `test/unit/agency/carrier-refusal-breaker.test.ts` |
| `manualDialFailureFor` → `tenant_read_only`; the refusal's message | `test/unit/agency/softphone/manual-dialer-rules.test.ts` |
| The soft phone call route answers 423 with exactly `TenantAccessRefusalBody` | `test/unit/agency/softphone-internal-routes.test.ts` |
| Inbound on hold, both branches: spoken closed, Missed row `account_on_hold`, no stream, no voicemail, ahead of `credential_inactive`; another tenant's hold leaves this one alone | `test/integration/agency/inbound-account-on-hold.test.ts` (rest lane) |
| Background: no analysis job (NULL status) while the active tenant's is made, a queued job untouched; a report period skipped with `next_run_at` advanced and no catch-up; an on-demand export assembled and sent; a queued automation run cancelled `account_on_hold` with no send and no flag read; `readAutomationGate` false on hold with automations on | `test/integration/agency/tenant-access-background.test.ts` (rest lane) |

### 9.4 The super-admin screens

| What | Where |
|---|---|
| Reason pre-fill, mode inference, what each mode sends, impact sentences, copy tables | `apps/super-admin/src/__tests__/pages/tenantAccessCopy.test.ts` |
| The tab on the page: pre-fill only while untouched, the 500 counter, the mode read back, the impact confirm and the PUT body, Save changes, the restore confirm and its body, the 400 and 404 | `apps/super-admin/src/__tests__/pages/SATenantAccessTab.test.tsx` |
| The list chip | `apps/super-admin/src/__tests__/pages/SATenantsPage.test.tsx` |
| The four API functions hit the four `saRoutes.ts` entries, each registered on the server | `apps/super-admin/src/__tests__/api/saRoutes.test.ts`; `test/unit/api/agency-route-table.test.ts` |

### 9.5 The console

| What | Where |
|---|---|
| `apiFetch` signals on a header change (per tenant, not on a repeat, not with no header) and on every 423 `tenant_read_only`, not on another 423; a throwing listener breaks nothing; `isTenantReadOnlyError`, `apiErrorMessage` | `apps/console/src/__tests__/api/tenantAccessSignal.test.ts` |
| The view from the session; one debounced re-read; no re-read for an agreeing signal; restore and version change re-read; another tenant and signed out ignored; focus and `visibilitychange` only while held; the station frame at once, kept through a read already in flight and a failed read, yielding to the next read; sign-out cancels the scheduled read and drops the frame; `signalDisagrees`; fail open | `apps/console/src/__tests__/contexts/TenantAccessContext.test.tsx` |
| Banner: nothing while active, staff message and "On hold since 13 Dec 2026, 3:00 PM", agent line with no date, the station form; badge "Paused: account on hold", and "Paused while on hold" after a restore | `apps/console/src/__tests__/components/TenantAccessBanner.test.tsx` |
| Station: banner, Start work and Start calls again disabled with the title, Enter and A inert, wrap-up Redial off; the hold's No calls line; the `tenant_access` frame holds and lifts it and re-reads; a malformed frame ignored |
| The banner in the shell and on all eight `/dialer/*` routes (the real route table) | `apps/console/src/__tests__/components/ConsoleLayout.tenantAccess.test.tsx`, `apps/console/src/__tests__/routing/appAgentFrameBanner.test.tsx` |
| My contacts' Call, Retry, Retry confirm and Call with this note; the live floor's Resume; `goAvailable` and `endBreak` send nothing; agent home's paused line; a refresh after sign-out does not sign back in; raw fetches signal | `MyContactsPanel.test.tsx`, `HomePage.test.tsx`, `useAgencyConsole.test.ts`, `agentHome.test.ts`, `AgentHomePage.test.tsx`, `AuthContext.test.tsx`, `tenantAccessSignal.test.ts` | `apps/console/src/__tests__/pages/AgentConsolePage.tenantAccess.test.tsx` |
| Soft phone Call off with the title and the reason, click and Enter do not dial | `apps/console/src/__tests__/components/SoftphoneScreen.test.tsx` ("while the account is on hold") |
| Campaign Start and Resume off with the reason, Pause and Stop on; the badge | `apps/console/src/__tests__/components/CampaignDetailHeader.test.tsx` ("while the account is on hold") |
| Missed calls: Call back, Mark handled, Reassign, Reopen, Claim off with the title; a refused write reads the hold's sentence | `apps/console/src/__tests__/pages/MissedCallsPage.test.tsx` ("while the account is on hold") |
| Refusal copy (station lines, Return to campaign (TA51), soft phone, My contacts, inbound) and the activity log's auto-pause | `apps/console/src/__tests__/utils/tenantAccessCopy.test.ts` |
| The inbound summary's Calls tile counts calls while on hold apart ("· 40 while on hold"), with its tile, only when there were any (R7); the server's count | `apps/console/src/__tests__/pages/InboundSummaryPage.test.tsx`, `test/integration/api/inbound-missed-work.test.ts` (rest lane) |
| `x-tenant-access` is exposed to a cross-origin console | `test/unit/api/middleware/cors.test.ts` |

### 9.6 The agent app

| What | Where |
|---|---|
| `isTenantReadOnly`, `onHoldRefusal`, the client's sink (header, 423, unscoped, a throwing sink), the header grammar, agreement, the session's access through the real gate (adopt, another workspace, switch, sign-out), header-driven and 423-driven reads (and no read for an agreeing or repeated header), a failed read, the frame (at once, null restores, a staff view after the read, an older read dropped, no workspace), `SessionApi.me`, the since format | `apps/mobile/test/core/access/tenant_access_test.dart` |
| The frame through the real station core reaches the app's access; a refused Start work, end of break and join show the server's sentence and read the session | `apps/mobile/test/core/station/station_tenant_access_test.dart` |
| The banner's audiences (agent line only; staff message and since), live region, no close; the station's Start work, Start calls again (break and paused) and wrap-up Call again off with the line, and on again after a restore; the paused line on hold (TA50) | `apps/mobile/test/features/station/station_tenant_access_test.dart` |
| The Phone tab: Open off, but on with a live session here; Use it on this phone and Close it there on; the soft phone's Call and the pad's Go do nothing; restored, they work | `apps/mobile/test/features/softphone/phone_tenant_access_test.dart` |
| My campaigns from a session on hold: banner, Enter station off (on for the live campaign), the paused line; restored, on | `apps/mobile/test/features/campaigns/campaigns_tenant_access_test.dart` |
| On hold a live session is rehydrated: the campaign and soft-phone reconnects; a new soft-phone session shows the server's words | `apps/mobile/test/core/station/station_tenant_access_test.dart` (group "on hold, a live session is rehydrated…") |
| The ring station on hold: the first join goes out, no retry after a 423, a join on restore | `apps/mobile/test/core/station/station_away_ring_test.dart` (group "the account on hold") |
| The soft phone's resume on hold; `liveHere`; the live campaign named, not another account's | `apps/mobile/test/core/softphone/softphone_controller_test.dart` (group "the account on hold…") |
| Return to campaign refused 423 on hold once the break has started (TA51): the server's sentence, the soft phone kept | `apps/mobile/test/core/station/softphone_host_test.dart` |
| Pre-flight: Start work off with the banner (TA47) and on after restore; on for the live campaign with no go-ready intent | `apps/mobile/test/features/preflight/preflight_screen_test.dart` |
| My calls' follow-up Call back and Mark handled; Me's test ring; the banner on My calls, performance, customer search and history, Me | `calls_screen_test.dart`, `ring_settings_card_test.dart`, `performance_screen_test.dart`, `customer_history_screens_test.dart`, `me_screen_test.dart` |
| Missed: banner; Call back and Mark handled (Open), Reopen (Handled) and Claim (Team) off with the line, sending nothing; on again after a restore; before the app knows, a refused Mark handled or Reopen shows the server's sentence | `apps/mobile/test/features/missed/missed_calls_screen_test.dart` (group "the account on hold") |
| My contacts: banner, the gate's line, no Call, Retry off; a refused Call shows the server's sentence | `apps/mobile/test/features/contacts/my_contacts_screen_test.dart` (group "the account on hold") |

### 9.7 Mutation checks

The guards of the bottom guard, inbound and background were each broken, watched turn their named
test red, and restored:

| Break | Red |
|---|---|
| The guard moved below `admitBridgeCall` | `bridge-tenant-access-guard` (both refusal cases: the admission spy was called) |
| The inbound check dropped, `onHold` always false | `inbound-account-on-hold` (3 of 4; the fourth is the no-hold control) |
| `onHold` dropped from the spoken-message condition only | `inbound-account-on-hold` (route and closed-cause cases) |
| `account_on_hold` moved below `credential_inactive` in the chain | `inbound-account-on-hold` (closed-cause order case) |
| The analysis skip dropped | `tenant-access-background` (analysis case) |
| The report tick skip dropped | `tenant-access-background` (both report cases) |
| The worker's hold cancel dropped | `tenant-access-background` (automation run case) |
| `readAutomationGate`'s hold check dropped | `tenant-access-background` (gate case) |
| `tenant_read_only` removed from the dialler's `return_now` arm | `dialer-carrier-refusals` |
| The 423 branch removed from `softphoneRefusalBody` | `softphone-internal-routes` |
| `classifyDialRefusal`'s arm removed | `dial-refusals` |
| `manualDialFailureFor`'s arm removed | `manual-dialer-rules` |
| The breaker mapping `tenant_read_only` to `account` | `carrier-refusal-breaker` and `dialer-carrier-refusals`. Removing its explicit `null` arm changes no behaviour: the classification falls through to null anyway |
| The hold check dropped from `returnFromSoftphone` (TA51) | `softphone-routes` (the TA51 case: the started break's return answered 200 `available`) |
| The `EXISTS` on `tenant_access` dropped from `pauseForAccountHold` | `account-hold-pause` (the statement case and the restore-then-resume case) |
| `backToCallsRefusedLine`'s `tenant_read_only` arm dropped (console) | `tenantAccessCopy` (the station's lines) |
| The app's soft-phone status refusal no longer falling back to the server's sentence | `softphone_host_test` (the TA51 case) |
| The on-hold part dropped from the inbound summary's Calls tile (console) | `InboundSummaryPage` (the on-hold case) |

## 10. Build status

**Phase 1 is built**, all six work packages merged on 2026-12-13:

| Package | What |
|---|---|
| (a) Foundation | Contracts, `0101_tenant_access.sql`, repository, service, seam, relay, super-admin routes, session `access`, CORS, audit catalogue, the consumers the compiler named, the Dart mirror (§3–§6) |
| (b) Request gate and auto-pause | The 423 gate and its allow-list, the header, the invite claim refusal, `account-hold-pause.ts` and the hold hook, the pacing reconciler, the station frame (§5.1, §7.1, §7.2) |
| (c) Bottom guard, inbound and background | `placeOutboundLeg`'s guard and its callers, inbound's closed message, analysis, scheduled reports, automations (§7.2–§7.4) |
| (d) Super-admin console | The Access tab, hold and restore, the On hold chip (§8.1) |
| (e) Console | The session, header and frame signals, the banner, the controls turned off, the refusal copy, "Paused: account on hold" (§8.2) |
| (f) Agent app | The banner, the controls turned off, the three signals (§8.3) |

Not yet run against a real carrier, a real Firebase sign-in or a deployed environment, like the
rest of the application.

**Review fixes.** Two independent reviews (one hunting for ways round the hold, one for
correctness everywhere else) were fixed before hand-over:

- A non-canonical `X-Tenant-Id` (`{uuid}`, no hyphens) found the membership but missed the
  access cache, so platform writes went through for a held tenant. `tenantContextMiddleware` now
  refuses a malformed `X-Tenant-Id` or `X-Account-Id` with the agency plugin's 400
  (`api/middleware/scope-header-shape.ts`, shared by both plugins), and the gate keys on the
  canonical id. A malformed `X-Account-Id` on agency routes is now 400, not 403.
- The 30 s reload skipped the tenant applied last (`>=` for `>`), so a row changed out of band for
  it was never picked up.
- A media worker reloads once more after it reports ready, so a change broadcast while it started
  is not missed.
- `0101`'s Down rewrites an `account_on_hold` inbound row to `switched_off`; a NOT VALID CHECK is
  still enforced on UPDATE, so the row would otherwise refuse every later update.
- A restore of a tenant that is already active writes no audit row.
- The super-admin form refuses "Same as above" when the message is over the agents' 300
  characters; with no campaign in `campaigns_paused` it says "Any running campaigns are paused
  within a few seconds." (the reconciler may have paused them first).
- The console and the agent app re-read after a failed session read instead of ignoring the next
  identical header; the app re-reads on resume while held, drops a read started before sign-out,
  and treats only `read_only` as on hold (an unknown future level leaves its controls on).

**The third review.** Four fresh reviews (the proposal traced to the build, the server, the
three apps, the tests and CI) were fixed:

- A station reloaded or reconnected mid-call or in wrap-up could not get its call back: the join
  and the soft-phone open were refused. Both now pass the gate and rehydrate only a live session
  (TA48); the agent app lets its reconnects, Open with a live session, Use it on this phone and the
  live campaign's Enter station through, and stops retrying a ring station's join while held.
- A caller to a held organisation was told to call again in opening hours; they now hear the
  proposal's words (TA49).
- "Calls are paused for a short while" on the station, "Paused by your supervisor" on the agent's
  home and "Paused: account on hold" after a restore are now the hold's words (TA50).
- An upper-case tenant id in a super-admin route cached the hold under a key no gate read: the
  service and the routes key the canonical id.
- Two writes in one millisecond shared a version, so the second looked like no change: each write
  moves `updated_at` on by at least a millisecond.
- A restore that landed while the hold hook was pausing campaigns let it go on: each pause
  re-reads the gate.
- The gates and the super-admin schema are exhaustive over the levels (§6), so a new level does
  not compile until decided.
- The console's station frame could be undone by a read already in flight; a refresh landing
  after sign-out could sign the person back in; raw fetches skipped the signal.
- The banner shows on every screen of the agent app; My calls' follow-up actions and Me's test
  ring are off on hold.
- The super-admin form moves focus with the arrow keys and announces its counters only near the
  limit; the audit page names the two actions.
- Guard tests added for the banner's placement and the controls that had none; stale ruling
  citations and docs corrected.

**The PR's review.** Three findings on the server's side were fixed:

- The return from the soft phone is on the allow-list for withdrawing a queued switch, but once the
  soft-phone break had started it made the agent `available` on hold, the transition the
  `available` route is refused for, while a campaign the hold had not paused yet could still offer
  them a call. It now refuses 423 in that case, before anything is written (TA51); the console's
  Return to campaign now shows the hold's sentence (it showed a generic line), and the app's
  already did.
- The hold's pause read the gate and then ran an UPDATE that did not look at `tenant_access`, so a
  restore committing between the two (and a supervisor resuming straight after it) could be
  overwritten. The UPDATE now requires the hold row in the same statement (§7.2).
- The inbound summary counted calls closed `account_on_hold` in `calls` but in none of its parts.
  It now counts them apart, end to end (R7, §7.3).

**Accepted as they are.**

- Someone invited before the hold who signs in with Google using the invited address adopts the
  invite's pending identity (`POST /auth/session`) without the claim's check (TA17 covers the
  token claim only). Their membership was made active when they were invited, so they read like
  any member of a held organisation and can change nothing: the gate refuses every write.
  Someone who accepts an invitation to their mobile number at the same route is the same case
  (`docs/mobile-number-sign-in.md` MN6); the claim of its link is refused.
- The console's read-only raw fetches (exports, recordings) do not report the header; the next
  `apiFetch` does.
- The agent app knows of a live session from its last session read (at most five minutes old on
  return to the app); a stale one shows the server's refusal when used.

- While an account is on hold, notes and Do Not Call can still be changed on its earlier calls. A
  note is a harmless edit to the tenant's own records, and adding a number to Do Not Call only
  protects the customer, so neither is refused.
- A dial already sent to the carrier when the hold lands is not recalled. VoiceLink queues a lead
  and gives no way to withdraw it (`VoicelinkAdapter` has no `cancelDialRequest`), so a customer
  may still be rung after the hold, and that call goes ahead like any call in progress. Open for
  the owner: if VoiceLink can delete a queued lead, keep its queue id as the leg's provider request
  id and cancel queued legs on hold.
- The tenant access seam and the request gate let everything through while the process has no
  service; boot builds and loads it before voice, agency, the media workers and `listen`, and a
  media worker loads it again after it reports ready (`tenant-access-boot-order.test.ts`).

## 11. Not built yet

Phases 2–4 of the proposal the owner approved:

| Phase | What | To settle first |
|---|---|---|
| 2 | A notice-only level (`notice`, reserved by TA2) and freezing an account at a set time | What `notice` allows, as a ruling (§6) |
| 3 | Feature entitlements: a separate commercial switch alongside the rollout flags | |
| 4 | An IP allow-list | Three things: agents on the phone app; the real client address behind the proxy (`TRUST_PROXY_HOPS`, `docs/operations.md`); carrier callbacks never blocked |

Also not built:

- `locked`, the other level TA2 reserves; none of the phases above builds it yet.
- A refused invite claim in `invite_claims_total` (TA24).
- The live floor's campaign card reads Paused, not "Paused: account on hold": its read has no
  `pause_reason` (§8.2).
