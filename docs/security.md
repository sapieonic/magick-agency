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

Findings F1 (soft-phone override), F21 (campaign-scoped marks) and F30 (two agents on one number).

**SEC1. Who may call a number on the Do Not Call list from the soft phone.** A caller who holds
`agency.supervise` (supervisor and above) may, with the override note SP1 asks for. An agent may
not, unless the account's soft-phone setting allows agents (SEC2). An agent who may not is refused
`dnc_override_not_allowed` (403) with the entry, whether or not a note was sent, and the console and
the app say a supervisor must place the call; the note field is not offered. _Why:_ any agent could
call a customer who asked not to be called by typing ten characters (F1), and SEC-A rules it a
supervisor's decision. _Where:_ `dncOverrideAllowedBy` and step 6 of
`apps/server/src/agency/softphone/manual-predial.ts`; the refusal in `softphone/types.ts` and
`packages/contracts/src/agency/softphone.ts`; copy in `apps/console/src/utils/softphone/refusalCopy.ts`
and `apps/mobile/lib/core/softphone/refusal_copy.dart`. Supersedes
SP1's "any caller with a note" (docs/softphone.md).

**SEC2. The setting that lets agents override again.** `agents_may_override_dnc` on the account's
soft-phone settings (migration `0105`), off by default, so every existing account takes SEC1's rule
on deploy. An account admin (`softphone.manage`) turns it on in Settings › Soft phone ("Do-not-call
list"). An absent value on a settings update keeps the stored one. _Why:_ SEC-A. _Where:_
`softphone-settings.repository.ts`, the settings routes, `SoftphoneSettingsPage`.

**SEC3. A cap on overrides per person.** At most `SOFTPHONE_DNC_OVERRIDE_DAILY_MAX` (5) overrides
per person per account in the last `SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS` (24), supervisors included.
The count runs inside the dial's transaction under a transaction advisory lock on (tenant, account,
user), so two dials at once cannot both take the last one. Past the cap the dial is refused
`dnc_override_limit_reached` (429). A count that fails refuses the dial (`dial_failed`): the cap
fails closed. _Why:_ an override is an exception; a cap bounds the harm of a compromised or careless
account. _Where:_ `lockAndCountDncOverrides` in `manual-call.repository.ts`, `dncOverrideCap` in
`softphone-service.ts`, the index `idx_agency_manual_calls_dnc_override` (0105).

**SEC4. Every override is audited and alerted.** The manual call's audit row carries the overridden
entry, the note and `allowed_by` (`supervisor` or `agent`, which rule let it through). Supervisors
get one floor alert per override (`dnc_override`, for `AGENCY_FLOOR_DNC_OVERRIDE_ALERT_MS`, 30
minutes), on every supervisor screen that shows floor alerts, with one chime. _Why:_ the override
must be seen while it can still be acted on. _Where:_ `recentDncOverrides` and `buildFloorAlerts`
(floor alerts), `floorAlerts.ts` and `SupervisorAlerts` in the console.

**SEC5. An agent's Do Not Call mark is the account's.** Every agent surface writes the call's
account (`account_id` set, `campaign_id` NULL): the station's Mark DNC (a request with no `scope`
means `account`) and its outcomes that suppress, the soft phone's mark and outcomes, and inbound's.
The dial-time check reads the row for every campaign of the account. `scope: 'campaign'` is still
written when a request asks for it (an older agent app, an API caller), and `scope: 'tenant'` stays
the escalation behind `agency.dnc.manage` (DS3). The confirmation says "We will not call this
number again for any work in this account". So that Insights still counts a mark under the campaign
it came from, the row records that campaign in `origin_campaign_id` (migration `0106`): the station's
campaign, a soft-phone call's tag when the number is on its list, an inbound call's match. It is a
count, never a scope. The DNC routes do not answer with it (the repository names its columns).
_Why:_ a customer who says "take me off your list" means us, not one campaign; a campaign-only mark
left every other campaign of the account free to ring them (F21). _Where:_ `AGENCY_DNC_DEFAULT_SCOPE`
(`packages/contracts/src/agency/actions.ts`), `attempts.ts`, `dnc-mark.ts`, `softphone-service.ts`
(`dncMarkScope`, `manualDncScope`), `inbound-disposition.ts`, `dncMarkedStatement`. **Supersedes**
B8's campaign default (docs/decisions.md) and the campaign case of CL6 (docs/call-log.md §5).

**SEC6. An account mark never falls through to the tenant.** `markDnc` refuses
(`invalid_dnc_scope`) an `accountScope` that is not a non-empty string, as it refuses one beside a
`campaignId` or the nil UUID. A row with no account and no campaign is the tenant-wide escalation;
an empty account must never become it. _Why:_ SEC5 moved every agent mark onto `accountScope`, so a
missing account would otherwise widen a mark to every account of the organisation. _Where:_
`apps/server/src/agency/dnc-mark.ts`.

**SEC7. One number, one dial at a time, per account.** Before any call to a customer is placed,
the dialler takes a short lock on the number's digits within the account (Redis `SET … NX PX`,
key `agency:dial-lock:<tenant>:<account>:<digits>`): pacing's reserved dials (early and late
binding), predictive's pooled dials, an agent's own dial and a wrap-up redial (all through
`AgencyDialer`), and the soft phone (`SoftphoneService.placeCall`, after the pre-dial checks, in the
call's transaction under the session lock, before anything is written). The holder renews it every 15 s while the call lives and releases it
when the call ends (the dialer's `forgetAttempt`, the soft phone's `untrack`); a holder that dies
leaves it to lapse within 45 seconds (no longer than an agent's lease), and a holder that never hears its call end stops renewing
after 4 hours. Release compares the holder's token, so a stale holder cannot free the next one's
lock. Inbound calls take no lock: the customer is calling us, and the busy probe's inbound arm
already keeps outbound dials off a number on an inbound call. _Why:_ the busy probe (MC4) is a
read inside each claim and sees roster contacts only, so two claims in the same moment, or an
untagged soft-phone call (which claims no contact), could ring one customer twice: pacing on top
of an agent's call, or two agents by hand (F30). The probes stay, so pacing seldom claims a busy
contact at all. _Where:_ `apps/server/src/agency/dial-lock.ts` (`DialLocks`), `agency-dialer.ts`
(`takeDialLock`, `releaseDialLock`), `softphone-service.ts` (`placeCall`), `manual-dialer.ts`.
Per account, not per tenant, as the busy probe and the Do Not Call list (SEC5) are.

**SEC8. A Redis error lets the dial go (fail open).** If Redis errors or times out on the lock,
the dial is placed unlocked and a warning is logged. _Why:_ a double dial is a nuisance to one
customer, while refusing every dial whenever Redis stumbles stops the whole floor; the dial
already needs Redis for the agent's lease and the soft phone's session claim, which fail closed,
so a real outage stops dials there, and the busy probes still stand behind a lock that errored.
Compare the Do Not Call check, which fails closed: calling someone who asked not to be called is a
breach, ringing someone twice is not. _Where:_ `DialLocks.acquire`.

**SEC9. What a held number does to each path.** The soft phone refuses `customer_being_called`
(409, no override): "This customer is being called right now. Try again when that call ends." No
call row is written and no contact is claimed. A pacing or pooled dial is not an error: the
attempt is let go before the carrier (`orphaned`, never dialled, not counted as an attempt) and
the contact goes back to `pending` after the 60 s pre-carrier redial delay, so the campaign tries
it again once the other call has likely ended; the reserved agent is freed. _Where:_
`AGENCY_SOFTPHONE_ERROR_CODES` (`packages/contracts/src/errors.ts`), `softphone/types.ts`,
`softphone-answer.ts`, `abandonBeforeDial(…, 'return_delayed')` in `agency-dialer.ts`; console
`utils/softphone/refusalCopy.ts`, app `core/softphone/refusal_copy.dart`.
_Known limit:_ an agent's own station dial or wrap-up redial that meets a held number is let go
the same way, and the agent is not told why; the number is back on their list after the delay.

**Open (not built).** India's national Do Not Disturb registry (TRAI's NCPR) is not checked: the
list covers only the numbers this service was told about. Scrubbing against the registry needs a
data source and a contract, a product decision for Manas.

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
