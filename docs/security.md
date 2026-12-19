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

Findings F11, F16, F17, F26, F31, F33, F34 and F35. Every change here is either on by default
and changes nothing a running deployment depends on, or off until an operator turns it on in the
order given. Where each switch is turned on: `aws/README.md` "Server credentials",
`DEPLOYMENT.md` 6.1 and `docs/operations.md` "Moving the credential key to KMS".

### Dependencies (F11)

| ID | Ruling |
|---|---|
| SEC120 | **zod 3's array parse is patched** (`patches/zod@3.25.76.patch`, `pnpm-workspace.yaml` `patchedDependencies`). zod 3 has no release with the fix for GHSA-mrhx-c7xc-m3w5: an array over its `.max()` was parsed element by element before the length was checked, so one body near the 10 MB limit cost about 150 MB of heap. Patched, an array over `.max()` (or `.length()`) fails before any element is parsed, and a parse stops after 100 element issues. Both Dockerfiles copy `patches/` before `pnpm install`. Drop the patch when the server moves to zod 4. Guard: `apps/server/test/unit/validators/zod-array-cap.test.ts` |
| SEC121 | **Runtime dependencies upgraded and audited in CI.** ws, fastify, react-router-dom, posthog-js (and so dompurify), vite, vitest and happy-dom, with the transitive fast-uri, cross-spawn, semver, fast-xml-parser and the websocket drivers. `ci.yml` runs `pnpm audit --prod --audit-level=high` on every full run (a lockfile change, the weekly run, `full-ci`). Advisories that do not reach this service are listed with the reason in `pnpm-workspace.yaml` `auditConfig.ignoreGhsas`: zod (SEC120), grpc-js under firebase 11 (a gRPC server flaw; the console imports app and auth only), unzipper under exceljs (a reader flaw; the renderer only writes). An entry leaves the list when its fix lands |

### CI and the release app (F17, F35)

| ID | Ruling |
|---|---|
| SEC122 | **Every action is pinned to a commit**, with its version in a comment (`uses: owner/action@<40 hex> # vX.Y.Z`). A tag can be moved to other code by whoever controls the action; a commit cannot. `.github/dependabot.yml` proposes the moves weekly, grouped. Every workflow sets `permissions`: `ci.yml`, `mobile.yml` and `e2e.yml` read only; `release-please.yml` grants nothing at the top and writes only in its release job. Guards: `tooling/ci-scope.test.mjs` (pins, permissions) |
| SEC123 | **The release APK is built by a job that cannot write.** `mobile-release.yml`'s `apk` job (third-party build code beside the signing key) has `contents: read`; a separate `publish` job, which runs no build code, checks the `.sha256` and attaches the APK to the Release |
| SEC124 | **The release APK is obfuscated** (`--obfuscate --split-debug-info`), and so is `main`'s release compile check. The symbols and the obfuscation map are a 90-day workflow artifact (`<name>-symbols`), never on the Release; a stack trace from a release build is read back with `flutter symbolize` (`docs/mobile.md`, "The release APK"). Class names in the app's own log lines (`runtimeType`) are obfuscated too |

### AWS credentials and storage (F16)

| ID | Ruling |
|---|---|
| SEC125 | **The server can run without a long-lived AWS key.** With neither `AWS_ACCESS_KEY_ID` nor `AWS_SECRET_ACCESS_KEY` set, S3, SQS and KMS use the AWS SDK's default chain: on the Terraform VM, the instance role's short-lived credentials from IMDSv2 (`server_storage_via_instance_role`, which also raises the IMDS hop limit to 2 so the container reaches it). Half a key is refused at boot. The key stays the default, so nothing changes until the two-apply move in `aws/README.md` "Server credentials" |
| SEC126 | **What a leaked key can reach is narrowed.** `bind_access_key_to_server` (off by default, so an apply changes no deployment's reach) makes the static key work only from the VM's Elastic IP or private IP, except for presigned GETs (a browser fetches those, and they expire in 5 minutes). The bucket keeps replaced and deleted versions 30 days (`noncurrent_version_expiration_days`, default 30, was 0), so an overwritten or deleted upload can be restored; it means an erased object's old version lasts up to 30 days more, and S3 can only suspend versioning, never turn it off |

### Images, dev stack and backups (F31)

| ID | Ruling |
|---|---|
| SEC127 | **Images pinned by digest; the dev stack on loopback; dumps encrypted.** The server image's `node:22-slim` base and the production Redis are pinned by `@sha256:` digest, moved on purpose (Dependabot proposes them weekly, `docs/operations.md` "Pinned images"). The dev compose publishes Postgres (a known password) and Redis (none) on `127.0.0.1` only. `DEPLOYMENT.md` "Logs, monitoring, backups" encrypts the pre-release `pg_dump` before it leaves the VM. Guards: `production-packaging.test.ts` (digests, loopback ports, patches copied). Not done: `web.Dockerfile`'s base images (§4's file), and Terraform provider lock files (the registry was out of reach when this was written: run `terraform providers lock` for `aws/terraform`, `aws/state` and `grafana/terraform` and commit the `.terraform.lock.hcl` files, dropping them from `.gitignore`) |

### Credential master key (F33)

| ID | Ruling |
|---|---|
| SEC128 | **The credential master key can live in KMS** (`TELEPHONY_CREDENTIAL_KMS_KEY_ID`, a key ARN; Terraform `enable_credential_kms_key`). Set, each new seal's data key is wrapped by KMS with the sealed row's AAD as the encryption context (`magick-agency:aad`), and the key policy lets the server's identity use the key only with that context key. The env keyring, while still set, opens what it sealed before; `dist/rewrap-telephony-credentials.js` moves every row's data key across (fenced per row on its old key id), after which the keyring leaves the env, so the database URL and the key to its secrets are no longer in one file. A KMS refusal of a bad seal is `CredentialSealError`; an outage propagates and is not read as a bad seal. Off by default: the env keyring is unchanged. Guards: `test/unit/telephony/kms-key-wrapper.test.ts` (fake KMS), `test/integration/scripts/rewrap-telephony-credentials.test.ts` |

### Database role (F26)

| ID | Ruling |
|---|---|
| SEC129 | **The server can run on a role with row rights only.** `DATABASE_MIGRATION_URL`, when set, is the role the pre-boot migration step connects as (same TLS rule as `DATABASE_URL`); `docker/entrypoint.sh` drops it from the server's environment before `exec`. `DEPLOYMENT.md` 6.1 gives the grants: select, insert, update and delete on every table and sequence, default privileges for later migrations, and ownership of the two audit tables, whose monthly partitions the server creates and drops (`audit-partition-maintenance.ts`), so the role also keeps `CREATE` on `public`. It cannot alter, drop or truncate any other table. Unset, everything runs as `DATABASE_URL`, as before. Tried end to end on a scratch Postgres 16 with a non-superuser owner: all migrations, the grants, partition upkeep as the app role, and the refusals. Guards: `migrate.test.ts`, `config.test.ts`, `production-packaging.test.ts` (the entrypoint run with a stub `node`) |

### Per-tenant spend (F34)

| ID | Ruling |
|---|---|
| SEC130 | **Each tenant's usage is counted and an unusual day alerts.** `tenant_usage_dials_total` (a leg the carrier accepted), `tenant_usage_talk_seconds_total` (talk time of ended calls), `tenant_usage_ai_tokens_total` (`kind` prompt or completion; Gemini's thinking added to completion, as billed), `tenant_usage_transcription_seconds_total` and `tenant_usage_emails_total` (recipients Mailjet accepted), each by `tenant_id` only. Counted where it happens: the bridge, the analysis runner when the transcript and the analysis are stored (a failed request is not counted), the Mailjet client for the tenant the sender names. The `tenant-usage` alert group (`agy-tenant-*-unusual`) warns when a tenant's last 24 hours exceed three times its daily mean over the seven days before, with a floor per rule so a new or quiet tenant needs three times the floor. Runbook: `docs/operations.md` "Unusual tenant usage". Not done: no metric counts dials by destination, so international or premium destinations have no alert yet; a destination counter (for example `agency_international_dial_total`, with F4's work in §1) would be its source |

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
