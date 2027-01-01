# Operations

Running and deploying Magick Agency: which configuration matters and what it defaults to, the
properties a deployment must guarantee, how shutdown, migrations, recordings, Postgres TLS and the
proxy count work, and how each component is versioned and released. Read it before standing up any environment beyond a laptop. For local dev setup
follow the root [`README.md`](../README.md) ("Dev setup"); it is not repeated here. Every default
below was read from `apps/server/src/config/blocks/*.ts` and `apps/server/.env.example` on
2026-10-09. Anything not verified is marked.

## Production packaging

Everything is in `docker/`, built from the repo root:

| File | What it is |
|---|---|
| `docker/Dockerfile` | The server image: Node 24 (`node:24-slim`, pinned by digest: "Pinned images"), the esbuild bundle plus the server's production `node_modules` (`pnpm deploy --prod`), `mpg123` and `sndfile-programs` for clip decoding, the migrations in `/app/migrations`. Runs as `node`, `NODE_ENV=production`, port 3021 |
| `docker/entrypoint.sh` | Runs the migrations (`node dist/migrate.js migrations`, as `DATABASE_MIGRATION_URL` when set: "Migrations"), then `exec node … dist/index.js` without `DATABASE_MIGRATION_URL` in its environment. A failed migration stops the container |
| `docker/web.Dockerfile`, `docker/nginx.conf` | nginx with both UIs: the console on :8080 and the super-admin on :8081. It is also the server's reverse proxy. The build copies the two apps and the source packages they import (`packages/contracts`, `packages/web-ui`) |
| `docker/docker-compose.prod.yml` | `server`, `web` and `redis`, as compose project `magick-agency-prod`. No Postgres (see "Postgres TLS") |
| `docker/.env.example` | The settings to fill in, copied to `docker/.env` (git-ignored) |

```bash
cp docker/.env.example docker/.env      # fill it in
docker compose -f docker/docker-compose.prod.yml up -d --build
```

Compose reads `docker/.env` twice, both automatically. It loads it from the compose file's
directory to fill the `${...}` values (the console build args and the published ports), and
`env_file` passes it to the server as its environment. The compose file sets
`NODE_ENV=production`, `PORT` and `REDIS_URL` itself. Compose parses the file, so put any value
that may contain `$` or ` #` (passwords, secrets, `DATABASE_URL`) in single quotes. Unquoted,
`pa$word` silently becomes `pa`.

The project name differs from the dev stack's (`magick-agency`) on purpose. If they matched,
`pnpm infra:up` or `infra:reset` on the same host would recreate or remove the production Redis
with the dev settings.

**No ffmpeg.** The decoder spawns only `mpg123` (mp3) and `sndfile-convert` (wav/ogg)
(`apps/server/src/audio/decode.ts`), and upload rejects AAC/M4A, the one format that would need
ffmpeg. ffmpeg would add about 395 MB to the image for a format the server does not accept, so the
image leaves it out. `apps/server/test/unit/audio/decoder-toolchain-packaging.test.ts` asserts the
decoder packages and the absence of ffmpeg.

### Pinned images

SEC127 (`docs/security.md` §7). The server image's base (`docker/Dockerfile`, both stages) and the
production Redis (`docker/docker-compose.prod.yml`) are pinned by digest (`image:tag@sha256:…`), so
a rebuild or a new host gets exactly what was tested, not whatever the tag points at that day.
Dependabot (`.github/dependabot.yml`, `docker` and `docker-compose` under `docker/`) opens a
`deps:` pull request when a tag's digest moves, weekly; CI builds and tests it like any change.
Two tag moves are left to a person, and Dependabot is told to ignore them. A Node major
(`node:24-slim`) moves only to an even, LTS release, with `.nvmrc`, `engines` in `package.json`
and every workflow's `node-version` in the same pull request, so CI tests the Node the image runs.
nginx stays on the stable branch (SEC73, an even minor); its next minor is the mainline branch.
A Postgres major (`postgres:19-alpine`, dev and tests only: production's is Supabase's) moves
CI's and `e2e.yml`'s Postgres service with the dev compose, and the dev compose's data volume
gets a new name for the new major (README "Moving to a new Postgres major"). A Redis major
(`redis:8-alpine`) also moves CI's and `e2e.yml`'s Redis service and the dev
compose, and is one-way for the production volume: Redis reads an older major's AOF and RDB, not
a newer one's, so going back means emptying `redisdata` (it holds leases and call tokens, not
business data: do it between calls).
To move a pin by hand, read the tag's current digest and replace it:

```bash
docker buildx imagetools inspect node:24-slim | head -3      # Digest: sha256:…
```

Keep the tag beside the digest: it is what Dependabot and a reader go by. `production-packaging.test.ts`
fails on a `FROM` or the Redis image without a digest. The dev stack (`docker-compose.dev.yml`) is
not pinned, but publishes Postgres and Redis on `127.0.0.1` only: reach them from another machine
through an SSH tunnel, not by opening the ports. `web.Dockerfile`'s bases (Node and nginx) are pinned the same way.

### What nginx serves

The two UIs can't share an origin, because both own `/` and call the API on their own origin
(`VITE_API_BASE_URL` empty; the console's can point at a separate API host instead, B27 and
"API on its own host" below). So each one gets its own server block:

- **:8080, console and carrier.** The SPA, plus a proxy for the console's API prefixes (the dev
  proxy's `API_PREFIXES`) and `/api/*`. `/api/*` is VoiceLink's surface: status webhooks, the PSTN
  media WebSocket and recording playback. That makes `CONSOLE_BASE_URL` this block's public https
  origin, and `VOICELINK_WEBHOOK_BASE_URL` that origin plus `/api/v1/webhooks/voicelink` (a bare
  origin makes every status webhook 404). `/healthz` and `/readyz` are proxied for
  the TLS terminator's health check, and `/client-config` is proxied with the API prefixes: `GET
  /client-config` (public, the mobile app's version gate) and `POST /client-config/uplink-probe`
  (the app's pre-flight upload-speed check: a Firebase bearer required, checked before the body is
  read; `application/octet-stream` up to 65536 bytes, else 413 / 415; 6 per user per rate-limit
  window, else 429; answers `{ "received_bytes": n }` and touches neither Postgres nor Redis beyond
  its rate-limit counters. The app times a 32 KB upload and blocks "Go on duty" below 64 kbps).
  WebSocket upgrades pass through with a 1 h read timeout (station socket, media socket).
  Request bodies up to 513 MB are streamed, not buffered, for the 512 MiB roster CSV.
  `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` are served by nginx
  itself (see "Mobile app links").
- **:8081, super-admin.** The SPA plus `/super-admin/`. The compose file publishes it on
  `127.0.0.1` only, so reach it over an SSH or Session Manager tunnel or a VPN
  (`SUPER_ADMIN_BIND` to change), or publish it through the host's TLS terminator on its own
  domain (`DEPLOYMENT.md` section 8.4; the bind stays loopback).

Every response of both blocks carries the browser security headers: a Content-Security-Policy
written at image build from the built pages and the build's hosts, X-Frame-Options,
X-Content-Type-Options, Referrer-Policy, Permissions-Policy and, over https, HSTS
(`docs/security.md` SEC60–SEC65). A page that will not load something in production with a
"Refused to …" console error is the policy: the fix is the host in the build args or in
`docker/web-headers.mjs`, never a wildcard.

nginx's access log (the web container's stdout) is one JSON line per request with the path only:
no query string, no Referer, and each token segment (invites, join pages, media streams) written
as `:token` (SEC70–SEC72), with `upstream_status` and `upstream_addr`. Its error log (stderr) is
at `crit` (SEC74), so a server that is down or restarting writes nothing there: read the access
log's 502 and 504 lines (`upstream_status`, `upstream_addr`, `upstream_time`) and the server's own
logs instead.

### Mobile app links

The agent invite link (`/agency/join/<token>`) opens the mobile app when it is installed:
Universal Links on iOS, App Links on Android. Both platforms fetch a file from this origin:

| File | Written when | From |
|---|---|---|
| `/.well-known/apple-app-site-association` | `MOBILE_IOS_APP_IDS` is set | `TEAMID.bundle.id`, comma-separated; `applinks` covers ONLY `/agency/join/*` |
| `/.well-known/assetlinks.json` | `MOBILE_ANDROID_CERT_SHA256` is set | `MOBILE_ANDROID_PACKAGE` (default `com.magickagency.agent`) and the SHA-256 fingerprints, comma-separated |

`docker/mobile-app-links.sh` writes them at every start of the web container (the nginx image runs
`/docker-entrypoint.d/*.sh` before nginx), from the web container's environment (the compose file
passes the three variables from `docker/.env`). nginx serves each as `application/json` from an exact
`location`, with no redirect (both platforms refuse one) and no SPA fallback. A file whose variable
is unset or empty, or holds a value that does not validate (a team ID that is not 10 characters, a
fingerprint that is not 32 bytes of hex), is not written, and a stale one is removed, so the path
answers 404 instead of a bad file; the script logs why to the container log and never stops nginx
from starting. Android cannot narrow a domain to a path in `assetlinks.json`: the app's manifest
intent filter names `/agency/join/` itself.

The Android fingerprint is the **Play App Signing** certificate's (Play Console, App integrity), not
the upload key's: Play re-signs the app. Add the upload or a debug key's fingerprint beside it only
for builds installed outside Play. Check after deploying:

```bash
curl -si https://agency.example.com/.well-known/apple-app-site-association   # 200, application/json
curl -si https://agency.example.com/.well-known/assetlinks.json
```

Changing a value needs a restart of `web`, not a rebuild. iOS caches the association through Apple's
CDN, so a change reaches installed apps within a day or so.

**Proxy hops.** nginx serves plain HTTP, so a TLS terminator in front of :8080 is mandatory: a
load balancer, or a host nginx or Caddy. Browsers need a secure origin for the station, and
VoiceLink needs an https/wss base. That gives a fixed chain of client, TLS terminator, nginx,
server, so `TRUST_PROXY_HOPS=2` (the value in `docker/.env.example`). Both directions of getting
this wrong are silent:

- **Set to 1 behind a terminator:** every client resolves to the terminator's address and shares
  one `ip_auth` bucket and one unauthenticated `ip` bucket (the per-user bucket still holds).
- **:8080 reachable without going through the terminator:** a client chooses its own
  `request.ip` by sending `X-Forwarded-For`.

**API on its own host (B27).** The terminator may send a second name (`api.example.com`) to
the same :8080 block. The console, built with `CONSOLE_API_BASE_URL`, then calls that name
cross-origin and the server answers CORS for the origins in `CORS_ALLOWED_ORIGINS`. The chain and
the hop count are unchanged. The super-admin keeps calling its own origin: :8081 is the only block
that proxies `/super-admin`.

So the compose file publishes :8080 on `127.0.0.1` (`CONSOLE_BIND`) for a terminator on the same
host. If the terminator runs on another machine, bind a private interface and firewall the port
to that machine.

The :8081 block **overwrites** `X-Forwarded-For` with the address it saw instead of appending to
it, because it is reached directly over SSH or a VPN. A client-sent header therefore never
reaches the server, and `POST /super-admin/login`'s 5/min limit holds for any hop count. Published
through a terminator, the address it sees is the terminator's: the limit is then one bucket shared
by every admin (and by anyone hammering the login page), and recorded super-admin IPs are the
terminator's. That is the accepted cost of a super-admin domain; the IP allow-list at the
terminator, which a published super-admin domain must have (docs/security.md SEC51), keeps
strangers out of the bucket. The per-address lockout (SEC45) does not depend on the IP.

`apps/server/test/unit/deploy/production-packaging.test.ts` checks four things:

- every server route prefix is proxied from the right block (a missing prefix would get the
  console's `index.html` from nginx);
- the two header policies above;
- the loopback binds;
- the hop count in the example.

`apps/server/test/unit/deploy/web-edge.test.ts` checks the web edge: every location of both blocks
includes its UI's header snippet, `docker/web-headers.mjs` writes the policy from the built pages
and refuses bad hosts, the access log's format and its masks, the error log's `crit` level, and the
pinned nginx image.

nginx re-resolves `server` through Docker's DNS while it runs (`resolver 127.0.0.11`,
`server … resolve`, nginx 1.27.3 or later), so a recreated server container is followed without
restarting `web`.

### Smoke-testing the image locally

Production mode needs a Postgres with TLS and a certificate the server can verify. A throwaway CA
covers that:

```bash
mkdir -p /tmp/pgtls && cd /tmp/pgtls
openssl req -x509 -new -nodes -newkey rsa:2048 -keyout ca.key -out ca.crt -days 2 -subj /CN=smoke-ca
openssl req -new -nodes -newkey rsa:2048 -keyout server.key -out server.csr -subj /CN=pg
printf 'subjectAltName=DNS:pg\n' > ext.cnf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 2 -extfile ext.cnf
chmod 600 server.key && sudo chown 70:70 server.key server.crt    # postgres:19-alpine's uid
```

Next, add a `pg` service to a compose override: `postgres:19-alpine` with
`-c ssl=on -c ssl_cert_file=… -c ssl_key_file=…` and the two files mounted. Make `server` depend
on it. Then set `DATABASE_URL=postgresql://…@pg:5432/…`, `DB_SSL_CA` to `ca.crt`'s text with `\n`
escapes, and placeholder Firebase and VoiceLink values, all in `docker/.env`. Run `up` with both
files. The first boot
logs `MIGRATION 0001_baseline (UP)`, then `migrations complete`, then `magick-agency v<version> listening`.
Later boots log `No migrations to run!`. The server's Postgres sessions show `ssl = t` in
`pg_stat_ssl`. Without `DB_SSL_CA`, the migration step fails with
`unable to verify the first certificate` and the container exits.

## Configuration

The server reads `apps/server/.env` (dotenv, from the working directory) and exits at boot with
every invalid key listed. Only `DATABASE_URL` and `REDIS_URL` are required to boot outside
production.

### Optional blocks (feature flags)

| Set this | To enable | Notes |
|---|---|---|
| `FIREBASE_PROJECT_ID` | Console sign-in. No service account: ID tokens are verified against Google's public keys | **Required in production** (boot refuses). `FIREBASE_AUTH_EMULATOR_HOST` also read |
| `SUPER_ADMIN_JWT_SECRET` (16+ chars; 32+ recommended) | `/super-admin/*` API | Absent: routes not registered. Under 16 the server does not start; under 32 boot logs an error (docs/security.md SEC50). Super-admin sign-in also needs the keyring below (SEC52) |
| `MAILJET_API_KEY`, `MAILJET_API_SECRET` | Invite and completion mail | `MAILJET_FROM_EMAIL` default `noreply@sapionic.ai`, `MAILJET_FROM_NAME` default `Magick Agency` |
| `CONSOLE_BASE_URL` | Invite links | e.g. `https://<console host>` |
| `TELEPHONY_ENABLED_PROVIDERS=voicelink` + `VOICELINK_BASE_URL`, `_USERNAME`, `_PASSWORD`, `_WEBHOOK_BASE_URL` | Real calls | Required whenever VoiceLink is enabled **or** `NODE_ENV=production`. Caller IDs are per campaign (`caller_ids`), not env. `VOICELINK_DEFAULT_COUNTRY_CODE` default `91` |
| `TELEPHONY_CREDENTIAL_KEYS` + `TELEPHONY_CREDENTIAL_ACTIVE_KEY` | Tenant carrier credentials (BYOC, B19), accounts' MagickVoice integration keys (MV5), SIP trunk passwords ([`gossip.md`](gossip.md) GS6) and super-admins' two-step sign-in (docs/security.md SEC42) | Master keyring that seals the credentials super-admins add, the MagickVoice keys account admins paste and each super-admin's authenticator secret (`v1:<base64 32 bytes>,…`). Needed wherever super-admins sign in: unset, a right password answers 503 `mfa_unavailable` and boot logs an error (SEC52). Unset, or no entries after trim (blank, spaces or commas only) = adding a credential is refused and BYOC calls fail closed, and connecting MagickVoice is refused (`503 integration_store_unavailable`). Rotate by adding a new id and making it active; keep old ids listed while secrets or keys are sealed under them (boot logs an ERROR naming a missing one, and `telephony_credential_missing_key_ids` pages through `agy-credential-keyring-missing-keys`). Back it up separately from the database: losing it makes every stored credential and MagickVoice key unopenable (a link is cured by Replace key) |
| `TELEPHONY_CREDENTIAL_KMS_KEY_ID` | The same secrets, under AWS KMS (SEC128) | A symmetric KMS key's ARN (an alias is refused). Set, new seals (super-admins' two-step secrets included) are wrapped by KMS and the keyring above, while set, opens only what it sealed before; once the rewrap script has run the keyring can then go ("Moving the credential key to KMS"). Unset = the keyring alone, as before |
| `PLIVO_WEBHOOK_BASE_URL` (+ the keyring above) | Calls on tenants' own Plivo accounts (B18) | This server's public https origin plus `/api/v1/webhooks/plivo`: Plivo fetches the answer XML and posts status and recording callbacks under it, and opens the media socket on its host. Env only, never tenant data. Unset: every Plivo dial is refused before anything is sent. No Plivo account is configured in env; super-admins add each tenant's as a credential ("Enabling Plivo for a tenant") |
| `TWILIO_WEBHOOK_BASE_URL` (+ the keyring above for tenants' accounts), and optionally `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` | Calls on Twilio ([`twilio.md`](twilio.md)): on tenants' own Twilio accounts, and on the service's own when the pair is set (TW3) | The base is this server's public https origin plus `/api/v1/webhooks/twilio`, no query or fragment: Twilio fetches the call's TwiML and posts status and recording callbacks under it, opens the media socket on its host, and signs each callback over the URL exactly as written. Unset: every Twilio dial is refused before anything is sent. The service's account is optional: the SID (`AC` + 32 lowercase hex) and the Auth Token (32 lowercase hex) are both set or both unset, or the server does not start; unset, the service's Twilio account is not offered on campaigns and a campaign on it is not started (409 `carrier_not_ready`). With `TELEPHONY_ENABLED_PROVIDERS` naming `twilio` all three are required. Tenants' accounts are credentials ("Enabling Twilio"). Not set in production before the staging check has passed (TW30, "Twilio: the staging check") |
| `GOSSIP_BASE_URL`, `GOSSIP_CONSUMER`, `GOSSIP_TOKEN`, `GOSSIP_CALLBACK_SECRETS`, `GOSSIP_WEBHOOK_BASE_URL` | Calls on GosSIP, our own SIP edge ([`gossip.md`](gossip.md)) | All five or none: a part of them stops the boot. The edge's private address; our account id on it; our token (32+ characters); one secret it signs its callbacks with, or two (comma list) while it is rotated; and this server's public https origin plus `/api/v1/webhooks/gossip`. Redis is required once they are set (boot refuses). Each deployment needs an account of its own: two sharing one would remove each other's trunks. Unset: the carrier is not offered, and nothing runs. The trunks themselves are not env: a super-admin adds them ("Enabling GosSIP") |
| `GOSSIP_RECORDING_BUCKET` + `GOSSIP_RECORDING_REGION`, and optionally `GOSSIP_RECORDING_PREFIX` (default: the consumer id and a `/`) | Recordings of calls on GosSIP ([`gossip.md`](gossip.md) GS11), so their playback, transcript and summary | Exactly what the edge is set to for our account. Both or neither, and only with the five above: boot refuses anything else. This server's AWS identity needs `s3:GetObject` and `s3:DeleteObject` on `<bucket>/<prefix>*`. Unset: those calls are not recorded |
| `S3_AUDIO_BUCKET` + `AWS_REGION` (default `ap-south-1`), `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Abandon clips, customer file uploads (CSV and Excel) | Unset: every upload fails ("S3 client not initialized"). Bucket and IAM user per environment: `aws/README.md` |
| `DIALER_ANALYSIS_ENABLED=true` + a transcriber key (`DIALER_TRANSCRIBE_API_KEY` / `GEMINI_API_KEY`, or Sarvam) + an LLM key (`POST_CALL_ANALYSIS_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`, or Azure's) | Post-call analysis worker | `DIALER_TRANSCRIBER` default `gemini`, model `gemini-3.5-flash`, `DIALER_TRANSCRIBE_THINKING_LEVEL` (`minimal`, `low`, `medium`, `high`, `model_default`; unset = `low`; Gemini 3.x only, 2.x keeps thinking off, with a warning; some models refuse `minimal`), `DIALER_TRANSCRIBE_SERVICE_TIER` and `POST_CALL_ANALYSIS_SERVICE_TIER` (unset = `flex`, with 15 min request timeouts; "Cheaper Gemini defaults and the way back" and "Gemini service tier" below); calls under `DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS` (10) are not transcribed, and calls under `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` (unset: 30; `0`: none) are transcribed but not analysed (job `skipped`, `ANALYSIS_TOO_SHORT`; no summary, no talking style reading; the transcript shows on the call; the transcribed seconds still count in the super-admin usage `analysis_audio_seconds`; a call enqueued for a talking style reading before the threshold was set or raised gives its daily-cap place back, see docs/talking-style.md); 8 analysis slots (`DIALER_ANALYSIS_CONCURRENCY`; sizing below), a 512 MiB recording memory budget, a sweep every 60 s. `POST_CALL_ANALYSIS_PROVIDER`: `openai_compatible` (default; `openai` also accepted; any Chat Completions endpoint via `POST_CALL_ANALYSIS_BASE_URL`, `_HEADERS`, `_STRUCTURED_OUTPUT`), `azure_openai`, `gemini` or `anthropic`; model default `gpt-4o-mini` (`anthropic` has none: `POST_CALL_ANALYSIS_MODEL` is required, refused at boot otherwise); `POST_CALL_ANALYSIS_TEMPERATURE` default 0.3, `none` sends none, for models that reject a non-default temperature (`anthropic`: this server sends Anthropic no temperature, so it must be unset or none; a number is refused at boot). `anthropic` reads transcripts only and makes Anthropic a processor of them; `POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS` (default 16000), `POST_CALL_ANALYSIS_ANTHROPIC_THINKING` `off` (default) or `adaptive`, `POST_CALL_ANALYSIS_ANTHROPIC_EFFORT` `low` (default), `medium` or `high`: Anthropic settings, refused at boot unless the primary or the fallback is `anthropic`. This server offers thinking only as these two settings (disabled or adaptive) and always sends an effort; a model that rejects what is sent refuses every request (400, `unsupported_input`): try the model and the settings on staging first. The server sends to `api.anthropic.com` only and ignores the SDK's `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_LOG` and `ANTHROPIC_OPEN_TELEMETRY_*`. A refusal or an answer cut off at the output cap fails the job at once (not retried). `POST_CALL_ANALYSIS_INPUT`: `transcript` (default) or `audio` (the recording is sent with the transcript; `gemini` only, refused at boot otherwise; timeout default 180 s instead of 30 s, 15 min either way on `flex`). `POST_CALL_ANALYSIS_THINKING_LEVEL` (`minimal`, `low`, `medium`, `high`, `model_default`; unset = `low`; `model_default` sends none, the model's default): `gemini` only, refused at boot otherwise; not sent to a pre-3 model (a warning at boot). `POST_CALL_ANALYSIS_FALLBACK_PROVIDER` (`gemini`, `anthropic` or `openai_compatible`, i.e. OpenAI; `_FALLBACK_MODEL`, `_FALLBACK_API_KEY`, `_FALLBACK_TEMPERATURE`; transcript input only) is asked when the primary refuses, fails with an error a retry cannot fix, or fails all three requests (not on a rate limit: "Rate limits" below); it must name another provider or model and have a key, else boot is refused (a blank `_FALLBACK_API_KEY` is unset and takes the shared key; a blank `POST_CALL_ANALYSIS_API_KEY`, by contrast, is an empty key, which disables analysis with a warning at boot, as before); `_meta` then records `fallback_used` and the primary's failure. `POST_CALL_ANALYSIS_THINKING_LEVEL` and `POST_CALL_ANALYSIS_SERVICE_TIER` also apply to a `gemini` fallback (and are then accepted behind another primary). Unset: no fallback. Per tenant it also needs the `agency_call_analysis` flag (default off; `FF_AGENCY_CALL_ANALYSIS` sets the default). Every key: `apps/server/.env.example` |
| `RECORDING_URL_SIGNING_SECRET` (16+ chars) | Stable signed playback URLs | Unset: a random per-process key, so signed URLs break on restart |
| `POSTHOG_ENABLED=true` + `POSTHOG_API_KEY` | Product analytics | Host default `https://us.i.posthog.com` |
| `OTEL_ENABLED=true` + `OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_SERVICE_NAME` | Traces, metrics and logs over OTLP (http/protobuf) | All three or nothing starts (the server warns when only the name is missing). `OTEL_SERVICE_NAME`: `magick-agency` = production, `magick-agency-Staging`, `magick-agency-Dedicated`; anything else (e.g. `agency-dev-<you>`) is not alerted on. Grafana Cloud also needs `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <base64 id:token>`. `OTEL_METRICS_EXPORT_INTERVAL_MS` default 60000. Alert rules and dashboard: `grafana/README.md` |
| `PUSH_FCM_SERVICE_ACCOUNT_JSON_B64` | Mode B on Android: ringing an away agent's phone for an inbound caller ([`inbound.md`](inbound.md) §6.1) | The base64 (`base64 -w0 key.json`) of a service account key of **the Firebase project the app is built for** (Firebase console › Project settings › Service accounts; it must be allowed to send Cloud Messaging messages). FCM HTTP v1: the server signs an assertion, trades it at `oauth2.googleapis.com` for a token (cached 55 min) and posts to `fcm.googleapis.com`. Parsed at boot: an unreadable key fails boot naming the env key, never its value. Unset: Android is not configured, `away_ring` is refused `push_unavailable` and nobody is rung; boot logs `Push senders configured` / `not configured`. Per account it also needs both flags (below). Keep it out of logs and the repo; rotate by generating a new key, replacing the value and restarting |
| `PUSH_APNS_KEY_P8_B64`, `PUSH_APNS_KEY_ID`, `PUSH_APNS_TEAM_ID`, `PUSH_APNS_BUNDLE_ID`, `PUSH_APNS_ENV` | Mode B on iOS (the server side only: the app does not ring yet, IQ64) | All five or none. The base64 of the team's APNs auth key (`.p8`), its key id, the team id, the app's bundle id without `.voip`, and `sandbox` or `production` (no default). **`PUSH_APNS_ENV` must match the builds that register:** `sandbox` for a debug build, `production` for TestFlight and the App Store; a token of the other environment is refused `BadDeviceToken`, which revokes the device and ends its agent's ringing. Sends VoIP pushes over HTTP/2 to `api.push.apple.com` (or `api.sandbox.push.apple.com`) |
| `AGENCY_ROSTER_REPLACE_ENABLED=true` | Roster replace / clear | Leave off: every replace fails until a supersede exists (B15) |
| `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK=true` | Service-account campaigns may use only the organisation's numbers (AN2) | Off until the report is clean ("Service caller-ID check: report, then switch on") |

### Key settings and defaults

| Variable | Default | What it does |
|---|---|---|
| `PORT`, `HOST` | `3021`, `0.0.0.0` | Listen address. See the proxy invariant before leaving `0.0.0.0` |
| `NODE_ENV` | `development` | `production` turns on Postgres TLS and makes Firebase and VoiceLink mandatory |
| `TRUST_PROXY_HOPS` | `1` (min 1) | Number of reverse proxies in front (Q9) |
| `WS_MAX_PAYLOAD_BYTES` | `65536` (min 42708) | Largest inbound WebSocket message on every route; past it the socket closes 1009. Sized in `apps/server/src/utils/ws-limits.ts` |
| `AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS`, `AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE` | `15000` (1000–600000), `200` (1–5000) | The insights rollup job (`docs/insights.md`): how often a pass recomputes the dirty 15-minute buckets, and how many a batch claims. The page's range sections lag the attempts by about one interval; `agency_insights_rollup_dirty_buckets` and `_oldest_dirty_seconds` say how far |
| `AGENCY_CUSTOMER_SEARCH_PER_MINUTE`, `AGENCY_CUSTOMER_SEARCH_TTL_MINUTES`, `AGENCY_CUSTOMER_EXPORT_MAX_ROWS` | `30` (1–10000), `30` (1–1440), `10000` (1–100000) | Customer history (`docs/customer-history.md`): searches and exports a minute per user (CH11, its own bucket besides `RATE_LIMIT_USER_MAX`), how long a search id serves its timeline and export, and the export's row cap (`X-Export-Truncated: true` past it). Timeline pages and `GET /proxy/agency/customers/options` are not charged to the per-minute cap |
| `AGENCY_CAMPAIGN_STATS_CACHE_MS` | `2000` (0–10000) | How long one campaign's stats read is shared between the supervisors polling it (`GET …/campaigns/:id/stats`, every 10 s per open page; `apps/server/src/agency/campaign-stats-reads.ts`). Requests that arrive while the read runs always join it; for this long after it settles it is served as is, so however many supervisors watch one campaign, its contacts and attempts are scanned at most about five times per 10 s (once per viewer before). `0` shares only the read in flight. The campaign's own writes (start, pause, stop, a settings save), a force-available and a completed roster upload drop it at once; contacts arriving (each roster chunk) only stop the read in flight being kept, so an ingest never overlaps two scans. `agency_campaign_stats_reads_total{result="scanned"\|"shared"}` says what it saves |
| `AGENCY_REPORTS_RENDERER`, `AGENCY_REPORTS_SQS_QUEUE_URL`, `AGENCY_REPORTS_CALLBACK_BASE_URL`, `AGENCY_REPORTS_CALLBACK_SECRET`, `AGENCY_REPORTS_CHROME_PATH` | `inline`, unset | Reports (`docs/reports.md`): `inline` renders in process; `sqs` sends runs to the renderer Lambda and needs the queue URL, the server's public base URL (callback `<base>/webhooks/reports/rendered`) and a secret of at least 32 characters (used exactly as written: leading or trailing whitespace fails boot), and the S3 bucket (`S3_AUDIO_BUCKET`), or boot fails; the base URL is scheme and host only. Per tenant it also needs the `agency_reports_enabled` flag (default off; `FF_AGENCY_REPORTS` sets the default) |
| `AGENCY_REPORTS_MAX_DETAIL_ROWS`, `AGENCY_REPORTS_ASSEMBLER_INTERVAL_MS`, `AGENCY_REPORTS_TICK_INTERVAL_MS`, `AGENCY_REPORTS_RENDER_TIMEOUT_MS`, `AGENCY_REPORTS_MAX_ATTEMPTS`, `AGENCY_REPORTS_RETENTION_DAYS`, `AGENCY_REPORTS_TENANT_PENDING_LIMIT`, `AGENCY_REPORTS_USER_PER_MINUTE` | `100000`, `2000`, `60000`, `900000`, `3`, `90`, `5`, `3` | Reports: detail-sheet row cap (RP12), assembler poll, tick, render timeout and sends before `render_timed_out` (RP13), file retention in days (RP8), runs pending per tenant, ad hoc requests per user per minute |
| `AGENCY_LISTEN_MAX_PER_CALL`, `AGENCY_LISTEN_MAX_PER_PROCESS`, `AGENCY_LISTEN_MAX_PER_USER`, `AGENCY_LISTEN_RECHECK_MS`, `AGENCY_LISTEN_TOKEN_TTL_MS`, `AGENCY_LISTEN_FAULT_BUDGET` | `2` (1–5), `20` (1–200), `1` (1–5), `30000` (5000–300000), `60000` (5000–300000), `50` (1–1000) | Live call listening (`docs/listening.md`): supervisors on one call at once (`listen_limit_call` past it), listeners one process carries across its calls (each media worker its own; `listen_limit_server` past it), listens one supervisor holds (a new one past it ends their oldest, `superseded`), how often an open listen re-reads the supervisor's membership from the database and the flags (the longest a missed revocation takes to bite, LS10), how long a grant's single-use socket token lasts, and the frames in a row the tap may fail before it detaches (`tap_error`; 50 is one second of one leg). Per tenant it also needs the `agency_live_listen_enabled` flag (default off, the consent gate). `FF_AGENCY_LIVE_LISTEN=true` sets the default for every tenant: dev/staging only: bypasses the flag policy (LS20 a), no reason, no audit row; boot logs a warning while it is set. Never in production |
| `AGENCY_AWAY_RING_MAX_MS` | `14400000` (4 h; 60000–86400000) | Mode B (IQ67): how long one absence on the `away_ring` break may last, from its start across the rings in it, before the server ends it (`device_away`, a `ring_off` push with `max_age`). It is the Redis key's TTL; the reconcile (boot and every 60 s) ends an absence past it |
| `DIALLING_DEFAULT_CEILING`, `DIALLING_DEFAULT_CALLING_CODES` | `08:00-19:00`; `DEFAULT_PHONE_COUNTRY_CODE`, else `91` | The platform's dialling policy (`docs/security.md` SEC10, SEC14): the hours every outbound call is held to in the customer's time (`HH:MM-HH:MM`, start before end, `24:00` allowed), and the country calling codes calls may go to, comma separated. Production refuses a ceiling wider than 08:00–19:00 and `*` (any country) at start; tests and the e2e stack use `00:00-24:00` (and tests `*`). A super admin sets a tenant's own on its Dialling tab (SEC19) |
| `CORS_ALLOWED_ORIGINS` | unset (no CORS) | Origins allowed to call the API cross-origin, comma separated, bare origins only (`*` refused). Only for the API on its own host (`DEPLOYMENT.md` 7.3, decision B27); the web image is then built with `CONSOLE_API_BASE_URL` |
| `READYZ_DETAIL_TOKEN` | unset (detail off) | Bearer for `GET /readyz?detail=1` ("Health"); at least 32 characters. Plain `/readyz` needs nothing (D13) |
| `DB_POOL_MIN`, `DB_POOL_MAX` | `2`, `30` | pg pool of the server process (the primary, with workers), one for every area. 30 for a 500-agent floor. **Per process**: worker processes open their own pools (`MEDIA_WORKER_DB_POOL_MAX` below; an analysis worker `min(DB_POOL_MAX, DIALER_ANALYSIS_CONCURRENCY + 2)`), and the sum must fit Postgres's `max_connections` with room for migrations and an operator ("Sizing the media workers", *Postgres connections*). Saturation: `db_pool_clients_waiting`, `db_pool_acquire_seconds` |
| `DB_SSL_CA` | unset (Node's roots) | PEM text of a private CA, not a path; `\n` escapes allowed |
| `DB_SSL_REJECT_UNAUTHORIZED` | `true` | Only `true` / `false` parse; `false` is the one opt-out |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS` | `0` (off) | Postgres session timeouts on the server's pools, every process (not migrations): a connection idle inside a transaction is ended, a lock wait fails (55P03), a statement is cancelled (57014). Milliseconds, `0` or `1000` to `3600000`; `0` leaves the role's and database's value (each new connection RESETs it). Turn on in that order with the values in [`db-hygiene.md`](../db-hygiene.md) ("5. Timeouts"): the idle limit above the inbound actions' longest run of carrier requests under a lock, a Re-point whose app is gone: (2 + linked numbers) × `PLIVO_REQUEST_TIMEOUT_MS` on a Plivo credential, (2 + 2 × linked numbers) × `TWILIO_REQUEST_TIMEOUT_MS` on a Twilio one; the lock limit from the lock-wait log; the statement limit only after measuring the longest report read. The report cursor replaces the idle and statement limits for its own transaction with the report's 10-minute deadline (`REPORT_BUILD_TIMEOUT_MS`), or the role's or database's value when lower; never with no limit |
| `REDIS_KEY_PREFIX` | empty | Prefix on every Redis key, and on the cache-invalidation pub/sub channel (`<prefix>cache:invalidate:db<N>`, N the URL's Redis db). Pub/sub is server-wide, not per db, so two deployments on one Redis are separated by a different prefix or a different db |
| `REDIS_COMMAND_TIMEOUT_MS`, `REDIS_MAX_RETRIES_PER_REQUEST`, `REDIS_CONNECT_TIMEOUT_MS` | `2000`, `1`, `2000` | Redis client bounds: a Redis that is gone or stalled fails each command within the timeout (a rejection, so call tokens fail open per Q6, and the agent lease renewer keeps renewing through it). ioredis's defaults took ~10 s to show on `/readyz` and held some requests ~30 s |
| `MAX_CONCURRENT_CALLS` | `1000` | Global guard ceiling: call legs holding a slot, ringing and `ending` included (a 500-call floor holds ~860 at peak; sizing in `config/blocks/voice.ts`). Per-account limits come from super-admin settings, default 5 |
| `VOICELINK_LOGIN_TIMEOUT_MS`, `VOICELINK_ADD_LEAD_TIMEOUT_MS` | `10000`, `15000` | VoiceLink REST timeouts, per request (a 401's retry gets a fresh one; the `add_lead` value also bounds a CDR lookup). A timed-out `add_lead` fails the dial (agent and slots released at once) but may have queued the lead: never retried, the contact's redial deferred 15 min, a late carrier media connect refused and hung up (`voicelink.adapter.ts`, `post`) |
| `PLIVO_CALLS_PER_SECOND` | `2` (1–100) | New calls a second per Plivo account (Plivo's account default), counted across every process in Redis (a sliding 1000 ms window per account: no 1000 ms span admits more). One value for every tenant's account: raise it only when every Plivo account in use allows more. A blank value, here and in the other `PLIVO_*` number settings below, counts as unset and takes the default |
| `PLIVO_DIAL_RATE_MAX_WAIT_MS` | `5000` (0–60000) | The longest a dial waits for a calls-per-second slot; then it is refused unsent (`carrier_rate_limited`), a retryable refusal the dialler treats as back-pressure |
| `PLIVO_REQUEST_TIMEOUT_MS` | `15000` (1000–120000) | Each Plivo REST request (create-call, cancel, hangup, number sync). A timed-out create-call may have placed the call: never retried, the contact's redial deferred 15 min as for VoiceLink. With `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` on, raise that first: an inbound Re-point whose Application is gone holds a transaction open across up to (2 + linked numbers) of these requests ([`db-hygiene.md`](../db-hygiene.md) §5 step 1) |
| `PLIVO_INBOUND_FALLBACK_ANSWER_URL` | empty | The fallback answer URL inbound Plivo Applications get ([`inbound.md`](inbound.md) §3.3): a static XML file hosted off this deployment, fetched with GET, so a caller hears something while this server is down. Empty: this server's own `…/inbound-fallback` route (POST). Absolute `https:`, no fragment, or the server does not start. Read at Enable and Re-point: after a change, Re-point each credential with inbound enabled |
| `PLIVO_RING_TIMEOUT_SECONDS` | `45` (5–120) | How long Plivo lets a dial ring (`ring_timeout`). A call with no answer or terminal callback 30 s past it is ended by the bridge (`ring_deadline_passed`), so a lost callback does not hold its slots and agent to the max duration |
| `TWILIO_CALLS_PER_SECOND` | `1` (1–100) | New calls a second per Twilio account, the service's and each tenant's; a subaccount counts with its parent and the parent's other subaccounts (TW12) (Twilio's account default; Twilio queues dials past its rate rather than refusing them, so our gate keeps under it, TW12). Counted across every process in Redis, as Plivo's. One value for every Twilio account: raise it only when every account in use allows more. A blank value, here and in the other `TWILIO_*` number settings below, counts as unset and takes the default |
| `TWILIO_DIAL_RATE_MAX_WAIT_MS` | `5000` (0–60000) | As `PLIVO_DIAL_RATE_MAX_WAIT_MS`, for Twilio's gate (`carrier_rate_limited`, retryable) |
| `TWILIO_REQUEST_TIMEOUT_MS` | `15000` (1000–120000) | Each Twilio REST request (create-call, hangup, call status, recording, number sync, the inbound TwiML App and number updates). A timed-out create-call may have placed the call: never retried, as Plivo's. With `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` on, raise that first: an inbound Re-point whose TwiML App is gone holds a transaction open across up to (2 + 2 × linked numbers) of these requests, since setting a number's App is two (a lookup of the number by its E.164, then the write; [`db-hygiene.md`](../db-hygiene.md) §5 step 1) |
| `TWILIO_RING_TIMEOUT_SECONDS` | `45` (5–120) | How long Twilio lets a dial ring (`Timeout`); the bridge's ring deadline is 30 s past it, as Plivo's |
| `TWILIO_INBOUND_FALLBACK_URL` | empty | The `VoiceFallbackUrl` inbound TwiML Apps get ([`inbound.md`](inbound.md) §3.3): a static TwiML file hosted off this deployment, fetched with GET. Empty: this server's own `…/twilio/inbound-fallback` route (POST). Empty or an absolute `https:` URL with no fragment (a query is allowed), or the server does not start. Read at Enable and Re-point: after a change, Re-point each Twilio credential with inbound enabled. In production the server warns at boot while a Twilio credential has inbound enabled and this is empty |
| `GOSSIP_RING_TIMEOUT_SECONDS` | `45` (5–180) | How long the SIP edge lets a dial ring |
| `GOSSIP_RECONNECT_WINDOW_MS` | `10000` | Must equal the edge's own media reconnect window ([`gossip.md`](gossip.md) GS14) |
| `CALL_TIMEOUT_SECONDS` | `300` | Guard lease timeout |
| `CONCURRENCY_RECONCILE_INTERVAL_MS` | `300000` | Self-heal reconcile cadence |
| `STALE_CALL_SWEEP_MINUTES` | `30` | Stale bridged-call sweep |
| `RATE_LIMIT_MAX`, `_WEBHOOK_MAX`, `_CARRIER_MEDIA_MAX`, `_STATION_MAX`, `_INTERNAL_MAX`, `RATE_LIMIT_WINDOW` | 2000, 5000, 2000, 3600, 1000, `1 minute` | Rate-limit buckets (`architecture.md`, "Rate limiting and client IP"), sized for ~550 users behind one NAT and ~510 dials a minute (`apps/server/src/api/middleware/rate-limit-defaults.ts`) |
| `RATE_LIMIT_IP_AUTH_MAX` | 20000 | Per-IP bucket for requests carrying a bearer: a call floor behind one NAT (Q9, amended 2026-11-01), the whole signed-in floor's traffic |
| `RATE_LIMIT_USER_MAX` | 600 | Per verified user, charged by the session middleware; the bucket that binds signed-in traffic |
| `MOBILE_MIN_SUPPORTED_VERSION`, `MOBILE_LATEST_VERSION` | `0.1.0`, `0.1.0` | `GET /client-config`; `MAJOR.MINOR.PATCH`, and the minimum may not be newer than the latest (boot refuses) |
| `MOBILE_IOS_STORE_URL`, `MOBILE_ANDROID_STORE_URL` | unset | Store links on `GET /client-config`; https only |
| `VOICELINK_RECORDING_HOSTS` | `recording.app.voicelink.co.in` | Recording fetch allow-list |
| `PLIVO_RECORDING_REDIRECT_HOSTS` | empty | Hosts a Plivo recording fetch may follow a redirect to (exact, no credential); empty follows none (RC4, "Recordings that will not play") |
| `TWILIO_RECORDING_REDIRECT_HOSTS` | empty | The same for a Twilio recording fetch ([`twilio.md`](twilio.md) §2.8): exact hosts, never the first URL, never sent the credential; empty follows none. Whether Twilio answers a recording with a redirect, and to which host, is one of the staging check's questions ("Twilio: the staging check") |
| `DIALER_ANALYSIS_CONCURRENCY` | `8` (1-256) | Analysis jobs in flight in this process; see "Sizing the analysis worker" |
| `DIALER_ANALYSIS_MEMORY_BUDGET_BYTES` | `536870912` (512 MiB) | Recording bytes the analysis slots may hold; at least 2 × `DIALER_MAX_RECORDING_BYTES` |
| `MEDIA_WORKERS` | `0` (0-64) | Media worker processes ([`scaling.md`](scaling.md)). 0 = one process, as before. N = a primary plus N workers that hold the agents' sockets and relay the audio. On 2 vCPUs more than 1 buys little; 500 calls needs more cores whatever the layout (§8.1) |
| `MEDIA_WORKER_HEAP_MB` | `768` | Each media worker's `--max-old-space-size` (the primary keeps the entrypoint's) |
| `WORKER_CRASH_LOOP_MAX` | `5` | More exits of one media worker in 5 minutes makes the primary exit and the container restart (D4) |
| `MEDIA_WORKER_DB_POOL_MAX` | `10` | Each media worker's own pg pool (a worker writes only its own calls' rows; pacing, the sweeps and the API stay on the primary's `DB_POOL_MAX`) |
| `ANALYSIS_WORKERS` | `0` (0-32) | Separate analysis processes, each with its own slots and budget; 0 keeps the slots in the server process. See "Sizing the analysis worker" |
| `AGENCY_TRANSCRIPT_RETENTION_DAYS` | `30` (falls back to `DIALER_TRANSCRIPT_RETENTION_DAYS`) | Transcripts nulled after this |
| `AGENCY_ACTION_RUN_RETENTION_DAYS` | `90` | Automation runs (`agency_action_runs`) that finished longer ago are deleted; pending and sending runs never (`docs/integrations.md` MV39) |
| `AGENCY_RETENTION_DAYS` | `180` (to 3,650) | Customer data (calls, attempts, soft-phone and inbound calls, contacts, roster uploads, analyses, settled DNC messages, removed DNC entries) deleted this long after it settled (docs/security.md SEC100, SEC103; it was unset = kept). A super-admin may set a tenant's own (the tenant page's Data tab). Must be ≥ `RETENTION_MIN_DAYS` (30). See "Retention purge" |
| `RETENTION_PURGE_DRY_RUN` | `false` | `true`: the purge counts what it would delete and deletes nothing (run it once before the first real purge) |
| `RETENTION_PURGE_INTERVAL_MS` | 1 day | Purge cadence (also runs 60 s after boot) |
| `AUDIT_NUMBER_HASH_SECRET` | unset (required in production, ≥ 32 characters) | The key of the keyed hash an audit row holds in place of a customer's number (docs/security.md SEC102). Set once; never rotate it, or old rows stop matching a complaint |
| `AUDIT_RETENTION_DAYS` | `85` (min 30) | Audit partitions older than this are dropped, and listen sessions (`agency_listen_sessions`) go with their month's audit partition: a session is deleted once it started before the first instant (UTC) of the cutoff's month, so it can outlive the cutoff by up to a month (`docs/listening.md` §6, LS16 s); a pass in which a partition drop failed deletes none, and the next pass does both |
| `AUDIT_PARTITION_MAINTENANCE_ENABLED` | `true` | Creates partitions 3 months ahead and drops old ones, daily |
| `INVITE_TOKEN_TTL_DAYS` | `7` (1–90) | Invite expiry |
| `PLATFORM_BRAND_NAME`, `_ACCENT`, `_LOGO_URL` | `Magick Agency`, `#1f3bd6` (the default palette's light `accent-fill`, kept in step by hand), unset | Brand in mail (B17); the accent colours every mail's button or link |
| `LOCAL_CACHE_ENABLED` | `false` | In-process cache layer over Redis (5 s TTL), kept honest by invalidations on `<REDIS_KEY_PREFIX>cache:invalidate:db<N>`. A release that changed the channel's name (the `:db<N>` suffix arrived in one) does not carry invalidations between an old and a new process while both run; each process's own copies still drop, and the others' within the local TTL |
| `LOG_LEVEL` | `info` | |

`apps/server/.env.example` carries the reasoning for the proxy, TLS, recording-host, retention and
Redis settings.

### Sizing the analysis worker

The analysis worker keeps up to `DIALER_ANALYSIS_CONCURRENCY` jobs in flight in this process
and starts the next one the moment a slot frees, so its throughput is slots ÷ minutes per job.
Size it as:

**slots ≈ calls ending per minute × minutes per job**, then cap it by the vendors' rate limits.

- *Calls ending per minute*: only analysed calls count (the `agency_call_analysis` flag on, talk
  time ≥ `DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS`). A call under
  `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` still takes a slot for its transcription but
  makes no analysis request. A floor of N agents on ~3-minute calls ends
  about N ÷ 3 calls a minute; 500 simultaneous calls end ~167 a minute.
- *Minutes per job*: the `dialer_analysis_duration_seconds` stages added up (fetch + transcribe +
  analyze; the *Dialer Analysis Latency* panel). Measure it; the default below assumes 2 minutes.
  Audio input adds a second upload.
- *Vendor limits*: each slot makes about one transcription request per 10 minutes of audio
  (`DIALER_TRANSCRIBE_WINDOW_SECONDS`) and one analysis request (two uploads with audio input).
  Keep slots × requests per job ÷ minutes per job under the key's requests-per-minute quota, with
  headroom for retries. Use a dedicated `DIALER_TRANSCRIBE_API_KEY`.
- *Postgres*: a slot holds a pool connection only for a claim, a heartbeat or the final
  transaction. In the server process the slots share `DB_POOL_MAX` (default 30) with HTTP;
  raise it with large slot counts. An analysis worker process has its own pool of
  `min(DB_POOL_MAX, DIALER_ANALYSIS_CONCURRENCY + 2)`, which counts towards the host's total
  ("Sizing the media workers", *Postgres connections*).

The default of 8 covers about 4 analysed calls a minute at 2 minutes a job (a floor of ~12 agents
on 3-minute calls). At the 500-call target (~167 calls a minute) and 2 minutes a job the queue
needs ~330 slots, more than one process allows (`DIALER_ANALYSIS_CONCURRENCY` accepts 1-256) and
past most single-key quotas: raise the quotas and run more than one analysis process (claims are
`FOR UPDATE SKIP LOCKED`, so processes share the queue safely), or accept a backlog that drains
off-peak.

**Analysis worker processes (`ANALYSIS_WORKERS`).** With `ANALYSIS_WORKERS=K` (0-32, default 0)
the server forks K analysis processes and runs no analysis slot of its own. Each child runs
`DIALER_ANALYSIS_CONCURRENCY` slots under its own `DIALER_ANALYSIS_MEMORY_BUDGET_BYTES` and a heap of
that budget plus 512 MB, so recording buffers and vendor waits stay off the process that serves
calls. Total slots are K × `DIALER_ANALYSIS_CONCURRENCY`. The server keeps the retention purge,
enqueues jobs when calls end and wakes the children over IPC. A vendor rate limit in one child
pauses all of them (the primary relays the pause; each then sends one probe when it ends). A
child that exits is restarted (1 s, 2 s, 4 s, … up to 30 s); its claimed jobs return to the
queue through the stale recovery, without using an attempt. On shutdown each child requeues
its own in-flight jobs (generation-matched) and exits; one that has not exited within 15 s is
killed. 0 is the behaviour before the key existed. Design: [`scaling.md`](scaling.md).

**Memory.** Each slot may buffer a whole recording (up to `DIALER_MAX_RECORDING_BYTES`, 50 MiB)
and upload it, which copies it once more. A slot reserves 2 × that cap on the recording memory
budget (`DIALER_ANALYSIS_MEMORY_BUDGET_BYTES`, default 512 MiB) before it claims a job, and drops
to 2 × the real size once the recording is fetched (to zero once a transcript-only job has its
transcript). A slot that finds the budget spent waits without a claim. The default fits five
worst-case recordings at once, or hundreds of ordinary ones (a 3-minute mono MP3 is 1-3 MB),
next to everything else in a 4 GB heap. The server refuses to start with a budget below
2 × `DIALER_MAX_RECORDING_BYTES`.

**A supervisor's retry.** A failed summary can be asked for again from its call page, or the
Call log's and All calls' failed ones at once, up to 2,000 a press (docs/call-log.md §11). A
one-call retry is claimed like any due job. A bulk retry is claimed only after every other due
job (`bulk_retry_at`, 0099), so it never holds back new calls' summaries, but on a busy server
it can take hours to run through: each job uses a slot like any other, and the queue depth
panels show it. A retry does not fix the cause: while the vendor still refuses (a 503
"high demand" on Gemini's `flex` tier counts as a failure, not a rate limit), a retried job fails
again and spends its new attempts. Fix the cause first, then retry: on Gemini, move both
requests off `flex` (`POST_CALL_ANALYSIS_SERVICE_TIER=standard` for the summary and
`DIALER_TRANSCRIBE_SERVICE_TIER=standard` for the transcript, "Gemini service tier" below).

**Rate limits.** A vendor rate limit (HTTP 429 / `RESOURCE_EXHAUSTED`) requeues the job without
using an attempt and pauses all new claims in this process for 30 s, doubling with each
consecutive pause up to 15 min. After a pause one probe job runs; slots fill again only when it
completes. A rate-limited job is requeued no earlier than the pause. Each pause is logged with
the call refused (`stage`: `transcribe` or `analyze`), the vendor's reason (`vendorReason`,
`vendorCode`, Gemini's `quotaIds`, `vendorRetryAfterSeconds`) and `refusingSince`; from the 8th in
a row (~45 min, no job completed) at ERROR, because by then it is a quota or billing stop rather
than a short limit (alert `agy-analysis-vendor-refusing`). Each process logs its recovery at INFO,
with how long the vendor refused, when a job of its own completes. The count is per process and a
restart sets it back to 0.

With a fallback provider (`POST_CALL_ANALYSIS_FALLBACK_PROVIDER`), a rate-limited primary does
**not** fall back: its 429 goes to the worker as it is, so the breaker pauses and the job is
requeued without an attempt, exactly as without a fallback. Answering every job from the
fallback while the primary refuses would hide a quota or billing stop on the primary (no
pause, no `agy-analysis-vendor-refusing`) and still spend one refused request per job; a primary
out of quota for good is a configuration change (swap the two providers). The fallback is for
calls the primary cannot answer (a refusal, a cut-off answer, three failed requests). When the
primary has failed and the fallback is then rate-limited (a 429, Anthropic's
`enforced_spend_limit_reached` at its spend cap included, or a 402 billing stop such as
Anthropic's `billing_error`), the job ends as it would have
without a fallback: failed at once when the primary's failure was permanent (a refusal, rejected
input, a cut-off answer), else requeued for retry, **using an attempt**. The fallback's rate limit
never reaches the breaker, so the primary's healthy traffic is not paused for it, and the
fallback is not paused either: every job the primary fails asks it once more, one refused (not
billed) request. Watch for it in the job's `error_message` (it names both failures, the
fallback's as `rate_limited`) and in the "Post-call analysis failed on the primary" warnings. When
both fail otherwise, the job takes the more retryable outcome: requeued for retry if either
failure was retryable (a 5xx, a timeout, an unusable answer), failed at once only when both were
permanent; the job's `error_message` names both failures.

**What a fallback can cost.** One attempt asks the primary up to three times and then the
fallback up to three times: up to 6 analysis requests per attempt instead of 3, all of them billed
in the worst case (an answer that is empty or not JSON is billed and asked again; a refusal or a
cut-off answer is billed once and not asked again). A job runs at most
`DIALER_ANALYSIS_MAX_ATTEMPTS` (3) attempts before it fails, so up to 18 billed requests, and at
most `DIALER_ANALYSIS_MAX_ATTEMPTS_TOTAL` (8) in its life (a supervisor's Retry and the stale
recovery included; a rate-limited requeue counts toward neither), so never more than 48. The
transcript is kept from the first attempt, so a later attempt re-asks only the analysis. With
calls the primary answers, a fallback costs nothing: it is asked only after the primary failed.

**What to watch** (dashboard row *Analysis*): `dialer_analysis_slot_utilization` pinned at 1
while `dialer_analysis_queue_depth{status="queued"}` grows means too few slots;
`dialer_analysis_budget_waits_total` rising means the memory budget, not the slots, is the limit;
`dialer_analysis_rate_limit_pauses_total` rising means the vendor quota is;
`dialer_analysis_rate_limit_consecutive_pauses` climbing instead of falling back to 0 means the
vendor is not recovering (a short limit reads 1-3; the alert fires at 8). `dialer_analysis_in_flight`
and `dialer_analysis_memory_reserved_bytes` show the pool itself.

### Cheaper Gemini defaults and the way back

Since 2026-12-07 (`docs/decisions.md` "Cheaper Gemini defaults") every cost setting of the Gemini
transcription and analysis defaults to the cheaper choice. Each goes back with one env var, to
exactly the request made before:

| Setting | Unset (the default) | The way back |
|---|---|---|
| `DIALER_TRANSCRIBE_SERVICE_TIER` | `flex`, with a 15 min `DIALER_TRANSCRIBE_TIMEOUT_MS` | `standard` (sends no tier; the timeout is 180 s again) |
| `DIALER_TRANSCRIBE_THINKING_LEVEL` | `low` on Gemini 3.x | `medium` |
| `POST_CALL_ANALYSIS_SERVICE_TIER` | `flex` when the provider or the fallback is gemini, with a 15 min `POST_CALL_ANALYSIS_TIMEOUT_MS` | `standard` (sends no tier; the timeout is 30 s / 180 s again) |
| `POST_CALL_ANALYSIS_THINKING_LEVEL` | `low` on Gemini 3.x | `model_default` (sends no thinking level: the model's own) |
| `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` | 30: shorter calls are transcribed, not analysed | `0` (every transcribed call is analysed) |

An explicit `DIALER_TRANSCRIBE_TIMEOUT_MS` or `POST_CALL_ANALYSIS_TIMEOUT_MS` wins over either
default. The recording download keeps its own 180 s unless `DIALER_TRANSCRIBE_TIMEOUT_MS` is set:
the carrier is no slower on flex. `POST_CALL_ANALYSIS_INPUT` was already `transcript` by default
(an environment that sets `audio` pays for the recording twice). Go back one setting at a time,
the tier first if transcripts or summaries arrive too late, the thinking level if their quality
drops.

### Gemini service tier

`DIALER_TRANSCRIBE_SERVICE_TIER` (transcription) and `POST_CALL_ANALYSIS_SERVICE_TIER` (analysis
with `POST_CALL_ANALYSIS_PROVIDER=gemini`, or a gemini fallback) take `flex`, `standard` or
`priority`; `flex` and `priority` are sent as the request's `serviceTier` (the SDK puts it at the
top of the request body), `standard`, the API's default, as none. Unset is `flex` (above). Either
one set with a provider other than Gemini (or `DIALER_TRANSCRIBER=sarvam`) is refused at boot
rather than ignored.

`flex` is half the price of standard but lower priority: Google targets 1-15 minutes for a request,
and refuses one while it is short of capacity (it does not move it to standard). So on `flex` the
request timeouts default to 15 min (`FLEX_REQUEST_TIMEOUT_MS`), and this is how the timeouts and
retries treat a slow or refused request:

- **A slow request is a timeout.** A transcription window that does not answer within
  `DIALER_TRANSCRIBE_TIMEOUT_MS` (15 min on flex, 180 s on standard) fails the attempt
  (`TRANSCRIPTION_FAILED`, retryable): the job is requeued with a backoff (30 s, doubling) and the
  next attempt uploads the recording again and starts from its first window, so a long call can pay
  for windows twice. After `DIALER_ANALYSIS_MAX_ATTEMPTS` (3) the job fails. An analysis request
  that does not answer within `POST_CALL_ANALYSIS_TIMEOUT_MS` (15 min on flex; on standard 30 s for
  transcript input, 180 s for audio) is asked twice more in place (2 s, 4 s apart), then the
  attempt fails the same way; the transcript is kept, so the next attempt only re-asks the
  analysis. The worker's stale-claim threshold, max(3 × `DIALER_TRANSCRIBE_TIMEOUT_MS`,
  `POST_CALL_ANALYSIS_TIMEOUT_MS` + 1 min, 5 min) (`staleClaimThresholdMs`: 45 min with the flex
  defaults, 9 min on standard), outlasts both, so a job still waiting on a request is not
  recovered from under it; the price is that a job whose process died waits that long to be
  recovered.
- **Slow requests hold slots.** A job holds its analysis slot while it waits, so on flex the same
  slots get through fewer calls a minute ("Sizing the analysis worker" above): watch the queue on a
  busy day and raise `DIALER_ANALYSIS_CONCURRENCY` (and the memory budget with it), or go back to
  `standard`.
- **A refusal pauses the whole worker.** A refusal that comes back as HTTP 429 /
  `RESOURCE_EXHAUSTED` is a rate limit ("Rate limits" above): the job is requeued without using an
  attempt and every claim in every analysis process pauses, transcription and analysis alike, so a
  flex shortage on one step holds up the other. Any other refusal (a 5xx) is retried like any
  failed request.
- **What to watch** on flex: `dialer_analysis_duration_seconds` by stage, the
  `TRANSCRIPTION_FAILED` and `failed` counts, `dialer_analysis_rate_limit_pauses_total`,
  `dialer_analysis_queue_depth{status="queued"}`, and the `durationMs` of "Post-call analysis
  response" lines.

### Sizing the media workers

`MEDIA_WORKERS=N` moves the agents' station sockets and their calls' audio relay into N
processes, so the relay no longer shares a loop with pacing, webhooks and the API
([`scaling.md`](scaling.md)).

**What it buys.** Each process is one CPU core at most. The relay costs about 35–40 µs of CPU
per relayed frame, and a call is 100 frames a second (50 each way). So:
- 200 calls is about 0.75 of a core;
- 500 calls is about 1.9 cores for the relay alone;
- nginx and the TLS terminator also handle every frame on the same host (not measured here).

**Measured.** From `apps/server/scripts/load/cluster-media-load.ts`: the real server, the mock
carrier, real station sockets, 50 frames a second each way per call, 20 s windows. The machine
is a shared 4-core dev box, and the load generators themselves used 1.1–1.8 of its cores, so
read the ratios, not the absolutes:

| Calls | `MEDIA_WORKERS` | Calls bridged | Primary (or single) loop: ELU, p99 delay | Each media worker: ELU, p99 delay |
|---|---|---|---|---|
| 200 | 0 | 200 | 0.98, 24 ms | – |
| 200 | 2 | 200 | 0.05, 4 ms | 0.59 / 0.64, 6 ms |
| 200, half on the mobile app (`--client 0.5`) | 2 | 200 | 0.05, 5 ms | 0.71 / 0.73, 13 ms (web only, same day: 0.62 / 0.68, 7–8 ms) |
| 500 | 0 | 250, then no more | 1.00, 69 ms | – |
| 500 | 2 | 500 | 0.06, 5 ms | 0.97 / 0.95, 44–62 ms |
| 500 | 3 | 500 | 0.05, 6 ms | 0.88 / 0.81 / 0.90, 23–34 ms |

In every run with workers the primary's loop stays near idle while the workers carry the audio.
One process saturates at 200 calls, and at 500 it cannot bridge more than about 250.

**How many.**
- Leave one core for the primary, nginx, the TLS terminator and Redis:
  `MEDIA_WORKERS = min(vCPUs − 1, ceil(calls ÷ 170))`. 170 calls keeps a worker around 0.6 ELU.
- On 2 vCPUs, `MEDIA_WORKERS=1` keeps the relay off the loop that paces and serves the API. It
  does not raise the call ceiling: the relay still has one core.
- 500 calls needs more than 2 vCPUs whatever the process layout.
- More processes than cores is allowed and logged once at boot (cores, media, analysis,
  primary); they then share cores, and a worker waiting for a core delays its calls' audio.
- Size the RAM for the primary's heap (the entrypoint's 4 GB), plus
  `MEDIA_WORKERS × MEDIA_WORKER_HEAP_MB`, plus the analysis children, plus the Excel upload's
  conversion child while one runs (one at a time: a 1 GiB heap, plus the workbook, up to 512 MiB;
  IM8, `apps/server/src/agency/agency-xlsx-runner.ts`), plus Redis, nginx and the OS. A CSV upload
  is streamed to S3 and holds about 16 MiB whatever its size; at most six customer-file uploads
  run at once on the server and two per organisation, the rest refused 503 `server_busy` or 429
  `uploads_busy` with `Retry-After: 30` (docs/security.md SEC87, SEC88,
  `apps/server/src/agency/agency-upload-gate.ts`).

**Postgres connections.** Every process opens its own pool, so the host can open the sum:

`DB_POOL_MAX` + `MEDIA_WORKERS × MEDIA_WORKER_DB_POOL_MAX` + `ANALYSIS_WORKERS × min(DB_POOL_MAX, DIALER_ANALYSIS_CONCURRENCY + 2)`

The database must allow that plus about 5 (a migration run, the super-admin CLI, an operator)
for the server's role: `max_connections − superuser_reserved_connections`. Two kinds of
connection sit outside the pools, both short-lived, both from the primary: a **cancel**
(`cancelBackend`, `packages/db`) opens a connection of its own for up to about 6 s to stop a
Compare agents read whose client went away or passed its deadline, or a report detail cursor past
its deadline; and the connection the cancel was for is **destroyed**, so the pool may open a new
one while the old backend still finishes its statement (at once when the cancel landed; within the
read's own `statement_timeout`, 3 s at most, when it could not be sent). Compare reads are at most
a sixth of `DB_POOL_MAX` at once (5 of 30) and the report assembler builds one run at a time, so
at worst that is 6 cancel connections and 6 finishing backends beside the pools, for seconds: inside
the headroom of 5 only when few happen at once. On a database or pooler sized to the sum, add 10
for them. With the defaults
the 500-call layout (`MEDIA_WORKERS=3`, `ANALYSIS_WORKERS=2`) is 30 + 3 × 10 + 2 × 10 = 80, plus
5 = 85, which fits a stock Postgres (100, 3 reserved). On Supabase (`DEPLOYMENT.md` 3.3) the
compute size sets `max_connections` (`show max_connections;` in the SQL editor), and the small
sizes allow fewer than 85. Through the shared pooler in session mode the tighter limit is usually
the pooler's *pool size* (*Database settings → Connection pooling*), which the boot check below
cannot see: it reads `max_connections`. Set the pool size to at least the sum plus the headroom,
and check both before raising any of the three. The pools start empty
and grow under load, so a host over the limit boots and runs normally and is refused
connections (`53300 too_many_connections`) only at a peak. So the primary checks the sum at
boot when workers are configured, before it forks any: past the limit it **refuses to start**
(exit 1; decision D12), and the log line names both numbers and the settings to lower. When it
fits it exports `db_connections_planned` (the sum plus the headroom) and
`db_connections_allowed`; `/readyz?detail=1` (with `READYZ_DETAIL_TOKEN`, "Health") shows the numbers on the primary's entry (`db`).
Raise `max_connections` before raising `MEDIA_WORKERS`, `ANALYSIS_WORKERS` or a pool.

**What to watch.** The *Processes* dashboard row shows event-loop utilisation by instance
(`:primary`, `:media0`, …): a worker pinned near 1 needs another core. It also shows child
exits (`agy-cluster-child-crash` warns on any), IPC requests and handoffs. `/readyz?detail=1`
gives the same per-process view on the host.

### Customer history at scale

`apps/server/scripts/bench-customer-history.ts` measures the customer-history search and a later
timeline page through the real service on a seeded 1,000,000-contact tenant, and prints
`EXPLAIN (ANALYZE, BUFFERS)` of every statement with nothing disabled. It is opt-in and never part
of CI: it runs only against `localhost:5436/magick_agency_test_bench` (it drops that database's
schema when it seeds) and refuses any other name or port. How to run it, its settings
(`BENCH_DB_URL`, `BENCH_SEED_URL`, `BENCH_RESEED`, `BENCH_CONTACTS`, `BENCH_RUNS`,
`BENCH_PLANS_FILE`) and the figures of 2026-11-06 are in
[`customer-history.md`](customer-history.md) §4. Rerun it after a change to
`customer-history.repository.ts` or to the indexes it reads.

## Deployment invariants

1. **Redis keeps keys for their TTL.** Turn persistence on (AOF or RDB) and set
   `maxmemory-policy noeviction` (or a `volatile-*` policy with nothing else competing). Station
   tokens, agent and leader leases, and the bridge's call tokens live there. Since Q6, a call token
   that is missing while Redis answers is **refused**, so an evicted key or a non-persistent restart
   cuts a live call's carrier leg and status webhooks; each refusal logs
   `WebRTC WS token missing while Redis answered`. If Redis is down altogether, tokens are accepted
   (a live call is never hard-failed for a Redis outage).
2. **One host, one server container.** Never scale `server`. With `MEDIA_WORKERS` or
   `ANALYSIS_WORKERS` set, the one container runs a primary and the workers it forks
   ([`scaling.md`](scaling.md)). The primary is the only process that runs the reaper, the
   sweeps, retention and partition jobs. A token's Q6 memo is always minted and verified in
   the same worker. A second server container would break all of that.
3. **Reachable only through exactly `TRUST_PROXY_HOPS` proxies.** `request.ip` trusts that many
   `X-Forwarded-For` entries from the right and keys every IP rate-limit bucket. If the port is
   reachable directly, a client can set its own IP and evade the limits; if the real chain has a
   different number of proxies, set the count to match. Bind to loopback or a private interface,
   or firewall port 3021. The production compose file publishes no server port. Its chain is the
   TLS terminator plus nginx, so `TRUST_PROXY_HOPS=2` (see "What nginx serves"). (Fastify 5.12
   fails a numeric `trustProxy` closed, so the count is passed as a hop-count function.)
4. **TLS on only in production.** See "Postgres TLS" below.
5. **Migrations before start.** The image does this on every start; see below.
6. **Stop grace at least 45 s.** See "Shutdown and grace period".
7. **The web image ships with or before the server.** Invite emails link to console pages:
   `/agency/join/:token` for an agent, `/join/:token` for every other role. A console build without
   `/join` sends that link through its `*` route to `/app` and then `/login`, and the single-use
   token is lost. So a server that mails `/join` links needs a web image that has the page.
8. **`MEDIA_WORKERS=0` while any credential has inbound enabled** ([`inbound.md`](inbound.md) §3.2,
   IB8). With media workers on, inbound calls are answered but nobody is put through to an agent:
   every caller to an open route hears the call-back message. The server warns at boot, the
   super-admin credential page says so, `agency_inbound_connect_available` reads 0 and
   `agy-inbound-connect-unavailable` fires as a critical. Mode B's rings are offers of the same connector
   ([`inbound.md`](inbound.md) §6.1), so they need it too.

## Shutdown and grace period

On SIGTERM or SIGINT the server closes HTTP first, then halts pacing (waiting up to 5 s for
ticks in flight), stops analysis, then agency (in-flight campaign-completion mails get up to
30 s, and beside them the report pipeline stops: 20 s at most for its assembler, tick and inline
renders together, `REPORT_PIPELINE_STOP_WAIT_MS`), voice (the bridge hangs up live calls and releases their slots) and platform (audit
buffers flushed), then closes Redis and Postgres (`apps/server/src/index.ts`,
`cluster/shutdown-order.ts`). Docker's default stop grace is 10 s, which would cut the 30 s drain,
so the production compose file sets `stop_grace_period: 45s` on the server. On any other runtime,
give the container at least 45 s. `http closed` is logged once the HTTP close has succeeded, so
the order can be read from the logs. Read it from each line's `time` field rather than the line
order, because stdout flushed at exit can interleave a few lines:

```
shutting down
http closed
Agency dialer runtime stopped
Shutting down audit logger, flushing buffer... / Audit logger shut down
Database pool closed
```

Measured on the image with no calls in flight: `docker compose stop` took 0.7 s, the server exited
0, and the sequence above took 7 ms. A drain that has mail to send can take up to 30 s. Pacing's
`stop()` waits for ticks in flight (`TICK_DRAIN_TIMEOUT_MS`, 5 s) before that drain; a tick that
outlives it is logged, and cannot dial, because every dial site re-checks the engine and the
dialer asks once more immediately before the carrier (a default pending Manas, `decisions.md`
rulings of 2026-10-16/17). 5 s plus 30 s stays inside the 45 s grace.

An Excel upload still being received or converted when the server closes is stopped rather than
waited for (IM8): the upload route's `preClose` hook kills the conversion child and the upload is
answered 503 `server_restarting` with `Connection: close`, so closing HTTP does not wait out the
conversion's 5 minute deadline. The supervisor uploads the file again.

Agents are not returned to the pool on shutdown; after a restart they come back in `break` and must
choose to go available.

**With media workers** (`MEDIA_WORKERS > 0`), the primary orders the shutdown; the workers
ignore SIGTERM and SIGINT. HTTP closes first, then:

1. Pacing halts, before anything drains: ticks are drained (up to 5 s), leases are given up,
   and every worker is told no dial may go out.
2. Together: the media workers drain alongside the completion-notice drain (each worker
   closes its sockets, stops the shard, ends its live calls and exits; one still running
   after 30 s is killed and its slot reaped, so its calls' slots are released at once; one
   that crashes during its drain, any exit but code 0, is reaped the same way), and
   the analysis children requeue their jobs and exit (15 s, then killed).
3. Agency stops, then voice, then platform (the audit buffers flush last).

Typical worst case about 5 s + 30 s plus a few seconds, inside the compose file's 45 s grace.
Before step 1, closing HTTP waits for requests in flight; one forwarded to a media worker is
bounded at 15 s (`core.inject`) and a forwarded carrier webhook at 10 s. Only when such a request
is in flight at SIGTERM AND a worker needs its full 30 s drain can the total pass 45 s; the
container is then killed, which costs what a crash costs (the next boot's startup reap settles
what was left).

The multi-process end-to-end suite (`test/integration/cluster/media-workers.test.ts`) pins that
the whole tree exits 0 inside 45 s, including with live calls on a worker. A worker whose primary dies hangs its calls up within 5 s and exits.
Details: [`scaling.md`](scaling.md) §6.

## Migrations

The baseline, `packages/db/migrations/0001_baseline.sql`, and the numbered migrations after it
(`0002_telephony_credentials.sql`, `0003_agency_attempt_indexes.sql`,
`0004_agency_contacts_in_flight_index.sql`, `0005_softphone.sql`), run in order with node-pg-migrate
from `packages/db`:

```bash
DATABASE_URL=postgresql://... pnpm migrate:up
```

It does not read the server's `.env`. In the image, `docker/entrypoint.sh` runs the migrations on
every start, before the server, through `dist/migrate.js` (`apps/server/src/migrate.ts`). That is
node-pg-migrate's runner with the server's own config and Postgres TLS settings (the CLI cannot
verify TLS, because Q1 keeps TLS parameters out of `DATABASE_URL`). An invalid environment or a
failed migration stops the container before the server starts. Same table (`pgmigrations`) as
`pnpm migrate:up`. `dist/migrate.js`
connects as `DATABASE_MIGRATION_URL` when that is set (SEC129: the schema owner, while
`DATABASE_URL` names a role with row rights only, `DEPLOYMENT.md` 6.1), else as `DATABASE_URL`;
the server then starts without `DATABASE_MIGRATION_URL` in its environment. Outside the image,
`pnpm migrate:up` reads `DATABASE_URL` only: give it the owner's URL
(`DATABASE_URL="$DATABASE_MIGRATION_URL" pnpm migrate:up`).
`0003_agency_attempt_indexes.sql` and `0004_agency_contacts_in_flight_index.sql` build their indexes with plain `CREATE INDEX`
(a migration file runs in one transaction, where `CONCURRENTLY` is not allowed), so writes to
`agency_call_attempts` and `agency_contacts` wait while it builds; that is safe only because the
migrations run before the server starts. `0005_softphone.sql`'s Down section refuses (raises) while
any soft-phone session exists, rather than deleting soft-phone calls' audit trail to restore
`campaign_id NOT NULL`. Run it the same way outside the image. Future
schema changes go in new numbered files; never edit or renumber an applied migration.

## Enabling Plivo for a tenant

Plivo is dialled only on a tenant's own Plivo account (decisions B18–B22, PL1–PL16); the
service's own carrier stays VoiceLink. How a Plivo call flows: [`architecture.md`](architecture.md),
"The voice engine". Once per deployment:

1. `TELEPHONY_CREDENTIAL_KEYS` and `TELEPHONY_CREDENTIAL_ACTIVE_KEY` set ("Optional blocks"), the
   keyring backed up apart from the database.
2. `PLIVO_WEBHOOK_BASE_URL=https://<public host>/api/v1/webhooks/plivo`, the same public host the
   carrier reaches for VoiceLink (nginx already sends `/api/*` to the server). Restart the server.
   Nothing needs setting on Plivo's side: each dial names its own answer and callback URLs. It
   must be an absolute `https:` URL with no query or fragment, or the server does not start.
   While it is unset, Plivo accounts are not offered for campaigns, start and resume of a campaign
   pinned to one answer 409 `carrier_not_ready`, and any Plivo dial is refused before it is sent
   (`carrier_dial_not_sent`, PL12).

Then per tenant:

1. **Add the credential.** Super-admin console → Telephony Credentials → add, for the tenant, the
   Plivo Auth ID and Auth Token. It is checked with Plivo before it is stored and becomes `active`.
   The tenant's Plivo account must allow the destinations it will call (Plivo's geo permissions): a
   dial to a country it does not allow is refused (a 403, which ends that call `failed` and pauses
   nothing, PL1).
2. **Sync numbers.** "Sync numbers" on the credential copies the account's numbers into the number
   inventory, pinned to the credential and assigned to the tenant for every account. The summary
   says what was added, reactivated, taken over, retired, unchanged or skipped, and any conflict (a
   number already registered elsewhere is never taken over, except from a revoked credential of
   the same tenant and the same Plivo account: re-adding an account after revoking its credential
   moves its numbers to the new one, PL5). Run it again after numbers change on the Plivo account.
   Calls placed on the revoked credential keep it, so their recordings are fetched with it until it
   is shredded (no call within the post-call hold), after which they cannot be played. Plivo numbers cannot be added by hand: "Add number" on the phone numbers page
   does not offer a carrier that takes tenant credentials (`takes_tenant_credentials` on
   `GET /super-admin/telephony-providers`) and points here instead. The super-admin console names
   carriers "Alias (Vendor)", e.g. "Pravah (Plivo)" (PL16).
3. **Concurrency.** An account on a single total needs nothing: Plivo calls count against it. An
   account on a per-carrier breakdown (tenant → Service → the account's provider concurrency) needs
   a `plivo` allocation (shown by its alias), or every Plivo dial is refused for capacity
   (`provider_concurrency_limit`, logged "No concurrency is allocated to telephony provider
   'plivo'"): the campaign does not pause, it places no calls. A Plivo call is admitted like any other: global, account and provider
   scopes (B22).
4. **The campaign.** In the console's campaign builder or settings, "Carrier" appears once the
   tenant has more than one carrier account; pick the Plivo account (its alias plus the
   credential's label). The caller IDs offered are then that account's synced numbers. The soft
   phone's untagged calls dial on the carrier account of the caller ID chosen.

**Inbound calls** ([`inbound.md`](inbound.md) §8; IB6, super-admins only). On the credential's
row, the Inbound calls section: **Enable inbound** creates one Application on the tenant's Plivo
account (needs `PLIVO_WEBHOOK_BASE_URL`; host the fallback XML first, `DEPLOYMENT.md` 8.6). Then link
numbers one by one on the Phone Numbers page (a synced number's row → Inbound calls → **Link to
inbound**); the app the number was on is remembered and **Unlink** restores it. Pilot one tenant
first; the whole order is "Setting up inbound calls for a tenant" below. **Check health** compares
the Application with what is stored (the server also checks every Application every 15 minutes:
`agy-inbound-application-broken`); after `url_mismatch`, `app_missing` or a change of
`PLIVO_WEBHOOK_BASE_URL` / `PLIVO_INBOUND_FALLBACK_ANSWER_URL`, **Re-point** (calls already
answered keep working for 24 h on the old token). Check health also names linked numbers moved off
the Application in the carrier's console (and, on Twilio, those on a SIP trunk); Re-point puts a
moved one back and says which (`agy-inbound-numbers-off-app`). Unassigning, retiring or deleting a linked number,
and a sync that retires it, unlink it automatically (each restored at Plivo when possible; the audit
row `phone_number.inbound_unlinked` says `carrier: failed` with the app to put back by hand
otherwise). **Disabling the credential keeps its links and routes**: while it is disabled its callers
hear the closed message (with a Missed row), and enabling it again answers them as before. A
credential with inbound enabled cannot be revoked (409 `inbound_enabled`): unlink its numbers,
**Disable inbound**, then revoke.

**Switching inbound off for a tenant or an account** is the `agency_inbound_enabled` flag (Feature
Flags). With it off, every call to its linked numbers is answered with the closed message by the
carrier (no queue, no stream, no voicemail) and leaves a Missed row ("Inbound switched off"); the
route editor and the queue tiles are hidden, while the Missed list, its voicemails and calls
already taken stay readable and workable, and the inbound summary counts those calls apart from
out of hours. Use it as the kill switch; unlink numbers only to hand them back to their own app.

### Setting up inbound calls for a tenant

The order, once the deployment is ready for inbound (`DEPLOYMENT.md` 8.6: `MEDIA_WORKERS=0`, the
fallback XML hosted off the deployment and `PLIVO_INBOUND_FALLBACK_ANSWER_URL` set):

1. **The credential.** The tenant's Plivo credential is added, `active` and its numbers synced
   (above). On its row, **Enable inbound**, then **Check health**: `ok`. The section must not say
   "Calls can't be put through to agents" (media workers on).
2. **The flag.** Feature Flags: `agency_inbound_enabled` on for the tenant, or only for the pilot
   account. With it off, callers hear the closed message.
3. **The route first, then the link.** The account admin creates a route in the console (Settings
   → Inbound calls): opening hours, the team (pool campaigns), recordings. A number can be added to
   a route only once it is linked, so link the number and have the route take it straight away:
   until a route answers a linked number, its callers hear the closed message, and callers who
   match no contact leave Missed rows no account sees (the number's Inbound panel in super-admin
   counts them, and the numbers list badges such a number "Inbound · no route"). Link on the Phone
   Numbers page (a synced number's row → Inbound calls → **Link to inbound**), then the account
   admin adds it to the route.
4. **A test call.** An agent of the route's pool logged in on the console, available. Ring the
   number from a phone: the agent's station gets the inbound panel and the call connects. Then ring
   with nobody able to take calls (every agent of the pool logged out or on a break): the caller
   goes straight to the route's overflow message, with no "please hold" first: the call-back
   message (the busy message for a withheld or DNC caller), or the voicemail prompt when the
   route's overflow takes voicemail. The Missed calls list has the row ("Nobody free to answer").
   Ring while every agent of the pool is on a call: the hold audio, and after the route's maximum
   wait the same overflow message. Ring out of hours (or with a holiday today): the closed message.
5. **Watch it.** The dashboard's *Inbound calls* row (outcomes, the answer webhook, callers waiting
   and offers, wait time, the share reaching nobody, connect availability and Application health)
   and the `inbound` alert group (runbooks below). The super-admin Usage page counts inbound calls,
   their carrier time and hold time apart from dials.
6. **Optional: ringing away agents' phones (Mode B, Android;** [`inbound.md`](inbound.md) §6.1).
   Once inbound works on screen:
   - **The deployment:** `PUSH_FCM_SERVICE_ACCOUNT_JSON_B64` for the app's Firebase project
     ("Optional blocks" above; `DEPLOYMENT.md` 8.7), the server able to reach
     `oauth2.googleapis.com` and `fcm.googleapis.com`, still `MEDIA_WORKERS=0`. The Android build
     on agents' phones must carry the Firebase defines (`apps/mobile/dev-setup.md`), and a Play
     release needs Play Console's full-screen-intent declaration (App content: the app is a calling
     app); without the permission on Android 14+ a ring cannot fill the locked screen (the app's
     checklist says so).
   - **The flag:** Feature Flags, `agency_inbound_ring_enabled` on for the pilot account (or the
     tenant), beside `agency_inbound_enabled` (`FF_AGENCY_INBOUND_RING` sets the default). Off by
     default; switching it off ends every agent's ringing at the next reconcile (within a minute,
     `flag_off`). It only allows the opt-in: each agent turns "Ring this phone for inbound calls" on
     in the app (Me) and sends a test ring from there.
   - **A test call:** an agent opted in, available, leaves the app (their floor tile reads "Away ·
     rings for inbound"); ring the route's number: their phone rings, Answer puts the caller through
     in the app. Decline, or let it ring 20 s: the caller goes back to the queue and on to the team
     or the overflow; two missed rings in a row stop that phone ringing ("Your phone stopped ringing
     for inbound calls").
   - **Watch:** the dashboard's *Mode B: ringing away phones* row (rings by result, ring to answer,
     push sends by result, away-ring ends by reason, answer to bind, connected callers' wait by
     channel) and `agy-inbound-ring-push-failed` (runbook below). The audit trail has
     `Phone stopped ringing for inbound calls` (with why), ring accepted and declined, and the
     devices' opt-in changes and removals.
   - **Judge the pilot** on "Mode B pilot scorecard" below.


**Automatic pauses.** Three reasons on a campaign's pause say its carrier account cannot dial. The
first two are set on the first refused dial, the third after five in a row; each is written to the activity trail as "Auto-paused" with the reason,
shown on the Insights headline, and logged at ERROR; the contact goes back uncharged. Nothing
resumes the campaign by itself:

- `carrier_auth`: Plivo refused the credential (HTTP 401): its Auth Token was changed or the
  account suspended at Plivo. The refusal also marks the credential `invalid` with its
  `last_error` (only if the secret version that was refused is still the current one), audited
  `telephony_credential.carrier_refused`, so resume answers 409 `telephony_credential_not_active`
  until a super-admin rotates the credential's secret to the current token, or verifies it once
  Plivo accepts it again; both bring it back to `active`. Then a supervisor resumes the campaign.
- `carrier_account_unavailable`: the pinned credential is no longer `active`: disabled, marked
  invalid or revoked. Resume answers 409 `telephony_credential_not_active` until a super-admin
  re-enables or fixes the credential, or the campaign is moved to another carrier account in its
  settings. A keyring fault (no keyring configured, or a secret whose master key is missing,
  `agy-credential-keyring-missing-keys`) pauses nothing: the credential is fine, so each dial on it
  fails as the platform's own failure (the contact is retried a minute later, the soft phone says
  to try again) until the key is restored. Restore the key; nothing needs resuming.
- `carrier_refusing_calls`: the carrier refused five of the campaign's dials in a row with none
  placed in between (PL11): a 4xx other than 401 and 429 (a 403 for a destination the account's
  geo permissions do not enable, an account out of credit, a caller ID it rejects), or a dial not
  sent for the carrier's configuration (`PLIVO_WEBHOOK_BASE_URL` unset). A 5xx from Plivo (an
  outage on its platform) never counts: those dials fail and their contacts are retried, and no
  campaign is paused for it. The refusals are on the
  call rows (`error_code`) and in the `Plivo create call error` / `Plivo dial not sent` log lines.
  Fix the account at Plivo (or the server's configuration), then a supervisor resumes; the
  credential stays `active`, so nothing refuses the resume.

The console tells supervisors to contact support for either (PL15): a tenant's own admins cannot
see or fix a carrier account. A soft-phone call on such an account is refused `409
carrier_account_unavailable` and pauses nothing. A revoke is refused while a campaign that is not
finished (draft, running, paused or stopping) is pinned to the credential; the refusal names up to
five of them (tenant / account, status).

`carrier_dial_refusals_total{provider,kind}` counts dials on a tenant's carrier account (Plivo,
Twilio, VoiceLink) and on the service's Twilio account that placed no known call (`auth_rejected`, `rate_limited`, `outcome_unknown`, `refused`,
`api_refused` for a VoiceLink account that took a fresh login and refused the dial itself with 401,
CR4, and `not_sent` for a dial refused before anything was sent: no webhook base, a malformed
number or caller ID, the API unreachable).
A steady `rate_limited` means the dial rate is above `PLIVO_CALLS_PER_SECOND` (or, with
`provider="twilio"`, `TWILIO_CALLS_PER_SECOND`); dials then wait and retry on the next pacing tick.
A steady `not_sent` is configuration or network: read the `Plivo dial not sent` (or
`Twilio dial not sent: …`) log lines.

A Twilio account's refusals map to the same pauses ([`twilio.md`](twilio.md) §2.6): a 401 on a
tenant's account pauses `carrier_auth` and marks the credential, five 4xx in a row pause
`carrier_refusing_calls` (the refusal reads `Twilio create call error …`), and a 429 or our gate
is back-pressure. On the service's own Twilio account there is no credential to mark: a 401 there
means `TWILIO_AUTH_TOKEN` is wrong or was changed at Twilio; set it and restart.

### Mode B pilot scorecard

**Proposed — pending Manas.** What decides whether the pilot account keeps Mode B, read weekly
from the *Mode B* row (PromQL over the metrics named; `$s` stands for the dashboard's
`deployment_environment` / `service_name` selector). The thresholds are proposals to agree before
the pilot starts, not measured values.

| Measure | How it is read | Proposed bar |
|---|---|---|
| Ring answer rate | `sum(increase(agency_inbound_rings_total{result="answered",$s}[7d])) / sum(increase(agency_inbound_rings_total{result!~"answered_elsewhere\|cancelled\|caller_left",$s}[7d]))`: rings the agent could have answered (a "Stop ringing" during a ring counts as `declined`, IQ83) | at least 0.5 |
| Caller p90 wait, before and after | `histogram_quantile(0.9, sum by (le) (rate(agency_inbound_wait_seconds_bucket{result="connected",$s}[7d])))`, the week before the flag against each pilot week; `agency_inbound_answered_wait_seconds{channel}` splits the pilot weeks by station and push | no worse than before; push p90 within the route's maximum wait |
| Overflow share | `agency_inbound_overflows_total` over `agency_inbound_calls_total`, before and after | lower than before |
| `ring_missed` ends per agent per day | `increase(agency_away_ring_ended_total{reason="ring_missed",$s}[1d])` divided by the agents opted in (the devices with ringing on); the audit trail (`Phone stopped ringing for inbound calls`, why: missed rings) names them | at most 1; an agent above it most days is asked whether ringing suits them |
| Push failures | `agency_inbound_rings_total{result="push_failed"}` over all rings, and `agency_push_sends_total{result!="ok"}` by result; the `agy-inbound-ring-push-failed` alert warns above 0.2 | below 0.02 outside an incident; `invalid` and `unregistered` explained device by device |
| Bind headroom | `histogram_quantile(0.9, sum by (le) (rate(agency_inbound_ring_bind_seconds_bucket{$s}[7d])))` against the 15 s accept grace; `accept_lapsed` in `agency_inbound_rings_total` | p90 below 8 s; `accept_lapsed` below 0.05 of answered rings |

## Enabling Twilio

Twilio is dialled on the service's own Twilio account, on a tenant's own Twilio account, or both
([`twilio.md`](twilio.md), TW1–TW33, default pending Manas). A call flows as Plivo's: the carrier
fetches TwiML from our answer URL, streams μ-law audio to our socket, and posts status and
recording callbacks. Every request goes to `api.twilio.com` (TW5: accounts homed in another Twilio
region are not supported, nor a number whose inbound calls are routed to another region).
**Do not set `TWILIO_WEBHOOK_BASE_URL` in production before the staging check below has passed**
(TW30, §5 Q7). A release carrying `0095_twilio_active.sql` may go to production: while the base is
unset, every Twilio dial is refused before anything is sent, no Twilio account (the service's or a
tenant's) is offered for campaigns and a campaign on one is not started (409 `carrier_not_ready`),
and enabling inbound on a Twilio credential is refused (`inbound_unconfigured`).

Once per deployment:

1. `TWILIO_WEBHOOK_BASE_URL=https://<public host>/api/v1/webhooks/twilio` (the same public host as
   the other carriers; nginx already sends `/api/*` to the server). Restart. Nothing is set on
   Twilio's side for outbound: each dial names its own TwiML and callback URLs. The media socket's
   URL carries its token in the path (`…/webrtc-call/:id/pstn-stream/<token>/<worker>`, TW8),
   redacted in our own log lines and request logs; a proxy or load balancer in front that logs
   request paths logs it too, so turn path logging off there for `/api/v1/webrtc-call/`.
2. **The service's own account (optional, TW3).** `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`
   (Twilio console → Account info; a subaccount works too and is the better choice, TW4, but its
   calls a second are counted with its main account's and every other subaccount of it registered
   here, TW12). Both or neither. Set, the service's Twilio account appears in the campaign's
   "Carrier" choice; numbers on it are added by hand in super-admin (Phone Numbers → Add number →
   Twilio, no credential, TW16). Its recordings are fetched with the same pair.
3. For tenants' accounts, the keyring, as for Plivo ("Optional blocks").

Per tenant, the steps of "Enabling Plivo for a tenant" with Twilio's words:

1. **Add the credential.** Super-admin → Telephony Credentials → add, for the tenant, the Account
   SID and the Auth Token (API keys are not accepted: they cannot check a signature, TW4). It is
   checked with Twilio before it is stored. The tenant's account must allow the destinations it
   will call (Twilio's geo permissions).
2. **Sync numbers.** The account's voice-capable numbers, read page by page; verified caller IDs are
   not synced (TW17). Conflicts and takeovers as Plivo's (PL5).
3. **Concurrency.** An account on a per-carrier breakdown needs a `twilio` allocation, as Plivo's;
   a credential's own cap (CR13) applies too.
4. **The campaign.** Pick the Twilio account in "Carrier". A campaign on the service's account
   refuses a number pinned to a tenant's credential (CR9).

**Inbound** (tenants' own accounts only; a number on the service's account cannot be linked,
`not_synced`, TW21), as "Setting up inbound calls for a tenant" with `MEDIA_WORKERS=0`: host the
fallback TwiML and set `TWILIO_INBOUND_FALLBACK_URL` (`DEPLOYMENT.md` 8.9), then **Enable inbound**
on the credential (one TwiML App, named `inbound-<credential id>`), **Check health** `ok`, the flag,
the route, then **Link to inbound** per number (sets its `VoiceApplicationSid`; Unlink puts back the
one it had). Check health, Re-point, Disable and the `agy-inbound-*` alerts work the same for both
carriers; where the logs and alerts say Application, read Twilio's TwiML App.

### Twilio: the staging check

TW30: before `TWILIO_WEBHOOK_BASE_URL` is set in production. On staging, with a real Twilio account
(a subaccount is best, its numbers on the US1 region) added as a tenant credential and, on a second
pass, set as the service's pair. Write down what was seen; a fact that differs from
[`twilio.md`](twilio.md) (the facts marked "to confirm") goes back to the plan before Twilio is
switched on. A step that needs a 503 or a delay in front of a route uses a test proxy on staging
only.

1. **Recording media.** A recorded call: play it in the console and let the analysis run. Read the
   `recording-proxy` logs for the call: did `api.twilio.com` answer the `.mp3` itself, or redirect,
   and to which host? Twilio's documentation does not say. A `redirect_refused` with a stable
   `redirectHost` that Twilio documents as its own goes on `TWILIO_RECORDING_REDIRECT_HOSTS`; never
   list a host the logs did not name. If it redirects, every Twilio playback and analysis fetch
   fails until that is set: do this step first.
2. **Hangup while ringing, queued and ended.** Start a campaign call to a phone you hold and end it
   from the agent station before answering. The phone must stop ringing within a few seconds and
   the call row end cancelled. This confirms that `Status=completed` ends a ringing call (§2.3). If
   it keeps ringing, stop and report: the adapter must change. Read the server log for the call:
   did Twilio answer the `Status=completed` 200, or 400 with 21220 (then a `Status=canceled`
   follows it)? Do the same once while the call is still queued (dial two calls within a second on a
   1-a-second account), and once on a call that has just ended (send `Status=completed` by hand with
   `curl` and the test account's pair), and write down all three answers.
3. **Customer hangs up, agent hangs up.** One answered call of each, with audio both ways; the
   customer's hangup ends the call `pstn_stream_stopped`.
4. **Number paging.** On an account with more than 100 numbers (a sync reads 100 a page),
   **Sync numbers** and check every voice number arrived once, and that no log line says
   "Twilio sent a next page that is not this account’s number list".
5. **Spoken messages.** An inbound call out of hours and one with nobody free: the closed and
   call-back messages are spoken clearly in British English (`<Say language="en-GB">`, no voice
   named, so the account's default text-to-speech voice is used). Note the account's Text-to-Speech
   setting; if the voice or language is wrong, or the `<Say>` fails (an error in Twilio's call log
   and the caller hears nothing), report it: the TwiML must then name a voice. Change nothing by hand.
6. **Withheld callers.** Ring a linked number from a phone with its number withheld, out of hours.
   Twilio's call log shows the `From` it sent: it must be one of the five keypad numbers of
   [`twilio.md`](twilio.md) §2.10, or not a number at all. The call's `from_e164` in
   `agency_inbound_calls` must be NULL and its Missed row must have no number. Write down which
   `From` arrived.
7. **One full inbound call.** Enable inbound on the credential, link a number, ring it: the agent's
   station gets the inbound panel, the call connects with audio both ways, the route records it,
   and the recording plays and is analysed. This is the first proof on a real call of the inbound
   recording's callback on the outbound recording route (§2.8). The log must say "Inbound call
   limited on the carrier at the bind", not "Inbound call not limited on the carrier": Twilio took
   `TimeLimit` on a live call.
8. **Where `TimeLimit` counts from.** On a test call to a phone you hold, live for 2 minutes, send
   `POST …/Calls/{sid}.json` with `TimeLimit=180` by hand. If the call ends about a minute later,
   Twilio counts from the call's start, as the code assumes; if it runs 3 more minutes, it counts
   from the update, and `limitCallDuration` must change. Write down the largest `TimeLimit` Twilio
   accepts if it refuses 86400.
9. **The answer URL's timeout.** With a delay in front of the inbound answer route, ring the linked
   number with the delay at 3 s, then 6 s, then 12 s: from which delay does the caller hear the
   fallback (Twilio fetched the `VoiceFallbackUrl`)? It must be above our 4 s answer budget
   (`agy-inbound-answer-slow` assumes so). Do the same for the outbound answer URL at 3 s: the call
   must still connect.
10. **Fallback.** With the fallback TwiML hosted, stop the server briefly and ring the linked number:
    the caller hears the fallback message.
11. **Live listening** on one outbound call: both legs heard.
12. **Callbacks answered 5xx** (TW9, TW31, TW32). With a test route answering 503 once in front of
    each of the four callback URLs that carry the connection overrides (an outbound call's status
    callback, an outbound recording's callback from the TwiML, an inbound recording's callback from
    the Recordings API, and the inbound App's status callback), make a recorded call of each kind:
    Twilio must post each callback again within seconds, and the call row must get its hangup and
    recording from that retry (no `Recording callback never came` line).
13. **A recording callback that never comes** (TW31). With the test route answering 503 to every
    try of one call's recording callback, the recording must still be on the call within 5 minutes
    of its end, fetched by the recovery pass (`Recording callback never came` in the log). This is
    the only check of the real answer of `GET …/Calls/{sid}/Recordings.json`.
14. **A number on a SIP trunk** (TW33). On an account with an Elastic SIP Trunk, attach a linked
    number to it in Twilio's console. Its `voice_application_sid` must read empty afterwards (Twilio
    cleared our App); a call to it must reach the trunk; the credential's health check must name it,
    the next health pass log it ("Numbers linked to inbound are attached to a SIP trunk") and
    `agency_inbound_numbers_on_trunk` read 1. **Unlink** it: it must stay on the trunk (audit
    `carrier: 'skipped_on_trunk'`). **Link** must then refuse it. Link a second number, attach it to
    the trunk, then take it off the trunk in the console: its `voice_application_sid` must still read
    empty (taking it off does not give the App back; if it does, write that down), the health check
    must name it under `numbers_off_app`, and the next pass log it ("Numbers linked to inbound are
    not on the inbound app") and `agency_inbound_numbers_off_app` read 1. **Re-point**: it must say
    the number was put back on the inbound app, the number must read our App, and a call to it must
    reach us. Take the first number off the trunk and link it again to finish.
15. **A number routed to another region.** Change the inbound processing region of a linked number to
    IE1 in Twilio's console and ring it: is the answer callback refused (signed with another
    region's token), and if not, are the recording and the hangup refused 404? Write down what was
    seen, then put it back on US1. Nothing in the code handles this (TW5).
16. **One full outbound call on the service's account** (the second pass): steps 1, 2, 3 and 12
    (the outbound callbacks).
17. **Subaccounts and the calls a second** (TW12). Two subaccounts of one parent, each at Twilio's
    default of 1 a second: with `curl` and each one's own pair, send one create-call on each in the
    same second (outside our gate, to phones you hold), then two more on the parent. Read
    `queue_time` on each answer and the `ringing` times in Twilio's call log. If the second of a
    pair is held about a second, the parent's rate is shared and the gate's owner key stays (it
    counts a subaccount in its parent's window); if no call is held, each subaccount has its own
    rate and the owner key can go. Write down which, and the account's rate as Twilio shows it.

Then Disable inbound and revoke the test credential (or keep it for the next check), and record the
result in [`status.md`](status.md), "Twilio, on the service's account and tenants' own". Only then
may `TWILIO_WEBHOOK_BASE_URL` be set in production.

## Enabling GosSIP

GosSIP is our own SIP edge as a carrier ([`gossip.md`](gossip.md)). Off until its settings are in env.

1. **At the edge, its operator:** make an account (a consumer) for this deployment alone, with its
   token and callback secret; set its default callback URL to `<GOSSIP_WEBHOOK_BASE_URL>/events`; allow
   exactly these two URL prefixes, on a public host that no other account there uses:
   - `https://<public host>/api/v1/webhooks/gossip/` (`GOSSIP_WEBHOOK_BASE_URL` with a `/` after it)
   - `wss://<public host>/api/v1/webrtc-call/` (the audio)

   A proxy that serves the API under a path of its own puts that path before `/api` in both. And let
   this server reach the edge's private control port.
   **Keep both hosts' clocks synchronised** (NTP or chrony, running and enabled on each): a signature
   made more than 5 minutes from the reader's clock is refused.
2. **Here:** set the five `GOSSIP_*` values ("Optional blocks" above) and the credential key (the
   keyring or KMS), which seals the trunks' passwords, and recreate the server. Boot refuses a part of
   the settings, and the settings without Redis.
3. **Super-admin › SIP Trunks › Add trunk:** the trunk's server, how it knows us, how many calls at
   once and how fast. Reserve it for a tenant or share it; that cannot be changed later. Saving sends it
   to the edge at once, and the list says what became of it.
4. **The firewalls, by a person:** nothing here opens one. The trunk's addresses must be allowed to
   reach the edge (SIP and audio), and the provider must allow the edge's public address. Until both
   are done the trunk reads "Not answering".
5. **Super-admin › Phone Numbers › Add number:** choose the carrier and the trunk, then assign the
   number to its tenant. The provider must accept the number as a caller ID on that trunk. "Move to
   another trunk" on the number changes it later; calls in progress stay where they are.
6. **One test call before any campaign:** from a soft phone, on that number, to a phone in your hand.
   It rings; you answer; **each side hears the other**; hanging up on either side ends it on both.
   Silence, or a call that drops the moment it is answered, means our audio or callbacks are refused:
   see `agy-gossip-signatures-refused`. Do the same after a change to the secret, the public host or
   a proxy in front of it.

**Recordings.** The files stay in the edge's own bucket; this server reads and deletes them there, and keeps no copy.

1. **At the edge, its operator:** a recording bucket for our account, with our account id and a `/` as its prefix. Versioning
   off. An expiry on the bucket a little longer than our longest retention period: it is the last resort for a file this server never heard of.
2. **AWS:** this server's identity (`aws/`, `gossip_recordings = { bucket, prefix }`) may read and delete under our prefix. If the bucket is in
   another AWS account, its bucket policy must allow that identity too.
3. **Here:** `GOSSIP_RECORDING_BUCKET` and `GOSSIP_RECORDING_REGION`, the same as at the edge, **after** step 1: an edge with no bucket
   refuses every recorded call. Recreate the server.
4. **Check:** a test call on a campaign or soft phone that records; a minute after it ends, play it back: both sides are there.
   Deleting is checked by `agy-gossip-recordings-not-deleted`.

To stop recording, unset both here. Recordings made earlier can then no longer be played, though they are still deleted with their calls.

**The account's own limits apply too.** In super-admin › the tenant › Service, each account needs enough calls at once
(5 when nobody has set it), and one whose limit is split by carrier needs a share for GosSIP, or its campaigns there cannot
start. For recordings the account must allow recording, and their transcript and summary need the flag `agency_call_analysis`.
A trunk starts at 1 new call a second: twenty free agents then take 20 seconds to get a call each, so set what the provider allows.

**For a predictive campaign** give the trunk enough channels, here and at the provider: agents × the
most calls per agent (2 by default). With fewer the campaign dials more slowly. And the server must run with
`MEDIA_WORKERS=0`, as for predictive on any carrier ([`gossip.md`](gossip.md) §7a). Turn it on with
`agency_predictive_enabled` ("Predictive dialling" below), and decide first what a customer who rings back reaches:
calls to these numbers do not come to this server.

**A changed server, port, transport, username or realm needs the password again**, so a stored password is never sent to a
new place. Turning a trunk off stops new calls and takes it off the edge (it reads "Turning off" until the edge no longer has it); calls in progress go on. A
trunk can be deleted once no number is on it. A running campaign with no number on another trunk pauses after a few tries, and a
supervisor must resume it once the trunk is on again; Start and Resume are refused while every trunk of its numbers is off.

**Status.** "Answering, login not tested" means the trunk answers our checks, but only a call, or a registration, tries the
username and password: make a test call. "Not sent yet" and "Not sent, trying again" clear by themselves. "Refused" names the
setting the edge does not accept. "Password cannot be read" means the key that sealed it is missing
(`agy-credential-keyring-missing-keys`): restore the key, or enter the password again. "Send again"
sends every trunk once more; it is needed only when somebody changed the edge by hand.

**Rotating the token:** have the edge's operator add the new token beside the old one, set
`GOSSIP_TOKEN`, recreate the server, check that the SIP Trunks screen shows no problem, then have the
old one removed. **Rotating the callback secret:** set `GOSSIP_CALLBACK_SECRETS=<new>,<old>` and recreate the
server first; then have the edge sign with the new one; then drop the old one here.

**Turning it off:** pause every GosSIP campaign first and let their calls end. Then unset all five,
and the `GOSSIP_RECORDING_*` settings (boot refuses them alone), and recreate the server. Trunks and numbers stay stored; the carrier is no longer offered. The edge keeps the trunks it was last sent until it restarts or its
operator removes them: turn the trunks off on the screen first if they must go. Recordings already made can no longer be played, but are still
deleted from the bucket with their calls: keep this server's AWS permission there until the last has gone.

**Rolling the server back** to a version from before GosSIP: pause every GosSIP campaign first. The
older server does not know the carrier, so it takes each contact of a running one, fails to set the
call up (`BRIDGE_SETUP_FAILED`) and goes on to the next, over and over. Keep them paused until the
newer version is back.

## Enabling live call listening for a tenant

`agency_live_listen_enabled` is the consent gate for supervisors listening in to calls
([`listening.md`](listening.md), LS1). Only a super-admin turns it on, for one tenant or one account
at a time, and only once that tenant's callers and agents are told calls may be monitored. Its
handling policy enforces the last part of this list (LS20): turning it on needs a reason, it is
never in a bulk rollout, and it cannot be turned on globally (a global Off, the kill switch, stays
allowed). The env default `FF_AGENCY_LIVE_LISTEN=true` is the one way round it: dev/staging only:
it bypasses the flag policy (LS20 a), with no reason and no audit row, for every tenant at once
(boot logs a warning while it is set). Check it is unset in production before you start. Before
turning it on, with the tenant's administrator:

1. **Outbound callers are told.** The agents' scripts for every campaign the account dials say the
   call may be monitored. The product does not speak to outbound callers (LS1).
2. **Inbound callers are told (LS18).** Callers hear "This call may be recorded or monitored for
   quality and training purposes." only on a recorded call (the route records and the account
   allows recording) whose route has its notice on and plays the standard notice. Unrecorded calls
   can be listened to by default (`agency_live_listen_unrecorded` on, LS4). So list the routes that
   can be listened to without that sentence:

   ```sql
   SELECT r.account_id, r.id, r.name, r.record_calls, r.recording_notice,
          r.recording_notice_audio_id IS NOT NULL AS custom_notice, s.allow_recording
     FROM agency_inbound_routes r
     LEFT JOIN account_settings s ON s.tenant_id = r.tenant_id AND s.account_id = r.account_id
    WHERE r.tenant_id = '<tenant id>' AND r.deleted_at IS NULL
      AND (NOT r.record_calls OR NOT r.recording_notice OR r.recording_notice_audio_id IS NOT NULL
           OR s.allow_recording IS NOT TRUE);
   ```

   For each route listed, either the tenant changes it so it plays a notice that mentions
   monitoring (recording and the notice on, or a custom notice clip whose words say "monitored"),
   or turn `agency_live_listen_unrecorded` **off** for that tenant or account (an override with a
   reason), so a call that is not recorded cannot be listened to. Turning it off covers the routes
   that do not record; a recorded route with its notice off, or with a custom clip that says only
   "recorded", still has to be changed by the tenant. Routes are the tenant's own settings: the
   product does not change or block them (LS18). Record in the flag's reason which way each route
   was settled.
3. **Agents know.** Once the flag is on, the station shows "Calls may be listened to by a supervisor
   for quality and training." (console and app, LS2). Tell the agents before the day it starts.
4. **Who can listen.** Listening needs `agency.calls.listen` (`account_admin` and above, LS3); the
   live list and the Listening history need `agency.supervise`. Review who holds those roles in the
   tenant's Team page.
5. **The record is kept.** Each listen is a row in `agency_listen_sessions` and an audit pair, kept
   for `AUDIT_RETENTION_DAYS` (85 days by default, LS12) and readable on the account's Listening
   history (LS19). If the tenant's own retention or privacy notice names how long monitoring
   records are kept, it should say so.
6. **Turn it on.** Super-admin console → the tenant → Feature flags → `agency_live_listen_enabled` → On, at
   tenant scope or for one account, with the reason (who asked, items 1–2 confirmed, any routes
   settled by turning `agency_live_listen_unrecorded` off). The super-admin audit log keeps it.
7. **Check it.** The account's Settings shows "Live call listening: On" and whether calls that are
   not recorded are included (both flags are client-exposed, LS20); a supervisor sees Live calls;
   one test listen appears in the Listening history with its start, end and how it ended.

To turn it off: set it Off for the tenant or account (no reason needed), or Off globally in an
incident. Open listens end at the next re-check (at most `AGENCY_LISTEN_RECHECK_MS`, 30 s) with
`permission_revoked`. Turning it off stops listening, not the record: the Listening history (page
and CSV, `agency.supervise` alone, LS19 as amended 2026-11-17), each call's "Listened to by" and the
campaign History's listen rows stay readable, so the account can still see and export who
listened.

## Enabling floor assist for a tenant (Need help and supervisor messages)

`agency_floor_assist_enabled` (LF11, off by default) gates the Live floor's Phase 3 ways for an agent
and a supervisor to reach each other ([`decisions.md`](decisions.md) LF4, LF5): an agent's **Need
help** on their own station (`POST`/`DELETE /proxy/agency/sessions/:id/help`), and a supervisor's
**message** to an agent's station (`POST /proxy/agency/sessions/:id/messages`: Talk to agent, Send
reminder). While it is off both answer `403 floor_assist_disabled`, the floor read carries no
`help` and the alerts read lists no help alert. It does not gate break limits, giving late callbacks to free agents or the callbacks list
(their gates are permissions). An ordinary flag: no handling policy, so a bulk rollout is allowed.
`FF_AGENCY_FLOOR_ASSIST=true` turns it on for every tenant (dev and staging).

1. **Who answers.** Every `agency.supervise` holder in the account (account admin and up) sees a Need
   help on every console page, in the alerts banner with a chime (`GET /proxy/agency/floor/alerts`,
   polled every 5 s, AS16), and on the Live floor's cards; nobody is pushed or paged (LF4). An agent
   can raise it from any state of their station (BE-9). Agree with the tenant who keeps a console
   open during calling hours. A request nobody answers expires after 15 minutes
   (`agy-help-unanswered` warns).
2. **The record.** Each request is a pair of audit rows (`agency_session.help_raised` and how it
   ended); each message an `agency_session.message_sent` row and a row in
   `agency_supervisor_messages`, kept 90 days (LF5) and deleted by the retention purge. Tell the
   tenant messages are kept and audited.
3. **The app.** A console station always shows messages and Need help. The agent app shows them
   from the build that declares the floor assist capability on its station socket; to an older
   build a message is refused `409 agent_not_live` (nothing is shown that nobody sees).
4. **Turn it on.** Super-admin console → the tenant → Feature flags → `agency_floor_assist_enabled`
   → On, at tenant scope or for one account. The console and the app read it (client-exposed) at
   their next flag read.
5. **Check it.** An agent on a test call presses Need help: the supervisor's console shows it in
   the alerts banner, on any page, within 5 s. The supervisor sends a message: it shows on the agent's station, and the agent's Need
   help clears ("answered"). Both are on the Audit Log.

To turn it off: Off for the tenant or account. Open requests stay in their rows and expire on their
own; the floor stops showing them at once, and new ones are refused.

## Enabling Compare agents for a tenant

`agency_compare_enabled` (off by default; global, tenant, account; client-exposed) gates Reports'
Compare agents tab and its routes (`/proxy/agency/compare/*`, [`compare-agents.md`](compare-agents.md)
§8): while it is off they answer `403 feature_disabled` and the console hides the tab. It reads the
live database from the primary (CP6), so each read is bounded: a 3 s budget (Postgres's
`statement_timeout` ends a slow statement; past it `503 compare_timed_out`), two reads at a time per
tenant and a sixth of the pool in the process (past either `429 compare_busy`), a 30 s cache.
An ordinary flag: no handling policy. `FF_AGENCY_COMPARE=true` turns it on for every tenant (dev and
staging). Turn it on in Super-admin console → the tenant → Feature flags → `agency_compare_enabled`
→ On, at tenant scope or for one account.

**What to watch** (the *Compare agents* panels of the overview dashboard):

- `agency_compare_read_seconds{read,result}`: p95 by read (`query`, `options`) and result. Above
  1.5 s for a day, or `db_pool_acquire_seconds` rising while compare reads run, is the trigger to
  move the read off the primary (`compare-agents.md` §7).
- `agency_compare_reads_refused_total{reason}`: `timed_out` means supervisors are asking for windows
  too heavy for the budget (a busy month with Calls per hour on screen); `busy` means more
  comparisons at once than the limits allow. Neither pages anyone; both are the evidence §7's
  "Accepted as it stands" ruling is revisited on.

To turn it off: Off for the tenant or account. Saved views stay in `agency_compare_views` and come
back when it is turned on again.

## Team performance

`agency_team_performance_enabled` (off by default; global, tenant, account; client-exposed; TP6)
gates Reports' Team performance tab and its route (`GET /proxy/agency/team-performance`,
[`team-performance.md`](team-performance.md) §4): while it is off the route answers `403
feature_disabled` and the console hides the tab (a supervisor then lands on Analytics). It reads
the live database from the primary over the whole cohort (TP20), so each read is bounded: an 8 s
budget (past it `503 team_timed_out`, "Too much to read at once. Try a shorter period."), two reads
at a time per tenant and Compare's share of the pool in the process (past either `429 team_busy`
with `Retry-After`), a 30 s cache. An ordinary flag: no handling policy. `FF_AGENCY_TEAM_PERFORMANCE=true`
turns it on for every tenant (dev and staging). Turn it on in Super-admin console → the tenant →
Feature flags → `agency_team_performance_enabled` → On, at tenant scope or for one account. Before
turning it on for a busy tenant, read the measured cost (`team-performance.md` §4): All campaigns
over a whole month sits at the budget there and answers `503 team_timed_out` about as often as
not. Manas kept the live read for now (2026-11-27); the follow-up is a daily job that pre-processes
the figures, with the live read only on a forced refresh (`team-performance.md` §7). The page reads
a window again on its own only when it holds today and spans at most 7 days, so Last 30 days is
read once per question.

**What to watch** (the *Team performance* panels of the overview dashboard):

- `agency_team_performance_read_seconds{result}`: reads that ran against the database (`ok`,
  `timed_out`, `aborted`, `failed`); cached and joined answers are not timed. A p95 near 8 s means
  supervisors are reading long windows across every campaign.
- `agency_team_performance_reads_refused_total{reason}`: `timed_out` is a window too heavy for the
  budget; `busy` is more team reads at once than the limits allow. Neither pages anyone; a steady
  `timed_out` is the case for bringing the daily pre-processing forward.

To turn it off: Off for the tenant or account. Nothing is stored; the tab and its route go.

## Enabling talking style coaching for a tenant

`agency_talking_style_enabled` (off by default; **tenant scope only**, no global or account switch,
no environment default; client-exposed; policy: no bulk rollout, a reason to turn it on; TS4, D3)
gates Reports' Coaching tab, its routes (`/proxy/agency/coaching/*`,
[`talking-style.md`](talking-style.md) §10.6), the call page's Talking style panel and the reading
of new calls. While it is off the routes answer `403 feature_disabled` and no call is read for
talking style; what was stored stays and comes back when it is on again (TS27). A flag store that
cannot be read is off for the reading and `503` on the routes. Two number flags beside it, also per
tenant: `agency_talking_style_sample_percent` (1–100, default 100: the share of eligible calls read,
by a hash of the call id) and `agency_talking_style_daily_cap` (0–100,000, default 200: calls read
per day, spread through 8:00 AM to 9:00 PM India time, one clock per tenant whatever its campaigns'
zones, D8, TS25). Config:
`TALKING_STYLE_MIN_TALK_SECONDS` (30) and `TALKING_STYLE_MAX_MOMENTS` (16).

**Enablement checklist** (each line before the flag goes on):

1. **The agents have been told that their calls are reviewed for coaching** (D12). The tenant
   confirms it in writing (who told them, when); quote it as the flag's reason. There is no notice
   in the console: this line is the notice.
2. **Call analysis is on** for the tenant (`agency_call_analysis`) and the campaigns to coach
   **record their calls**: no transcript, no reading (TS5). The Coaching page says so when either is
   missing.
3. **The cap and the sample** suit the tenant's volume and budget: each call read adds about
   700–900 prompt and 250–450 completion tokens to its analysis request (§10.4).
4. **Turn it on.** Super-admin console → the tenant → Feature flags → `agency_talking_style_enabled`
   → On, with the reason of line 1. Calls finished from then on are read; there is no backfill in
   this release.

**What to watch** (the *Talking style coaching* panels of the overview dashboard):
`agency_style_calls_total{status}` (how many calls are read, capped, not sampled, too short, and
how readings end; `gate_error`: the enqueue gate failed and the call was analysed without the
checklist, read the warning `Talking style gate failed`), the share failed and the share of cited lines dropped (alerts below), tokens per
call read, calls capped by tenant and reason (`full`, `spread`, `before_day`), and the Coaching read's p95 (`agency_coaching_read_seconds`;
above 1.5 s for a day is the trigger for a rollup table, §10.5). The read shares Compare agents'
limiter: two Compare and Coaching reads at a time per tenant between them.

**Deleting a tenant's talking style data** (when the tenant asks; the flag never deletes anything).
Turn the flag off first, then, in one transaction (`<tenant>` the tenant id):

```sql
BEGIN;
DELETE FROM agency_style_moment_feedback WHERE tenant_id = '<tenant>';
DELETE FROM agency_style_facet_demotions WHERE tenant_id = '<tenant>';
DELETE FROM agency_coaching_plans WHERE tenant_id = '<tenant>';
DELETE FROM agency_call_style WHERE tenant_id = '<tenant>';
COMMIT;
```

The transcripts and the analyses are not touched. One agent's plans only:
`DELETE FROM agency_coaching_plans WHERE tenant_id = '<tenant>' AND agent_user_id = '<user>';`
(export first with `SELECT * … WHERE …` if the tenant wants a copy). A data-subject erasure of a
call (its `analysis_status` set to `deleted`) takes the call's reading with it and removes the call
from plans' evidence by itself (0093's trigger); the retention purge deletes readings with their
calls and plans `AGENCY_RETENTION_DAYS` after they closed, or after their review date when they
never closed (D14). Neither is gated by the flag.

## Enabling automations and the MagickVoice link for a tenant

`agency_automations_enabled` (off by default; global, tenant, account; client-exposed; MV19) gates
making a link (Connect, Re-check and Replace key answer `403 feature_disabled` while it is off) and
the automations built on it ([`integrations.md`](integrations.md)). Settings › Integrations is
offered to account admins either way: off, it says so, and shows a link already made with
Disconnect only, so a key can always be erased. An ordinary flag:
no handling policy. `FF_AGENCY_AUTOMATIONS=true` turns it on for every tenant (dev and staging).

1. **The keyring.** Keys are sealed with `TELEPHONY_CREDENTIAL_KEYS`: without it Connect answers
   `503 integration_store_unavailable`. Rotating the keyring follows the carrier credentials'
   steps; a link whose master key left the keyring re-checks as `key_unreadable` and needs Replace key.
2. **The API.** `AGENCY_MAGICKVOICE_BASE_URL` (default `https://appi.magickvoice.com`, production; set
   it to link to another MagickVoice environment, whose keys are its own) must be reachable from the
   server; `AGENCY_MAGICKVOICE_TRANSPORT` stays `fetch` (`fake` is for tests and
   the e2e stack only and checks nothing).
   **Delivery updates (MV106):** set `AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL` to this server's public
   base URL (`https://host`, no path, no port but 443: MagickVoice delivers to https on 443 only,
   MV153), reachable from MagickVoice. Settings › Integrations then shows
   each link's receiver URL (`<base>/api/v1/webhooks/<provider>/<link id>`) to paste into
   MagickVoice, with its signing secret. Unset, no URL is shown; messages are still followed by the
   status check, but a started automation's outcome is not (MV118).
3. **Turn it on.** Super-admin console → the tenant → Feature flags → `agency_automations_enabled` →
   On, at tenant or account scope.
4. **Check it.** An account admin opens Settings › Integrations, pastes a MagickVoice integration
   key and presses Connect: the page shows the MagickVoice account, the integration and the key's
   prefix, and the Audit Log shows `agency_integration.connected`. Re-check shows the time it was
   last checked.

To turn it off: Off for the tenant or account. The links stay as they are (their keys sealed);
Disconnect, still offered, erases a key.

### The server and the console go together

The Agency server goes out before the console, or together with it, and the two are rolled back
together. The console sends `automation_name` on every rule that starts an automation, and a server
from before that field refuses it: saving a campaign with such a rule answers 400, "Unrecognized
key(s) in object: 'automation_name'". An older console on a newer server works; it
reads a run that is "Not confirmed" (MV184) as "Completed", its line still saying so.

### Rolling back past 2026-12-24

What a server from before the "After each call" rules (MV160–MV175, MV184) does on a database the
newer one has used. The migrations are additive and stay; it starts and runs calls on them. Each line
below was seen by running that server's code on such a database.

1. **It messages customers after every call.** It does not know "once per contact" (`frequency`): a
   rule on an outcome button that has it starts its automation again on each call of a contact, three
   calls, three times. **Fix forward if you can. If you must go back, first do the steps below.**
2. **"After each call" rules (`call.finished`) stop, silently.** No run is written and nothing is
   logged; the campaign's other rules run and calls finish as usual. Those customers get nothing.
3. **A rule that leaves out a detail with no value (`missing_values`) sends nothing** for a customer
   who lacks one: the run is skipped, `variable_unavailable`. With every detail present it starts.
4. **Saving is refused while such a rule is there.** The campaign and template lists and pages open.
   Saving a campaign's settings with automations on, saving a template, and creating a campaign
   from the template (with automations on or off) answer 400 on the rule: "Unrecognized key(s) in object: 'frequency'" (or
   `missing_values`, `automation_name`), or that its trigger "must be call.dispositioned, …". Removing
   the rule, or a save with automations off, goes through. Switching the rule off there does not: it
   still holds the key.
5. **Runs under way are neither lost nor sent twice.** One waiting to start starts; one cut off while
   starting is asked again under the same key, which MagickVoice answers with the first run. One
   MagickVoice is still waiting in is looked at 7 times at most, then stays "Started" until
   MagickVoice's own event ends it. The log says no more than Started or Completed.

**Before going back**, on the newer server:

1. Find the rules, read-only:

   ```sql
   SELECT 'campaign' AS held_by, c.tenant_id, c.account_id, c.id, c.name, c.status::text AS status,
          r->>'id' AS rule_id, r->>'name' AS rule_name, r->'trigger'->>'kind' AS trigger, r->>'enabled' AS enabled
     FROM agency_campaigns c, jsonb_array_elements(c.automation_rules) r
    WHERE r->'trigger'->>'kind' = 'call.finished' OR r ? 'frequency' OR r->'action' ? 'missing_values'
   UNION ALL
   SELECT 'template', t.tenant_id, t.account_id, t.id, t.name, NULL,
          r->>'id', r->>'name', r->'trigger'->>'kind', r->>'enabled'
     FROM agency_campaign_templates t, jsonb_array_elements(COALESCE(t.sections #> '{automations,automation_rules}', '[]')) r
    WHERE r->'trigger'->>'kind' = 'call.finished' OR r ? 'frequency' OR r->'action' ? 'missing_values'
    ORDER BY 1, 2, 3, 5;
   ```

2. Switch `agency_automations_enabled` **Off** for each tenant or account listed. This is what stops the
   sending, on the older server too: calls write no run, and a run still waiting to start is cancelled,
   not kept for later. It stops all of that account's automations and WhatsApp messages by rule.
   A run MagickVoice already took goes on there: to stop one, switch the automation off in MagickVoice.
3. To keep an account's other rules going, switch off or remove only the rules listed, on the newer
   server, before going back. A run of theirs already waiting to start still starts.

**Going forward again:** switch the flag back On. The older server keeps no record of whom a "once per
contact" rule reached, so a contact it messaged is messaged once more after their next call.

## Enabling campaign templates for a tenant

`agency_campaign_templates_enabled` (off by default; global, tenant; client-exposed; CT17) gates
Settings › Campaign templates and Organisation campaign templates, New campaign's Start from, and
every `/proxy/agency/campaign-templates/*` route ([`campaign-templates.md`](campaign-templates.md)
§6): while it is off they answer `403 feature_disabled` and the console hides them. An ordinary
flag: no handling policy. `FF_AGENCY_CAMPAIGN_TEMPLATES=true` turns it on for every tenant (dev
and staging).

Turning it on changes more than the pages; tell the tenant first:

1. **API creates.** `POST /proxy/agency/campaigns` fills every section a body leaves out from the
   template named by `template_id`, else the account's default chain: the account's default
   template, else the organisation's, else the built-in settings (CT8). A body that sends a section
   keeps it as sent, and a field it leaves out of that section is the built-in value.
2. **Hours in India time.** A body that leaves out the calling hours now stores 09:00–20:00 Monday
   to Friday in `Asia/Kolkata`, not `UTC` (CT18), even with no template saved. A body that sends
   hours but no `default_timezone` also stores `Asia/Kolkata`, where it stored `UTC` before: the
   same window moves by 5:30. The console always sends the time zone; check any other client that
   creates campaigns before turning the flag on.
3. **The soft phone.** Untagged calls on an account whose soft phone lists no outcomes of its own
   use the outcomes of the account's default template, else the organisation's, else the built-in
   ones, read at each call (CT11), without agent overrides or a promise (CT21). With no template
   saved nothing changes.
4. **Who.** Supervisors keep their account's templates. Organisation templates need a tenant
   admin or owner on an organisation-wide seat (CT3).
5. **Turn it on.** Super-admin console → the tenant → Feature flags →
   `agency_campaign_templates_enabled` → On, at tenant scope (there is no account scope:
   organisation templates are shared by every account).
6. **Check it.** A supervisor saves an account template and makes it the default. Settings ›
   Campaign templates opens on "New campaigns in this account start from" naming it; New campaign
   opens filled in from it, its Review rows say "Account template", and the created campaign's
   Settings read "Started from <template>, version 1". The Audit Log shows
   `campaign_template.created` and `.default_set`.

To turn it off (roll back): Off for the tenant. Templates and their versions stay in
`agency_campaign_templates` and `agency_campaign_template_versions` and come back when it is
turned on again. Campaigns keep their settings (a copy, CT1) and their `template_source`. API
creates fill nothing in and store `UTC` hours again, and the soft phone's untagged outcomes go back
to the built-in ones (a soft phone with its own list is unchanged either way). One change is not
behind the flag and stays: a create's `break_reasons` is stored (it used to be dropped). Versions
are never purged: each save keeps a copy of at most 256 KiB
(`AGENCY_CAMPAIGN_TEMPLATE_SECTIONS_MAX_BYTES`).

## Predictive dialling

`docs/predictive.md` (§11 for what is built). Off unless turned on: `agency_predictive_enabled`
(off; tenant and account only, no envVar, never bulk, a reason to turn it on; client-exposed
since phase 3, so the console shows the mode cards only where it is on) is turned on per tenant or
account in super-admin's flags, and only then may a campaign be made predictive: in New campaign or
Settings › Agents & timing, or through the API, `PATCH /proxy/agency/campaigns/:id` (or the
create) with `dialling_mode: "predictive"`. The campaign must be a draft or paused (else 409
`dialling_mode_locked`), its contacts on a shared list (`assignment_mode: "pool"`, else 409
`predictive_needs_shared_list`), on a carrier that declares `cancelsRinging` (else 409
`predictive_carrier_not_capable`), with an abandon clip (`abandon_announcement_id`, else 400
`predictive_needs_clip`), and its target (`predictive_target_abandoned_pct`, 2% by default) under
its pause limit (`abandonment_ceiling_pct`, else 400). The other settings are
`predictive_ceiling` (1–3, 2 by default) and `predictive_min_agents` (10 by default); with the flag
off the request answers 409 `predictive_not_enabled` (`docs/predictive.md` §11, the order PR24).
A predictive campaign rings first only when:

- the server runs without media workers (`MEDIA_WORKERS=0`, PD5);
- its carrier declares `cancelsRinging` (Plivo, Twilio and GosSIP today, not VoiceLink: PR2);
- it has at least its minimum of agents on the campaign and not on a break (PD9, 10 by default).

Otherwise it dials 1:1, like a power campaign, keeps its mode and is never paused for it; the
campaign's health shows the stall `predictive_one_to_one` with the reason, and the gauge
`agency_predictive_one_to_one` carries it. The brake lives in the pacing leader's memory: a restart,
a deploy or a leader change starts each predictive campaign again at 1:1 (PR18), and it climbs from
there. What to watch: the overview dashboard's **Predictive: engine** row (the ratio, the 1:1
reason, today's abandoned rate against the target, surplus dials, the picks at the answer, the
answer-to-agent wait and the pooled bind latency against its 150 ms criterion) and the alert
`agy-predictive-abandoned-near-target` ("Alert runbooks" below). Turning the flag off makes every
predictive campaign of that tenant or account dial 1:1 within about 10 s; its calls already
ringing finish normally.

The measurement runs on every server regardless (phase 1): every 15 s one statement over the running
campaigns' last 10 minutes and one Redis pipeline, published as the `agency_predictive_*` estimate
gauges on the dashboard's "Predictive: measured" row. The go/no-go (PD11) is a script, read-only,
run by hand against a database with real campaigns, from `apps/server` (`docs/predictive.md` §9):

```bash
DATABASE_URL=… pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --json go-no-go.json
```

### Predictive: the pilot runbook

The first use of predictive dialling on real customers is a pilot: one account of one tenant, one
campaign at a time, watched. Nothing here is done on any real environment until Manas says so.

**Before the pilot (the go/no-go checklist).** Every item ticked, in writing, before the flag is
turned on:

1. **Manas's rulings.** Each ruling still "pending Manas" in `docs/predictive.md` is decided:
   phase 2's PR16–PR34 (§12), phase 3's rulings (§14), and the two proposals of §13: whether a
   "no agent free" abandon spends the customer's attempt (PR23's alternative), and whether rings
   cancelled as surplus count as dials and in the connect rate. Also CS27 onwards in
   `docs/campaign-setup.md` and OD2 as amended for the `machine` outcome (`docs/decisions.md`).
2. **The staging database go/no-go (PD11, `docs/predictive.md` §9), not done yet.** Run from
   `apps/server` with staging's read-only `DATABASE_URL`, off-peak:

   ```bash
   pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --json go-no-go.json
   pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --ceiling 3
   pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --campaign <pilot campaign's uuid> --agents 10,15,20
   ```

   The figures go into §9 beside the histogram figures, and Manas gives the go on them. The pilot
   campaign's own answer rate should be under about 40% (§9's recommendation).
3. **The release.** The release carrying phase 3 is on staging and production; its migrations ran
   (0097, and 0098 for the `machine` outcome); the golden end-to-end suite's predictive spec passed
   on the release candidate (`pnpm e2e --grep predictive`, `docs/e2e.md`).
4. **The server.** The pilot's deployment runs `MEDIA_WORKERS=0` (PD5): with media workers every
   predictive campaign dials 1:1 and New campaign shows Predictive disabled with that reason.
5. **The carrier.** The account dials on a carrier that declares `cancelsRinging` (Plivo,
   Twilio or GosSIP, PR2; never VoiceLink); for the pilot, the tenant's own Plivo account already proven on
   power campaigns. Answering-machine detection stays off for the pilot's first week unless it
   was tried on staging on that carrier (stage 8, `docs/carriers.md`).
6. **The campaign.** A team of at least the minimum (10 agents ticked and on shift; under it the
   campaign dials 1:1, PD9), a shared list, the no-agent message chosen and listened to, target 2%
   and pause limit 3% (the defaults), most calls per free agent 2.0 (the default; a cautious
   first day may start at 1.5). The supervisors and agents were told what changes for them: calls
   ring for the team, the customer's card arrives as they answer, and a few customers may hear the
   recorded message when nobody is free.
7. **Watching.** The overview dashboard's *Predictive: engine* row shows the pilot campaign, the
   alert `agy-predictive-abandoned-near-target` routes to whoever watches the pilot, and that
   person is named for each pilot day.

8. **Success, set before day 1.** Written down and agreed with Manas before the flag goes on, so
   the pilot is judged against a bar, not explained afterwards. A starting proposal: agents' talk
   time at least 25% above the baseline below; the pilot's abandoned rate (all pilot days pooled)
   at or under the target (2%), and no closed day over the pause limit (3%); no customer complaint
   tied to the pilot; pooled bind latency p99 under 150 ms.
9. **A baseline.** At least 5 power days of the same campaign (or the same list type) and team,
   collected before the switch: agents, answer rate, talk time per agent hour, abandoned rate. The
   pilot's days are compared with these, not with days nobody kept.
10. **Duration and checkpoints.** Two weeks, with a go/stop review at day 3 and day 7, each with a
    named decider (Manas, or who he names) and the watcher's figures.
11. **Lines.** The account's line limit (`max_concurrent_calls`) at least the ceiling × the agents
    (20 lines for 10 agents at 2.0); under it the gain is capped silently by the account's split.
12. **Customers who call back.** Every ring cancelled as surplus leaves a missed call, and a
    customer who heard the message will often ring back. Before day 1: an inbound route on the
    pilot campaign's caller IDs (`docs/inbound.md`), sticky to the agent who last spoke to the
    caller where there is one, else to the campaign's agents; and enough caller IDs for the
    dials: at ceiling 2.0 the campaign places about twice the dials an hour of a power campaign,
    and a number that rings too often is more likely to be marked as spam by caller-ID apps.
13. **The message.** Recorded for the pilot and listened to: it says who is calling and that the
    customer will be called back, in under 10 seconds; for collections it never mentions the debt
    (someone else may have answered).
14. **The agents' briefing.** Calls now ring for the team and the customer's card arrives as they
    answer, so the customer is already on the line: speak first ("Hello, this is <name> from
    <company>"). With the answering-machine check on, the customer may have waited a few seconds
    in silence.
15. **The answering-machine check.** Its staging verification (PR46) has an owner and a date before
    any pilot campaign turns it on; until then it stays off.
16. **Out of hours.** Who may switch the campaign back to power (or turn the flag off) in the
    evening and at weekends, and how they are reached.

**Turning it on.** In super-admin's flags, `agency_predictive_enabled` on the pilot **account**
(not the tenant), with the reason ("Predictive pilot, <campaign>, approved by Manas on <date>").
Then, in the console, only that account's New campaign and Settings show the dialling mode cards.
Make the pilot campaign predictive while it is a draft or paused (Settings › Agents & timing), and
start or resume it.

**What to watch, every pilot day.**

- The campaign's health strip: "Dialling 1:1: …" with a reason means it is not dialling
  predictively (the flag, media workers, the carrier, or too few agents); expected only while
  agents log in or leave.
- The campaign's predictive panel (Insights) and the dashboard's *Predictive: engine* row: the
  ratio (climbs from 1:1 after each restart, PR18); today's abandoned rate against the target and
  the pause limit (judged from 50 answered calls); the abandons with no agent free; the rings
  cancelled; the answer-to-agent wait; the pooled bind latency (p99 under 150 ms); abandons with
  `station_lost` or `bind_failed` (a workstation problem, not pacing).
- The alert `agy-predictive-abandoned-near-target` ("Alert runbooks" below; PR34 explains why it
  can stay on while the brake works normally on a list with high answer rates).
- The agents: cards arriving late or empty, calls with silence at the start, the waiting screen.

**When to switch the campaign back to power** (pause it, Settings › Agents & timing › Power,
resume; the mode changes only while paused):

- the 24-hour guardrail paused it (`auto_paused_abandonment`), or a closed day's rate ended more
  than 0.5 points over the target, or the pilot's pooled rate (all pilot days) is over the target
  (a day's rate that sits round the target while the brake works is its normal state on a list
  with high answer rates, PR8);
- the pooled bind latency's p99 stays over 150 ms, or `station_lost` / `bind_failed` abandons
  appear more than once an hour (a customer answered and reached nobody because of our side);
- surplus cancels fail (`agency_predictive_surplus_dials_total{event="cancelled"}` flat while the
  ratio is above 1 and agents are full, or carrier errors on hangups);
- a complaint from a customer about a silent or dropped call that the call log ties to the pilot
  (the call log names a no-agent abandon "No agent was free" and a machine "Answering machine"; a
  ring cancelled as surplus is a cancelled call the campaign's predictive panel counts);
- the supervisor asks.

**Rolling back.**

- *One campaign:* switch it to power as above.
- *The account:* turn `agency_predictive_enabled` off for it. Every predictive campaign of the
  account then dials 1:1 within about 10 s, keeps its mode and is never paused (PD10); calls
  already ringing finish normally; New campaign stops offering Predictive. Switch the campaigns to
  power afterwards so their settings say what they do.
- *The release:* phase 3's migrations only add columns (0097, 0098), so an earlier image runs on
  them; roll the image back as for any release ("Deployment invariants"). Turn the flag off first.

**After the pilot.** Write up, in `docs/predictive.md`, the pilot's days: agents, answer rate, the
talk-time gain against the same campaign's power days, the abandoned rate (pooled and worst day),
the ratio's spread, the 1:1 spells and their reasons, bind latency, and what the agents and
supervisors said. Manas decides whether to offer predictive to more accounts.

## Recordings

VoiceLink recordings are public MP3s on the carrier's host. The fetcher accepts only `https` URLs
whose parsed hostname is on `VOICELINK_RECORDING_HOSTS` (exact or subdomain), checked on every
redirect hop. Unset means `recording.app.voicelink.co.in`; a list replaces it; an explicitly empty
value refuses every fetch and playback. Playback goes through `/api/v1/webrtc-recordings/:id` with
an HMAC-signed query (`RECORDING_URL_SIGNING_SECRET`), and the console's attempt drawer through
`/proxy/agency/campaigns/:id/attempts/:attemptId/recording`.

A VoiceLink account can deliver recordings from another host (one dev account's are on
`voiceflowai.elisiontec.com`). When the host of a stored `recording_url` is not on the list:

- the server logs `Recording URL is not on the recording-host allow-list; refusing to proxy`
  (playback) or `... refusing to fetch` (analysis), with the refused `host` and `reason:
  host_not_allowed`;
- playback answers 502 "The recording is not hosted on an allowed carrier host";
- the analysis job fails at once, not retried, as `TRANSCRIPTION_FAILED`.

Check the host with `SELECT DISTINCT split_part(recording_url, '/', 3) FROM agency_calls WHERE
recording_url IS NOT NULL;`, confirm with VoiceLink that it is theirs, and set the list. Setting it
replaces the default, so keep `recording.app.voicelink.co.in` in it:
`VOICELINK_RECORDING_HOSTS=recording.app.voicelink.co.in,<other host>`. Restart; it is read at boot.

Plivo recordings stay on the tenant's Plivo account and are fetched on demand with its credential
(B21): only from Plivo's media hosts, `media.plivo.com` and any subdomain of it (an account's
regional media host, such as `aps1.media.plivo.com`; PL6 as amended 2026-11-18; not configurable;
never `api.plivo.com`, `plivo.com` or a lookalike such as `evilmedia.plivo.com`), with HTTP Basic
on the first request only; a redirect hop carries no credential, for any carrier. A call whose credential is
revoked, shredded, another tenant's or unopenable cannot be fetched: playback answers 404
`recording_unavailable`, and its analysis job fails at once, not retried (a missing keyring key is
retried, and recovers once the key is restored). Revoking a credential therefore ends playback and
analysis of that tenant's earlier recordings on it.

Twilio recordings ([`twilio.md`](twilio.md) §2.8, TW13, TW14) stay on the Twilio account, the
tenant's or the service's, and are fetched on demand the same way: from `api.twilio.com` only, and
only at the exact path of that account's recording (`/2010-04-01/Accounts/<sid>/Recordings/RE….mp3`,
no query), with HTTP Basic on the first request only. Any other URL is refused before a request is
made. Revoking a tenant's credential ends playback as for Plivo; while the service's pair is not
set, its recordings are refused as unavailable for now (`credential_unavailable`, retried, not
permanent).

GosSIP recordings ([`gossip.md`](gossip.md) GS11) are files in the SIP edge's own bucket. They are read with this server's AWS
identity, through a link that lasts 60 seconds, and only under `GOSSIP_RECORDING_PREFIX` of `GOSSIP_RECORDING_BUCKET`. With those
unset, or naming another bucket, region or prefix than the call was recorded under, they are refused.

### Recordings a call did not ask for

A call records only when it asked to (`agency_calls.recording_requested`, decided at the dial or
the arrival: the campaign's, the soft phone's or the inbound route's `record_calls`, under the
account's `allow_recording`). Plivo is told (`<Record>` only then). **VoiceLink is not**: its
`add_lead` has no recording field, so it records on its own account default and posts a
`recordingUrl` on `call.completed` whatever the call asked (RC2).

Since RC1 such a recording is never kept: the bridge discards it on arrival (live, terminal or
late), logs `Carrier delivered a recording for a call that did not ask for one — discarded, not
stored` at warn with `callId`, `provider` and `where` (never the URL), and counts it once per
call in `recording_discarded_unrequested_total{provider}` (the dashboard's "Recordings" row). The
repository refuses to store one too. A steady count for `voicelink` means VoiceLink keeps recording calls set not to record. That
needs no action: we never honour such a recording, whatever VoiceLink does with it (RC2).

**Rows from before RC1.** A call row stored before this release may still hold a link it did not
ask for. Every read treats it as "not recorded" (call detail, playback, the soft phone's and
customer history's recording state, Insights, report workbooks, analysis), and
`0043_recording_honours_request.sql` had Insights recount the buckets it touched. The retention
purge then clears the link and its duration on every run, whatever its windows (RC5,
`unrequested_recordings_cleared` on the report and in the Slack summary): the first run after
the release clears the old ones and later runs report 0. It walks
`idx_agency_calls_recording_unrequested` (0046; on a large `agency_calls`, build it first,
`db-hygiene.md` §2) in batches of 5000, skipping a row another transaction holds (the next run
takes it). If the step fails (a statement timeout, say), the report carries
`unrequested_recordings_error`, the Slack summary says "one step failed", the log has `Clearing
recording links on calls that did not ask for one failed`, and the transcript and voicemail steps
still run; the next run carries on. Each cleared campaign call marks its Insights bucket once
(0012's trigger), which the rollup job recomputes to the same count. To see what is left before
it runs:

```sql
SELECT tenant_id, account_id, provider, date_trunc('month', created_at) AS month, count(*)
  FROM agency_calls
 WHERE recording_url IS NOT NULL AND NOT recording_requested
 GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;
```

This removes our link only; any audio a carrier kept is the carrier's (RC2).

### Recordings that will not play

The console says "We could not reach the service that stores this recording. The call itself is
fine — try again in a few minutes." for every answer of the recording route but a 403 (recording
not enabled for the account) or a 404 (not recorded, purged, or the credential cannot serve it).
Every recording reaches the console through our proxy, VoiceLink's included (the public call
detail always points the player at `/proxy/agency/.../recording`), so this covers every carrier. A
call on a tenant's own VoiceLink login is fetched by our egress too since docs/security.md SEC81
(it used to be redirected to the viewer's browser, CR12), so `network` to VoiceLink's host now
stops its playback as well as its analysis. The bytes are streamed through to the browser as the
carrier sends them, never held whole in the server's memory (SEC84).
The server's answers that land there (RC3):

| Status | `reason` in the log and in `recording_fetch_failures_total{surface="playback"}` | What it means |
|---|---|---|
| 502 | `host_not_allowed` | The stored URL's host is not the carrier's recording host (VoiceLink: `VOICELINK_RECORDING_HOSTS`; Plivo: `media.plivo.com` and its subdomains; Twilio: `api.twilio.com`). The log names `host`. For Twilio the counter's `host_not_allowed` also covers a URL on `api.twilio.com` that is not the account's recording path (the log says `url_not_allowed`): a stored URL we did not build, never cured by listing a host |
| 502 | `redirect_refused` | The carrier's host redirected to a host off its list. The log names `redirectHost` (the target) and `redirectedFrom`, hosts only (a signed URL's query is a secret) |
| 502 | `too_many_redirects` | More than 3 hops |
| 502 | `upstream_unauthorized` | The carrier answered 401 or 403 (`upstreamStatus` logged): for Plivo, the tenant's credential is wrong for the recording, or a redirect that came back to the media host without the credential |
| 502 | `upstream_not_found` | 404 or 410: the recording is not (yet, or any longer) at the carrier |
| 502 | `upstream_status` | Any other non-2xx (5xx, 429), `upstreamStatus` logged |
| 504 | `timeout` | No response headers within 20 s of the first request to the carrier; before RC3 the request hung until the browser gave up. Resolving the access before it is ours (database and keyring), not timed here: a failure there is `access_error`, a stall is bounded by the pool's timeouts (`db-hygiene.md` §5) |
| 502 | `network` | DNS, refused, reset or TLS failure: our egress cannot reach the host (VoiceLink's host has been unreachable from some clouds) |
| 502 | `access_error` | Resolving the call's access threw (database or credential store) |
| 502 | `too_large` | The carrier declared a length over the playback cap (256 MiB, `RECORDING_PROXY_MAX_BYTES`, docs/security.md SEC84): refused before any byte. Also logged and counted when a body without a length runs past the cap while streaming; that answer is already 200, so the browser sees a download cut off there. A real recording is far below it: look at what the stored URL points at |

`access_refused` (a 404) is counted too, though the console shows it as not recorded. Also
"unreachable" to the console, with no proxy log: a 401 (the viewer's session expired), a 429 (the
rate limiter), any 5xx before the proxy runs. The analysis worker counts its own fetches as
`surface="analysis"` with the same reasons, `access_refused` and `access_error` included (its
fetch times out on `DIALER_TRANSCRIBE_TIMEOUT_MS` rather than the proxy's 20 s). The
"Recordings" row of the Grafana dashboard charts this counter by reason and provider.

To find the cause: `sum by (provider, reason) (increase(recording_fetch_failures_total[1d]))`,
then the warn and error logs of component `recording-proxy` for the reason (`callId`, `provider`,
`host`, `upstreamStatus`, `redirectHost`). Fix by the reason: a VoiceLink host
(`host_not_allowed`) goes on `VOICELINK_RECORDING_HOSTS` once VoiceLink confirms it is theirs;
`network` or `timeout` to VoiceLink is our egress; `upstream_unauthorized` on Plivo is the
tenant's credential (verify it in the super-admin console); `redirect_refused` on Plivo is below.

On GosSIP, `host_not_allowed` means the stored file is not under the bucket, region and prefix set here; `upstream_unauthorized`
that this server's AWS identity may not read it; `upstream_not_found` that the file has gone, most often by the bucket's own expiry.

**Following a Plivo redirect (RC4, default, pending Manas).** A redirect from a Plivo media host to
another one (`media.plivo.com` to `aps1.media.plivo.com`) is followed without listing anything:
both are on Plivo's list (PL6 as amended 2026-11-18). Whether `media.plivo.com` answers a
recording with a redirect has not been seen live (Plivo step 5 is open, `docs/status.md`). If the
logs show `reason: redirect_refused` for Plivo with a stable `redirectHost`, an operator may list
that host in `PLIVO_RECORDING_REDIRECT_HOSTS` (comma list of exact hostnames, lowercased on
load, so case does not matter; refused at boot with a scheme, port, path, wildcard, IP address or
`localhost`) and restart. A listed host is accepted as a redirect hop only, never as the first
URL, and as any hop: from a Plivo media host or from an earlier listed hop (at most 3 hops). A hop
never carries the credential (only `Range`). Empty, the default, follows no redirect, as before.
Never list a host the logs did not name.

**Following a Twilio redirect** works the same way with `TWILIO_RECORDING_REDIRECT_HOSTS` (empty
by default: none followed). Whether `api.twilio.com` redirects a recording, and where, is step 1 of
"Twilio: the staging check".

## Moving the credential key to KMS

SEC128 (`docs/security.md` §7). Tenant carrier credentials, SIP trunk passwords (docs/gossip.md GS6), MagickVoice keys and super-admins'
two-step sign-in secrets (SEC42, SEC53) are sealed under a master key. By default it is the env keyring (`TELEPHONY_CREDENTIAL_KEYS`), which sits in
`docker/.env` beside `DATABASE_URL`: one file opens both. With a KMS key, the master key never
leaves AWS, and each use is in CloudTrail. The move keeps every secret readable throughout:

1. Create the key: `aws/terraform` with `enable_credential_kms_key = true`, then
   `terraform output -raw credential_kms_key_arn` (or your own symmetric key, whose policy lets the
   server's identity call `kms:Encrypt` and `kms:Decrypt`).
2. Add `TELEPHONY_CREDENTIAL_KMS_KEY_ID=<the ARN>` to `docker/.env`, **keeping**
   `TELEPHONY_CREDENTIAL_KEYS` and `TELEPHONY_CREDENTIAL_ACTIVE_KEY`, and recreate the server. New
   seals now go to KMS; the keyring still opens the old ones. An alias is refused at boot: use the ARN.
3. Count what is left on the keyring, then move it (from the VM):

   ```bash
   docker compose -f docker/docker-compose.prod.yml exec server node dist/rewrap-telephony-credentials.js --dry-run
   docker compose -f docker/docker-compose.prod.yml exec server node dist/rewrap-telephony-credentials.js
   ```

   It re-wraps each sealed data key (tenant credential secrets, SIP trunk passwords, MagickVoice keys and signing
   secrets, and each super-admin's two-step sign-in secret, enrolled or still being set up) under KMS and leaves the ciphertexts alone; a row rotated meanwhile is left as the
   rotation wrote it (and a super-admin who re-enrolled meanwhile keeps the new secret). Exit 0: nothing left. Exit 1: a row failed (the rest moved); its label is in
   the output; run it again. Run it again until the dry run reports nothing to move.
4. Remove `TELEPHONY_CREDENTIAL_KEYS` and `TELEPHONY_CREDENTIAL_ACTIVE_KEY` from `docker/.env`,
   recreate the server, and check that boot logs no missing key ids and that
   `telephony_credential_missing_key_ids` reads 0 (`agy-credential-keyring-missing-keys`). Sign in
   to the super-admin console once (password and code) to confirm two-step sign-in opens under KMS
   alone. Keep the keyring backup until a credential check passes on each tenant's account and
   every super-admin has signed in.

A KMS outage makes sealed secrets unreadable while it lasts (calls on tenant accounts fail closed,
as with a missing key, and super-admin sign-in answers 503 at the second step); it is not mistaken
for a bad seal. Never schedule the key for deletion
while anything is sealed under it.

## Retention purge

The daily purge deletes customer data past each tenant's period (docs/security.md SEC100,
SEC103): 180 days by default (`AGENCY_RETENTION_DAYS`), or a tenant's own, set by a super-admin on
the tenant page's **Data** tab. It runs 60 s after boot, then daily, in short batches; a running
campaign keeps every contact it may still dial, and the Insights counts stay (SEC107).
Raising `RETENTION_MIN_DAYS` raises every tenant period saved under it, from the next run
(SEC100a): the run's warning and Slack summary count those tenants; a super-admin re-saves or
clears each.

**The first run on a deployment that kept everything** deletes the whole backlog older than the
period. Before that release:

1. Take a dump or snapshot (`DEPLOYMENT.md` 3.3).
2. Deploy with `RETENTION_PURGE_DRY_RUN=true`. The first run logs and posts its report with what it
   would delete, per table, and deletes nothing. Check the counts against what you expect, and give
   any tenant that must keep longer its own period first.
3. Set `RETENTION_PURGE_DRY_RUN=false` and restart. The next run deletes, many short transactions;
   `retention_rows_deleted_total{source="purge"}` shows the progress.

Roster files no import names (a wizard closed after the upload) go a week after they were
uploaded, or after the tenant's period when shorter (SEC103a); the run lists `agency-ingest/` for
them, with `s3:ListBucket`.

The bucket needs `s3:DeleteObject` for the roster uploads and voicemails, and an erasure's
voicemails also `s3:DeleteObjectVersion` and `s3:ListBucketVersions`: the erasure deletes every
version the bucket keeps, so no copy waits out the 30-day noncurrent expiry (docs/security.md
SEC117). `aws/terraform/iam.tf` grants all three; a deployment whose policy predates them needs a
`terraform apply` (aws/README.md "The server's permissions"). Without them each file step fails, keeps
its rows for the next run, and alerts.

**`agy-retention-step-failed`** fires when a step (`retention_step_failures_total{step}`) failed in
the last 25 hours. Read the server log for `component: retention-purge` (or `customer-erasure`):
each failure names its step and, for a file, its key, never a number. A file step usually means a
missing bucket permission. `step="run"` is the whole run failing (the database). `step="erasure_files"`
is an erased voicemail the bucket refused: the rows are already gone, so delete the object and
every version of it by hand with the key from the log: list them with
`aws s3api list-object-versions --bucket <bucket> --prefix <key>`, then
`aws s3api delete-object --bucket <bucket> --key <key> --version-id <id>` for each version and
delete marker of exactly that key (`aws s3 rm` alone only adds a delete marker on a versioned bucket). The next run (daily, and 60 s after
a restart) retries everything else.

### Erasing a number on request

A customer's request to erase their data is answered from the console (customer history: search
the number, **Erase this number**; account admins in their accounts, organisation admins and
owners across the organisation) or by a super-admin (the tenant page's **Data** tab, the number in
E.164). Both delete every row with the number in one go and write an audit row with a keyed hash of
it (docs/security.md SEC111–SEC117). The confirm asks whether to **also add this number to Do Not
Call**, ticked by default: ticked, the number is blocked and that block cannot be removed later;
unticked, only the data goes and the number can be called again if a later list has it (SEC113).
Unticking does not unblock a number already on the list. A call with the number in progress or in
wrap-up refuses it: try again once it has ended. GosSIP recordings are deleted from
the SIP edge's bucket with their calls, within minutes (`agy-gossip-recordings-not-deleted`). What it does not reach (SEC116):
recordings at another carrier, report files already rendered, and data at MagickVoice, which is erased there.

### Audit events kept in the log

The buffered audit writers no longer drop a batch they cannot write (docs/security.md SEC104).
After their retries the whole batch goes to one ERROR log line, `component: audit-spill`, with the
events under `audit_events` and the table under `table`, and `audit_events_spilled_total{table,
critical}` counts them; **`agy-audit-events-spilled`** fires on any. Once the database is healthy,
write them back: take the line's `audit_events` from the log store and insert each event into its
table (`platform_audit_log` or `audit_logs`) with the same fields; `critical="true"` means a
security-critical action is among them, so do it before closing the incident. The events hold ids,
hashes and counts, never a number.

## Postgres TLS

TLS is on only when `NODE_ENV=production`. Then the server certificate is verified
(`rejectUnauthorized: true`) against Node's roots, or against `DB_SSL_CA` (the CA's PEM text) for a
private CA. `DB_SSL_REJECT_UNAUTHORIZED=false` is the only way to turn verification off. TLS
parameters inside `DATABASE_URL` (`ssl`, `sslmode`, `sslrootcert`, `sslcert`, `sslkey`,
`sslnegotiation`, any case) are refused at boot, because pg would let them override these settings.

## First super-admin

No admin is seeded. Create the first with `apps/server/scripts/create-super-admin.ts`, which the
image also carries as `dist/create-super-admin.js`. Later admins are created in the super-admin UI.
Passwords are at least 12 characters. Every admin sets up two-step sign-in (an authenticator app)
at their first sign-in and gets ten recovery codes (docs/security.md §3).

```bash
docker compose -f docker/docker-compose.prod.yml exec -e SUPER_ADMIN_PASSWORD='…' server \
  node dist/create-super-admin.js --email ops@example.com --name "Ops"
```

It reads only the base settings (`DATABASE_URL`, `NODE_ENV`, `DB_SSL_CA`,
`DB_SSL_REJECT_UNAUTHORIZED`) and connects with the server's TLS decision. From a checkout, run
`pnpm tsx scripts/create-super-admin.ts` with those set (see the README).

**Break-glass: resetting an admin's two-step sign-in** (SEC46). For an admin who lost their
authenticator and their recovery codes when no other admin can reset it from the Admins page:

```bash
docker compose -f docker/docker-compose.prod.yml exec server \
  node dist/create-super-admin.js --reset-mfa --email ops@example.com
```

It clears the secret, the enrolment and the recovery codes, ends every session of that admin and
writes an audit row (`reset_mfa`, `via: cli`). They set it up again at their next sign-in. Check
that the request really comes from them first.

**Sign-in and sessions** (SEC44–SEC48). Every failure is the same 401. Ten failures for one
address lock it for 15 minutes (429 `sign_in_locked`); the count is in Redis and sign-in answers
503 while Redis does not answer. A session lasts an hour and the console refreshes it while in use,
never past 12 hours from the sign-in. Sign out, a password change, a two-step reset and a
deactivation end every session of that admin.

## Health

`GET /healthz` answers 200 while the process is up. `GET /readyz` answers 200 only when Postgres
(`SELECT 1`) and Redis (`PING`) respond, else 503. Both are exempt from rate limiting.

With media workers, `/readyz` also needs at least one media worker to have answered a health
ping within 1 s and not to be draining, and the primary not to be shutting down (D5). Its body
names each worker's state, `{"status":"ready","mediaWorkers":{"answering":1,"total":2,"workers":[{"slot":0,"state":"not_answering"},{"slot":1,"state":"ok"}]}}`:
one slow or restarting worker does not take the host out of the load balancer or fail the
uptime check (it would take all traffic away, not the 1/N that worker serves); watch
`agy-cluster-child-crash` and the *Processes* row for it instead. One answer (Postgres, Redis and
one health ping to each worker) serves every probe for a second, so a flood of `/readyz` costs the
workers one ping round a second; a not-ready verdict is at most that second old.

`GET /readyz?detail=1` needs `Authorization: Bearer <READYZ_DETAIL_TOKEN>` (unset: the detail is
off; without the token or with another it answers 401 before anything is probed):
`curl -H "Authorization: Bearer $READYZ_DETAIL_TOKEN" 'http://127.0.0.1:3021/readyz?detail=1'`.
It adds the per-process view: role, slot, pid, event-loop
utilisation, p99 loop delay, live calls (media) or jobs (analysis), and whether it is draining.
The primary's own loop is listed too. The loop numbers are each process's last completed 5 s
window, closed by the process's own timer (`cluster/loop-sampler.ts`): reading them resets
nothing, so two probers see the same numbers and a stall stays visible for the whole window.
For history, the *Processes* row reads the OTel runtime gauges (`nodejs_eventloop_*`, one series
per process, per export interval), which keep their own histogram and are not touched by probes.

## Reports

Reports ([`reports.md`](reports.md)) are assembled in the main process and rendered either in
process (`AGENCY_REPORTS_RENDERER=inline`, the default: development and tests, Chromium on the
server) or by the `report-renderer` Lambda behind the `report-jobs` SQS queue
(`AGENCY_REPORTS_RENDERER=sqs`, production; created by `aws/terraform` with `enable_reports`,
[`aws/README.md`](../aws/README.md) "Reports"). Every reports setting and its default is in
[`reports.md`](reports.md), "Config". The renderer path needs four:

| Variable | Value |
|---|---|
| `AGENCY_REPORTS_RENDERER` | `sqs` |
| `AGENCY_REPORTS_SQS_QUEUE_URL` | `terraform output report_jobs_queue_url` |
| `AGENCY_REPORTS_CALLBACK_SECRET` | The value in SSM that the Lambda signs with, generated by `aws/terraform`: `sh -c "$(terraform output -raw reports_callback_secret_env_command)"` prints the line. During a rotation `AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS` holds the old one too ([`aws/README.md`](../aws/README.md), "Rotating the callback secret") |
| `AGENCY_REPORTS_CALLBACK_BASE_URL` | The server's public base URL, which the Lambda calls back |

`terraform output -raw reports_server_env` prints the renderer and queue lines, and
`AGENCY_REPORTS_RENDER_TIMEOUT_MS` from `reports_render_timeout_seconds` (default 900 s; it must
stay at least the queue's visibility timeout plus the function's timeout, "Reports: sizing the
render timeout"). Deploy the renderer before the
server on every release (aws/README.md, "Deploy order"); roll it back by pointing its `live` alias
at the previous version ("Rollback" there).

### Reports: when runs are stuck

A run moves `queued` → `assembling` → `rendering` → `ready` (or `failed`), and turns `expired`
after `AGENCY_REPORTS_RETENTION_DAYS`. Where to look, in order:

1. **The dashboard's *Reports* row.** *Pending Runs and Oldest Pending* shows which status runs
   pile up in (`agency_reports_pending_runs`, set by the reports tick every minute) and how old
   the oldest is (`agency_reports_oldest_pending_seconds`, which `agy-reports-pending-too-long`
   watches). *Callbacks* shows whether renders come back, and how they are refused.
2. **The run row.** `report_runs` holds each run's `status`, `error` (`code` and `message`: the
   stage that failed, `docs/reports.md` "Contracts"), `render_attempt` and `sent_at`. Runs stuck
   in `queued` or `assembling` are the server's assembler (its logs for the run id; usually
   Postgres). Runs stuck in `rendering` were sent and have not called back.
3. **SQS and the Lambda, in CloudWatch** (the renderer path only). The `report-jobs` queue's
   `ApproximateNumberOfMessagesVisible` and `ApproximateAgeOfOldestMessage`: growing means the
   Lambda is not consuming (its event source mapping disabled, or every invocation failing). The
   dead-letter queue's `ApproximateNumberOfMessagesVisible` above 0 means messages failed three
   receives (the function threw, timed out at 300 s, ran out of memory or could not deliver its
   callback; each redelivery waits out the 600 s visibility timeout); read a message there
   for its `run_id` and the function's logs (`/aws/lambda/<function>`) for the error. An empty
   queue with runs `rendering`: the send never reached SQS (the server's logs, its
   `AGENCY_REPORTS_SQS_QUEUE_URL`, its `sqs:SendMessage`), or the callback never reached the server
   (`AGENCY_REPORTS_CALLBACK_BASE_URL` wrong or unreachable from the internet, or refused:
   `agency_reports_callbacks_total{result="bad_signature"}`).

The tick re-sends a run with no callback after `AGENCY_REPORTS_RENDER_TIMEOUT_MS` (15 min; size it
against the renderer's backlog, "Reports: sizing the render timeout" below) as a
new attempt, after first checking S3 for its files, and fails it `render_timed_out` after
`AGENCY_REPORTS_MAX_ATTEMPTS` (3). So a fixed cause clears on its own; runs already failed are
re-run from the console ("Run again"). Nothing replays the dead-letter queue, and nothing needs to:
an older attempt's callback is ignored once a newer one was sent (`stale` on the callbacks panel).
Purge the DLQ once you have read what it holds.

### Reports: sizing the render timeout

**The invariant to keep** (with the queue `aws/terraform` creates):

    function timeout (300 s) < queue visibility timeout (600 s)
    visibility timeout + function timeout (900 s) <= AGENCY_REPORTS_RENDER_TIMEOUT_MS

The first is AWS's. The second makes SQS's redelivery of a message the function failed (its
callback undeliverable, a crash, a timeout) happen, and finish, while the server still waits for
that attempt, so the redelivered render's callback is applied rather than acknowledged `stale`.
Terraform holds both sides: `reports_render_timeout_seconds` (default 900) is printed into
`reports_server_env` and the apply refuses a value below 900. Change the timeout there, never only
in the server's env: the server cannot see the queue, so nothing at boot checks it. Breaking the
second inequality costs latency, not renders: each message carries `superseded_after` (the send
plus the server's timeout), and the function drops a message it receives after it in
milliseconds, without rendering, so a redelivery or a backed-up message that outlasted the server's
wait never takes one of the 3 render slots.

`AGENCY_REPORTS_RENDER_TIMEOUT_MS` (default 15 minutes) counts from the send, so a run's time in
the `report-jobs` queue counts against it, not only its render. The renderer takes at most 3
messages at once (`maximum_concurrency` in `aws/terraform/reports.tf`, one message per invocation)
and each render may run up to the function's 300 s timeout. Runs sent together queue behind each
other: the `n`-th run of a burst starts after about `ceil(n / 3)` renders. Size the timeout so the
last run of the largest burst still calls back in time:

    AGENCY_REPORTS_RENDER_TIMEOUT_MS > ceil(burst / 3) × p95 render time + p95 render time + a margin

`burst` is the runs sent within a few minutes of each other: every subscription sharing a send
time (they all fall due on the same tick; the assembler sends them one after another, a few
seconds apart, which spreads them only a little) plus the ad hoc runs in flight (at most
`AGENCY_REPORTS_TENANT_PENDING_LIMIT` per tenant). Read the p95 render time from the dashboard's *Reports — Assembly and Render Duration (p95)*
panel (`agency_reports_render_seconds`, send to applied callback, so it includes the queue wait:
read it outside a burst) or the
function's logs (`record.done … ms`). With renders of about a minute, 15 minutes covers a burst of
about 40 runs; at the function's 300 s ceiling it covers 6.

**When it is too short**, a queued message is not lost, only late, but the tick cannot tell the
two apart: it re-sends the run as a new attempt (another message at the back of the same
backlog), the first attempt's message is dropped unrendered when the function reaches it (past its
`superseded_after`), and after `AGENCY_REPORTS_MAX_ATTEMPTS` sends the run fails
`render_timed_out` although nothing was broken. A render that started before the timeout and
finished after it is not wasted: every attempt writes the run's same output keys, and before
re-sending or failing a run the tick looks for them in S3 and applies the run as rendered when
they are all there. The signs: `record.superseded` lines in the function's logs, the queue's
`ApproximateAgeOfOldestMessage` near or above the timeout, the DLQ empty, and runs failing
`render_timed_out` right after a burst (a scheduled send time). The remedies, cheapest first:
raise `AGENCY_REPORTS_RENDER_TIMEOUT_MS` (through `reports_render_timeout_seconds`; a lost message
is then retried that much later), spread
subscriptions' send times, or raise the mapping's `maximum_concurrency` (each render holds a
Chromium of 2 GB). The default stays at 15 minutes: it is ample for the bursts reports see today,
and a longer one only delays the retry of a genuinely lost message.

## Alert runbooks

Each rule in `grafana/terraform/alert-rules.tf` carries its own runbook in its `description`, which
the alert shows. The entries below are for the insights rules, the pacing share rule and the
predictive abandoned-rate rule, which all only warn, for the carrier credential rules, for the SIP
trunk sync rule, for the inbound rules, for the
reports rules (warn only), for the live call listening rules (warn only), for the Live floor's
Need help rule (warn only), and for the analysis rule (warn only, last). The insights rules first: a stale or holed Insights page costs no
call. Their panels are near the bottom of the dashboard's *Agency dialer* row (*Insights Rollup*,
*Pacing History*), and their thresholds assume the default `AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS`
(15 s) and `AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE` (200).

### `agy-insights-rollup-failing`

**Means:** 10+ rollup batches rolled back in 15 minutes (`agency_insights_rollup_failures_total`).
A failed batch keeps its dirty marks and ends the pass, so the Insights page's range sections stop
moving and the page says "updating". Nothing is lost: the marks stay until a batch commits.

**Check:** the logs, `component=agency-insights-rollup`, "Insights rollup batch failed". A
connection, pool or lock error is Postgres; the same SQL error on every pass, usually after a
deploy, is a recompute bug or one bad bucket (batches claim oldest first, so one bucket that always
fails blocks the whole backlog).

**Do:** fix Postgres (its load, `DB_POOL_MAX`, `db_pool_clients_waiting`). For a bad bucket, find the
oldest row of `agency_insights_rollup_dirty` (`ORDER BY id LIMIT 1`), and file the error with its
`campaign_id` and `bucket_start`; do not delete marks to unblock it, that bucket would then be
wrong for good. The job catches up on its own once batches commit.

### `agy-insights-rollup-behind`

**Means:** the oldest dirty mark has been older than 120 s for 10 minutes
(`agency_insights_rollup_oldest_dirty_seconds`). A healthy job stays under ~50 s (one interval,
plus a long pass, plus the skipped tick); a 1M-attempt backfill drained in 62 s. 120 s is eight
intervals.

**Check:** the *Insights Rollup* panels. Failures rising: follow `agy-insights-rollup-failing`.
Backlog shrinking: a backfill or a large rewrite (the migration that marks every bucket, a reaper
or disposition sweep) is being worked off. Backlog growing with fast batches: marks arrive faster
than half an interval of batching drains. Batch p95 near 10 s: Postgres is slow.

**Do:** a draining backlog clears on its own; leave it. A growing one with fast batches: raise
`AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE` (up to 5000) and restart. Slow batches: look at Postgres load
and the slow statements on `agency_insights_rollup_buckets`.

### `agy-insights-rollup-stalled`

**Means:** no rollup batch has committed for ~15 minutes
(`agency_insights_rollup_recompute_seconds_count` flat), although the job committed batches
before. A pass has started and not finished, so the job skips every later tick and the backlog
gauges are frozen at their last value (which is why `agy-insights-rollup-behind` cannot see this).
Unless `DB_LOCK_TIMEOUT_MS` or `DB_STATEMENT_TIMEOUT_MS` is set (both off by default,
[`db-hygiene.md`](../db-hygiene.md) §5), a batch waiting on a lock waits indefinitely.

**Check:** if `agy-insights-rollup-failing` fires too, follow that one. Otherwise, in agency's
Postgres, `pg_stat_activity` for a long-running statement on `agency_insights_rollup_dirty` or
`agency_insights_rollup_buckets`, and what it waits on (`wait_event`, `pg_blocking_pids()`).

**Do:** end whatever holds the lock, or cancel the blocked statement (`pg_cancel_backend`): its
batch rolls back and the next pass retries it. A restart does the same. Then watch the batches
line come back.

### `agy-pacing-history-write-failures`

**Means:** 5+ failed writes to `agency_campaign_pacing_minutes` in 15 minutes, by `path`
(`agency_pacing_history_write_failures_total`). `batch`: the pacing leader's 15 s flush; the
minutes are kept and resent, so nothing is lost yet. `direct`: the single-row writes outside the
tick (a wrap-up redial refused at the limit, an our-fault retirement); each failure is an event
the pacing history never shows. Dialling is unaffected.

**Check:** the logs, "Pacing history flush failed" (`batch`) or "Pacing history write failed"
(`direct`), for the error; it is almost always Postgres or its pool.

**Do:** fix Postgres. `batch` failures resend on their own once a flush succeeds; past 10,000
unwritten campaign-minutes they start being dropped (next entry).

### `agy-pacing-history-dropped`

**Means:** the pacing leader held more than 10,000 unwritten campaign-minutes and dropped the
oldest (`agency_pacing_history_dropped_total`). Those minutes are gone from
`agency_campaign_pacing_minutes` for good; nothing re-derives them.

**Check:** `agy-pacing-history-write-failures` (`path=batch`) will have fired first; the WARN
"Pacing history over its pending cap" gives how many were dropped.

**Do:** fix the write (Postgres) and the drops stop with it. Tell the affected supervisors that
the Insights pacing history of that window is incomplete.

### `agy-pacing-share-starved`

**Means:** for 10 minutes the pacing round kept withholding slots from one running campaign
(`agency_pacing_share_withheld_total`, by `campaign_id`) while its live calls stayed at 0
(`agency_campaign_slots_in_use`). An account's running campaigns split its `max_concurrent_calls`
in the pacing round, fewest live calls first (MC1–MC7 in [`decisions.md`](decisions.md)). The
withheld counter on its own measures contention, not starvation: it counts every campaign whose
demand exceeded what it got while the account had headroom, so a busy campaign above an equal
share is withheld routinely. Withheld at 0 in use is the starvation signal, because fewest live
first serves a campaign with no live call before any other unless something else is wrong. Its
ready agents wait while the account's other campaigns dial; the account as a whole still dials up
to its limit. The slot gauges are set only after a campaign's contended report to the split and
cleared on every other tick outcome, so the rule cannot fire for a campaign alone on its account
or one that is not reporting demand.

**Check:** the dashboard's *Pacing Share* panels, at the end of the *Agency dialer* row: this
campaign's `allocated` never above its `in use` while another campaign's `allocated` rises. Then:

- **More campaigns running than lines.** Compare the account's running campaigns with its
  `max_concurrent_calls` (the campaign's stats `concurrency` block, or the console's campaign card,
  which then reads "… · 3 campaigns share 2 lines"). When more campaigns tie at 0 live calls than
  the account has lines, the tie goes round-robin and some campaign is always waiting at 0, so the
  rule can fire with the share working as designed.
- **A late tick.** The pacing logs for the campaign. A tick that misses the 1 s wait (counted from
  the account's first report) but reports while its account's split is still open gets what the
  split left over, so a slow sibling is not starved by that alone; only a report after the split
  CLOSES (the 5 s deadline, MC2) gets 0, counted as withheld. A
  warning "Pacing split open past its deadline — closing it" for the account means some member
  never reported within 5 s: a tick stuck in its reads, which starves its campaign and also holds
  back the account's other campaigns, since no tick starts for an account while its split is open.
- **A stuck dial.** A warning "A pacing tick has held granted dials with no progress past the bound
  — no longer counting them against the account" means a tick sat 60 s
  (`PACING_DIAL_HOLD_MAX_MS`) between granted dials, hung in the carrier: its campaign keeps no
  new dials while it hangs, and should it recover the account can briefly exceed its limit by what
  it still inserts (the concurrency guard refuses the excess). Check the carrier (VoiceLink login
  and `add_lead` latency) for the same window.

**Do:** for more campaigns than lines, raise the account's limit (super-admin) or ask the
supervisors to run no more campaigns at once than the account has lines, pausing the ones that
can wait; nothing is broken. Otherwise file it with the campaign and account ids and what the logs
show. A burst of withheld slots with live calls on the campaign is the share rule working, not
this alert.

### `agy-predictive-abandoned-near-target`

**Means:** for 10 minutes a predictive campaign's abandoned calls today over its answered calls
today (`agency_predictive_day_abandoned_pct`, published only once 50 calls were answered today,
as the brake gates its day rule) stayed above 80% of its target
(`agency_predictive_target_abandoned_pct`, 2% by default; [`predictive.md`](predictive.md) §5).
The brake drops the campaign to 1:1 once the day's rate passes the target (PD8) and the 24-hour
guardrail pauses it at its pause limit (`abandonment_ceiling_pct`, 3% by default): this warns
before either acts. Both gauges are the pacing leader's, published every 15 s for predictive
campaigns only, and "today" is the campaign's own calendar day (PR19). On a list where 40–70% of
calls are answered, the day's rate settles round the target as the brake works (PR8), so this
can stay on for much of the day with nothing wrong: the ratio climbing and dropping back, the
rate at or just over the target and well under the pause limit, is the brake's normal steady state
(PR34, pending Manas).

**Check:** the dashboard's *Predictive: engine* row for the campaign: the ratio; the agent picks at
the answer (`none_free` rising means customers answer with nobody free); the abandoned calls with no
agent free (`no_agent_available`; a pick past its deadline inside the grace, PR32, a slow or
reconnecting Redis, lands here too and is counted `error` on the picks); the answer-to-agent wait
and the pooled bind latency; abandons with `station_lost` or `bind_failed` (a picked agent's station
gone or refusing the call at the bind: a workstation problem, not pacing). Then the floor: agents
leaving or on breaks while the ratio was high, or wrap-ups running long.

**Do:** nothing is needed for the brake or the guardrail, which act on their own. A supervisor may
lower the campaign's most calls per free agent, add agents, or move it to power dialling (pause it
first: the mode changes only while paused). If the bind latency is the cause, treat it as a server
or carrier latency problem.

### `agy-carrier-api-refused`

**Means:** 5+ dials in 15 minutes on a tenant's own VoiceLink account were refused with 401 right
after a successful login (`carrier_dial_refusals_total{kind="api_refused"}`, `docs/carriers.md`
CR4): the login works, but the account may not place calls through the API (access withdrawn, the
API user disabled for dialling). The credential is not marked invalid, since the login is the only
verdict on it. Each campaign on it is paused `carrier_refusing_calls` after 10 such refusals in a
row; the audit row says `cause: carrier_api_refused`.

**Check:** the `WebRTC outbound initiation failed` ERROR lines whose `err.name` is
`CarrierApiRefusedError` (their `callId` leads to the call row, its credential and campaign), and the
`agency_campaign.auto_paused` audit rows with `cause: carrier_api_refused`; whether the same
account's login and dialling work in VoiceLink's own console.

**Do:** the fix is at the carrier: the tenant (through support) restores the account's API access.
Then supervisors resume the paused campaigns. A super-admin's Verify on the credential only checks
the login, so it will still say the credential works.

### `agy-gossip-dials-refused`

**Means:** 5+ dials in 15 minutes on GosSIP, our own SIP edge, reached nobody for one cause that is
ours to fix, or 19+ for `busy` (`gossip_dial_refusals_total`, `docs/gossip.md` §5, GS15). A contact is charged for
`outcome_unknown`, for a call or number the trunk refused, for a failure with no fault named, and for `busy` after three free ones.
A campaign is paused `carrier_refusing_calls` when, with no working call in between, one of these is reached (the audit row's `cause`):
`trunk_fault`, 5 people or 10 dials that could not be dialled, or who answered and never got our audio; `trunk_refused`, 10 people or 15 dials
the trunk refused, called a dead number, or that failed with no fault named; `trunk_busy`, 20 people or 30 dials that met a full trunk. The rows are per campaign,
so one with a healthy trunk beside the broken one may not be paused. Other carriers are not affected.

**Check, by `cause`:**

| `cause` | Look at |
|---|---|
| `edge_login`, `not_configured` | `GOSSIP_TOKEN` and the other `GOSSIP_*` settings, against the consumer the edge has for this deployment |
| `edge_unreachable`, `edge_error`, `outcome_unknown` | the edge itself: is it running, can this server reach `GOSSIP_BASE_URL`, what do its own logs say |
| `trunk_login` | the trunk's username and password, on the SIP trunks screen, against the SIP provider's |
| `trunk_down`, `trunk_unreachable` | the provider's address and the edge's firewall; the provider's own status |
| `busy` | the trunk's channels and calls per second at the provider, against how many campaigns and agents dial on it; the edge's own limits, and whether it is draining |
| `trunk_refused` (no alert; a pause's `cause`) | what the provider refuses: our account, the caller ID, or the audio format (ask for G.711 A-law or μ-law) |
| `bad_number` (no alert; a pause's `cause` is `trunk_refused`) | many in a row: the trunk's number format or route, not the list. The people already marked invalid stay so: once the trunk is right, put them in a new campaign |
| `trunk_missing` | the trunk sync: the edge lost the trunk and it has not been put back |
| `no_trunk` | the caller ID: is it an active number with a trunk, is the trunk on, is it shared or the tenant's own |
| `policy` | what the trunk may dial (its allowed prefixes) and the stream host the edge allows for us |
| `no_recording_bucket` | the edge has no recording bucket for our account, while `GOSSIP_RECORDING_BUCKET` is set here: set it at the edge, or unset both here to dial without recording |
| `trunk_unreadable` | Postgres; the dial's WARN and ERROR lines (component `gossip-adapter`) |

**Do:** fix the cause, then the supervisors resume the paused campaigns; one not paused goes on by itself. If the edge will be away
for long, move the campaigns to another carrier.

### `agy-gossip-campaign-paused`

**Means:** the dialler paused a campaign because its trunk on GosSIP did not take the calls (`gossip_campaign_pauses_total`,
`docs/gossip.md` §5). Its agents get no calls until a supervisor resumes it.

**Check:** the ERROR "Agency campaign auto-paused" names the campaign, and `cause` says which count was reached. `trunk_busy`: the trunk
has too few lines for the campaigns on it. `trunk_fault`: the trunk, our edge or our settings; make the test call of
"Enabling GosSIP". `trunk_refused`: the provider refuses the calls, or says every number is dead, which is the wrong number format.
The causes of the single dials are in the table of `agy-gossip-dials-refused` above.

**Do:** put it right, then ask the supervisor to resume the campaign. Nothing resumes it by itself.

### `agy-credential-keyring-missing-keys`

This one is critical. **Means:** `telephony_credential_missing_key_ids` is above 0: stored tenant
carrier credential secrets (B19), accounts' MagickVoice integration keys (MV5, the live links of
`agency_integration_links`) or SIP trunk passwords ([`gossip.md`](gossip.md) GS6) are sealed under master key ids that `TELEPHONY_CREDENTIAL_KEYS` does
not hold, so they cannot be opened. Every call on an affected credential fails closed, and so
do the hangups and webhook checks of its calls already in flight; a running campaign pinned to
one pauses `carrier_account_unavailable` at its next dial ("Enabling Plivo for a tenant"). Nothing
falls back to the service's VoiceLink account (B20), whose own calls are unaffected. An affected
MagickVoice link cannot be checked (Re-check marks it failed, `key_unreadable`, and Settings ›
Integrations says the saved key could not be read) and sends no automation: its runs are tried
again with the backoff, so a keyring restored within the hour sends them, and then fail
`integration_key_unreadable` (or `integration_link_failed` once a re-check has marked the link
failed, MV41). The main process sets the gauge
at boot and after each hourly sweep (`startCredentialHousekeeping`, `apps/server/src/bootstrap/voice.ts`).

**Check:** the boot ERROR "Telephony credential secrets, MagickVoice keys or SIP trunk passwords are sealed
under keys missing from TELEPHONY_CREDENTIAL_KEYS", whose `kekIds` names the missing ids, against the deploy's
`TELEPHONY_CREDENTIAL_KEYS`. A keyring unset altogether reads every stored key id as missing.

**Do:** restore the missing `id:key` entries from the keyring backup (kept apart from the
database) and restart; the gauge reads 0 from the next boot. A key that is truly lost never opens
its secrets again: a super-admin rotates each affected credential's secret, which reseals it under
`TELEPHONY_CREDENTIAL_ACTIVE_KEY`, and an account admin of each affected account pastes its
MagickVoice key again with Replace key (Settings › Integrations), which seals it under the active
key (the same integration's key, or a new key made for it on MagickVoice). A SIP trunk's password is
entered again on the super-admin SIP Trunks screen. Either way, supervisors
then resume the campaigns it paused.

### `agy-credential-sweep-failing`

**Means:** 2+ failed credential sweeps in 3 hours (`telephony_credential_sweeps_total{result="failed"}`;
the sweep runs at boot and hourly). The sweep shreds revoked credentials once every call pinned to
them is terminal and ended more than 2 h ago, and drops secret versions past the 24 h rotation
grace. Nothing dials on a revoked credential either way; the cost is sealed secrets kept past the
retention B20 promises.

**Check:** the WARN "Telephony credential sweep failed" for the error. It is almost always
Postgres or its pool; a lock wait on a credential row being revoked or rotated clears on its own.

**Do:** fix Postgres. The sweep is idempotent: the next hourly pass, or a restart, catches up.

### `agy-gossip-signatures-refused`

**Means:** in the last 5 minutes this server refused callbacks (`what="callback"`)
or audio sockets (`what="upgrade"`) that say they are from our SIP edge, because their signature does
not check (`gossip_signature_refusals_total`). If they are the edge's own, every person who picks up
hears silence and is cut off, and the server learns of it only when the ring deadline passes. A
campaign is paused after 5 such people (`trunk_fault`); **pause the GosSIP campaigns at once** if calls
are going out. An unsigned or forged request does nothing but count here.

**Check, by `reason`:**

| `reason` | Look at |
|---|---|
| `signature` | the callback secret (`GOSSIP_CALLBACK_SECRETS` against the one the edge signs with; a rotation done in the wrong order), then the public address: `GOSSIP_WEBHOOK_BASE_URL` must be, character for character, the address the edge calls, and no proxy may rewrite the path, the query or the body |
| `clock` | the clocks of both hosts: more than 5 minutes apart. Start the time service on the one that is wrong |
| `consumer` | another account's edge or server calls us: `GOSSIP_CONSUMER` against the edge's |
| `unsigned` | a caller that is not the edge (a scanner), or a proxy that drops or changes the `X-Gossip-*` headers |
| `replayed` | the same request sent twice: a proxy that repeats requests, or somebody replaying one |
| `not_ready` (counted, no alert) | Redis away while a callback came: the edge sends it again |

**Do:** fix it, recreate the server if a setting changed, make the test call of "Enabling GosSIP"
step 6, then have the campaigns resumed.

### `agy-gossip-trunks-with-problems`

**Means:** for 15 minutes the edge has not had some enabled SIP trunk as it is stored here
(`gossip_trunks_with_problems`), though the sync itself runs. Calls on that trunk fail or go out with
its old settings; other trunks and carriers are not affected.

**Check:** super-admin › SIP Trunks. "Refused" names the setting the edge does not accept; "Password
cannot be read" is a missing key; "Not sent, trying again" is the edge failing on that trunk.

**Do:** correct the trunk, enter its password again, or turn it off if it is not used.

### `agy-gossip-trunk-sync-failing`

This one is critical. **Means:** for 10 minutes every run of the SIP trunk sync ([`gossip.md`](gossip.md)
GS8) has failed as a whole. While the SIP edge cannot be reached every call on that carrier fails.
While only the sync fails, calls go on with the trunks the edge already has, but edits do not arrive,
and an edge that restarts has no trunks. Other carriers are unaffected. One refused trunk does not
fire it: the SIP Trunks screen names that. It has no series, and cannot fire, while the carrier is not
configured.

**Check:** the banner on the super-admin SIP Trunks screen, or `gossip_trunk_sync_failures_total` by
`phase`: `edge` (not reachable, or answering with an error), `auth` (our token is refused),
`consumer` (the token belongs to another account on the edge, so nothing was written), `source` (our
Postgres read failed, or KMS could not be reached to open the passwords).

**Do:** bring the edge or the network to it back; or correct `GOSSIP_TOKEN` / `GOSSIP_CONSUMER` and
recreate the server; or fix Postgres or the way to KMS. The sync retries by itself and sends every trunk; "Send again"
runs it at once.

### `agy-gossip-trunk-sync-contested`

This one is critical. **Means:** check after check (about 20 minutes), the SIP trunk sync has found that
somebody else changed or deleted the trunks it pushed. Almost always two deployments use one account on
the SIP edge: each removes the other's trunks, so calls on that carrier fail for both, on and off. The
SIP Trunks screen shows a banner.

**Check:** which other server runs with this `GOSSIP_CONSUMER` (a staging copy, a restored VM, an old
container still running). The main-process WARN names the trunks that were changed.

**Do:** stop the other one, or give it an account of its own (`GOSSIP_CONSUMER`, `GOSSIP_TOKEN`). The
sync puts our trunks back by itself; the alert clears about 10 minutes after the last change is found.

### `agy-gossip-recordings-lost`

**Means:** a call on GosSIP was recorded, but its recording did not reach us (`gossip_recordings_total`,
[`gossip.md`](gossip.md) GS11): no playback, transcript or summary for it. Calls go on.

**Check, by `result`:** `failed`: the edge could not upload it, and keeps the file on its own disk; look at its disk space and its
access to the bucket. `not_ours`: it was written somewhere this server does not read; compare the three `GOSSIP_RECORDING_*` settings with
the edge's for our account.

**Do:** fix that. A `not_ours` recording is not taken in later, and neither kind is deleted by this server: its operator must
remove it once it is no longer wanted, and at once if its customer is erased.

### `agy-gossip-recordings-not-deleted`

**Means:** the recording of a call that is gone here (its retention period, an erasure) has been in the edge's bucket for
more than 6 hours since (`gossip_recording_deletion_oldest_seconds`). For an erasure this is a promise not kept yet.

**Check:** the WARN "Could not delete some GosSIP recordings" (component `gossip-recordings`) has S3's answer. `AccessDenied`: this
server's identity has no `s3:DeleteObject` on our prefix, or the bucket's policy refuses it.

**Do:** grant it. The files are listed in `gossip_recording_deletions` and are tried again at least every hour; nothing is replayed by hand.
If this server will never have access to that bucket again, have its owner delete those files, then delete their rows: until then the alert
stays on and hides newer failures. A bucket that no longer exists clears by itself.

### The inbound rules (`agy-inbound-*`)

The `inbound` group ([`inbound.md`](inbound.md)); its panels are the dashboard's *Inbound calls*
row. Thresholds are for a pilot (tens of calls an hour); re-read them against the pilot's first
weeks. Two are critical: a broken Application and the media-workers condition, both of which stop every
caller of a tenant (or of the deployment) from reaching anyone.

- **`agy-inbound-application-broken`** (critical). **Means:** the scheduled health check (every 15
  min, `telephony/credentials/inbound-monitor.ts`) found a credential's Application changed in
  Plivo's console (`url_mismatch`: its calls are refused with a hangup) or gone (`app_missing`: its
  calls never reach us). **Check:** the WARN "Inbound Application does not match what is stored"
  (`credentialId`, `tenantId`, `mismatched`). **Do:** super-admin → Telephony Credentials → that
  credential → Check health, then **Re-point** (recreates a missing Application and moves the
  linked numbers onto it). The gauge falls on the next pass.
- **`agy-inbound-application-unchecked`**. **Means:** a credential's Application could not be
  checked for 45 minutes: `unreachable` (Plivo did not answer) or `failed` (Plivo refused the
  stored credentials, or the secret cannot be opened). **Check:** the WARN "Inbound Application
  health check refused for a credential" (`code`). **Do:** `carrier_rejected`: the tenant rotated
  or closed their Plivo account; rotate the credential's secret. `secret_unavailable`: the keyring
  (`agy-credential-keyring-missing-keys`). `unreachable`: Plivo's status, our egress.
- **`agy-inbound-numbers-on-trunk`**. **Means:** the health pass found linked numbers that the tenant
  attached to a SIP trunk on its Twilio account (TW33). Twilio took them off our TwiML App when the
  trunk was set, so their callers reach the tenant's trunk, not our agents. **Check:** the WARN
  "Numbers linked to inbound are attached to a SIP trunk" (`credentialId`, `tenantId`, `numbers`), or
  Check health on the credential (it names them). **Do:** ask the tenant which they want. The trunk
  takes the calls: **Unlink** each number (it stays on its trunk; nothing is written at Twilio,
  audited `skipped_on_trunk`). Our agents take them: the tenant takes each number off the trunk in
  Twilio's console (that leaves it on no App, so `agy-inbound-numbers-off-app` would follow), then
  **Re-point** the credential: it puts each linked number found off our App, and not on a trunk,
  back on it, and says which (audited `restored_numbers`). The gauge falls on the next pass.
- **`agy-inbound-numbers-off-app`**. **Means:** the health pass found linked numbers, not on a SIP
  trunk, that are on no inbound app or another one at the carrier (Plivo's Application, Twilio's
  TwiML App): moved in the carrier's console, or taken off a Twilio trunk, which leaves a number on
  no App. Their callers reach whatever the number points at now (its own voice URL, another app,
  or nothing), not our agents. **Check:** the WARN "Numbers linked to inbound are not on the
  inbound app" (`credentialId`, `tenantId`, `numbers`), or Check health on the credential (it names
  them). **Do:** ask the tenant whether the move was meant. Our agents take the calls:
  **Re-point** the credential; it puts each such number back on our app and says which (audited
  `restored_numbers`; a number the carrier failed on is named not checked: Re-point again; one
  Re-point checks the first 25 linked numbers, and names any past them not checked). The
  number is meant to go elsewhere: **Unlink** it (Unlink puts it back on the app it was on before
  it was linked; tell the tenant if that is not the one they want now). The gauge falls on the
  next pass.
- **`agy-inbound-connect-unavailable`** (critical). **Means:** the server runs with `MEDIA_WORKERS`
  above 0 while a credential has inbound enabled: nobody is put through, every open-route caller is
  told "we'll call you back" (IB8; deployment invariant 8). **Do:** `MEDIA_WORKERS=0` and redeploy;
  or disable inbound on every credential first if the workers must stay.
- **`agy-inbound-answer-fallback`**. **Means:** 2+ answers in an hour fell back (the answer threw)
  or ran past the 4 s budget (`timed_out`): callers told to try again, with no Missed row.
  **Check:** the ERRORs "Inbound answer over its budget" and "Inbound Plivo callback failed" (or
  "Inbound Twilio callback failed");
  `agy-inbound-answer-slow`. **Do:** almost always Postgres (the answer's one transaction) or Redis
  (the stream slot); fix that.
- **`agy-inbound-answer-slow`**. **Means:** the answer's p95 is above 2 s (half its budget) over
  15 minutes with 5+ answers. Plivo's own answer timeout is not verified yet (P0), nor Twilio's
  (step 9 of "Twilio: the staging check"), so a slow answer may already fail at the carrier.
  **Do:** as above.
- **`agy-inbound-answer-refused`**. **Means:** 5+ answer callbacks in 15 minutes did not verify
  (token, signature or nonce) and were hung up. **Check:** whether
  `agy-inbound-application-broken` fires too (a stale token after a failed Re-point: Re-point);
  else the WARN logs of `component=plivo-inbound-webhooks` (Twilio's: `component=twilio-inbound-webhooks`,
  token and signature, with no nonce) name the credential: something else is posting to the answer
  URL.
- **`agy-inbound-calls-failed`**. **Means:** 3+ calls in an hour ended `failed`: answered, but the
  carrier never opened our stream (or the slot was refused, or the answer ran out of budget after
  writing). **Check:** those rows' `agency_calls` leg `error_code`; the carrier reaching
  `PLIVO_WEBHOOK_BASE_URL`'s (or `TWILIO_WEBHOOK_BASE_URL`'s) host for the media socket.
- **`agy-inbound-callers-unserved`**. **Means:** callers have waited for 15 minutes with no offer
  in the last 10: nobody who can take them is on the route's pool (all on a break, on a phone, or
  outside the pool), or the connector is stuck. **Check:** the console's queue tiles; then the logs
  of `component=agency-inbound-connector`. **Do:** staff the pool; a stuck connector clears on a
  restart (callers on the line are ended `service_shutdown` with their Missed rows).
- **`agy-inbound-unanswered-share`**. **Means:** over an hour, more than half of the open-hours
  calls (at least 10) reached nobody (overflow, over capacity, hung up waiting). Usually staffing or
  a route's limits, not a fault; a fault shows as offers ending `station_lost` / `lease_lost` on
  the dashboard. **Do:** tell the account's supervisors; the Missed list has every caller.
- **`agy-inbound-ring-push-failed`**. **Means:** over 15 minutes, more than a fifth of the rings to
  away agents' phones (at least 5) ended `push_failed` (Mode B, [`inbound.md`](inbound.md) "Ringing
  an away phone"): each caller went back to the queue. A failed push is never a missed ring: an
  `unregistered` token revokes the device and ends that agent's ringing; any other failure leaves
  the agent ringable and pauses all ringing for `INBOUND_PUSH_RETRY_MS` (10 s) before the retry, so
  during an outage callers wait for agents on screen rather than walking through every phone.
  **Check:** the dashboard's *Mode B: ringing away phones* row,
  push sends by result; the INFO "Push not delivered" names the device row. **Do:** `unconfigured`:
  the FCM service account (`PUSH_FCM_SERVICE_ACCOUNT_JSON_B64`) is missing or unreadable after a
  deploy; `unavailable` / `rate_limited`: FCM's status and our egress to `fcm.googleapis.com` and
  `oauth2.googleapis.com` (an FCM 429 holds the phone until its `Retry-After`, and a held phone
  pauses ringing again each time it is tried, as the 429 itself did: a long project quota shows as
  repeated pauses, not as callers walked through the pool); `unregistered`: phones reinstalled or signed out (each revokes its
  device; nothing to do unless it is many).

### The listening rules (`agy-listen-*`)

The `listen` group ([`listening.md`](listening.md)); its panels are the dashboard's *Live call
listening* row. All warn: none of them is a call lost, because a listener is forked from the
bridge after the relay write and can only lose its own audio. Thresholds are for a pilot (5–6
supervisors, about 100 calls at peak). Every series is per process with media workers on; the
rules sum them. Every series is emitted since phase 3 (`listening.md`, "Status").

**Who is listening now, and who listened.** The open rows of `agency_listen_sessions`
(`ended_at IS NULL`) are the listens in progress, with their `replica_id`; a row left open by a
process that died is closed `server_restarted` at the next boot or when the primary reaps the dead
media worker, so an open row whose replica is gone means neither has happened yet. Each listen is
also an `agency_call.listen_started` / `listen_ended` pair on the Audit Log and the campaign's
History. To cut a supervisor off at once, change their role or remove them (both end their listens
immediately, LS10); to stop all listening for a tenant, switch `agency_live_listen_enabled` off
(open listens end at the next re-check, at most `AGENCY_LISTEN_RECHECK_MS`).

**Reading the listen metrics.** What listening costs the calls shows on the process, not in the
relay's dwell: the tap is fed after the relay's write and `webrtc_relay_dwell_seconds` (like each
call's `maxRelayDwellMicros`) is recorded before it, so the dwell cannot rise because of a listener
(LS8). A listener's cost is event-loop time, which delays the NEXT frame of every call on that
process: read `nodejs_eventloop_delay_p99_seconds` and `nodejs_eventloop_utilization_ratio` for the
process (the media worker with `MEDIA_WORKERS >= 1`) against `agency_listen_sessions_active`. The
load check (`listening.md` §10 "Load check": 100 calls in one process) puts the price of 20
listeners at most about +0.07 of loop utilisation (6 listeners: +0.04), with no measurable change in
loop delay p99 or the calls' frame latency; a clear rise in loop delay that tracks the open listens
is therefore not the expected cost. The dwell is still worth
reading as the relay's own health (is the relay itself slow?), not as the tap's.
How a listen ended is `agency_listen_sessions_ended_total{reason}`: `call_ended` and
`listener_stopped` are the ordinary ends; `listener_disconnected` is a socket that closed or a
listener that sent nothing, not even a pong to the server's ping, for 30 s (a closed laptop, a lost
network; a hidden tab still answers pings); `send_backlog`, `tap_error`, `permission_revoked` and
`superseded` are below or in [`listening.md`](listening.md) §3. `access_unverified` (LS21) is the
access re-check failing to read the database or the flag store for 60 s: a burst of it across
every listen is a database or flag-store outage, not supervisors losing access; the console offers
Try again, and the grant refuses (503 `listen_unavailable`) until the reads come back. A listener
that reads too slowly shows first as `websocket_send_backpressure_total{socket="listener",
action="media_dropped"}`: past 48 KiB unsent its frames are dropped for it alone (it hears gaps,
counted in its row's `frames_dropped`); the calls lose nothing. One that has had every frame
dropped for 10 s (`LISTENER_SOFT_LIMIT_MAX_MS`) has stopped reading, pings or not, and is ended
`send_backlog` (LS15 g).

- **`agy-listen-loop-delay`**. **Means:** the event loop's delay p99
  (`nodejs_eventloop_delay_p99_seconds`) has been above 40 ms, two media frames, for 10 minutes
  while listens were open (`agency_listen_sessions_active` above 0): every bridged frame on the slow
  process waits behind other work, and agents and customers start to hear it. The rule pairs the two
  by deployment, not by process, so first tell whether the slow process is the one with the listens.
  **Check:** *Event-Loop Delay* and *Event-Loop Utilization by Process* beside the listening row's
  *Sessions Open*, calls per process and host CPU. **Do:** if the delay rose as listens opened and
  falls as they end, on the process holding them, switch `agency_live_listen_enabled` off for the
  tenants listening (their listens end at the next re-check, at most `AGENCY_LISTEN_RECHECK_MS`) and
  file it with both graphs: the load check measured no such price. If not, it is the process itself:
  spread the calls (`MEDIA_WORKERS`), more CPU, a long synchronous span in traces, the heap (as
  `agy-event-loop-delay-p99`).
- **`agy-listen-backlog-closes`**. **Means:** listener sockets were closed `send_backlog` 3+ times
  in 15 minutes: every frame for one of them dropped at the 48 KiB soft limit for 10 s (it stopped
  reading, its pings may still arrive), or its unsent bytes past the 256 KiB cap (control frames
  queued behind a reader that is not draining). The calls were not affected. On a real network path
  the kernel takes a few tens of KiB before the server buffers, so a stalled reader is closed about
  13 s after it stops. **Check:** *Tap Errors and Listener Back-pressure*:
  `media_dropped` climbing before the closes is a slow reader; the closed listens' rows
  (`end_reason = 'send_backlog'`, their `frames_dropped`) name the supervisors. **Do:** one
  supervisor: their network or a starved browser tab (they reconnect on their own, 4408). Every
  listener at once: our egress, or the proxy in front of `/proxy/agency/listen` buffering or
  stalling WebSocket frames.
- **`agy-listen-grants-server-limit`**. **Means:** a Listen was refused because the process owning
  the call already carries `AGENCY_LISTEN_MAX_PER_PROCESS` listeners; the supervisor's toast says
  "Too many listens are open right now" (`503 listen_limit_server`). **Check:**
  `agency_listen_sessions_active` against the listeners the Live calls page shows, and the open
  `agency_listen_sessions` rows for the replica. **Do:** far above them: sessions are not being
  closed; read `agency_listen_sessions_ended_total` by reason and file it. Equal: the cap is doing
  its job; raise it only with headroom on that process's loop (the load check measured the default
  20 on 100 calls at about +0.07 of loop utilisation; a `pcm16` agent's listener costs an encode per
  frame on top; a Plivo customer is a table lookup a byte, LS17), or spread the calls over media workers.
- **`agy-listen-tap-errors`**. **Means:** the tap has failed frames for 10 minutes (decode, encode,
  frame or send), or failed to open for listeners (`open`; the counter counts failed steps, a row's `frames_dropped` and the budget count
  20 ms frames). Each failed frame is dropped for the listeners only; 50 in a row
  (`AGENCY_LISTEN_FAULT_BUDGET`) detach the tap and end its listens `tap_error` (1011: the console
  reconnects, bounded). **Check:** *Tap Errors by Stage* and the logs `component=listen-tap` (one
  line per tap per 10 s, call and listen ids only), with
  `agency_listen_sessions_ended_total{reason="tap_error"}`. **Do:** `decode` or `encode` on one
  carrier is a codec fault (a carrier sending a payload its codec refuses: compare the call's
  carrier and the relay's own logs for that call); `frame` is a bug in the tap; `send` is a
  listener socket throwing on write (a socket gone under it: it ends that listener only); `open` is
  the bridge throwing as a listen starts (every such listen is refused 1011 and its row closed
  `tap_error`: the logs `component=agency-listen-socket`, "Opening the listen tap threw", carry the
  stack). If
  supervisors cannot listen at all, switch the flag off for the tenant while it is fixed; calls are
  unaffected either way.

### The talking style rules (`agy-style-*`)

Warnings only: coaching, never dialling. Each is empty on a deployment where no tenant has
`agency_talking_style_enabled`.

- **`agy-style-failures-high`**: more than 10% of the readings written in 30m are `failed`: the
  model's `style` object could not be used, or the write failed (the analysis itself completed:
  summaries are unaffected). Read the warnings `Talking style reading could not be built` and
  `could not be stored` (`component=talking-style-writer`). A new model or provider
  (`POST_CALL_ANALYSIS_MODEL`, `POST_CALL_ANALYSIS_PROVIDER`) that ignores the strict schema is the
  usual cause: go back to the last one that worked.
- **`agy-style-moments-dropped`**: more than 5% of the cited lines are dropped (TS18: a turn that is
  not there, not the speaker the checklist names, a yes or no with no line, counts that cannot be
  right; the `reason` label says which). The figures thin out but stay honest. The checklist
  (`apps/server/src/analysis/style-rubric.ts`) needs a look against the model in use; a change of
  wording is a new `STYLE_RUBRIC_VERSION`, never an edit (TS34).
- **`agy-style-cap-reached-3-days`**: one tenant (`tenant_id`) took its whole day's cap
  (`reason="full"`) on each of the last three days; calls capped only by the spread through the day
  are the cap working and do not count. Nothing is broken: later calls are stored `capped` and the Coaching
  page shows the capped days. Agree with the tenant to raise `agency_talking_style_daily_cap` (more
  calls read, more tokens) or lower `agency_talking_style_sample_percent`.

### `agy-reports-pending-too-long`

**Means:** the oldest report run still queued, assembling or rendering has been older than
900 s for 10 minutes (`agency_reports_oldest_pending_seconds`), so it is 25+ minutes old: past
one render re-send. Its requester sees it spinning. Dialling is unaffected.

**Check:** "Reports: when runs are stuck" above: the pending panel's status split, the run rows,
then the queue, its DLQ and the Lambda's logs.

**Do:** fix the stage that holds the runs (Postgres for assembly; the renderer, its deploy or the
callback settings for rendering). The tick re-sends and finally fails silent runs, so the gauge
comes down by itself; users re-run the failed ones.

### `agy-reports-failing`

**Means:** 4+ report runs ended `failed` in an hour (`agency_reports_runs_total{status="failed"}`).

**Check:** the failed runs' `error.code`. `assembly_failed`, `subject_unavailable`: the server's
assembly. `subject_changed`: a campaign's zone was edited while its run waited; nothing to fix.
`dataset_unreadable`, `render_failed`, `upload_failed`: the renderer (its logs; an S3 error is
its role or the bucket; a missing `dataset.json`, for a message replayed after the 7-day dataset
lifecycle, reads as `AccessDenied` because the renderer's role has no `ListBucket`).
`render_failed` with renderer version `inline-unavailable`: the server is on
`AGENCY_REPORTS_RENDERER=inline` without the renderer (the production image); its boot log says
so; set `sqs`. `dataset_version_unsupported`: the server was deployed
before the renderer; apply the renderer (aws/README.md, "Deploy order"). `render_timed_out`: no
callback, as in `agy-reports-pending-too-long`. A renderer that started failing after an apply:
roll `live` back (aws/README.md, "Rollback").

**Do:** fix the cause; users then use "Run again", and subscriptions send the next period as
usual.

### `agy-reports-callback-bad-signature`

**Means:** the server refused at least one render callback in 15 minutes because its HMAC did not
verify or its timestamp was more than 300 s off (`agency_reports_callbacks_total{result="bad_signature"}`).

**Check:** whether reports are failing or pending too. If so, the server's
`AGENCY_REPORTS_CALLBACK_SECRET` (and `…_PREVIOUS`) is not the secret the Lambda signs with (a
rotation done out of order, or an old line left in `docker/.env`) or a clock is minutes off. If
reports are otherwise fine, something else is posting to `/webhooks/reports/rendered`: look at the
callers in the access logs.

**Do:** replace the server's secret lines with what `reports_callback_secret_env_command` prints
(SSM is the source; mid-rotation it prints both) and recreate the server, then let users re-run
what failed meanwhile.

### `agy-help-unanswered` (the Live floor)

**Means:** at least one agent's Need help (LF4) expired in the last 30 minutes
(`agency_help_requests_cleared_total{reason="expired"}`): the agent asked (from any state of their
station since BE-9: on a call, in wrap-up, Ready or on a break; the raised counter's `state` label
says which) and no supervisor listened to their call or sent them a message within 15 minutes. No
call is affected; a customer or the agent may have been kept waiting on something only a supervisor
could answer. Warns only.

**Check:** the Audit Log, filtered to "Agent's request for help expired unanswered"
(`agency_session.help_expired`): each row names the session and its campaign, and the matching
"Agent asked for help" row before it says when it was raised and on which call. Then why nobody
answered: did any supervisor of the account have a console page open (Need help reaches them on
every page through the alerts read, `GET /proxy/agency/floor/alerts`, polled every 5 s with a banner
and a chime, AS16; Live floor keeps its cards; there is no push), was the chime muted in their
browser, were they all busy. The usual response is `agency_help_answer_seconds`;
`agency_help_requests_raised_total` and the other reasons of `agency_help_requests_cleared_total`
say how often agents ask and how requests end (in Explore; no dashboard panel yet).

**Do:** a floor with no supervisor watching is the tenant's to fix (who keeps a console open). If
supervisors say they never saw the request: check `GET /proxy/agency/floor/alerts` answers 200 and
lists it as a `help` alert (the read drops help alerts while `agency_floor_assist_enabled` is off
for the account, or when the flag cannot be read), and that the agent's raise was answered 200. The
expiry is read on every alerts and floor read; the sweep that sends the agent's station
`help_cleared` and writes the audit row runs every 15 s in the primary (`component=agency-floor-assist`,
"Need help expiry sweep failed" on a failing pass).

**The same floor's other signals (no rule of their own):** `agency_break_overruns_total`, by
tenant, counts breaks that ran past their reason's limit, once when each ended (BE-12; the
dashboard's Agent station row; supervisors see a break over time live as a `break_over` alert, and
the agent report sums the minutes over). `agency_station_disconnects_total` counts stations that
went while their agent was working, by tenant, app, state and `outcome` (BE-11): counted 20 s
after the drop, `lost` when the agent had not reconnected by then, `returned` (a blip) when they
had. `agency_station_reconnect_seconds` is how long they were away; a burst of lost ones is
`agy-station-drops-burst` below.

### `agy-station-drops-burst` (the Live floor)

**Means:** five or more stations of one tenant's working agents (available, reserved, on a call,
in wrap-up, or on a soft-phone call) closed within 5 minutes and were not back 20 s later
(`agency_station_disconnects_total{outcome="lost"}`, summed by `tenant_id`; the 20 s is the
floor's own "gone", when supervisors get a `disconnected` alert). A drop is counted when its
outcome is known, up to 20 s after it; one back sooner is `outcome="returned"` and does not count
here. A break, a station another device took over and the agent's own Leave never count. Warns
only. One agent dropping is their wifi; many at once is something they share.

**Check:** the `client_kind` and `state` labels in Explore (web consoles or the app; `on_call`
means live customers were affected: the deferred hang-up holds a dropped call for its grace, then
ends it), the `returned` outcome beside it (many blips at once is the same shared cause,
recovering), `agency_station_reconnect_seconds` (when they came back), whether the server
restarted then (a deploy, `agy-service-not-reporting`, `agy-cluster-child-crash`), and the ingress
or load balancer logs for closed WebSockets. Ask the tenant whether their office network or proxy
dropped. Supervisors already see each agent gone 20 s or more as a `disconnected` alert on every
console page (`GET /proxy/agency/floor/alerts`), so they know whom to call.

**Do:** fix the shared cause (ingress timeouts, a proxy closing idle WebSockets, a bad release of
the app); the stations reconnect by themselves once it is gone, and pacing gives them calls again
as they attach. Nothing to clean up on the server.

### `agy-analysis-vendor-refusing`

**Means:** the post-call analysis worker has paused 8 times in a row with no job completed in
between (`dialer_analysis_rate_limit_consecutive_pauses` > 7.5, while
`dialer_analysis_rate_limit_pauses_total` rose in the last 25 minutes), about 45 minutes of
refused probes. A pause is any refusal the server treats as a rate limit: any vendor's HTTP 429,
or Gemini's `RESOURCE_EXHAUSTED` at any status, which includes the 402 Gemini sends when the
project's prepaid credits run out. No call is being transcribed or analysed. Dialling is unaffected, and nothing is
lost: rate-limited jobs are requeued without using an attempt. The count lives in each analysis
process and a restart sets it back to 0, so after a deploy the alert needs another ~45 minutes.

**Check:** the worker's ERROR "AI vendor keeps refusing dialer analysis"
(`component=dialer-analysis-worker`; the WARNs before it carry the same fields):

- `stage`: which call was refused, `transcribe` (the recording) or `analyze` (the transcript).
  Each has its own key, even when both go to the same vendor.
- `vendor` and `vendorReason`: the provider, and the vendor's own words.
- `vendorStatus`: the HTTP status. A `402` from Gemini with `vendorCode` `RESOURCE_EXHAUSTED`,
  no `quotaIds` and a `vendorReason` of "Your prepayment credits are depleted…" is a billing
  stop: the key's project has run out of prepaid credits. No quota id will appear; do not look
  for one.
- `quotaIds` (Gemini): a `…PerDay…` id is a daily quota, which resets at midnight Pacific; a
  `…FreeTier` id is a key without billing.
- `vendorCode`: `insufficient_quota` (OpenAI) is a billing stop; `RESOURCE_EXHAUSTED` (Gemini)
  is any quota or a prepaid-credit stop, so read `vendorStatus` and `quotaIds`.
  Anthropic sends `rate_limit_error` (a rate limit), `enforced_spend_limit_reached` (the
  organisation's monthly spend limit) or, on a `402`, `billing_error` (a billing stop), all
  paused like a 429.
- `refusingSince`: when this process's run of pauses began. It is per process and starts again at
  a restart, so a run that seems to begin at a boot may have begun before it.

**Do:** for a prepaid-credit stop (the `402` above), top up the prepaid credits or fix billing in
Google AI Studio for the key's project. For a quota or billing stop on a `429`, raise the quota or
enable billing on the key's project. For either, you can instead set another key and recreate the
server:

| `stage` | Key, in the order the server reads them |
|---|---|
| `transcribe` (Gemini) | `DIALER_TRANSCRIBE_API_KEY`, else `GEMINI_API_KEY` |
| `transcribe` (Sarvam) | `DIALER_TRANSCRIBE_SARVAM_API_KEY`, else `SARVAM_API_KEY` |
| `analyze` | `POST_CALL_ANALYSIS_API_KEY`, else `GEMINI_API_KEY` (provider `gemini`), `ANTHROPIC_API_KEY` (provider `anthropic`) or `OPENAI_API_KEY` (no base URL); `POST_CALL_ANALYSIS_AZURE_API_KEY` for `azure_openai`. A rate-limited primary never falls back: with a fallback configured, a refusing primary key pauses the worker exactly as without one. A refusing fallback key (`POST_CALL_ANALYSIS_FALLBACK_API_KEY`, else the same shared keys by the fallback's provider) pauses nothing: the jobs the primary fails are failed or retried as without a fallback, and their `error_message` names the fallback's `rate_limited` |

A `…PerMinute…` quota id that refuses 8 probes in a row is not traffic: while paused, the worker
sends one probe every 12-18 minutes. The key's limit for that model is 0, or something else uses
the same project's quota. Each analysis process logs INFO "AI vendor accepted dialer analysis
again" when a job of its own completes; the backlog (`dialer_analysis_queue_depth{status="queued"}`)
then drains by itself.

### Unusual tenant usage (`agy-tenant-*-unusual`)

SEC130 (`docs/security.md` §7). Warnings. **Means:** one tenant's last 24 hours of dials
(`tenant_usage_dials_total`), talk time (`tenant_usage_talk_seconds_total`), AI tokens
(`tenant_usage_ai_tokens_total`), transcribed audio (`tenant_usage_transcription_seconds_total`) or
email recipients (`tenant_usage_emails_total`) are more than three times its daily mean over the
seven days before, and more than three times the rule's floor (dials 1,000; talk and transcription
10 hours; tokens 2,000,000; emails 100), so a new or quiet tenant fires only on a large day. Spend
the service pays for, or a stolen login using it, shows here before the invoice.

**Check:** the tenant (`tenant_id` on the alert) in the super-admin console. A planned ramp-up (a
new campaign, more agents, a new roster) explains it, and the alert stops once the day rolls past.
Otherwise read, by tenant: the running campaigns and who started them, soft phone calls in All
calls, sign-ins and invites in its audit log (`user.invited`), and for tokens whether audio analysis
or talking style was just turned on.

**Do:** pause the campaigns that should not be running; for a login that is not its owner's,
remove the user and have the tenant's admin reset it; while you look, a super-admin can put the
tenant on hold (read-only, `docs/tenant-access.md`). The floors are in
`grafana/terraform/alert-rules.tf` (the `tenant-usage` group); raise one if it fires on normal days.

## What CI runs

A pull request runs what its diff reaches, not everything: the full server unit suite alone is
about 100 s, and the integration lanes are the longest jobs. A push to `main` does the same with
the push's own diff (against the `main` commit before it): the merged change is what the pull
request already checked, so `main` re-checks that scope on the merged tree rather than paying for
everything twice per merge (once for the change, once for release-please's release commit).
`tooling/ci-scope.mjs` reads the diff and picks:

| Change | Runs |
|---|---|
| Files of a workspace package (prose `*.md` aside) | `lint`, `test` and `build` of that package and of every workspace package that depends on it |
| A `package.json` or `pubspec.yaml` whose diff is its top-level version line alone (release-please's release PR and release commit) | `pnpm test:release` only, not the package |
| A file outside a package that its suites read (`READ_BY`: `tooling/test-env.ts` and `tooling/vitest-decorator-transform.ts` for db and server, `tooling/contracts-literals.*` for contracts, `apps/server/test/fixtures/` for the console, `apps/server/src/api/routes/` and `apps/console/brands/` for the super-admin console) | as a change to that package |
| `packages/db` in scope (itself or a dependency changed) | the `db` integration lane, on the dev stack's Postgres and again on production's major |
| `apps/server` in scope (itself or any dependency, contracts and domain included) | the `server` and `server wall-clock` lanes |
| Anything, while the server's suite is not in scope | the server's repository guards on their own (`SERVER_REPO_GUARDS`: branding over the whole tree, the route tables and CORS over the web UIs, the docker/ packaging; about 7 s) |
| `grafana/`, `apps/server/src/`, any `packages/<name>/src/` (the stray-instrument scan) | `pnpm test:grafana` |
| The release-please config, the manifest, a `package.json` or `pubspec.yaml` | `pnpm test:release` |
| `apps/mobile/`, `packages/contracts/`, the literal extractor, every domain rule `agency_wire` ports by hand (`customer-search-number.ts`; agent station AS19 S7: `context-columns.ts`, `context-facts.ts`, `context-hero.ts`, `customer-name.ts`, `fact-fields.ts`, `fact-phone.ts`, `fact-tiles.ts`), the web palettes the app's colours are generated from (`packages/web-ui/src/theme/`) and their generator (`tooling/palette-dart.*`, docs/theming.md §7), `mobile.yml` (prose aside) | the Mobile workflow's analyze and tests. These are also the workflow's path filter: a change outside them starts no Mobile run at all |
| What the builds compile beyond Dart (`ANDROID_INPUTS`, `IOS_INPUTS`): `apps/mobile/android/` and each plugin's `android/` (or `ios/`), the pubspecs and `pubspec.lock`, `apps/mobile/env/`, `mobile.yml` | the Android build: on a pull request the debug build and the Kotlin unit tests, on `main` the release build; the iOS build (macOS) on `main` only |
| A shared root file (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.npmrc`, `.nvmrc`), anything under `patches/` (the dependency patches every install applies, SEC120), `ci.yml` or `tooling/ci-scope.mjs` | everything in CI (not the Mobile workflow) |
| Anything else (`docs/`, `aws/`, the other workflows) | the repository guards only |

The golden end-to-end suite (`apps/e2e`, [`e2e.md`](e2e.md)) is never in this scope: it runs
only by hand (`pnpm e2e`) or from the manual **E2E (golden)** workflow (`.github/workflows/e2e.yml`,
`workflow_dispatch` only). Its package's lint and unit tests do follow the server, whose carrier
mock it imports, and take seconds.

So a console change runs the console's suites and the server's guards, and no integration; a
contracts change runs nearly everything. A docs-only change runs the guards only, and so does a
release PR. A Dart-only change to the app runs analyze and the Dart tests, not the APK build:
`flutter analyze` already type-checks the Dart, and the build adds only the Gradle and Xcode
projects, the plugins and the env files.

**Caches.** `setup-node` restores the pnpm store (`pnpm install` takes seconds). The audio
decoders the server's tests need (`mpg123`, `sndfile-programs`) are kept as `.deb` files per
runner image (`apt-audio-<image>`): nothing happens when the image already has them, a hit
installs them with `dpkg` and never reaches the package mirror, a set `dpkg` refuses falls back to
`apt-get`, and a miss is saved straight after the install. Each package's `lint` keeps its
incremental type-check state in `node_modules/.cache/tsc/lint.tsbuildinfo`; CI saves it right
after lint, failed or not, per commit, and restores the newest (`tsc-<os>-<sha>`), so an
unchanged package type-checks in seconds. tsc compares file contents, not times, so a restored
state cannot hide an error. To start a cache over, delete its entries under Actions, Caches (or
bump the `-v1` in the apt key).

**Dependency audit.** On a full run (any of the shared root files above, a manual or weekly run,
`full-ci`), `lint-test` runs `pnpm audit --prod --audit-level=high` after the install (SEC121). It
fails on a high or critical advisory in a production dependency that is not in
`pnpm-workspace.yaml` `auditConfig.ignoreGhsas`, each entry there with its reason. Fix by upgrading
(lockfile and `patches/` together); ignore only an advisory that does not reach this service, and
say why beside it.

**Actions and tokens.** Every `uses:` is pinned to a full commit with its version in a comment, and
every workflow declares its token `permissions` (SEC122; `tooling/ci-scope.test.mjs` fails
otherwise). Dependabot opens one `ci:` pull request a week moving the pins; read the actions'
release notes before merging it.

**Integration Postgres.** The integration jobs raise the service container's `max_connections`
to 300 (`ALTER SYSTEM`, then a restart) before anything connects, as the dev compose file does:
four integration workers peak near Postgres's default of 100.

**Everything** runs on a manual run (Actions, CI or Mobile, "Run workflow"; the manual Mobile run
includes the iOS build), on the weekly scheduled run (Monday, 03:17 UTC for CI and 03:47 for
Mobile, every job but iOS), which catches what a scope rule may have missed, and on a pull request
labelled **`full-ci`**, which also runs the Mobile workflow's pull request jobs when the pull
request touches a mobile input (a label cannot lift a path filter). A push whose
`before` commit cannot be diffed (a new branch, a force push) runs everything too. Every job has a
`timeout-minutes`, so a hung job stops in minutes rather than at GitHub's six-hour default.
Adding the label starts the run. Adding any other label starts a new
run of the same scope: skipping that run would report its checks as skipped, which reads as
passing over an earlier failure. "Re-run jobs" replays the original event, so it keeps the labels
the run started with. The run's summary page shows the scope it picked and why.

A job out of scope is skipped and starts no runner: a docs-only pull request runs the scope job
and the guards, nothing else in CI, and no Mobile run. The integration lanes are four named jobs
(`Integration (db)`, `Integration (db, production's Postgres)`, `Integration (server)`,
`Integration (server wall-clock)`, sharing their steps through YAML anchors) rather than a matrix, because a skipped matrix reports one check under
its unexpanded name and a required lane check would wait for ever. The jobs after the scope job
run and fail when it fails (a skipped job counts as passing for a required check), so a broken
scope cannot skip its way to green.

`pnpm test:tooling` (`tooling/ci-scope.test.mjs`, also run in the scope job) holds the rules, and
finds every path a package's code, tests and config name outside the package: `../` literals
(TypeScript `.js` specifiers read as their `.ts` sources) and `join` / `resolve` calls with `'..'`
segments, from the file's folder or the package (`process.cwd()`). Each must land in a
dependency, a shared root file, a `READ_BY` rule for that package or a server repository guard,
or the suite fails, so a new test that reads another package's files adds its rule in the same
change. A path built some other way (the branding guards walk up with `dirname`) is not seen; a
server test that reads that way belongs in `SERVER_REPO_GUARDS`.

## Releases and versioning

Every workspace package has its own semantic version, tag, GitHub Release and `CHANGELOG.md`,
managed by [release-please](https://github.com/googleapis/release-please) from the Conventional
Commits on `main` (decision B24). The deployables are `server` (`apps/server`, the server image),
`console` and `super-admin` (`apps/console`, `apps/super-admin`, both in the web image). The shared
packages (`contracts`, `db`, `domain`, `observability`, `web-ui`) are versioned too, because that
is how a change in one of them moves the version of every app that bundles it.

| File | What it is |
|---|---|
| `release-please-config.json` | One component per workspace package, named after its directory; the `node-workspace` plugin; changelog sections; `exclude-paths` (each package's test directory); `bootstrap-sha`, the commit history is read back to on a component's first release |
| `.release-please-manifest.json` | The current released version of each component. release-please writes it; never edit it by hand |
| `.github/workflows/release-please.yml` | On every push to `main`: opens or updates the release PR; when that PR is merged, tags each released component and publishes its GitHub Release. When `mobile` is among them, it calls `mobile-release.yml` |
| `.github/workflows/mobile-release.yml` | Builds the agent app's signed `staging` APK for a `mobile-vX.Y.Z` tag and attaches it (and its `.sha256`) to that GitHub Release, also as a 90-day workflow artifact. Runs by hand too (Run workflow, with the tag) to build or rebuild an existing release; after a failure inside a release-please run, use "Re-run failed jobs", not "Re-run all jobs". See `docs/mobile.md`, "The release APK" |
| `.github/workflows/pr-title.yml` | Fails a PR whose title is not a Conventional Commit |
| `tooling/release-please.test.mjs` | `pnpm test:release`, in CI: every workspace package is a component named after its directory, every config key is one release-please reads (it ignores a misspelt key silently), the pre-1.0 bump rules, the manifest matches every `package.json` version, the plugin is on |

### How a version is chosen

PRs are squash-merged, so the PR title becomes the one commit on `main` that release-please reads:
`<type>(<optional scope>)<optional !>: <summary>`.

| Commit | Release |
|---|---|
| `fix:` | patch (0.1.0 → 0.1.1) |
| `feat:` | minor (0.1.0 → 0.2.0) |
| `perf:`, `revert:`, `deps:` | patch, listed under their own changelog heading |
| `!` after the type, or a `BREAKING CHANGE:` footer | major from 1.0.0 on; **minor while the version is 0.x** (`bump-minor-pre-major`) |
| `docs:`, `refactor:`, `test:`, `build:`, `ci:`, `chore:`, `style:` | none, and not in the changelog |

A commit counts for a component only through the files it touches, not its scope: a `feat` that
changes `apps/server/` and `apps/console/` appears in both changelogs, and one that touches only a
package's test directory (`exclude-paths`: `test/` in the packages and the server, `src/__tests__/`
in the two apps) releases nothing. `exclude-paths` takes directories only, so the console's few test
files beside their source (`src/brand/*.test.ts`, `src/components/common/*.test.tsx`) still count:
give a commit that changes only those a non-releasing type (`test:`). When a shared package is released, the
`node-workspace` plugin gives every workspace package that depends on it a patch release (unless it
already has a larger bump) with a "Dependencies" entry naming the new version; the change itself is
described in that package's own `CHANGELOG.md`. So a `fix(contracts)` releases `contracts`, then
`domain`, `db`, `server`, `console` and `super-admin`.

Files outside every package (`docker/`, `grafana/`, `aws/`, `docs/`, root config) belong to no
component, so a commit that touches only them releases nothing, and a `Release-As:` footer on it
is never read either. A change there that alters a deployable (for example `docker/Dockerfile` for
the server image) ships with that component's next release; to release it now, include a change
inside the component in the same PR, or set `"release-as"` (below).

To force a version (promote a component to 1.0.0 at launch, say), set `"release-as": "1.0.0"` on
that package in `release-please-config.json`, merge the release PR it produces, then remove the
key in the next PR: while it is set, every release PR proposes that version again. A
`Release-As: 1.0.0` footer works too, on a commit that touches a file inside the component.

### Baseline and the first merge

Every component starts at **0.1.0**: the manifest and each `package.json` say so, and
`bootstrap-sha` (`54f7637`, `main` before release-please was added) is how far back the first
release reads. The PR that adds release-please edits every package's `package.json`, so its
squash commit belongs to all eight components. Squash it with a non-releasing title (`ci: …`):
then 0.1.0 is the baseline, everything merged with it (including the version display) is part of
0.1.0, and the first release PR opens on the first releasable change after it. A `feat:` title
would instead release all eight at 0.2.0, each with the same changelog line.

### Cutting a release

1. Merge PRs with Conventional Commit titles. release-please keeps one PR open, `chore: release
   main`, with the next version and changelog of every component that has releasable changes.
2. Review it like any PR: its body is the combined release notes. It is regenerated on every push
   to `main`, so an edit on its branch does not last. To fix a wrong or missing entry, put a
   commit override (below) in the body of the merged PR it came from; the next run (the next push to
   `main`, or Actions → Release Please → Run workflow) picks it up.
3. Merge it. The workflow tags each released component `<component>-v<version>` (for example
   `server-v0.2.0`, `console-v0.1.1`) and publishes a GitHub Release with that component's notes.
   The run's summary lists the tags.

A PR that holds several changes, or whose title was wrong, can rewrite what release-please reads by
putting this in its PR body, before or after merging (one Conventional Commit per line):

```
BEGIN_COMMIT_OVERRIDE
feat(console): show the pacing ratio on the campaign card
fix(server): release the bridge slot when a dial is refused
END_COMMIT_OVERRIDE
```

### Where the running version shows

- **Server logs, in Grafana (Loki).** Every record carries `version` (the logger's `base`, beside
  `service`) and the OTel resource attribute `service.version`, which Loki keeps as the structured
  metadata `service_version`. Each boot logs one line naming it, `magick-agency v<version>
  listening`. The server's version is `apps/server/package.json`'s, baked into the bundle at build
  time (`apps/server/scripts/build.mjs`; `packages/observability/src/version.ts`); a `tsx` dev run
  reports `0.0.0`.

  The workspace packages bundled into the server (`contracts`, `db`, `domain`, `observability`:
  its `dependencies`, `apps/server/scripts/package-versions.mjs`; the build fails if that list
  and what esbuild inlined ever differ) each have their own
  release-please version. The same build injects them (`PACKAGE_VERSIONS`), and each is a
  resource attribute, `magick_agency.package.<name>.version` (a hyphen in the name is `_`), so
  every exported record carries all of them; Loki keeps them as
  `magick_agency_package_<name>_version`. The listening line also logs them as `packages`, which
  is where they show on stdout, with no OTel resource. A `tsx` dev run has none. The report
  renderer is not among them: the server loads it only for `AGENCY_REPORTS_RENDERER=inline`,
  the image does not carry it, and a report's renderer is the run's `renderer_version`.

  ```logql
  {service_name=~"magick-agency(-.+)?"} |= "listening"            # one line per boot, with its versions
  {service_name=~"magick-agency(-.+)?"} | service_version="0.2.0"  # everything one release logged
  {service_name=~"magick-agency(-.+)?"} | magick_agency_package_db_version="0.24.0"  # one db release
  ```

- **Which client sent a request.** Every server line a request produces carries `client` (`web`
  or `mobile`) and, for an app that names itself in `X-Client`, `clientApp` and `clientVersion`:
  the mobile app (`magick-agency-mobile/<semver>+<build>`), the console
  (`magick-agency-console/<version>`) and super-admin (`magick-agency-super-admin/<version>`),
  both through `clientHeaders` (`packages/web-ui`). Any other `<name>/<version>[ <detail>]` is
  logged as the caller sent it, so `clientApp` is a claim, not proof. The console's station and listener WebSockets are opened by the browser, which
  cannot set the header, so their lines say `client` alone (the mobile app's station socket
  sends it). The console's PostHog events carry `$app_version`, the property the mobile app's
  PostHog SDK sets.
- **The report renderer Lambda.** Every CloudWatch line carries `version` (its package.json) and
  `packages` (the bundled `contracts`, injected by `scripts/build-lambda.mjs`), and each callback
  carries `renderer_version`, which the report run keeps.
- **Traces and metrics.** The same `service.version` and package resource attributes are on every
  span and on `target_info`.
- **Packages inside a web build.** The console and super-admin bundle `web-ui`, `contracts` and
  (the console) `domain`, whose versions no request carries. release-please's `node-workspace`
  plugin bumps an app whenever a package it depends on releases, so the app's version names its
  release, and that release's `.release-please-manifest.json` gives every package's version.
- **The UIs.** The console and the super-admin console each show their own version (`v0.2.0`) at
  the foot of the sidebar, in the platform shell (expanded or collapsed to its rail), the agency
  shell and the super-admin shell (`AppVersion`, `packages/web-ui`). The agent surfaces have no
  sidebar, so it ends `AgentNav` on `/dialer`, `/dialer/performance` and `/dialer/attempts`, and the
  station header on `/station`, as a plain label (nothing focusable is added). It comes from the app's
  `package.json` through Vite `define` (`__APP_VERSION__`), so it is fixed when the web image is
  built.

### Repository settings it needs

Set once in the repository settings, not in code:

- **Pull requests**: allow squash merging, with the default commit message set to **Pull request
  title** only; turn merge commits off. A merge commit's message is `Merge pull request #…`, which
  is not a Conventional Commit. Not "title and description": release-please reads every paragraph
  of the commit message that starts with a Conventional Commit type (`fix: …` after a blank line)
  as one more commit, so a PR description can add changelog entries nobody meant to write.
- **Branch protection on `main`**: require the "Conventional Commit title" check (and CI). Without
  it the title check is advice, and a PR with a non-conventional title still merges and releases
  nothing. CI's job names do not change with its scope ("What CI runs"), and a job or lane out of
  scope reports skipped, so the same required checks hold on every pull request; "CI scope" may be
  required too. Do not require a Mobile check: the Mobile workflow has a path filter, so on a pull
  request that touches no mobile input it never reports and the merge would wait for it.
- **A `full-ci` label** in the repository's labels, so a pull request can ask for every check.
- **Actions → General → Workflow permissions**: allow GitHub Actions to create and approve pull
  requests, or the workflow cannot open the release PR.
- **Optional `RELEASE_PLEASE_TOKEN` secret** (a fine-grained token or GitHub App token with
  contents and pull-requests write). PRs and tags created with the default `GITHUB_TOKEN` do not
  trigger other workflows, so the release PR gets no CI or title check (a branch protection rule
  requiring them would block it), and a future workflow on release tags would not fire.
- **Mobile release APK settings** (Settings → Secrets and variables → Actions), without which the
  "Mobile release APK" job fails and names what is missing: the variable `MOBILE_ENV_STAGING` (the
  app's env JSON; public, it ships in the APK) and the secrets `ANDROID_KEYSTORE_BASE64`,
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. What goes in each is
  in `docs/mobile.md`, "The release APK".
- **Optional baseline tags**, so the first changelog's compare links resolve: after the first
  merge, tag that squash commit (where every `package.json` says 0.1.0) `<component>-v0.1.0` for
  each of the eight components and push the tags. release-please then reads history back to the
  tag instead of to `bootstrap-sha`.

## Service caller-ID check: report, then switch on (AN2)

Before AN2 (`docs/decisions.md`), a campaign on the service's own carrier account took any caller
ID: the write checked only that each was non-empty and not pinned to a carrier account (CR9), and
the dial dialled it. With `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK=true` such a campaign may take,
and dial, only the organisation's active numbers on the service's account of the campaign's own
carrier that its account may use (a number on VoiceLink's service account is not one a campaign on
Twilio's may present). The switch is **off by
default**, so no existing campaign changes until the report below has been worked through.
Numbers dedicated to other accounts (Settings › Phone numbers) are refused and never dialled
whatever the switch says (AN5).

1. Run the read-only report on the deployment (it writes nothing):

   ```bash
   docker compose -f docker/docker-compose.prod.yml exec server node dist/report-service-campaign-caller-ids.js
   ```

   (`--json` prints one JSON document instead.) It lists every unfinished service-account
   campaign (draft, running, paused, stopping) holding a caller ID the check would refuse, each
   number with why ("not one of the organisation's numbers", which includes a number of the
   organisation on another carrier's service account, or "dedicated to other accounts"), and how
   many caller IDs would remain. Its reads run in one `READ ONLY` transaction. A campaign that would keep none says "it would stop
   dialling": start and resume would refuse it `campaign_caller_ids_unavailable`.
2. For each campaign listed, either have a super admin assign the number to the organisation
   (super-admin › Phone numbers › Assign; the assign clears the dialable cache), or change the
   campaign's caller IDs in its Settings. Only the report finds the numbers that are not the
   organisation's: while the switch is off they are dialled, so the Caller IDs list shows them as
   dialable. It marks, with Remove, only the numbers it may not dial now (dedicated to other
   accounts, AN5, or pinned, CR9). Run the report again
   until it says "It is safe to switch it on." Pinned numbers are the CR9 clean-up's, below.
3. Set `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK=true` and restart the server. From then a
   write that adds such a number is refused (400, naming each number and why), the dial
   skips any a campaign still holds, the Caller IDs list marks it with Remove, and a retry
   leaves it out of the new campaign's numbers (AN6).

To back out, unset the variable and restart: the dial takes such numbers again at once.

## CR9 caller-ID clean-up (one-off)

Service-account campaigns saved before CR9 (`docs/carriers.md`), or written while a number was
being moved onto a tenant's account (CR6), may hold a number pinned to a tenant's carrier account as
a caller ID and dial it on the service's account. `scripts/cleanup-service-campaign-pinned-caller-ids.ts`
takes those caller IDs off campaigns that are not finished, one campaign per transaction, audited
`agency_campaign.config_changed` (`actor: system:cr9-cleanup`). A running server sees the change
within 2 s.

On a deployment, dry run first; it changes nothing and lists every campaign it would change:

```bash
docker compose -f docker/docker-compose.prod.yml exec server node dist/cleanup-service-campaign-pinned-caller-ids.js
```

Read each campaign listed, then run it again with `--apply`. A campaign it would leave with no caller
ID is listed as SKIPPED: give it service numbers in its Settings, or re-run with
`--apply --allow-empty` (never applied to a running campaign). A second `--apply` changes nothing.
Exit 1 means a campaign failed (read its line); 2 is a usage error.

