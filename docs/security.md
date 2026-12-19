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

_To be written with the change._

## §7 Infrastructure and supply chain (SEC120–SEC139)

_To be written with the change._

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
