# Security hardening (SEC)

The fixes for the 19 Dec 2026 security audit, read from the code on `main` at b921c15. The
audit's 35 findings (F1–F35) are listed below with the section of this doc that answers each.
Every ruling here has an ID (SEC1, SEC2, …) that code comments cite, the way they cite B16 or
Q6. Each section owns its own range of IDs so that work on several sections can merge cleanly.

## Product rulings (Manas, 2026-12-19)

- **SEC-A. DNC override (F1):** only supervisors and above may call a DNC-listed number from the
  soft phone. An account setting, off by default, lets an admin allow agents again. Overrides are
  capped per person per day, audited and alerted.
- **SEC-B. Calling-hours ceiling (F2):** every call, with or without a campaign, is held to a
  platform ceiling of 8 AM–7 PM in the customer's local time. A super-admin may set a different
  ceiling per tenant. No campaign window or note can widen it. Overriding a closed campaign
  window needs a supervisor.
- **SEC-C. Retention (F13):** production purges calls, contacts, rosters, analyses and promises to
  pay after 180 days by default; a super-admin can set a different period per tenant. An "erase
  this number" action is added.
- **SEC-D. Abandonment ceiling (F14):** an account admin may set an abandonment ceiling up to 10%.
  Only a super-admin can allow more for a tenant, and that change is audited.

## Findings and where they are answered

| Finding | Summary | Section |
|---|---|---|
| F1 | Any agent can call a DNC-listed number with a note | §1 |
| F2 | Calling hours skipped on untagged calls; note override; no ceiling | §1 |
| F3 | Firebase emulator switch not refused in production | §2 |
| F4 | No destination-country limit (toll fraud) | §1 |
| F5 | Remove revokes one seat; live station keeps getting calls | §2 |
| F6 | Super-admin is password-only | §3 |
| F7 | No browser security headers | §4 |
| F8 | VoiceLink recordings are permanent public links | §5 |
| F9 | Tokens in nginx access logs | §4 |
| F10 | Large CSV uploads can exhaust the server's memory | §5 |
| F11 | Vulnerable runtime dependencies (ws, zod, fastify) | §7 |
| F12 | PostHog autocapture can send customer data | §4 |
| F13 | Data kept forever; no erasure | §6 |
| F14 | Abandonment ceiling can be set to 100% | §1 |
| F15 | Audit trail gaps (buffer drops, DNC delete, recording playback) | §6 |
| F16 | Long-lived AWS key with broad S3 reach | §7 |
| F17 | Third-party Actions pinned by tag next to the signing key | §7 |
| F18 | Server does not enforce session age or revocation | §2 |
| F19 | Call tokens accepted unchecked during a Redis outage | §5 |
| F20 | Invites below supervisor claimable by any email | §2 |
| F21 | Agent DNC marks are campaign-scoped by default | §1 |
| F22 | Insights CSV built in the browser has no formula guard | §4 |
| F23 | Prompt injection into call analysis | §5 |
| F24 | Inbound caller identified by caller ID alone | §5 |
| F25 | Call notes left in localStorage after sign-out | §4 |
| F26 | App runs as the database owner | §7 |
| F27 | pg error `detail` can carry phone numbers into logs | §6 |
| F28 | Android MainActivity acts on ring extras from any app | §8 |
| F29 | Avatar URLs load from anywhere (tracking) | §4 |
| F30 | Two agents can dial one number at once | §1 |
| F31 | Infrastructure housekeeping | §7 |
| F32 | Remove succeeds while the membership cache is stale | §2 |
| F33 | Credential key sits beside the database URL | §7 |
| F34 | No per-tenant spend alerting | §7 |
| F35 | Release app not obfuscated | §8 |

## §1 Dialling compliance (SEC1–SEC19)

### §1.1 Do-not-call (SEC1–SEC9)

_To be written with the change._

### §1.2 Calling hours, destinations and abandonment (SEC10–SEC19)

_To be written with the change._

## §2 Sign-in, sessions and offboarding (SEC20–SEC39)

_To be written with the change._

## §3 Super-admin sign-in (SEC40–SEC59)

_To be written with the change._

## §4 Web edge and browser privacy (SEC60–SEC79)

_To be written with the change._

## §5 Calls, recordings, uploads and analysis (SEC80–SEC99)

_To be written with the change._

## §6 Retention, erasure, audit and logs (SEC100–SEC119)

Findings F13 (data kept for ever, no erasure), F15 (audit trail gaps) and F27 (database error
values in logs). Product ruling SEC-C. The code: `apps/server/src/maintenance/` (the purge),
`apps/server/src/agency/customer-erasure.ts` (the erasure), `apps/server/src/audit/` (the trails),
`packages/observability/src/logger.ts` (the logs).

### Retention

| ID | Ruling |
|---|---|
| SEC100 | **Customer data is kept for 180 days by default.** `AGENCY_RETENTION_DAYS` now defaults to 180 (was unset, which kept call data for ever: this supersedes the 2026-10-09 ruling "row deletion stays unset by default", docs/decisions.md §4). A super-admin may give one tenant its own period (`tenant_data_retention`, `0126_data_retention.sql`; `GET`/`PUT /super-admin/tenants/:id/retention`, the tenant page's **Data** tab), from `RETENTION_MIN_DAYS` (30) to 3,650 days, or clear it to follow the deployment. The tenant's period wins for that tenant only. The change and its `super_admin_audit_log` row (`tenant_retention_set` / `tenant_retention_cleared`, the previous and new periods) are one transaction. The purge is always scheduled (60 s after boot, then daily). |
| SEC101 | **A Do Not Call entry is never hard-deleted.** `DELETE /dnc/:id` moves the row whole into `dnc_entry_removals` (0125) with who removed it and when, in one statement. Every read of the block list still reads `dnc_entries` only, so nothing else changed. |
| SEC102 | **The audit trail never holds a customer's number; it holds a keyed hash.** `auditNumberHash` is HMAC-SHA256 under `AUDIT_NUMBER_HASH_SECRET` (`hmac-sha256:v1:<hex>`). Keyed, because every Indian mobile number can be hashed in an afternoon. A complaint is matched by hashing the complainant's number the same way. The secret is required in production (at least 32 characters; the server refuses to start without it) and must never be rotated, or old rows stop matching. Outside production a public development key is used. |
| SEC103 | **What "past the period" means.** Per tenant, in batches (5,000 rows; 1,000 contacts), each its own short transaction, rows picked `FOR UPDATE SKIP LOCKED` on indexes led by the tenant. Calls, attempts and soft-phone calls go by `created_at`, once ended (a job still transcribing, an attempt not ended or a soft-phone call not settled is kept). Inbound calls go by `arrived_at`, once ended and settled, after their voicemail. Contacts go by their last change, only when nothing waits on them: completed, exhausted or suppressed, or their campaign completed or stopped and untouched for the period, and never with a live attempt. A running campaign keeps every contact it may still dial. Roster uploads go with their import (files first). Promises to pay live on attempts and contacts and go with them. The DNC list itself is never purged. One tenant's failure is logged and counted, and the other tenants still run. `RETENTION_PURGE_DRY_RUN=true` counts what would go and deletes nothing. |
| SEC106 | **Removed DNC entries are purged too**, on the tenant's period from `deleted_at`. The removal record is evidence for a dispute, not a list to keep for ever. |
| SEC107 | **The Insights rollup survives the purge.** A purge or erasure transaction sets `magick.retention_purge` (`SET LOCAL`); 0126's trigger then does not mark the deleted attempts' buckets for a rebuild, so a campaign's counts (no customer data) stay. A later migration that marks every bucket dirty (as 0074 did) must leave out buckets older than the longest period, or it rebuilds them empty. |
| SEC109 | **The purge is watched.** `retention_rows_deleted_total{table, source}` (`source` is `purge` or `erasure`) and `retention_step_failures_total{step}`; alert `agy-retention-step-failed` (25 h window, so one missed daily run is caught). The run's Slack summary and logs never name a number, contact or file. |

### Erasure ("Erase this number")

| ID | Ruling |
|---|---|
| SEC111 | **Who may erase, and where.** In the console, customer history offers **Erase this number** under the search result, behind a confirm, to holders of `agency.dnc.manage` (account admin and above; never an operator, viewer or agent). `POST /proxy/agency/customers/erase` takes the caller's own search id (`search_id`), never the number, so the number never travels again and the search's tenant and user binding is the check (`404 search_expired` otherwise). An account admin erases in the accounts where they hold the permission; an organisation admin or owner erases across the whole organisation, rows with no account included. A super-admin erases across a tenant with `POST /super-admin/tenants/:id/erasures` (`phone_e164`, E.164 only) from the tenant page's **Data** tab. Not gated by the dialer flag or the search cap: it is a legal obligation. |
| SEC112 | **What an erasure deletes**, in one transaction with its audit row: the roster rows with the number (their attempts, outcomes, notes, promises and assignment history), the soft-phone calls dialled to it or logged to those rows, the inbound calls from it, every call record of those calls and every call record to the number (`idx_agency_calls_destination`, 0129, for a record nothing names), their analysis jobs, talking style readings and coaching-plan evidence (0093's trigger), the automation runs of those attempts and the WhatsApp runs addressed to the number, the settled DNC messages to MagickVoice, the removed DNC entries (SEC108) and the rows holding the number in a roster import's review sample. A live call (a roster row in flight or connected, an attempt not ended or in wrap-up, a soft-phone call not settled, an inbound call not ended, a run being sent) refuses the whole erasure with `409 call_in_progress`, nothing changed. A second erasure finds nothing and answers zeros. The answer is counts only. |
| SEC108 | **An erasure deletes the number's removed DNC entries** (`dnc_entry_removals`) in its reach: they hold the number in clear. |
| SEC113 | **The number stays blocked.** After deleting, the erasure puts the number on the Do Not Call list with `source: 'erasure'` (0127, validated by 0128; shown as "Data erased on request"): once, for every campaign, for an organisation-wide erasure; else on each account erased in, unless a wider entry already blocks it there. An entry already there is kept as it is (`dnc: 'already_listed'`). A pending DNC message to MagickVoice is kept so the block lands there. `POST /dnc` cannot write this source (`DNC_WRITABLE_SOURCES`). |
| SEC114 | **Stored files go after the commit.** An erased inbound call's voicemail is deleted from the bucket once the rows are gone. A file the bucket refuses is counted in `files_not_deleted`, logged with its key (an id, never the number) and counted in `retention_step_failures_total{step="erasure_files"}`, which alerts; an operator deletes it by hand (docs/operations.md "Retention purge"). |
| SEC115 | **An erasure is allowed while an account is on hold.** `POST /proxy/agency/customers/erase` is on the tenant-access write allow-list (`write-allow-list.ts`) as a legal obligation; the super-admin route is not tenant-scoped. |
| SEC116 | **What an erasure does not reach**, and why: audit rows (they hold hashes, ids and counts; a customer-history search row records the search, with the number, until its audit partition is dropped); a roster import's uploaded files (not rewritten; they go with their import at the retention period); recordings held at the carrier (no delete API is wired; they age out at the carrier); report artefacts already rendered (the bucket's lifecycle rule); listen sessions (no number); the search store's Redis entry (its TTL); and data MagickVoice holds (an erasure there is requested in MagickVoice). |

### Audit trails

| ID | Ruling |
|---|---|
| SEC104 | **Security-critical audit rows are written with the change they record.** `dnc_entry.created`, `dnc_entry.deleted`, `agency_manual_call.dnc_overridden`, `agency_manual_call.hours_overridden` and `customer_data.erased` (`CRITICAL_PLATFORM_AUDIT_ACTIONS`) go through `platformAuditLogger.logInTransaction` in the change's own transaction: both commit or neither does. The `/dnc` routes and the erasure do this; a critical action that still reaches the buffer is logged at WARN. **The buffered writers never drop a batch any more**: after their retries, the batch is written whole to one ERROR log line (`audit_events`) and counted in `audit_events_spilled_total{table, critical}`, alert `agy-audit-events-spilled`; docs/operations.md "Audit events kept in the log" replays them. |
| SEC105 | **Super-admin audit rows are awaited.** Every super-admin route writes its row with `writeSuperAdminAudit` (in the route's transaction where it has one) and answers 500 if it cannot be written. This supersedes the 2026-10-09 ruling that they stay fire-and-forget. One exception: the carrier credential service's inbound changes (`telephony_credential.inbound_*`, `phone_number.inbound_linked`) are made at the carrier before their row is written and cannot be undone by a 500, so their row is still written after, and a failure logs the whole row at ERROR (`recordSuperAdminAudit`). |

### Logs

| ID | Ruling |
|---|---|
| SEC110 | **A logged error never carries a database row's values.** A pg error's `detail` (for a unique violation, the duplicate key: a phone number), `where`, `internalQuery` and `parameters` are dropped by the app logger's `err`/`error` serializer at every depth (`cause`, aggregate errors, a field holding another error). The code, constraint, table and message stay, so the error can still be diagnosed. |

SEC117–SEC119 are unused.

## §7 Infrastructure and supply chain (SEC120–SEC139)

_To be written with the change._

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
