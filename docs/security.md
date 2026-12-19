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

Answers F7 (no browser security headers), F9 (tokens in nginx's access log), F12 (PostHog
autocapture), F22 (browser-built CSVs), F25 (draft notes after sign-out), F29 (avatar URLs) and
F31's nginx part (the web image's base).

### Browser security headers (F7)

- **SEC60. Every response of both web UIs carries the security headers.** Every `location` of
  both nginx server blocks includes its UI's snippet (`/etc/nginx/snippets/console-headers.conf`
  on :8080, `super-admin-headers.conf` on :8081), with `always`, so pages, bundles, error answers
  and proxied API answers all carry them. In every location, because a location with an
  `add_header` of its own (Cache-Control) inherits none from its server block. Each snippet
  includes `docker/nginx-security-headers.conf` (X-Frame-Options `DENY`, X-Content-Type-Options
  `nosniff`, Referrer-Policy `strict-origin-when-cross-origin`, HSTS by SEC64), then sets the UI's
  Content-Security-Policy and Permissions-Policy. Where: `docker/nginx.conf`,
  `docker/nginx-security-headers.conf`; guard `apps/server/test/unit/deploy/web-edge.test.ts`.
- **SEC61. The policy is written at image build, from what was built.**
  `docker/web-headers.mjs` runs in `docker/web.Dockerfile` right after the two Vite builds. It
  reads each built `index.html`, hashes every inline script (`'sha256-…'`, today the theme
  pre-paint script, `packages/web-ui/src/theme/prepaint.ts`), and takes the hosts from the same
  build args the console is built with. So a changed script always ships with its own hash: there
  is no committed hash to go stale. It fails the build on an inline event handler or a
  `javascript:` URL in `index.html` (a hash cannot allow either), on an `index.html` with no inline
  script (the wrong file), and on a host that is not a bare hostname or an https origin.
- **SEC62. What the console's policy allows, and why.** `default-src 'self'`, `object-src 'none'`,
  `base-uri 'self'`, `frame-ancestors 'none'`, `form-action 'self'` (both UIs). Scripts: `'self'`,
  the inline-script hashes, `blob:` (the soft phone's audio worklet is built in the page,
  `utils/audio-worklet-processor.ts`), `https://apis.google.com` (Firebase's Google sign-in
  pop-up), Google's reCAPTCHA paths (Firebase Auth loads them if the project turns on
  email/password protection) and PostHog's assets host when a key is set. Connections: `'self'`,
  `wss://` and the request's own host (nginx's `$csp_socket_self`, a plain hostname only, for
  browsers whose `'self'` does not cover WebSockets), `CONSOLE_API_BASE_URL` as https and wss,
  `identitytoolkit` and `securetoken.googleapis.com`, PostHog's API and assets hosts (cloud
  regions split into the two; any other host is both), `blob:` and the recording hosts (the
  waveform reads the audio it plays). Frames: `VITE_FIREBASE_AUTH_DOMAIN` and reCAPTCHA. Images:
  `'self'`, `data:`, `blob:` and Google's photo hosts (SEC68). Styles: `'self'`,
  `'unsafe-inline'` and Google Fonts; fonts: `'self'` and `fonts.gstatic.com`. `'unsafe-inline'`
  is for styles only: the pre-paint palette `<style>`, the console's brand `<style>` added at run
  time and React's style attributes; a style cannot run script. Never `'unsafe-eval'`, never
  `'unsafe-inline'` for scripts, never a scheme or `*` on its own. Permissions-Policy: microphone
  for the page itself (soft phone, station), no camera, geolocation, payment, USB or motion
  sensors. Where: `docker/web-headers.mjs` `consolePolicy`, `PERMISSIONS`.
- **SEC63. A recording plays only from the server's recording hosts.** A VoiceLink recording
  plays in the browser straight from VoiceLink's host (CR12), so `media-src` and `connect-src`
  carry `VOICELINK_RECORDING_HOSTS` as the server reads it (unset: VoiceLink's own host; set:
  exactly that comma list, each host exact or any subdomain, as the server's allow-list matches).
  The compose file passes the server's own value to the web build. Every other recording plays
  from a blob the console fetched from its own API. A recording URL on a host the server does not
  allow no longer plays in the browser. Where: `docker/web-headers.mjs` `recordingSources`,
  `docker/docker-compose.prod.yml`, `docker/web.Dockerfile`.
- **SEC64. nginx sets HSTS, and only for https.** The TLS terminator (Caddy in DEPLOYMENT.md §7.2,
  or a load balancer) sends none by default, and nginx is the one piece every deployment has.
  `Strict-Transport-Security: max-age=31536000` goes out only when the request was https as the
  terminator says in `X-Forwarded-Proto` (nginx's `$strict_transport_security` map; empty, so no
  header, otherwise). This name only: no `includeSubDomains` (other names on the domain are not
  ours to bind) and no `preload`. A terminator that sets its own HSTS should send the same value.
  Where: `docker/nginx.conf`, `docker/nginx-security-headers.conf`.
- **SEC65. The super-admin's policy is its own origin only.** Scripts `'self'` and its
  pre-paint hash; connections `'self'`; images `'self'`, `data:`, `blob:`; no frames; no
  microphone. Where: `docker/web-headers.mjs` `superAdminPolicy`.

### Browser privacy (F22, F25, F29, F12)

- **SEC66. Every CSV this product writes is formula-guarded by one rule.** `guardFormulaSigil`
  (an apostrophe ahead of a leading `=`, `+`, `-`, `@`, tab or CR, spaces allowed before it) and
  its inverse live in the leaf `packages/domain/src/csv-formula-guard.ts`. The server's
  `agency-csv.ts` re-exports them unchanged; the console's Insights "Download CSV"
  (`utils/agency/insights/csv.ts`, the only CSV built in a browser; every other download comes
  from the server) guards every text cell. A `number` is never guarded. The super-admin builds no
  CSV or workbook.
- **SEC67. Draft call notes leave the device with the session.** The autosave's failure buffer
  (`agency.notes.<attemptId>` in `localStorage`) is cleared on every sign-out path with the other
  signed-in stores (`clearSignedInStores`), and when a session is adopted for someone other than
  the recorded owner (`agency.notesOwner`), or with no owner recorded. While the agent stays
  signed in it works as before. Where: `apps/console/src/utils/agencyNotes.ts`
  (`clearAllNoteKeys`, `claimNoteKeysFor`), `contexts/AuthContext.tsx`.
- **SEC68. A profile picture is shown only from Google's photo hosts.** `avatar_url` is the sign-in
  token's `picture` claim, which an account that is not Google's can set to any URL, so an `<img>`
  of it told that URL's owner who viewed the person and when. `UserAvatar` (top bar, Profile,
  station, the agent picker) renders only an https URL on `lh3`–`lh6.googleusercontent.com` (no
  userinfo, no port) and shows the initials otherwise; the CSP's `img-src` allows the same hosts
  and no others, so a component that skipped the check is still refused. The two lists are held
  equal by `web-edge.test.ts`. Where: `apps/console/src/utils/avatarUrl.ts`.
- **SEC69. No element text or attributes go to PostHog.** The console starts PostHog with
  `mask_all_text` and `mask_all_element_attributes`, so autocapture, rage clicks and dead clicks
  send the event, its (redacted) page and the clicked element's tag and position, never its text,
  `href`, `aria-label`, `title`, `value`, id or classes, which on these pages are customers'
  names, numbers and transcripts. A control can still be labelled on purpose with
  `data-ph-capture-attribute-<name>`. Named events, pageviews, page leaves, `$rageclick` and
  `$dead_click` keep their names. `before_send` also drops the element payload of any capture
  that still carries text or an attribute (`stripUnmaskedElements`), since the masking is the
  dependency's and the dead-click detector is a script it fetches at run time; a canary pins the
  option names in the pinned posthog-js. Insights or actions that matched an element's text or
  CSS selector need to be rebuilt on a named event or a `data-ph-capture-attribute`. Where:
  `apps/console/src/analytics/posthog.ts` (`ANALYTICS_PRIVACY_OPTIONS`), `analytics/redact.ts`.
  The super-admin has no PostHog. The mobile app sends named events and errors only (no
  autocapture, no replay), so it has nothing to mask.

### Access log and the web image (F9, F31)

- **SEC70. nginx's only access log has no query strings and no token path segments.** Both
  server blocks log with the JSON format `magick_edge`: time, client and forwarded addresses,
  method, `path`, protocol, status, bytes, timings, user agent, port. `path` is the request path
  with the query string dropped and each credential segment replaced by `:token`; the format uses
  no `$request`, `$request_uri`, `$uri`, `$args` or Referer (a join page's URL carries its token).
  Each block sets `access_log` itself, so the image's default `main` format (with `$request`) is
  never used. Where: `docker/nginx.conf`; guard `web-edge.test.ts`.
- **SEC71. The masked segments.** `/invites/<token>` and `/invites/<token>/claim` (not the route
  literal `/invites/resend`, the server's own list, `CREDENTIAL_PATH_LITERALS` in
  `utils/redact-url.ts`), the join pages `/join/<token>` and `/agency/join/<token>`,
  `…/pstn-stream/<token>[/<w>]`, and the media-stream path tokens
  (`…/media-stream/static/<call>/<token>`, `…/static-media-stream/<call>/<token>`,
  `…/browser-stream/<call>/<token>`). The query-string credentials (station and listen `?token=`,
  the carrier's `?token=`, a recording's `?sig=`) go with the query string. A new route that puts
  a credential in a path adds a line to nginx's `$log_path` map and a case to the test.
- **SEC72. nginx's error log is unchanged.** It is not formatted, and an upstream failure line
  names the request line, query string included (for example while the server restarts). It is
  kept at `error` because those lines are how an outage is diagnosed; the access log's 502 with
  its masked path says which request failed. Open item: ship the web container's stderr only to
  storage cleared on the same terms as the server's logs.
- **SEC73. The web image runs nginx's stable branch, pinned by digest.** `nginx:1.30-alpine`
  (1.30.9 when pinned, the stable branch since 1.28 was superseded) by its multi-arch index
  digest; the tag and digest are bumped together. 1.27.3 or later is needed for `server …
  resolve`; the config was checked with `nginx -t` on the pinned image. Where:
  `docker/web.Dockerfile`; guard `web-edge.test.ts` (stable branch, digest present).

### Open items

- PostHog's project is in the US region (`https://us.i.posthog.com` by default). A project is
  bound to its region, so moving to EU hosting is a new project and a change of
  `VITE_POSTHOG_HOST` and the key, not a setting here. The CSP follows the host.
- The server still stores whatever `picture` a token carries (`auth/firebase-identity.ts`); the
  console no longer shows one off the allow-list. Dropping it at write time is left to the
  sign-in work in §2, which owns that file.
- Insights, actions or dashboards in PostHog that matched autocapture by element text or
  selector (SEC69) need rebuilding on named events.
- SEC72's error-log residue.

## §5 Calls, recordings, uploads and analysis (SEC80–SEC99)

_To be written with the change._

## §6 Retention, erasure, audit and logs (SEC100–SEC119)

_To be written with the change._

## §7 Infrastructure and supply chain (SEC120–SEC139)

_To be written with the change._

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
