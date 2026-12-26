# The golden end-to-end suite

`apps/e2e` drives the whole product in a real browser (Playwright, Chromium) against the real
server, the built console and super-admin, Postgres and Redis. Everything outside the repository
is simulated: the carrier, Firebase sign-in, mail, S3, the AI providers, the recording host and
MagickVoice's v1 API.
No vendor account and no service-code change is needed. It is the golden set: before a feature
merges, the suite shows it works end to end and that nothing else broke. The machine needs the
audio decoders the server uploads recordings through, `mpg123` and `sndfile-convert` (apt
`mpg123 sndfile-programs`, brew `mpg123 libsndfile`); a run refuses to start without them (§3).

It runs **on demand only**, never in regular CI:

```bash
pnpm e2e                               # everything: fresh database, UI builds, stack, all specs
pnpm e2e --grep "Do not call"          # specs whose title matches
pnpm e2e --skip-build                  # reuse the last e2e build of the two UIs
pnpm e2e:stack                         # bring the stack up and keep it up (Ctrl-C ends it)
```

On GitHub, run the **E2E (golden)** workflow (`.github/workflows/e2e.yml`) from the Actions tab
(Run workflow, pick the branch; optional `grep` and `repeat_each`), or
`gh workflow run e2e.yml --ref <branch> -f grep="..."`. The HTML report, the traces and videos of
failed specs and the server log are uploaded as an artifact; the run's summary has the counts.

A full run takes about 18 minutes (timed 2026-12-26: 166 tests in 17.5 minutes, UI builds and
all, on a 4-core machine shared with other work for part of it). The longest: `22-inbound` about 2
minutes, since its queue really waits; `19-predictive` about 1¾; `16-whatsapp-after-outcome` (it
waits for the status check's first look, §2) and `25-station` about 1 each. While working on one
area, run its spec alone (§5). A test marked as an expected failure (`test.fail`) names a product
bug: it counts as passed while the bug is there, and fails the run once it is fixed, to be unmarked.
Ports:
server 3031, console 5185, super-admin 5186, simulator 3041 (each movable with
`E2E_<NAME>_PORT`), on the project's Postgres (5436, database `magick_agency_e2e`) and Redis
(6383, db 15). The dev stack (3021, 5175, 5176) can stay up beside it.

## 1. How it fits together

```
 Playwright (Chromium, fake microphone)
   │  console :5185, super-admin :5186           identitytoolkit / securetoken.googleapis.com
   ▼                                              └─ routed by Playwright to the simulator
 edge (src/edge.ts) ─ static dist/ + the API prefixes, as nginx does in production
   │
   ▼
 server :3031 (apps/server/src/index.ts, unchanged)  ── node --import server-preload.mjs
   │  env from src/env.ts                              (fixed vendor hosts → simulator,
   │                                                    any other outside host refused)
   ├─ VOICELINK_BASE_URL ───────────────► simulator: VoiceLink (the server's own test mock)
   │         ◄── webhooks + media WebSocket, dialled back to :3031
   ├─ api.plivo.com (preload) ─────────► simulator: Plivo (the server's own test mock, one account per credential)
   │         ◄── signed callbacks + <Stream> WebSocket, to :3031
   ├─ api.twilio.com (preload) ────────► simulator: Twilio (the server's own test mock, as Plivo's)
   ├─ FIREBASE_AUTH_EMULATOR_HOST ───────► simulator: fake Firebase Auth (token lookups)
   ├─ AWS_ENDPOINT_URL_S3 ───────────────► simulator: S3
   ├─ api.mailjet.com (preload) ──────────► simulator: mailbox
   ├─ POST_CALL_ANALYSIS_BASE_URL, GOOGLE_GEMINI_BASE_URL ► simulator: AI
   ├─ AGENCY_MAGICKVOICE_BASE_URL (fetch transport) ───► simulator: MagickVoice's v1 API (/mv)
   │         ◄── signed events POSTed to the link's receiver (AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL = :3031)
   └─ recording.e2e.invalid (preload) ────► simulator: recordings
```

- **The server is not modified.** Every vendor is redirected either by a setting the server
  already has (`src/env.ts` sets the whole environment; the developer's `apps/server/.env` is
  never read) or, for the hosts fixed in its code (Plivo's API and its recordings, Twilio's API,
  Mailjet, the recording host), by `src/server-preload.mjs`, which wraps `fetch` in the server process only. The preload
  also refuses every request to a host that is not loopback, on `fetch` and on `node:http` /
  `node:https` (which the AWS SDK and `firebase-admin` use), so a missed setting fails loudly
  instead of reaching a real vendor. A raw socket is not covered; nothing in the server opens one
  to a vendor.
- **The console is not modified.** It signs in with the Firebase JS SDK as in production;
  Playwright routes the SDK's two Google hosts to the fake (`fixtures/test.ts`). For a sign-in with
  a mobile number the browser also gets a stand-in for reCAPTCHA's script (`src/sim/recaptcha.ts`),
  and no SMS is sent: `sim.smsCode(number)` reads the code. The server runs
  with `FIREBASE_AUTH_EMULATOR_HOST`, which puts `firebase-admin` in emulator mode: it accepts the
  fake's unsigned tokens and looks each user up on the simulator. That variable is set in the
  e2e environment only, and the server runs with `NODE_ENV=development` there (`src/env.ts`,
  `src/run.ts`): with `NODE_ENV=production` the server refuses to boot while the variable is set
  (docs/security.md SEC20), so never switch the e2e server to production mode.
- **The production bundles are tested.** `src/run.ts` builds both UIs (into `apps/e2e/.run/`,
  never over a developer's `dist/`) with the fake Firebase settings, and the edge serves them on
  one origin with the API, as `docker/nginx.conf` does.

## 2. The simulated customer

The carrier is the server's own VoiceLink mock (`apps/server/test/mocks/voicelink`), so it speaks
exactly the protocol the adapter and the bridge expect: the REST API, webhooks posted back, and
the media WebSocket dialled back to the server with paced A-law audio. `src/sim/voicelink.ts`
drives each call by a **persona**, chosen by the last two digits of the dialled number, so a spec
knows every outcome from the CSV it loads:

| Ends in | Persona | What the customer does |
|---|---|---|
| `01` (and anything not below) | `answer` | rings ~0.8 s, answers, talks until the agent hangs up (or a spec hangs up for them) |
| `02` | `busy` | rings, then busy |
| `03` | `no_answer` | rings, never answers |
| `04` | `failed` | the carrier fails the call |
| `05` | `answer_then_hangup` | answers, talks ~4 s, hangs up |
| `06` | `silent` | answers and sends silence |
| `07` | `random` | answers with probability 0.5 after a ring of 1–6 s, else no answer after the same; drawn from the run's seed and the number (below) |
| `08` | `long_ring` | rings 20 s, then answers |
| `09` | `on_cue` | rings until the spec answers it (`sim.answer(number)`); no answer after 40 s, or when the test ends |
| `10` | `switched_off` | the phone is off: VoiceLink sends SIP 480 with cause `20 - Subscriber absent` (the server's Switched off or not reachable, SO1); Plivo, a no answer (its value for an off phone is unknown) |

The personas are the same on the three simulated carriers (`src/sim/personas.ts`). `phoneWithPersona('01')` (fixtures) makes a unique number with that ending. A spec can also
override one number (`sim.setPersona(number, 'busy', { ringMs })`; for `random`,
`answerProbability`, `minRingMs` and `ringMs` the longest ring) or hang up for the customer
(`sim.hangup(number)`). After every test, every customer still on a call hangs up and every
customer on cue still ringing gives up, so no call outlives the test that placed it. The simulator
records each call: its carrier, its persona and what it resolved to, its state, who ended it,
whether the server called it off while it rang (`cancelled`), and how many frames the server sent
(the agent's voice, or a clip) and how many carried sound (Chromium's fake microphone beeps);
`Station` counts the frames with sound the agent's browser received from the customer. So a spec
checks that audio really flowed both ways. A call also keeps what the carrier could not make sense of
(`problems`: a callback it could not post, a frame it would refuse); after each test any problem fails it.

**The seed.** A `random` customer's answer and ring come from a hash of the run's seed and the
number, never from the order calls are placed in, so the same seed and the same numbers replay a
run. The seed is `E2E_SIM_SEED` when set (`E2E_SIM_SEED=123 pnpm e2e --grep predictive`), else
drawn at start; the orchestrator prints it, `GET /_sim/health` answers it and a failed test prints
it (and carries it as an annotation in the report). `seededPhone(seed, label, i, '07')` makes
numbers from the seed, so a spec's random floor is the same floor under the same seed.

**Plivo.** `src/sim/plivo.ts` mounts the server's own Plivo test mock
(`apps/server/test/mocks/plivo`) under `/plivo`, where the preload sends `api.plivo.com`: one mock
account per tenant's Plivo account (`sim.createPlivoAccount()`, its own auth id, token and
numbers), picked by the auth id in the path (an unknown one is a 401, as Plivo answers). The mock
checks the Basic auth and the dial's shape, signs every callback (V3, over the public URL the dial
named, `PLIVO_WEBHOOK_BASE_URL`) and posts it to the server, opens the `<Stream>` socket and sends
μ-law frames, and answers a cancel of a ringing call (by request id or call id) with 204 and the
`cancel` hangup callback: Plivo declares `cancelsRinging`, so a predictive campaign's surplus
cancel runs on it. `sim.plivoRequests(authId)` lists what an account received (create-call with
its `from` and `to`, cancel, hangup, each with its status). The stack sets
`PLIVO_CALLS_PER_SECOND=20` so a predictive batch is not held back by Plivo's default of 2.

**Twilio.** `src/sim/twilio.ts` mounts the server's own Twilio test mock
(`apps/server/test/mocks/twilio`) under `/twilio`, where the preload sends `api.twilio.com`, in the
same way: one mock account per tenant's Twilio account (`sim.createTwilioAccount()`), its callbacks
signed as Twilio signs them.

**Call analysis** runs in the stack (`DIALER_ANALYSIS_ENABLED`), looking for work every second and
trying once, so a spec sees a summary or its failure in seconds. A campaign gets one only when it
records and names an analysis profile (`analysisOn()` in `src/fixtures/call-analysis.ts`).

The control API is `http://127.0.0.1:3041/_sim/*` (`src/sim/index.ts`); specs use it through
`src/fixtures/sim-client.ts`.

**MagickVoice.** `src/sim/integrations.ts` serves MagickVoice's v1 API under `/mv`: `GET /me`,
the messaging reads (`GET /connections`, `/connections/:id`, `/templates`, `/templates/:id`,
`/messages`, `/messages/:id`), the send (`POST /messages`), the automations (`GET /automations`,
`/automations/:id`), a run's start (`POST /automations/:id/runs`), a run (`GET /automation-runs/:id`)
and the account's events (`GET /events?after=&limit=`), in MagickVoice's shapes and order
(`src/sim/integrations-messaging.ts`, which takes the server's fake transport's rules for a
message's status moves, a send's variables and what is stored under a key, and the contract's
statuses, failure codes and 422 reasons; what the specs import at run time is in the import-free
`src/sim/integrations-wire.ts`, since Playwright cannot load the server's sources): the key first on every
path; then the key's scope (`messaging.read`, `messaging.send`); for a send the body's shape (a
`400` with the failing fields, before the `Idempotency-Key` is claimed), then the claim (missing
`400`; a stored answer replayed with `Idempotent-Replayed: true`; another request under it `409
idempotency_key_reused`), then the connection, the channel's capability, each 422 reason
(`connection_inactive`, `template_not_found`, `template_not_approved`, `components_required`,
`missing_variables`, `unknown_variables`, …) and the credits (`402`, not stored, so the same key
sends after a top-up). Every answer after the claim but 402, 409, 429 and 5xx is stored under the
key. An accepted message is `queued`, and moves only when a spec moves it. Every answer carries
`X-Request-Id`, a refusal the v1 error envelope. The server reaches it with its real fetch
transport (`AGENCY_MAGICKVOICE_TRANSPORT=fetch`,
`AGENCY_MAGICKVOICE_BASE_URL=http://127.0.0.1:3041/mv`; `http:` is allowed for a loopback base
URL), never the in-process fake.

**Automations and events** (`src/sim/integrations-events.ts`), as MagickVoice's v1 answers them
(docs/integrations.md §13). An account's automations are on `external.event`, `active` unless the
spec says `paused` (there is no other status); `event_names` and `sample_payload` are null when it
has none. `GET /automations` answers `{data, next_cursor, has_more}`, newest made first (when it
was made, then its id, descending; `editAutomation` changes one and it keeps its place), 25 a page
unless asked (scope `automations.read`). `GET /events` takes a blank `limit` as unset (100 a page);
one not a whole number from 1 to 100 is a `400`. The automations' reads and a start need the
account's `automations` capability (`403 capability_disabled`, `details.capability`); the events list
does not. A start (scope `automations.trigger`) checks the body (`event_name` letters, digits and
`. _ : -`, 1 to 128; at most 50 `variables`, each name `[A-Za-z0-9_]{1,64}` and each value a text of
at most 2000; `data` an object of at most 16 KiB as JSON; a `400` naming the fields, before the
claim), then claims the `Idempotency-Key` exactly as a send does (missing `400`, the same request
replayed with `Idempotent-Replayed: true`, another under it `409`), then an unknown automation `404
not_found`, the capability `403`, a paused one `422 validation_failed` with `details.reason`
`automation_paused`, each stored; accepted, `202` a `queued` run, or, when the automation lists
event names and not this one, a run already `cancelled` with `error.code` `event_not_accepted` and
its `automation_run.finished` recorded. A run moves only when a spec finishes it. Every message move
and run finish records MagickVoice's event in its envelope (`{id, type, version: 1, occurred_at,
account_id, idempotency_key, data}`: for a message `data` is the whole message as `GET
/messages/:id` answers it plus `message_id`, the key the one it was sent with; for a run `{id,
automation_id, status, error, finished_at, event_name}`, `error` null when it succeeded and
otherwise one of MagickVoice's six codes: unless the spec says, `cancelled` for a cancelled run and
`engine_error` for a failed one). `GET /events` (scope
`events.read`) lists the account's events oldest first, 100 a page unless asked; `next_cursor` is
the last event's id, kept on an empty last page; a cursor is a position, so one whose event is no
longer kept still serves the events after it, and only a malformed one is `400 invalid_request`.
**Signed delivery:** once a spec gives an account a webhook (the
link's receiver URL, which the server shows because the stack sets
`AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL` to its own origin, and the signing secret the spec saved on
Agency), each event is POSTed there as it is recorded, signed as MagickVoice signs it:
`X-Magick-Timestamp` (unix seconds), `X-Magick-Signature: t=<ts>,v1=<hex HMAC-SHA256 of
"<ts>.<rawBody>">`, `X-Magick-Delivery-Id`. The signer is written apart from the server's verifier;
the unit tests check it against `verifyWebhook` and its pinned vector.

Each key a spec registers is its own MagickVoice account, so specs never see each other's
connections, templates or messages. Through `sim-client.ts`:

| Call | Control endpoint | What |
|---|---|---|
| `sim.registerIntegrationKey(key, { account, scopes, capabilities, connections, templates, credits })` | `POST /_sim/integrations/keys` | what `/me` answers (`capabilities` is what differs from the whole catalogue, `SIM_CAPABILITIES`), the account's connections (default one active WhatsApp Business number, `SIM_DEFAULT_CONNECTION`), its templates (default none) and credits (default unlimited); or `{ refusal }` (`revoked`, `disabled`, `access_changed`, `capability_disabled`, `rate_limited`, `unavailable`: each with MagickVoice's status, code and message, on every route; `rate_limited` also says how long to wait, `Retry-After: 30` and `details.retry_after_seconds`, as every 429 the simulator answers does). Any other key is `401 unauthenticated` |
| `sim.addIntegrationConnection(key, connection)`, `sim.addIntegrationTemplate(key, template)`, `sim.setIntegrationCredits(key, n)`, `sim.failNextIntegrationSend(key, failure)` | `POST /_sim/integrations/connections`, `…/templates`, `…/credits`, `…/send-failures` | script that account after it is registered; a send failure answers the account's next send once instead of its own answer: `rate_limited` (429, not stored), `service_unavailable` (503) or `internal_error` (500), neither stored, or `rejected_by_provider` (a 422 stored under the key) |
| `sim.integrationRequests()` | `GET /_sim/integrations/requests` | every request that reached the API: method, path, status, the key by its prefix only |
| `sim.integrationSends(keyPrefix?)` | `GET /_sim/integrations/sends?keyPrefix=` | every `POST /messages` past the key: the body as sent (`to`, the template, its variables), the `Idempotency-Key`, the status, the code and 422 reason of a refusal, the message id, whether it was a replay; never the key |
| `sim.integrationMessage(id)`, `sim.setIntegrationMessageStatus(id, status, failure?)` | `GET /_sim/integrations/messages/:id`, `POST …/:id/status` | read a message; move it on as WhatsApp's callbacks would (`sent`, `delivered`, `read`, or `failed` with a failure code from `queued` or `sent`), forward only; its event is recorded, not delivered |
| `sim.moveIntegrationMessage(id, status, { failure?, deliver? })` | `POST /_sim/integrations/messages/:id/status` | the same move; its `message.<status>` event delivered to the account's webhook, if it has one, before the call resolves (`deliver: false` records it only): `{ message, event, delivery }` |
| `sim.addIntegrationAutomation(key, automation)` (or `automations` at registration) | `POST /_sim/integrations/automations` | an automation in that account (`{ id, name, status?, event_names?, sample_payload? }`); with `source`, `inputs`, `steps`, `ready` and `problems` it says what it does and needs (MV166: `source` on the list too, the rest on its own read), without them it answers as an older MagickVoice (`afterCallAutomation` in `fixtures/automations.ts` is a described one) |
| `sim.editIntegrationAutomation(key, id, change)` | `PATCH /_sim/integrations/automations/:id` | an automation changed in MagickVoice (renamed, paused, its sender linked again): it keeps its place in the list |
| `sim.reportIntegrationRunSteps(id, steps, waitingUntil?)` | `POST /_sim/integrations/automation-runs/:id/steps` | how a described automation's run stands: each step's status, and until when it waits (MV169); no event |
| `sim.setIntegrationWebhook(key, { url, secret } \| null)` | `POST /_sim/integrations/webhook` | where that account's events are POSTed and the secret they are signed with (a loopback URL); null: recorded only |
| `sim.integrationRunStarts(keyPrefix?)`, `sim.integrationRun(id)` | `GET /_sim/integrations/runs?keyPrefix=`, `GET …/automation-runs/:id` | every start past the key (the automation, the body as sent, the `Idempotency-Key`, the status and code, the run id, whether a replay); one run |
| `sim.finishIntegrationRun(id, status, { error?, steps?, deliver? })` | `POST /_sim/integrations/automation-runs/:id/finish` | end a `queued` run `succeeded`, `failed` or `cancelled` (with `error`, a code of MagickVoice's six; by default `cancelled` for a cancelled run and `engine_error` for a failed one, with MagickVoice's line; `steps` says how a described automation's went: those not named were sent when it succeeded, else skipped); its `automation_run.finished` delivered as a message's event is |
| `sim.integrationEvents()`, `sim.deliverIntegrationEvent(eventId, tamper?)` | `GET /_sim/integrations/events`, `POST …/events/:id/deliver` | the events recorded; POST one to its account's webhook now, signed, or spoiled: `body` (a field added after signing) or `wrong_secret` |
| `sim.integrationDeliveries()`, `sim.replayIntegrationDelivery(seq)` | `GET /_sim/integrations/deliveries`, `POST …/deliveries/:seq/replay` | every POST to a webhook (`seq`, the delivery id, the event, `kind`: `signed`, `replay`, `body`, `wrong_secret`, the server's status and answer); POST one again, its bytes and headers verbatim |

The automation worker's pass (5 s) and the status check's pass (15 s) have no settings. The status
check's first look after a send is a setting (`AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, MV99):
the stack sets 30 s (`src/env.ts`; 60 s by default), so a spec waits up to about 45 s on the run log
for a move it made in the simulator. Not lower: `16-whatsapp-after-outcome` moves the message only
once it sees Sent in the run log, and a first look made before that move would leave the change to
the second look, five minutes after the send (MV73: every look is timed from the send). `18-signed-events` moves its message by a signed event a
few seconds after the send, well inside those 30 s, and checks no `GET /messages/:id` was made by then.
A started automation's first look is 15 minutes after its start (MV127), so in a run only its
`automation_run.finished` moves it. The events sweep is off
(`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS=0`, MV129): it is not started, so it never reads
`GET /events` during a run (`15-integrations` pins the requests a key made, and 17 and 18 show the
receiver alone moved a run); with no sweep the account's events never flow, so the status check keeps
its full schedule and its first look above (MV125, MV126). The simulator serves `GET /events`, but no
spec drives the sweep yet.

**The carriers' controls**, through `sim-client.ts` (besides `sim.setPersona`, `sim.hangup` and
`sim.carrierRequests`, VoiceLink's requests):

| Call | Control endpoint | What |
|---|---|---|
| `sim.calls(number?, since?)` | `GET /_sim/calls?number=&since=` | the calls placed on every carrier, oldest first (to one number; placed at or after `since`, ms) |
| `sim.answer(number)` | `POST /_sim/calls/:number/answer` | an `on_cue` customer still ringing answers now (false when none rings) |
| `sim.createPlivoAccount(n?)` | `POST /_sim/plivo/accounts` | a Plivo account of its own: auth id, token and `n` numbers (default 2), as a super-admin types them into a credential |
| `sim.createTwilioAccount(n?)` | `POST /_sim/twilio/accounts` | the same for Twilio (`src/sim/twilio.ts`): an account sid, its secret and numbers |
| `sim.plivoAnswerUrl(number)` | `GET /_sim/plivo/answer-url?number=` | the URL Plivo rings for a call to that number, its token included: for a spec that forges a ring |
| `sim.ringInbound(from, to, { talkMs? })` | `POST /_sim/inbound` | a customer rings one of a Plivo or Twilio account's numbers, once the server has pointed the number at itself; signed as the carrier signs it. What the caller is told is on the call (`spoken`) |
| `sim.failDials(carrier, status, times?, account?)` | `POST /_sim/faults` | the carrier refuses its next `times` dials with that HTTP status (one account's, when named) |
| `sim.failVendor(vendor, status, times?)`, `sim.faultHits()`, `sim.clearFaults()` | `POST`, `GET`, `DELETE /_sim/faults` | an outside vendor (`mail`, `s3`, `openai`, `gemini`, `recordings`, `integrations`, `firebase`) answers its next `times` requests with that status. Every fault, scripted answer and persona set for one number is cleared after each test |
| `sim.scriptAnalysis({ common, custom, style })` | `POST /_sim/ai/answer` | what the simulated AI says of the calls analysed from now on |
| `sim.plivoRequests(authId)` | `GET /_sim/plivo/requests?authId=` | what that account received: route (`create_call`, `cancel_request`, `hangup_call`, …), status, the path's id, a dial's `from` and `to` |
| `sim.health()` | `GET /_sim/health` | the persona table and the run's seed |

## 3. Seeding

Each test gets a fresh tenant (`world` fixture, `src/fixtures/world.ts`) made through the product's
own APIs, never SQL: the super-admin REST API creates the tenant, a supervisor, two agents and two
caller IDs, and each user is registered with the fake Firebase. Their first console sign-in
activates the membership, exactly as a real first sign-in does. `supervisorApi.createCampaign()`
(`src/fixtures/console-api.ts`) then makes a running campaign in seconds with the calls New
campaign makes (upload, check, import, staff, start), dialling all day every day so a run at any
hour dials. Specs that are about those steps (onboarding, the invite, New campaign) drive them in
the UI instead.

Specs are independent and run one at a time (`workers: 1`): one server, one station per agent and
wall-clock dialler timers. Any spec runs alone.

`/super-admin/login` allows 5 sign-ins a minute per IP, and every request of a run comes from
127.0.0.1, so `src/run.ts` signs in once and hands the token to Playwright (and writes it in
`.run/stack.json` for specs run against `pnpm e2e:stack`); the seed signs in only when neither is
there. Super-admin sign-in has two steps (docs/security.md §3): that first sign-in sets up the
admin's two-step sign-in, and the authenticator's secret is handed over the same way
(`E2E_SUPER_ADMIN_TOTP_SECRET`, `stack.json`), so the browser sign-in (`src/pages/super-admin.ts`)
types a code made by `src/fixtures/totp.ts`. A code works once: a sign-in in the same 30 seconds as
another waits for the next code. The token lasts an hour and the seed refreshes it as the run goes.

A run holds a Postgres advisory lock on its database's name until it ends, so a second run on the
same database refuses to start rather than drop it under the first. It refuses to flush Redis
db 15 while another client is on it; the integration runs stop at db 14 (`tooling/test-env.ts`).

A run also refuses to start unless `sndfile-convert` and `mpg123` are on PATH
(`assertAudioDecoders` in `src/infra.ts`): the server decodes every uploaded recording with them,
and without them each upload is refused as "could not be read as audio", which failed every
`19-predictive` spec at its clip, far from the cause. The workflow installs them as `ci.yml` does.

## 4. What the golden set covers

| Spec | Checks |
|---|---|
| `01-smoke` | the super-admin, a supervisor and an agent each reach their landing page through the real sign-in; a wrong password is refused |
| `02-tenant-onboarding` | the super-admin adds a tenant in their console; its owner receives the invitation, sets a password on the join page and lands in the organisation |
| `03-invite-agent` | a supervisor invites an agent from Team; the agent joins from the mail; Team shows them joined |
| `04-new-campaign-wizard` | New campaign's four steps in the UI (CSV through the simulated S3), Start, the contacts listed, and the staffed agent's first call |
| `05-core-call` | dial, answer, the call put through with the customer's card, audio with sound both ways, the caller ID and number on the carrier request, the agent hangs up and files an outcome, the Call log row |
| `06-customer-hangs-up` | the customer hangs up first (persona and on cue): the station goes to wrap-up by itself |
| `07-unanswered-calls` | busy, no answer and failed calls are logged with what happened; the station stays waiting throughout |
| `08-pause-resume` | a paused campaign dials nothing with an agent waiting; Resume dials |
| `09-do-not-call` | an agent files Do not call, and its confirmation is asked and answered; the number is on the Do Not Call list |
| `10-soft-phone` | a manual call from the soft phone, answered, ended, filed and in My calls |
| `11-customer-history` | the called number in the agent's customer history and, from the top-bar search, the supervisor's, with campaign and outcome |
| `12-access` | an agent is kept to their screens (UI and API); a supervisor cannot open another organisation (UI and API) |
| `13-live-floor` | the supervisor's Live floor follows the agent: ready while the customer rings, on a call, choosing an outcome, on break |
| `14-two-agents` | two agents get different customers at the same time, each with their own audio |
| `15-integrations` | an account admin pastes a MagickVoice key in Settings › Integrations and sees Connected with the MagickVoice account, the key's scopes and three features in plain words, checked by the real fetch transport; a revoked key is refused with the server's words and nothing is connected |
| `16-whatsapp-after-outcome` | an account linked to MagickVoice; an account admin adds the campaign's rule in Settings › Purpose & buttons › "Then send WhatsApp" (the number and the template picked from what the server read from MagickVoice, the browser never calling it; a roster column, the agent's name, the outcome, a fixed text and the call's end mapped; saved, and the stored rule checked): the agent saves Interested in the station; MagickVoice receives one send through the real fetch transport with the rendered values (a roster column, the agent's name, the outcome's label, a fixed text, the call's end as "29 Nov, 3:00 PM") and `run_<id>` as its `Idempotency-Key`; the campaign's Automations tab shows it Sent, then Delivered after the simulated delivery and the status check. A suppress outcome (Do not call) and a number put on the Do Not Call list during the call are Skipped with their reason, and closed calling hours leave it Waiting until the next opening, its line saying when it is tried ("It will be tried again at 20 Nov, 3:00 PM."); those three seed their rule through the campaign's settings API, and none of them sends anything |
| `17-automations` | an account admin saves the signing secret on Settings › Integrations and gives the simulator the receiver URL the page shows; a supervisor adds "Then run automation" on Interested (Purpose & buttons), picking from the automations the server read (a paused one listed, not offered), the sample payload's names offered as rows, mapped to the agent's name, the outcome and a fixed text; the agent saves Interested: MagickVoice receives one start under `run_<id>` with those values and the event's `data`; the Automations tab says Started, then Completed once the simulator posts the signed `automation_run.finished`, with no look at the run made. A "When this campaign is paused" automation (Agents & timing › Advanced) with the pause's reason and the campaign's name: a supervisor's pause starts it with `pause_reason` `supervisor` in its values and `data`; the Rule column says "When the campaign is paused: paused by a supervisor"; a failed finish reads Failed, MagickVoice's own words never shown |
| `18-signed-events` | (rules seeded through the settings API) a signed `message.delivered` moves a WhatsApp run to Delivered as the receiver answers, with no `GET /messages/:id` made; an `automation_run.finished` with its body changed after signing and one signed with another secret are each refused 401 with the same body, moving nothing; the genuine one then makes it Completed, and that delivery replayed byte for byte is answered 200 and changes nothing |
| `19-predictive` | (each test seeds a tenant's own Plivo account over the super-admin API: the credential added, its numbers synced; `agency_predictive_enabled` on for the account, with its reason) **New campaign** in the UI: the Plivo account as the carrier and one of its synced numbers, the customers' file, both agents; How to dial: the Power and Predictive cards with their sentences, Power chosen first, Predictive chosen ("Use a shared list" if the question is asked), the message for when no agent is free uploaded in the picker (named, then sent) and chosen (Play offered), Fewest agents 1, Start. **Ring first**: one free agent rings one customer and her station says "Calls are ringing for your team…" / "You will see the customer as soon as they answer." in the waiting card, naming nobody; a second agent rings a second; the customer who answers first reaches the agent who has waited longest, her card arriving with the answer, the other the other agent; audio to both customers; both dials from the number ticked; both filed, the Call log naming each agent. **Nobody free** (campaign through the API, clip through `POST /proxy/agency/abandon-clips`): two ringing for two agents, one goes on a break, the first answer reaches the other, the second answers with nobody free: she hears the clip (most of its 4 s of tone reaches the simulated customer), the server ends the call, no agent sees her, "No agent was free" in the Call log. **1:1**: Fewest agents raised to 3 in the campaign's Settings (How to dial) with two agents on it, the health strip says "Dialling 1:1: 2 agents on the campaign, predictive needs 3." (PD9); both agents on a break with two ringing, the newest is cancelled at the carrier (204) and nothing more is dialled. **A floor** of 20 random customers (07, seeded) on two agents, each agent worked on its own by the screen a call leaves ("On call" or "What happened?", so a call the customer ends at once is still seen and filed; no fixed sleep), until the simulator's record says every number was dialled and every call ended: each answer reaches exactly one agent once or is ended with nobody free, none unanswered reaches anyone |
| `20-after-each-call` | a supervisor adds a rule under After each call (Purpose & buttons) on an automation the simulator describes: its steps numbered, Ready to run, the list's `email` and `city` columns picked by themselves, once per contact; the agent saves an outcome: one start for `call.finished`, this customer's blank email address left out; the finish says how each step went, and the Automations tab and the call's page say it for this customer in one line. A sender logged out: said in the editor and as Needs attention on the campaign, the save not held, Ready to run after Refresh once linked again. An older MagickVoice, said, its values mapped by hand, nothing left out. A rule saved before “how often” existed is saved back as it was with its editor opened, beside a new one whose email column is still to pick, which warns and holds no save; the editor’s text reads at 4.5 to 1 in both themes |
| `21-roles` | what each role may read and change, through the API: operator and viewer read the account's campaigns and change nothing; a supervisor runs campaigns but not the organisation; an organisation admin and the owner; no sign-in, a made-up token and a super-admin path are refused |
| `22-inbound` | (Plivo and Twilio) a customer who rings back reaches the agent who spoke to them, with their card; nobody at work: told so, and the follow-up handled; every agent busy: the queue, one caller hanging up, one waiting too long, one taken after the call; out of hours: the closed words and a voicemail; a forged ring; Settings › Inbound |
| `23-team` | an invitation resent (the link before it is dead) and withdrawn; who may be invited; a role changed and a second account given; signed out everywhere, then removed; the owner stays. Expected failure: a supervisor is offered a role they may not invite |
| `24-campaign-lifecycle` | a draft with no customers; stop, archive, restore; Settings saved, its history and refusals; calling hours judged on each customer's time zone; retries until the attempts are used. Expected failures: a blank name and a negative wrap-up are stored; customers put off by old calling hours stay put off when the hours are widened |
| `25-station` | outcomes that need a time, a date or a note; breaks; the wrap-up running out; mute; call again; a reload in the middle of a call; a second device; a blocked microphone; finish work |
| `26-roster-and-templates` | a list with bad rows, duplicates and Do Not Call numbers; lists that cannot be read; a campaign from the account's default template; what templates refuse, and for whom |
| `27-soft-phone-and-dnc` | a listed number refused to an agent and called by a supervisor with a note, five times a day; numbers that cannot be dialled; a call saved to a campaign; an entry for one campaign blocks that campaign alone |
| `28-call-records` | a recorded call played, read, summarised and exported, and refused to an agent; Export with fields; a failed summary tried again, one call and a list's; an account that may not record |
| `29-listening-and-help` | Need help answered and taken back; a supervisor's typed message; a supervisor listens, stops, and the listening history says so; listening ends with the call |
| `30-carriers` | (Plivo and Twilio) a power campaign on the tenant's own account; (VoiceLink, Plivo, Twilio) the carrier refusing dials, and calls going on once it recovers |
| `31-assignment-and-connection` | each agent given only their own customers, from their own caller ID; every call must belong to a campaign; the station's connection dropped in the middle of a call |
| `32-mobile-number-sign-in` | a supervisor invites an agent by mobile number and gets the link to pass on; the agent joins from it (another number is stopped before a code is sent, a wrong code is refused) and lands on their station; another agent signs in with the number alone, sees who invited them and accepts; Team shows both joined |
| `40-super-admin-tenants` | members added, given another role, revoked and put out of the console; the last owner; a second account; an account's recording, analysis, call length and call capacity; the dialling limits; Users and the tenant search. Expected failure: a saved legacy total shows only after a reload |
| `41-super-admin-numbers-and-credentials` | a number added, refused twice, assigned and taken away; a tenant's carrier account refused with a wrong secret, saved, disabled (its campaign pauses), enabled, rotated and revoked |
| `42-super-admin-flags-usage-audit` | a flag off for one tenant and given back; risky and unknown flags; usage counts a call and its talk time; the audit log; a new super-admin's two-step sign-in, and their removal |
| `43-tenant-hold` | a hold pauses campaigns, tells supervisors and agents, and is lifted; every change refused 423 while reading, exporting and pausing work; the call in progress finished and filed |
| `44-security-and-data` | sign out of all devices, one's own and another's; a sign-in older than 30 days; the super-admin sign-in's one answer and its lock; upload limits; the retention period; erasing a number; one organisation reading nothing of another's |
| `45-customer-history` | a history filtered, exported and erased; erasing waits for the call in progress; a number that is none, one never called, whose search it is |
| `46-reports-performance` | Team performance, Compare agents, Analytics and Insights agree on what the agents did; what the reports refuse |
| `47-report-exports` | the account report as PDF and workbook, mailed and downloaded; an agent review and a campaign report; a scheduled report made, run, paused and deleted; what is refused, and to whom |
| `48-coaching` | a call read for talking style, shown on its page and in Coaching, and a plan (before 8 AM India time the day's readings are not open, TS25: the call is then checked as over the limit); analysis off |
| `49-flags-off` | each supervisor feature on, then off: its entry, its page and its API; live listening, automations and the dialler off |
| `50-vendor-failures` | mail, storage, the identity provider and MagickVoice down: what is said, what is kept, and working again after |
| `51-settings` | the theme; the report-ready mail off for one person; calls settings; a call summary setup; who sees Phone numbers |
| `52-capacity-and-customers` | the account's call limit holding the second customer back while an agent waits; a supervisor ending a stuck wrap-up; customers added on the page: checked, the rejected rows downloaded, imported, read on their own page and exported; storage down at an upload; the recording's host and the transcription down, and the summary made on trying again |
| `53-everyday-pages` | a forgotten password; an agent's own performance and calls; a campaign's Calls, Health, live calls and Callbacks tabs and its activity file; the inbound summary; an organisation's template used by an account that may not change it; an account renamed; Settings › Listening, Talking style and Soft phone; floor assist off |

**Product bugs the suite found.** Four are expected failures (`test.fail`, its line right before the
one check that shows the bug, so a spec that breaks earlier is a real failure): `23` (a supervisor is
offered a role they may not invite), `24` twice over for bad settings (a blank name, a negative wrap-up)
and once for widened calling hours, `40` (a stale total). Two have no spec:

- **A summary that waits for ever.** When a call's end and its recording's address arrive together,
  the analysis job can be written as "awaiting recording" just after the address was saved, and
  nothing wakes it until another call's analysis, a retry or a restart. It is a race (5 of 400 calls
  with the timing forced), so no spec can expect it; the simulator leaves 300 ms between the two
  (`RECORDING_READY_MS` in `src/sim/voicelink.ts`), which keeps the suite clear of it.
- **PDF reports on a development server run from source** fail with "React is not defined"; the built
  server and the Lambda are not affected. The stack runs the built renderer.

**Not covered**, and why:

- the mobile app (`apps/mobile`): its own suites cover it; so ringing an agent's phone for an
  inbound call is not covered either;
- the answering-machine check (no carrier declares it yet), and the predictive brake's day and
  burst rules (each needs 50 calls answered in the day first: the floor harness drives them with a
  clock of its own, docs/predictive.md §11);
- a full coaching verdict (40 calls of 30 s an agent), a roster over the size limit, and production
  nginx's security headers (the stack's edge is its own);
- predictive dialling on Twilio, and inbound calls on VoiceLink (it has none);
- pages and reads the server's and console's own tests cover and no spec opens: the Verify email
  page, the template editor's form, unlinking or re-pointing an inbound number, one inbound
  call's page, the stats series, the floor's alerts, a caller ID's standing, the automation checks;
- what only time brings: a retention sweep deleting old rows, a scheduled report's own day, a
  summary retried after a vendor's rate limit, the automations' events sweep;
- the real carriers' and vendors' own behaviour: the simulator answers as the server's test mocks
  do. Twilio's staging check (`twilio.md` TW30) still stands.

## 5. Adding a spec

1. A file `specs/NN-<what>.spec.ts`, importing `test` and `expect` from `src/fixtures/test.ts`.
2. Seed what the spec is not about through `world` and `supervisorApi`; drive what it is about in
   the UI. Pick each contact's behaviour by its number's ending.
3. Wait on what the product shows or the simulator records (`expect(...)`, `expect.poll`,
   `toPass`), never a fixed sleep, except to show that something does *not* happen (pause).
4. Prefer roles and labels (`getByRole`, `getByLabel`) to classes. Page helpers live in
   `src/pages/` (`Station`, `CampaignPages`, the super-admin sign-in).
5. Run it alone against a stack that stays up: `pnpm e2e:stack` in one terminal, then
   `E2E_STACK=up pnpm --filter @magick-agency/e2e exec playwright test specs/NN-*.spec.ts`
   (add `--ui` or `--headed` to watch it). Then run the whole set with `pnpm e2e`.

A change that alters a flow a spec drives (a renamed button, a new step) updates the spec in the
same pull request; the suite is the agreed description of how the product behaves.

## 6. Where CI stands

Regular CI never runs the browser suite. Because `apps/e2e` imports the server's carrier mock, a
change to the server (or a package it depends on) lints the e2e package and runs its unit tests
(`apps/e2e/test/`: the fake Firebase against `firebase-admin`'s emulator mode, the fake S3 through
the AWS SDK, the simulated vendors and Twilio (`vendors-and-twilio-sim.test.ts`), the two-step sign-in codes, the simulated MagickVoice API through the server's fetch transport (its automations, runs and events too) and its signer through the server's `verifyWebhook`, the simulated Plivo's REST API and its callbacks through the server's V3 signature verifier, the personas and their seeded draws, the preload's redirects and refusal, the target guards), which takes
seconds and keeps the suite compiling (`tooling/ci-scope.test.mjs` pins this).
