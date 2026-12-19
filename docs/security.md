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

Findings F3, F5, F18, F20 and F32. Each ruling: the rule, why, where.

### Sign-in (F3, F18)

- **SEC20. The Firebase Auth emulator is refused in production.** With `FIREBASE_AUTH_EMULATOR_HOST`
  set, firebase-admin accepts unsigned ID tokens, so anyone could sign in as anyone. The config
  (`sessions` block) reports an issue when it is set with `NODE_ENV=production`, and
  `initFirebase` throws before the SDK starts (`assertNoAuthEmulatorInProduction`), so a process
  built without the config check cannot start either. The e2e stack runs `NODE_ENV=development`
  and keeps the emulator. Where: `apps/server/src/config/blocks/platform.ts`,
  `apps/server/src/auth/firebase.ts`.
- **SEC21. A person's sign-ins can be ended on the server.** There is no Firebase service account
  to revoke a refresh token, so the server records the instant (`users.sessions_revoked_at`,
  `0113_user_sessions_revoked_at.sql`) and refuses every sign-in that began at or before it. Set by Sign out of all
  devices (SEC22), by a removal that leaves the person no active seat in any organisation (in the
  removal's transaction, SEC25) and by deactivating the user row (`userRepository.update`). The
  cached user row is dropped with retries (`invalidateUserCacheForRevocation`); the cache carries
  the column, so a cached row is judged too. Where: `packages/db/src/repositories/user.repository.ts`,
  `membership.repository.ts`, `apps/server/src/auth/session.middleware.ts`.
- **SEC22. Sign out of all devices.** `POST /auth/sign-out-everywhere`: anyone signed in, for
  themselves (not tenant-scoped). `POST /users/:id/sign-out-everywhere`: an admin, for a person
  they manage, with Remove's permission (`user.remove`) and reach (a seat of theirs in the caller's
  reach, every one of them below the caller; not oneself). Both answer `{ signed_out_at }`, or 503
  `cache_invalidation_failed` when the cached user row could not be dropped (re-sending records a
  later instant). The admin's is audited (`user.signed_out_everywhere`) and is on the tenant-access
  write allow-list: it takes access away and writes no organisation data, and a departing
  person's sign-ins must be endable on an organisation on hold. The console offers it in the
  profile menu (with a confirmation) and in a member's ⋮ menu on Team. The person keeps their
  seats and signs in again. Where: `auth.routes.ts`, `user.routes.ts`,
  `tenant-access/write-allow-list.ts`, `apps/console/src/components/layout/ProfileMenu.tsx`,
  `apps/console/src/pages/team/TeamPage.tsx`.
- **SEC23. The revocation rule.** A sign-in is refused when its token's `auth_time` (whole seconds,
  unmoved by token refreshes) is at or before `sessions_revoked_at` floored to the second, or when
  the token has no `auth_time` and a revocation is recorded. Refused 401
  `{ code: 'session_revoked' }` on every authenticated request and on `POST /auth/session`. Both
  clients already treat any 401 as "sign in again" (the agent app holds the sign-out until no call
  or wrap-up is on screen); the console's sign-in page says "You have been signed out" for this
  code (`?session=signed_out`) rather than blaming the six-hour timer. Where:
  `apps/server/src/auth/session-rules.ts`, `apps/console/src/api/client.ts`.
- **SEC24. A maximum sign-in age on the server.** A sign-in whose `auth_time` is more than
  `AUTH_SESSION_MAX_AGE_HOURS` ago (default 720, 30 days; 1–8760) is refused 401
  `{ code: 'session_too_old' }`. 30 days because the agent app has no cap of its own: an agent
  signs in again about once a month, never mid-shift by surprise more than that, and the console's
  six-hour cap (browser-side, `utils/session.ts`) still comes first there. Where: `session-rules.ts`,
  `config/blocks/platform.ts` (`sessions.maxAgeHours`).

### Remove, and what it takes away (F5, F32)

- **SEC25. Remove takes every seat in the caller's reach, at once.** `DELETE /users/:id/membership`
  by an organisation-wide caller revokes every active seat the person holds in the organisation
  (the organisation-wide one and each account's); before, only the strongest was revoked and any
  other kept working. The caller must outrank every seat removed, or nothing is removed (403).
  `revokeSeatsGuardingLastOwner` does it in one transaction: the person's user row, the tenant's
  owner rows and the seats are locked, the roles the route judged are re-checked (409 when one
  moved), the last owner is refused (400), the seats are revoked, their audit rows written (SEC27)
  and, when the person has no active seat anywhere, their sign-ins revoked (SEC21). A non-UUID id
  answers 404 at the edge. Where: `apps/server/src/api/routes/user.routes.ts`,
  `packages/db/src/repositories/membership.repository.ts`.
- **SEC26. An account-scoped caller removes the account's seat only.** A caller whose seat is
  scoped to one account removes the person's seat in that account; seats elsewhere are not theirs to
  see or take. The console says which ("They will lose access to this organisation, in every
  account." or "They will lose access to this account. Their access to other accounts does not
  change.") and sends the account in view when the caller acts through an account seat (no
  organisation-wide seat that may remove), so the server judges the seat the copy describes.
  Where: `user.routes.ts`, `apps/console/src/pages/team/TeamPage.tsx` (`removalConsequence`).
- **SEC27. Removal and role change are audited in their own transaction.** One
  `user.membership_removed` row per seat removed and one `user.role_changed` row per role change
  (resource `membership`, id the person's user id), inserted with the write (`afterWrite`), so a
  change is never without its row (a buffered row is lost with the process) nor a row without its
  change. Where: `user.routes.ts`, `audit/platform/catalog.ts`, `vocabulary.ts`.
- **SEC28. Remove never answers 2xx while a cache still grants the access (F32).** The cached
  membership (30 minutes) and, after SEC21, the cached user row are dropped with retries; when
  either cannot be dropped the answer is 503 `cache_invalidation_failed`, as Change role answers it
  (Q5), after the removal and the staffing close. The retry finishes the job: re-sent, a removal
  whose seats are already revoked (in the caller's reach, ones the caller could remove) drops the
  caches again and answers 200 `{ removed: 0, already_removed: true }` instead of 404. Chosen over
  a synchronous-only drop because a Redis outage would otherwise either fail the removal (the
  person kept) or report success while the cache kept them in; here the database is the truth, the
  answer says when it is not yet enforced, and the admin's retry enforces it. Where:
  `user.routes.ts` (`removeAgain`, `clearRevokedAccess`).
- **SEC29. A removed agent's station ends; a live call finishes first.** When a member's seat is
  revoked (Remove, Change role, an access save: `membershipRevoked`), their live agent session in
  that organisation is read with whether any seat still reaches its account. If none does, it is
  ended as Leave ends it (lease cleared, row left, Need help closed, station detached, an away
  phone told `ring_off left`), the station socket is closed 4404 `access_removed` (both clients read
  4404 as "this session is over") and the end is audited (`agency_session.left`, system actor,
  `reason: access_removed`). While a call is in flight (a live attempt, a redial being placed, a
  soft-phone call, an inbound call offered or connected, a lease `reserved` or `on_call`, an
  inbound call claimed) the end waits and is looked at again every 2 seconds: an admin's click
  never drops a customer on the line. With media workers each worker ends the stations it holds
  (told through the primary's `listen.revoke` relay); the primary ends a session no process holds
  a station for (OS7's rule). The station's presence renewal (every app ping, a console's throttled
  pong) reads the seat with the row it already reads, so a lost notification is caught within one
  renewal. Supersedes AX9's "a call already live finishes: nothing touches a station session" and
  the same default for Remove. Where: `apps/server/src/agency/station-seat-guard.ts`,
  `bootstrap/agency.ts`, `cluster/media-child.ts`, `agency/station-socket.ts`.
- **SEC30. Pacing offers nothing to an agent without a seat.** The tick's read of a campaign's live
  sessions carries `seat_active`, and a session without one is skipped from the next tick, whatever
  happens to its station (SEC29 may be waiting for a call to end). A seat reaches a session when an
  active membership in its tenant is the account's own or organisation-wide. "Without a seat" is
  read as membership rows in the tenant, none of them active and reaching the account: rows are
  never deleted (removal, role change and access saves set `status`), and an agent with no row at
  all cannot have joined, so such a session (a test fixture) is not judged. Where:
  `apps/server/src/db/repositories/agency/agent-session.repository.ts` (`STATION_SEAT_SQL`,
  `findLiveForCampaign`, `findByIdWithSeat`), `agency/pacing-engine.ts`.

### Invitations (F20)

- **SEC31. Only an agent's invitation may be accepted on another address.** An invitation for
  `viewer` or above (`viewer`, `operator`, `account_admin`, `tenant_admin`, `tenant_owner`) is
  claimed only by a sign-in whose email is the invited address (409 `address_required`
  otherwise; the invitation stays outstanding). Before, viewers and operators kept the flexible
  claim, so a forwarded or leaked invitation mail let anyone read the organisation's calls,
  contacts and reports. The agent keeps it: a personal Google account must still get an agent in,
  and an agent sees only their own work at a station. One rule, read by the claim, the claim's
  re-check under the user's lock (AX13), `GET /invites/:token`'s `requires_matching_address` and
  the console's invite panel ("They have to accept it signed in as this exact address"); the join
  pages already show "Use the address this invitation was sent to" whenever that flag is set.
  Amends B25. Where: `packages/contracts/src/rbac.ts` (`inviteRequiresMatchingAddress`),
  `apps/server/src/api/routes/invites.routes.ts`, `apps/console/src/pages/team/inviteForm.tsx`.
- **SEC32. The sender of an agent's invitation is told when it is accepted on another address.**
  The claim still binds and is audited (`email_matched: false`); then the invitation's sender is
  mailed "An agent invitation was accepted with a different email address", naming both addresses
  and the name the sign-in carried, with a link to Team, so a stranger let in by a forwarded mail
  is seen and removed (SEC25, SEC29) rather than left in an audit log nobody reads. Only while the
  sender still holds an active seat that may invite onto the claimed seat; a notification
  preference (`team.member.joined_with_other_address`, category Team, on by default, shown to the
  roles that can invite); one delivery per invitation (the ledger, failing closed). The claim does
  not wait for the mail. Where: `apps/server/src/notifications/invite-claimed-other-address.ts`,
  `notifications/templates/invite-claimed-other-address.template.ts`, `notifications/engine/catalog.ts`.

### Open items

- A super-admin's removal of a member (`super-admin/tenants.ts`, §3's surface) and an access save
  that leaves a person no seat end their station (SEC29) and their access (the cache drop), but do
  not revoke their sign-ins (SEC21); a person with no seat reaches no organisation data, so this is
  defence in depth only.
- `users.sessions_revoked_at` is in the user row the session payload returns (`SELECT *`, as
  `email_unverified` is); it is not in the `User` wire contract and no client reads it.

## §3 Super-admin sign-in (SEC40–SEC59)

_To be written with the change._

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
