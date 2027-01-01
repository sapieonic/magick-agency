# Carriers: service accounts, tenant accounts, and adding a carrier

How a carrier (VoiceLink, Plivo, Twilio, a future one) plugs into the voice engine, which carrier
**accounts** a call may be placed on, and the rulings CR1–CR15 that let VoiceLink run on a
tenant's own account (bring-your-own-carrier, BYOC) as Plivo does. Amends B18 (VoiceLink was the
service's account only). Rulings are **default, pending Manas** until he ratifies them.

Twilio, the third carrier (2026-12-03), is built and recorded in [`twilio.md`](twilio.md)
(rulings TW1–TW33). It is the first carrier with an **optional** service account and the first with
a service account **and** synced tenant numbers, so three rulings here are amended by it: CR6 by
TW16, CR10 by TW3 and CR11 by TW19 (each row below says how).

## 1. Where things stood (2026-11-25)

The bridge was already carrier-neutral: media protocol, hangup style, lifecycle reading and
ringing behaviour come from a `CarrierModule` (`telephony/carrier-module.ts`). Dial, hangup and
callback paths choose an adapter by whether the call row has a `telephony_credential_id` set,
not by the carrier's name. That part needed nothing.

What was not neutral was the line above it. One test, "does this carrier have a credential spec?"
(`findCredentialSpec(p) !== undefined`), decided that a carrier is **either** the service's own
account (configured from env, credential always null) **or** tenant accounts only (credential
always set). Campaign writes, the carriers list, adding numbers by hand, the super-admin "Add
number" modal and recording access all read it. A credential spec for VoiceLink would have
switched off its service account in all of them at once. The pieces a carrier registers were also
spread across six name-keyed lists and switches: modules, the ringing catalogue, credential
specs, the adapter switch plus BYOC map, the webhook-base switch, recording access, and the
direct-recording set. Only some of them were held together by tests.

## 2. The model

### 2.1 Account modes

Every carrier declares which **account modes** it supports:

| Mode | Credential on the call, campaign and number | Configured by | Today |
|---|---|---|---|
| `service` | `NULL` | env (`config.telephony.<carrier>`) | VoiceLink, Twilio, GosSIP |
| `tenant` | a `telephony_credentials` row of the call's tenant and carrier | super-admin, sealed in Postgres (B19) | Plivo, VoiceLink, Twilio |

A carrier may support one mode or both. Every rule that used to ask "does it have a spec?" now
asks the specific question:

- `carrierHasServiceAccount(p)`: may a campaign, number or call on `p` have a null credential?
- `carrierTakesTenantAccounts(p)`: may it have a credential set?
- `carrierAccountModeAllowed(p, credentialId)`: the check for one row.

The carriers today, as their catalogue entries declare them:

| Carrier | Service account | Tenant accounts | Tenant numbers | Inbound | Recordings public | Stream token in |
|---|---|---|---|---|---|---|
| VoiceLink | yes, required at load in production (no `serviceAccountReady`) | yes (CR2; needs `VOICELINK_BASE_URL`, `tenantAccountsReady`) | `manual` (CR6) | no | yes (CR12) | `query` |
| Plivo | no | yes | `sync` | yes | no | `query` |
| Twilio | yes, optional (`serviceAccountReady`: `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`, TW3) | yes (TW4) | `sync` (TW15); the service account's numbers by hand (TW16) | yes, tenant accounts only (TW19, TW21) | no (TW13) | `path` (TW8) |
| GosSIP ([`gossip.md`](gossip.md)) | yes, optional (`serviceAccountReady`: the five `GOSSIP_*` settings, GS1) | no | none: a super admin adds each number with its trunk (GS2) | no | no: in the edge's private bucket, signed for each fetch (GS11) | `query` |

### 2.2 The carrier catalogue (one list, no codecs)

`telephony/carrier-catalog.ts` lists every carrier once. It is built from each carrier's own
`<carrier>/<carrier>.capabilities.ts`, which loads no codecs, so the agency repository and route
code can read it cheaply (the reason `carrier-ringing.ts` existed). Each entry has:

```ts
interface CarrierDescriptor {
  name: string;                                  // agency_calls.provider, telephony_providers.name
  cancelsRinging: boolean;                       // SP3 (was carrier-ringing.ts)
  machineDetection: boolean;                     // answering-machine detection wired (PD6): Plivo and Twilio since stage 8
  accounts: { service: boolean; tenant: boolean };
  inbound: boolean;                              // tenant-account inbound (docs/inbound.md); Plivo and Twilio
  recordingsArePublic: boolean;                  // recording URLs need no auth; no longer changes playback (SEC80, SEC81)
  webhookBaseUrl(telephony: TelephonyConfig): string; // env only, never tenant data
  tenantAccountsReady?(telephony: TelephonyConfig): boolean;  // more env a tenant account needs (VoiceLink)
  serviceAccountReady?(telephony: TelephonyConfig): boolean;  // an OPTIONAL service account is configured (Twilio, TW3)
  ringFirstBatchMax?: number;                    // the most dials one predictive tick places (GosSIP, GS9)
  recordsCalls?(telephony): boolean;             // whether its calls can be recorded on this deployment; absent = yes (GosSIP needs its bucket set, GS11)
  callerIdsFromInventoryOnly?: true;             // the inventory half of AN2 is always on (GosSIP, GS5)
  campaignsNeedReadyServiceAccount?: true;       // no campaign on it until its service account is set (GosSIP, GS1)
  holdsBusyCallerIds?: true;                     // pacing leaves out a number whose trunk is full (GosSIP, gossip.md §5)
  unknownDialSpendsAttempt?: true;               // a dial with no clear answer is charged (GosSIP, gossip.md §5)
  trunkFaultsPauseCampaign?: true;               // a trunk that takes no calls pauses the campaign (GosSIP, gossip.md §5)
}
```

`serviceAccountReady` is declared only by a carrier whose service account is optional. It is read
with the webhook base by `carrierDialReady(p, 'service')` and `serviceAccountDialReady(p)`
(`telephony/carrier-dial-readiness.ts`): a service account that is not ready is not offered by
`GET /proxy/agency/carriers`, a campaign on it is not started (409 `carrier_not_ready`, whose copy
now covers an unconfigured service account too), and a dial on it is refused unsent. A campaign
**save** is not checked for it (TW3). A carrier with no `serviceAccountReady` (VoiceLink, whose
account is required at load) is not judged, as before.

These derive from the descriptor plus the credential spec, never from a name:

- **Number source** of a tenant-account carrier: `sync` when its spec has `listNumbers` (Plivo,
  Twilio), otherwise `manual` (VoiceLink, CR6).
- **Inbound** controls: shown only when `inbound` is true (CR11).
- **Predictive dialling** (`carrierSupportsPredictive`, docs/predictive.md PD3): offered where
  `cancelsRinging` is true (Plivo, Twilio, GosSIP; PR2, PR3, GS9); the answering-machine option
  (`carrierDetectsMachines`) where `machineDetection` is (Plivo, Twilio; not VoiceLink), on a power
  or a predictive campaign alike (PR27).

### 2.2a Answering-machine detection (docs/predictive.md stage 8)

A campaign with `machine_detection` on asks its carrier, on each **paced** dial (power or
pooled; never a wrap-up redial or the agent's own dial, where an agent is listening), to tell a
person from a machine before it answers the call to us. The adapter sends it
(`OutboundCallRequest.machineDetection`) only when the bridge asks, and the bridge asks only a
carrier that declares `machineDetection` (`WebRtcOutboundParams.machineDetection`, docs/seams.md).

| Carrier | Asked with | The verdict | Verified |
|---|---|---|---|
| Plivo | `machine_detection=true`, `machine_detection_time=4000`, no `machine_detection_url` | `Machine=true` on the answer callback (and read on the hangup callback too) | The parameter names, values and ranges against Plivo's Call API reference. That the synchronous mode holds `answer_url` until the verdict and sends `Machine` there is from Plivo's older machine-detection guide (its current page documents the asynchronous `machine_detection_url` only): **to confirm on the live check** |
| Twilio | `MachineDetection=Enable`, `MachineDetectionTimeout=4`, no `AsyncAmd` | `AnsweredBy` on the answer callback: `machine_*` and `fax` a machine; `human`, `unknown` a person | Against Twilio's AMD reference (twilio.md TW11) |
| VoiceLink | (none) | (none) | No detection on its `add_lead` |

**Synchronous on both, never asynchronous.** The carrier holds the answer until its verdict, so a
machine is known before anything on our side starts: the bridge ends it `completed` with the
outcome `machine` (`WebRtcBridgeManager.endMachineAnswer`) and answers the callback with a hangup,
never anchoring the answer. No `answered` and no `bridged` are emitted: a pooled dial's pick never
runs, a reserved agent (power) is released by the `ended` with nothing to write up, and the
attempt has no `answered_at`, so the 24-hour guardrail, the brake's day and minute counts, the
live estimates' answer rate and every answered or connected figure leave it out. Asynchronous
detection (Plivo's `machine_detection_url`, Twilio's `AsyncAmd`) answers the call first and sends
the verdict later, after an agent may have been joined; it is not used.

**The delay.** A person hears silence from picking up until the verdict: at most
`MACHINE_DETECTION_MAX_SECONDS` (4 s; `telephony/types.ts`), usually less on Twilio (`Enable`
answers once it can tell; a short "Hello?" then 1.2 s of silence is a person). Plivo's sync mode is
taken to hold for up to its `machine_detection_time` (to confirm live). The abandonment grace (1–5
s, AG2) and the pooled pick start at our answer, after the verdict, so detection time never makes
a person abandoned. The cost is the dead air before the answer, on every answered call of a
campaign with the check on; that is why it is a campaign option, off by default (PD6).

**What a verdict cannot do.** A verdict on a call that did not ask is ignored (the bridge's
`session.machineDetection`), and one after the answer was anchored (a terminal that says machine on
a call already put through) is ignored too: the call is a conversation (`connected`).

**Not answered, not abandoned.** A machine is not a customer: the outcome `machine` is outside
every answered denominator and the abandonment predicate (its `answered_at` is null). It is the
customer's own ledger (`attempt_count`), retried by `retry_policy.machine` or the default (120
minutes apart, 3 calls in all, `DEFAULT_RETRY_POLICY`), and it may carry an automatic outcome (OD2,
amended; `0098_machine_auto_disposition.sql`). The agent who watched a power dial ring is told "No answer."
(`releaseReasonFor`).

### 2.2b Outcome mapping: what each carrier's terminal becomes

Each carrier's classifier (`classifyVoicelinkOutcome`, `classifyPlivoOutcome`,
`classifyTwilioOutcome`) turns the terminal callback into the call's status (`agency_calls.status`),
and `classifyAttemptOutcome` (`agency/outcome-classifier.ts`) turns that into the attempt's
outcome. Whatever the status, the carrier's own words and SIP code are kept on the call
(`carrier_hangup_cause`, `carrier_sip_code`, 0102, decisions SO3), and the status log line carries
what that carrier sends (Plivo has no SIP code, Twilio no cause).

| Carrier | Switched off or not reachable (`unreachable`, SO1) | Busy | No answer |
|---|---|---|---|
| VoiceLink | Q.850 cause 20 in `hangupCause` or `hangupReason`, as the leading code (`"20 - Subscriber absent"`) or as the whole of a bracket (`"(20)"`, `"(20 - Subscriber absent)"`), or the words "subscriber absent", "switched off", "not reachable", "unreachable", "out of coverage" (in those or `callStatus`; not in a field that names a network, destination, host or route). The leading code is the code alone or `20 - words`, never `20 s`, `20 retries` or a date. Read before the 480 rule; an invalid-number cause ("unallocated", "invalid", "no route", ...) wins over it, so a dead number stays suppressed | "busy" or SIP 486; and Q.850 16 + SIP 200 on an unanswered call (a declined call and an off phone are identical there) | "no answer", "timeout", SIP 480 or 408 |
| Plivo | Never: nothing in this repo (its fixture, its docs) shows what Plivo sends for an off phone | `CallStatus=busy` | `no-answer`, `timeout` |
| Twilio | Never: its status callback carries no hang-up cause, and a SIP code alone cannot tell an off phone from one that rang out | `CallStatus=busy` | `no-answer` |

What is confirmed and what is not. VoiceLink's leading `"NN - Text"` form is from staging
captures (16, 19) and its support (17 in the e2e simulator's scripts). VoiceLink's support said
on 30 Sep 2026 that an operator IVR for a phone switched off, in flight mode or unreachable is
sent as SIP 480, and that a plain unanswered call is 480 too, so 480 alone stays No answer.
Cause 20 itself, the bracketed form and the words are not from any capture: VoiceLink said in
Dec 2026 that it now sends some statuses in brackets, without saying how. Pin the real spelling
here and in `voicelink.webhook.ts` once a capture shows it (SO4). For Plivo, its `HangupCause`
values in the fixture are FreeSWITCH names (`USER_BUSY`, `NO_ANSWER`, `CALL_REJECTED`); its
value for an off phone is a candidate to check on a live call, and is not guessed.

### 2.3 The heavier per-mode pieces

Each lives next to what it serves, keyed by name. One conformance test holds every list equal to
the catalogue (§4).

| Piece | Where | Required when |
|---|---|---|
| `CarrierModule` (media, hangup style, lifecycle (optional `classifyEndedState`: the ring deadline's carrier state, classified as the carrier's terminal callback would), `streamTokenIn`; optional `recoversMissingRecordings`, `limitsInboundCallDuration`) | `<carrier>/<carrier>.media.ts`, listed in `carrier-modules.ts` | always |
| Service adapter from env | `SERVICE_ADAPTERS` in `factory.ts` | `accounts.service` |
| Tenant adapter from a resolved credential | `TENANT_ADAPTERS` in `factory.ts` (was `BYOC_ADAPTERS`) | `accounts.tenant` |
| Credential spec (fields, schemas, `check`, optional `listNumbers`, optional `reservedAccountRefs`) | `<carrier>/<carrier>.credential-spec.ts`, listed in `credentials/credential-specs.ts` | `accounts.tenant` |
| Recording access (`service` and/or `tenant` entry; optional `urlAllowed`) | `recording-access.ts` | for each supported mode |
| Callback routes | `api/routes/webhooks/<carrier>.ts` | always |
| Inbound entry (client factory, settings, error reading, operator copy) and inbound routes | `telephony/inbound/inbound-carriers.ts`; `api/routes/webhooks/<carrier>-inbound.ts` | `inbound` (TW19) |

`factory.ts` keeps no `switch` on a name. `buildProviderConfig` and `instantiate` become a lookup
in `SERVICE_ADAPTERS`. `webhook-url-builder.ts` reads `descriptor.webhookBaseUrl`.
`recording-url-resolver.ts` reads `recordingsArePublic`. A tenant account may need more from env than the webhook base (`tenantAccountsReady`, read by `carrierDialReady`).

Three carrier-neutral pieces came with Twilio (TW-A, [`twilio.md`](twilio.md) §1):

- `CarrierModule.streamTokenIn`: `'query'` (VoiceLink, Plivo: `…/pstn-stream?token=…&w=…`) or
  `'path'` (Twilio, which drops a stream URL's query: `…/pstn-stream/<token>[/<w>]`). The routes are
  `PSTN_STREAM_ROUTES` in `api/routes/webrtc-call.routes.ts`; `core/bridge/carrier-urls.ts` builds
  both forms, and the token segment is redacted wherever a URL is logged (TW8).
- `RecordingAccess.urlAllowed?(url)`: a check of the first URL as a whole, beyond its host, for a
  carrier whose recording host also serves its API (Twilio's `api.twilio.com`). Every first request
  is checked with it before anything is sent (the playback proxy and the analysis fetch); a refusal
  is `url_not_allowed` (TW14, amending PL6's wording, not its intent).
- The calls-per-second gate is `telephony/dial-rate.ts` (`dialRateKey(carrier, account)`,
  `acquireDialSlot`), keyed per carrier and account; Plivo's names in `plivo/plivo-dial-rate.ts`
  re-export it, its limiter keeping its own process-wide instance on the same Redis keys
  (`plivo:dial_rate:<auth_id>`). A blank number setting of either carrier (`TWILIO_CALLS_PER_SECOND=`,
  the dial-rate wait, the request and ring timeouts) counts as unset and takes its default.

Two optional `CarrierModule` flags came with the reviews of Twilio's build (Twilio declares both):

- `recoversMissingRecordings`: a recorded, answered call that ends with no recording URL is queued
  and its recording asked of the carrier (`getRecordingUrl`) by the main process's sweep (TW31).
- `limitsInboundCallDuration`: an inbound leg bound to an agent is given a time limit on the
  carrier's side (`limitCallDuration`), asked only for such a carrier, before its credential is
  resolved; on a carrier without it the bind resolves no credential for the limit. The conformance
  test holds the flag equal to the adapters that implement `limitCallDuration`.

## 3. Rulings

| ID | Ruling | Status |
|---|---|---|
| CR1 | A carrier supports the service account, tenant accounts, or both, as its catalogue entry declares. VoiceLink supports both. Plivo supports tenant accounts only. A row's credential is null exactly when it is on the service account. Every write and dial rule reads the account mode, never the carrier's name | default, pending Manas |
| CR2 | VoiceLink on a tenant account: the credential is the tenant's VoiceLink login. `username` is public, at most 100 characters, and sent to VoiceLink exactly as typed. The account reference is the username in lower case, unique per carrier, as Plivo's Auth ID is, so `Acme` and `acme` cannot both be registered. `password` is sealed and write-only (B19, B20) and never trimmed. The API host and the webhook base are this deployment's (`VOICELINK_BASE_URL`, `VOICELINK_WEBHOOK_BASE_URL`), never the tenant's (the SSRF rule in `factory.ts`). While `VOICELINK_BASE_URL` is unset, a check answers "carrier unreachable" and a tenant VoiceLink account is not dial-ready (PL12): it is not offered, a campaign on one is not started, and a dial is not sent | **Decided** (Manas, 2026-11-25) |
| CR3 | A VoiceLink credential is checked by logging in (`POST /v1/auth/login`), with redirects refused and a 10 s bound. 2xx with a token is `ok`. 401, 403 and 422 are `rejected`. Anything else is `unreachable`. The username of the service's own VoiceLink account is reserved: a tenant credential naming it is refused at create and rotate (`reservedAccountRefs`, compared case-insensitively), so a tenant can never dial on the service's account under a credential of its own | default, pending Manas |
| CR4 | A VoiceLink tenant adapter logs in with the credential. It shares one login per credential, secret version and API base between its dial and call-control adapters (a cache of at most 256; a rotation drops the older versions' logins). A 401 logs in again only if the refused token is still the cached one; otherwise it joins the login in flight or retries on the newer token. **The login is the only verdict on the credential:** a login refused with 401, 403 or 422 is `CarrierAuthRejectedError`, so PL2 applies (the campaign pauses `carrier_auth`; the credential is marked `invalid` against that secret version). An `add_lead` still 401 after a successful re-login is `CarrierApiRefusedError`: no verdict on the credential and no `carrier_auth` pause, since another process's login may have retired the token. It ends `CARRIER_API_REFUSED`, settles as any carrier refusal, and is counted in `carrier_dial_refusals_total{kind="api_refused"}` (alert `agy-carrier-api-refused`). It counts in its own refusal streak, not PL11's: 10 in a row on one campaign with no call placed between pauses it `carrier_refusing_calls`, audited with `cause: carrier_api_refused`. On the soft phone it fails and pauses nothing. A 429 on `add_lead` is `CarrierRateLimitedError`, back-pressure as Plivo's 429 is (PL7). Any other 4xx is `CarrierDialRefusedError`, counted by PL11; a 5xx is `CarrierDialRefusedError` with its status, not counted. With no API base, a tenant dial is refused before the carrier (`CarrierDialNotSentError`, `configuration`). The service account's error classes are unchanged | **Decided** (Manas, 2026-11-25: alert and breaker) |
| CR5 | Everything else about a VoiceLink call is the same on either account: A-law media, the stream URL in `add_lead`, no hangup API (`close_media`), ringing that cannot be cancelled (SP3), the queued-dial pickup timeout, and the token-only status callback (VoiceLink signs nothing) | default, pending Manas |
| CR6 | VoiceLink has no API to list an account's numbers, so a tenant VoiceLink number is added by hand by a super-admin and **pinned** to one of the tenant's VoiceLink credentials. `POST /super-admin/phone-numbers` takes an optional `telephony_credential_id`. A null credential is accepted only on a carrier with a service account. A credential is accepted only on a carrier whose tenant numbers are `manual`, and it must be `active` and of that carrier. The number is assigned untagged to the credential's tenant in the same transaction, as a sync does (PL5). A number already on the service's account moves to a tenant's account once, with `POST /super-admin/phone-numbers/:id/pin`. That move is refused while the number is assigned to another tenant, or while a service-account campaign that is not finished holds it as a caller ID (the first 5 are named). It is done under the same locks as a create or a sync (credential row, then number row). A carrier whose numbers are synced (Plivo) refuses numbers added or moved by hand. A pin never changes once set, and nothing unpins. **Amended by TW16** ([`twilio.md`](twilio.md)): a number with no credential may be added by hand on any carrier with a service account, whether or not its tenant numbers sync (Twilio's service account); a number with a credential is still added by hand only on a `manual` carrier, so a synced carrier's numbers are never moved by hand to a tenant's account. Super-admin's "Add number" offers such a carrier for the service's account only, with no account picker | default, pending Manas |
| CR7 | A pinned number follows PL4 and PL13 whichever way it was pinned (synced or by hand): it is offered as a caller ID only while its credential is `active`, a campaign on that credential dials only from it, and it cannot be assigned to another tenant | default, pending Manas |
| CR8 | A campaign's carrier account is valid when the carrier supports its mode (CR1): a null credential needs a service account; a set credential needs tenant accounts and an `active` credential of this tenant and carrier (unchanged). Moving between the two modes on one carrier is a carrier-account change, judged as one (all caller IDs re-checked) A caller-ID-only edit is not judged on mode (an old campaign on a carrier the catalogue does not know keeps its carrier); CR9 still runs on it. | default, pending Manas |
| CR9 | A service-account campaign may not take, or dial, a caller ID that is a number pinned to any credential: it would dial the tenant's DID on the service's account. The write judges the IDs it adds (every ID on a create, a change of carrier account, or a retry, which inherits its parent's pool), and judges them again in its own transaction with those numbers' rows held `FOR SHARE`, in id order as a sync takes them, so a move onto a tenant's account (CR6) and the write never both commit. A retry that meets a serialisation failure is run once more and then refused. The dial drops any pinned number a service-account campaign still holds (`dialableCallerIds`, on every dial path); with none left, start and resume refuse `campaign_caller_ids_unavailable`. `scripts/cleanup-service-campaign-pinned-caller-ids.ts` tidies what such campaigns store (`docs/operations.md`, "CR9 caller-ID clean-up") | **Decided** (Manas, 2026-11-25: the clean-up; 2026-11-26, review of PR #130: the dial filter and the locked write) |
| CR10 | `GET /proxy/agency/carriers` offers the service account of every active carrier that has one (its webhook base is required at load in production, so it is not checked again here), plus every `active` credential of the tenant on a carrier that takes tenant accounts and can dial from this server on a tenant account (`carrierDialReady(provider, 'tenant')`, PL12). The console names each by alias plus account label (PL10). The service account's label is the alias alone. **Amended by TW3** ([`twilio.md`](twilio.md)): a carrier whose service account is optional declares `serviceAccountReady`, and its service account is offered, started and dialled only while that and its webhook base are configured (`serviceAccountDialReady`); "not checked again here" still holds for a carrier with no `serviceAccountReady` (VoiceLink) | default, pending Manas |
| CR11 | Inbound stays Plivo-only (`inbound: true` only on Plivo). **Amended by TW19** ([`twilio.md`](twilio.md)): Twilio takes inbound calls too, on tenant accounts only (TW21); the inbound operator service is carrier-neutral, each inbound carrier an entry in `telephony/inbound/inbound-carriers.ts` (its client implementing `InboundCarrierApi`), and the conformance test holds that registry equal to the carriers declaring `inbound`. Every inbound action on a credential (enable, disable, health, re-point and Link) is refused 409 `inbound_not_supported` for a carrier without it; the reads of inbound state still answer. The super-admin console shows inbound controls and the "Sync numbers" button only where the carrier's capabilities allow them. The API now says so (`supports_inbound`, `number_source`) | **Decided** (Manas, 2026-11-25) |
| CR12 | Recordings of a call pinned to a credential always go through the recording proxy, which first resolves the credential for `recording`, so revoking it ends playback and analysis on every carrier (B21). On a carrier whose recordings are public (`recordingsArePublic`: VoiceLink), the proxy then sends the viewer to the stored URL if its host is on `VOICELINK_RECORDING_ALLOWED_HOSTS`, and never fetches it, since our egress cannot reach VoiceLink's recording host while the viewer's browser can. That means a `302` (`no-store`) for an `<audio src>`, or `{ redirect_url }` for a request that asks for JSON (the console's own fetches). Any other host gets the proxy's usual refusal. Analysis fetches the file server-side, as for the service account. Service-account VoiceLink recordings still go to the client directly | **Superseded by SEC80, SEC81 (docs/security.md, 2026-12-19).** The redirect, the `{ redirect_url }` answer and the raw URL for service-account calls are gone: the proxy resolves the pinned credential for `recording` as before (B21), then fetches and streams the bytes on every carrier and account, and the client is only ever given our own route. A viewer is never handed VoiceLink's URL. The egress caveat above now applies to playback as it always did to analysis |
| CR13 | Concurrency (B22): a VoiceLink call on a tenant account takes the same global, account and per-account provider slots as one on the service account. A tenant carrier credential may also carry its own cap, `max_concurrent_calls` (`0077_credential_concurrency_cap.sql`; null is none): at most that many live calls on that carrier account at once, across all the tenant's accounts (a credential serves every account of its tenant, B20). It is in addition to the other scopes, never instead of them, and taken in the same admission (one Redis transaction in provider mode; after global and account on a legacy account). Every call on a tenant credential takes its scope and is counted, capped or not; only a cap refuses, so a cap set or lowered binds at once against the calls already live. Calls on the service's account take no credential scope. A full cap refuses `carrier_account_concurrency_limit` (429), which every caller treats as `provider_concurrency_limit`: the contact goes back uncharged, nothing pauses, PL11 does not count it, the soft phone says all lines are busy, an inbound call hears busy. With Redis unavailable a capped call is refused (an uncapped call on a legacy account is admitted uncounted). An unreadable cap refuses every call on the credential. Lowering the cap ends no live call. Set by super-admins (create, or `PATCH …/:id/concurrency`), audited with the previous cap | **Decided** (Manas, 2026-11-25: a cap per credential) |
| CR14 | Adding a carrier means: a folder `telephony/<carrier>/` with its capabilities (catalogue entry), carrier module, adapter(s), credential spec when it takes tenant accounts, callback routes, recording access per mode, and one line in each registry list. Any piece missing for a declared mode fails `test/unit/telephony/carrier-conformance.test.ts`. No code outside `telephony/` and the carrier's own routes branches on its name | default, pending Manas |
| CR15 | Pacing plans no more new dials than the tightest scope its dials will be admitted against: the account cap; the account's share of the campaign's carrier in `provider_breakdown` mode (no share is 0, PL14); and a carrier account's own cap less the live calls on it, shared by every campaign of the tenant on that credential (CR13). Live counts are the guards' own Redis counters. Each grant is charged to one ledger per process at the moment the split makes it, so accounts sharing a credential never spend its room twice in one process. Within an account the split respects each campaign's scopes, and a full campaign's share goes to the others (MC1). An unreadable limit or counter plans 0 for that campaign that tick, the same direction admission fails. With two leading processes (MC3), a brief over-grant is refused at admission as back-pressure | **Decided** (Manas, 2026-11-25: "fix it") |
| CR16 | **Accounts on the service's account (AN2, AN5, docs/decisions.md).** A campaign on the service's own carrier account may not take, nor dial, a number of the organisation dedicated to other accounts (always), nor, with `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` on, a number that is not one of the organisation's active numbers on the service's account of the campaign's own carrier (`telephony_provider`: a number on VoiceLink's service account is not one a campaign on Twilio's may present). Numbers are matched by their digits (AN15), the CR9 clean-up's included. The rule is `agency/service-caller-ids.ts`'s, shared by the write (`campaign-carrier.ts`) and the dial (`campaign-dialability.ts`); on a tenant's own account the account rule was already PL13's. The one-off report is `scripts/report-service-campaign-caller-ids.ts` (`docs/operations.md`) | default, pending Manas |

## 4. Conformance (the guard that makes a new carrier fall into place)

`apps/server/test/unit/telephony/carrier-conformance.test.ts` walks the catalogue and fails when:

- a catalogue name has no carrier module, or a module has no catalogue entry;
- `accounts.service` has no service adapter, or a service adapter's carrier does not declare it;
- `accounts.tenant` has no credential spec, no tenant adapter or no tenant recording entry, or a
  spec or tenant adapter exists for a carrier that does not declare it;
- `accounts.service` has no service recording entry;
- an adapter's `capabilities.cancelRinging` differs from the catalogue's `cancelsRinging`;
- `inbound` is declared by a carrier with no entry in the inbound registry
  (`telephony/inbound/inbound-carriers.ts`), or an entry's client does not serve every member of
  `InboundCarrierApi` (TW19);
- `serviceAccountReady` is declared by a carrier with no service adapter, or reads ready on an
  empty env (TW3);
- a carrier with both modes does not reserve its service account's ref (CR3, TW6);
- a carrier module declares `limitsInboundCallDuration` but its adapters do not implement
  `limitCallDuration`, or the other way round;
- a carrier declares `machineDetection` with no answering-machine probe in the test, or has one
  without declaring it; a declared carrier's tenant adapter does not send its detection fields on a
  dial that asks, or sends them on one that does not, or its lifecycle does not read its own
  machine verdict as `answeredByMachine` (and a person's as none) (§2.2a).

`provider-capabilities.test.ts` and `carrier-modules.test.ts` keep their own checks and read the
catalogue rather than separate name lists.

## 5. Build plan

| Step | What | Behaviour change |
|---|---|---|
| 1 Foundation | Catalogue and mode helpers; specs moved into carrier folders; `SERVICE_ADAPTERS` and `TENANT_ADAPTERS`; webhook base and direct recordings from the catalogue; recording access per mode; conformance test; every "has a spec" reader moved onto the mode helpers | none (VoiceLink still `tenant: false`) |
| 2 VoiceLink tenant account | Credential spec (CR2, CR3), tenant adapter and shared token (CR4), typed errors, tenant recording entry (CR12), `tenant: true`; unit, mock-carrier and an end-to-end integration test like `plivo-call-e2e` | VoiceLink credentials can be created and dialled on |
| 3 Write rules | Campaign mode rule (CR8), service caller IDs (CR9), carriers list (CR10), numbers by hand pinned to a credential (CR6, CR7), provider capability fields, inbound gate (CR11); contracts | the server enforces CR6–CR11 |
| 4 Consoles | Super-admin: "Add number" takes a credential where CR6 allows it; Sync and inbound controls follow capabilities; carrier copy. Console: carrier labels (CR10) | operators can run it end to end |
| 5 Docs and review | `decisions.md` (B18 amended, CR1–CR14), `modules.md`, `seams.md`, `status.md`; independent review | none |

Steps 1–3 are built (2026-11-25; `status.md`). A tenant account also needs `VOICELINK_BASE_URL` to be dial-ready: the catalogue entry's `tenantAccountsReady` says what a tenant account needs from env beyond the webhook base, and `carrierDialReady` reads it by account mode (PL12). Steps 2 and 3 run side by side, since they touch disjoint files. Step 3 tests the hybrid rules
against a catalogue double, so it does not wait for step 2's flag.

## 6. Manas's answers (2026-11-25) and what is still open

Answered:

- **CR2:** every tenant's VoiceLink account is on our API host. Decided.
- **CR11:** 409 is right for `inbound_not_supported`. Decided.
- **CR13:** a credential gets a concurrency cap of its own. Built (CR13).
- **CR4, an account that logs in but cannot dial:** both an alert and a breaker. Built (CR4).
- **CR9, older campaigns:** a one-off clean-up of service-account campaigns holding pinned caller IDs,
  not a dial-time filter. Built (CR9; the runbook is in `operations.md`).

- **Production config:** unchanged. A number with no tenant credential runs on the service's
  account, whose login comes from env, so `VOICELINK_USERNAME`, `VOICELINK_PASSWORD`,
  `VOICELINK_BASE_URL` and `VOICELINK_WEBHOOK_BASE_URL` stay required in production (the server
  refuses to boot without them, `config/blocks/voice.ts`). Decided.
- **CR9 and a concurrent move:** fixed after the review of PR #130: the campaign write locks the
  number rows it judges, and the dial drops pinned numbers from a service-account campaign (CR9).
- **CR13, pacing:** pacing must not dial past a credential's cap (or an account's carrier share).
  Fixed (CR15); the pinned `it.fails` for the carrier share is now a passing test.

Still open:

- **CR4:** does VoiceLink cancel an account's earlier token when it logs in again? The shared login and
  the stale-token check are precautions; the mock does not cancel, so they are not proven necessary.
- Ratifying the rest of CR1–CR14.
- Twilio's own questions, and ratifying TW1–TW33 with the three amendments above: [`twilio.md`](twilio.md) §5.
