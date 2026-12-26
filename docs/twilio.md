# Twilio: the third carrier

How Twilio joins VoiceLink and Plivo as a carrier: on the service's own account, on a tenant's own
account (bring-your-own-carrier, BYOC), outbound and inbound. It follows the model in
[`carriers.md`](carriers.md) (account modes, the catalogue, CR14) and adds rulings TW1–TW33. Where
a ruling changes an older one it says so. Rulings are **default, pending Manas** until he ratifies
them. §4 is the build plan, as work packages for agents working side by side; §5 lists what Manas
must answer.

**Status (2026-12-03).** TW-A to TW-F are built: Twilio is in the catalogue on both account modes,
outbound and inbound, and `0095` activates it. TW-G (this record and observability) is done with
this file; the findings of both independent reviews are fixed (TW31–TW33 and §2 as built,
[`status.md`](status.md) lists each). TW-H (BYOC trunks) is not built, pending Manas (§5 Q1).
Nothing has run against a real Twilio account: every path ran against the mock carrier
(`apps/server/test/mocks/twilio/`), and the staging check of TW30 is still to do
([`operations.md`](operations.md), "Twilio: the staging check"). `0095` may ship in any release;
what waits for the staging check is setting `TWILIO_WEBHOOK_BASE_URL` in production, without which
no Twilio call is placed, offered or answered (TW30). §2 describes the build as it is; where it
differs from the plan it says "As built". Open items are in [`status.md`](status.md), "Twilio, on
the service's account and tenants' own".

Twilio facts marked **(checked)** were read from Twilio's documentation on 2026-12-03. Those marked
**(to confirm)** are from knowledge, or are not settled by Twilio's documentation, and must be
confirmed on a real account before Twilio is switched on in production (TW30).

## 1. Where things stand and what changes

**What already fits.** The catalogue, the mode helpers, the two adapter maps, the credential specs,
recording access per mode and the conformance test (CR14) take a third carrier without a change of
shape. The bridge reads everything through `CarrierModule`; its media loop (`onPstnMessage` in
`core/webrtc-bridge-manager.ts`) already reads `start`, `media` and `stop` frames and ignores the
rest, which is Twilio's Media Streams protocol with three more frame kinds (`connected`, `mark`,
`dtmf`). Twilio's wire audio is μ-law 8 kHz, as Plivo's, so the codec, the clips and the listen tap
are reused. The console already has an alias for it (`twilio: 'Tarang'`,
`packages/web-ui/src/telephonyProviders.ts`), and the super-admin console shows Sync, Add number
and inbound controls from each carrier's capabilities, not its name.

**What did not fit.** Seven things, fixed by the foundation package (TW-A) before any Twilio code
was registered, except the seventh, which the inbound package (TW-E) fixed:

| # | What blocks | Where | Change |
|---|---|---|---|
| 1 | Twilio's `<Stream url>` drops the query string **(checked)**. Our stream URL carries its token and the media worker hint in the query (`?token=…&w=…`) | `core/bridge/carrier-urls.ts` (`streamUrlFor`), `api/routes/webrtc-call.routes.ts`, `cluster/ws-handoff.plugin.ts`, `cluster/media-cluster.ts` (`slotFor`) | A carrier may ask for both in the path (TW8) |
| 2 | Twilio serves recordings from its **API host**. `RecordingAccess` allows by host only, and the Plivo rule (PL6) forbids sending a credential to an API host | `telephony/recording-access.ts`, `utils/recording-proxy.ts`, the analysis fetch | An access entry may also bound the URL's path (TW14) |
| 3 | A service account that is **optional**. The carriers list and campaign start assume a service account is always configured (VoiceLink's is required at load) | `telephony/carrier-catalog.ts`, `telephony/carrier-dial-readiness.ts`, `api/routes/proxy-agency-campaigns/carriers.ts`, `agency/campaign-dialability.ts` (`carrierNotReadyBlocker`) | `serviceAccountReady` on the descriptor, read by `carrierDialReady(p, 'service')` (TW3) |
| 4 | Twilio is the first carrier with a service account **and** synced tenant numbers. `numberModeRefusal` refuses every number added by hand on a `sync` carrier, with or without a credential | `api/routes/super-admin-phone.routes.ts` | A number with no credential is added by hand on any carrier with a service account (TW16, amends CR6) |
| 5 | The calls-per-second gate is Plivo-named | `telephony/plivo/plivo-dial-rate.ts`, `bootstrap/voice.ts` | Moved to `telephony/dial-rate.ts`; the Plivo names stay as re-exports |
| 6 | Callback forwarding to a media worker is Plivo-only | `cluster/ipc-protocol.ts` (`carrier.plivo_callback`), `cluster/media-child.ts`, `cluster/media-cluster.ts`, `cluster/primary.ts`, `api/routes/webhooks.routes.ts` | A second message, `carrier.twilio_callback`, of the same shape |
| 7 | Inbound is written against Plivo: `InboundCarrierApi` is `Pick<PlivoAdapter, …>`, the service builds its client with `createPlivoAdapter`, the URLs and token helpers live under `telephony/plivo/`, the routes are `webhooks/plivo-inbound.ts` | `telephony/credentials/inbound-service.ts`, `credentials/index.ts`, `credentials/inbound-monitor.ts`, `telephony/plivo/inbound-urls.ts`, `inbound-token.ts` | Generalised by the inbound package (TW-E), not the foundation (TW19) |

Nothing else outside `telephony/twilio/` and Twilio's own routes branches on the name (CR14).

## 2. The model

### 2.1 Catalogue entry (`telephony/twilio/twilio.capabilities.ts`)

| Field | Value | Why |
|---|---|---|
| `name` | `'twilio'` | `agency_calls.provider` and `telephony_provider` are `VARCHAR(20)`; `telephony_providers.name` seeded by migration `0094` |
| `cancelsRinging` | `true` | A call has its id (`CA…`) from the create-call answer, and `POST …/Calls/{sid}.json` with `Status=completed` ends it ringing or live. SP3's warning is not shown |
| `machineDetection` | `true` | Synchronous answering-machine detection on a dial that asks (TW11, amended for docs/predictive.md stage 8): `MachineDetection=Enable`, the verdict as `AnsweredBy` on the answer callback. With `cancelsRinging` true, `carrierSupportsPredictive` offers Twilio predictive dialling like Plivo (docs/predictive.md PR2) |
| `accounts` | `{ service: true, tenant: true }` | Manas asked for both |
| `inbound` | `true` (TW-E is built) | Tenant accounts only (TW19, TW21) |
| `recordingsArePublic` | `false` | Twilio asks for HTTP Basic on every media URL **(checked)**, so every recording goes through the recording proxy on both account modes (CR12, B21) |
| `webhookBaseUrl` | `telephony.twilio.webhookBaseUrl` (`TWILIO_WEBHOOK_BASE_URL`) | Env only (the SSRF rule in `factory.ts`) |
| `serviceAccountReady` (new) | `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` both set | The service account is optional (TW3). Read by `carrierDialReady(p, 'service')` and `serviceAccountDialReady(p)` (`telephony/carrier-dial-readiness.ts`) |
| `tenantAccountsReady` | absent | The API host is a constant in code (TW5), as Plivo's |

The carrier module (`twilio.media.ts`): `answeredHangup: 'rest'`, `mediaUrlInDialRequest: false`
(the stream URL goes in the TwiML we return on answer), `cancelsRinging` from the capabilities, a
`lifecycle`, and the new `streamTokenIn: 'path'` (TW8). The adapter's `ProviderCapabilities`:
`cancelRinging: true`, `queuesOutboundDials` absent, `ringTimeoutSeconds` from
`TWILIO_RING_TIMEOUT_SECONDS`, `recordsOnDemand: true`. It has no `cancelDialRequest`: the dial
returns the call id at once, so a ringing leg is hung up with `endCall` (the documented rule on
`TelephonyProvider.cancelDialRequest`).

As built, Twilio's fixed host, API version, id shapes and the recording URL we build live in one
leaf, `telephony/twilio/twilio-ids.ts` (`TWILIO_API_BASE`, `TWILIO_API_HOST`, `TWILIO_ACCOUNT_SID`,
`TWILIO_CALL_SID`, `TWILIO_RECORDING_SID`, `twilioRecordingUrl`, `isTwilioRecordingUrlOf`), so the
recording access and the catalogue entry read it without loading config;
`twilio.credential-spec.ts` re-exports `TWILIO_API_BASE`.

### 2.2 The credential (`twilio.credential-spec.ts`)

| Field | Kept | Rule |
|---|---|---|
| `account_sid` | public (`public_config`) | `^AC[0-9a-f]{32}$`, a main account's or a subaccount's. It is the **account reference**, unique per carrier, as typed |
| `auth_token` | sealed, write-only (B19, B20) | `^[0-9a-f]{32}$`, trimmed. The hint is cut from it |

The **Auth Token** is required, not an API key: Twilio signs its webhooks with the account's Auth
Token **(checked)**, so a credential that cannot check a signature cannot be used (TW4). The same
pair is sent as HTTP Basic on every REST request and recording fetch.

- `check`: `GET /2010-04-01/Accounts/{sid}.json`, redirects refused, 10 s. 2xx whose body says
  `status: "active"` is `ok`; 2xx with `suspended` or `closed`, 401, 403 and 404 are `rejected`;
  anything else is `unreachable`. The answer's body carries the account's `auth_token`: only its
  `status` is read, and the body is never logged or kept.
- `listNumbers`: `GET …/IncomingPhoneNumbers.json?PageSize=100`, at most 10 pages (1,000 numbers,
  else `too_many`). The host is always the constant. The next page's path is read from
  `next_page_uri` (an account-relative path, **checked**) only when it matches this account's own
  `IncomingPhoneNumbers.json` path; anything else ends the sync as `unreachable`. A number is kept when its
  `account_sid` is the credential's and `capabilities.voice` is true; else it is skipped
  (`other_account`, `not_voice`, `invalid_number`: the existing reasons). The label is
  `friendly_name`. Numbers are normalised with `plivoNumberToE164` (`@magick-agency/domain`), the
  one rule sync and the inbound answer both use; its name is not changed (the mobile app mirrors it).
- `reservedAccountRefs`: the service's own `TWILIO_ACCOUNT_SID` when set (CR3), so no tenant
  credential can name the service's account.
- Rotation: the adapter checks a signature against the current token and those still inside the
  rotation grace, as Plivo's does: a callback signed with the old Auth Token verifies for the 24 h
  after a rotation, then is refused 403 (end to end in `twilio-callback-retry-rotation.test.ts`).

The **service account** is the same pair from env. A change of `TWILIO_AUTH_TOKEN` is a restart;
callbacks of calls live across it fail their signature and are ended by the ring deadline or the
max duration (accepted). As built, the service adapter is built even while the pair is unset
(`createTwilioServiceAdapter`), so a lookup by name never throws: it refuses every dial before
sending (`CarrierDialNotSentError`, `configuration`) and verifies no callback.

### 2.3 Placing and ending a call (`twilio.adapter.ts`)

Create call: `POST https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls.json`, form-encoded:

| Param | Value |
|---|---|
| `To`, `From` | E.164 with `+`; anything that is not a phone number is refused before sending (`CarrierDialNotSentError`, `destination` or `configuration`), so no `sip:` or `client:` target can be dialled |
| `Url`, `Method=POST` | the answer callback (`…/twilio/webrtc-answer/:callId?token=…`). `Twiml` is never sent: the answer is anchored by Twilio fetching the URL |
| `StatusCallback`, `StatusCallbackMethod=POST`, `StatusCallbackEvent=ringing`, `=completed` | the status callback, with Twilio's connection overrides `#rc=2&rp=ct,5xx` as its fragment (§2.7). `answered` is not asked for (the answer callback is the answer); `initiated` tells us nothing the create-call answer did not |
| `Timeout` | `TWILIO_RING_TIMEOUT_SECONDS` (default 45) |
| `TimeLimit` | the call's max duration (Twilio documents no bound beyond "depends on account and configuration"; we send at most 86400, **to confirm**) |

Every callback URL is checked to be under `TWILIO_WEBHOOK_BASE_URL` before sending, as Plivo's
`checkCallbackUrl` does. The answer must carry a `sid` matching `^CA[0-9a-f]{32}$`: it is the
`providerCallId`. A 2xx without one is `CarrierDialOutcomeUnknownError`.

A dial first takes a slot at the calls-per-second gate (`telephony/dial-rate.ts`, key
`twilio:<owner sid>`). Twilio does not refuse past its rate, it queues **(checked: 1 a second per
account by default)**, and a queued dial would ring a customer for an agent who has moved on. So the
gate keeps us at `TWILIO_CALLS_PER_SECOND` (default 1), and a dial that gets no slot in
`TWILIO_DIAL_RATE_MAX_WAIT_MS` is refused unsent (PL7's behaviour).

The key is the account's **owner**: a subaccount's parent, a main account itself
(`twilio/twilio-account-owner.ts`). So the service's account and its subaccounts, and two tenants'
subaccounts of one parent, count in one window. Whether Twilio counts a subaccount's dials against
its parent's rate is **to confirm** (TW30): Twilio describes the rate as each account's own, a
subaccount's included, but its pooled rate for SIP trunks covers a parent and its subaccounts, and
an account's rate is set by Twilio, not read from the API. Keying by the owner is the side that
cannot overshoot; if the rate is per subaccount, siblings registered here share a window they did
not need to share, which shows as `local_gate` refusals rather than customers rung late. The owner
is the Accounts fetch's `owner_account_sid` (`GET /2010-04-01/Accounts/{sid}.json`; only that field
is read, the body carries the Auth Token). Nothing is stored: each process asks once per account at
its first dial (bounded at 3 s) and keeps the answer, as an account's owner never changes. Until it
has one (the first lookup, or one that failed, asked again after a minute) the account counts in its
own window, as before. This covers the service's account (its SID from env) and every credential
alike, those added before this change included.

Hangup and cancel are one request: `POST …/Calls/{sid}.json` with `Status=completed`, which ends a
call ringing or live **(to confirm: the Call resource lists `canceled | completed` for an update
with no behaviour; `completed` on a queued call is taken to cancel it, final status `canceled`)**. As built, two answers mean "already gone": 404 (an unknown call) and 400 with
Twilio's code 21220 (a call not in progress, `TWILIO_CALL_NOT_IN_PROGRESS`, **checked**); the plan
named 404 only. Because 21220 may also be Twilio's answer to `Status=completed` on a call still
queued or ringing, a 21220 is followed by one `Status=canceled` (best effort, logged, never thrown)
before the call is taken as gone. What `Status=completed` answers on a call that has already ended
(200 or 21220) is not documented; both are handled. The mock ends a ringing call on
`Status=completed` and reports it `canceled`. The id is checked against `^CA[0-9a-f]{32}$` before
any URL is built. A call cancelled while Twilio still has it queued sends no status callback
**(checked)**; the bridge has already settled it locally (`answeredHangup: 'rest'`).

`getCallStatus`: `GET …/Calls/{sid}.json`, its `status` and `duration`, which the ring deadline
has Twilio's lifecycle classify as a terminal callback (§2.5). `getRecordingUrl`: `GET
…/Calls/{sid}/Recordings.json`, the first recording a callback would be accepted for (`completed`,
on this adapter's account, its Recording SID well-formed) built into our own URL (§2.8, TW31).
`limitCallDuration`: `POST …/Calls/{sid}.json` with `TimeLimit` alone (at most 86400), for an
inbound leg once bound (§2.10). Twilio documents `TimeLimit` on an update but not whether it then
counts from the call's start or from the update **(to confirm)**: the code assumes the start.
`startRecording` and `limitCallDuration` are best effort (the caller logs a failure and goes on):
a malformed id or callback URL is refused before any request, no answer is `unreachable`, and a
non-2xx is read as `auth_rejected` (401, 403), `unreachable` (429, 5xx) or `refused` (any other).
Answering-machine detection (TW11, amended): on a dial that asks (a campaign with
`machine_detection` on, its paced dials only), the create-call adds `MachineDetection=Enable` and
`MachineDetectionTimeout=4` (Twilio takes 3–59, default 30) and leaves `AsyncAmd` out (false).
Detection is then synchronous **(checked against Twilio's AMD reference)**: Twilio holds the call
until its verdict and only then requests the answer `Url`, with `AnsweredBy` = `human`,
`machine_start`, `fax` or `unknown` (`unknown` when the timeout is reached). `machine_*` and `fax`
are read as a machine (`isTwilioMachineVerdict`); the bridge answers it with the hangup TwiML, hangs
the call up by its SID, and ends it `completed`/`machine` before the answer is anchored, so no agent
is joined or picked (docs/carriers.md, "Answering-machine detection"). `human` and `unknown` are a
person, put through as any call. With `Enable` the verdict comes as soon as Twilio has one (a
person is usually told after a short greeting and `MachineDetectionSpeechEndThreshold`, 1.2 s, of
silence); `DetectMessageEnd` would wait for a greeting's end, longer for a verdict we only hang up
on. Whether a live call's `AnsweredBy` arrives as documented is part of the staging check (TW30).

### 2.4 Media

On answer Twilio fetches the answer URL and runs the TwiML we return:

```xml
<Response>
  <Start><Recording recordingStatusCallback="…/twilio/webrtc-recording/:callId?token=…#rc=2&amp;rp=ct,5xx" recordingStatusCallbackMethod="POST"
                    recordingStatusCallbackEvent="completed" channels="mono" trim="do-not-trim"/></Start>
  <Connect><Stream url="wss://<host>/api/v1/webrtc-call/:callId/pstn-stream/<provider token>[/<w>]"/></Connect>
</Response>
```

`<Start><Recording>` is present only when the call records. `<Connect><Stream>` is bidirectional;
nothing follows it, so the call ends when our socket closes, as well as on the REST hangup. The
stream URL must be `wss://` with no query or fragment (`renderTwilioAnswerTwiml` throws otherwise),
and every attribute value is XML-escaped. The answer and callback URLs keep their token in the
**query**: Twilio keeps the query of a `Url` or a callback, and drops only `<Stream url>`'s. The
recording callback carries the connection overrides as its fragment (§2.7); the stream URL and the
answer `Url` carry none.

| Bridge hook (`CarrierMediaProtocol`) | Twilio |
|---|---|
| `formatLabel`, `wireFormat` | `μ-law 8kHz`, `mulaw8` |
| `negotiatesOnStart` | `true`: `connected` arrives first and is ignored; the relay opens on a valid `start` |
| `parseStart` | `start.mediaFormat.encoding === 'audio/x-mulaw'` and `sampleRate` 8000 (a number on the wire: compare as text); `carrierCallId` = `start.callSid`, `streamId` = `start.streamSid`, which must match `^MZ[0-9a-f]{32}$` (`TWILIO_STREAM_SID`): a `start` without one is refused as a bad encoding is (`reason: 'stream_id'` in the log line) |
| `createCodec`, `encodeClip` | `MulawTranscoder` and `pcmToMulaw`, as Plivo |
| `frameOutbound` | `{ event: 'media', streamSid, media: { payload } }`; with no stream id it returns null and the bridge sends nothing (`frameOutbound` may return null for any carrier) |
| inbound frames | `media` (read by the bridge as today), `stop` (ends the call `pstn_stream_stopped`), `mark` and `dtmf` (ignored) |

The bridge's changes for Twilio are where the stream URL carries its token (TW8) and skipping a
null frame.

### 2.5 Lifecycle (`twilio.webhook.ts`)

| Twilio | Our event (`CallEvent.eventType`) | Settles as |
|---|---|---|
| answer URL fetched (`CallStatus=in-progress`) | `answer` (the anchor) | |
| status `ringing` | `ringing` | |
| status `queued`, `initiated`, `in-progress` | none | |
| status `completed` | `hangup` | `completed` when answered (the answer seen, or a `CallDuration` above 0); else `failed` |
| status `busy` | `hangup` | `busy` |
| status `no-answer` | `hangup` | `no_answer` |
| status `canceled` | `hangup` | `canceled` |
| status `failed` | `hangup` | `failed` |

A terminal status is a `hangup` event that carries its classification as `dispositionStatus` in
its metadata. `classify(answered)` folds the bridge's answer anchor in, as Plivo's does. In
Twilio's terms `completed` is a call that was answered and ended **(checked)**, so a `completed`
with a `CallDuration` above 0 counts as answered, and one with no duration and no answer seen here
(picked up, but its answer callback refused or lost, so never put through) settles `failed` with
the outcome `completed` (`TELEPHONY_ERROR` on the row), as Plivo's reader does; never `no_answer`.
As built, a customer who hangs up on an answered call ends it `pstn_stream_stopped` (Twilio's
`stop` frame on our socket comes before the status callback), not `remote_hangup`. `rawCause` is
`CallStatus` with `SipResponseCode` when sent. The carrier's own duration (`CallDuration`) rides in
the event's metadata. Twilio does not promise the order of status callbacks **(checked)**: a
`ringing` that arrives after the answer changes nothing; one for an answered call that has already
ended (after the stream's `stop` or close, or after the terminal) sends nothing to Twilio and is
logged at info as out of order; any later callback for a leg already settled sends nothing and
says so at info. `SequenceNumber` is kept in the metadata for the log line.

The ring deadline (PL8) settles a call as its terminal callback would. When it finds a call with
neither the answer nor a terminal seen, it reads the call (`getCallStatus`), and Twilio's lifecycle
classifies what it hears (`classifyEndedState`, `twilio.media.ts`): the call resource's `status`
and `duration` are taken as a status callback's `CallStatus` and `CallDuration` and classified as
in the table with no answer seen. So a `completed` with no duration settles `failed` (outcome
`completed`, `TELEPHONY_ERROR`), one with a duration `completed`, a `canceled` `canceled`, and
`busy`, `no-answer` and `failed` as in the table. The row carries the classifier's outcome, not
`ring_deadline_carrier_ended`; the warning logged at the deadline says the deadline settled it.
Any other state (`queued`, `ringing`, `in-progress`, unknown) is ended `no_answer`
(`ring_deadline_passed`) and hung up. Plivo has no such classifier: its `completed` still settles
`no_answer` through the bridge's table (`RING_DEADLINE_CARRIER_ENDED`, §5 Q12).

### 2.6 Errors

| Twilio's answer to create-call | Error | Effect (existing rulings) |
|---|---|---|
| 401 | `CarrierAuthRejectedError` | PL2: campaign paused `carrier_auth`, credential marked `invalid` against that secret version. On the service account there is no credential to mark: the dial fails and the refusal is counted |
| 429 | `CarrierRateLimitedError('twilio', 'carrier')` | PL7: back-pressure, contact goes back uncharged |
| no slot at our gate | `CarrierRateLimitedError('twilio', 'local_gate')` | PL7 |
| other 4xx (403 geo permission, 400 unverified or invalid number, 404) | `CarrierDialRefusedError` with the status | PL1: a plain refusal. Counted by PL11 (5 in a row pauses `carrier_refusing_calls`) |
| 5xx | `CarrierDialRefusedError` with the status | not counted by PL11 (CR4's rule) |
| timeout, or a network failure after the request was written | `CarrierDialOutcomeUnknownError` | the redial is deferred (`DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS`) |
| could not connect | `CarrierDialNotSentError('network')` | unplaced leg |
| bad number, no webhook base, callback off the base, no max duration | `CarrierDialNotSentError` | unplaced leg |
| `req.signal` aborted before sending | `CarrierDialAbortedError` | unplaced, not counted |

Each counts once in `carrier_dial_refusals_total{provider="twilio"}` by the existing kinds. Twilio's
own error `code` from the JSON body is logged and put in the error message; no rule reads it.
Concurrency (B22, CR13, CR15) needs nothing: admission and pacing are by account mode and
credential, never by carrier.

### 2.7 Callbacks and signatures (`twilio-signature.ts`, `api/routes/webhooks/twilio.ts`)

Routes under `/api/v1/webhooks/twilio` (the base is `TWILIO_WEBHOOK_BASE_URL`):

```
POST /twilio/webrtc-answer/:callId?token=…[&w=…]      Url: we answer TwiML
POST /twilio/webrtc-status/:callId?token=…[&w=…]      StatusCallback
POST /twilio/webrtc-recording/:callId?token=…[&w=…]   recordingStatusCallback
```

Each is checked as Plivo's are (PL9): the purpose-bound webhook token (Q6), then Twilio's signature
from the account the call was placed on (`bridge.carrierCallbackAdapter(callId, 'twilio')`, the
credential for `call_control`, or the service adapter for a null credential). The signature
**(checked)**: `X-Twilio-Signature` is base64 of HMAC-SHA1, keyed by the Auth Token, over the full
URL Twilio was given (query included) followed by every POST parameter, sorted by name, each name
joined to its value with nothing between. The URL is rebuilt with `carrierCallbackUrl` from the env
base as written, never from the request's Host or path, exactly as the Plivo route does. The
compare is constant-time, against every token (current and in grace) and every signing form, with
no early exit. As built (`twilioSigningUrls`), the URL is accepted in each form Twilio may have
signed: as written, without any `user:password@`, and for https without an explicit port and with
`:443` added (Twilio drops both before signing an https callback). Only POST
is verified. A refused answer callback is answered `<Response><Hangup/></Response>`, a refused
status or recording callback 403, and one that failed to process 503 (a hangup for the answer
callback). A refusal is a callback that is wrong: a bad token or signature, a replay, a call that
is unknown or of another carrier, a credential that cannot serve (revoked, shredded, another
tenant's). A fault is one we could not check or process: the call row or its credential could not
be READ (the database, the credential store or this server's keyring; `carrierCallbackAdapter`
throws rather than answering null), the bridge failed, or the recording URL could not be written
(`handleCarrierRecording` resolves `failed`). A fault is never answered 403, which Twilio never
retries. The answer callback's fault stays a hangup: Twilio never retries an answer `Url`, and a
non-2xx there has Twilio speak its own error message to the customer before it ends the call.
Plivo's routes draw the same line (their status and recording callbacks 503 on a read fault).
Twilio also signs the media socket's handshake (over the stream URL alone); we do not
check it, the path token being the check (TW8).

Twilio's signature has no nonce. The replay guard (`bridge.claimCallbackNonce`) is given the
SHA-256 of the signature itself (as built, `twilio-sig:` plus the hex digest, `twilioReplayKey`):
an exact replay of a status or recording callback is refused, and a callback that failed to process
is answered 503 and gives its claim back, so a retry of it is processed once. Redis failing fails
open here, with a log line, as for Plivo's outbound callbacks. The **answer** callback is not
claimed: a repeat carries the same signature, and refusing it would hang up a live call; the
bridge's answer is idempotent per leg and returns the same plan (TW9).

**Retries.** By default Twilio retries a callback only when the connection fails (`rc=1`, `rp=ct`),
never on an HTTP answer we give, 5xx included **(checked**, on Twilio's "Webhooks connection
overrides" page**)**. So every status and recording callback URL we hand Twilio ends in connection overrides
that retry a 5xx too: `#rc=2&rp=ct,5xx`, one constant (`TWILIO_CALLBACK_RETRY_OVERRIDES` in
`twilio.adapter.ts`, `withTwilioCallbackRetries`), on the dial's `StatusCallback`, the TwiML's
`<Recording recordingStatusCallback>`, `startRecording`'s `RecordingStatusCallback` and the inbound
TwiML App's `StatusCallback` (§2.10). Never on the answer `Url`, outbound or inbound: a call we
cannot answer is put down (the inbound one gets the fallback). Not `4xx` (a refusal a retry cannot
change) and not `rt` (a callback that timed out may have been processed); Twilio holds call-related
requests to 15 s whatever is asked **(checked)**. The overrides are the URL's **fragment**: Twilio
leaves it out of the signature and no HTTP request carries it **(checked)**, so the URL our routes
verify over is fragment-free (`twilioCallbackPublicUrl` drops any fragment a request line carries
anyway). Whether Twilio honours the overrides on each of the four URLs is on the staging check
(TW30). A callback that never comes at all is the recovery sweep's (§2.8, TW31).

With media workers a callback whose URL carries `w` runs in its worker, through
`carrier.twilio_callback`, which carries the public URL, the form params and only Twilio's
signature header.

### 2.8 Recordings

- Outbound: `<Start><Recording>` in the answer TwiML when the call records. Inbound: the adapter's
  `startRecording` (`POST …/Calls/{sid}/Recordings.json`, `RecordingStatusCallback` with the
  connection overrides of §2.7, `RecordingChannels=mono`) once an agent is put through, as Plivo's Record API is used
  (`recordsOnDemand`).
- The recording callback is read only when `RecordingStatus=completed`, its `AccountSid` is the
  adapter's and its `RecordingSid` matches `^RE[0-9a-f]{32}$`. The URL we store is **built by us**:
  `https://api.twilio.com/2010-04-01/Accounts/{sid}/Recordings/{RE…}.mp3`. The callback's own
  `RecordingUrl` (which has no file extension) is never stored. A recording callback naming another
  account, or not yet `completed`, is answered 200 and stores nothing.
- An inbound call's recording (started at the bind) posts its callback to the same outbound
  `…/twilio/webrtc-recording/:callId` route, with the `webhook` token minted at the bind.
- Access (`recording-access.ts`, both modes): host `api.twilio.com` matched exactly, HTTP Basic on
  the first request only, and the new path bound: the URL must be exactly this account's
  `/2010-04-01/Accounts/{sid}/Recordings/RE….mp3` with no query. So a forged `recording_url` cannot
  turn the credentialed GET into a read of account data, which is why PL6 keeps `api.plivo.com`
  out. Redirect hops go only to `TWILIO_RECORDING_REDIRECT_HOSTS` (empty by default, RC4's rule) and
  never carry the credential.
- The tenant entry runs after the wrapper has opened the credential for `recording`, so revoking it
  ends playback and analysis (B21). The service entry takes the pair from env; while the service
  account is not configured it refuses `credential_unavailable` with the kind `store_unconfigured`,
  which is not a permanent refusal (a later attempt may succeed once env is set).
- A first URL on `api.twilio.com` that is not of this shape is refused before any request with the
  reason `url_not_allowed` (`RecordingHostRefusedError`, `utils/recording-proxy.ts`), counted as
  `host_not_allowed` in `recording_fetch_failures_total`.
- **A recording whose callback never comes** (TW31). Twilio retries a recording callback we answer
  5xx only because its URL asks it to (§2.7), and a callback lost on the way, or refused on every
  retry, never comes. One whose URL could not be written (`handleCarrierRecording` resolves
  `failed`) is answered 503 so Twilio's retry stores it, and the call stays queued meanwhile, for
  the sweep should every retry fail too. The carrier module declares `recoversMissingRecordings` (Twilio alone): a call
  that asked for a recording, was answered (an inbound leg: its recording started at the bind) and
  ended with no recording URL is noted at its end (`core/bridge/recording-recovery.ts`: a Redis
  sorted set, so a call ended in a media worker is seen; in memory without Redis). A recording
  callback that stores its URL takes the call out again, so the set holds only calls whose callback
  never came, or has not come yet. Every 2 minutes the main process (`startRecordingRecovery`,
  `bootstrap/voice.ts`) reads the calls that ended 2 to 30 minutes ago, page by page (50 a page)
  until none is left, at most 2,000 calls or one 2-minute interval a pass, and for each whose row
  still has no URL asks `getRecordingUrl` (`GET …/Calls/{sid}/Recordings.json`) on the account the
  call was placed on (its credential resolved for `recording`, so a revoked one is not asked, B21;
  the service's own account for none). What it answers is stored through the callback's own path
  (`handleCarrierRecording`): our built URL, written only to a row that asked for a recording and
  has none, recording-ready fired for the analysis. A recovered URL whose write failed is not
  counted as stored and stays queued for the next pass. A call whose row has its URL is dropped
  unasked; one with no finished recording yet is asked again until it ages out at 30 minutes, the
  analysis's default wait for a recording. Shutdown stops a running pass after the call it is on
  and waits for it before the pool closes. No carrier name is read: the bridge reads the module's
  declaration (CR14).
- **Recordings a tenant keeps elsewhere** (a limitation, not handled). Twilio answers the `.mp3`
  404 for a recording its account has sent to External Storage, and serves encrypted bytes for an
  account with Voice Recording Encryption **(checked)**. Neither is detected: such a tenant's recordings
  neither play nor reach the analysis. A tenant account for this
  service must keep both off.

### 2.9 Numbers

- Tenant account: `number_source` is `sync` (the spec has `listNumbers`). PL4, PL5, PL13 and CR7
  apply unchanged.
- Service account: a super-admin adds each number by hand with no credential (TW16). A tenant sync
  that lists a number already registered reports a conflict, as today (PL5).
- Verified caller IDs (numbers Twilio lets an account present but does not host) are not synced
  (TW17).
- Sync normalises numbers with `plivoNumberToE164`, which today turns a two-digit `12` into `+12`:
  a sync would keep such a "number" (on Plivo too). A finding older than this build, open in
  `status.md`.
- In the super-admin console a number on Twilio's service account offers no "Move to a tenant's
  account" (Twilio's tenant numbers sync, CR6) and no Inbound panel (TW21). "Add number" offers
  Twilio for the service's own account only, with no account picker and a note that a tenant's own
  numbers come from Sync numbers (TW16).

### 2.10 Inbound

Twilio's TwiML App is the same thing as Plivo's Application: one object on the tenant's account
holding the answer URL (`VoiceUrl`), the hangup URL (`StatusCallback`) and the fallback
(`VoiceFallbackUrl`), with each number pointed at it (`VoiceApplicationSid` on the
IncomingPhoneNumber). So the stored columns (`inbound_app_id`, the three URLs, the token hash,
`inbound_previous_app_id` on the number) and every operator action (Enable, Disable, Re-point,
health, Link, Unlink) keep their meaning. A number's own `VoiceUrl` is never touched: clearing
`VoiceApplicationSid` on Unlink puts it back in force.

```
POST /twilio/inbound-answer/:credentialId?token=…   the app's VoiceUrl
POST /twilio/inbound-status/:credentialId?token=…   the app's StatusCallback
POST /twilio/inbound-fallback                       fixed TwiML (or TWILIO_INBOUND_FALLBACK_URL)
```

Checks are Plivo's (`docs/inbound.md` §3.1): the credential's purpose token, the signature over the
**stored** URL plus the request's query, the To number synced from this credential and linked. The
neutral decision from the router (`InboundAnswerDecision`, `seams/inbound-call-router.ts`) is
rendered as TwiML: `stream` is `<Connect><Stream>`, `spoken` is `<Say language="en-GB">` then
`<Hangup/>`, `hangup` is `<Hangup/>`. From and To arrive in E.164. The call id is `CallSid`. The
`MEDIA_WORKERS=0` invariant for inbound (IB8) is unchanged.

As built (`api/routes/webhooks/twilio-inbound.ts`, `telephony/twilio/twilio-inbound.*.ts`):

- The App's `StatusCallback` carries the connection overrides `#rc=2&rp=ct,5xx` (§2.7,
  `TWILIO_INBOUND_STATUS_OVERRIDES`); its `VoiceUrl` does not. The fragment is not stored and not
  signed, and the health check reads an App's URL with or without it as the same URL, so an App made
  before the overrides is not flagged: it gets them on its next Re-point.
- The status callback is replay-keyed by its signature's hash, per credential
  (`claimInboundCallbackNonce`, TW9); one that fails to process is answered 503 and gives its key
  back, so Twilio's retry is processed. A credential that could not be READ (its row, the
  credential store or the keyring: `inboundCallbackAdapter` throws) is such a fault, not a refusal:
  503 on the status URL, the fallback message on the answer URL (Twilio never retries an answer; a
  503 there would only send the caller to the App's `VoiceFallbackUrl`, by default the same
  message). A credential that cannot serve is refused (403, `<Hangup/>`). When Redis cannot answer, the replay guard answers
  `unavailable` and this route fails **open** (TW32): the callback, its signature already checked,
  is processed with a warning, as Twilio's outbound callbacks are. Failing closed would spend
  Twilio's two retries inside the outage and then lose the hangup and its `CallDuration`; a replay
  of a hangup is idempotent. Plivo's inbound callbacks still fail closed (503; Plivo retries, and its
  fallback answers the caller). The answer callback is not keyed. A callback whose `AccountSid`
  names another account is refused, and one whose query carries `token` more than once is refused
  as having no token (on Plivo's inbound routes too).
- A connectable inbound leg bound to an agent gets a `TimeLimit` on Twilio's side
  (`limitCallDuration`, best effort, once per call, on the credential the call arrived on; only on a
  carrier whose module declares `limitsInboundCallDuration`, checked before the credential is
  resolved): the seconds it has run, plus the bound maximum, plus 60 (counted from the call's
  start, to confirm, §2.3). Our own max-duration timer still ends it; the
  limit only bounds a leg the server lost. The inbound TwiML carries no limit, and nothing is sent
  while the call is on hold.
- A number is found by its E.164 (`IncomingPhoneNumbers.json?PhoneNumber=…`) and linked by setting
  its `VoiceApplicationSid`; an empty value clears it. Twilio lists `voice_application_sid` as `''`,
  not null, for a number on no App.
- The fallback is `TWILIO_INBOUND_FALLBACK_URL` when set (fetched with GET), else our own `POST
  …/twilio/inbound-fallback`, which answers fixed TwiML (`TWILIO_INBOUND_FALLBACK_TWIML`).
- Twilio sends no hang-up source: the hangup's source is empty. A withheld caller arrives as a
  word spelled on a keypad (`TWILIO_WITHHELD_CALLERS`): `+7378742833` RESTRICTED, `+2562533`
  BLOCKED, `+8656696` UNKNOWN, `+266696687` ANONYMOUS and `+86282452253` UNAVAILABLE each read as a
  withheld caller, never matched to a contact or offered as a number to call back (which of them
  a network really sends is on the staging check).
- The inbound monitor warns at boot, per carrier, while a credential has inbound enabled in
  production without that carrier's fallback setting (`TWILIO_INBOUND_FALLBACK_URL` for Twilio).
- A number on the service's Twilio account cannot be linked: it has no credential, so its link
  blocker is `not_synced` (TW21).
- A number attached to a SIP trunk (`trunk_sid` on its IncomingPhoneNumber) sends its calls to the
  trunk. Setting a number's `VoiceApplicationSid` clears its `trunk_sid`, and the other way round
  **(checked)**: so writing our App onto a trunk number would succeed and silently take it off the
  tenant's trunk. No path ever does (TW33): `setNumberApp` answers `on_trunk` and writes nothing for
  a number on a trunk with an App to set. Link reads `trunk_sid` and refuses such a number
  (`phone_number_not_linkable`, the operator told to take it off the trunk in Twilio's console
  first), changing nothing, and refuses the same way if it was put on a trunk since the read.
  Re-point's recreate path refuses (409 `phone_number_not_linkable`, naming the numbers) before any
  write while a linked number is on a trunk. Unlink and the §8.2 cascade release the link and leave
  the number on its trunk (audited `carrier: 'skipped_on_trunk'`, the previous App kept in the audit
  row). The health check reads each linked number (the first 25 a check; one lookup each, which
  gives both its trunk and its App) and names each found on a trunk (`numbers_on_trunk`), and the
  15-minute health pass logs them per credential and sets `agency_inbound_numbers_on_trunk` (0 when
  none, or when no check could ask), so a linked number a tenant moves onto a trunk after Link is
  seen. Twilio cleared its App when the trunk was set, and taking the number off the trunk does
  not give it back: the number is then on no App, and its calls go to its own `VoiceUrl` (or
  nowhere). The same lookup names it then (`numbers_off_app`, as it names a linked number the
  tenant pointed at another App in the console), the pass counts it in
  `agency_inbound_numbers_off_app` (alert `agy-inbound-numbers-off-app`), and **Re-point puts it
  back**: with the App still there, Re-point, once its new token is committed, reads each linked
  number (the first 25, holding no lock) and sets our App on one found off it and not on a trunk
  (never one on a trunk), and its answer and audit row name them. So the
  remedy for a number on a trunk is: to leave it there, Unlink it; to take its calls here, the
  tenant takes it off the trunk in Twilio's console, then a super-admin re-points the credential.
- **Region of a number.** An account homed in US1 can still route one number's inbound calls to
  another region (IE1, AU1) **(checked)**, and calls handled there are not on `api.twilio.com`. TW5
  does not cover this: such a number's callbacks may be signed with that region's Auth Token (every
  call refused with a hangup), and if they verify, recording, the time limit and the hangup of its
  calls go to the US1 API and get 404 (the hangup reads it as already gone). Link and the health
  check do not see a number's region. Tenants must keep linked numbers on US1; the staging check
  confirms what happens on a number routed elsewhere.

## 3. Rulings

| ID | Ruling | Status |
|---|---|---|
| TW1 | Twilio is a carrier named `twilio` in the catalogue, supporting the service's account and tenants' own accounts (CR1). Everything outside `telephony/twilio/` and its routes reads its catalogue entry, never its name (CR14) | default, pending Manas |
| TW2 | The provider row is seeded `inactive` (`0094_twilio_provider.sql`), so credentials can be made but nothing is offered or dialled. `0095_twilio_active.sql` activates it, written by the package whose end-to-end test proves the dial path (TW-D), as `0002` and `0019` did for Plivo | default, pending Manas |
| TW3 | The service's Twilio account is **optional**: `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` are both set or both unset (boot refuses one without the other, and refuses malformed values), and required when `TELEPHONY_ENABLED_PROVIDERS` names `twilio`. `CarrierDescriptor.serviceAccountReady` says whether it is configured; `carrierDialReady(p, 'service')` reads it with the webhook base. A service account that is not ready is not offered by `GET /proxy/agency/carriers`, a campaign on it is not started (409, PL12's refusal), and a dial is refused unsent. VoiceLink declares none and behaves as before. Amends CR10's "not checked again here" | default, pending Manas |
| TW4 | A tenant credential is the Account SID (public, the account reference) and the Auth Token (sealed). API keys are not accepted in this build: an API key cannot check a webhook signature, so the Auth Token would be needed anyway. Subaccounts work as accounts of their own | default, pending Manas |
| TW5 | Every request goes to the constant `https://api.twilio.com` (`TWILIO_API_BASE`), never a host from tenant data or env. Accounts homed in another Twilio region are not supported in this build, nor is a number whose inbound calls a US1 account routes to another region (§2.10). If they are needed later, the region is a closed enum on the credential mapped to hosts in code, never a host a tenant types | default, pending Manas |
| TW6 | The service account's SID is reserved: a tenant credential naming it is refused at create and rotate (`reservedAccountRefs`, CR3) | default, pending Manas |
| TW7 | A dial is `To`, `From`, the answer `Url`, the status callback for `ringing` and `completed`, `Timeout` and `TimeLimit`. Inline `Twiml` is never sent. Numbers that are not E.164 phone numbers are refused before sending | default, pending Manas |
| TW8 | `CarrierModule.streamTokenIn` is `'query'` (VoiceLink, Plivo: unchanged) or `'path'` (Twilio). For `'path'` the stream URL is `…/webrtc-call/:id/pstn-stream/<token>` with the media worker hint as one more segment (`…/<token>/<w>`). The token check, the hold of early frames and the handoff are the same code; only where the two values are read differs. The token segment is redacted wherever a URL is logged or put on a span (`utils/redact-url.ts`), and the route is in the media-leg rate-limit bucket and the frame-size table | default, pending Manas |
| TW9 | A Twilio callback is accepted only with the purpose-bound token in its URL and a valid `X-Twilio-Signature` from the account the call was placed on (current token, or a previous one inside the rotation grace), over the URL the dial handed Twilio (PL9's rule). A status or recording callback is accepted once (the signature's hash is its replay key; a failed one, a call or credential that could not be read or a recording URL that could not be written included, is answered 503 and gives the key back; 403 only for a refusal), and every status and recording callback URL carries the connection overrides `#rc=2&rp=ct,5xx` so Twilio retries a 5xx (§2.7). The answer callback is not replay-keyed and carries no overrides: it is idempotent per leg | default, pending Manas |
| TW10 | Hangup and ringing cancel are the same request (`Status=completed` by call id), never sent with an empty or malformed id. A 404, or a 400 with Twilio's 21220 (not in progress), is "already gone"; a 21220 is first followed by one `Status=canceled`, best effort, for a call Twilio may still hold queued or ringing (§2.3). SP3 does not apply: `can_cancel_ringing` is true. The ring deadline (PL8) applies with `TWILIO_RING_TIMEOUT_SECONDS` | default, pending Manas |
| TW11 | ~~No answering-machine detection: neither other carrier uses it and the bridge never asks.~~ **Amended (docs/predictive.md stage 8):** synchronous detection on a dial that asks (`MachineDetection=Enable`, `MachineDetectionTimeout=4`, no `AsyncAmd`); `AnsweredBy` of `machine_*` or `fax` is a machine, hung up before any agent is joined (outcome `machine`); `human` and `unknown` are a person. `machineDetection: true`, pinned by the conformance test (§2.3) | default, pending Manas |
| TW12 | Errors map as §2.6. Only a 401 is a verdict on the credential (PL1, PL2). The calls-per-second gate is per Twilio owner account across every process, default 1 (PL7): a subaccount counts in its parent's window, learnt from the account's `owner_account_sid` at its first dial in each process, its own until then (§2.3). Whether Twilio's own rate is shared with the parent is on the staging check (TW30) | default, pending Manas |
| TW13 | Recordings are never public (`recordingsArePublic: false`): both account modes go through the recording proxy with HTTP Basic. Mono MP3, started from the answer TwiML (outbound) or on demand at the bind (inbound) | default, pending Manas |
| TW14 | `RecordingAccess` gains `urlAllowed?(url)`, applied to the first URL by every fetch (playback proxy and analysis). Twilio's entry allows only its own account's recording path on `api.twilio.com`. The stored URL is built from the validated recording id, never taken from the callback. An API host is allowed in an access entry only with such a path bound (amends PL6's wording, not its intent) | default, pending Manas |
| TW15 | Tenant numbers come from the credential's sync (`IncomingPhoneNumbers`), voice-capable numbers of that account only; PL4, PL5, PL13, CR7 unchanged | default, pending Manas |
| TW16 | A number with **no credential** may be added by hand on any carrier that has a service account, whether or not its tenant numbers sync. A number **with** a credential is added by hand only on a `manual` carrier, as before. Amends CR6 ("a carrier whose numbers are synced refuses numbers added by hand") | default, pending Manas |
| TW17 | Verified caller IDs are not synced and cannot be used as caller IDs | default, pending Manas |
| TW18 | Concurrency caps (B22, CR13, CR15), dial readiness (PL12), the carriers list and labels (CR10, PL10, PL16: "Tarang (Twilio)" for operators, "Tarang" for tenants) apply to Twilio unchanged | default, pending Manas |
| TW19 | Twilio inbound is **in this build**, as its own package (TW-E) after outbound, on tenant accounts only. `inbound` is `true` only once TW-E is done. The inbound operator service becomes carrier-neutral: `InboundCarrierApi` is an interface each inbound carrier implements, and the carrier's client, URL set and error class come from a per-carrier entry, not from Plivo imports. Amends CR11 ("inbound stays Plivo-only") | default, pending Manas |
| TW20 | Inbound on Twilio is one TwiML App per credential, named `inbound-<credential id>` as Plivo's Application is; Link sets a number's `VoiceApplicationSid` and remembers the one it had; Unlink puts it back. The number's own `VoiceUrl` is never changed | default, pending Manas |
| TW21 | Numbers on the **service's** Twilio account take no inbound calls here: inbound state lives on a credential row, and the service account has none | default, pending Manas |
| TW22 | The inbound fallback is `TWILIO_INBOUND_FALLBACK_URL` when set, else our own `inbound-fallback` route, by the same rules as Plivo's (`docs/inbound.md` §3.3) | default, pending Manas |
| TW23 | Live listening needs nothing new: the wire is `mulaw8`, mapped to A-law by the listen tap as for Plivo (LS17) | default, pending Manas |
| TW24 | Contracts do not change for the core build (carrier names are strings on the wire; capability fields exist). So the mobile app's Dart wire types do not change; the literal check is still run. As built, TW33 added two fields on the super-admin inbound health, `numbers_on_trunk` and `numbers_off_app`, and Re-point's answer `TelephonyCredentialInboundRepointResponse` (its `repoint`: the numbers restored, left on a trunk, not checked) (`packages/contracts/src/api/platform/super-admin-inbound.ts`): super-admin only, so the Dart types are unaffected. Comments that say "Plivo" where they now mean "the carrier" are corrected in the docs package | default, pending Manas |
| TW25 | Observability: no new metric for the core build (TW33 added two inbound gauges, `agency_inbound_numbers_on_trunk` and `agency_inbound_numbers_off_app`). `provider="twilio"` appears in the existing series because the label's vocabulary is the catalogue. Alert rules and the dashboard are checked for `plivo` written as the only tenant carrier (descriptions, the dashboard's provider option) and widened | default, pending Manas |
| TW26 | The golden end-to-end suite (`apps/e2e`) gets no Twilio spec in this build, as it has none for Plivo. The server's Twilio mock (`apps/server/test/mocks/twilio`) is written so the simulator can mount it. Since then the suite has specs for both carriers (`22-inbound`, `30-carriers`; docs/e2e.md §4) | default, pending Manas |
| TW27 | Twilio "BYOC Trunks" (the tenant's own SIP carrier connected into its Twilio account) are still a tenant account in our sense: same credential, same Calls API. Two things differ: each dial must name the trunk (`Byoc=BY…`), and the trunk's numbers are not in `IncomingPhoneNumbers`, so they cannot be synced. The design: an optional public field `byoc_trunk_sid` on the credential; a credential with one sends `Byoc` on every dial, refuses Sync, and takes its numbers by hand, pinned (CR6's path), so the number source becomes a property of the credential on this carrier. Inbound on trunk numbers is not offered. It is package TW-H, built only when Manas says so (§5 Q1) | default, pending Manas |
| TW28 | Each new env name is documented in `apps/server/.env.example`, `operations.md` and `DEPLOYMENT.md`: `TWILIO_WEBHOOK_BASE_URL`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_CALLS_PER_SECOND` (1), `TWILIO_DIAL_RATE_MAX_WAIT_MS` (5000), `TWILIO_REQUEST_TIMEOUT_MS` (15000), `TWILIO_RING_TIMEOUT_SECONDS` (45, 5–120), `TWILIO_INBOUND_FALLBACK_URL`, `TWILIO_RECORDING_REDIRECT_HOSTS` | default, pending Manas |
| TW29 | User-facing copy never names the vendor to a tenant (PL10) and tells a tenant to contact support for anything on a carrier account (PL15). Operator copy names "Account SID" and "Auth Token" as Twilio's console does | default, pending Manas |
| TW30 | Twilio is switched on in production only after a staging check on a real Twilio account has passed: `TWILIO_WEBHOOK_BASE_URL` is not set in production before then. `0095` may ship in any release: while the base is unset every Twilio dial is refused before anything is sent, no Twilio account (the service's or a tenant's) is offered for campaigns or started, and enabling inbound on a Twilio credential is refused (`inbound_unconfigured`). The check (`operations.md`, "Twilio: the staging check") covers what Twilio's documentation leaves open or a region can change: the recording media answer (direct or a redirect, and to which host) first; `Status=completed` on a queued, ringing and ended call and what it answers; `TimeLimit` on a live call and where it counts from; the `<Say language="en-GB">` voice an account defaults to; that the connection overrides are honoured on all four callback URLs; the recovery's read of a call's recordings; Twilio's answer-URL timeout against our 4 s inbound budget; the withheld-caller numbers; a number on a SIP trunk; a number routed to another region; number paging on the account; whether two subaccounts of one parent share its calls a second (TW12); and one full outbound and inbound call with recording and playback, on both account modes | default, pending Manas |
| TW31 | A recording whose callback never comes is fetched: a carrier module may declare `recoversMissingRecordings` (Twilio alone). A recorded, answered call that ends with no recording URL is noted (and taken out again when its callback stores the URL), and every 2 minutes the main process asks the carrier's `getRecordingUrl` for each such call that ended 2 to 30 minutes ago, every one due in a pass (bounded at 2,000 calls or one interval; one whose write failed stays queued), on the account the call was placed on (its credential resolved for `recording`: a revoked one is not asked). What it answers goes through the recording callback's own path and checks (`completed`, this account's, our built URL, never over a stored URL) | default, pending Manas |
| TW32 | Twilio's inbound status callback fails **open** when the replay guard cannot be asked (Redis down, the guard answering `unavailable`): processed with a warning once its signature has passed, as Twilio's outbound callbacks are. Twilio retries a 503 at most twice (the overrides, §2.7), so failing closed would lose the hangup and leave the leg live through an outage. Plivo's inbound callbacks still fail closed | default, pending Manas |
| TW33 | We never set the App of a Twilio number attached to a SIP trunk: Twilio clears a number's `trunk_sid` when its `VoiceApplicationSid` is set, so the write would succeed and silently take the number off the tenant's trunk. Link refuses such a number with the reason told to the operator; Re-point's recreate path refuses naming the numbers; Unlink and the cascade release the link and leave the number on its trunk (`skipped_on_trunk`); Re-point with its App still there leaves it too (it puts back only a linked number found off the App and not on a trunk). The inbound health check names each linked number found on a trunk, and each found off our App and not on a trunk (on no App: taken off a trunk, which leaves it on none; or on another App), and the 15-minute pass logs them and counts them in `agency_inbound_numbers_on_trunk` and `agency_inbound_numbers_off_app` (alerts `agy-inbound-numbers-on-trunk`, `agy-inbound-numbers-off-app`). The remedy that works for a number on a trunk: Unlink it to leave it there, or have it taken off the trunk and then Re-point | default, pending Manas |

## 4. Build plan

Seven packages, and an eighth that waits for Manas. Packages in one wave run side by side and own
disjoint files. An agent may **read** anything; it may **write** only what its package owns. Each
agent that runs integration tests works in its own git worktree with its own `.test-env.local.json`
(root `CLAUDE.md`), runs a package's tests from inside its directory, and verifies the server's
integration as CI does (`INTEGRATION_LANE=rest`, then `INTEGRATION_LANE=wall-clock`). Guard tests
are mutation-checked. Nothing is pushed without Manas.

```
Wave 0   TW-A
Wave 1   TW-B   TW-C   TW-F          (after TW-A)
Wave 2   TW-D   TW-E                 (after TW-B and TW-C)
Wave 3   TW-G                        (after all)
Later    TW-H                        (after TW-G, only on Manas's yes)
```

### TW-A Foundation (wave 0, alone)

**Status: built** (`57a2421` 0094, `dd14724` config, `251d469` optional service accounts and the
path-token stream, `9e4714b` `urlAllowed`, `c25d00e` the neutral calls-per-second gate, `c497d48`
callback wiring with no route, `cf6535b` TW16). The request-log scrubber also redacts the token in
the path form (`packages/observability/src/url-scrub.ts`, `7e48b65`), which the plan had left to
`utils/redact-url.ts` alone. Campaign saves are not checked for a ready service account: only the
carriers list, start and the dial are (TW3).

**Goal.** Every carrier-neutral change Twilio needs, and every shared file, with **no Twilio
registered**: behaviour is unchanged and every existing test passes.

**Owns.**

- `packages/db/migrations/0094_twilio_provider.sql` (seed `('twilio', 'Twilio', 'inactive')`, `ON
  CONFLICT DO NOTHING`; down deletes the row when no number or credential references it).
- `apps/server/src/config/blocks/voice.ts` (`twilioSchema`, `telephony.twilio`, TW3's checks),
  `config/blocks/analysis.ts` (`twilioRecording.redirectHosts`), `apps/server/.env.example`.
- `telephony/carrier-catalog.ts` (`serviceAccountReady?`), `telephony/carrier-dial-readiness.ts`,
  `api/routes/proxy-agency-campaigns/carriers.ts`, `agency/campaign-dialability.ts`, and any other
  reader that offers or starts a dial on a service account.
- `telephony/carrier-module.ts` (`streamTokenIn`), `telephony/plivo/plivo.media.ts` and
  `telephony/voicelink/voicelink.media.ts` (declare `'query'`), `core/bridge/carrier-urls.ts`,
  `core/webrtc-bridge-manager.ts` (the three `buildCarrierUrls` calls), `api/routes/webrtc-call.routes.ts`
  (the path-token routes), `cluster/ws-handoff.plugin.ts`, `cluster/media-cluster.ts` (`slotFor`),
  `api/middleware/rate-limit.middleware.ts`, `utils/ws-limits.ts`, `utils/redact-url.ts`.
- `telephony/recording-access.ts` (`urlAllowed`, the Twilio deps: service pair, redirect hosts; no
  Twilio entry yet), `utils/recording-proxy.ts`, the analysis fetch that uses the resolver,
  `cluster/analysis-child.ts`, `cluster/analysis-child-main.ts`.
- `telephony/dial-rate.ts` (moved from `plivo/plivo-dial-rate.ts`, neutral names, the key prefixed
  by carrier for new callers and unchanged for Plivo), `telephony/plivo/plivo-dial-rate.ts`
  (re-exports), `bootstrap/voice.ts`.
- `cluster/ipc-protocol.ts` (`carrier.twilio_callback`, its parsers, the one signature header),
  `cluster/media-child.ts`, `cluster/primary.ts`, `api/routes/webhooks.routes.ts`, and two new
  files as **stubs that register no route**: `api/routes/webhooks/twilio.ts` (exports
  `TwilioCallbackInput`, `TwilioCallbackAnswer`, `TwilioCallbackForwarder`, `handleTwilioCallback`,
  `registerTwilioWebhookRoutes`) and `api/routes/webhooks/twilio-inbound.ts`
  (`registerTwilioInboundWebhookRoutes`). After this package TW-D owns the first and TW-E the second.
- `api/routes/super-admin-phone.routes.ts` (`numberModeRefusal`, TW16).
- `apps/server/test/unit/telephony/carrier-conformance.test.ts` (the new descriptor field held to
  the service adapter map, generically), and the tests of every file above.

**Reads only.** `telephony/plivo/**` other than the two files named, `packages/contracts`.

**Depends on.** Nothing.

**Tests.** Unit: `carrier-urls` for both token places and with a hint; the path-token route and
its handoff slot; redaction of the token segment; `urlAllowed` refused on the first URL in the
proxy and in analysis; `carrierDialReady('service')` with a catalogue double; the carriers list
and campaign start with a service account that is not ready; `numberModeRefusal` for a double with
a service account and synced numbers; config (one of SID and token without the other, malformed,
`TELEPHONY_ENABLED_PROVIDERS=twilio`); the IPC parsers. Real Postgres: the migration up and down.
Existing Plivo and VoiceLink suites unchanged and green.

**Accepted when.** `pnpm lint`, `pnpm test`, `pnpm test:integration` (both lanes), `pnpm
test:tooling` are green with printed counts; `carrierNames()` is still `voicelink`, `plivo`; no
route under `/webhooks/twilio` exists.

### TW-B Carrier core (wave 1)

**Status: built** (`ae507de`). Differences from the plan are in §2 ("As built"): the ids in
`twilio-ids.ts`, the hangup's 400/21220, the signing forms, `frameOutbound` with no stream id.

**Goal.** Twilio as a registered carrier: catalogue entry, carrier module, adapter on both account
modes, credential spec, signature, callback readers, recording entries.

**Owns.** `apps/server/src/telephony/twilio/` (`twilio.capabilities.ts`, `twilio.media.ts`,
`twilio.adapter.ts` with `TwilioAdapter`, `createTwilioServiceAdapter`, `createTwilioAdapter`,
`setTwilioTransportForTests`, `renderTwilioAnswerTwiml`, `TWILIO_HANGUP_TWIML`;
`twilio.credential-spec.ts` with `twilioSpec`, `TWILIO_API_BASE`; `twilio-signature.ts` with
`TWILIO_SIGNATURE_HEADER`, `computeTwilioSignature`, `verifyTwilioSignature`; `twilio.webhook.ts`
with `normalizeTwilioCallback`, `twilioCallEvent`, `classifyTwilioOutcome`,
`twilioCallbackFromEvent`; `twilio-carrier.fixture.json`). The one registry line in each of
`telephony/carrier-catalog.ts`, `carrier-modules.ts`, `factory.ts` (`SERVICE_ADAPTERS`,
`TENANT_ADAPTERS`), `credentials/credential-specs.ts`, and Twilio's `service` and `tenant` entries
in `recording-access.ts`. From here on TW-B is the only writer of those five files. Tests:
`test/unit/telephony/twilio/**`, the Twilio pins in `carrier-conformance.test.ts`,
`provider-capabilities.test.ts` and `carrier-modules.test.ts`.

**Reads only.** Everything TW-A made; `api/routes/webhooks/twilio.ts` (its types).

**Depends on.** TW-A.

**Tests.** Unit, with an injected fetch: the create-call body field by field; every row of §2.6;
abort before and after the gate; id guards on hangup; `getCallStatus` mapping; `startRecording`;
the TwiML (escaping, `wss://` only, recording on and off); signature vectors (query in the URL,
sorted params, an empty value, a previous token inside the grace, a wrong token); every row of
§2.5 from fixture callbacks, and out-of-order ones; `parseStart` (good, wrong encoding, wrong
rate); the spec (`check` verdicts, paging, `next_page_uri` off the account refused, skips,
`too_many`, the reserved SID); recording entries (path bound, another account's path, the API's
other paths, a query). Conformance: Twilio pinned as both modes, not inbound, never a public
recording, and added to `SERVICE_ACCOUNT` in that test.

**Accepted when.** The conformance and capability tests are green with Twilio in the catalogue;
no file outside `telephony/` names it; the Auth Token appears in no log line or error (a test
greps the adapter's log output).

### TW-C Mock carrier (wave 1)

**Status: built** (`a0e99a0`; TW-D added the list of a call's recordings, `a7a612c`). Its findings
went into TW-B and TW-D and are recorded in §2. Since the second review it also models a number's
App and trunk excluding each other (a test attaches a number to a trunk, takes it off one,
which leaves it on no App, or points it at another App as the tenant would in the console:
`attachNumberToTrunk`, `detachNumberFromTrunk`, `pointNumberAt`), the connection overrides (retries as `rc` and `rp` ask, the
fragment left out of the signature, inbound included), checks that our outbound media is base64
μ-law (`frameProblems`), and can hold back a recording callback or send it late. Committed files hold no literal Twilio-shaped id or
32-hex token (GitHub's secret scanning would refuse the push): tests build them from pieces.

**Goal.** A mock Twilio for tests, the shape of `test/mocks/plivo`: REST, signed callbacks, the
media stream, written from §2 and Twilio's own documents, **not** from TW-B's code, so the two
check each other.

**Owns.** `apps/server/test/mocks/twilio/` (`mock-carrier.ts`, `carrier-call.ts`, `signature.ts`,
`index.ts`) and `apps/server/test/unit/load/mock-twilio-carrier.test.ts`.

It serves: Accounts fetch, Calls create, fetch and update, `Calls/{sid}/Recordings`, the recording
media with Basic auth, `IncomingPhoneNumbers` list (paged) and update, `Applications` create,
fetch, update, delete and list by name; scripted calls (ring, answer, busy, no answer, fail,
customer hangs up) that fetch the answer URL, open the stream to the **path-token** URL, send
`connected`, `start`, paced μ-law `media`, `stop`, and post signed status and recording callbacks;
faults (401, 429, 5xx, timeout, a wrong signature, a repeated callback, callbacks out of order); an
inbound call to a linked number.

**Reads only.** `test/mocks/plivo/**`, `docs/twilio.md`.

**Depends on.** TW-A (the path-token route's shape). Runs beside TW-B.

**Tests.** The mock's own unit tests, among them its signature against a vector worked by hand.

**Accepted when.** Its tests are green, and `pnpm test:tooling` passes (a mock read from another
package needs a `READ_BY` rule; `apps/e2e` has imported this one since its Twilio specs).

### TW-F Consoles (wave 1)

**Status: built** (`c47b0c7`).

**Goal.** Operators can run Twilio end to end; tenants see it by its alias.

**Owns.** `apps/super-admin/src/**`, `apps/console/src/**`, `packages/web-ui/src/telephonyProviders.ts`
and their tests.

Work: check every screen against a provider row `{ service_account: true, tenant_accounts: true,
number_source: 'sync', supports_inbound: … }` (no carrier has had this shape): "Add number" offers
the carrier for the service's account only and shows no account picker
(`apps/super-admin/src/utils/carrierModes.ts`, `PhoneNumberCreateModal.tsx`); Sync on its
credentials; the credential form from the server's `fields`; inbound controls by `supports_inbound`;
copy that says "Plivo" or "Application" where it now means any carrier; "Tarang (Twilio)"
(`operatorCarrierName`); the console's carrier choice and labels with a service account and a
tenant account of one carrier side by side (CR10: the service account's label is the alias alone).

**Reads only.** The server's routes and contracts.

**Depends on.** TW-A (TW16's server rule).

**Tests.** Component tests with that provider row; copy in simple Indian English, British spelling.

**Accepted when.** `pnpm lint` and the three packages' unit tests are green; no tenant-facing
string names a vendor.

### TW-D Outbound callbacks and the end-to-end call (wave 2)

**Status: built** (`34351c7` the routes, `a7a612c` a call through the bridge, `2cb8cc6` `0095`,
`705cd30` the end-to-end call on both account modes). `twilio-ring-deadline-wall-clock.test.ts` is
in the wall-clock lane.

**Goal.** A Twilio call from dial to settled row, on both account modes, in one process and with
media workers; Twilio activated.

**Owns.** `apps/server/src/api/routes/webhooks/twilio.ts` (the real `handleTwilioCallback` and
routes), `cluster/media-cluster.ts` (the Twilio forwarder; TW-A's part is done), 
`core/webrtc-bridge-manager.ts` and `core/webrtc-bridge-session.ts` for wave 2 (a change there is
expected to be nil; any made is listed in the hand-over), `packages/db/migrations/0095_twilio_active.sql`,
and tests: `test/unit/api/routes/twilio-webhooks.test.ts`, `test/unit/cluster/twilio-callback-forwarding.test.ts`,
`test/unit/core/webrtc-bridge-twilio.test.ts`, `test/integration/telephony/twilio-rig.ts`,
`twilio-call-e2e.test.ts`, `twilio-cluster-forwarding.test.ts`, `twilio-dial-rate.test.ts`,
`live-listen-twilio-e2e.test.ts`.

**Reads only.** `telephony/twilio/**`, `test/mocks/twilio/**`.

**Depends on.** TW-B, TW-C.

**Tests.** Unit: each refusal of §2.7 (bad call id, bad token, no adapter, bad signature, replayed
status, repeated answer answered with the same plan, a failed one giving its claim back). Mock
carrier and real Postgres (`twilio-call-e2e`, after `plivo-call-e2e`): a campaign dial and a
soft-phone dial, on a tenant credential and on the service account; answer, audio both ways,
agent hangs up, customer hangs up; hang-up while ringing stops the ring; busy, no answer, failed;
recording stored as our built URL and played through the proxy; 401 pauses `carrier_auth` and
marks the credential; 429 and the gate as back-pressure; five 4xx pause `carrier_refusing_calls`;
a credential cap refusing (CR13); a revoked credential ending playback; the ring deadline with a
lost terminal; a number added by hand on the service account dialling there, and a service
campaign refusing a pinned number (CR9). Wall-clock lane: the cluster forwarding and listen tests.

**Accepted when.** Both integration lanes green with counts; the mutation checks named in the PR
(signature compare, the path bound, the id guard) each go red when broken.

### TW-E Inbound (wave 2)

**Status: built** (`90334fa` the carrier-neutral operator service, `6fa3e30` Twilio inbound). The
registry is `telephony/inbound/inbound-carriers.ts`; Plivo's old paths (`telephony/plivo/inbound-urls.ts`,
`inbound-token.ts`) re-export the neutral modules. An inbound call's recording callback, which goes
to the outbound `webrtc-recording` route, is proven end to end on the mock carrier (`8c65cdb`:
stored, played and a replay refused); on a real call it is the staging check's step 7.

**Goal.** The inbound operator service carrier-neutral, and Twilio inbound working on it.

**Owns.** `telephony/credentials/inbound-service.ts`, `credentials/index.ts`,
`credentials/inbound-monitor.ts`; new neutral modules under `telephony/inbound/`
(`inbound-carrier-api.ts` with the `InboundCarrierApi` interface and its error type, `inbound-urls.ts`
and `inbound-token.ts` moved from `telephony/plivo/`, which keep re-exports; a per-carrier registry
`inbound-carriers.ts` giving each inbound carrier's client factory, route names, env settings and
copy); `telephony/twilio/twilio-inbound.api.ts`, `twilio-inbound.wire.ts`, `twilio-inbound.webhook.ts`;
`api/routes/webhooks/twilio-inbound.ts`; `api/routes/super-admin-telephony-credentials/inbound.ts`;
the one-line flip `inbound: true` in `twilio.capabilities.ts` (TW-B is finished by then); the
inbound test in `carrier-conformance.test.ts` (it reads the registry instead of adapter methods);
tests `test/unit/telephony/twilio/twilio-inbound*.test.ts`, `test/unit/api/routes/twilio-inbound-webhooks.test.ts`,
`test/integration/telephony/twilio-inbound-e2e.test.ts`, `twilio-inbound-admin.test.ts`,
`twilio-inbound-connect-bridge.test.ts`.

**Reads only.** `agency/inbound/**`, `seams/inbound-call-router.ts`, `webhooks/plivo-inbound.ts`
(the pattern), the bridge. A needed change in a file TW-D owns is asked of the lead, not made.

**Depends on.** TW-B, TW-C. Runs beside TW-D.

**Tests.** Every existing Plivo inbound suite green and unchanged in what it asserts (the proof
the generalisation changed nothing). Unit: the Twilio wire readers, each refusal of the inbound
route, TwiML for each decision. Mock carrier and real Postgres: Enable (app made, URLs and token
hash stored), health (`app_missing`, `url_mismatch`), Re-point, Disable, Link and Unlink with the
previous app restored; a call to a linked number answered, held, put through, recorded on demand,
hung up by either side; closed hours; an unlinked or unsynced number; a wrong signature; a
revoked credential; inbound refused 409 on a service-account number's carrier row where the code
path can reach it (TW21).

**Accepted when.** Both lanes green; `carrierSupportsInbound('twilio')` is true; `git grep -n
"plivo" apps/server/src/telephony/credentials/` shows only the registry line and comments.

### TW-G Docs, observability and review (wave 3)

**Status: built** for the docs and observability (this record, `carriers.md`, `decisions.md`, the
other docs below, the Grafana descriptions; `DEPLOYMENT.md` 8.9, `operations.md` "Enabling Twilio" and
"Twilio: the staging check"; `architecture.md`, added after the second review; the alert
`agy-inbound-numbers-on-trunk`, and later `agy-inbound-numbers-off-app`). Two independent reviews were run apart; their findings are listed
in `status.md` as they are fixed or left open.

**Goal.** The record brought up to date and the whole build reviewed.

**Owns.** `docs/carriers.md` (Twilio in §2, CR6, CR10 and CR11 amended), `docs/decisions.md`
(TW1–TW33; B18 note), `docs/architecture.md`, `docs/modules.md`, `docs/seams.md`, `docs/inbound.md`, `docs/listening.md`,
`docs/e2e.md` ("not covered yet"), `docs/operations.md` and `DEPLOYMENT.md` (env, a "Twilio"
section beside 8.6, the staging check of TW30 as a runbook), `docs/status.md`, `docs/README.md`,
the doc table in root `CLAUDE.md`, this file (status of each package); `grafana/**` and
`packages/observability/**` (TW25; `pnpm test:grafana`); comment-only corrections in
`packages/contracts` (then `node tooling/contracts-literals.mjs --check`, and the Dart `dart test`
if any literal moved).

**Depends on.** TW-A to TW-F.

**Tests and review.** The full set: `pnpm lint`, `pnpm test`, both integration lanes, `pnpm
test:grafana`, `pnpm test:release`, `pnpm test:tooling`, `pnpm build`. An independent review of
the diff for: a secret in a log, a host or URL taken from tenant data, a rule that reads a
carrier's name outside `telephony/`, copy rules. Counts go in the PR description, not in the docs.

**Accepted when.** All green; the review's findings are fixed or listed as open in `status.md`.

### TW-H Twilio BYOC trunks (later, only on Manas's yes)

**Status: not built**, pending Manas (§5 Q1).

**Goal.** TW27. **Owns** at that time: the `byoc_trunk_sid` field and `Byoc` param in
`telephony/twilio/`, a per-credential number source in `telephony/carrier-number-source.ts`,
`api/routes/super-admin-phone.routes.ts` and the sync route, the matching contract field and the
super-admin screens. It changes `packages/contracts`, so it ships with its consumers and the Dart
check in one commit. **Depends on** TW-G.

## 5. Open questions for Manas

Each has a default the build proceeds on.

1. **Twilio BYOC trunks (TW27).** Do tenants need to dial through their own SIP carrier connected
   to Twilio, or is "BYOC" here only the tenant's own Twilio account? *Default: the tenant's own
   Twilio account only; TW-H is not built.*
2. **Service account (TW3).** Should the service have a Twilio account of its own at all, and if
   so is it optional per deployment? *Default: supported and optional; production boots without it.*
3. **Auth Token, not API keys (TW4).** A tenant must hand over its account's Auth Token, which is
   the master secret of that Twilio account (or subaccount). Acceptable? *Default: yes, and
   operators are told to prefer a subaccount.*
4. **Regions (TW5).** Is any tenant's Twilio account homed outside the default (US) region?
   *Default: no; the default host only.*
5. **Inbound in this build (TW19).** Twilio inbound is built (TW-E) and ships with outbound:
   `inbound` is `true` in the catalogue in the same release as `0095`. Should it wait for a later
   release instead? *Default: it ships now. It takes no call until a super-admin enables inbound on
   a tenant's Twilio credential, which is refused while `TWILIO_WEBHOOK_BASE_URL` is unset (TW30).*
6. **Calls a second (TW12).** Twilio's default is 1 new call a second per account, half of Plivo's.
   A tenant with a raised limit needs `TWILIO_CALLS_PER_SECOND` raised for every account on this
   server. Is one value per deployment enough, or should it be per credential? *Default: one per
   deployment, as Plivo.* A subaccount counts in its parent's window (§2.3) until the staging check
   shows Twilio counts each subaccount on its own; then the owner key can go.
7. **Activation (TW2, TW30).** Who provides a real Twilio account for the staging check, and what
   waits for it? *Default: `0095` ships with any release (holding it would hold every server
   release); `TWILIO_WEBHOOK_BASE_URL` is not set in production until the staging check passes, and
   without it no Twilio call is placed, offered or answered.*
8. **Verified caller IDs (TW17).** Should numbers a tenant has only verified on Twilio (not bought
   there) be usable as caller IDs? *Default: no.*
9. **Recording format (TW13).** Mono MP3, as the other carriers' recordings reach analysis today.
   Is dual-channel wanted for Twilio? *Default: mono.*
10. **The stream token in the URL path (TW8).** Twilio leaves two places for it: the path, or a
    custom parameter read from the first frame after the socket opens. The path keeps one token
    check for every carrier and is redacted in logs; the parameter keeps the token out of URLs but
    means holding an unauthenticated socket until its first frame. *Default: the path.*
11. **Golden end-to-end suite (TW26).** *Default: no Twilio spec now.*
12. **The ring deadline's `completed` (PL8).** Answered for Twilio: the ring deadline settles a
    call as Twilio's terminal callback would (§2.5), so a `completed` nobody was seen to answer
    settles `failed`, not `no_answer`. Still open for Plivo: the ring deadline reads its CDR's
    `completed` as `no_answer` (`RING_DEADLINE_CARRIER_ENDED`), while its status callback settles
    an unanswered `completed` `failed`, so a customer who picked up a call we never put through is
    redialled as unreached. The same lifecycle classifier would fix it, but the CDR's `call_state`
    values are unconfirmed until Plivo's live check (`status.md`), and a CDR `completed` with an
    answer time is a call the callback would settle `completed`. Should Plivo follow?
    *Default: unchanged, `no_answer`.*
