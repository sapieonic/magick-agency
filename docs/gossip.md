# GosSIP as a carrier (GS)

**Status: design, 2026-12-30. Nothing here is live, and no real carrier call has been made
through it.** GosSIP is our own SIP edge: a separate service that turns a SIP trunk into signed
HTTP callbacks and a media WebSocket. Here it is one more carrier (`docs/carriers.md`), named
`gossip`, for outbound calls by human agents. The super admin enters the trunks.

Naming it and its package `@magick-comms/gossip-sdk` in docs and code awaits a ruling of Manas's
(proposed in §9). Until then it is named only where the code needs it.

Out of scope: inbound calls, predictive dialling, transfer, recordings (GS11), and tenants
entering trunks themselves (each trunk also needs a firewall change by a person).

## 1. The account and its trunks

| # | Ruling |
|---|---|
| GS1 | **One account mode: the service's own.** `accounts: { service: true, tenant: false }`; a call's credential is always null (CR1). The "account" is this deployment's own GosSIP consumer: its base URL, token, callback secrets and public URL, from env. A consumer id is never shared between deployments or products. The account is optional in the sense of TW3: any part unset and `serviceAccountReady` is false, so nothing is offered, started or dialled. That is the off switch, and the default. |
| GS2 | **A trunk is not an account; it is a property of a number.** Trunks are rows of `gossip_trunks`; `phone_numbers.gossip_trunk_id` says which trunk a number goes out on. A campaign or a soft phone call picks a caller ID as today, and the caller ID decides the trunk. No campaign, contract or console change is needed for that. |
| GS3 | **Shared or reserved.** `gossip_trunks.tenant_id` null is a shared trunk; set, it is reserved for that tenant and never changes. A reserved trunk's numbers may be assigned to its tenant only: refused in the repository, for every caller, as a number pinned to a credential is. |
| GS4 | **The trunk is chosen again at the dial, from the database.** The adapter looks up, by our call id, the call's tenant and caller ID, an active `gossip` number, its assignment to that tenant, and an enabled trunk that is shared or that tenant's. No row: `CarrierDialNotSentError('configuration')`, nothing sent. So a stale cache or a wrong assignment cannot put one tenant's call on another's trunk. |
| GS5 | **Caller IDs come from the inventory only.** The inventory half of AN2 is always on for this carrier, whatever `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` says: there are no campaigns from before it, and a number without a trunk cannot be dialled from. |

## 2. Where trunks and passwords live

`gossip_trunks`: id, label, `tenant_id` (nullable), `enabled`, the trunk's settings (host, port,
transport, auth mode, username, realm, registration, number format, country code, caller-ID
header, allowed prefixes, channels, calls per second, options probe), the sealed password with
its key id and version, who and when. The settings are the edge's own fields, checked by our form
and again by the edge.

- **GS6.** The password is sealed by the credential sealer that seals carrier credentials (B19):
  same keyring or KMS key, sealing context `{provider: 'gossip', credentialId: <trunk id>,
  tenantId: <reserved tenant, or 'shared'>, version}`, so a sealed value moved to another row does
  not open. It is never returned (`password_set` only), logged or audited. With no key configured, a trunk
  with a password cannot be saved. The keyring check at boot and
  the key move (`rewrap-telephony-credentials`, SEC128) cover these rows too.
- **GS7.** Only super-admin routes read or write trunks (`/super-admin/gossip/trunks`), each write
  audited. Deleting is refused while a number that is not deleted points to the trunk; disabling stops new
  dials at once and takes the trunk off the edge.

## 3. Keeping the edge equal to the database

The edge forgets its trunks when it restarts, so the database is the truth and we push it.

- **GS8.** One `TrunkSync` runs, in the main process only. Its source reads the primary database
  on every call and throws when any row cannot be read or opened: a partial list would remove
  working trunks. It is asked to sync at boot, after each edit, and when the edge's signed
  `edge-started` message arrives (`POST /api/v1/webhooks/gossip/events`). Its own check runs every 5
  minutes; there is no other polling. A media worker whose dial finds the trunk missing tells the
  main process over IPC, which syncs.
- An empty list is pushed only when the read succeeded and truly found no enabled trunk.
- **Status per trunk** is read when the super admin opens or refreshes the page: the last sync
  result for the trunk (pushed, refused and why) and the edge's own state (up, down, unknown;
  registered or not; calls now). Nothing is stored.
- Our numbers are not registered at the edge as inbound numbers: a call does not need it, and it
  would let calls in.

## 4. What the carrier declares

| Descriptor / module | Value | Why |
|---|---|---|
| `cancelsRinging` | true | A hang-up cancels a ringing call. |
| `predictive` (new, optional) | false | **GS9.** PD3 reads predictive from `cancelsRinging`. This adds an explicit opt-out, set by this carrier alone: predictive on it is unproved and out of scope. Every other carrier reads as before. |
| `machineDetection` | false | It has none. |
| `inbound` | false | Out of scope. |
| `recording` (new, optional) | false | GS11. |
| `answeredHangup` | `rest` | `DELETE` of the call. |
| `mediaUrlInDialRequest`, `streamTokenIn` | true, `query` | |
| `wireFormat` | `alaw8` | A-law 8 kHz both ways; an A-law station leg passes through. |

It has no hold message either: when the customer's side puts the call on hold, the agent hears
silence and we cannot say why.

- **GS10. Hooks added to the seams**, all optional, absent on the other carriers, whose code paths
  and tests stay as they are:
  1. `media.readInbound(frame)`: GosSIP's media messages are flat (`{event:'media', payload}`).
     Absent: `media.payload`, as today.
  2. `media.reconnects`: see GS14.
  3. `verifyMediaUpgrade`: see GS13.
- **GS11. No recordings in this build.** The edge can write a call's recording to a bucket, but
  that is a second bucket which playback, retention and erasure (docs/security.md §6) would each have to
  cover. Until that is decided, the bridge treats a call on this carrier as not recorded
  whatever the campaign asks, and the recording access entry refuses. **So these calls get no
  playback, transcript or AI summary.** The campaign form says so.

## 5. A dial

`POST /v1/calls` with the call's two numbers, the trunk, the stream URL, per-call callback URLs,
the ring timeout and the maximum duration. The idempotency key and `client_ref` are our call id; a
new attempt is a new call row, so it always has a new key.

| Answer | Becomes | Effect |
|---|---|---|
| Accepted | the call id | goes on |
| Refused by the trunk before ringing, with the call's own ending (busy, invalid number, ...) | **GS12** a settled call with that ending | No callback follows, so the bridge settles the call at once, by the same table as the hangup callback |
| Edge full, trunk channels or rate reached, draining | `CarrierRateLimitedError` | back-pressure; the contact is not charged |
| Trunk down or missing, edge unreachable before sending | `CarrierDialNotSentError` | not charged; a missing trunk asks for a sync |
| Our token refused, or the trunk's login refused | `CarrierDialNotSentError('configuration')` | **not** `CarrierAuthRejectedError`: that pauses campaigns with a message about the tenant's own account, and here it is ours to fix |
| No clear answer (`unknown`) | `CarrierDialOutcomeUnknownError` | a person may have been called: never dialled again for that attempt; the existing rule (agent freed, media refused, late events hung up, 15 minutes before a new attempt) applies, and the call is hung up if its id is known |

The state read for the ring deadline is `GET /v1/calls/{id}`, classified by the same table.

## 6. Callbacks

Per-call: `POST <base>/webrtc-status/<call id>?token=…&w=…`, the same shape as the other carriers'.
Checked in this order: the signature over the raw body and the exact public URL, the call token,
then the event id once (`handleOnce`). A callback for a call in a media worker goes there over IPC
as Twilio's do. If handling fails, the event id is released and the answer is 5xx, so the edge
sends it again.

- **GS13. Nothing is trusted unsigned, the media socket included.** The upgrade's signature is
  checked before it is answered, in the process that completes it (the worker, in cluster mode;
  the main process only hands it over, or the nonce would count as used twice), and then the URL token as on every
  carrier. Refused means an HTTP refusal, never accept-and-close: the edge counts an accepted
  socket as one of its few reconnects.
- The nonce and event-id stores are in Redis, on a client of their own that fails fast (one retry,
  1 s). Redis down: 503, the edge tries again. Without Redis configured, the carrier is not ready.
- Two callback secrets are accepted while one is being rotated.

## 7. Media, and which process gets it

The stream URL carries the token and the worker's slot (`w=`), so the first socket and every
reconnect reach the worker that holds the call (docs/scaling.md §2.5). No new routing.

- **GS14. A closed media socket is not the end of the call.** The edge reconnects for 10 s. The
  bridge keeps the call, relays nothing, and waits: 12 s after a clean close, 27 s after an
  unclean one (the edge may take 15 s to notice). A new socket whose `start` names the same carrier
  call id resumes the relay; another id is refused and the call goes on waiting. A `stop`, the hangup callback, the agent's hang-up or the
  end of the wait ends the call; the last one also hangs up at the edge.
- A worker that dies takes its calls with it, as today: the main process answers the reconnects 503,
  the edge hangs up after its 10 s, and the row is settled by the existing worker-death path.
- The edge holds at most 2 s of unplayed audio. The relay sends live audio only, and clips are
  already paced in real time.

## 8. Packaging, configuration and proof

- The SDK is not on npm yet. It is packed from its source and kept in `apps/server/vendor/`, with a
  `file:` dependency; moving to npm later changes that one line. The server image copies the folder before
  installing.
- Env (`docs/operations.md` once built): `GOSSIP_BASE_URL`, `GOSSIP_CONSUMER`, `GOSSIP_TOKEN`,
  `GOSSIP_CALLBACK_SECRETS`, `GOSSIP_WEBHOOK_BASE_URL`. All or none: a part of them is refused at boot.
- The migration adds the provider row, `gossip_trunks` and `phone_numbers.gossip_trunk_id`. While the
  account is not configured the super-admin provider list leaves it out.
- **Tests:** the conformance suite; the SDK's fake edge; and an on-demand run against the real
  edge with its simulated trunk: a call each way ended, busy, no answer, a dropped media socket, an
  edge restart. Not provable here: a real carrier, real networks, real voice quality.

## 9. For Manas

1. **Ruling to add to B17:** GosSIP may be named as the dependency it is, with its package
   `@magick-comms/gossip-sdk`; its repository, docs and paths are never cited.
2. **Recordings (GS11):** calls on it have none, so no transcript or summary. The next thing to
   build if these calls should be coached or analysed.
3. PD3 gains an opt-out (GS9); no existing carrier changes.
