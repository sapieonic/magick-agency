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

Answers F6. A super-admin manages every tenant, user, number, limit and carrier credential, and
signed in with a password alone, for a 4-hour token nothing could end. Sign-in now takes two
steps, failures are uniform and locked out, and sessions are short and can be ended.

**The flow.** `POST /super-admin/login` (email, password) → a five-minute challenge, never a
session → `POST /super-admin/login/mfa/verify` (a six-digit code or a recovery code) → a one-hour
session. An admin without two-step sign-in gets an `enrol` challenge instead:
`POST /super-admin/login/mfa/enrol` (a new secret: the `otpauth://` URI and the base32 key) →
`POST /super-admin/login/mfa/enrol/confirm` (the first code) → the session and ten recovery codes.

- **SEC40. Every super-admin uses two-step sign-in; set-up is forced.** An admin without it gets
  no session until they enrol: the password step answers `mfa: 'enrol'` and only the set-up
  routes accept that challenge. The console shows the QR code (drawn in the browser, so the
  secret never goes to a third party) and the key as text, and takes the first code to confirm.
  Calling set-up again replaces a pending secret; an enabled one is never replaced this way.
  *Why:* a stolen or guessed password is the whole account today, and an optional second factor
  is the one the account that matters most never turns on. *Where:*
  `apps/server/src/api/routes/super-admin/login.ts`, `apps/super-admin/src/pages/auth/SuperAdminLoginPage.tsx`,
  `components/auth/MfaQrCode.tsx`; `super_admins.mfa_enabled_at` (`0117_super_admin_mfa.sql`).
- **SEC41. Codes are RFC 6238 TOTP and each works once.** SHA-1, 30-second steps, six digits, the
  step before and after accepted for clock drift, compared in constant time; built on
  `node:crypto` and tested against the RFC 6238 and RFC 4226 vectors. The step a code matched must
  be later than the last one used (`mfa_last_used_step`), set in one conditional `UPDATE`, so two
  sign-ins racing with one code cannot both pass. *Why:* a code seen over a shoulder or phished in
  real time must not open a second session. *Where:* `apps/server/src/auth/totp.ts`,
  `superAdminRepository.acceptTotpStep`.
- **SEC42. The secret is sealed at rest.** The TOTP secret is sealed with the credential sealer
  (envelope AES-256-GCM under `TELEPHONY_CREDENTIAL_KEYS`, the keyring of carrier credentials and
  MagickVoice keys), its context bound to the purpose (`super_admin_totp`, tenant `platform`), the
  admin's id and the secret's version, so a sealed secret copied to another admin, purpose or
  enrolment does not open. *Why:* a database dump alone must not yield working codes. *Where:*
  `apps/server/src/auth/super-admin-mfa-secret.ts`.
- **SEC43. Ten recovery codes, shown once, stored hashed, each single-use.** 16 base32 characters
  (80 bits) each, shown as `XXXX-XXXX-XXXX-XXXX`, made when set-up is confirmed and shown only in
  that answer; the console asks the admin to confirm they are saved before going on. Stored as a
  domain-separated SHA-256 (`super_admin_recovery_codes`), used with one conditional `UPDATE`
  (`used_at IS NULL`). Signing in with one tells the admin how many are left. *Why:* a lost phone
  must not lock the only admin out, and a leaked table must not hold usable codes. *Where:*
  `apps/server/src/auth/super-admin-recovery-codes.ts`, `superAdminRepository.useRecoveryCode`.
- **SEC44. Every failure looks the same.** Unknown email, inactive admin, wrong password, wrong or
  reused code and wrong recovery code all answer the same 401
  `{ error: 'Unauthorized', message: 'Invalid credentials' }`; an unknown email still runs one
  bcrypt compare (against a fixed dummy hash of the same cost) so the answer takes as long. A
  challenge is its own token kind (its own `type` and audience, HS256 pinned), carries the token
  version (SEC47) and its stage, and opens only the second step; a lapsed or voided one answers
  401 `mfa_challenge_expired`, and the console goes back to the password. *Why:* the old login
  told an inactive admin apart (403) and answered an unknown email faster, which let anyone list
  admin addresses. *Where:* `login.ts` (`SIGN_IN_FAILED`, `DUMMY_PASSWORD_HASH`),
  `apps/server/src/auth/super-admin-session.ts`.
- **SEC45. Ten failures lock an address for 15 minutes; the lockout fails closed.** Failures are
  counted per email (lower-cased, then hashed, so no address sits in Redis), known or not, at
  either step; the tenth locks the address for 15 minutes (429 `sign_in_locked`, "Too many failed
  sign-ins. Try again in 15 minutes."), and only a full sign-in clears the count. The count is in
  Redis with a TTL; if Redis errors or takes over 2 seconds, sign-in answers 503 rather than run
  unguarded. The per-IP limits stay in front, keyed on the IP alone: 5 a minute on the password
  step, 10 a minute on the second-step routes. *Why:* the per-IP limit alone allowed 7,200
  password guesses a day from each IP, and an attacker has many IPs. *Where:*
  `apps/server/src/auth/super-admin-login-guard.ts`, wired in `api/platform.plugin.ts`.
- **SEC46. Resetting two-step sign-in.** Another admin resets it from the Admins page
  (`POST /super-admin/admins/:id/mfa/reset`, with their own password; never their own, never the
  system admin's); when no admin can sign in, the operator resets it on the server:
  `node dist/create-super-admin.js --reset-mfa --email <email>`. Either way the secret, the
  enrolment and every recovery code go, every session of that admin ends, they set it up again at
  their next sign-in, and an audit row is written (`reset_admin_mfa`, or `reset_mfa` with
  `via: cli`). *Why:* a lost phone without the codes needs a way back that is deliberate and
  recorded. *Where:* `api/routes/super-admin/admins.ts`, `apps/server/scripts/create-super-admin.ts`.
- **SEC47. Sessions can be ended: the token version.** Each admin has a `token_version`; a session
  carries it as `ver`, and the middleware refuses a session whose `ver` is not the admin's
  current one (or whose admin is no longer active). It moves on a password change (by the admin,
  who stays signed in on a new token, or by another admin), a two-step reset, a deactivation, a
  confirmed set-up and sign-out (`POST /super-admin/logout`, which the console calls before
  clearing its token). A token signed before 0117 has no `ver` and is refused. *Why:* a 4-hour
  bearer token that nothing could end outlived every response to a stolen laptop. *Where:*
  `apps/server/src/auth/super-admin.middleware.ts`, `api/routes/super-admin/account.ts`,
  `super_admins.token_version`.
- **SEC48. One-hour sessions, refreshed while in use, never past 12 hours.** A session lasts an
  hour. The console swaps it for a fresh one (`POST /super-admin/session/refresh`) when under
  45 minutes are left and the admin is at work (a request, a click or a key, checked at most once
  a minute), so a working admin is not signed out and one away for an hour is. No token outlives
  12 hours from the sign-in (`auth_time`): its expiry is the sooner of the two, and refresh is
  refused after it. *Why:* a short token limits what a stolen one is worth; the sliding refresh
  keeps it from costing the admin a sign-in every hour. *Where:* `super-admin-session.ts`,
  `apps/super-admin/src/api/super-admin.ts` (`maybeRefreshSession`),
  `contexts/SuperAdminContext.tsx`.
- **SEC49. New and changed super-admin passwords are at least 12 characters.** Creating an admin,
  changing one's own and resetting another's all refuse a shorter one; existing passwords keep
  working until changed. *Why:* 8 characters was the floor for the account that manages all the
  others. *Where:* `apps/server/src/api/validators/super-admin.validator.ts`
  (`SUPER_ADMIN_PASSWORD_MIN`).
- **SEC50. `SUPER_ADMIN_JWT_SECRET` should be 32 characters or more.** Under 16 is still refused
  at load; under 32 logs an error at every boot (component `super-admin-auth`) naming the fix.
  Boot does not stop on it, so a deploy never takes the dialler down for the admin console.
  Rotation: `DEPLOYMENT.md`, "Rotating secrets". *Where:* `superAdminBootProblems`,
  `bootstrap/platform.ts`.
- **SEC51. The super-admin console is never open to the internet.** `DEPLOYMENT.md` §8.4 offers a
  tunnel, a VPN, or a domain behind an IP allow-list; the "open to everyone" Caddy block is gone.
  *Why:* even with two steps, an open login page is a target and shares one rate-limit bucket for
  every admin.
- **SEC52. Two-step sign-in needs the keyring, and fails closed without it.** With
  `TELEPHONY_CREDENTIAL_KEYS` unset, a right password answers 503 `mfa_unavailable` (no
  challenge), and boot logs an error. A secret that will not open (a key id dropped from the
  keyring) answers 503 with "Ask your operator to reset it": the fix is SEC46's reset. *Why:* a
  second factor that silently turns itself off is none. *Where:* `super-admin-mfa-secret.ts`,
  `login.ts`.

**Rollout.** `0117_super_admin_mfa.sql` adds the columns and the recovery-code table; every admin starts
without two-step sign-in and every session signed before it ends. Set `TELEPHONY_CREDENTIAL_KEYS`
before deploying (SEC52). Each admin sets up two-step sign-in at their next sign-in.

## §4 Web edge and browser privacy (SEC60–SEC79)

_To be written with the change._

## §5 Calls, recordings, uploads and analysis (SEC80–SEC99)

_To be written with the change._

## §6 Retention, erasure, audit and logs (SEC100–SEC119)

_To be written with the change._

## §7 Infrastructure and supply chain (SEC120–SEC139)

_To be written with the change._

## §8 The agent app (SEC140–SEC159)

_To be written with the change._
