# GosSIP as a carrier (GS)

**Status: built, 2026-12-30, off until its account is set (GS1). Nothing here is live, and no real
carrier call has been made through it.** GosSIP is our own SIP edge: a separate service that turns a SIP trunk into signed
HTTP callbacks and a media WebSocket. Here it is one more carrier (`docs/carriers.md`), named
`gossip`, for outbound calls by human agents, by power or predictive dialling. The super admin enters the trunks.

It may be named as the dependency it is, with its SDK `@magick-comms/gossip-sdk` (B17, amended by Manas
2026-12-31). Its repository, docs and paths are never cited; the guard
`test/unit/branding/no-external-references.test.ts` holds that.

Out of scope: inbound calls, transfer, and tenants
entering trunks themselves (each trunk also needs a firewall change by a person).

## 1. The account and its trunks

| # | Ruling |
|---|---|
| GS1 | **One account mode: the service's own.** `accounts: { service: true, tenant: false }`; a call's credential is always null (CR1). The "account" is this deployment's own GosSIP consumer: its base URL, token, callback secrets and public URL, from env. A consumer id is never shared between deployments or products. The account is optional in the sense of TW3: with none of it set `serviceAccountReady` is false (a part of it is refused at boot, §8), so nothing is offered, started or dialled, and no campaign may be put on it (`campaignsNeedReadyServiceAccount`, this carrier alone). That is the off switch, and the default. |
| GS2 | **A trunk is not an account; it is a property of a number.** Trunks are rows of `gossip_trunks`; `phone_numbers.gossip_trunk_id` says which trunk a number goes out on. A campaign or a soft phone call picks a caller ID as today, and the caller ID decides the trunk. A number is given its trunk when a super admin adds it, and can be moved to another trunk later; calls already up stay on the old one. |
| GS3 | **Shared or reserved.** `gossip_trunks.tenant_id` null is a shared trunk; set, it is reserved for that tenant and never changes. A reserved trunk's numbers may be assigned to its tenant only, and a number assigned to anyone else cannot be moved onto it: both refused in the repository, under a lock, for every caller. |
| GS4 | **The trunk is chosen again at the dial, from the database.** The adapter looks up, by our call id, the call's tenant and caller ID, an active `gossip` number, its assignment to that tenant, and an enabled trunk that is shared or that tenant's (numbers matched by digits, sent as `+` E.164). No row: `CarrierDialNotSentError('configuration')`, nothing sent. So a stale cache or a wrong assignment cannot put one tenant's call on another's trunk. |
| GS5 | **Caller IDs come from the inventory only.** The inventory half of AN2 is always on for this carrier (a descriptor flag, never a name test, CR14), whatever `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` says: there are no campaigns from before it, and a number without a trunk cannot be dialled from. For the same reason a tenant is offered this carrier for a campaign only while it has a number on it, after its other carriers: nobody else's choices or default change. |

## 2. Where trunks and passwords live

`gossip_trunks`: id, label, `tenant_id` (nullable), `enabled`, the trunk's settings (host, port,
transport, auth mode, username, realm, registration, number format, country code, caller-ID
header, allowed prefixes, channels, calls per second, options probe), the sealed password with
its key id and version, who and when. The settings are the edge's own fields, checked by our form
and again by the edge.

- **GS6.** The password is sealed by the credential sealer that seals carrier credentials (B19):
  same keyring or KMS key, sealing context `{provider: 'gossip', credentialId: <trunk id>,
  tenantId: <reserved tenant, or 'shared'>, version}`, so a sealed value moved to another row does
  not open. It is never returned (`password_set` only), logged or audited. An edit that leaves it empty keeps
  it, except when the server, port, transport, username or realm changes: then it must be entered again, so a
  stored password is never sent to a new place. With no key configured, a trunk
  with a password cannot be saved. The keyring check at boot and
  the key move (`rewrap-telephony-credentials`, SEC128) cover these rows too.
- **GS7.** Only super-admin routes read or write trunks (`/super-admin/gossip/trunks`), each write
  audited. Deleting is refused while a number that is not deleted points to the trunk, and a deleted
  number lets go of its trunk. It comes back only on a trunk ("Restore" on the Phone numbers page, under Deleted). Disabling stops new dials at once and takes the trunk off the edge;
  calls already up go on.

## 3. Keeping the edge equal to the database

The edge forgets its trunks when it restarts, so the database is the truth and we push it.

- **GS8.** One `TrunkSync` runs, in the main process only. Its source reads the primary database
  on every call and throws when the read fails, since a partial list would remove working trunks.
  A trunk whose password will not open (no key for it, or a seal that does not fit) is returned by id
  alone: what the edge has of it is left alone, the page says why, and every other trunk is still pushed.
  A key service that cannot be reached fails the whole run instead, which is tried again soon.
  It is asked to sync at boot, after each edit, and when the edge's signed `edge-started` message
  arrives (`POST /api/v1/webhooks/gossip/events`; answered 503 while the sync is not running, so that the
  edge sends it again). Its own check runs every 5 minutes; there is no other polling. A media worker whose dial finds the trunk missing tells the
  main process over IPC, which syncs.
- Because a failed read always throws, an empty list is believed (`allowEmpty`): disabling the last
  trunk takes it off the edge.
- A trunk reserved for a deleted tenant is left out, whether it is on or not, so the edge drops it at the
  next check. The page says so, and offers no "Turn on": move or delete its numbers, then delete it.
- **Status per trunk** is read when the super admin opens or refreshes the page: the last sync
  result for the trunk (pushed, refused and why) and the edge's own state (up, down, unknown;
  registered or not). Nothing is stored. An edit the edge refuses leaves the trunk there with its old
  settings, which calls go on using; the page says so. A trunk that is off reads so once the edge no longer has it.
- **One deployment per account.** Two that share a consumer id remove each other's trunks. When check
  after check finds our trunks changed, the page shows a banner and `agy-gossip-trunk-sync-contested`
  fires; the sync itself keeps putting them back.
- Our numbers are not registered at the edge as inbound numbers: a call does not need it, and it
  would let calls in.

## 4. What the carrier declares

| Descriptor / module | Value | Why |
|---|---|---|
| `cancelsRinging` | true | A hang-up cancels a ringing call. |
| `ringFirstBatchMax` (new, optional) | 10 | GS9, §7a. |
| `asksBeforeSurplusCancel` (new, optional; module) | true | GS9, §7a. |
| `machineDetection` | false | It has none. |
| `inbound` | false | Out of scope. |
| `recordsCalls` (new, optional) | only with `GOSSIP_RECORDING_BUCKET` set | GS11. |
| `campaignsNeedReadyServiceAccount` (new, optional) | true | GS1. |
| `callerIdsFromInventoryOnly` (new, optional) | true | GS5. |
| `holdsBusyCallerIds`, `unknownDialSpendsAttempt`, `trunkFaultsPauseCampaign` (new, optional) | true | §5. |
| `namedMeansPlaced` (new, optional; module) | true | §5, "No clear answer". |
| `tellsUnheardAnswers` (new, optional; module) | true | §5: its media opens only once somebody has picked up. |
| `numbersNeedTrunk` (new, optional) | true | GS2. |
| `recordingsArePublic` | false | GS11. |
| `recoversMissingRecordings` (module) | true | GS11: a recording whose callback never came is asked for, as TW31. |
| `answeredHangup` | `rest` | `DELETE` of the call. |
| `mediaUrlInDialRequest`, `streamTokenIn` | true, `query` | |
| `wireFormat` | `alaw8` | A-law 8 kHz both ways; an A-law station leg passes through. |

It has no hold message either: when the customer's side puts the call on hold, the agent hears
silence and we cannot say why.

- **GS10. Hooks added to the seams**, all optional, absent on the other carriers, whose code paths
  and tests stay as they are:
  1. A **settled** result of `initiateCall` (GS12).
  2. `media.readInbound(frame)`: GosSIP's media messages are flat (`{event:'media', payload}`).
     Absent: `media.payload`, as today.
  3. `media.reconnectWindowMs`: see GS14.
  4. `mediaUpgrade`: see GS13.
  5. `lifecycle.noteFault` and `noteUnknownDial`: the metric and the caller-ID hold (§5).
  6. `namedMeansPlaced`: a call already named by a callback or its stream was placed (§5).
  7. A terminal verdict that says the person had `answered`: a call whose audio never came (§5).
  8. `lifecycle.classifyStop`: what the last media frame says of the end (§7).
  9. `hangupWaitMs`: how long a teardown waits for the hang-up (§5).
  10. `tellsUnheardAnswers`: media that never started means an answer nobody heard (§5).
- **GS11. Recordings stay in the edge's own bucket** (Manas, 2027-01-01: one place, no second copy). The
  edge records the call (WAV, customer and agent on a channel each) and uploads it to its bucket; we keep only the
  address, read the file there for playback and analysis, and delete it there.
  - **On with two settings**, `GOSSIP_RECORDING_BUCKET` and `GOSSIP_RECORDING_REGION` (and `GOSSIP_RECORDING_PREFIX`,
    by default our consumer id and a `/`). Unset, no call on this carrier is recorded, whatever the campaign asks: no agent sees
    "recording", the campaign form says so (`supports_recording`), and there is no transcript or summary.
  - **The address opens nothing by itself.** `agency_calls.recording_url` holds the file's plain address. Each fetch is
    signed afresh for 60 seconds, after the address is checked to be our bucket, region, prefix and a recording's
    name. A signed address is never stored, logged or given to a browser.
  - **The `recording` callback may come days after the call**, so the call's own URL token, long expired, is not asked for:
    the edge's signature, and our call id in it, are. An analysis that gave up waiting is run when it comes. The file's name must carry the same edge call id. A callback that
    never came is made up for by asking the edge, 2 to 30 minutes after the call (TW31's sweep).
  - **A file goes with its call.** Triggers on `agency_calls` (0129) list the address in
    `gossip_recording_deletions` in the same transaction, whatever deletes or erases the call: the retention period, an
    erasure (a removed tenant's calls go at their retention period). The main process deletes the files every minute and tries
    again until each is gone, with the carrier switched off too. A
    recording that arrives for a call already gone, or that never asked for one, is listed too.
  - **The edge has no bucket for us** while ours is set: it refuses each recorded dial. Nobody is called, and the cause is
    `no_recording_bucket` (§5, a fault of ours).
  - **Limits.** A file the edge lost the end of is played, but is not analysed: it is too short for the talk time. A recording the edge could not upload stays on the edge's own disk, where neither playback nor an erasure reaches
    it (`agy-gossip-recordings-lost`; its clean-up is the edge's, planned by Manas). A callback lost for good leaves a file
    nobody here knows of: the bucket's own expiry, a little longer than our longest retention period, is what removes it. The bucket must not keep
    versions, or a deleted file lives on. After a change of bucket, older recordings cannot be played here; they are still deleted, as long as
    this server's AWS identity keeps its permission on the old one (`gossip_recordings` in `aws/` names one: give the old one a policy of its own until the list is empty).
    A call of more than about 50 minutes is over `DIALER_MAX_RECORDING_BYTES`: it plays, but is not analysed.

## 5. A dial

`POST /v1/calls` with the call's two numbers, the trunk, the stream URL, per-call callback URLs,
the ring timeout and the maximum duration. The idempotency key and `client_ref` are our call id; a
new attempt is a new call row, so it always has a new key.

| Answer | Becomes | Effect |
|---|---|---|
| Accepted | the call id | goes on |
| Refused by the trunk before ringing, with the call's own ending (busy, invalid number, a fault of the trunk's own, ...), whatever the error's code | **GS12** a settled result with that ending and the call id | No callback follows. The bridge ends the call at once with the hangup callback's table, sends no hang-up and arms no ring deadline |
| Edge full, trunk channels or rate reached, draining | `CarrierRateLimitedError` with the wait | back-pressure: the contact is not charged and is not due for that wait, 60 s at least; the caller ID is held (below) |
| Trunk down or missing; edge unreachable before sending; the edge says the INVITE was not sent | `CarrierDialNotSentError('network')` | not charged, due again in 60 s at least; the caller ID is held; a missing trunk asks for a sync |
| Trunk policy: caller ID or stream URL not allowed; no bucket for a recorded call (GS11) | `CarrierDialNotSentError('configuration')` | not charged |
| Trunk policy on the number dialled: destination not allowed, number not dialable on this trunk | the same, marked as about the number | not charged. On the our-fault ledger: due again in 5 minutes, three times at most, whatever the other calls do. Never `destination`, which would suppress the contact as an invalid number for a narrow trunk |
| The number itself is malformed | `CarrierDialNotSentError('destination')` | as on every carrier |
| Our token refused, or too many dials with a wrong one (a 429 that is no back-pressure); the trunk's login refused, with no call named | `CarrierDialNotSentError('configuration')` | **not** `CarrierAuthRejectedError`: that pauses campaigns with a message about the tenant's own account, and here it is ours to fix |
| No clear answer (`unknown`) | `CarrierDialOutcomeUnknownError` | a person may have been called: see "No clear answer" below |

- The dial waits 6 s and the lookup after a lost answer 5 s, together under the 15 s a soft phone
  request may take between processes.
- The bridge's abort signal is checked before sending and not passed on: the edge would finish the
  dial anyway and we would lose the id to hang it up with.
- **A trunk's lines are counted before a dial.** Pacing plans no more calls than the trunk has free:
  its channels less the calls live on it, every tenant's, soft-phone calls included (CR15's rule and ledger).
  None free, and its numbers rest, with no dial spent to find out. A campaign with numbers on several
  trunks leaves out the full ones and is not bounded further.
- **A busy trunk's number rests.** The adapter holds the caller ID for as long as the edge says
  (`Retry-After`: at least 5 s, at most 10 minutes, 15 s when it does not say). Pacing leaves a held
  number out of its pool, in every process (`telephony/caller-id-hold.ts`, on Redis), and with none left claims nobody
  until a hold ends. So neither a person nor a list is gone through while the trunk is full. The
  same hold, 15 s, follows a call that the trunk ends unanswered as full (`rate_limited`,
  `carrier_congestion`), by the dial's answer or by a `hangup`, ringing or not. One that stays full
  pauses the campaign (below). The contact it did not take is not charged while its our-fault ledger is
  below three, and is due again in 5 minutes; after that each is an ordinary attempt under the campaign's
  `failed` rule, which stops the contact at its `max_attempts`. The ledger is the one our other faults
  use: each full-trunk end adds to it, so the next of those faults that brings it to three or more stops
  the contact. Said after `ringing`, it is an attempt at once. A soft-phone call and a redial from
  wrap-up are not held: an agent asked for that one call.
- **No clear answer.** If a callback or the media socket had already named the call by then, the
  dial was placed, and the call goes on with its ring deadline. If not, the agent is freed and the
  media refused, and the call is hung up as soon as its id is known: from the error, or from a
  late callback. The contact is never dialled again for that attempt, and a later attempt is a
  new one that counts: the dial is **charged as an attempt**, under the campaign's `failed` rule
  (its `max_attempts`, and its delay when longer than 15 minutes). The soft phone and the reaper, for a process killed with
  a dial in flight, do the same. The caller ID rests for 60 s, for whatever swallowed this dial would swallow the
  next. The other carriers keep the our-fault ledger here.
- **Whose fault an unanswered end was.** The trunk's: its login refused, a transport error, media
  it does not accept. The edge's: it stopped or restarted, or no longer
  knows the call. (A full trunk: above.) Such an end is not charged to the contact, whether it came as the dial's answer
  or as a `hangup`: it goes on the our-fault ledger, due again in 5 minutes, three times at most.
  A trunk's fault reported after `ringing` is an ordinary attempt, charged as before: the phone rang.
- **A trunk that does not take the calls pauses the campaign**, `carrier_refusing_calls`
  (`agency/trunk-trouble-breaker.ts`; the other carriers keep PL11's count of refusals on a tenant's own
  account). Three rows are kept for each campaign. A row pauses it on so many different people, or, for
  a list too short for that, on so many dials in all, whoever they were to:

  | Row (the audit row's `cause`) | What counts in it | People | or dials |
  |---|---|---|---|
  | `trunk_fault` | a trunk fault before ringing, a call request the trunk did not answer, a dial not sent for our own set-up (the token, the trunk's policy, no trunk, a number not dialable on it), a dial with no clear answer whose call nothing had named, and a person who answered and never got our audio (below) | 5 | 10 |
  | `trunk_refused` | the trunk refused the call (a 403, say) or the number (no route, a 484, a dead number's 404), and any other unanswered `failed` end with no fault above: `internal_error`, no reason, a trunk fault said after ringing. Each may be the number's own, so they are charged as attempts | 10 | 15 |
  | `trunk_busy` | the trunk said it is full (`rate_limited`, `carrier_congestion`), before or after ringing | 20 | 30 |

  - A row neither counts in another nor ends it. An answered call once its audio is up both ways, and an
    unanswered end only a working trunk brings (busy, no answer, not reachable, a decline) start all
    three again. An answer alone does not, since our audio may never reach the person; nor a placed dial,
    since the refusal may follow it; nor the end of a conversation, since the trunk may have broken
    during it. An answered call that ends before an agent was on starts them again if its media came.
  - A dead number does not either: a trunk sent the wrong number format, or with no route, says "no such
    number" of everybody. Up to ten people are marked invalid before the campaign is paused, fewer calls
    in flight. **Correct the trunk's number format first.** Those contacts stay `invalid` (a campaign's
    Retry leaves them out), so put them in a new campaign; the campaign's Call log, filtered to Failed, names them.
  - Nothing is counted while the campaign is not running, so calls in flight at a pause do not
    pause it again, and Start or Resume begins with clear rows. A row otherwise lapses three days after its last
    entry: longer than the wait of a retry rule, so a short list's second round adds to its first.
  - Not counted at all: a trunk that is down or missing, an edge that cannot be reached, is draining
    or is itself full (its limits on the trunk and on us included). The number rests, and the dialling goes on by itself.
  - The supervisor is told that the calls could not be completed and to contact support (the strip's `auto_paused_carrier` with
    `platform_trunk`): the trunk is ours to put right. We are told by `agy-gossip-campaign-paused`.
  - The rows are per campaign, not per trunk. A campaign with numbers on a broken trunk and on a healthy
    one may never be paused, for the healthy one's calls start its rows again; that is accepted, and the
    refusals still show in the metric. So is a list that runs out before either number is reached
    (three people with their three tries each on a `trunk_fault`).
- **A person who answered and never got our audio.** With a callback secret, a public address or a clock
  that does not match, or a media socket that cannot be opened, the edge takes the dial, the person
  picks up, and the edge hangs up on them within seconds. When the edge says a call was answered and no
  valid `start` ever came, by a `hangup` or by the state read at the ring deadline, the call settles as
  answered and `edge_lost`: an abandoned call, charged and due again by the `abandoned` rule, never a
  `no_answer`. (`remote_hangup` if we had heard the answer and the person hung up.) It counts in `trunk_fault`,
  except when the edge itself stopped or restarted. Refused signatures have their own alert (GS13).
- **An edge that restarted has lost its calls.** On `edge-started` every process asks the edge
  about each of its calls and ends the ones it does not know, ringing or answered. The ring
  deadline's check does the same for a lost event. One that somebody had answered, but no agent was on
  yet, is an abandoned call: charged, and due again by the campaign's `abandoned` rule (5 minutes by default).
- A hang-up is tried three times in under two seconds, plus the time each request takes. "Not found" counts as done.
  The call ends here, and the agent is free, after two seconds at most (`hangupWaitMs`); the tries go on behind, and a shutdown waits for them.
- **GS15.** Refusals, trunk faults and every other failed end are counted by cause, a dead number's as `bad_number`,
  except one the edge itself lost, and so are failed trunk syncs; each has an alert
  (`trunk_refused` and `bad_number` do not: a carrier's answer to one call, and the contact's own number; a trunk that says either of everybody pauses the campaign).
  Pacing counts a trunk's lines first (above), so `busy` means limits it cannot see: the provider's own,
  the edge's, or calls another deployment places.

The state read for the ring deadline is `GET /v1/calls/{id}`, classified by the same table.

## 6. Callbacks

Per-call: `POST <base>/webrtc-status/<call id>?token=…&w=…`, the same shape as the other carriers'.
The process that receives it checks the signature over the raw body and the exact public URL, and
claims the event id (`handleOnce`). The process that holds the call, a media worker over IPC as for
Twilio, then checks the call token, which only it can check with Redis away. If the token is
refused or handling fails the event id is released, so neither uses the event up; a failure is a 5xx, so
the edge sends it again.

`<base>/events`, the account's own URL, takes `edge-started`, which ends the calls the edge lost (§5), goes to the trunk sync and is
answered 503 until a running sync takes it, and a call's `hangup` sent there after an edge restart,
which is known by its `client_ref` and has no call token. With the account not set up both routes are 404.

- **GS13. Nothing is trusted unsigned, the media socket included.** The upgrade's signature is
  checked before it is answered, in the process that completes it (the worker, in cluster mode;
  the main process only hands it over, or the nonce would count as used twice), and then the URL token as on every
  carrier. Refused means an HTTP refusal, never accept-and-close: the edge counts an accepted
  socket as one of its few reconnects.
- It also refuses a call this process does not hold or is ending, before accepting. A carrier that
  signs may open a socket by the query form of the stream URL only, the one that is checked.
- The URL token is read from this process's memory, and the rate limiter lets an upgrade that
  carries the edge's signature through when Redis is away and the account is set up, for the reason below. Only that one: the
  other carriers' upgrades are answered 500 then, as before, and every carrier's upgrades stay in
  one `carrier_media` count.
- **Callbacks** keep nonces and event ids in Redis, shared by every process, on a client of its own
  that fails fast (one retry, 1 s). Redis down: 503, and the edge sends the callback again.
- **The media upgrade** keeps its nonces in the memory of the process that completes it. `w=` always
  brings a call's sockets to that process, so a replay is still caught, and a Redis outage cannot
  end a call: a first socket that is refused is not tried again, and the call is over (SEC96).
- The account needs Redis: configured without it, the server does not start.
- Two callback secrets are accepted while one is being rotated.
- Every refusal for a signature, of a callback or an upgrade, is counted by reason (`gossip_signature_refusals_total`),
  and any over a few minutes fires `agy-gossip-signatures-refused`: a wrong secret, public address or clock costs
  a dropped call for every person who answers (§5). An unsigned request does nothing but count.

## 7. Media, and which process gets it

The stream URL carries the token and the worker's slot (`w=`), so the first socket and every
reconnect reach the worker that holds the call (docs/scaling.md §2.5). No new routing.

- **GS14. A closed media socket is not the end of the call.** The edge reconnects for 10 s. The
  bridge keeps the call, relays nothing, and waits: that window plus 2 s after a clean close, plus
  17 s after an unclean one (the edge may take 15 s to notice). `GOSSIP_RECONNECT_WINDOW_MS` must match
  the edge's setting. A new socket whose `start` names the same carrier
  call id resumes the relay; nothing is relayed before that `start`. A `stop`, the hangup callback, the agent's hang-up or the
  end of the wait ends the call; the last one also hangs up at the edge. A socket that was replaced
  is no longer heard, its `stop` included. The apology to a caller nobody took waits up to
  5 s for the new socket, and is played once more from the start if the drop cut it off; without a new socket the call is hung up.
- **A `stop` says why the call ended**, by the reason the `hangup` callback will give, so the call is settled by the same table
  whichever comes first; the callback then adds its cause and SIP status to the row. A reason we do not know ends
  nothing: the callback does, or the wait for a new socket.
- Closing our socket does not hang up here either. Every end the edge did not itself report
  (a bad `start`, a start that never came) sends the hang-up as well. Those two are a person who answered and never got our audio (§5).
- A worker that dies takes its calls with it, as today: the main process answers the reconnects 503,
  the edge hangs up after its 10 s, and the row is settled by the existing worker-death path.
- The edge holds at most 2 s of unplayed audio. The relay sends live audio only, and clips are
  already paced in real time.

## 7a. Predictive dialling

**GS9. Predictive is offered on it from the first day** (Manas, 2026-12-31), by PD3's own rule: it can
cancel a ringing call. Everything of [`predictive.md`](predictive.md) holds as on the other carriers: the
flag, the brake, the pick at the answer, the clip for a customer nobody could take, and one call for each free
agent when a condition is not met. It has no answering-machine detection, so that option is refused. What is its own:

- **Small batches.** The edge answers a dial once the trunk has said something, up to 4 s later, and
  makes a dial wait for the trunk's calls-per-second. So a ring-first tick places ten at most
  (`ringFirstBatchMax`), one after another, for one second at most, and the next tick counts the free agents afresh. No limiter
  of ours is needed.
- **A trunk that fills up in the middle of a batch** ends the batch: the rest go back undialled, uncharged, their
  agents free. Power dialling does the same.
- **While every number rests** (§5) nothing is dialled, but the campaign is still planned: agents who leave have
  their surplus ringing cancelled, and answers find their agents. The brake may fall meanwhile, never climb.
- **A surplus call is asked about before it is cancelled** (`asksBeforeSurplusCancel`). The edge knows of
  an answer before its callback reaches us, so a person who has just picked up is kept, and an agent
  takes them; the next ringing call is cancelled in its place. A call that turns out busy or refused meanwhile has that as
  its result. The edge gets one second to say; if it cannot, the call is cancelled on what we know. What is left is
  an answer in the moment between its word and our hang-up: that person is hung up on, uncharged
  and due again, as on every carrier, and a warning is logged.
- **Size the trunk for it.** Its channels must cover the calls ringing and the calls being talked on: agents ×
  the most calls per agent (2 by default) is safe. With fewer, the trunk fills, its numbers rest, and the
  campaign goes on more slowly; it is not paused for that.
- **An edge that is killed** takes its ringing calls with it. Someone who picks up in that moment hears nothing, and
  we are never told: the call ends uncharged, due again, and is not in the abandoned share.
- **One process only (PD5).** With `MEDIA_WORKERS` above 0 a predictive campaign dials one call for each free
  agent, on every carrier.

## 8. Packaging, configuration and proof

- The SDK is the npm package `@magick-comms/gossip-sdk`, pinned to an exact version in `apps/server/package.json`.
- Env (`docs/operations.md`): `GOSSIP_BASE_URL`, `GOSSIP_CONSUMER`, `GOSSIP_TOKEN`,
  `GOSSIP_CALLBACK_SECRETS`, `GOSSIP_WEBHOOK_BASE_URL`. All or none: a part of them is refused at boot.
  A `GOSSIP_BASE_URL` that is plain `http` to a host that does not look private is a warning at boot: our token
  and the trunk passwords would cross the network unencrypted.
- Optional, for recordings (GS11): `GOSSIP_RECORDING_BUCKET` with `GOSSIP_RECORDING_REGION`, and `GOSSIP_RECORDING_PREFIX`. They are
  the edge's settings for our consumer, and this server's AWS identity may read and delete under that prefix.
- The migration adds the provider row, `gossip_trunks` and `phone_numbers.gossip_trunk_id`. While the
  account is not configured the super-admin provider list leaves it out.
- **At the edge, by its operator:** a consumer of our own; its default callback URL
  `<base>/events`, which also takes a call's `hangup` sent after an edge restart; and allowed URL
  prefixes for both the webhook base and the media path on this server's public host, shared with no other consumer.
- Tenants never see the carrier's name: it gets an alias like the others (PL16).
- **Tests:** the conformance suite; the SDK's fake edge; and an on-demand run against the real
  edge with its simulated trunk: a call each way ended, busy, no answer, a dropped media socket, an
  edge restart, a callback secret that does not match. Not provable here: a real carrier, real networks, real voice quality.
  That run is `test/integration/telephony/gossip-real-edge.test.ts` (from `apps/server`, with
  `vitest.config.integration.ts`). It is skipped, and says so, unless `GOSSIP_EDGE_BIN` and `GOSSIP_SIMTRUNK_BIN` name
  the two built programs; it starts and stops them itself. `gossip-real-edge-predictive.test.ts` is the same for predictive:
  the clip as real audio, a surplus ring cancelled at the trunk, a trunk that fills up, and ten agents working through sixty people.
  `gossip-real-edge-recording.test.ts` is the same for a recorded call, with a stand-in for the bucket; real S3 is not proven.

## 9. For Manas

1. **Recordings (GS11):** the edge's bucket needs an expiry set, a little longer than our longest retention period,
   and a clean-up of the files it could not upload.
2. Predictive needs media workers off (PD5), here as on every carrier: one server process then carries all the audio.
   Lifting that is a project of its own.
