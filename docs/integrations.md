# Integrations: the MagickVoice link

An account admin connects their account to MagickVoice by pasting a MagickVoice integration key.
The server checks the key with MagickVoice's public v1 API, seals it and keeps one live link per
account. Automations that act on MagickVoice after a call (sending a WhatsApp template, starting a
MagickVoice automation) are built on this link; they have their own sections (MV20 onwards).

Status (2026-11-28): phase 1 built on the contracts, the database (`0078_integration_links.sql`), the server and
the console, behind `agency_automations_enabled` (off by default). Checking a key is real (the fetch
transport calls `GET https://api.magickvoice.com/integrations/v1/me`); sending is not: phase 1
sends only through the fake transport. Not yet run against a real MagickVoice account. Test counts
are in the PR.

Rulings MV1–MV19 are below, by section. They are this build's rulings for Manas to confirm.

## 1. What it is

- **MV1. MagickVoice is named as the integration it is.** B17 as amended 2026-11-28 (Manas): the
  console's Settings › Integrations page says "MagickVoice", the server's messages about the link
  name it, and the server may depend on `@magickvoice/sdk` and call its public v1 API at
  `https://api.magickvoice.com`. Nothing links to MagickVoice's site, and no other spelling, host or
  package of the name is used; the brand guards mask exactly these forms, stated once in
  `tooling/brand-allowance.mjs`: the bare name as a whole word, a listed set of in-repo
  identifiers, file names and config keys, `@magickvoice/sdk` (and `/testing`), and the API host
  with at most `/integrations/v1/me`. This doc cites MagickVoice's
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
  The boot keyring check and its metric (`missingKeyIds`, `distinctKekIds`) count the live links'
  master keys with the carrier secrets', so a key that leaves the keyring is reported at boot.
- **MV6. The key is never shown again.** It is never logged, audited or answered; responses, audit
  rows and the fake transport's record carry its prefix (`mvk_live_` and six hex characters) only.
  The adapter's errors never carry the request. The service opens the key only to check it and for
  the automations' outbox (`openKey`).
- **MV7. The key's shape is checked first.** `mvk_live_` and 40 lowercase hex characters
  (`MAGICKVOICE_KEY_PATTERN`), on the server and in the form; anything else is
  `400 integration_key_invalid` and nothing is sent. The form trims what copying adds around a key;
  the server takes the key as sent.
- **MV8. A key is checked with MagickVoice before it is stored.** Connect and Replace key call
  `me(key)` first. A refusal stores and changes nothing: a final one (MagickVoice said no) is
  `422 integration_key_refused`, a passing one (unreachable, too slow, busy, an unreadable reply) is
  `503 integration_unavailable`, each with `reason` (the transport's code), `retryable` and the words
  of MV9.
- **MV9. The server owns the words.** Each transport code maps to one or two plain sentences
  (`agency/integrations/integration-messages.ts`): `unauthenticated` "MagickVoice did not accept this
  key. Check that you copied all of it, and that it has not been revoked."; `capability_disabled`
  "Integrations are not switched on for this MagickVoice account. Ask MagickVoice to switch them on,
  then try again."; `timeout`, `connection_error`, `internal_error`, `service_unavailable` "Could not
  reach MagickVoice. Try again in a minute."; the rest as the table says. MagickVoice's own message is
  never shown.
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
  reason, under the link when there is one). Account-wide, never campaign-scoped. Every key check
  is counted (`agency_integration_checks_total{kind, outcome}`: connect, verify or rotate; ok,
  refused, unavailable, mismatch or unreadable), and every transport failure is logged at warn with
  its code, status, request id, the link, the tenant and the account, never the key.

## 3. The transport port

- **MV15. One port, two transports.** Every call to MagickVoice goes through `IntegrationTransport`
  (`agency/integrations/integration-transport.ts`): `me(key)` and `send(key, request)`, each one try,
  throwing `IntegrationTransportError` with a code from the closed list (the v1 API's twelve and the
  client's `connection_error`, `timeout`, `unexpected_response`, shared with the wire contract in
  `packages/contracts/src/api/agency/integrations.ts`), its status, request id, `retryable` and
  `retryAfterSeconds`. `fake-integration-transport.ts` answers in process (tests and the e2e stack:
  scriptable identities and failures per key or for the next call, every call recorded by key
  prefix, `send` answering `fake_<n>` and the same id for a repeated idempotency key);
  `magickvoice-fetch-transport.ts` calls MagickVoice. `AGENCY_MAGICKVOICE_TRANSPORT` picks one.
- **MV16. The fetch transport is the one file that calls MagickVoice.** `GET
  {baseUrl}/integrations/v1/me` over the global `fetch`, the key as a bearer token, no redirects, no
  retries, aborted after `timeoutMs` with the body read included. A v1 error envelope with a known
  code is that code (retryable for `rate_limited`, `internal_error`, `service_unavailable`, with
  `Retry-After` read as seconds); an unknown code, a body that is not the envelope, or a 200 that is
  not a `/me` body is `unexpected_response` (retryable for 429 and 5xx); no response is
  `connection_error`; too slow is `timeout`. Its `send` throws `invalid_request` (not retryable) in
  phase 1. Phase 2 swaps `@magickvoice/sdk` in by changing only this file: the SDK's errors carry the
  same codes and `createMagickVoiceFetchTransport` keeps its signature.

## 4. Settings › Integrations

- **MV17. The page.** `/settings/integrations`, in the hub's "This account" group, offered to
  whoever holds `agency.integrations.manage` with the agency capability and the flag on (the route
  reads the same gate); search finds it by "integrations", "MagickVoice", "API key", "WhatsApp".
  Not connected: what MagickVoice does here and a password field for the key with Connect ("Checking
  the key…" while it is asked). Connected: the MagickVoice account, the integration, the key's prefix,
  what the key can do in plain words (Send WhatsApp and other messages; Read messages and their
  delivery status; Start automations; Read events (delivery updates, automation results); a scope
  this console does not know as MagickVoice spells it), the capabilities switched on, and when it
  was last checked ("20 Nov, 3:00 PM"), with Re-check, Replace key (a second password field) and
  Disconnect (asked first). A passing failure shows a line that the link still uses the saved key.
  Not working: the server's words for why, with Try again, Replace key and Disconnect. Anyone else
  is told only account admins connect integrations, and nothing is read.

## 5. Config and flag

- **MV18. Config.** The agency block's `magickvoice` keys (`config/blocks/agency.ts`, `docs/seams.md`
  §2): `baseUrl` (`AGENCY_MAGICKVOICE_BASE_URL`, default `https://api.magickvoice.com`; `https:` only,
  `http:` only for `localhost`, no query or fragment; a trailing slash dropped), `timeoutMs`
  (`AGENCY_MAGICKVOICE_TIMEOUT_MS`, default 10 s, 1–60 s) and `transport`
  (`AGENCY_MAGICKVOICE_TRANSPORT`, `fetch` by default, `fake` for tests and the e2e stack, which sets
  it; refused at load with `NODE_ENV=production`, as a missing VoiceLink credential is). The keys are sealed with the voice block's keyring (MV5); no key of its own.
- **MV19. One flag for the page, the routes and the automations.** `agency_automations_enabled`
  (off by default; global, tenant, account; client-exposed; `FF_AGENCY_AUTOMATIONS`). Off, every
  `/proxy/agency/integrations/*` route answers `403 feature_disabled` (after the permission and the
  account scope) and the page is hidden. A link already made stays as it is (its key sealed), so
  turning the flag back on finds it; nothing is sent to MagickVoice while it is off. The page has no
  flag of its own: a link is only worth making where the automations are on, and one flag is one
  thing for a super-admin to turn on.

## Routes and wire

`packages/contracts/src/api/agency/integrations.ts`; refusals in `packages/contracts/src/errors.ts`
§11. Every route: the session, the tenant context, `agency.integrations.manage`, the account scope,
the flag, `Cache-Control: no-store`.

| Route | Body | Answer |
|---|---|---|
| `GET /proxy/agency/integrations/magickvoice` | | `{ link: AgencyIntegrationLink \| null }` |
| `POST /proxy/agency/integrations/magickvoice` | `{ api_key }` | 201 `{ link }`; `400 integration_key_invalid`, `409 integration_already_connected`, `422 integration_key_refused`, `503 integration_unavailable`, `503 integration_store_unavailable` |
| `POST /proxy/agency/integrations/magickvoice/verify` | | `{ link }` (the check's result is on it); `404 integration_not_found` |
| `POST /proxy/agency/integrations/magickvoice/rotate` | `{ api_key }` | `{ link }`; `404`, `400`, `422`, `503` as above, `409 integration_mismatch`, `409 integration_changed` |
| `DELETE /proxy/agency/integrations/magickvoice` | | 204; `404 integration_not_found` |

`AgencyIntegrationLink`: `id`, `provider`, `status` (`connected` \| `failed`), `integration {id, name}`,
`account {id, name}` (MagickVoice's), `key_prefix`, `key_version`, `scopes`, `capabilities`,
`last_verified_at`, `last_checked_at`, `last_error {code, message, retryable} | null`,
`connected_at`, `updated_at`. A refusal is `{ error, code, message }`, with `reason` and `retryable`
on the two that come from MagickVoice's answer.

## Tests

| Test file | What |
|---|---|
| `apps/server/test/unit/agency/integrations/magickvoice-fetch-transport.test.ts` | The adapter against a local `node:http` server: the request, the identity, every envelope code with its status and `retryable`, `Retry-After`, the request id, non-envelope bodies by status, an unknown code, a bad 200, the timeout (headers and body), a refused connection, one request per call, `send` refusing |
| `apps/server/test/unit/config/magickvoice-config.test.ts` | The config keys: defaults, env, blank as unset, `http:` only for localhost, refusals at boot, bounds |
| `apps/server/test/integration/agency/integration-link-repository.test.ts` | The repository on real Postgres: one live link per account (also racing), tenant and account in every read and write, checks and replaces only over the version read, Disconnect erasing the key |
| `apps/server/test/integration/api/integration-link-routes.test.ts` | The routes end to end on the fake transport: the gates in order, the shape check, each MagickVoice refusal's code and words, the key never in a response, row or audit, re-check's three outcomes, Replace key's same-integration rule, Disconnect, tenant isolation |
| `packages/db/test/integration/db/integration-links-migration.test.ts` | `0078_integration_links.sql`: columns, every CHECK both ways, the unique index and its plan, down then up |
| `apps/console/src/__tests__/pages/IntegrationsSettingsPage.test.tsx` | The page's states, the shape check, the words, the confirm, who sees it |
