# Integrations: MagickVoice

An account admin connects their account to MagickVoice by pasting a MagickVoice integration key.
The server checks the key with MagickVoice's public v1 API, seals it and keeps one live link per
account. Automations that act on MagickVoice after a call (sending a WhatsApp template, starting a
MagickVoice automation) are built on this link; they have their own sections (MV20 onwards).

Status (2026-11-29): phase 1 built on the contracts, the database (`0078_integration_links.sql`), the server and
the console, behind `agency_automations_enabled` (off by default), and reviewed. Checking a key is real (the fetch
transport calls `GET https://api.magickvoice.com/integrations/v1/me`; the e2e stack runs it against
the simulator's copy of that API); sending is not: phase 1 sends only through the fake transport.
Not yet run against a real MagickVoice account. Test counts are in the PR.

Phase 2, first part (2026-11-29): the hooks at every campaign outcome-save site, the Stop cancel and
the safety checks at the enqueue and before each send (§9, MV42–MV55), behind the same flag, and the
run log's read (§7, MV56–MV63).

Phase 2, second part (2026-11-29): sending for real through MagickVoice's v1 messages API
(`magickvoice-fetch-transport.ts`, mirroring `@magickvoice/sdk` 0.2, which is not published yet,
§9), the variable catalogue and its rendering (MV64–MV67), the send and the messages' status check
(MV68–MV76, `0083_action_run_sends.sql`), and the rule editor's live reads of the linked account
(MV77–MV80). Not yet run against a real MagickVoice account.

Phase 2, third part (2026-11-29): the console's rule editor ("The rule editor", MV85–MV95): "Then send
WhatsApp" on each outcome of New campaign and campaign Settings, on each unanswered outcome, and in
an account template's Automations section, behind the same flag and a link.

Follow-ups (2026-11-30): a time limit on an unclear send after a Stop and a setting for the status
check's first look (MV98–MV99, `0085_action_run_unclear_index.sql`).

Phase 3, tracks A1 and A3 (2026-11-30): MagickVoice's signed events reach a link's webhook receiver
(`POST /api/v1/webhooks/<provider>/:linkId`) and move its runs; the link keeps a sealed signing
secret, with Replace secret's 24-hour grace, and Settings › Integrations shows the receiver URL to
paste into MagickVoice; the port has SDK 0.3's automations and events; `run_automation` runs are
started for real (MV105–MV119, §10, `0086_integration_link_signing_secret.sql`,
`0087_integration_events.sql`). Built against MagickVoice's Phase-3 API as specified, through the
fake: not yet run against a real MagickVoice account.

Phase 3, track A4 (2026-11-30): the campaign triggers on pause, stop and completion, with the pause's
reason (§9, MV130–MV135); their runs start an automation through the live `run_automation`.

Phase 3, track A2 (2026-11-30): events as the source of status (§11, MV120–MV129,
`0088_integration_link_events_cursor.sql`): the events sweep reads each live link's MagickVoice
events (`GET /integrations/v1/events`) as the receiver's safety net, through the receiver's own
path; the status check becomes a bounded fallback (a thinned schedule while events flow, at most
seven looks, none after 48 hours) and follows a started automation too. Built against MagickVoice's
Phase-3 API as specified, through the fake: not yet run against a real MagickVoice account.

Rulings MV1–MV99, MV105–MV135 are below, by section (MV1–MV19 the link, MV20–MV41 the
rules and their outbox, MV42–MV55 the hooks and the safety checks, MV56–MV63 the run log's read,
MV64–MV67 the variable catalogue, MV68–MV76 the send and the status check, MV77–MV80 the rule editor's
reads, MV81–MV84 the review's fixes, MV85–MV95 the rule editor, MV96–MV97 the send's answer after
review, MV98–MV99 the follow-ups of 2026-11-30, MV105–MV119 the signed events, the signing secret and
`run_automation` live, MV120–MV129 events as the source of status, MV130–MV135 the campaign triggers). They are this build's rulings for Manas to
confirm.

## 1. What it is

- **MV1. MagickVoice is named as the integration it is.** B17 as amended 2026-11-28 (Manas): the
  console's Settings › Integrations page says "MagickVoice", the server's messages about the link
  name it, and the server may depend on `@magickvoice/sdk` and call its public v1 API at
  `https://api.magickvoice.com`. Nothing links to MagickVoice's site, and no other spelling, host or
  package of the name is used; the brand guards mask exactly these forms, stated once in
  `tooling/brand-allowance.mjs`: the bare name as a whole word; each in-repo name in its exact
  full form (code and env names as whole tokens, file names with their extension, the config path
  `agency.magickvoice` with one of its keys, the routes `integrations/magickvoice` with `/verify`
  or `/rotate` and nothing after, and the config block's key only where it opens the block);
  `@magickvoice/sdk` (and `/testing`); and the API host with at most `/integrations/v1/me`.
  Anything that stretches one of them (another key after the config path, a URL scheme, a path
  after a route) is refused, and each guard runs the
  module's refused samples. This doc cites MagickVoice's
  public v1 API only, never its repositories or their documents.
- **MV2. One link per account.** A link belongs to one account of a tenant (the request's context
  account), not to the tenant: two accounts of one tenant may link to two MagickVoice accounts, or
  to the same one with two keys. A MagickVoice key acts on one MagickVoice account (the key says
  which); Agency never sends MagickVoice a tenant or account header.
- **MV3. Phase 1 is the link.** Connect, re-check, replace the key, disconnect, and the transport
  port every later call goes through. The port's `send` exists so the automations' outbox can be
  built and tested on the fake; the fetch transport's `send` refuses until phase 2.

## 2. The link

- **MV4. One table, history kept.** `agency_integration_links` (0078): MagickVoice's ids and names
  for the integration, account, tenant and key as `/me` returned them, the key's prefix and
  version, the sealed key, the scopes and capabilities at the last successful check, when it was
  last checked and last worked, and why the last check failed. One live link (`connected` or
  `failed`) per account and provider (`uq_agency_integration_links_live`); Disconnect ends a link
  (`disconnected`) rather than deleting it.
- **MV5. The key is sealed by the server's credential sealer.** The envelope encryption carrier
  credentials use (B19, `telephony/credentials/credential-sealer.ts`: AES-256-GCM under a fresh data
  key, the data key wrapped under the keyring's master key), with its context bound to the tenant,
  the link's id (as the credential id), the provider `magickvoice` and the key version. A sealed key
  copied to another row, tenant or version fails to open. The carrier credential service is not
  used: the link has its own service (`agency/integrations/integration-link-service.ts`). Without a
  keyring (`TELEPHONY_CREDENTIAL_KEYS`) nothing can be connected (`503 integration_store_unavailable`).
  The boot keyring check and its metric (`missingKeyIds`) count the live links' master keys
  (`AgencyIntegrationLinkRepository.distinctKekIds`) with the carrier secrets' (the telephony
  credential repository's), combined by the voice bootstrap, so a key that leaves the keyring is
  reported at boot.
- **MV6. The key is never shown again.** It is never logged, audited or answered; responses, audit
  rows and the fake transport's record carry its prefix (`mvk_live_` and six hex characters) only.
  The adapter's errors never carry the request. The service opens the key only to check it and for
  the automations' outbox (`openKey`, which answers the key or why there is none, MV41).
- **MV7. The key's shape is checked first.** `mvk_live_` and 40 lowercase hex characters
  (`MAGICKVOICE_KEY_PATTERN`), on the server and in the form; anything else is
  `400 integration_key_invalid` and nothing is sent. The form trims what copying adds around a key;
  the server takes the key as sent.
- **MV8. A key is checked with MagickVoice before it is stored.** Connect and Replace key call
  `me(key)` first. A refusal stores and changes nothing: a final one (MagickVoice said no) is
  `422 integration_key_refused`, a passing one (unreachable, too slow, busy, an unreadable reply) is
  `503 integration_unavailable`, each with `reason` (the transport's code), `retryable` and the words
  of MV9. Names MagickVoice sends (the integration's, the account's, the tenant's) are accepted up
  to 1000 characters and kept cut to 200 with an ellipsis: a long name never refuses a key.
- **MV9. The server owns the words.** Each transport code maps to one or two plain sentences
  (`agency/integrations/integration-messages.ts`), held to what MagickVoice means by the code on
  `/integrations/v1`: `unauthenticated` (a malformed, unknown or revoked key, or a disabled or
  deleted integration) "MagickVoice did not accept this key. Check that you copied all of it, that
  it has not been revoked, and that its integration has not been disabled or deleted on
  MagickVoice."; `permission_denied` (the key is good but the MagickVoice tenant or account is not
  active, or the integration's service user lost its role: a new key would not help) "MagickVoice
  did not let this integration act in its account. The MagickVoice account may not be active, or
  the integration may have lost its access there. Check the integration's account and settings on
  MagickVoice, then try again."; `not_found` (`/me` always exists: a wrong base URL or something in
  between) generic words; `capability_disabled` "Integrations are not switched on for this
  MagickVoice account. Ask MagickVoice to switch them on, then try again."; `timeout`,
  `connection_error`, `internal_error`, `service_unavailable` "Could not reach MagickVoice. Try
  again in a minute."; `conflict` (retryable) "MagickVoice is still working on an earlier request.
  Try again in a minute."; the rest as the table says. MagickVoice's own message is never shown.
- **MV10. Re-check writes its result onto the link.** Success: `connected`, MagickVoice's names,
  scopes and capabilities refreshed, the error cleared. A final refusal, a key MagickVoice now places
  on another integration or account (`integration_mismatch`) or a key that no longer opens here
  (`key_unreadable`): `failed`. A passing failure: the status is kept and the error recorded, so a
  blip never stops the automations. A check writes only over the key version it read: one that
  finishes after a Replace key leaves the new key's state alone.
- **MV11. Replace key keeps the same integration.** The new key is checked first and must be for the
  same MagickVoice integration and account as the link, or it is `409 integration_mismatch` naming
  them; a refused key leaves the old key in place. On success the key version moves by one, the new
  key is sealed under it and the link is `connected`. Two replaces from one read: one wins, the other
  is `409 integration_changed`. A link to another integration is made by Disconnect, then Connect.
- **MV12. Disconnect forgets the key here.** It ends the link and erases its sealed key in the same
  statement; the account can connect again (a new link). It does not revoke the key on MagickVoice;
  the confirm dialog says so.
- **MV13. Account admins, in their own account.** `agency.integrations.manage`, floored at
  `account_admin` (`packages/contracts/src/rbac.ts`): an agent, viewer or operator is refused (the RBAC
  403) before anything else. Every statement names the tenant and the account, so another tenant's or
  account's link is the same `404 integration_not_found` as none.
- **MV14. Every write is audited.** `agency_integration.connected`, `.checked`, `.key_replaced`,
  `.disconnected` in `platform_audit_log`, filed under the link (`agency_integration_link`), with the
  provider, MagickVoice's integration and account ids, the key's prefix and version (a check adds its
  status and error code; a replace the previous prefix). A refused connect or Replace key is audited
  too (`.connect_refused`, `.key_replace_refused`: `outcome: 'refused'`, the code and MagickVoice's
  reason, under the link when there is one). Account-wide, never campaign-scoped: the tenant-wide
  audit filter files them under its Settings group, and the campaign Activity filter has none of them. Every key check
  is counted (`agency_integration_checks_total{kind, outcome}`: connect, verify or rotate; ok,
  refused, unavailable, mismatch or unreadable), and every transport failure is logged at warn with
  its code, status, request id, the link, the tenant and the account, never the key.

## 3. The transport port

- **MV15. One port, two transports.** Every call to MagickVoice goes through `IntegrationTransport`
  (`agency/integrations/integration-transport.ts`): `me(key)` and, from phase 2, the v1 messaging
  operations as the SDK 0.3 names them, `listConnections`, `getConnection`, `listTemplates`,
  `getTemplate`, `sendMessage` (the run's idempotency key as `Idempotency-Key`) and
  `getMessage` (the answers the API's own shapes with the answer's request id), each one try,
  throwing `IntegrationTransportError` with a code from the closed list (the v1 API's twelve and the
  client's `connection_error`, `timeout`, `unexpected_response`, shared with the wire contract in
  `packages/contracts/src/api/agency/integrations.ts`, which also states each code's status and
  whether it is retryable once, `MAGICKVOICE_ERROR_TABLE`), its status, request id, `retryable` and
  `retryAfterSeconds`, and for a 422 its `validationReason` and `variables` (MV68).
  `fake-integration-transport.ts` answers in process (tests and the e2e stack: scriptable identities,
  connections, templates and failures per key or for the next call of a method, every call recorded
  by key prefix; `sendMessage` in MagickVoice's order with its idempotency, MV76: a stored answer
  replayed, another request under a key `idempotency_key_reused`, each 422 reason where templates
  were scripted, the channel off, out of credits not stored; messages moved forward only by
  `moveMessage`; both records bounded, the latest 1000 calls and keys by default);
  `magickvoice-fetch-transport.ts` calls MagickVoice. `AGENCY_MAGICKVOICE_TRANSPORT` picks one.
  **Amended (2026-11-30):** the message read is `getMessage` (was `retrieveMessage`), as the SDK 0.3
  renames `messages.retrieve` to `messages.get`: the port, both transports, the status check and
  their tests; the same `GET /integrations/v1/messages/{id}`, no change in behaviour.
- **MV16. The fetch transport is the one file that calls MagickVoice.** `GET
  {baseUrl}/integrations/v1/me` over the global `fetch`, the key as a bearer token, no redirects, no
  retries, aborted after `timeoutMs` with the body read included, the body cut at 64 KiB. An error
  answer is read as `@magickvoice/sdk` reads it, rule by rule: the key cut out of the raw body
  before it is parsed (so no message, detail or run `detail` carries it); an envelope is `code` a
  non-empty string and `message` a string, whatever their length, a `request_id` that is not a
  string ignored; a known code is that code, retryable as the SDK's table says (`conflict`,
  `rate_limited`, `internal_error`, `service_unavailable`); the request id is the `X-Request-Id`
  header, else the envelope's; `Retry-After` is read on every error answer by the SDK's rules
  (delta seconds with decimals, or a strict HTTP date; anything else is none). An unknown code, a
  body that is not the envelope, or a 200 that is not a `/me` body is `unexpected_response`
  (retryable for 429 and 5xx; the SDK keeps an unknown code raw and classes it by status, the one
  documented difference); a redirect is `unexpected_response`, not retryable; no response is
  `connection_error`; too slow is `timeout`. Its unit test copies the SDK's code table as data and
  holds every code to it. From phase 2 every operation goes through one request routine with these
  rules (`/integrations/v1/…`; an id one encoded path segment; a success body read by the
  operation's open schema, unknown fields dropped, anything else `unexpected_response`; a 422's
  `details.reason` read as MV68). The swap to `@magickvoice/sdk` changes only this file (§9): the
  SDK's errors carry the same codes and `createMagickVoiceFetchTransport` keeps its signature.

## 4. Settings › Integrations

- **MV17. The page.** `/settings/integrations`, in the hub's "This account" group, offered to
  whoever holds `agency.integrations.manage` with the agency capability, whatever the flag says (the
  route reads the same gate; the page reads the flag itself, MV19); search finds it by
  "integrations", "MagickVoice", "API key", "WhatsApp".
  Not connected: what MagickVoice does here and a password field for the key with Connect ("Checking
  the key…" while it is asked). Connected: the MagickVoice account, the integration, the key's prefix,
  what the key can do in plain words (Send WhatsApp and other messages; Read messages and their
  delivery status; Start automations; Read events (delivery updates, automation results); a scope
  this console does not know as MagickVoice spells it), three of the MagickVoice account's
  features, each On or Off (Integrations, WhatsApp messages, Automations: the catalogue keys
  `integrations`, `messaging.whatsapp`, `automations`; `/me` answers MagickVoice's whole catalogue
  by dotted key, and the rest are not shown), and when it was last checked ("20 Nov, 3:00 PM"), with Re-check, Replace key (a second password field) and
  Disconnect (asked first). "Connected" is the last check's result, never a capability: with
  MagickVoice's governance off, `integrations` can read false for a key that works. A passing
  failure shows a line that the link still uses the saved key.
  Not working: the server's words for why, with Try again, Replace key and Disconnect. With the
  flag off: nothing linked, the page says integrations are not switched on for this account and
  offers no key field; a link already made is shown as above with a line that nothing is sent to
  MagickVoice and Disconnect only (no Re-check, Try again or Replace key). Anyone else is told only
  account admins connect integrations, and nothing is read.

## 5. Config and flag

- **MV18. Config.** The agency block's `magickvoice` keys (`config/blocks/agency.ts`, `docs/seams.md`
  §2): `baseUrl` (`AGENCY_MAGICKVOICE_BASE_URL`, default `https://api.magickvoice.com`; `https:` only,
  `http:` only for `localhost` and `127.0.0.1`, no query or fragment; a path kept, a trailing slash dropped), `sendTimeoutMs`
  (`AGENCY_MAGICKVOICE_TIMEOUT_MS`, default 25 s, 1–60 s, MV84), `readTimeoutMs`
  (`AGENCY_MAGICKVOICE_READ_TIMEOUT_MS`, default 10 s, 1–30 s, MV84) and `transport`
  (`AGENCY_MAGICKVOICE_TRANSPORT`, `fetch` by default, `fake` for tests; the e2e stack runs `fetch`
  against the simulator's copy of the v1 API, `docs/e2e.md`; `fake` refused at load with `NODE_ENV=production`, as a missing VoiceLink credential is). The keys are sealed with the voice block's keyring (MV5); no key of its own.
  The automations' safety limits are the block's `automations` keys: `contactCap`
  (`AGENCY_AUTOMATION_CONTACT_CAP`, default 1, 1–20), `contactCapHours`
  (`AGENCY_AUTOMATION_CONTACT_CAP_HOURS`, default 24, 1–720) and `sendsPerMinute`
  (`AGENCY_AUTOMATION_SENDS_PER_MINUTE`, default 20, 1–600) (MV53, MV54).
  **Amended (2026-11-30):** and the status check's first look, `statusFirstCheckSeconds`
  (`AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, default 60, 5–600, MV99), and how long after a
  Stop an unclear send may still be made again, `unclearAfterStopHours`
  (`AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS`, default 24, 1–168, MV98).
  **Amended (2026-11-30, MV128):** and the events sweep's interval and page bounds,
  `eventsSweepSeconds` (`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, default 60, 10–3600),
  `eventsPageSize` (`AGENCY_AUTOMATION_EVENTS_PAGE_SIZE`, default 100, 1–100) and `eventsMaxPages`
  (`AGENCY_AUTOMATION_EVENTS_MAX_PAGES`, default 10, 1–100).
- **MV19. One flag for making a link and the automations; never for erasing one.**
  `agency_automations_enabled` (off by default; global, tenant, account; client-exposed;
  `FF_AGENCY_AUTOMATIONS`). Off, the routes that ask MagickVoice (Connect, Re-check, Replace key)
  answer `403 feature_disabled` (after the permission and the account scope), and nothing is sent to
  MagickVoice. Reading the link (`GET`) and Disconnect (`DELETE`) keep only the permission and the
  account scope: erasing a stored secret never depends on the feature being on, and neither route
  sends anything to MagickVoice. So the page is offered whatever the flag says and reads the flag
  itself (MV17): off, with nothing linked it says so; with a link already made it shows the link with
  Disconnect only. A link left in place stays as it is (its key sealed), so turning the flag back on
  finds it. The page has no flag of its own: a link is only worth making where the automations are
  on, and one flag is one thing for a super-admin to turn on.

## 6. Rules

A campaign's **automation rules** (`agency_campaigns.automation_rules`, `0079_campaign_automation_rules.sql`) say what
MagickVoice is asked to do when one of the campaign's calls ends a certain way, or when the campaign
itself pauses, stops or completes. One declaration of the model:
`packages/contracts/src/agency/automation-rules.ts` (types and `as const` lists). The shape check is
the server's (`apps/server/src/agency/integrations/automation-rules-schema.ts`, zod), the pure
evaluation and rendering the domain's (`packages/domain/src/automation-rules.ts`), the cross-field
check against the outcome list `validateAutomationRules` in `apps/server/src/agency/campaign-config.ts`.

A rule is `trigger` + `conditions` (all must hold) → `action`:

```jsonc
{
  "id": "thank_payers",                 // the client's, unique in the campaign (MV20)
  "name": "Thank payers",               // optional, at most 80 characters
  "enabled": true,                      // required (MV23)
  "call_types": ["campaign"],           // required, phase 1: campaign only (MV21)
  "trigger": { "kind": "call.dispositioned", "codes": ["will_pay", "no_disposition"] },
  "conditions": [                       // optional; an and-list (MV25)
    { "fact": "talk_seconds", "op": "gte", "value": 30 },
    { "fact": "contact_field", "field": "language", "op": "in", "value": ["hi", "en"] }
  ],
  "action": {                           // MV26
    "kind": "whatsapp_template",
    "connection_id": "conn_123", "template_name": "payment_thanks", "language": "en",
    "variables": {                      // MV27
      "1": { "source": "contact_field", "field": "name" },
      "2": { "source": "fact", "fact": "agent_name" },
      "3": { "source": "literal", "value": "Team Magick" }
    }
  }
}
```

**Triggers** (MV22): `call.dispositioned` with outcome codes (a code of the campaign's
`disposition_catalog`, or `no_disposition`); `call.unanswered` with outcomes from the unanswered set
(`AGENCY_AUTO_DISPOSITION_OUTCOMES`: `no_answer`, `busy`, `failed`, `invalid`, `abandoned`); and
`campaign.paused`, `campaign.stopped`, `campaign.completed`.

**Conditions** (MV25):

| `fact` | `op` | `value` |
|---|---|---|
| `attempt_number`, `talk_seconds` | `eq`, `neq`, `gte`, `lte` | a whole number, 0 or more |
| | `in` | a list of whole numbers |
| `contact_field` (with `field`, a roster column) | `eq`, `neq` | one text or number, compared as trimmed text, case kept |
| | `in` | a list of texts or numbers |
| | `gte`, `lte` | a number (or text that reads as one); both sides must read as numbers |
| | `exists` | none: the column holds a non-blank value |

**Variable sources** (MV27), a closed list: `contact_field` (a roster column), `literal` (a text),
and `fact`, one of:

| Fact | Value | Triggers |
|---|---|---|
| `campaign_name` | the campaign's name | all |
| `transition` | the status reached: `paused`, `stopped`, `completed` | campaign triggers |
| `pause_reason` | why the campaign paused, the row's code: `supervisor`, `abandonment_ceiling`, `carrier_auth`, `carrier_account_unavailable`, `carrier_refusing_calls` (MV132) | `campaign.paused` only |
| `outcome` | the call's outcome as the wire spells it | call triggers |
| `disposition_code` | the code chosen, else the automatic outcome of an unanswered call, else none | call triggers |
| `talk_seconds`, `attempt_number` | whole numbers as text | call triggers |
| `agent_name` | the agent whose call it was (display name, else email), else none | call triggers |
| `customer_number` | the number dialled, E.164 | call triggers |
| `disposition_label` | the catalogue's label for that code (MV64) | call triggers |
| `ended_at` | when the call ended, "20 Nov, 3:00 PM" in the customer's zone (MV64) | call triggers |
| `notes`, `callback_at`, `promise_date`, `promise_amount` | the outcome's notes; its call-back ("20 Nov, 3:00 PM"); the promise's day ("20 Nov") and amount ("1,25,000", no ₹) (MV64) | `call.dispositioned` only (MV65) |

**Limits** (MV28, `AGENCY_AUTOMATION_LIMITS`): 20 rules per campaign (also a CHECK on the column),
20 conditions per rule, 20 variables per action, 50 codes per trigger, 50 values in an `in`, a rule id
of 40 characters, a name of 80, a text value or column name of 500, a variable name of 64
(`[A-Za-z0-9_]`, and from MV67 a template's `header.<key>` and `button.<index>.<key>`), a rendered
value of 1,024 (MV67), a MagickVoice id of 128 (`[A-Za-z0-9_-]`), a template name of 512
(`[a-z0-9_]`), a language as `en`, `en_US` or `hi`.

**Where the rules are written.** The campaign create and its settings PATCH (any status, the list
replaced whole), through both validators and the PATCH's `agency_campaign.config_changed` audit
(the field named, its values never carried: it is JSON). A retry campaign inherits them, and may
override them in `config_overrides` (MV33). An account template's `automations` section holds them
(MV34, MV35). The console's rule editor (MV85–MV95) writes them on Purpose & buttons and in an
account template's Automations section; it was not there in phase 1.

### Rulings MV20–MV29

| ID | Topic | Rule |
|---|---|---|
| MV20 | Rule ids | The client names each rule: `[a-z0-9_-]`, 1–40 (a UUID fits), unique in the campaign's list (a repeat is refused on the second). The server never generates one: the id is half of every run's de-dup key, so the same rule saved again must keep it, and a template's comparison of a campaign's rules with its own must not see a fresh id as a change |
| MV21 | Call types | Every rule carries `call_types`, a non-empty list (decision 6), held at the rule rather than as a condition so no rule can be without one. Phase 1 accepts `campaign` only (a paced call of the rule's own campaign); the soft phone's and inbound calls are later members of `AGENCY_AUTOMATION_CALL_TYPES`. The run log carries the call type with a CHECK of the same list |
| MV22 | Triggers | The five kinds above, a closed list. `call.unanswered` names outcomes of the unanswered set the automatic outcomes use (OD2), each once; `call.dispositioned` names 1–50 codes, each once |
| MV23 | On or off | `enabled` is required. The template comparison reads a `false` key inside an object as absent (`sameTemplateValue`), so a rule must never be "on" by absence |
| MV24 | The automatic close | `no_disposition` is an accepted `call.dispositioned` code (decision 5): a rule fires on an outcome a person saved and on the automatic close of a lapsed wrap-up alike, both read from the call's `disposition_code`. It is not a catalog code, so the save never asks the catalog for it |
| MV25 | Conditions | An and-list of at most 20 over two call facts and the roster's columns, six ops (the table above). Kept small on purpose: anything more is a MagickVoice automation's job |
| MV26 | Actions | `whatsapp_template` (to the number the call dialled) and `run_automation` (its event name is the trigger's kind). A campaign trigger has no call and no customer: no conditions and no WhatsApp message, refused at the save **Amended (2026-11-30, MV117):** a `run_automation` run is started for real: `POST /integrations/v1/automations/{id}/runs` with `event_name` the trigger's kind, the rendered `variables` and a small `data` object about the event; MagickVoice's automation listens on its one generic trigger, `external.event`, and Agency never sends an `agency.*` name |
| MV27 | Variables | The closed list of sources above, each fact on the triggers that have it (refused at the save otherwise). A variable whose source has no value for the event is never sent blank: the run is `skipped` (MV30) |
| MV28 | Where the model lives | Types, lists and limits in the contract (no runtime dependency; both web UIs import it); the zod schema in the server, reading those lists and limits; the evaluation in the domain. The brief asked for zod in the contract: the contract package has no dependencies and every dialer-contract file is plain declarations, so the schema sits beside its one consumer instead |
| MV29 | The save | Shape first (alone, if it fails), then every `call.dispositioned` code against the effective outcome list (the body over the stored campaign): rules naming a missing code are refused keyed `automation_rules[n].trigger.codes`, and an outcome-list edit that takes away a code a rule fires on is refused keyed on the rule (a rule switched off counts), as the automatic outcomes' OD6 refuses. The public layer holds no stored campaign and checks the codes only when the body carries both; a template that leaves its outcomes to the chain is checked for shape only (MV35). **Phase 1 behaviour, amended by MV95 (2026-11-29):** in phase 1 no screen edited the rules, so the refusal said they were changed through the API. The console now edits them (MV85): it moves or removes a WhatsApp message with its button (MV90), so that refusal arises only where the rules are not sent (the editor hidden: the flag off or no link, MV93) or from another client; it names each blocking rule (its name and id) and says where the console changes it. **Accepted race** (as AS19 R3 for the script): the check reads the stored campaign before the PATCH's write takes the row's lock, so two PATCHes at once, one taking away a code and one adding a rule on it, can each pass against the old row and leave a rule naming a code the list no longer has. Such a rule never fires (`ruleFires` matches codes against the call's), and the next save that sends the list or the rules is refused until it is fixed |

## 7. The run log and outbox

`agency_action_runs` (`0080_agency_action_runs.sql`) holds one row per time a rule fired: for one call
(`attempt_id`) or one transition of the campaign (`transition_at`). It is the run log (what was
asked, rendered, sent, refused) and the outbox the worker sends from.

| Column | |
|---|---|
| `id`, `tenant_id`, `account_id`, `campaign_id` (FK, cascades) | |
| `rule_id`, `rule` | the rule's id and a copy of it as it fired |
| `trigger`, `call_type`, `action_kind` | the rule's, copied; CHECKed against the contract's lists |
| `attempt_id` / `transition_at` | the subject: exactly one is set, by trigger (`ck_agency_action_runs_subject`) |
| `payload` | the action with every variable filled in: exactly what is sent (the domain's `RenderedAutomationAction`, the port's send `action`); `{}` on a skipped run |
| `status` | `pending`, `sending`, `sent`, `delivered`, `read`, `failed`, `skipped`, `cancelled` |
| `reason`, `detail` | the last failure's or skip's code, and a line for people (never a key or a body) |
| `tries`, `next_attempt_at`, `claimed_at` | sends begun (bumped at the claim), when it is next due, the claim's lease |
| `external_id` | MagickVoice's id for what it did |
| `idempotency_key` | `run_<id>`, a generated column, unique because the id is (no index of its own) |
| `sent_at`, `finished_at`, `created_at`, `updated_at` | |

**The enqueue** (`apps/server/src/agency/integrations/action-run-enqueue.ts`), what the hooks call:

```ts
enqueueRunsForAttempt(attemptId: string, opts?: { client?: Queryable }): Promise<ActionRunEnqueueSummary>
enqueueRunsForTransition(
  input: { campaignId: string; status: 'paused' | 'stopped' | 'completed'; transitionAt: Date | string; pauseReason?: string | null },
  opts?: { client?: Queryable },
): Promise<ActionRunEnqueueSummary>
// ActionRunEnqueueSummary = { pending: number; skipped: number; duplicates: number }
```

Each reads the campaign's rules from its row, judges every rule against the event (the domain's
`ruleFires`), renders the action of each that fires (`renderRuleAction`) and inserts one run per
firing rule, in one statement, `ON CONFLICT DO NOTHING` (the attempt's contact and agent are not
read when its campaign has no rules). A call with an outcome code is a `call.dispositioned` event,
one that ended with an unanswered outcome a `call.unanswered` event. With `client`, the runs are
written on the caller's transaction, so a save site that writes the outcome and its runs together has
a true outbox. Each call's run that would be written `pending` is first judged by the safety checks
(MV49–MV55): written `skipped` with their reason, or `pending` due at the contact's calling window's
next opening. The save sites call it through `agency/integrations/outcome-hook.ts` (MV42–MV47); the
campaign's status changes call `enqueueRunsForTransition` through `agency/integrations/transition-hook.ts`
(MV130–MV135).

### Rulings MV30–MV35

| ID | Topic | Rule |
|---|---|---|
| MV30 | Misses and skips | A rule whose trigger or conditions do not hold writes nothing: conditions are a filter, and a row per miss would be a row per call per rule. A rule that fires but cannot be rendered (a variable with no value) is written `skipped` with `variable_unavailable` and the variable named, because a send was asked for and the operator must see why none was made. A stored rule with an unknown action (a hand fix) writes nothing and is logged |
| MV31 | De-dup keys | `uq_agency_action_runs_attempt (rule_id, attempt_id)` and `uq_agency_action_runs_transition (campaign_id, rule_id, transition_at)`, each partial on its subject being set. One run per rule per call, however many times the save site calls (a second outcome on the same call does not fire the rule again); one per rule per transition instant, so the caller passes the transition's own timestamp as the campaign row records it (`paused_at`, `ended_at`, `completed_at`, read from the row, never `new Date()`). The instant is stored truncated to the millisecond (`date_trunc('milliseconds', …)`): the row holds microseconds and a JS `Date` milliseconds, so the row's text and the `Date` read from it are one key |
| MV32 | Idempotency | `idempotency_key` is `'run_' \|\| id`, generated, so it is the same on every try by construction, and the payload is rendered once at the enqueue and never again: a retry, or a re-claim after a crash, sends the same bytes under the same key, and MagickVoice acts once |
| MV33 | Retry campaigns and edits | A retry campaign inherits the rules (`RETRY_INHERITED_CONFIG_KEYS`) and may override them, checked against the catalog it inherits. A PATCH replaces the list at any status and reaches the calls that end from then on; runs already written keep the rule as it fired (`rule`) |
| MV34 | The template section | `automations` (`automation_rules`) is an account-only section, as `numbers` is (CT5, CT15): a rule names the account's MagickVoice connection or automation. An organisation template that sets it is refused (`campaign_template_scope_invalid`). In phase 1 the console had no editor for it. **Amended (2026-11-29, CT24):** with `agency_automations_enabled` on, the template editor shows it on Purpose & buttons after the outcomes, edited with the rule editor (MV85); with the flag off it is not shown, a copy never sets it, and a save of a template that holds it keeps it unchanged |
| MV35 | Codes across the chain | The section is won whole (CT2), but its rules name outcome codes and the outcomes may come from another level. A template's save checks its rules' codes against its own outcomes when it sets them, else checks shape only; the fill-in (`resolveTemplateSections`) leaves out each rule naming a code the filled-in catalog lacks and says so (`automation_codes_missing`, its `rules` the ids), so a create from it is never refused for a rule it did not write. The create path does the same against the body's FINAL outcome list: a create that sends its own outcomes and not the automations keeps only the template's rules those outcomes can fire, the rest left out and named in the same note (`create-fill.ts`, `withFireableTemplateRules`); rules a create sends are its own and are judged as sent |

### Reading the run log

`GET /proxy/agency/campaigns/:id/automation-runs` (`api/routes/proxy-agency-automation-runs.routes.ts`),
served from SQL by `ActionRunLogRepository` (`db/repositories/agency/action-run-log.repository.ts`), each
row built by `toAutomationRunRow` (`agency/integrations/automation-run-log.ts`). Newest first on the call
log's keyset (`created_at DESC, id DESC`, the cursor's microsecond timestamp): a campaign's page walks
`idx_agency_action_runs_campaign` backwards, one call's (`attempt_id`) walks
`idx_agency_action_runs_attempt_created` (`0081_agency_action_runs_attempt_index.sql`). The page is cut
first and only its rows are joined to their call and roster contact.

The console: the campaign's **Automations** tab (`/agency/campaigns/:id/automations`, the bar's Data group
after Call log) and **Automations after this call** on an attempt's Call page
(`/agency/campaigns/:id/attempts/:attemptId`).

### Rulings MV56–MV63 (run log)

| ID | Topic | Rule |
|---|---|---|
| MV56 | Floor and scope | The campaign Call log's: `agency.supervise` (account admin and up; an agent, a viewer and an operator are refused 403), the account scope (`400 account_scope_required`), the dialer flag (`403 feature_disabled`, the internal handlers' body), then the campaign must be the request's tenant's and account's (`404 campaign_not_found` otherwise, a malformed id included, the same body as a campaign that does not exist). The read names the campaign, the tenant and the account in its WHERE, so a run row stamped with another tenant or account is never served even under this campaign. `Cache-Control: no-store`: the rows name customers |
| MV57 | The flag | Readable whatever `agency_automations_enabled` says. A run exists only if the flag was on when it was written; switching the flag off cancels what has not gone (MV39) and must not hide what was sent, which an admin needs to see to answer a customer or to decide whether to switch it back on. As MV19 keeps the link readable. The page says, with the flag off, that nothing new is sent |
| MV58 | The row and the query | Each row: `id`, `rule_id`, `rule_name` (the run's copy of the rule, so a renamed or deleted rule still reads as it fired), `trigger`, `action_kind`, `call_type`, `status`, `reason`, `detail`, `tries`, `next_attempt_at`, `sent_at`, `finished_at`, `created_at`, `external_id`, `attempt_id` or `transition_at`, `contact` (MV60), and for a WhatsApp action `whatsapp {template_name, language, connection_id}` (from the rendered payload, else from the rule on a skipped run, whose payload is `{}`), for an automation `automation {automation_id}`. The query: `status` (one or more, repeated or comma-separated), `rule_id`, `from` / `to` (inclusive, on `created_at`, the call log's convention), `attempt_id`, `cursor`, `limit` (50 by default, at most 500). An unknown key, an unknown status, a malformed rule id, call id, date, cursor or an inverted range is a 400 naming the param, never an empty list |
| MV59 | What never leaves | Never the rendered `payload` (its variables are the customer's roster fields, the agent's name and the number), never the rule's conditions or variable map (they name roster columns), never the `idempotency_key`. Structural, not a filter: the SELECT picks the action's four names out of the JSON by key and never selects `payload`, `rule` or the key whole, and the wire row is built field by field, so a key added to either JSON, or a column added to the read, cannot reach the console by being forgotten. The idempotency key is `run_` and the run's id, which the row carries, so support can name it to MagickVoice without the route sending it. **`detail` is sent only for a reason whose line the server writes itself** (`AGENCY_ACTION_RUN_DETAIL_REASONS`: the skips, `tries_exhausted`, `automations_disabled`, the three link reasons), cut to 300 characters (`AGENCY_ACTION_RUN_DETAIL_MAX`); never for `internal_error`, `unexpected_error` or a transport code, whose detail is a thrown error's message (a pg or Node error, MagickVoice's text), nor for a reason this build does not know (an allow-list, so a new reason sends none until it is listed) |
| MV60 | The customer | The call's roster contact, named by the station card's rule (`matchName`, AS19 S1), and its number exactly as the campaign Call log sends it to the same reader: in full. The route's floor is the Call log's (`agency.supervise`), and the Call log shows supervisors the number in full (AS9 hides numbers from agents; CL32 masks on the agent's My calls, a route agents read). No agent reads this route, so it masks nothing; if the Call log ever hides numbers from a supervisor, this follows it. A campaign trigger's run has no contact; a run whose call or contact is gone (the run log outlives the call's purge) has `contact: null`, shown as "Call no longer kept" |
| MV61 | A call's runs | Read per call, by the `attempt_id` filter, on the attempt's Call page: the Call log's list read is unchanged (no join, no subquery, no summary column), so it pays nothing for the automations. 0080's indexes did not serve one call (`uq_agency_action_runs_attempt` leads with `rule_id`: Postgres 16 walks the whole index for an `attempt_id` alone), so `0081` adds `idx_agency_action_runs_attempt_created (attempt_id, created_at DESC, id DESC) WHERE attempt_id IS NOT NULL`. Measured on 200,000 runs over 20 campaigns: without it the read touched 1,224 buffers (the whole unique index), with it 4. A campaign's first page of 50 reads 11 buffers off its index (an incremental sort on the id tie-break). **Known cost:** a status or rule filter is a filter on that walk, not an index range, so on a big campaign a page of a rare status (Failed among a million Sent) walks every run newer than the page's last. Not indexed now; if it bites, `(campaign_id, status, created_at DESC, id DESC)` makes a status page one range |
| MV62 | The console | The Automations tab sits in the bar's Data group after Call log, shown with `agency_automations_enabled` on, or with it off on a campaign that has runs (one one-row read of the run log, shared by every campaign screen for 30 s; never below `agency.supervise`); search offers it with the flag on. Statuses in plain words, each a chip with its word and an icon, never colour alone: Waiting (`pending`), Sending, Sent, Delivered, Read, Failed, Skipped, Cancelled. The reason line is **always the page's own words for the run's `reason`** (`AUTOMATION_RUN_REASON_WORDS`, keyed on the contract's closed list `AGENCY_ACTION_RUN_REASONS`: the server's own reasons `AGENCY_ACTION_RUN_SERVER_REASONS` and MagickVoice's error codes; a reason added there without words does not compile, and the server's test fails on a reason its writers spell that the list lacks), and for a run waiting for a try, that it will be tried again and when ("It will be tried again at 20 Nov, 3:00 PM." whenever a `pending` run has a `next_attempt_at`, its first try included: a run deferred at the enqueue for the calling hours or the pace has `tries` 0 and its time set); a reason this build has no words for reads "Something went wrong. It will be tried again." or, once final, "Something went wrong and it was not sent." The server's `detail` is never that line: where the server sends one (MV59) it is a muted "Details: …" line under it. Time as "20 Nov, 3:00 PM". Filters for status and rule (the campaign's rules, then any its runs name that it no longer has); Show more on the cursor; "Nothing has been sent yet", or "Nothing matches those filters" with Clear. A call's Call page lists its runs (no customer column: the page names them) under the same rule, and shows nothing for a call with none |
| MV63 | Retention | The log shows what the retention purge (MV39) has left: a finished run past its window is gone from it, as from the table. Nothing here keeps a run longer |

## 8. The worker

`apps/server/src/agency/integrations/action-run-worker.ts`, started by `bootstrap/agency.ts` in the
primary process only (once per deployment), as the other sweeps are, and stopped with them. Every 5 s
a pass claims at most 25 due runs and sends them one by one through the `IntegrationTransport` port
(`integration-transport.ts`). The schedule and the failure classes are pure
(`action-run-backoff.ts`).

**Injection points.** `index.ts` calls `configureAutomationWorker(defaultAutomationWorkerDeps())`
(`agency/integrations/index.ts`) before `startAgency`, so the worker runs on the process that runs
`startAgency` (the primary, or the one process); unset (tests), it is not started:

| Dependency | Wired to |
|---|---|
| `transport: IntegrationTransport` | the configured adapter (`AGENCY_MAGICKVOICE_TRANSPORT`): the fake in tests; the fetch transport in production and the e2e stack (`sendMessage`, `getMessage`, MV68–MV74; the e2e simulator answers the v1 messaging routes too, `docs/e2e.md` §2) |
| `resolveApiKey(tenantId, accountId): Promise<OpenedIntegrationKey>` | the account's live link, its key unsealed (`openKey`): `{ kind: 'key', apiKey }`, or why there is none, `not_linked`, `link_failed` or `key_unreadable` (MV41) |
| `isEnabled(tenantId, accountId): Promise<boolean>` | the `agency_automations_enabled` flag for the run's tenant and account (the flag has an account scope; `gate.ts`, the read the outcome-save hook makes too) |
| `safety: ActionRunSendSafety` | the safety checks just before each send (`action-run-send-safety.ts`, MV49–MV55): required, so no worker sends without them |
| `eventsFlowing(tenantId, accountId): Promise<boolean>` | whether the account's link's events sweep is finishing passes (`AgencyIntegrationLinkRepository.eventsFlowing`, MV125): a message's first status look, and the status check's schedule, are the thinned fallback's while it is (MV126). Absent (tests): the full schedule |

Metrics (`packages/observability/src/metrics/agency.ts`, bounded labels only):
`agency_action_runs_enqueued_total{trigger,result}` (`pending`, `skipped`, `duplicate`),
`agency_action_runs_claimed_total`, `agency_action_runs_sent_total{action}`,
`agency_action_runs_failed_total{action,reason}`, `agency_action_runs_retried_total{action,reason}`,
`agency_action_runs_cancelled_total{reason}` (`automations_disabled`, `campaign_stopped`, `unclear_send_after_stop`, MV98),
`agency_action_runs_skipped_total{stage,reason}` and `agency_action_runs_deferred_total{stage,reason}`
(the safety checks' verdicts, `stage` `enqueue` or `send`, `reason` the run's),
`agency_action_run_hook_failures_total{site}` (an enqueue rolled back to its savepoint: `disposition`,
`dnc_mark`, `lapsed_wrapup`, `unanswered`, and the campaign transitions' `campaign_paused`,
`campaign_stopped`, `campaign_completed`, MV130) and the histogram
`agency_action_run_claim_lag_seconds` (due to claimed). The failure class `reason` is
`client_error`, `rate_limited`, `server_error`, `network`, `timeout`, `unexpected`, `not_linked`,
`link_failed`, `key_unreadable`, `tries_exhausted`, `conflict`, `internal`, `dnc_unavailable`,
`insufficient_credits` (MV76). The status check's: `agency_action_run_status_checks_total{result}` and
`agency_action_runs_status_moved_total{status}` (MV74; `cancelled` added for a started automation, MV127).
The events sweep's: `agency_integration_event_sweeps_total{result}` and
`agency_integration_events_polled_total{type,result}` (MV124). No alert rule or panel yet.

**The send (phase 2).** A WhatsApp run's payload (rendered once at the enqueue) becomes
`sendMessage`'s request with the run's `run_<id>` as its `Idempotency-Key` (`messageRequestOf`); the
port is one try (the SDK client is built with `maxRetries: 0`, §9). Accepted: `markSent` with
MagickVoice's id, the request id, its status and the first status check due (MV70). A failure: its
request id, code and `retryable` on the run (MV69); a 422's reason final (MV68); a 402 tried again
under the same key (MV76). A `run_automation` run was skipped in phase 2 (MV75); it is started for real from phase 3 (MV117). The status check follows what
MagickVoice accepted (MV70–MV74).

### Rulings MV36–MV41

| ID | Topic | Rule |
|---|---|---|
| MV36 | The claim | `WITH picked AS MATERIALIZED (… FOR UPDATE SKIP LOCKED LIMIT n)` over the due `pending` runs and the `sending` runs whose lease (2 min) has lapsed, oldest due first; the claim sets `sending`, `claimed_at` and bumps `tries`. Every later write is fenced on that `tries` (`WHERE status = 'sending' AND tries = $n`), so a pass that stalled past its lease and was re-claimed writes nothing. Two workers, or a second process by mistake, take disjoint rows. The lease is renewed (fenced) right before each send, so it covers that send, not the batch before it; a run claimed again meanwhile is not sent. Each send has a deadline (15 s, `sendTimeoutMs`), after which it is a retryable `timeout`. When the gate, the key or a write throws, the run is put back to `pending` after the backoff (class `internal`, reason `internal_error`), never left to its lease; a gate or key read that failed is asked again for the next run rather than answered from the pass's cache. `stop()` waits at most 10 s (`stopWaitMs`) for the pass in flight; a run it leaves `sending` lapses to its lease **Amended (2026-11-29, simplify):** a pass reads its batch's safety facts once (one facts read, one DNC read per scope with all its numbers, the pace's read per account) and sends the accounts side by side, each account's runs one after another in their claimed order; the status check runs its accounts the same way |
| MV37 | Backoff | At most 6 sends (the worker's `maxTries`). After a retryable failure of send 1–5 the next waits 1, 3, 7, 15 or 30 minutes, ±20% at random (the sixth send about 56 minutes after the first); a worker given more sends waits 30 minutes after each later one, and one given fewer stops at its last. A `Retry-After` is honoured when longer, up to an hour: it is MagickVoice's whole window, waited out between two sends, never inside one. A run re-claimed past its last send (its sender died mid-send) is `failed` without a send **Amended (2026-11-29, review):** that run is `failed` with `tries_exhausted` always, never the reason an earlier try left on it (a deferral's `outside_calling_hours` or `pace_limited`, a `timeout`), with the line "Its last send (6) did not finish, so it may or may not have gone through; it is not sent again" (`triesExhaustedDetail`). Only a lapsed lease gets a run there: a deferral gives its try back (MV52), and the last try's failure is `failed` by the backoff |
| MV38 | What is final | The port's own `retryable` is the base, as the SDK marks it (network errors, timeouts, 409 `conflict`, 429 and 5xx try again; other 4xx are final: the request itself is wrong). Two codes are decided whatever the flag says: a 409 `conflict` tries again with the backoff (the same idempotent request is still in flight at MagickVoice), and `idempotency_key_reused` is final. An error that is not the port's tries again. The metric's class is by the status, else the code. The last try's failure is `failed` with its code as the reason |
| MV39 | Gate, key, statuses, retention | The tenant's automations off when a run comes up: `cancelled` (`automations_disabled`), never held, so switching them off stops the sends rather than queueing a backlog of stale messages for when they come back. No live link: `failed` (`integration_not_linked`); a link that exists but cannot be used is MV41's. Accepted: `sent`, with MagickVoice's id. `delivered` and `read` come from the status check in phase 2 (MV70–MV74), from MagickVoice's events in phase 3. **Amended (2026-11-30, MV112, MV115, MV116):** MagickVoice's signed events move a message's run as the status check does (one SQL rule), and a started automation's run is `delivered` ("Completed"), `failed` or `cancelled` by its `automation_run.finished`; the retention purge's finished statuses are unchanged, and it also deletes the receiver's de-dup rows past 30 days (MV114). **Retention:** the daily retention purge (`maintenance/retention-purge.ts`, `actionRunRetentionDays`) deletes runs that finished (sent, delivered, read, failed, skipped, cancelled) more than the smaller of `AGENCY_ACTION_RUN_RETENTION_DAYS` (default 90) and the call-data window `AGENCY_RETENTION_DAYS` (when set) days ago, in batches on `idx_agency_action_runs_finished`: a run's payload is the message as sent, the customer's number and roster fields, which must not outlive the call. With the call-data window unset, the run log's own window alone. A run still pending or sending is never deleted |
| MV40 | Rules and the flag | Phase 1 keeps `automation_rules` (and the template's `automations` section) writable with `agency_automations_enabled` off: nothing fires while it is off (no hook enqueues in phase 1, phase 2's hooks are gated on the flag, and the worker cancels any run that comes up with it off, MV39). Writable so that templates and campaigns can be prepared before the switch is turned on for a tenant, and so that turning it off never makes a campaign's settings PATCH refuse a body it accepted the day before. The template section is not in `AGENCY_CAMPAIGN_TEMPLATE_FLAG_GATED_SECTIONS` either. **Phase 2 (2026-11-29, MV93, MV94):** the rule editor shows the template's section, and the rules on campaign Settings and New campaign, only with the flag on (and, to edit them, a link); hidden, the console neither checks nor sends the rules, so the stored list stands and the server's MV40 still holds for any other client |
| MV41 | A link that cannot be used | `openKey` answers the key or one of three reasons, and the worker treats each as what it is. **No live link** (`not_linked`: never connected, or disconnected): `failed` at once, `integration_not_linked` ("this account is not connected to MagickVoice"); a new link is a new decision, and runs written before it are not sent on it. **A link whose last check failed** (`link_failed`: status `failed`, as after a re-check refused for `insufficient_credits`, `capability_disabled`, `permission_denied`, a revoked key or a mismatch): not the run's fault and fixable in minutes (an admin fixes MagickVoice, then re-checks in Settings › Integrations), so the run goes back to `pending` with the backoff (MV37; class `link_failed`, reason `integration_link_failed`, its line saying to fix MagickVoice and re-check), and is sent once the link is `connected` again; when its tries run out it is `failed` with `integration_link_failed`. **A key that will not open here** (`key_unreadable`: no keyring, or the key sealed under a master key the keyring no longer holds, MV5): an operator's fix (restore the keyring, `agy-credential-keyring-missing-keys`), so it too is tried again with the backoff (class `key_unreadable`, reason `integration_key_unreadable`) and ends `failed` with that reason when its tries run out; once a re-check has marked such a link `failed` (`key_unreadable`, MV10) its runs are `link_failed`, tried again the same way. Each of these tries counts towards the six though nothing is sent (a claim is a try, MV36), so a link left broken ends its runs about an hour after they were due, as a send that keeps failing does |

## 9. What phase 2 adds

Done in phase 1, so not phase 2's: the wiring of section 8's injections (the configured
transport, the link's key, the flag per tenant and account) and the flag itself; the rules and the
flag (MV40); retention (MV39).

- **The hooks (built, MV42–MV48).** `enqueueRunsForAttempt` at every campaign outcome-save site, in
  the outcome's own transaction, gated on `agency_automations_enabled`: a person's outcome (the
  agent's, a supervisor's on their behalf, one saved with a DNC mark), the reaper's
  `no_disposition` close, and the settle of an unanswered call after its automatic outcome is
  stamped (`agency/integrations/outcome-hook.ts`). Stop cancels the campaign's waiting runs.
  `enqueueRunsForTransition` was not called in phase 2: the campaign triggers are phase 3's, built
  (MV130–MV135, below).
- **The safety checks (built, MV49–MV55).** Do Not Call, a suppress outcome, quiet hours, the
  per-contact cap and the pace per linked account, at the enqueue and again just before each send
  (`agency/integrations/action-run-safety.ts`, one definition for both).
- **The send, the catalogue and the status check (built, MV64–MV80).** The v1 messages API
  through the port, the variable catalogue, the status check and the rule editor's reads, above.
- **The SDK swap (a one-file follow-up).** `@magickvoice/sdk` is not published: the npm org and
  its token have not been supplied. So the fetch adapter mirrors the SDK's surface (0.3's names, the
  messages of 0.2 and phase 3's automations and events) and its error
  codes exactly (each operation, the envelope read rule by rule, the key cut from error bodies,
  `Retry-After`, the request ids, the 64 KiB cap, the timeout, no redirects, a 422's `details`), and
  the swap stays a change to `magickvoice-fetch-transport.ts` and nowhere else, once the package can
  be installed: the port's surface, its error codes and `createMagickVoiceFetchTransport`'s signature
  are unchanged by it. The client is constructed with `maxRetries: 0`: the worker owns retries
  (MV37), and the SDK's own retries would multiply the worker's six sends. MagickVoice's
  `Retry-After` is the whole window to wait before the next send, so it reaches the worker as the
  error's `retryAfter` (`retryAfterSeconds` on the port), never as a wait inside one call;
  `sendMessage` passes the run's `idempotency_key` as the SDK's `idempotencyKey`. The SDK's unknown
  error code (kept raw) maps to `unexpected_response` with the same `retryable` (MV16's one
  difference); its `details` give `validationReason` and `variables` as the adapter reads them.
  **Amended (2026-11-30):** the SDK 0.3 renames `messages.retrieve` to `messages.get`; the port's
  `getMessage` already carries the new name (MV15 amended), so the swap maps it one to one.
- **The rule editor (built, MV85–MV95)** in campaign Settings, New campaign and the template
  editor (MV34, CT24), and the refusal keys (`automation_rules[n]…`) marked on its fields.
- **Reading the run log**: built (§7 "Reading the run log", MV56–MV63): the campaign's Automations tab and a call's runs on its Call page.
- **More call types** (MV21, MV46): the soft phone's tagged calls and inbound calls, each with its own
  enqueue entry point and a new member of `AGENCY_AUTOMATION_CALL_TYPES` and the run log's CHECK.
- **Phase 3**: MagickVoice's delivery events moving runs to `delivered` and `read`; the campaign
  triggers, **built** (MV130–MV135): `enqueueRunsForTransition` on every status change that reaches
  `paused` (a supervisor's Pause, the abandonment guardrail's, the carrier account's), `stopped` (the
  leader's `stopping → stopped`, once) or `completed`, in the change's own transaction
  (`campaign.repository.ts`'s `moveStatus`, through `agency/integrations/transition-hook.ts`), with the
  pause's reason as the `pause_reason` fact; a campaign trigger can only start an automation (MV26),
  and with `run_automation` live their runs are `pending` with the rendered payload and are sent
  (MV135 amended). **Amended (2026-11-30):** the signed events, the link's signing secret and the
  receiver, and `run_automation` started for real, are built (§10, MV105–MV119); the event-led
  fallback for the status check (A2) is a separate track. **Amended again (2026-11-30):** A2 is built
  (§11, MV120–MV129): the events sweep, and the status check as a bounded fallback.

### The save sites

Every write of an attempt's `disposition_code`, `auto_disposition_code` or ended `outcome`, and
whether it enqueues:

| Site | Writes | Hook |
|---|---|---|
| `api/routes/agency/attempts.ts`, `POST /attempts/:id/disposition` (the agent, or a supervisor `on_behalf`) | `recordDisposition` | MV42 |
| `api/routes/agency/attempts.ts`, `POST /attempts/:id/dnc` with `disposition_code` | `recordDisposition` with the mark | MV43 |
| `agency/reaper.ts`, `sweepLapsedWrapups` | `closeLapsedWrapup` (`no_disposition`) | MV44 |
| `agency/dialer/contact-settlement.ts`, the customer's own unanswered branch | `stampAutoDisposition` (after the dialer's `ended` row) | MV45 |
| `wrapup-redial.ts` → `beginWrapupRedial` | the system code `redialed` | none (MV46) |
| `agency-dialer.ts`, the inbound clash (`endSupersededByInbound`) | the system code `inbound_call`, `canceled` | none (MV46) |
| `reaper.ts` (`reapByIds`, `reapNonTerminal`); `pacing-engine.ts` before a dial | `orphaned`; `failed` with no dial placed | none (MV46) |
| `agency-dialer.ts`, `abandonBeforeDial`; the outcome-unknown hold; a redial's own end; the our-fault branch | no dial reached the customer, or the outcome is still owed | none (MV46) |
| `inbound/inbound-disposition.ts` and the inbound lapse close (`inbound-call.repository.ts`); `softphone/softphone-service.ts` and the soft phone's lapse close (`manual-call.repository.ts`) | inbound and soft-phone calls | none (MV46) |

`agency/disposition.ts`, `wrapup-manager.ts` and `dnc-mark.ts` write no outcome: the routes above do.

### Rulings MV42–MV48: the hooks

| ID | Topic | Rule |
|---|---|---|
| MV42 | A person's outcome | `POST /attempts/:id/disposition` enqueues the call's runs on the outcome's transaction, after the guarded write: the plain path, once one statement on the pool, is now `recordDisposition` and the enqueue in one transaction; the suppress path's transaction (the outcome and its DNC entry, DS8) takes the enqueue after the entry. A supervisor saving on an agent's behalf comes through the same route (`on_behalf`), so it is the same hook. A campaign with no rules (the row the route read) skips the hook entirely: no flag read, and the plain path keeps its one statement on the pool; so does every save while the flag is off. The same holds at the DNC route and the reaper (MV44) and the settle (MV45). Only when the write landed (a different code is a 409 and enqueues nothing); a same-code replay enqueues again and writes nothing (MV31) **Amended (2026-11-29, review):** every save site asks one gate, `automationGateFor` (`outcome-hook.ts`): false at once, with no flag read and no transaction, when none of the campaign's rules could fire on the outcome (`rulesMayFire`, the domain's: an enabled rule for campaign calls whose trigger names the code, or the unanswered outcome; conditions left out, so it never says no where a rule would fire); else the flag, failing open (MV47). The disposition route's write is one transaction when it has a DNC entry or the hook, else the guarded write alone on the pool. The lapsed wrap-up sweep reads whether each campaign has rules (not the rules) and the flag once per account per sweep |
| MV43 | The outcome with a DNC mark | `POST /attempts/:id/dnc` with `disposition_code` enqueues on its one transaction (B8), after the `dnc_entries` row, so the enqueue's DNC check reads the mark the same transaction wrote (`dnc_listed`). Only when the outcome was recorded (not when the attempt already held another code); a mark with no outcome enqueues nothing **Amended (2026-11-29, review):** the mark enqueues on every write that asked for an outcome, as the disposition route does on every write: the call's outcome as it stands, whether this request saved it or it was saved before (a different code, which the mark leaves); the de-dup key (MV31) makes a replay write nothing |
| MV44 | The automatic close | The reaper's `no_disposition` close (`closeLapsedWrapup`) and the call's runs are one transaction (`onClosed`), only when a code is stamped: a close that owed nothing writes no outcome. A close that rolls back leaves no run, and the next sweep closes and enqueues again |
| MV45 | An unanswered call | On the settle's customer-allowance branch only, where the automatic outcome is stamped (OD7): the stamp and the runs are one transaction, the runs after the stamp so the `disposition_code` fact reads it, also when the campaign maps no code. The attempt's `ended` row is the dialer's earlier write (`recordEndedAttempt`, made before the routing that decides whether this is the customer's own unanswered outcome is known, and on a dial still in flight before the dial's answer), so it is not in that transaction: a process that dies between the two loses the stamp and the runs alike, as it loses the contact's settlement. Accepted: the failure is towards not messaging, never towards a second message, and the dialer's lifecycle is not reshaped for it. The hook runs only when the campaign the dial was placed with has rules (`cmd.campaign`, refreshed on every settings save): an unanswered call of a campaign with none costs no flag read and no transaction on the dialer's hottest settle path, so a rule saved while a call rings reaches the calls dialled after it. A transaction that fails is logged and the stamp written alone |
| MV46 | Sites with no hook | Each carries a one-line comment citing this ruling. System codes no rule can name (`redialed`, `inbound_call`); outcomes outside the unanswered set (`orphaned`, `canceled`); a `failed` dial that never went out (no customer was rung); the outcome-unknown hold (the carrier may still ring); a wrap-up redial's own end (the conversation's outcome is still owed, and is the one that fires); the our-fault branch. Inbound and soft-phone calls are not a call type yet (MV21): their outcome saves and lapse closes have no hook, and `call_type` on the rule and the run stays so they can be added with their own entry points |
| MV47 | The gate, and a failure | The flag is read before the site's transaction, by the worker's own read (`gate.ts`, `automationsEnabled`). **Fail open:** a read that throws enqueues anyway and is logged: the worker reads the flag again before each send and cancels the run when it is off (MV39), so failing open can never send while the flag is off, and failing closed would lose a customer's message to a flag blip. A flag read never fails the outcome save. **A savepoint:** the enqueue runs between `SAVEPOINT` and `RELEASE`; when it throws, the transaction rolls back to the savepoint, the failure is logged and counted (`agency_action_run_hook_failures_total{site}`), and the outcome commits without its runs. The outcome is the record of what was said to a customer; an automation is never the reason it is refused |
| MV48 | Stop | `transitionStatus` to `stopping`, and again to `stopped` (calls that end while it drains may enqueue), cancels the campaign's waiting call runs in the status change's transaction: `pending`, and `sending` whose lease lapsed (its worker died; no send is in flight, MV36; the send it began may have reached MagickVoice once, and is not made again), never a `sending` run inside its lease. `cancelled`, reason `campaign_stopped`, detail "Campaign stopped", `agency_action_runs_cancelled_total{reason="campaign_stopped"}` by the count. A refused transition cancels nothing. Pausing cancels nothing: a paused campaign resumes, and its customers' messages with it. A campaign trigger's run is left alone (it is about the transition). Not `enqueueRunsForTransition`: the campaign triggers are phase 3's **Amended (2026-11-29, review):** a run whose last send is unclear (`send_unclear`, MV81: a timeout, a reset, a 5xx, an unreadable 2xx, a worker that died mid-send), `pending` or `sending` with its lease lapsed, is not cancelled by the Stop: it may have been delivered, and "cancelled" would then be a wrong record. The worker sends it again under the same key, even with the campaign stopped (the one verdict it overrides, and only for such a run): MagickVoice answers with the original message when it landed, and the run is `sent` with its id. When it had not landed, this is one message after the Stop, accepted as the lesser wrong; the tries stay bounded (MV37), and a Do Not Call or suppress verdict is never overridden **Amended again (2026-11-29, review):** the Stop is passed by the send's judge, not overridden by the worker: `judgeActionRun` skips the campaign-stopped check at the send for a run whose `send_unclear` is set (the subject's `sendUnclear`, from the claimed run in `action-run-send-safety.ts`) and judges every other check as if the campaign were running, and the worker acts on that verdict as on any other. So such a run after the Stop is skipped on Do Not Call, a suppress outcome, the per-contact cap or no calling window, waits for the contact's calling hours and the pace, is put back when the DNC list cannot be read, and is sent only when all of them are clear. A run closed `skipped` or `cancelled` without a resend while its last send is unclear says so in its line: the check's own line, then "An earlier try may already have sent this message." (`closingDetail`; within the wire's 300 characters, on reasons the contract already lists, so no contract change). It is never resent to be sure: a resend to a DNC number is worse than a log that says it may have gone **Amended (2026-11-30):** the pass of the Stop has a time limit: once `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` (default 24) have gone by since the Stop (`stopping_at`), such a run is `cancelled` (`unclear_send_after_stop`) by the judge, the renewal before the send and the worker's sweep, and never sent (MV98) **Amended (2026-11-30, phase 3, MV130, MV134):** "Not `enqueueRunsForTransition`" no longer holds: the same transaction now also enqueues the campaign triggers. Into `stopped` it cancels first and enqueues `campaign.stopped` after, so the Stop's own run never meets the cancel; and the cancel never touches a campaign trigger's run in any case (`attempt_id IS NOT NULL`), so a `campaign.paused` run still waiting when Stop is pressed, and the `campaign.stopped` run itself, go out. Into `stopping` it cancels and enqueues nothing (MV133) |

### Rulings MV49–MV55: the safety checks

| ID | Topic | Rule |
|---|---|---|
| MV49 | Twice, one definition | Every call's run is judged when it is written (the enqueue, before the insert, on the site's transaction) and again just before its send (the worker, after the gate and before the key), by `judgeActionRun` (`action-run-safety.ts`), because hours can pass between the two (a backoff, a deferral) and the customer's state with them. In order, the first that holds decides: the campaign stopped (MV55), a suppress outcome (MV51), Do Not Call (MV50), the per-contact cap (MV53), quiet hours (MV52), the pace (MV54, at the send only). A skip is `skipped` with its reason code (a closed list: `campaign_stopped`, `outcome_suppressed`, `dnc_listed`, `number_unverifiable`, `dnc_unavailable`, `contact_cap_reached`, `no_calling_window`, `call_not_found`) and a line in plain words, its payload `{}` at the enqueue; a deferral is `pending`, due later, and never counts as a try (the worker gives the claim's try back, `defer`). A run whose call's contact row is gone is `call_not_found`. A campaign trigger's run has no customer and meets the pace only. The reason codes are the run log's `reason` (VARCHAR, no CHECK) and the metrics' labels, not a contract list: nothing on the wire reads them yet **Amended (2026-11-29, review):** a run whose last send is unclear passes the campaign-stopped check at the send, and only that check (MV48 amended again) |
| MV50 | Do Not Call | The number the run acts on (a WhatsApp message's `to`, else the contact's), checked as the dial checks it (`DncRegistry.check`, the campaign's account and campaign scopes, a tenant-wide entry included), at the enqueue on the save's transaction (`findSuppressed` with `client`, under its own savepoint: a Postgres error there aborts the transaction, so the read is rolled back to it and the run can still be written `skipped`). Listed: `dnc_listed`, "The number is on the do-not-call list". Not E.164: `number_unverifiable`. **Fails closed:** the list unreadable at the enqueue writes the run `skipped` (`dnc_unavailable`, "The do-not-call list could not be checked, so nothing was sent"); just before the send it puts the run back with the backoff (MV37, a try counted, class `dnc_unavailable`), and it ends `failed` with `dnc_unavailable` after the last try: a blip there has a retry, and no send is ever made on a list that could not be read |
| MV51 | A suppress outcome | The call's outcome (the person's code, else the automatic one) whose catalogue entry has `suppress: true`, read as the automatic outcomes read it (`outcomeSuppresses`, `packages/domain/src/auto-disposition.ts`: the first entry with the code): `outcome_suppressed`, "This outcome is set to suppress the contact". Checked again before the send, so an entry edited to suppress after the run was written holds it too |
| MV52 | Quiet hours | The contact's calling window (`calling-hours.ts`: the contact's zone, else the campaign's default, the campaign's hours and days), judged by the database's `now()`, the clock the claim compares `next_attempt_at` with, so an app clock behind it cannot keep deferring a run the claim already sees as due. Closed: the run is due at the window's next opening (`next_attempt_at`, reason `outside_calling_hours`, "Waiting for the contact's calling hours to open"), at the enqueue as written, before the send as a deferral; not a skip and not a try. A window with no opening at all (no days, an empty window, an unreadable zone): `no_calling_window`, skipped **Amended (2026-11-29, review):** a deferral gives the claim's try back only when the run's last send is not unclear (`send_unclear` false): a lapsed `sending` run reclaimed after a send began, or a retry after a timeout, keeps the try counted, so its tries stay bounded however often it is deferred **Amended again (2026-11-29, review):** the first amendment is withdrawn: a deferral gives the claim's try back for every run, `send_unclear` included (`defer`: `tries = tries - 1`). Keeping it counted made a run whose fifth send timed out and whose sixth claim fell outside the calling hours reach the seventh claim without the sixth send, and fail there with the deferral's reason. The bound it was meant to keep holds without it: only a claim adds a try, a deferral sends nothing, and a claim that is not deferred ends in a send begun, a final status or a retry with the backoff, each keeping its try; a worker that dies mid-send leaves its claim's try counted, and the claim that takes the lapsed lease adds another, so a crash loop still ends at MV37's last try. Nothing bounds how long a run may keep being deferred (no age cap or expiry on a pending run): each deferral moves it to a time that comes (the window's next opening, the pace's next slot), the Stop cancels a waiting run that is not unclear (MV48), and automations off cancel it (MV39) |
| MV53 | The per-contact cap | A WhatsApp run only: at most `AGENCY_AUTOMATION_CONTACT_CAP` (default 1) messages of one template to one number per linked account in `AGENCY_AUTOMATION_CONTACT_CAP_HOURS` (default 24). "Contact" is the customer's number within the account, not a roster row: one person on two campaigns, or uploaded twice, is still one person to WhatsApp, and the stricter reading sends less. At the enqueue every run that may still be sent counts (pending, sending) with those sent (by `sent_at`, else `created_at`), and two rules of one call that name one template count each other; before the send what MagickVoice accepted in the window counts, and so does every `sending` run ahead of this one in the claim's order, whatever its age (a send MagickVoice accepted whose `markSent` never landed stays `sending`); a pending run never counts there, so two pending runs never block each other and the second of them is skipped once the first is sent. Over: `contact_cap_reached`, "Already sent this template to this contact in the last 24 hours" (the window as configured). `idx_agency_action_runs_contact_cap` (0082) |
| MV54 | The pace | Before each send, at most `AGENCY_AUTOMATION_SENDS_PER_MINUTE` (default 20) sends per linked account (tenant and account) in any minute, counted from `sent_at` (`idx_agency_action_runs_pace`, 0082). Over: the run is due when the oldest of those sends is a minute old (`pace_limited`, "Waiting to keep this account's steady sending pace"), never skipped and not a try. **The claim keeps the pace too:** it leaves unclaimed every run of an account whose sends in the last minute already reach the pace (`ACTION_RUN_CLAIM_SQL`'s `paced`, read on `idx_agency_action_runs_finished`: a sent run's `finished_at` is its `sent_at`), so one saturated account's backlog never takes the batch's slots from the others' due runs, and is not claimed, deferred and written back every pass. Measured on 550,000 runs with a 50,000-run overdue backlog on one paced account: the claim reads 28 index rows for `paced` and answers the other account's runs in about 28 ms. The check before each send stays the backstop for the sends a pass makes after its claim. The enqueue sends nothing, so it keeps no pace: the brief asked for the check at both stages, and at the enqueue there is nothing for it to hold **Amended (2026-11-29, simplify):** the claim takes at most each account's room, the pace less its sends in the last minute, per account as the status check's claim is (a LATERAL per account with work due), with one definition of a send in the last minute (`sent_at` under a minute old) for the claim and the pace's read. A run past the room is simply not claimed (no `pace_limited` written back). The check before each send stays as a backstop for a second claimer (another process claiming at the same moment): the pace's read is made once per account per pass and the pass's own sends counted on **Amended (2026-11-29, review):** a pace deferral gives the try back for every run, one whose last send is unclear included (MV52 amended again) |
| MV55 | The campaign stopped | A call saved after Stop (the campaign `stopping` or `stopped`) writes its run `skipped` (`campaign_stopped`, "Campaign stopped"); a run that comes up for its send after Stop is `cancelled` with the same reason, closing the race between an enqueue and the Stop's own cancel (MV48) |


### The campaign triggers' sites

Every write of a campaign's `status`, and whether it enqueues:

| Site | Change | Hook |
|---|---|---|
| `api/routes/agency-campaigns/lifecycle.ts`, `POST /:id/pause` | `transitionStatus` `running → paused`, `pause_reason` `supervisor` | `campaign.paused` (MV130) |
| `agency/abandonment-guardrail.ts` | `pauseForAbandonment`, `abandonment_ceiling` | `campaign.paused` (MV130) |
| `agency/carrier-account-pause.ts` (the carrier refusing the credential, the credential no longer active, the refusal breaker) | `pauseForCarrierAccount`, `carrier_auth`, `carrier_account_unavailable`, `carrier_refusing_calls` | `campaign.paused` (MV130) |
| `agency/pacing-engine.ts`, `maybeFinalize` | `transitionStatus` `stopping → stopped` | `campaign.stopped` (MV130, MV133) |
| `agency/pacing-engine.ts`, `maybeFinalize` | `transitionStatus` `running → completed` | `campaign.completed` (MV130) |
| `lifecycle.ts`, `POST /:id/stop` | `transitionStatus` `running`/`paused` `→ stopping` | none: the Stop's cancel only (MV48, MV133) |
| `lifecycle.ts`, `POST /:id/start`, `POST /:id/resume` | `→ running` | none: no trigger (MV22, MV133) |

All three repository methods go through one private `moveStatus` in `campaign.repository.ts`, so a
new status change written there gets the cancel and the hook by construction. A retry campaign is
created `draft` (no transition); an archive does not move the status.

### Rulings MV130–MV135: the campaign triggers (phase 3)

| ID | Topic | Rule |
|---|---|---|
| MV130 | The hooks | Every status change that reaches `paused`, `stopped` or `completed` enqueues the campaign's rules on that trigger (`enqueueRunsForTransition`) on the change's own transaction, after the guarded UPDATE landed and after the Stop's cancel (MV48), under a savepoint (`transition-hook.ts`, `enqueueTransitionRuns`): the runs commit if and only if the change does, and an enqueue that throws rolls back to the savepoint, is logged and counted (`agency_action_run_hook_failures_total{site}`, `campaign_paused`, `campaign_stopped`, `campaign_completed`: one site per trigger, a bounded label), and the change commits without its runs. A supervisor's Pause or Stop, the guardrail's pause, the leader's completion is never refused for an automation (MV47's reasoning). **The gate, as the outcome hooks' (MV42 amended, MV47):** before the transaction, one read of the campaign's rules (by id), and when no enabled rule is `campaign.<status>` (`rulesMayFireOnTransition`, the domain's: the trigger test of `ruleFires` only, so it never says no where a rule would fire) nothing more: no flag read, and the change is the one statement on the pool it always was (a Stop keeps its transaction for the cancel). Else the `agency_automations_enabled` flag for the campaign's tenant and account, failing open (`readAutomationGate`); off, no hook. The rules' read failing opens too: the hook runs, the enqueue reads the rules again on the transaction, and neither read ever refuses the change. A refused change (zero rows: the wrong status, archived, a lost race with the leader) enqueues nothing. **Accepted race** (as MV42's): a rule saved between the gate's read and the change is not seen by the gate; the enqueue itself reads the rules again on the transaction, so the gate can only miss a rule saved in that instant, never fire one that is gone **Amended (2026-11-30, review):** the hook's module is loaded lazily, and a load that fails (or a gate that throws, though it fails open itself) is caught as an enqueue's failure is: logged, counted on `agency_action_run_hook_failures_total{site}` with the transition's site, and the change goes ahead without its runs, on the gate's happy path and its fail-open path alike. A supervisor's Pause never answers 500, the leader's `maybeFinalize` never throws, and the guardrail's and the carrier account's safety pauses always land |
| MV131 | The instant, and the de-dup | A run is keyed on the transition's own instant as the row the change just wrote holds it (`RETURNING *`): `paused_at` for a pause, `ended_at` for a stop or a completion (MV31's key `(campaign_id, rule_id, transition_at)`, truncated to the millisecond), never a clock read by the hook. So the same transition enqueued again (by its `Date` or by its text) is a duplicate and writes nothing, and a second pause after a resume is another instant (every pause stamps `paused_at` anew; the resume clears it), so pause → resume → pause is two runs. A retried change is refused by its own guard (`running → paused` on a paused campaign matches no row), so it enqueues nothing. A row with no instant (never, for a change the same statement stamps) writes nothing and is counted as a hook failure. The supervisor's pause stamps `paused_at` from the app's clock and the automatic pauses from `now()` (unchanged): either way the key is what the row holds |
| MV132 | The pause's reason | A new fact, `pause_reason` (additive to `AGENCY_AUTOMATION_FACTS`, a campaign fact), valued with the campaign row's own code as the pause wrote it, a closed list in the contract (`AGENCY_AUTOMATION_PAUSE_REASONS`: `supervisor`, `abandonment_ceiling`, `carrier_auth`, `carrier_account_unavailable`, `carrier_refusing_calls`; held both ways to the row's reasons, `CARRIER_ACCOUNT_PAUSE_REASONS` included, by a type-level guard), the code and never words: it is data for a MagickVoice automation to branch on, and wire codes are never respelled. On `campaign.paused` only (`AGENCY_AUTOMATION_PAUSED_FACTS`, `factAllowedOn`, `isPausedFact`): a rule on any other trigger naming it is refused at the save, keyed on the variable's `fact` ("'pause_reason' is a pause's: use it on a campaign.paused rule"), rather than skipped on every stop. In the variable catalogue as `campaign.pause_reason`, "Why the campaign was paused", its triggers `campaign.paused`; the console's editor offers no campaign trigger (MV86), so no screen changes, and the mobile app reads none of this (the contract file is not in the literal extract). Rendered at the enqueue into the run's payload like any fact (MV32); a pause with no reason (none today: the column's CHECK, and every pause writes one) is `variable_unavailable` |
| MV133 | Which change fires `campaign.stopped` | `stopping → stopped`, once: the leader writes it when the campaign's live calls have drained, the one writer of that change, and `ended_at` is stamped there. Not the Stop press (`→ stopping`): that is a drain, not an end (it stamps no `ended_at`), calls may still end and fire their own rules for minutes after it, and the `transition` fact names the status reached, `stopped`. So a rule on `campaign.stopped` runs when nothing more will be dialled, and runs once: `stopped` is absorbing. Into `running` (start, resume) fires nothing: there is no such trigger (MV22). Each site with no hook says so in a comment citing this ruling |
| MV134 | Stop and the campaign's own run | The Stop's cancel (MV48) is a call run's only: `cancelWaitingRunsForCampaign` names `attempt_id IS NOT NULL`, so it never cancels a campaign trigger's run, neither a `campaign.paused` run still waiting when Stop is pressed nor the `campaign.stopped` run (written after the cancel in the same transaction, MV130). The send's judge runs its customer checks for a run with a call only (`isCall` from the run's `attempt_id`, MV49), the campaign-stopped check (MV55) among them, so a stopped or completed campaign's own run is neither skipped at the enqueue nor cancelled at the send, and meets the pace only. No code changed for this: it held, and it is now pinned (the cancel and the send's judgement on real Postgres, the judge per status in unit) |
| MV135 | Cost and what goes out | One primary-key read of the campaign's rules per change to `paused`, `stopped` or `completed` (rare: a person's action, the guardrail, a carrier failure, the end of a list; never per tick), the flag only with a rule. The hook's module is loaded lazily by the repository, only when a rule may fire (it reads the repository's barrel back; a campaign with no rules, every mocked-pool test of these statements, never loads it). **Until `run_automation` goes live (MV75):** a campaign trigger can only start an automation (MV26), so every run these hooks write is `skipped` (`automations_not_available`, payload `{}`): the run log shows that the rule fired and why nothing was sent; once the action is live they are `pending` with the rendered payload, and the worker sends them **Amended (2026-11-30, MV117):** `run_automation` is live: these runs are written `pending` with the rendered payload and its `data` (on a pause with its `pause_reason`), and the worker starts the automation; only the runs written before stay `skipped` |

### Rulings MV64–MV67: the variable catalogue and its rendering

The catalogue (`AGENCY_AUTOMATION_VARIABLE_CATALOGUE`, the contract) and where each value lives:

| Catalogue key | The model's source (MV27) | Read from | Written as |
|---|---|---|---|
| `contact.*` | `contact_field` (the column named) | the contact's roster row (`agency_contacts.context`) | as the roster holds it, trimmed |
| `call.disposition` | fact `disposition_code` | the attempt's `disposition_code`, else `auto_disposition_code` | the code |
| `call.disposition_label` | fact `disposition_label` (new) | the campaign catalogue's label for that code (`outcomeLabel`, its first entry) | the label |
| `call.notes` | fact `notes` (new) | the attempt's `notes` | trimmed |
| `call.talk_seconds` | fact `talk_seconds` | the attempt's `talk_seconds`, else the leg's length | whole seconds |
| `call.callback_at` | fact `callback_at` (new) | the attempt's `callback_at` | "20 Nov, 3:00 PM" in the customer's zone |
| `call.promise_date` | fact `promise_date` (new) | the attempt's `promise_date` (PT1) | "20 Nov" |
| `call.promise_amount` | fact `promise_amount` (new) | the attempt's `promise_amount` (PT5) | "1,25,000", no ₹ |
| `call.ended_at` | fact `ended_at` (new) | the attempt's `ended_at` | "20 Nov, 3:00 PM" in the customer's zone |
| `agent.name` | fact `agent_name` | the session's agent | display name, else email |
| `campaign.name` | fact `campaign_name` | the campaign | its name |
| `campaign.pause_reason` | fact `pause_reason` (MV132) | the campaign row's `pause_reason`, as the pause wrote it | the code (`supervisor`, `abandonment_ceiling`, ...) |

| ID | Topic | Rule |
|---|---|---|
| MV64 | One model, a catalogue over it | The editor's variable catalogue maps onto the existing sources (MV27) rather than a parallel model: a roster column is `contact_field`, everything else a `fact`, six facts added to `AGENCY_AUTOMATION_FACTS` additively (`disposition_label`, `notes`, `callback_at`, `promise_date`, `promise_amount`, `ended_at`), so every stored rule keeps its meaning. The catalogue is data in the contract and is served with each entry's triggers (`automationVariableCatalogue`, the domain), so the console builds the map from the server's own list (MV79). **The house style, server-side:** no existing formatter writes "20 Nov, 3:00 PM" outside the console, so the domain's leaf `automation-values.ts` writes it from the zone clock's parts (not `Intl`'s `en-IN`, which says "3:00 pm" and could change with the server's ICU data): a day "20 Nov", an instant "20 Nov, 3:00 PM" in the contact's zone, else the campaign's, else UTC (PT4's order), an amount grouped as the console groups it with no currency symbol (PT5). Rendered once at the enqueue, so a retry sends the same text (MV32) |
| MV65 | Facts per trigger | `notes`, `callback_at`, `promise_date` and `promise_amount` are an outcome's (`AGENCY_AUTOMATION_DISPOSITIONED_FACTS`): a `call.unanswered` rule naming one is refused at the save, keyed on the variable's `fact`, rather than skipped on every call. Every call fact stays refused on a campaign trigger, `transition` on a call trigger (MV27). One rule, `factAllowedOn` (the domain), read by the save's schema and the catalogue's `triggers`. A `call.dispositioned` run whose call carries none of them (the automatic `no_disposition` close has no notes) is skipped `variable_unavailable`, as any empty value is |
| MV66 | No recording link | `call.recording_url` is not in the catalogue. A WhatsApp message lives on the customer's phone indefinitely and the run is rendered when the rule fires, possibly hours before it is sent; the product has no link that is safe to put there. A recording of a call on the service's own VoiceLink account is the carrier's permanent raw URL (`isDirectRecordingProvider`, handed out unsigned); every other recording's link is signed for an hour against an unauthenticated playback route whose one gated minter is the campaign route (`webrtc-recordings.routes.ts`), and a second, long-lived minter would weaken that route's whole argument. Adding it needs a decision: an expiring, per-message link and its own playback surface |
| MV67 | Names and values | A variable's name is a template parameter's `variable` key as MagickVoice lists it: the body's placeholder (`1`, `customer_name`), `header.<key>`, `button.<index>.<key>`. MV28's `[A-Za-z0-9_]{1,64}` did not accept the dotted forms, so it is widened additively to up to three dot-separated parts of letters, digits and `_`, at most 64 in all (every name it took before is still taken). A rendered value longer than MagickVoice takes (1,024 characters, `variable_value_chars`) is not cut: the run is skipped `variable_unavailable`, the variable named. A value that is empty, or only spaces, is never sent: the run is skipped (MV27), and the worker refuses a stored payload with a blank value too (`rule_invalid`) |

### Rulings MV68–MV76: the send and the messages' status

| ID | Topic | Rule |
|---|---|---|
| MV68 | A 422's reason | `POST /integrations/v1/messages`'s `422 validation_failed` carries `details.reason`; the transport reads it into the port's error (`validationReason`) when it is one of the contract's closed list (`INTEGRATION_VALIDATION_REASONS`: `template_not_found`, `template_not_approved`, `missing_variables`, `unknown_variables`, `components_required`, `template_not_supported`, `text_not_supported`, `connection_inactive`, `rejected_by_provider`), and the keys it names (`details.variables`: template keys in their own shape, never values, at most 20). The reason becomes the run's reason, `failed` at once whatever an adapter marks it, with the server's own line (`VALIDATION_DETAIL`, the keys appended), never MagickVoice's message, so `detail` may be sent (the reasons are in `AGENCY_ACTION_RUN_DETAIL_REASONS`). A reason off the list leaves the run's reason `validation_failed` |
| MV69 | What a try leaves | Each try's answer is kept on the run (0083): the answer's request id (`request_id`, a success's or a failure's), the transport's code of a failure (`error_code`, beside `reason`, which for a 422 is its `details.reason`) and the worker's judgement (`retryable`), so support can name the request to MagickVoice. An accepted try clears the code. `markSent` keeps MagickVoice's message id (`external_id`) |
| MV70 | Queued is sent | A message MagickVoice accepted is the run's `sent` whether MagickVoice says `queued` or `sent`: from Agency's side it is handed over, and the queue there (credits, its pace, the provider) is MagickVoice's. The status check follows its word (not kept on the run: amended 2026-11-29, nothing read it, so 0083's `external_status` column was dropped before merge). One answered `delivered` or `read` at once is that status; one answered `failed` is `failed` with its reason (MV71). A word this build does not know reads as `sent`. Not a new run status: the list is the contract's, and the console's chips already say Sent, Delivered, Read |
| MV71 | Delivery failures | MagickVoice's `failure.code` (`INTEGRATION_MESSAGE_FAILURE_CODES`) is the run's reason as `message_<code>` (`AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS`), so a delivery refused for sending too fast (`message_rate_limited`) never reads as the API's `rate_limited`; a code off the list is `message_unknown`. The line is the server's (`MESSAGE_FAILURE_DETAIL`), never MagickVoice's text |
| MV72 | Never backwards | `read` beats `delivered` beats `sent`. `failed` is taken from `sent` only: a message MagickVoice has said was delivered reached the customer. The status check computes the move (`movesForward`) and the write holds the same rule in SQL (`recordStatusCheck`), so a stale read raced by a newer one cannot undo it |
| MV73 | When to look, and when to stop | Seven looks at most (`STATUS_CHECK_DELAYS_S`, MV82): about 1 and 5 minutes, 30 minutes, 3, 12 and 24 hours after the send, and a last one just before 48 hours (`nextCheckAt`, each wait counted from the look before). Then the checks stop (`next_check_at` NULL): a run still `sent` keeps `sent` with `delivery_status_unchecked` and the line "Stopped checking delivery 48 hours after it was sent" (the console's words: "Sent. Delivery was not checked after 48 hours."); a `delivered` run stays delivered. `read` and `failed` end the checks at once **Amended (2026-11-30):** the first look's wait is configurable, `AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS` (default 60, the "about 1 minute" above; MV99); the later waits are unchanged, each counted from the look before **Amended (2026-11-30, MV126):** this is the schedule of an account whose MagickVoice events are not flowing (MV125). While they flow, a message is looked at about 15 minutes, 3 hours and 24 hours after its send and once more before 48 hours; whatever the schedules, at most seven looks a run (the look that reaches it is the last; a claim past it stops without asking), none after 48 hours |
| MV74 | The status check | `action-run-status-check.ts`, started beside the worker by `startAutomationWorker` (the primary only), with the worker's injections. Every 15 s a pass claims at most 200 due runs, at most 50 of one linked account (its own pace, MV82), each account's oldest due over all its due runs, the claim moving `next_check_at` on by a 2-minute lease (a check whose process died is picked again) and bumping `checks`, which fences every write as `tries` fences the worker's (MV36). A read's deadline is 30 s. The automations off, a link whose check failed or a key that will not open: held, nothing asked of MagickVoice (MV19), looked at again after the next wait. No live link, or MagickVoice not having the message: the checks stop (MV73). Any other failure: looked at again after the next wait. Metrics `agency_action_run_status_checks_total{result}` (`moved`, `unchanged`, `held`, `error`, `stopped`) and `agency_action_runs_status_moved_total{status}` (`delivered`, `read`, `failed`). Phase 3 replaces the poll with MagickVoice's signed delivery events **Amended (2026-11-29, review):** the claim bumps `checks` with no ceiling of its own; the check stops following a run at 999 claims (`next_check_at` NULL, the run left as it stands, `sent` saying its delivery was not checked), and the claim stops one that reaches 1000 (the column's CHECK) itself, so the fence value always moves and two claims never share one **Amended (2026-11-29, review):** a read that fails with anything but `not_found` (a 5xx, a 429, a timeout) keeps MagickVoice's request id on the run as a 404 does (MV69), so support can name it; an error that is not the port's has none **Amended (2026-11-30, MV126, MV127):** "Phase 3 replaces the poll" no longer holds: the poll stays, as a fallback under the events (the receiver and the sweep, MV120): thinned while events flow for the account, bounded at seven looks (MV126's bound replaces the 999-claim stop as the run's limit; the column's CHECK stays the backstop), and it follows a started automation through `getAutomationRun` (MV127). Its claim answers each run's `action_kind` |
| MV75 | `run_automation` | **Amended (2026-11-30, MV117): superseded.** A `run_automation` run is written `pending`, judged by the safety checks and started by the worker; runs written `skipped` with `automations_not_available` before this keep that reason, with the console's words in the past tense. As built in phase 2: starting a MagickVoice automation is phase 3's. The server keeps the action valid in the model (the schema takes it, templates carry it) and the console does not offer it; a run of one is `skipped` by the worker before anything else (`automations_not_available`, "Automations are not available yet"; the console's words "Starting a MagickVoice automation is not available yet, so nothing was sent."), counted `agency_action_runs_skipped_total{stage="send",reason="automations_not_available"}`. Nothing is sent and no key is opened **Amended (2026-11-29, simplify):** a `run_automation` run is written `skipped` (`automations_not_available`, "Automations are not available yet") at the enqueue, counted there, never `pending`; the worker has no branch for it (a stored one is not a message: `rule_invalid`) |
| MV76 | The key, and 402 | MagickVoice's send checks, in its order: the scope and permission (403) and the body's shape (400), neither taking the Idempotency-Key nor stored; then the key is claimed (missing 400; a stored answer replayed; another request under it `409 idempotency_key_reused`; one in flight `409 conflict`); then the connection (404), the channel's capability (403 `capability_disabled`), `connection_inactive`, the channel, the template, the variables (each a stored 422), the credits (402) last, then the provider. Every answer after the claim but 402, 409, 429 and 5xx is stored and replayed for the key. MagickVoice scopes the Idempotency-Key to the API key (corrected 2026-11-29): the same run under a replaced key is a fresh send, so a key's replay protection holds only while the key does (MV81). So a run's key is spent once MagickVoice answers a stored 4xx: the payload is never changed or re-rendered under it (MV32), and such a refusal is final. **402 `insufficient_credits` is tried again with the backoff under the same key**, decided in `classifySendError` whatever the port's flag (the SDK marks 402 final, and the link's check keeps that, MV8): MagickVoice does not store it, so a top-up within the hour sends the run, and it ends `failed` with `insufficient_credits` when the six tries are used. 409 `conflict` and 429 are tried again under the same key as before (MV38). Metric class `insufficient_credits`. **Replays and the other 409s (MagickVoice's spec as of 2026-11-29):** a send under a key MagickVoice has already used answers the original message, 201 with `Idempotent-Replayed: true`, at no cost and even past its 24-hour store, and the worker takes it as accepted with that message's id and status (so a run re-claimed after a lost `markSent` is one message). A 409 is only `conflict` (the same key in flight: tried again, same key) or `idempotency_key_reused` (final); an inactive connection, once a 409 from MagickVoice's core, is `422 connection_inactive`, final (MV68). A 429 always carries `Retry-After`, honoured when longer than the backoff, up to an hour (MV37); the fake's carries 30 s |

### Rulings MV81–MV84 (review, 2026-11-29)

| ID | Topic | Rule |
|---|---|---|
| MV81 | A key replaced while a send was unclear | MagickVoice scopes an Idempotency-Key to the API key, so a run retried under a replaced key (MV11) is a fresh send: a try that timed out at Agency after MagickVoice sent, then a Replace key, would send a second WhatsApp. So each send records the key it goes under (`key_ref`, `<link id>:<key version>`, written with the lease's renewal right before the send) and sets `send_unclear`, which MagickVoice's definite answer clears: an acceptance, or a refusal that sent nothing (any 4xx but 409 `conflict`: a 402, 429, 422, 404, ...). A timeout, no connection, a 5xx, an unreadable answer, a 409 `conflict` or a crash mid-send leave it set (`sendMayHaveLanded`). A run whose `send_unclear` is set and whose account's live key is now another (`openKey`'s `keyRef` differs: a Replace key moves the version, a Disconnect and Connect makes another link) is `failed`, final, with `key_rotated_after_unclear_send` and the line "The MagickVoice key was replaced while this message's send was unclear, so it was not sent again to avoid a duplicate"; nothing is sent under the new key. Under the same key it is sent again with the same Idempotency-Key, which MagickVoice replays. Towards not messaging: a message that never landed is then lost, which an admin sees in the run log, rather than a customer messaged twice. Metric class `key_rotated` |
| MV82 | The status check's fairness and pace | The claim ranks per account over all due runs, never inside a global window: a loose index scan of the accounts with followed runs, then each account's oldest due runs by a LATERAL range read (`ACTION_RUN_STATUS_CLAIM_SQL`, `idx_agency_action_runs_check_due (tenant_id, account_id, next_check_at, id)`). Before, a busy account's backlog filled the claim's `4 × batch` window and another account's runs could reach the 48-hour ceiling unchecked. Measured on 200,000 followed runs (one account with 150,000 due, 100 others with one due run each): the old claim took 94 ms and 9,927 buffers and claimed none of the 100; this one takes 7 ms and 5,819 buffers and claims each account's due run with the busy account's 50. **The schedule against the read cap:** the minute-by-minute start (about 50 looks a message) meant an account sending at its full pace (20 a minute, MV54) needed about 100 reads a minute for first looks alone, five times the cap of 20. Both are changed: the schedule is thinned to seven looks (MV73), and the read cap raised to 50 per account per 15 s pass (200 a minute, a batch of 200), above the 140 a full sending pace needs. MagickVoice's per-key rate limit answers a 429, which holds the run to its next look |
| MV83 | Placeholders are no value | A roster cell or a fact whose visible text, once zero-width characters (U+200B, U+200C, U+200D, U+2060, U+FEFF) and white space are stripped, is empty, or is `null`, `undefined`, `NaN` or `#N/A` (any case), is no value: the run is skipped `variable_unavailable`, never sent ("Dear null") (`isMeaningfulValue`, the domain). Plain `N/A` stays text: it is a real answer in some columns. Words that merely contain one ("null value") are text. A literal is the operator's own text, taken as typed. Conditions read cells as before |
| MV84 | Timeouts | The transport's budget per call is 25 s by default (`AGENCY_MAGICKVOICE_TIMEOUT_MS`, was 10 s): MagickVoice's send can take its 15 s provider bound plus its template read and credit hold, and a slow send that succeeded must not read as a timeout here (it would also widen MV81's window). The worker's per-send deadline is 30 s (`ACTION_RUN_SEND_TIMEOUT_MS`, was 15 s, MV36), above the transport's so the transport answers first, and well inside the 2-minute lease. The status check's read deadline is 30 s too **Amended (2026-11-29, review):** two budgets. A send's is `AGENCY_MAGICKVOICE_TIMEOUT_MS` (25 s, 1–60 s); every other call (the link's check, the rule editor's reads, the status check's read) has `AGENCY_MAGICKVOICE_READ_TIMEOUT_MS` (10 s, 1–30 s), so a person is not kept waiting on a read for a send's provider bound. The worker's per-send deadline and the status check's read deadline are derived, each the transport's budget for that call plus 5 s (`deadlineAboveBudgetMs`), so the transport always answers first, whatever either is set to, and both stay inside the 2-minute lease (at most 65 s) |

### Rulings MV98–MV99 (follow-ups, 2026-11-30)

| ID | Topic | Rule |
|---|---|---|
| MV98 | An unclear send after a Stop has a time limit | MV48 amended lets a run whose last send is unclear (`send_unclear`, MV81) pass the Stop and be sent again under its key, with no bound on how long after the Stop. Now it may be sent again only until `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` (the agency block's `automations.unclearAfterStopHours`, default 24, 1–168) have gone by since the Stop, measured from the campaign's `stopping_at` (0051: stamped first-write-wins on the way into `stopping`, kept on `stopped`), else its `ended_at`; neither on record counts as passed. Past it the run is `cancelled`, reason `unclear_send_after_stop` (a server reason with its line on the wire and the console's words, "The campaign was stopped and an earlier send of this message could not be confirmed in time, so it was not sent again. It may already have gone."), detail "Campaign stopped and this message's earlier send could not be confirmed within 24 hours, so it was not sent again. An earlier try may already have sent this message." (the limit as configured), counted `agency_action_runs_cancelled_total{reason="unclear_send_after_stop"}`. Nothing is sent. **Where the check lives, three places, one rule:** (1) the send's judge (`judgeActionRun`, at the send, before every other check: past the limit it cancels where it would have judged the run as running), so a run claimed past the limit is closed by the same verdict path as every other check; (2) the renewal right before the send (`renewLease` with `afterStop`), which cancels such a run instead of renewing it in the same statement, by the database's clock, so a pass that took minutes after its safety read can never send past the limit (the judge reads its facts once per pass); (3) a sweep at the start of every worker pass (`cancelUnclearAfterStop`, at most 500 a pass, `FOR UPDATE SKIP LOCKED`), which closes such runs while they wait (a backoff, a calling-hours or pace deferral due days later, a lapsed lease), so the run log never says Waiting for a message that will not be sent; it reads `idx_agency_action_runs_unclear` (0085), which holds only the unfinished runs whose send is unclear. A `sending` run inside its lease is never touched by the sweep (its send is in flight; its renewal already happened). **Why 24 hours, and the bounds:** MagickVoice replays an Idempotency-Key's original message at any age (MV76), so a resend after the limit would still be one message when the first landed; the limit is about the case where it did not: a customer messaged a day after the campaign was stopped is the wrong the Stop exists to prevent. 24 hours covers the six tries' hour (MV37) and an overnight wait for the contact's calling hours; at least 1 hour, a floor, not a promise that every try is made: the six tries' backoff spans about an hour without jitter (MV37) and longer with it or with a MagickVoice `Retry-After`, so at the floor the last tries of a slow send may be cut off by the limit and the run closed `unclear_send_after_stop`, which is the limit doing its job, the safer wrong after a Stop (amended 2026-11-30, review); at most 168 (a week), so a weekend and holidays of closed calling days can be waited out where an operator wants that, and no further. A campaign trigger's run is not a call's run and is left alone (MV48) |
| MV99 | The first status look, configurable | The wait from a send MagickVoice accepted to the status check's first look (`markSent`'s `next_check_at`, `STATUS_CHECK_FIRST_S`, 60 s) is the agency block's `automations.statusFirstCheckSeconds` (`AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, default 60, 5–600), handed to the worker by `startAutomationWorker` (`statusFirstCheckS`). The later waits (`STATUS_CHECK_DELAYS_S`, MV73) are not configurable: each is counted from the look before, so the key moves the whole schedule and never adds a read, and the 48-hour ceiling is unchanged. **The bounds:** at least 5 s, since a look sooner than that finds MagickVoice's word still `queued` and only spends the first of the seven looks; at most 10 minutes, past the second look's own wait (4 minutes), beyond which the first look is no longer the early one the schedule is built around. It exists for the e2e stack (`docs/e2e.md` §2), which sets 30 s; production keeps the default. Not the status check's pass interval (15 s), which stays fixed **Amended (2026-11-30, MV126):** it is the first look of an account whose events are not flowing (MV125); while they flow, a message's first look is the fallback's, 15 minutes after the send, and this key does not move it |

## The rule editor's reads

`GET /proxy/agency/integrations/magickvoice/connections` and `…/templates`, in the link's route
plugin (`api/routes/proxy-agency-integrations.routes.ts`), served by `IntegrationCatalog`
(`agency/integrations/integration-catalog.ts`). The console's rule editor reads them
(`apps/console/src/api/integrations.ts`, MV94), so the route table lists them among the console's
paths (`apps/server/test/fixtures/console-paths.json`), no longer as server-only.

### Rulings MV77–MV80

| ID | Topic | Rule |
|---|---|---|
| MV77 | Who, and the gates | The session, the tenant context, then `agency.campaigns.write` (whoever edits a campaign's settings, where the rules are written: the campaign PATCH's permission, account admin and up; an agent, a viewer and an operator are refused 403), not the link's `agency.integrations.manage`: editing a rule must not need the right to replace the key. Then the account scope (`400 account_scope_required`), then `agency_automations_enabled` (`403 feature_disabled`, MV19: they ask MagickVoice). `Cache-Control: no-store`. The account's key is opened on the server (`openKey`) and never leaves it; the browser never calls MagickVoice |
| MV78 | Connections | The linked account's WhatsApp Business numbers (`GET /integrations/v1/connections?channel=whatsapp`; a personal number sends no templates), active or not, each `{id, name, channel, status, active, phone_number}`; the `id` is the action's `connection_id` |
| MV79 | Templates | The account's templates (`?language=`, a code as the rule's `language`; another query key or a bad code is a 400 naming it, nothing asked), each with `sendable` (approved, and every parameter text) and `unsendable_reason` (`not_approved`, `media_required`), and every parameter with its `variable` key (null for media or location, which rules cannot fill), a label ("Body {{1}}", "Header {{name}}", "Button 1 {{code}}", "Header image"), its component, type and MagickVoice's example. With them the variable catalogue, each entry with its triggers (MV64, MV65), so the editor maps parameters from the server's own list |
| MV80 | Bounds and refusals | At most 10 pages of 20 per read (a page well under the adapter's 64 KiB cap); an answer cut there says so (`truncated: true`), so the editor can tell the admin the list goes on. A minute's cache per tenant, account, link and key version (`keyRef`, `<link id>:<key version>`), read and language, at most 500 entries, the oldest dropped first; before a hit is served the account's live link is read (`linkRef`, one indexed row, no key opened), so after a Disconnect, a connect to another MagickVoice account or a Replace key the old account's ids are never offered (amended 2026-11-29: the cache was keyed by account and served before any link read, so for up to a minute it could offer a disconnected account's ids). Only a success is kept. Refusals in the link routes' codes and words (MV9), MagickVoice's own message never sent: no live link `404 integration_not_found`; a link whose last check failed `422 integration_key_refused` ("Re-check it in Settings › Integrations"); a key that does not open here `503 integration_store_unavailable`; MagickVoice's refusal `422 integration_key_refused`, or `503 integration_unavailable` when a later try may cure it, each with `reason` and `retryable` |

## The rule editor

The console's editor of a campaign's rules (2026-11-29). Where it is: each button's row on
Purpose & buttons, in New campaign and in campaign Settings at any status
(`docs/campaign-setup.md` CS22–CS25); each unanswered outcome under that step's Advanced (CS23); an
account template's Automations section (`docs/campaign-templates.md` CT24–CT26). Its parts are in
`apps/console/src/components/agency/automations/`, its form rules in
`apps/console/src/utils/integrations/automationRuleForm.ts`.

### Rulings MV85–MV95

| ID | Topic | Rule |
|---|---|---|
| MV85 | One message, one outcome | The editor makes one rule per WhatsApp message: `call_types: ['campaign']`, a trigger naming ONE outcome (`call.dispositioned` with `codes: [code]`, a code a button has; or `call.unanswered` with `outcomes: [outcome]`), and a `whatsapp_template` action (`connection_id`, `template_name`, `language`, `variables`), the existing model (MV20–MV27) and nothing new. "Then send WhatsApp" adds one on a button's row, under its sentence, or on an unanswered outcome; an outcome may have several. No condition is offered (MV25 keeps them for MagickVoice's own automations) |
| MV86 | Rules it does not edit | Every other stored rule is listed under the buttons ("Other automation rules"), read-only, in words (when it fires, what it does, "switched off"), and saved exactly as it came: a `run_automation` (phase 3's, MV75; the console's words "Starting a MagickVoice automation is not available yet, so nothing is sent for this rule. It is kept as it is."), a rule over several outcomes, a campaign trigger, a `no_disposition` rule, a rule naming a code no button has. `run_automation` is never offered. Each has its own Remove, the one way it leaves: never silently, and so a refusal keyed on it can be fixed in the console. An editable rule's conditions (set through the API) are kept, and the editor says so |
| MV87 | A new rule | Its id is a UUID made in the browser (`crypto.randomUUID`, which fits MV20's `[a-z0-9_-]{1,40}`), on, named "WhatsApp after <the button's name>" (at most 80, editable as "Name in the Automations log"; left empty, the name is left out and the log shows the id), and nothing picked: a number and a template are needed before a save (MV91) |
| MV88 | Edits keep the rule | Every edit replaces the action's fields and keeps the rule's id, name, trigger and conditions (`withAction`): the id is half of each run's de-dup key (MV20, MV31) and a template's comparison reads a fresh id as a change. Picking another template keeps the id too |
| MV89 | The template and its parts | The number picker lists the linked account's WhatsApp numbers (MV78), one not active marked and not offered; the template picker lists every template with its language in words ("payment_thanks (English)"), one that cannot be sent (`sendable: false`) marked with why ("not approved yet", "needs a picture or file") and not offered, and a stored rule's template that cannot be sent or is no longer listed says so under the picker. Picking a template makes the map hold exactly its text parameters' keys (MV67: `1`, `header.name`, `button.0.code`), each keeping what it was mapped to and every new one unmapped, held as an empty fixed text (`UNMAPPED`: the model has no "unset" source, and a key left out would pass a save MagickVoice then refuses with `missing_variables`). One row per parameter, labelled as MagickVoice labels it ("Body {{1}}") with its example: a value of the server's catalogue for the rule's trigger (`variables[].triggers`, MV65: an unanswered rule is never offered the agent's notes, a call-back or a promise), "A column of the customer's roster row" (a column picked from the roster's headers where the page knows them, else typed: a template has no roster), or "Fixed text". An example of the values filled in is shown when the template gives examples (the template's own for a column, the catalogue's for a fact); the wire has no template body, so the example lists the parts rather than the whole message |
| MV90 | Messages follow their button | A rule's outcome is a button's code. A rename that moves a new button's code (its code follows its name, as the outcome editor's rule is), or a hand-typed code under Advanced, moves the editable rules naming the old code to the new one when no other button still has it; removing a button removes its editable rules, said beside Remove first; a starting point that replaces the buttons drops the editable rules of the buttons it takes away, and its question says so. A rule the editor does not edit is never changed by a button's edit (`followCatalogEditRules`): when its outcome goes, the save is held on it (MV91) until it is removed or the button put back **Amended (2026-11-29):** a message follows its button's ROW, not a code (`followCatalogEditRuleRows`, the rows held as the automatic-outcome mapping's are): a rule follows the row it followed last while that row still holds its code, else the first row with it, so typing "Paid later" into a new button while a "Paid" button exists passes through `paid` and carries the message on to `paid_later` |
| MV91 | What holds a save | Where the editor is shown, as each field is typed (`automationRuleFindings`, through `validateConfig`): a rule naming a code no button has (any rule, `…trigger.codes`), and on a rule the editor edits, no number (`…action.connection_id`), no template (`…action.template_name`), a part unmapped or with empty text, a column not named, text over 500, a value an unanswered call does not have (MV65), each keyed by its body path as the server keys its refusal; and more than 20 rules. Save and Save as draft are held, the tab or step card is marked, and the button's row says "Needs fixing" |
| MV92 | A refusal on its field | The server's `details` keys (`automation_rules[n]…`) land on the field that fixes them (`ruleFieldMessages`): a variable's (`…action.variables.header.name.fact`) on its part's row, the longest key that matches; the template's name and language on the template; the number on the number; the trigger on the rule; the name and the switch on theirs; anything else (the id, the call types, a condition) on the rule as a whole. A closed row says its rules' messages and its Edit names them, so "Go to" lands there; an unanswered rule's message opens Advanced; a read-only rule's is said on it. Server messages are announced, the form's own findings read with their field and not announced (`FieldError`'s `announce`) |
| MV93 | Sent and checked only where shown | The rules are part of the form (`config.automationRules`, loaded whole), but `buildConfigPayload` sends `automation_rules` and `validateConfig` checks them only where the editor is shown (the flag on and a link): then the list is sent whole (a PATCH replaces it, MV33), every rule the editor does not edit as it came. Hidden (the flag off, no link, the link not read), nothing is sent, so the stored rules stand and nothing the supervisor cannot see holds a save; a refusal of the rules then (MV29) is said on Purpose & buttons. A template's section is sent whenever it is set (CT26) **Amended (2026-11-29, Manas's ruling on the review):** `automation_rules` is sent whenever the rules are listed on the page (the gate anything but off or still checking: the editor, or without a link or with the link unreadable the read-only lines and "Other automation rules" with their Remove), on campaign Settings, New campaign's save and its create from a template; before, a rule removed under "Other automation rules" without a link came back on the next read, though MV29's refusal points there. The list came from the server's read and rules are writable with the flag and the link in any state (MV40), so sending it is safe. The rules are still checked as typed only where the editor is shown; where they are listed, removing a button or replacing the buttons says its messages go with them |
| MV94 | The gate and the reads | The editor is shown when `agency_automations_enabled` is on (the console's flag reading) and `GET /proxy/agency/integrations/magickvoice` answers a link (connected, or one whose last check failed, whose reads then say so in the server's words), for whoever edits the campaign (`agency.campaigns.write`, MV77). No link: one line, "To send a WhatsApp message after an outcome, connect MagickVoice in Settings › Integrations." with the link for those who may connect (`agency.integrations.manage`), "an account admin connects …" for anyone else. The link unreadable: a line with Try again. The two reads (MV78, MV79) are the server's only (the browser never calls MagickVoice), made once per page when the first editor opens, each with "Loading …" (a status), a line when the server cut the list at its 200 (`truncated`, MV80: "Showing the first 200 templates. Some templates are not listed.") and, refused, "Could not load …" with the server's words (MV80) and Try again (an alert). With the flag off nothing is read **Amended (2026-11-29, simplify):** a refused read, and a link that could not be read, are web-ui's `ErrorAlert` with its Retry (in place of the editor's own Try again line); the link and the two lists are read on web-ui's `useAsyncResource`. The run log's status chip is web-ui's `StatusBadge` (the word, an icon and a tone; no hover line) |
| MV95 | The outcome-list refusal's words | MV29's refusal of an outcome-list edit that takes away a rule's code now ends "Remove the rule or change its outcomes first: on Purpose & buttons, a WhatsApp message is removed from its button, and other rules are listed under the buttons (with automations on for the account)." instead of saying rules are changed through the API |
| MV96 | A send accepted whose answer cannot be read | Every nullable field of a v1 body (a message's times, `template`, `failure`; a connection's number; a template's category, header format and each parameter's optional parts; a page's `next_cursor`) reads as null when MagickVoice leaves it out, so a 2xx never fails to parse over a key it chose not to write. A send answered 2xx whose body still cannot be read (not JSON, not a message, over the cap) is MagickVoice's acceptance with its answer lost here: `unexpected_response`, **retryable** and unclear (MV81), decided in `classifySendError` whatever the adapter marks. It is tried again under the same `Idempotency-Key`, which MagickVoice answers with the original message (201, `Idempotent-Replayed`), so the run is `sent` with its id; never `failed`. If every try's answer is unreadable, the run is `sent` with no id when its tries run out (`markAcceptedUnread`: `external_id` NULL, not followed, `reason` `unexpected_response` with the line "MagickVoice accepted the message, but its answer could not be read, so its delivery is not followed"), counted as a send for the pace and the cap. Chosen over `sent` at once with no id: the retry recovers the id, and with it the status check |
| MV97 | A connection never made | A fetch that fails before the request leaves (the host not resolved, the connection refused or unreachable, the TLS handshake refused: the error's cause, `neverSent` in the fetch transport) is `connection_error` with `requestSent: false`, and is not unclear (MV81): nothing was sent, so a replaced key may send it. A timeout, a reset or a body cut short after the request went is unclear as before |

## 10. Phase 3: signed events and automations (A1, A3)

MagickVoice tells Agency what happened to what it was asked to do: a message sent, delivered, read
or failed, an automation run finished. Each event is a signed POST to the link's own receiver URL;
the receiver checks the signature with the link's signing secret, records the event's id (a
redelivery is a no-op) and moves the run the event names, forward only. The worker now starts
`run_automation` runs through `POST /integrations/v1/automations/{id}/runs`, and their outcome comes
back as `automation_run.finished`.

| Part | Where |
|---|---|
| The port's new operations, `verifyWebhook`, the event envelope's one reader | `agency/integrations/integration-transport.ts` (types), `magickvoice-fetch-transport.ts` (the one file with MagickVoice's wire shapes) |
| The fake's automations, runs, events and `signedDelivery` | `agency/integrations/fake-integration-transport.ts` |
| The signing secret (save, replace, remove, open) | `agency/integrations/integration-link-service.ts`, `db/repositories/agency/integration-link.repository.ts`, 0086 |
| The receiver | `api/routes/webhooks/integration-events.ts` (raw body), `agency/integrations/integration-event-receiver.ts` (the order and the answers), `db/repositories/agency/integration-event.repository.ts` (de-dup, 0087), `action-run.repository.ts` (`applyMessageEvent`, `applyAutomationRunEvent`, `movesForwardSql`) |
| `run_automation` live | `action-run-enqueue.ts` (pending, its `data`), `action-run-worker.ts` (`automationRequestOf`, `startAutomation`) |
| The page | `apps/console/src/pages/settings/IntegrationsSettingsPage.tsx` ("Delivery updates from MagickVoice") |

### Rulings MV105–MV119

| ID | Topic | Rule |
|---|---|---|
| MV105 | The port, phase 3 | `IntegrationTransport` adds SDK 0.3's `listAutomations` (`GET /automations`, `{data, has_more}`, a `next_cursor` read when sent), `getAutomation`, `runAutomation` (`POST /automations/{id}/runs`, the run's `run_<id>` as `Idempotency-Key`, body `{event_name, variables, data}`, 202 the run; `Idempotent-Replayed: true` a replay), `getAutomationRun` (`GET /automation-runs/{id}`) and `listEvents` (`GET /events?after=&limit=`, `{data, next_cursor, has_more}`, each entry read by the event reader, one that is not an event making the page `unexpected_response`). One request routine and MV16's error rules; a `runAutomation` 2xx whose body cannot be read is retryable and unclear, as a send's (MV96), and its budget is the send's (MV84). The fake: automations per key or a default, runs with MagickVoice's idempotency (the same request replays the original run, another under the key `409 idempotency_key_reused`; where automations are scripted, an unknown id `404 not_found`, one not `active` `422 validation_failed`, each stored for the key), `finishRun` and every message move recorded as MagickVoice's event, `listEvents` paging them, `signedDelivery` signing one (written apart from the verifier, so a fault in either shows against the other). `listAutomations`, `getAutomation`, `getAutomationRun` and `listEvents` have no caller yet (the rule editor's automation picker; A2's event-led fallback) **Amended (2026-11-30, MV120, MV127):** `listEvents` is read by the events sweep and `getAutomationRun` by the status check; the fake refuses a cursor it no longer keeps (`expireEvents`) with `400 invalid_request` (MV122) |
| MV106 | The receiver URL | `<base>/api/v1/webhooks/<provider>/<link id>`, on the link's wire shape (`webhook.receiver_url`), `<base>` `agency.magickvoice.webhookBaseUrl` (`AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL`: scheme and host only, `https:`, `http:` for localhost only, a trailing slash dropped; refused at boot otherwise). Unset: `receiver_url` null and the page says the address is not set up on this server; the receiver still answers. Its own key rather than the reports' callback base or a carrier's: each is a different public surface an operator may route differently. The path is under `/api/v1/webhooks`, the limiter's `webhook` bucket. The link's id in the URL is not a secret: the signature is the credential |
| MV107 | `verifyWebhook` | One function in the adapter that mirrors the SDK's `webhooks.verify(rawBody, headers, secret, { toleranceSec: 300 })`: `X-Magick-Timestamp` and `X-Magick-Signature` present once each (`missing_headers`); the signature header `t=<ts>,v1=<64 hex>`, several `v1` allowed (at most 8; MagickVoice rotating its secret signs with both), other schemes ignored, its `t` equal to the timestamp header (`malformed`); within 300 s either way (`expired`); HMAC-SHA256 with the secret over `<ts>.<rawBody>`, the exact bytes received, `timingSafeEqual` on 32-byte buffers against every `v1`, no early exit (`mismatch`); then the body (at most 64 KiB) parsed and shape-checked (`invalid_payload`). The answer is a typed union with a `kind` discriminator: `message` (the four `message.*` at version 1; the message's id from `data.message_id`, else `data.id` (chosen: it costs nothing); `data.to`, the customer's number, dropped), `automation_run` (`automation_run.finished`), `other` (a type or version this build does not know: accepted and ignored, so a new event is never redelivered for ever). `IntegrationWebhookSignatureError` carries only its reason. `parseIntegrationEvent` is the one reader of the envelope, for a delivery and for an events page |
| MV108 | The signing secret | Pasted on Settings › Integrations next to the key (a password field), `PUT /proxy/agency/integrations/magickvoice/signing-secret` `{signing_secret}`. Shape first: 24 to 256 printable ASCII characters, no spaces (`INTEGRATION_SIGNING_SECRET_PATTERN`; MagickVoice's format is not stated, so the loosest check that still refuses a sentence), else `400 integration_signing_secret_invalid`. Sealed by the credential sealer exactly as the key (MV5), under its own context: the provider name with `.signing_secret` appended (`SIGNING_SECRET_SEAL_PROVIDER`), the link's id, the secret's own version, so a sealed key can never open as a secret nor a secret as a key. Shown only as a fingerprint (the first 12 hex of its SHA-256) and when it was saved; never logged, audited or answered. Its master keys are counted by the boot keyring check with the keys' (`distinctKekIds`). The link's permission, the account scope and the flag (MV13, MV19): it is a link-making write. No live link `404 integration_not_found`; no keyring `503 integration_store_unavailable`. Audited `agency_integration.signing_secret_set` / `.signing_secret_replaced` with the fingerprint and version; counted `agency_integration_signing_secret_writes_total{kind}` |
| MV109 | Remove secret | `DELETE …/signing-secret` erases the current and the previous secret; events are refused until one is saved (the sends go on; messages are still followed by the status check). Like Disconnect, never behind the flag (MV19). None saved: `404 integration_signing_secret_not_found`. Audited `.signing_secret_removed` with the fingerprint removed. Disconnect erases both secrets with the key, in its one statement (`ck_agency_integration_links_webhook_disconnected`) |
| MV110 | Replace secret, and its grace | A save over a saved secret keeps the old one, accepted for 24 hours (`webhook_previous_secret_until`), so the admin may change MagickVoice before or after Agency; the receiver tries it only on a `mismatch` with the current one, never on an expired or malformed delivery. A save names the secret version it read (the fence: two saves from one read, one wins, the other `409 integration_changed`). The same secret saved again changes nothing (no audit, no version). A Remove ends the grace too. The page shows until when the old one is accepted **Amended (2026-11-30, review):** only the secret just replaced is kept: a second Replace inside the 24 hours (A, then B, then C) keeps B in its grace and drops A at once, so a MagickVoice still signing with A is refused from that moment; Replace secret's help on the page says so. "The same secret" is decided by opening the saved secret and comparing it whole with `timingSafeEqual`, never by its 48-bit fingerprint (a secret that will not open is not the same, and is saved). A replace's audit carries the replaced secret's fingerprint (`previous_fingerprint`) |
| MV111 | The receiver, in order | `POST /api/v1/webhooks/<provider>/:linkId`, no session, its own JSON parser keeping the raw bytes (a body is parsed only after its signature verifies), a 64 KiB body limit. (1) The live link by id alone (a malformed, unknown or disconnected id `404` with no detail; nothing about the link is read before); (2) its secret: none `401`, the same body as a bad signature; one that will not open here `503` with `Retry-After`; (3) the signature (MV107, MV110): every failure the one `401` body, `invalid_payload` `400`; (4) the envelope's `account_id` must be the link's MagickVoice account, else `403` and nothing recorded; (5) in one transaction, the event id claimed for the link (`agency_integration_events`, 0087, `(link_id, event_id)`): a duplicate is `200` and nothing more; then applied (MV112, MV116) and its result recorded (`applied`, `unchanged`, `unknown_run`, `ignored`). 2xx for every judged event, so MagickVoice stops; 4xx only for auth and shape. Never logs the body, the number or a secret: the link, the event id and type, the result. The answers never say which check failed nor how close a signature came |
| MV112 | A message's event | The run is the one the event's `idempotency_key` names (`run_<uuid>`; any other key is `unknown_run`), of the link's tenant and account, a `whatsapp_template` run, whose `external_id`, when set, is the event's message id (a run accepted with its answer unread, MV96, takes the id here). So another account's link, even on the same MagickVoice account, never reaches this account's run. `message.sent` / `.delivered` / `.read` / `.failed` move it by MV72's rule in SQL, one definition with the status check's write (`movesForwardSql`): forward only, `failed` from `sent` only (its reason `message_<code>` and the server's line, MV71). `read` and `failed` end the status check (`next_check_at` NULL); `delivered` leaves it looking for `read`. A move behind the run's status is `unchanged` |
| MV113 | Early, unknown, failing | An event about a run still `pending` or `sending` (it beat the worker's `markSent`) rolls its transaction back, the claim included, and answers `503` with `Retry-After: 30`, so MagickVoice delivers it again once the run is recorded sent. An event about no run of the link's account is `200`, recorded `unknown_run`, logged and counted: nothing to retry. An apply that throws is `503`, never a 2xx **Amended (2026-11-30, review):** a verified event naming `run_<id>` is MagickVoice's word that a send under that key landed, so only a send still in flight waits for the worker: `503` with `Retry-After` is kept for a `sending` run inside its lease (its `markSent` is coming), nothing else. A run never recorded sent (`sent_at` NULL) for which a send was begun (`key_ref` set, MV81) has the send recorded in the receiver's transaction, as `markSent` would write it, at the event's status: MagickVoice's id, `sent_at` and `finished_at`, `send_unclear` cleared and the answer columns reset, followed by the status check from now when `sent` or `delivered`, a failure with its reason and line; a `run_automation` run takes the finish's outcome directly (MV116). That covers a `pending` run waiting again after an unclear try (a backoff, a calling-hours or pace deferral hours long, whose event would otherwise be refused until MagickVoice stopped delivering it), a `pending` run whose last answer was definite (a later 429 does not undo an earlier try that landed), a `sending` run whose lease lapsed (its worker died), and a run closed while its send was unclear: MV81's `key_rotated_after_unclear_send`, `tries_exhausted` after a timeout, MV98's `unclear_send_after_stop`, a check's skip or cancel with "An earlier try may already have sent this message.": the event is proof it went, so the record is corrected to what happened, never left to say it was not sent. The run's row lock keeps the worker's claim off it meanwhile, and once recorded it is no longer waiting, so it is never sent again. A run no send was ever begun for (`key_ref` NULL) cannot be named by a genuine event: `200`, `unknown_run`, nothing moved. A run recorded sent moves forward only, as before **Amended (2026-11-30, MV121, MV123):** the same event read by the events sweep takes the same path (`applyLinkEvent`): for a run whose send is in flight it is `not_ready`, its transaction rolled back, and the sweep keeps its cursor before that event's page, so the next pass reads it again; it is never skipped |
| MV114 | The events' retention | `agency_integration_events` keeps the event id, type, result and time, never the body. The daily retention purge deletes rows received more than 30 days ago (`INTEGRATION_EVENT_RETENTION_DAYS`, a fixed window far past MagickVoice's redelivery, assumed to be days), in batches on `idx_agency_integration_events_received`; its failure is its own step's |
| MV115 | No new run status | A `run_automation` run uses the run log's existing list: `sent` is "Started" (MagickVoice took the start), `delivered` is "Completed" (it finished well), `failed` and `cancelled` as their words; the Status filter says "Sent or started" and "Delivered or completed". A new `completed` status would change the contract, the column's CHECK on a large table, the partial `idx_agency_action_runs_finished` and the retention purge's list, for a word the console can say per action kind |
| MV116 | `automation_run.finished` | On a `run_automation` run (`external_id`, when set, the event's run id), from `sent` only: `succeeded` → `delivered` ("Completed"); `failed` → `failed`, `automation_failed`, "The MagickVoice automation failed (<code>)" (the code only when it is code-shaped; never MagickVoice's message); `cancelled` → `cancelled`, `automation_cancelled`. A start MagickVoice answers already finished (its 202's `status`) is written the same way at once. Both reasons are the server's own lines (`AGENCY_ACTION_RUN_DETAIL_REASONS`) with the console's words |
| MV117 | `run_automation` goes live | The enqueue writes it `pending` like a message, judged by the same safety checks (a call's: the campaign stopped, a suppress outcome, Do Not Call on the contact's number, quiet hours; the per-contact cap is WhatsApp's; a campaign trigger's meets the pace only, MV49), its payload the rendered action (`automationId`, `eventName` the rule's trigger kind, `variables` rendered once) and `data`, a small object about the event, stored with it so every try sends the same bytes (MV32): `campaign_id`, `campaign_name`, `trigger`, and for a call `attempt_id`, `contact_id`, `outcome`, `disposition_code`; for a transition `transition` and `transition_at`, and on a `campaign.paused` run `pause_reason` (the row's code, as the fact, MV132; added when the campaign triggers met this ruling). Agency's ids and names only, nothing a variable could not already say, never a secret. The worker starts it after the gate, the safety checks, the key and MV81's check, under the run's `Idempotency-Key`, its failures classified as a send's (MV37, MV38, MV68, MV76, MV96); accepted, `sent` with MagickVoice's run id |
| MV118 | Not polled | A started automation is not followed by the status check (`next_check_at` NULL): its outcome is `automation_run.finished` alone. A link with no signing secret, or no receiver base, leaves its started automations "Started". A slow fallback over `getAutomationRun` or `listEvents` is A2's, which makes events the source and the poll a fallback **Amended (2026-11-30, MV120, MV127):** both are built: the events sweep reads its `automation_run.finished` when the push never came, and the status check looks at a started automation with `getAutomationRun` on the thinned schedule (about 15 minutes, 3 hours, 24 hours and just before 48 hours after the start), so a run stays "Started" only while MagickVoice says it is still running, or after its looks are spent |
| MV119 | Metrics | `agency_integration_events_total{type, result}` (`type`: the five, `other`, `none`; `result`: `applied`, `unchanged`, `duplicate`, `unknown_run`, `ignored`, `not_ready`, `not_found`, `no_secret`, `store_unavailable`, the five signature reasons, `account_mismatch`, `error`) and `agency_integration_signing_secret_writes_total{kind}` (`set`, `replace`, `clear`). A started automation counts as `agency_action_runs_sent_total{action="run_automation"}`. No alert rule or panel yet |

**Amended (2026-11-30)** by this section: MV1 (the allowance adds the route `integrations/magickvoice/signing-secret`, the receiver's `webhooks/magickvoice` with `/:linkId`, `/:_` or one lowercase UUID, `AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL` and `agency.magickvoice.webhookBaseUrl`, each with refused samples); MV15 (the port's operations, MV105); MV17 (the page's "Delivery updates from MagickVoice", and the scope `automations.read`, "Read automations and how their runs went", this build's assumption of the scope's name); MV18 (`webhookBaseUrl`, MV106); MV26, MV39, MV75 and §9 below.

### Assumptions about MagickVoice's Phase-3 API

Built to its specification through the fake, not against a running MagickVoice. Assumed: the envelope and
the signature as §10 reads them; a message event's id at `data.message_id`; an automation's list
answered `{data, has_more}`; a start of an automation that is not active refused `422
validation_failed` with no listed reason (the run's reason `validation_failed`, final); the events
list's retention of at least 7 days; a redelivery window of days (MV114's 30). A correction changes
`magickvoice-fetch-transport.ts` and the fake.

Added by §11 (A2): `GET /events` lists the same events the account's webhook is sent (the key's
MagickVoice account's), oldest first; without `after` it starts from the oldest event MagickVoice
keeps; its `next_cursor` is given on every page with events (a page with events and no cursor is
read again next pass, its events duplicates), and stays usable after `has_more: false`, so the next
pass resumes from it; a cursor MagickVoice no longer keeps is refused `400 invalid_request` (also
read: `404`, `422`, `410`) rather than read from the start; `GET /automation-runs/{id}` answers a run
started under the key's account.

## 11. Phase 3: events as the source of status (A2)

MagickVoice's events are now how a run learns what happened to it: pushed to the link's receiver
(§10), and read back by the **events sweep** (`GET /integrations/v1/events?after=<cursor>`), the
safety net for any event the receiver never had. The status check (MV70–MV74) becomes a slow,
bounded fallback under both, and also follows a started automation.

| Part | Where |
|---|---|
| The sweep | `agency/integrations/integration-event-sweep.ts`, started by `startAutomationWorker` (`bootstrap/agency.ts`) |
| One event's apply, shared with the receiver | `applyLinkEvent` in `agency/integrations/integration-event-receiver.ts` |
| The link's cursor, claim and health | `db/repositories/agency/integration-link.repository.ts` (`claimEventSweeps`, `moveEventsCursor`, `finishEventSweep`, `eventsFlowing`), `0088_integration_link_events_cursor.sql` |
| The thinned schedule, the bound | `action-run-status.ts` (`STATUS_CHECK_FALLBACK_AFTER_S`, `STATUS_CHECK_MAX_LOOKS`, `nextFallbackCheckAt`), `action-run-status-check.ts` (`nextLookAt`), the worker's first look (`firstLookAt`) |
| A started automation's look | `action-run-status-check.ts` (`lookAtAutomation`), `action-run.repository.ts` (`recordAutomationRunCheck`) |
| The fake's retention | `fake-integration-transport.ts` (`expireEvents`; a cursor no longer kept refused `400 invalid_request`) |

### Rulings MV120–MV129

| ID | Topic | Rule |
|---|---|---|
| MV120 | The events sweep | Started beside the worker and the status check by `startAutomationWorker`, with their injections (the port, the account's key, the flag), so in the primary process only (once per deployment), and stopped with them (`stop()` waits at most 10 s for the pass in flight). Every `AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS` (60 s by default) a pass claims at most 100 **connected** links not taken in the last interval (less a second), and sweeps them at most 8 at a time. Per link: the account's `agency_automations_enabled` off, or `openKey` answering no key (`link_failed`, `key_unreadable`, `not_linked`), or the account's live link another than the one claimed (a Disconnect, then a Connect): **held**, nothing asked of MagickVoice, the cursor where it was, the reason written on the link. Else `listEvents` with the key, the cursor (none on a link never swept) and `AGENCY_AUTOMATION_EVENTS_PAGE_SIZE` (100), page after page until MagickVoice answers `has_more: false` (or gives no cursor to go on from) or `AGENCY_AUTOMATION_EVENTS_MAX_PAGES` (10) pages are read; the next pass goes on from there. A failed link is not swept: its runs are held by the worker too (MV41), and its key is checked again in Settings › Integrations. Its first pass waits for its interval: nothing it reads is urgent while the receiver works |
| MV121 | The cursor | `agency_integration_links.events_cursor` (0088) holds MagickVoice's opaque cursor, written **only once every event before it has been applied**: page by page, a page's `next_cursor` once each of its events was judged (applied, unchanged, a duplicate, an unknown run, ignored, another account's). A page with an event about a send still in flight (MV113's `not_ready`) applies its other events and keeps the cursor **before the page**; an apply that throws stops the link there too. The next pass reads that page again: the events applied are duplicates (one insert each), and the held one is applied once its run is recorded sent or its lease lapses (2 minutes, MV113 amended), so the cursor stalls for minutes at most and never passes an event that was not applied. The cursor is page-granular because MagickVoice's cursors are opaque and per page (`next_cursor`); an event's own id is never used as one. **Fenced:** the claim stamps `events_claimed_at` (to the millisecond) and every write of the pass names it and the cursor it read (`moveEventsCursor`: `events_claimed_at = $claim AND events_cursor IS NOT DISTINCT FROM $from`), so a pass whose claim another took, or whose cursor another moved, writes nothing (`fenced`) and two passes never interleave. In the row, it outlives a restart |
| MV122 | A cursor MagickVoice no longer has | A read **with a cursor** refused `400 invalid_request`, `404 not_found`, `422 validation_failed` or a `410` (whatever code the adapter reads with it) means MagickVoice no longer keeps the cursor (this build's assumption: its retention is not stated, assumed at least 7 days). The cursor is dropped (fenced as MV121), logged at warn with the link and the code (never the cursor) and counted (`agency_integration_event_sweeps_total{result="cursor_expired"}`), and the link's error says `cursor_expired`. The next pass reads from the oldest event MagickVoice still keeps (the list without `after`), which is as near to "now" as the API allows without skipping anything it still has: every event already applied is a duplicate, and an event lost from MagickVoice's retention in the gap is the status check's to find (MV126). The same refusals to a read with no cursor are the read's error |
| MV123 | One path with the receiver | A polled event is applied exactly as a pushed one: `applyLinkEvent` (`integration-event-receiver.ts`), the receiver's own steps after the signature: the envelope's `account_id` must be the link's MagickVoice account (else nothing recorded, logged and counted `account_mismatch`; never expected from a key's own list), then in one transaction the event id claimed for the link in `agency_integration_events` (`(link_id, event_id)`), applied by MV112/MV116 (forward only, the same SQL rule, the run of the link's tenant and account only) and its result recorded, a run whose send is in flight rolling it all back (`not_ready`). So a pushed and a polled copy of one event are one, whichever comes first (the second claim finds the row, or waits on the first's insert and then finds it), and the receiver answers 200 to a copy the sweep applied. The events' retention (MV114, 30 days) is far past MagickVoice's assumed 7, so a re-read never applies an event twice |
| MV124 | Fair, paced, bounded, quiet | **Fair:** the claim takes the links swept longest ago first (never swept first), at most 100 a pass, each at most once an interval; a link's own backlog costs it at most its page bound a pass, never another link's turn. **Paced:** one request at a time per link (a key), at most `eventsMaxPages` (10) a pass: 10 reads a minute per key at the defaults, far under MagickVoice's per-key limit; a `429` (or any failure) ends that link's pass with its code written on the link, and the next pass reads again. Each read's deadline is the read budget plus 5 s (MV84). **Quiet:** never logs the key, a cursor or an event body (the link, the codes, the counts; an `account_mismatch` names the event id only). **Metrics** (bounded labels): `agency_integration_event_sweeps_total{result}` per link pass (`caught_up`, `bounded`, `stalled`, `held`, `cursor_expired`, `error`, `fenced`) and `agency_integration_events_polled_total{type,result}` per event read (the five types and `other`; the receiver's results with `account_mismatch` and `error`). No alert rule or panel yet |
| MV125 | Events flowing | Events **flow** for an account when its connected link's sweep finished a pass with MagickVoice answering in the last three intervals, and at least three minutes (`eventsFreshSeconds`; 180 s at the default 60 s), and its last pass did (`events_polled_at` recent, `events_poll_error` NULL; a stalled pass counts as finished: the sweep works). The receiver is not counted: a push MagickVoice gave up on is only found by the sweep, so only the sweep's working says nothing will be missed. Not flowing: no link, a held pass (the flag off, a failed link, a key that will not open), MagickVoice refusing the read (a key without `events.read`, a 5xx), a dropped cursor (until the next good pass), the sweep not running (the e2e stack, MV129), or the read itself failing (`eventsFlowing` throwing reads as not flowing: the poll looks more, never less) |
| MV126 | The status check as the fallback | **Amends MV73, MV74, MV99.** While events flow for the account (MV125), a message MagickVoice accepted is looked at on a **thinned schedule**, by the time since its send: about 15 minutes, 3 hours, 24 hours, and a last look just before 48 hours (`STATUS_CHECK_FALLBACK_AFTER_S`, `nextFallbackCheckAt`: the first mark more than a minute after the look, so a late look is not given a mark it passed), so 4 looks where MV73 made 7, the first 15 minutes after the send rather than 1. The worker's first look is the fallback's when events flow (`firstLookAt`, read once per account per pass), else `statusFirstCheckSeconds` (MV99) as before; each later look's schedule is decided when it is made (`eventsFlowing` read once per account per pass), so a run moves between the two as the sweep starts or stops working. **The bound:** at most `STATUS_CHECK_MAX_LOOKS` (7, the full schedule's) looks a run whichever schedule it was on: the look that reaches it is the last (`nextLookAt` answers null), and a claim past it (a check whose process died and whose lease lapsed) stops the checks without asking. **The hard stop** stays 48 hours after the send (MV73's ceiling): nothing is asked past it. A message still `sent` when its checks end keeps `delivery_status_unchecked` with MV73's line. MV82's fairness and pace are unchanged (the same claim, per account, 50 a pass): the thinned schedule only lowers the reads. No new config: the fallback's marks are fixed, and the e2e stack keeps the full schedule because its sweep never runs (MV129) |
| MV127 | A started automation's fallback look | **Amends MV118.** A `run_automation` run MagickVoice took (`sent`, "Started") is followed by the status check on the thinned schedule (MV126) **always**, flowing or not: the worker writes its first look 15 minutes after the start (`next_check_at`; not for one answered already finished), and each look reads `GET /integrations/v1/automation-runs/{id}` (`getAutomationRun`). Finished (`succeeded`, `failed`, `cancelled`): its outcome as its `automation_run.finished` would write it (MV116: `delivered` "Completed", `failed` `automation_failed` with the code only when code-shaped, `cancelled` `automation_cancelled`), from `sent` only and fenced on the claim's `checks` (`recordAutomationRunCheck`), counted `agency_action_runs_status_moved_total{status}` (`cancelled` added). Still queued or running (or a word this build does not know): looked at again at the next mark. MagickVoice not having it (`not_found`): the checks stop. Any other failure: looked at again at the next mark, its request id kept. At the bound or the hard stop the run **stays `sent` ("Started") with no reason**: an automation may run for days, and "Started" is then the truth as far as Agency knows; no new reason code (the contract and the console are unchanged). So a run never stays "Started" for ever because both the push and the sweep failed: at most 4 looks, none after 48 hours. Runs started before this build keep MV118 (no looks): no backfill of a large table |
| MV128 | Config | The agency block's `automations` keys (`docs/seams.md` §2): `eventsSweepSeconds` (`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, default 60, 10–3600), `eventsPageSize` (`AGENCY_AUTOMATION_EVENTS_PAGE_SIZE`, default 100, 1–100: MagickVoice's page bound) and `eventsMaxPages` (`AGENCY_AUTOMATION_EVENTS_MAX_PAGES`, default 10, 1–100). Blank is unset; anything else outside the bounds refuses to boot. **Amends MV18.** No key for the status check's fallback schedule or its bound: nothing needs them changed |
| MV129 | The e2e stack | Sets `AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS=3600` (`apps/e2e/src/env.ts`): the sweep's first pass waits for its interval, so it never reads `GET /events` during a run. The simulator has no events route, spec 15 pins the exact requests a key made, and spec 16 needs the full schedule's first look (MV99), which it keeps because events never flow there (MV125). A spec of the sweep would add the events route to the simulator and lower the key |

**Amended (2026-11-30)** by this section: MV18 (MV128's keys), MV73 and MV74 (the thinned schedule, the bound and the hard stop, MV126), MV99 (the first look is the fallback's while events flow), MV113 (an event about a send in flight is also read again by the sweep, which keeps its cursor before it, MV121), MV118 (MV127) and §9 below.

## Routes and wire

`packages/contracts/src/api/agency/integrations.ts`; refusals in `packages/contracts/src/errors.ts`
§11. Every route: the session, the tenant context, `agency.integrations.manage`, the account scope,
`Cache-Control: no-store`; the three `POST`s also the flag (MV19), `GET` and `DELETE` not.

| Route | Body | Answer |
|---|---|---|
| `GET /proxy/agency/integrations/magickvoice` | | `{ link: AgencyIntegrationLink \| null }` |
| `POST /proxy/agency/integrations/magickvoice` | `{ api_key }` | 201 `{ link }`; `400 integration_key_invalid`, `409 integration_already_connected`, `422 integration_key_refused`, `503 integration_unavailable`, `503 integration_store_unavailable` |
| `POST /proxy/agency/integrations/magickvoice/verify` | | `{ link }` (the check's result is on it); `404 integration_not_found` |
| `POST /proxy/agency/integrations/magickvoice/rotate` | `{ api_key }` | `{ link }`; `404`, `400`, `422`, `503` as above, `409 integration_mismatch`, `409 integration_changed` |
| `DELETE /proxy/agency/integrations/magickvoice` | | 204; `404 integration_not_found` |
| `PUT /proxy/agency/integrations/magickvoice/signing-secret` | `{ signing_secret }` | `{ link }` (MV108, MV110); `400 integration_signing_secret_invalid`, `404 integration_not_found`, `409 integration_changed`, `503 integration_store_unavailable`; behind the flag |
| `DELETE /proxy/agency/integrations/magickvoice/signing-secret` | | `{ link }` (MV109); `404 integration_signing_secret_not_found`, `404 integration_not_found`; not behind the flag |

The receiver (MV111): `POST /api/v1/webhooks/<provider>/:linkId`, no session, signed by the link's
secret; `200 {received: true}` for every judged event (applied, unchanged, a duplicate, an unknown
run, an event type it does not know), `400` not an event, `401` a bad signature or no secret (one
body), `403` another MagickVoice account's event, `404` no live link, `503` with `Retry-After` an
early event, a secret that will not open, or a failure.

The rule editor's reads (MV77–MV80): `agency.campaigns.write`, the account scope, the flag, `Cache-Control: no-store`.

| Route | Query | Answer |
|---|---|---|
| `GET /proxy/agency/integrations/magickvoice/connections` | | `AgencyIntegrationConnectionsResponse` `{ connections: [{ id, name, channel, status, active, phone_number }], truncated }`; `400 account_scope_required`, `403`, `403 feature_disabled`, `404 integration_not_found`, `422 integration_key_refused`, `503 integration_unavailable`, `503 integration_store_unavailable` |
| `GET /proxy/agency/integrations/magickvoice/templates` | `language` | `AgencyIntegrationTemplatesResponse` `{ truncated, templates: [{ id, name, language, category, status, sendable, unsendable_reason, parameters: [{ variable, label, component, type, example }] }], variables: [{ key, label, source, fact, example, triggers }] }`; `400` (`unknown_query_params`, a bad `language`), and the refusals above |

The run log (MV56–MV63), in `packages/contracts/src/api/agency/automation-runs.ts`: the campaign
Call log's floor and scope (`agency.supervise`, the account scope, the dialer flag, the campaign's tenant and
account), `Cache-Control: no-store`, not behind `agency_automations_enabled` (MV57).

| Route | Query | Answer |
|---|---|---|
| `GET /proxy/agency/campaigns/:id/automation-runs` | `status` (one or more), `rule_id`, `from`, `to`, `attempt_id`, `cursor`, `limit` | `AgencyAutomationRunsPage` `{ rows, next_cursor, limit }`; `400` (an unknown key `unknown_query_params`, a bad value `Validation failed` with the param, `malformed_cursor`), `400 account_scope_required`, `403`, `403 feature_disabled` (the dialer), `404 campaign_not_found` |

`AgencyAutomationRunRow`: MV58's fields; `contact {contact_id, name, phone_e164} | null`,
`whatsapp {template_name, language, connection_id} | null`, `automation {automation_id} | null`; `reason` one of
`AGENCY_ACTION_RUN_REASONS` (phase 2 adds `automations_not_available`, `delivery_status_unchecked`,
MagickVoice's nine 422 reasons and the eight `message_*` delivery failures, each with the console's
words), `detail` only for `AGENCY_ACTION_RUN_DETAIL_REASONS`, at most 300 characters. Never the
payload, the rule's conditions or variables, the idempotency key, or a thrown error's message (MV59).

`AgencyIntegrationLink`: `id`, `provider`, `status` (`connected` \| `failed`), `integration {id, name}`,
`account {id, name}` (MagickVoice's), `key_prefix`, `key_version`, `scopes`, `capabilities`,
`last_verified_at`, `last_checked_at`, `last_error {code, message, retryable} | null`,
`connected_at`, `updated_at`, and `webhook {receiver_url, secret {fingerprint, set_at} | null,
previous_secret_until}` (MV106–MV110; never the secret). A refusal is `{ error, code, message }`, with `reason` and `retryable`
on the two that come from MagickVoice's answer.

## Tests

| Test file | What |
|---|---|
| `apps/server/test/unit/agency/integrations/magickvoice-fetch-transport.test.ts` | The adapter against a local `node:http` server: the request, the identity, every envelope code against the SDK's table (copied as data), the envelope read as the SDK reads it, the key cut from an error body, `Retry-After` by the SDK's rules, the header's request id first, non-envelope bodies by status, an unknown code, a bad 200, the bounds, the timeout (headers and body), a refused connection, one request per call; every messaging operation's request (path, query, an id as one segment, the bearer key, the `Idempotency-Key`, the JSON body, variables left out when none), its answer and request id, a replay, each 422 reason and the keys it names (never a value, the key cut from `details`), and for each operation the envelope by the table, a body that is not its own, a redirect not followed, no retries; the 64 KiB cap on a page; a send's timeout |
| `apps/server/test/unit/agency/integrations/fake-integration-transport.test.ts` | The fake: the SDK's codes, identities, failures per key and per method, calls by key prefix; connections and templates filtered and paged; `sendMessage` in MagickVoice's order, a stored refusal replayed, another request under a key refused, a 402 not stored, each 422 reason; messages moved forward only |
| `packages/domain/test/unit/agency/automation-values.test.ts` | The house-style values: "20 Nov", "20 Nov, 3:00 PM" in the zone, a promised amount grouped with no ₹, the zone's order (MV64) |
| `packages/domain/test/unit/agency/automation-rules.test.ts` (the catalogue) | Each catalogue fact as written, never blank, a value too long skipped, `factAllowedOn`, the catalogue with its triggers and no recording link (MV64–MV67) |
| `apps/server/test/unit/agency/integrations/action-run-status.test.ts` | The run status of a message, `message_<code>`, never backwards, the checks' schedule and ceiling; the status check over doubles: the bounded claim, each move, read and failed ending the checks, a delivered run never moved back, the ceiling, held with the automations off or a failed link, stopped with no link or a message MagickVoice lacks, the fence (MV70–MV74); the fallback (MV125–MV127): the thinned schedule, the bound and the hard stop, the schedule per account's flow (a failed read is the full one), a started automation's look (finished, running, gone, failing); mutation-checked |
| `apps/server/test/integration/agency/action-run-sends.test.ts` | Real Postgres through the fake: a key replaced after a send that timed out but landed (claimed again, no second message), a definite refusal before a Replace key (the new key sends, MV81); a backlog of 5,000 due runs never hiding 20 other accounts' (MV82); the run's key on the send, MagickVoice's id, request id and status kept and the first check due, a 422 reason final, a 5xx and a 402 retried under the same key (and a 402 to the last try), a re-claimed run replayed into one message, a `run_automation` run started under its key with its data, retried and replayed into one run, a `not_found` final (MV117); the status check moving a run through delivered and read, a delivery failure, a backwards write refused in SQL, the fence, the ceiling, the per-account bound (MV68–MV76); mutation-checked |
| `packages/db/test/integration/db/action-run-sends-migration.test.ts` | `0083_action_run_sends.sql` and `0084_action_run_sends_validate.sql`: the columns, every CHECK both ways, added NOT VALID and validated, the due index and the per-account read's plan, the lock timeout, down then up |
| `apps/server/test/unit/agency/integrations/integration-catalog.test.ts` | The rule editor's reads over the fake: the labels, the page bound, the minute's cache and its size bound, the refusals (MV80) |
| `apps/server/test/integration/api/integration-catalog-routes.test.ts` | Both routes through the whole stack: the cache never serving the old account's templates after Disconnect and a connect to another (MV80), `truncated`; the gates in order (an agent and an operator refused, the account scope, the flag), no-store, the key never in a body, no link, the answers' shapes and the catalogue, `?language` and its refusals, the cache, MagickVoice's refusals in the link routes' words, a failed link, tenant isolation (MV77–MV80); mutation-checked |
| `apps/server/test/unit/agency/integrations/integration-messages.test.ts` | The words per code against what MagickVoice means by it |
| `apps/e2e/specs/15-integrations.spec.ts` | Golden: an account admin connects with a key (Connected, the account, scopes, the three features); a revoked key refused with the server's words |
| `apps/e2e/specs/16-whatsapp-after-outcome.spec.ts` | Golden: an agent's outcome sends the template through the real fetch transport to the simulator (the rendered values in house style, `run_<id>` as the `Idempotency-Key`), the Automations tab Sent, then Delivered through the status check; a suppress outcome and a Do Not Call number Skipped, closed calling hours Waiting, none sent (MV42, MV49–MV52, MV64, MV68–MV74); mutation-checked |
| `apps/e2e/test/integrations-sim.test.ts` | The e2e simulator's v1 API through the server's fetch transport: `/me` and the refusals on every route, the reads filtered and paged, the send in MagickVoice's order (the shape before the key, the claim, a replay, `idempotency_key_reused`, each 422 reason and its keys, a stored 422 replayed, a 402 not stored, the capability and the scopes), a message moved forward only; the key never recorded |
| `apps/server/test/unit/agency/integrations/integration-webhook-verify.test.ts` | `verifyWebhook`'s vectors (good, expired, future, at the edge, tampered body, wrong secret, missing and malformed headers, two v1 entries one good, a pinned HMAC), the closed reasons, the envelope's shapes and `other` (MV107); mutation-checked |
| `apps/server/test/unit/agency/integrations/fake-integration-transport-events.test.ts` | The fake's automations, runs with MagickVoice's idempotency, `finishRun`, the events it records and pages, `signedDelivery` read back by the verifier (MV105) |
| `apps/server/test/unit/agency/integrations/integration-event-receiver.test.ts` | The receiver's order over doubles: the link, no secret, one 401 body, the previous secret on a mismatch only, the account, the de-dup, an unknown run, `other`, an early event rolled back, a failure 503; the mappings (MV111–MV116); mutation-checked |
| `apps/server/test/integration/api/integration-events-webhook.test.ts` | Real Postgres through the whole app: the secret's routes (the gates, sealed, the fingerprint and receiver URL, a replace's grace, remove, Disconnect erasing it, the audit) and the receiver end to end (a good event applies; a replay is a 2xx no-op; tampered, expired, future, wrongly signed and unsigned refused; another account's link cannot move this account's run; another message id; forward only; an early event; an automation's finish; the old secret in and after its grace) (MV106–MV116); mutation-checked |
| `apps/server/test/unit/agency/integrations/integration-event-sweep.test.ts` | The events sweep over doubles (MV120–MV124): paging to the end, the cursor moved page by page and read after on the next pass, the page bound, an event about a send in flight keeping the cursor before its page, an apply that throws, a refused cursor write (fenced), a cursor MagickVoice no longer has dropped and counted (and the same refusal with none an error), held on the flag, a failed link, a key that will not open or another link's key, MagickVoice refusing the read, the claim's bounds, nothing secret logged; mutation-checked |
| `apps/server/test/integration/api/integration-event-sweep.test.ts` | The sweep and the fallback on real Postgres through the whole app (MV120–MV127): a missed finish applied and recorded, the cursor and the pass written; pushed then polled and polled then pushed applied once; the cursor moved only past applied events and read after by a new sweep; an event about a send in flight not lost; an expired cursor dropped and counted, then read from the oldest; the claim's fence; two links on two accounts and on one; the flag off, a failed link, a key that will not open, MagickVoice refusing the read; the status check thinned while the sweep works, its bound and hard stop, a started automation's fallback look (finished, still running); mutation-checked |
| `packages/db/test/integration/db/integration-events-cursor-migration.test.ts` | 0088: the columns, the cursor's CHECK both ways, the lock timeout, down then up |
| `packages/db/test/integration/db/integration-signing-secret-migration.test.ts` | 0086 and 0087: the columns, every CHECK both ways, the de-dup key, the purge's index, the cascade, the lock timeout, down then up |
| `apps/server/test/unit/config/magickvoice-config.test.ts` | The config keys: defaults, env, blank as unset, `http:` only for localhost, refusals at boot, bounds |
| `apps/server/test/integration/agency/integration-link-repository.test.ts` | The repository on real Postgres: one live link per account (also racing), tenant and account in every read and write, checks and replaces only over the version read, Disconnect erasing the key |
| `apps/server/test/integration/api/integration-link-routes.test.ts` | The routes end to end on the fake transport: the gates in order (which routes skip the flag pinned: `GET` and `DELETE`), Disconnect with the flag off, the shape check, each MagickVoice refusal's code and words, the key never in a response, row or audit, re-check's three outcomes, Replace key's same-integration rule, Disconnect, tenant isolation |
| `packages/db/test/integration/db/integration-links-migration.test.ts` | `0078_integration_links.sql`: columns, every CHECK both ways, the unique index and its plan, down then up |
| `apps/server/test/integration/api/automation-hooks-routes.test.ts` | The hooks at the station's routes through the real app (MV42, MV43, MV47, MV50): the agent's outcome (on and off, a replay), a suppress outcome, a supervisor on the agent's behalf, an outcome with a DNC mark (skipped as listed, judged after the mark) and a mark with none, an enqueue that throws (the outcome kept), a real Postgres error on the DNC read inside the transaction (the outcome kept, the run `dnc_unavailable`), a transaction failing at COMMIT after the hook (no run), a campaign with no rules (no flag read) |
| `apps/server/test/integration/agency/automation-transition-hooks.test.ts` | The campaign triggers on real Postgres (MV130–MV135): a supervisor's pause, the guardrail's and each carrier pause, the leader's `stopped` and `completed`, each one run on the change's transaction keyed on the row's instant, the pause's reason rendered; a refused change none; the same transition again a duplicate; pause → resume → pause two runs; the Stop press none; a stopped campaign's own run left by the cancel and clear at the send, a pause's run left by the Stop; no rule (or one switched off): no flag read; the flag off; failing open; an enqueue that throws (the change kept, a Stop's cancel too); a COMMIT failure after the hook (neither); mutation-checked |
| `apps/server/test/unit/agency/integrations/transition-hook.test.ts` | `enqueueTransitionRuns` over doubles (MV131): a row with no instant writes nothing and is counted on its site; with its instant the enqueue gets it and the pause's reason; an enqueue that throws is counted |
| `apps/server/test/unit/agency/integrations/transition-hook-load-failure.test.ts` | The hook's module failing to load never refuses the change (MV130 amended): a pause, a completion on the fail-open path and the guardrail's pause land, logged and counted with their site; a campaign with no rule never loads it; mutation-checked |
| `apps/server/test/integration/agency/automation-hooks.test.ts` | The hooks off the routes on real Postgres (MV44–MV48): the reaper's close, the unanswered settle after its stamp, a redial's own end (none), the savepoint, the flag failing open, a transaction failing at COMMIT after the hook (no run), the reaper with no rules (no flag read), Stop cancelling the waiting runs (lapsed leases too; never mid-send, a sent run, another campaign or a transition run), pause and a refused transition cancelling none |
| `apps/server/test/integration/agency/action-run-safety.test.ts` | The safety checks at the enqueue and before the send on real Postgres (MV49–MV55): DNC listed and unreadable, a suppress outcome, quiet hours (the contact's zone, the next opening, not a try), the cap (configurable, the window, in one enqueue, a `sending` run whose `markSent` was lost), the pace (the claim leaving a paced account's backlog for another account's run, and the send), the database's clock, the campaign stopped |
| `apps/server/test/unit/agency/integrations/action-run-safety.test.ts` | `judgeActionRun` over doubles: the order, each stage's verdict, the lines, the pace's next slot, MV98's limit on an unclear send after a Stop |
| `apps/server/test/unit/config/automation-limits-config.test.ts` | The `automations` keys (MV98 and MV99's included): defaults, env, blank as unset, bounds |
| `packages/db/test/integration/db/action-run-safety-indexes-migration.test.ts` | `0082_action_run_safety_indexes.sql`: both indexes, the plans that read them, the lock timeout, down then up |
| `apps/server/test/integration/agency/action-run-unclear-after-stop.test.ts` | MV98 on real Postgres: the send facts' Stop time, an unclear send after a Stop sent again inside the limit and cancelled past it (the configured limit, a run waiting far ahead closed by the sweep at once, a send whose safety read was inside the limit refused by the renewal), the renewal's three answers, the sweep's reach (pending and lapsed only, never in lease, inside the limit, a running campaign, a definite send or a campaign trigger's run; no Stop time counts as past); mutation-checked |
| `packages/db/test/integration/db/action-run-unclear-index-migration.test.ts` | `0085_action_run_unclear_index.sql`: the index, the sweep's plan on it, the lock timeout, down then up |
| `apps/console/src/__tests__/components/automations/RuleEditor.test.tsx` | The rule editor on Purpose & buttons (MV85–MV94): who sees it (the flag off, no link with and without the right to link, the link unreadable, linked), the two reads loading and refused, building a rule in the model, the template's language and why one cannot be sent, a part left unmapped holding the save, fixed text, the values per trigger (an unanswered rule), the id, name and conditions kept on an edit, messages following their button, a `run_automation` rule read-only and kept, the server's keys on their fields, keyboard and focus; mutation-checked |
| `apps/console/src/__tests__/utils/automationRuleForm.test.ts` | The form rules: which rules are edited, a new rule, a template picked, following the buttons, what holds a save, where a key lands, the rules on the wire and as one unsaved change, the other rules in words; mutation-checked |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.automations.test.tsx` | Campaign Settings: the rules sent whole with the edited rule's id and the `run_automation` rule unchanged, none sent with the flag off or no link, Save held on an unmapped part, a refusal's key on its field with the tab brought forward; mutation-checked |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.automations.test.tsx` | New campaign: a message built and sent by Save as draft, held with no template, none offered or sent with the flag off |
| `apps/console/src/__tests__/components/automations/TemplateAutomationsSection.test.tsx` | An account template's Automations section (CT24, CT25): a message per outcome, a `run_automation` rule kept, no link, the flag off, the outcomes card leaving the rules to it |
| `apps/console/src/__tests__/pages/IntegrationsSettingsPage.test.tsx` | The page's states, the shape check, the words, the confirm, who sees it, the flag off (Disconnect only) |
| `apps/server/test/integration/api/automation-runs-routes.test.ts` | The run log on real Postgres through the whole app: the gates (an agent and an operator refused, the account scope, the dialer flag; readable with the automations off), isolation (another tenant's and another account's campaign the 404 of a missing one, a run stamped with another tenant or account never served), paging across pages and microsecond ties, every filter and each refusal, each row's fields (the WhatsApp names from the payload, else the rule; the automation; a campaign trigger; a call that is gone), the number in full to a supervisor on a campaign that hides numbers from agents, no variable value, condition, variable map or idempotency key in the body, and the plans on the campaign index and 0081's; mutation-checked |
| `apps/server/test/unit/agency/integrations/automation-run-log.test.ts` | The query's filters and refusals; the row built field by field (the contact named by the card rule, nothing the read adds reaches the wire) |
| `packages/db/test/integration/db/action-runs-attempt-index-migration.test.ts` | `0081_agency_action_runs_attempt_index.sql`: the definition, the invalid-index refusal, down then up |
| `apps/console/src/__tests__/pages/AgencyCampaignAutomationsPage.test.tsx` | The Automations tab: the status chips in words with an icon, the reason line, customer, rule, time, the table's caption and headers, the status and rule filters, Show more, the empty states and Clear, the flag off, a failed read |
| `apps/console/src/__tests__/components/CallAutomationRuns.test.tsx` | A call's runs on its Call page: read by the call's id, nothing for a call with none or below the floor, the flag off read only for a campaign with runs |
| `apps/console/src/__tests__/components/CampaignTabs.test.tsx` (the Automations tab) | Shown with the flag on with nothing read; off, one one-row read, shown only with runs; current on its own screen |
