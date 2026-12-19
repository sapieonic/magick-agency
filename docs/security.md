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

Answers F2, F4 and F14, under rulings SEC-B and SEC-D.

- **SEC10. The calling ceiling.** Every outbound call is held to a ceiling in the customer's local
  time: pacing, the soft phone (with or without a campaign), My contacts, callbacks and call
  later, wrap-up redial and inbound follow-up callbacks. The platform's ceiling is 8 AM–7 PM
  (`AGENCY_PLATFORM_CALLING_CEILING`, config `dialling.ceiling`, env
  `DIALLING_DEFAULT_CEILING`; production refuses a wider one at start). A super admin may set a
  tenant's own (SEC19), only inside the platform's. No campaign window, note, supervisor or
  super admin can widen it. Inbound calls are not held to it: the customer called us. The zone
  is the contact's, else the campaign's (or, untagged, the account's) default, else
  `Asia/Kolkata`. A ceiling is a daytime span, `start < end`; `24:00` is allowed as an end.
- **SEC11. The window under the ceiling.** The window a call is judged by is the campaign's (or
  the account's) window and the ceiling together: open only when both are
  (`calling-hours.ts`, `CallingWindow.ceiling`). A wider stored window is simply clipped; no
  migration changes one. `nextWindowOpen` finds the next opening of both. The soft phone's
  `outside_calling_hours` refusal now carries `ceiling`, `limit` (`window` or `ceiling`) and
  `overridable`. Supersedes SP2's "the campaign's window" for every caller.
- **SEC12. Where it is enforced.** At each dial path's pre-dial gate (`pre-dial-gates.ts`, the
  soft phone's `manual-predial.ts`), and again at the one chokepoint every outbound leg passes,
  `placeOutboundLeg` in the bridge (`admitOutboundLeg`, seam `seams/dialling-policy.ts`), which
  refuses a leg outside the ceiling (`outside_calling_ceiling`, 409) or to a refused destination
  (`destination_not_allowed`, 403) whatever path reached it. The tenant's policy is read through
  the seam, cached 30 s (`DiallingPolicyService`); a read that fails with nothing cached places no
  call (pacing records `dialling_policy_unavailable`, the soft phone answers `dial_failed`).
- **SEC13. Untagged calls and the override.** An untagged soft-phone call is judged by the
  account's own calling window (`agency_call_settings.calling_window_*`, `calling_days`,
  `default_timezone`; `0110_account_calling_window.sql` defaults it to all day, every day, so the ceiling alone
  holds an account that never set one) under the ceiling. Supersedes `docs/softphone.md`'s
  "untagged calls have no window". Calling with `overrides.hours_note` while the window is closed
  needs a supervisor or above (`hours_override_not_allowed`, 403, for an agent) and works only
  inside the ceiling. A contact's one-time calling-hours override, which an outcome grants when
  the customer asked to be called at a time (`override_calling_hours`, used by My contacts and
  pacing), still reopens a closed window, but only inside the ceiling.
- **SEC14. Allowed countries.** Each tenant has an allow-list of country calling codes; the
  platform default is `+91` only (`DIALLING_DEFAULT_CALLING_CODES`, else
  `DEFAULT_PHONE_COUNTRY_CODE`). `*` (any) is for tests and dev machines and is refused in
  production. A number in a country not on the list is refused at the soft phone's pre-dial
  (`destination_not_allowed`, with `reason` and `calling_code`), at every dial path's gate (a
  pacing or retry contact is suppressed `destination_not_allowed`; wrap-up redial says so), at the
  bridge, and at roster import, where the row is rejected `destination_not_allowed` with a reason
  that says how to fix it. Existing `+91` rosters are unchanged.
- **SEC15. The built-in block.** Whatever the allow-list, no call reaches the international
  network and premium global services (`800`, `808`, `870`, `878`, `881`, `882`, `883`, `888`,
  `979`, `991`: ITU-T E.164 "Global services") or NANP's premium codes (`1900`, `1976`)
  (`BLOCKED_DESTINATION_PREFIXES`, `dialling-policy/destinations.ts`). A super admin cannot list
  one of these codes.
- **SEC16. What is recorded.** Every destination refusal is logged, counted
  (`dialling_destination_refusals_total{path,reason,calling_code}`) and audited
  (`dialling.destination_refused`); a roster import's refusals are one audit row per reason and
  country with a row count. A tenant's first call to a non-home country is audited
  (`dialling.first_foreign_destination`) and recorded (`tenant_dialling_policy.dialled_calling_codes`).
  A ceiling refusal at the bridge is logged and counted
  (`dialling_ceiling_refusals_total`). None of these carries a phone number: the country code only.
- **SEC17. The pause limit an admin may set.** A campaign's `abandonment_ceiling_pct` may be set
  at most to the tenant's maximum: 10% (`AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT`) unless a super
  admin raised it (SEC19). Checked where campaigns are written (create, settings, retry); a value
  already stored above it is accepted unchanged, so the campaign's other settings still save. No
  database CHECK is added, so existing rows are untouched.
- **SEC18. The pause limit a campaign runs at.** At run time a campaign's pause limit is the lower
  of its own and its tenant's maximum: the abandonment guardrail pauses at it (logged once per
  campaign when it clips; a maximum that cannot be read is the platform's), and the predictive
  brake keeps its target under it (a target no longer below the clipped limit runs at two thirds
  of it). Campaign screens still show the stored value.
- **SEC19. The super admin's controls.** `GET` and `PUT /super-admin/tenants/:id/dialling-policy`
  and the tenant page's Dialling tab read and change a tenant's ceiling, countries and maximum
  pause limit. Each value is the platform's or the tenant's own (`null` puts it back). A change
  needs a reason and is audited (`update_dialling_policy`, the values before and after). The
  routes are not tenant-scoped requests, so the tenant-access request gate does not apply, as for
  the Access tab. The policy is stored in `tenant_dialling_policy` (`0109_tenant_dialling_policy.sql`); the cache in
  the serving process is dropped at once, any other within 30 s.

Open with Manas: whether a contact's outcome-granted hours override should also need a
supervisor (SEC13 keeps it, inside the ceiling); the console offers a pause limit up to 10% even where a super admin raised the
tenant's maximum (the server accepts up to the maximum); and an account's own calling window is
stored and enforced (SEC13) but has no settings screen yet, so it is all day until one is built.

## §2 Sign-in, sessions and offboarding (SEC20–SEC39)

_To be written with the change._

## §3 Super-admin sign-in (SEC40–SEC59)

_To be written with the change._

## §4 Web edge and browser privacy (SEC60–SEC79)

_To be written with the change._

## §5 Calls, recordings, uploads and analysis (SEC80–SEC99)

_To be written with the change._

## §6 Retention, erasure, audit and logs (SEC100–SEC119)

_To be written with the change._

## §7 Infrastructure and supply chain (SEC120–SEC139)

_To be written with the change._

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
