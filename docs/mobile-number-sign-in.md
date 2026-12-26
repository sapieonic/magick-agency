# Mobile number sign-in for agents

Many agents have no email address. A supervisor can therefore invite an agent by mobile number, and
the agent signs in to the app or the console with that number and a code sent to it by SMS. Designed
2026-12-21, approved by Manas 2026-12-22. This doc holds the rulings MN1–MN19, the wire, what each
person sees, the set-up and what is not built. The tests are listed in `modules.md`, by area.

Firebase sends and checks the codes. This server never sees a code and never sends an SMS. It trusts
one thing: a Firebase ID token that says "this sign-in just proved this number".

## 1. The short version

1. A supervisor types a name and a mobile number on Team › Invite, and gets a link to share.
2. The agent opens the link, or simply opens the app and chooses "Sign in with mobile number".
3. Firebase texts a code to the number the agent typed; the agent enters it.
4. The server finds the invitation to that number and gives the agent the seat.

The link is a shortcut. The key is the code: a forwarded link gives nobody a seat.

## 2. Rulings

MN1–MN13 follow the design Manas approved. MN14–MN18 were made during the build; Manas
approved them, and decided MN19, on 2026-12-26.

| ID | Topic | Rule |
|---|---|---|
| MN1 | One number, one person | `users.phone_e164` is unique. Two organisations that invite the same number invite the same person, as two that invite the same email address do. It is not `users.phone_number`, which anybody could type and nobody proved; nothing may match a person on that column |
| MN2 | No made-up email | `users.email` is NULL for a person with only a number. Code that needs an address must handle its absence; no placeholder address is ever written |
| MN3 | Agents only | A person without an email address may hold the role `agent` and no other (`roleAllowsPhoneOnly`, the line SEC31 draws). An SMS code proves less than an email account: a SIM can be swapped, and an unused number is given to a new customer. Held on every path that gives a role: the invite (`phone_agents_only`), a role change by the tenant or a super admin and an access save (409 `email_required`), adding an existing person, and a CHECK on the invitation |
| MN4 | What proves a number | A token whose `sign_in_provider` is `phone`, with `phone_number` equal to the invited number as a string. A number merely linked to an email or Google sign-in proves nothing now, and the `phone_number` in a request body never does. Everything typed goes through `parseSignInNumber`, which writes numbers the way Firebase does |
| MN5 | What a link shows | `GET /invites/:token` gives the organisation, the inviter and the last four digits of the invited number, never the whole number. The page compares the typed number's ending first, so a wrong number costs no SMS. Claiming with any other sign-in is 409 `phone_required` and leaves the invitation open |
| MN6 | Signing in without the link | `POST /auth/session` with a proven number that belongs to nobody signed in yet: at least one open invitation → 403 `invite_pending`, naming who invited them; the client asks, and Accept sends the request again with `accept_invitations: true`. None open but the number was invited → `invite_expired`. Never invited → `no_membership`. Accepting takes every open invitation to the number. A seat remembers the invitation it was given with (`memberships.phone_invite_id`; one invitation may give several, AX10), and opens only when that one is accepted. Any other seat is paused at that moment (MN12): it was offered to whoever had the number while its own invitation was open. A new link takes the old one's place for every seat that came with it. A seat an access save gives before the first sign-in comes with the person's outstanding invitation in that organisation |
| MN7 | Names | An invitation to a number needs a name, because an SMS sign-in brings none. Everywhere a list, report or audit row names a person: the name, else the email address, else `Mobile ending 4821` (`personLabel`, `personLabelSql`) |
| MN8 | Who passes on the invitation | The supervisor does. We send nothing. The answer to the invite carries the link and `channel: 'phone'`; the console offers Copy and WhatsApp, and says the agent can also just sign in with the number |
| MN9 | The switch | `PHONE_SIGN_IN_ENABLED` (default off) and `PHONE_SIGN_IN_CALLING_CODES` (default `91`), told to clients in `GET /client-config` as `phone_sign_in`. An environment setting, not a tenant flag: it is needed before anybody is signed in, and it depends on the Firebase project. Off: no new invitation to a number, and clients hide the option. A person already signed in with a number stays signed in, but has no way back in once that sign-in ends (6 hours on the console), so it is a stop for everybody, not only for new people |
| MN10 | Daily limit | One organisation may send `PHONE_SIGN_IN_INVITES_PER_DAY` (default 200) invitations to numbers in any 24 hours, new links for old invitations included; past it, 429 `phone_invite_limit` with `Retry-After`. Counted under a lock, so invitations sent at once cannot pass it together |
| MN11 | Who sees the number | In full: the person, those who manage them (`user.invite`) and super admins. The member list gives anybody else what to call the person and no number. Logs, audit rows, analytics and join links carry the last four digits at most |
| MN12 | The pause | A seat of a phone-only person is paused (`status = 'inactive'`, `paused_at`) once the number has gone unproved for `PHONE_SIGN_IN_PAUSE_AFTER_DAYS` (default 60, at most 85: an operator may give a disconnected number away after 90). The clock runs from the later of `users.phone_verified_at` and `memberships.resumed_at`, which every seat given to a phone-only person sets, so a seat given after a long gap has its full period. The proof is the moment of the sign-in (`auth_time`), not of the request, and is recorded only while a seat is active: somebody whose every seat is paused may be the number's new owner, and must not vouch for the old one (MN14). A background job does it, and `POST /auth/session` checks the same rule **before** it records the new proof, so the first sign-in after a long gap never slips in between two runs. A new invitation or a new link checks it first too, so a seat the job has not reached yet is treated as paused (MN13). A sign-in lasts at most `AUTH_SESSION_MAX_AGE_HOURS`, which boot requires to be shorter, so nobody at work is paused. Campaign staffing and assigned contacts are kept. Not applied to a person who has an email address, nor to one who has never signed in (their invitation expires instead) With every seat paused, the session answers with `access_paused` and without the name and picture, which may be a former holder's |
| MN13 | Turning a seat back on | `POST /users/:id/resume`, for whoever may invite the person: sets the seat active and `resumed_at` to now, so the agent has the full period to sign in. It turns on every paused seat of theirs that the caller may manage: all of them for an organisation-wide caller, their own account's for an account-scoped one. A new link for a paused seat (`POST /invites/resend`) does the same; for an active seat it turns nothing else on. A new invitation (`POST /users/invite`) turns on the paused seats in the accounts it names, and answers the name they go by and `access_resumed: true`, since the supervisor may have typed another name. Each seat turned back on gets a `user.access_resumed` audit row. It hangs on no invitation any more (`phone_invite_id` becomes NULL): it holds the number for its whole pause period (MN14), even when the link sent with it runs out unanswered. The console asks the supervisor to check that the person still has the number |
| MN14 | A number given up | On an invitation to a number that is on record but **not in use**, the number and its Firebase account are taken off the old person (`phone_released_at`) and a new person is made. In use means: proved within the pause period, or an invitation to it is open, or another organisation turned a paused seat of theirs back on within the pause period (MN13), or gave them one, new or after a removal, in that time, unless its invitation ran out or was withdrawn unanswered, or the inviting organisation itself has a seat for that person that is not removed. Otherwise the new owner of a recycled number would appear under the old owner's name and history. A seat the old person could still open is paused with it, and each organisation where they still have a seat gets a `user.phone_released` audit row, which does not say who invited the number. A released person cannot be resumed or re-sent (409 `phone_released`): remove them and invite them again |
| MN15 | Mail | A phone-only person is sent no mail. Every sender skips a person without an address, and lists that pick mail recipients leave them out. Their notification settings say so |
| MN16 | A wrong number | There is no "change number". Remove the person and invite the right number; a number nobody proved is free again as soon as its invitation closes (MN14) |
| MN17 | The proof is refreshed only for the same number | A sign-in moves `phone_verified_at` forward only when the token's number is the person's own `phone_e164` |
| MN18 | A former holder of the number | Firebase keeps one account per number for ever, and a refreshed token says the number was proved for as long as the session lives. So: (a) a person without an email address is let in only by a sign-in made with their own number, on every request, never by a password or a Google account linked to the same Firebase account; and an SMS sign-in never opens the account of a person with an address, nor accepts an invitation sent to one, because the agents-only rule (MN3) and the pause (MN12) would not hold for them (401 `phone_sign_in_required`, `email_sign_in_required`: the clients name the way in that works). (b) A Firebase account new to the person joins only with a code typed within the hour (401 `session_too_old`), and every older sign-in on it ends. (c) A seat given to, or turned back on for, a person who holds no other ends their sign-ins older than an hour |
| MN19 | A name another organisation gave | An invitation to a number somebody already has never shows the inviting organisation their stored name or picture until they accept. Until then it sees the name its own supervisor typed, everywhere: the answer to the invite, the "already on your team" refusal, Team, reports, call lists, and messages to customers. The name is kept on each of their seats there (`memberships.invited_name`), a seat an access save adds included, and is cleared when an invitation of that organisation is accepted (MN6). Signing in for their own organisation accepts nothing: otherwise inviting a number and waiting a day would tell its owner's name. So somebody who already signs in elsewhere, uses the new seat and never opens the link keeps the typed name there. Somebody who once accepted there keeps their own name when invited again. What can still be told is that the number is registered: the person is not shown as waiting to join. Super admins see the stored name. Invitations to email addresses are as they were |

## 3. The wire

Types: `packages/contracts/src/api/platform/{auth,invite,team,client-config,super-admin}.ts`; the
role rule `packages/contracts/src/rbac.ts`; the number rule and the names
`packages/domain/src/sign-in-number.ts`; shared cases `packages/contracts/fixtures/agent/sign-in-numbers.json`;
the schema `packages/db/migrations/0128_mobile_number_sign_in.sql`; the SQL name
`packages/db/src/utils/person-label.ts`.

| Route | With a number |
|---|---|
| `GET /client-config` | `phone_sign_in: { enabled, calling_codes }` |
| `POST /users/invite` | `{ phone, name, role: 'agent', … }` in place of `email`; 409 `phone_already_member`; `channel: 'phone'`, `sign_in_url`, no `invite_email` |
| `POST /invites/resend` | a new link, nothing sent; `channel: 'phone'`; for a paused seat, the person's paused seats the caller may manage are turned back on |
| `GET /invites/:token` | `email: null`, `phone_last4` |
| `POST /invites/:token/claim` | 409 `phone_required` with `phone_last4` |
| `POST /auth/session` | 403 `invite_pending` with `invitations`, 403 `invite_expired`; `access_paused: true` on a 200 with no active seat |
| `GET /auth/me` | `access_paused` as above |
| `GET /tenants/:id/members` | `user.phone_e164`, null without `user.invite`; `?include=paused` adds paused seats with `paused_at` |
| `POST /users/:id/resume` | new |
| `PUT /users/:id/role`, `PUT /users/:id/access`, super-admin role change | 409 `email_required` |

## 4. What each person sees

**The supervisor** (Team). Invite has one field, "Email or mobile number"; a number turns the role to
Agent and asks for a name. The hand-off says nothing was sent and offers Copy link and WhatsApp; when the
organisation knew the number already, it says as whom, and whether their paused access is on again. The
list shows the name with the number under it, "Paused" on a paused person with "Turn access back on",
a note to remove and invite again somebody whose number went to a new person (MN14), and explains
why a phone-only person cannot be given another role. With the switch off, the form is the email form
it was.

**The agent.** "Sign in with mobile number" on the app and the console: country (when there is more
than one), number, code. The code step shows the number with "Change", counts down to "Send again",
and fills the code in from the SMS where the phone allows. Every failure says what to do next. From a
link the invited number's ending is shown, and a different number is caught before a code is sent.
Without a link, the agent is asked to accept by the organisation's name. A paused agent reads that
their access is paused and that their supervisor can turn it back on. When the server no longer takes
the sign-in a code gave (401 `session_too_old`), both clients sign them out and ask for the number
again, on the invitation's own page if that is where they were. An invitation opened after the option
was switched off says that it is not available, before a code is paid for.

**The super admin** sees the number where the email address would be, and cannot give a phone-only
person another role. A paused seat is labelled Paused; it can be revoked, not given another role.

**Anybody reading a report, a call list or the activity log** sees the name, or `Mobile ending 4821`.

## 5. Set-up

`operations.md` lists the variables; `DEPLOYMENT.md` 8.10 the Firebase steps. Turn `PHONE_SIGN_IN_ENABLED`
on last. In the Firebase project: the Phone provider, billing (SMS are charged), the SMS region policy
with the same countries as `PHONE_SIGN_IN_CALLING_CODES`, the console's domains, the Android app's
SHA-256 fingerprints, the APNs key for iOS, and App Check. App Check may be enforced for Authentication
only once every client in use sends its token, or those clients can no longer sign in at all.

## 6. Not built

- Joining an email address and a mobile number on one person. Somebody who signs in by email and is
  then invited by number becomes a second person.
- Inviting many agents from a file; sending the invitation by SMS ourselves (India needs DLT
  registration).
- Not yet run: a real SMS, a real phone, the iOS build, App Check enforcement.
