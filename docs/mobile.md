# The agent mobile app

The agent-only app in `apps/mobile`: one Flutter project that builds the Android and the iOS app.
Agents sign in, go on duty on a campaign, take power-dialled calls and customers who ring in, dial
numbers themselves on the soft phone, write up each call and see their own numbers. Supervisors and admins stay on the web
consoles. This doc covers what V1 does and leaves out, how it talks to the server, the rules that
keep a customer from reaching an absent phone, and how it is built and tested. Running it
locally: `apps/mobile/README.md`. As of 2026-11-10.

## Scope

**In V1**:

- sign-in (email, Google and, where the server offers it, a mobile number and an SMS code) and the
  invite flow, to an email address or to a number. See "Mobile number sign-in" below;
- account choice and the campaign list;
- the pre-flight checks;
- the station: go on duty, take calls, notes, dispositions, DNC, breaks and leave;
- inbound calls on the station (customers who ring one of the account's numbers, put through to
  an agent on duty with the app on screen): the offer with its chime, the call and its outcome, as
  on the console (IQ46, IQ47). See "Inbound calls" below;
- Mode B on Android: an agent who opts in has the phone rung for an inbound caller while they are
  away from the app (IQ58–IQ74). See "Ringing while away (Mode B)" below; iOS is designed only;
- the soft phone (manual dialling, decision M2): the Phone tab, and in place on the station after
  "Switch to soft phone" (SP7). See "The soft phone" below;
- My performance and My calls (one list of the agent's calls of every type, with chips; the app
  needs a server that has `GET /proxy/agency/my-calls`: **deploy the server before handing out
  the APK**, and against an older or rolled-back server the tab says "My calls needs a newer
  version of the server. Ask your admin to update it." while the rest of the app works,
  `DEPLOYMENT.md` 12; "My calls"
  below and [`call-log.md`](call-log.md) §7). Since 2026-12-21 a card the agent may play has
  **Play recording** (CL62), each My customers row has **See calls** (that customer's calls in a
  sheet, CL64, CL65), and on duty the tab opens My calls in a sheet over the station (M4 as
  amended);
- customer history: search one full number (the search icon on My calls) and see its contacts,
  DNC status, open items and timeline across the accounts the agent belongs to, with the console's
  number rule (country picker, helper text, preview, refusals). See [`customer-history.md`](customer-history.md) §5.
  The picker starts on the platform default (`GET /proxy/agency/customers/options`, +91 while it
  loads or when it cannot be read). The page has the console's content: a copy button, every
  console filter (the channel and "Connected calls only" on the page, campaign, days, outcome,
  outcome code and agent in a "Filters (N)" sheet), redial chains, the follow-up of an open
  override, and the console's empty-state rule. Since 2026-11-22 the timeline holds the calls the
  number made to us too (an "Inbound call" entry with an Answered, Missed or To follow up pill,
  an **Inbound calls** chip, "N calls received · M answered" in the summary;
  [`call-log.md`](call-log.md) §8). Two differences: no CSV export (the console's only,
  CH13), and the app never opens a call page (CH8). The empty box and "too short" refusals show
  when Search is pressed, the others as typed. Recent searches (last five) stay on the device
  until Clear or any route to the signed-out state (sign-out, a refused session, start-up with
  nobody signed in);
- Missed calls (inbound calls that reached nobody, assigned to the agent): My calls' **To follow
  up** chip, with what the agent still owes as its badge and the open count on the tab, Call back
  into the soft phone and Mark handled; the Missed calls list (the team's calls to claim,
  voicemails, Reopen) is one tap from it. See "Missed calls" below;
- the Me tab: account switch, email preferences, the dark theme switch, sound and vibration,
  diagnostics, sign out.

**The tabs**: Station, Phone, Performance, My calls, Me. The Phone tab shows only where the soft
phone is available to the agent (decision M3); without it the bar has four tabs. Missed calls is
not a tab: it is My calls' To follow up chip, and the My calls tab carries its badge.

**The tab rule** (decision M4):

- On duty on a campaign and not on a break, the agent stays on the station: Phone, Performance
  and Me are disabled (a long press says why), and every route, an invite link included, leads back to
  the station. The My calls tab stays open: it opens the whole of My calls in a sheet over the
  station, which keeps its place in the queue ("My calls" below; amended 2026-12-21, default,
  pending Manas: until then the tab was disabled on duty, or opened only the Missed list, IQ48).
- A call takes the screen from wherever the agent is and hides the bar: a campaign call, or a
  soft-phone call on the line (dialing, ringing, on the call).
- A soft-phone call that ended and owes its outcome holds the agent on its screen too (the Phone
  tab, or the station for a campaign switched to the soft phone), but the bar stays: every other
  tab is disabled with "Save this call's outcome to open this", and a sign-out waits.
- An idle soft phone holds nothing. On a break, or after leaving the station, the agent moves
  freely.
- With a soft-phone session open, the Station tab opens the campaign list with "Your soft phone
  is open". A campaign switched to the soft phone is reached from the Phone tab too.

**Out of scope**, kept on the web console:

- supervising, the floor, coaching;
- campaign set-up and rosters;
- transcripts, and recordings beyond the agent's own route: a supervisor's reads; an agent plays a
  call's recording only through `GET /proxy/agency/my-recordings/:callType/:callId` where the
  campaign allows it (`decisions.md` AV6), which the app calls from My calls' cards since
  2026-12-21 (CL62; not yet from the station's Last calls or customer history, AV13);
- the soft phone's supervisor side: the account's soft-phone calls and Settings → Soft phone;
- team and invite management.

DTMF is not built on either client ([`softphone.md`](softphone.md) §8).

The app is a second client of the same server as the console: the public API (`/auth`,
`/accounts`, `/proxy/agency/*`) and the station WebSocket. It has no API of its own.

## The rule that shapes everything

**Waiting for a call requires the app on screen.** A phone in a pocket with the app in the
background cannot be trusted to ring: the OS may freeze the process, and the dialer would bridge a
customer to nobody. So:

- **Leaving the app while `available`** sends `POST /proxy/agency/sessions/:id/break
  {reason: 'device_away'}` at once. The server applies it by CAS (`api/routes/agency/device-away.ts`).
  It stops its app-level pings, but that alone does not take the agent out of the pool while the
  process lives: the OS keeps answering the server's protocol pings, so the station stays open and
  the agent stays dialable until the 45 s `available` lease lapses. So a pause that fails
  (`409 state_changing`, 429, 5xx, no network) is asked for again (1, 2, then every 3 s), and if it
  has not landed within 10 s, or is refused outright, while the agent is still `available`, the app
  closes the station socket itself: the server's close handler (`releaseStationOnClose`) writes the
  agent `offline` at once, and the app reconnects on return (the agent then goes available by
  hand). A local notification says "You're paused. Open the app to take calls again."
- **A short absence returns on its own (IQ50).** Back in the app with the app's own `device_away`
  pause applied (not queued behind a call) and begun less than `deviceAwayReturnGrace` (30 s,
  contracts `DEVICE_AWAY_RETURN_GRACE_MS`) before, by the server's `since` (the phone's clock as
  the fallback), the agent is returned with the ordinary `/available`, decided once the socket is
  open and no pause request is in flight. A longer absence, another break taken meanwhile, or a
  refused return keeps the away card and its tap. Meanwhile the server counts the paused agent as
  one who could take a caller (`inbound.md` §5.1), so callers queue for them. On every return from a
  `device_away` pause (and when a `phone_call` pause ends) the station publishes the pause's start
  (`away_return.dart`), and the Missed feature (`rang_while_away.dart`) asks once,
  `GET /inbound/missed/count?assignee=me&since=…`: "N customers rang while you were away" (or "…on
  your phone call"), politely announced, with "See missed calls" and Dismiss, until dismissed or
  opened, a call reaches the agent, or they leave the station. Nothing for 0 or a failed read.
- **A cellular call while available (IQ51)** pauses the agent with the reserved break `phone_call`
  ("Phone call"; the server's rules are `device_away`'s, `inbound.md` §6) for the length of the
  call, and returns them when it ends, only while they are still on that pause (a break taken
  meanwhile, or a supervisor's change, is kept). A pause the server queued behind a reservation is
  withdrawn when the cellular call ends; a failed pause is retried on the away delays, then the
  agent is told "We couldn’t pause you for your phone call. Take a break, or a customer may be put
  through while you’re on it." A call that ends while the app is away returns them only if they
  come back within 30 s. During a station call nothing changes (the audio interruption). Detection
  is `agent_audio`'s `PhoneCallChanged`, asked for only while it can matter, with no runtime
  permission: Android reads the audio mode (ringtone, in call, call screening, call redirect; the
  app's own `MODE_IN_COMMUNICATION` is not a phone call; `OnModeChangedListener` on API 31+, a
  1 s read below), iOS CallKit's `CXCallObserver` without the app's own calls
  (`packages/agent_audio/README.md`). Not run on a phone; the Swift has never been compiled.
- **Leaving during `reserved`, `on_call` or `wrapup`**: the call keeps going (the audio session,
  CallKit on iOS and the on-duty foreground service on Android keep the process alive), and
  `device_away` is QUEUED behind it, so the agent is paused after the call rather than made
  available while away. In wrap-up, a notification carries the save-by time. If Android stops
  the on-duty service mid-shift anyway, the app hears it (an `OnDutyServiceStopped` event, shown
  as `MicProblem.serviceStopped`) and restarts the service on resume.
- **Coming back**: the app cancels those notifications, resumes pings, reconnects if needed and
  trusts the `ready` snapshot. `ready` (and the join's answer) carry `break_reason`, so a
  `device_away` break shows the "Paused · you left the app" card even after Android killed the
  app; any other reason shows that break's label. The app's own memory of asking is only the
  fallback for a server that sends no reason. The return is the ordinary `/available`. A pause
  queued behind a call is cancelled on return, however it was queued (asked as a queue, or asked
  at once and queued by the server because a call came in) and even when its answer lands after
  the return. A pause asked for and never confirmed, on a socket still open, is followed on return
  by `/available`, so a lease that lapsed while away is renewed and the agent really rings.
- **A soft-phone session** is never `available`: it is always on the `soft_phone` break, so it can
  never be handed a customer. The app sends no `device_away` for it (the server would change
  nothing anyway, `decideDeviceAway`). Idle in the background, it stops its app pings and
  reconnects on return, like a break. A soft-phone call counts as a call: while it is live or owes
  its outcome, the app keeps its pings and reconnects at once in the background, the audio session
  and the on-duty service keep the process alive, and with the outcome owed the notification
  carries the save-by time ("Save the outcome by 11:28").
- **While on duty and in the foreground**, the screen is kept awake (`wakelock_plus`). On a
  soft-phone session only while a call is live or owes its outcome: nothing arrives at an idle
  soft phone unasked.

`device_away` is a reserved break code (`packages/contracts/src/agency/breaks.ts`), like
`soft_phone`: no campaign may list it, and the console floor labels it "Away (app in background)".

**The one exception (Mode B).** An agent who opted in on this phone, on an account with ringing on,
leaves the app on `away_ring` ("Away · this phone rings for inbound calls" in the app; the console floor labels it "Away · rings for inbound") instead: still paused and offered nothing
on screen, but their phone is rung for an inbound caller. See "Ringing while away (Mode B)".

## Talking to the server

| Concern | How |
|---|---|
| Identity | Firebase ID token as `Authorization: Bearer`, from Firebase's own cache (it refreshes the token itself), forced fresh once on a 401 (`lib/core/api/api_client.dart`). The station refreshes a token older than 50 min before it mints a station token. A token Firebase cannot mint offline is a network error, never a sign-out |
| Scope | `X-Tenant-Id` / `X-Account-Id` from `RequestScope`, set by the app gate after account choice |
| Client | `X-Client: magick-agency-mobile/<semver>+<build> (<ios\|android> <osver>; <model>)`. It labels logs (`utils/client-header.ts`) and picks the mobile station intervals. It is never a rate-limit key or a security input |
| Rate limits | Per verified user (`RATE_LIMIT_USER_MAX`, 300/min), plus a bearer IP bucket (3000/min) so a call-centre NAT does not pool agents into one 200/min bucket ([`architecture.md`](architecture.md), decision Q9 amendment) |
| Joining | `POST /proxy/agency/sessions`: needs an active staffing row on the campaign, else `403 not_staffed`. A live session on another campaign or on the soft phone is a 409 the pre-flight screen resolves (leave it, or close the soft phone). The 409 names the session and its account; the app leaves it in that account. A server that names neither gets "leave it where it's open" rather than a rejoin in the wrong account |
| Version gate | `GET /client-config` (public): `mobile.min_supported`, `latest`, `store_urls`. Below the minimum, the app blocks on "Update required". A failed read never blocks start-up |
| Mobile number sign-in | `phone_sign_in` in the same `GET /client-config`: the option and its countries. Absent (an older server) is off. `POST /auth/session` answers a proven number: signed in, `access_paused`, or a 403 `invite_pending` / `invite_expired` / `no_membership`; Accept repeats it with `accept_invitations` |
| Upload check | `POST /client-config/uplink-probe` (authenticated, 64 KB cap, 6/min per user): pre-flight times a 32 KB upload and refuses "Go on duty" below 64 kbps |
| Invite links | `https://<console host>/agency/join/<token>` opens the app through App Links / Universal Links; the web image serves `assetlinks.json` and `apple-app-site-association` (`docker/mobile-app-links.sh`, [`operations.md`](operations.md)) |

## One station per agent

An agent is live in one place at a time (decisions OS1–OS8): one live session across every
tenant, and its station on one device. This install is one device: it sends a `device_id` (32 hex
characters, made once and kept in the preferences store, `lib/core/station/station_device.dart`)
on the join, the soft-phone open and every station-token mint. The server keeps which device holds
the station and refuses the others `409 station_on_other_device` unless they ask to take it over.

- **Takes the station over** (`take_over: true`): "Go on duty" (and the pre-flight's leave-and-join
  remedies), "Use this phone instead" after 4409, "Use it on this phone", and any soft-phone open
  the agent asks for.
- **Never takes it over**: the reconnect ladder's mints, the soft-phone session this phone resumes
  on its own, and the campaign station on the soft phone it resumes on its own. A refused resume
  shows "open on another device" with "Use it on this phone"; a refused mint stops as 4409 does.
- **Live in another organisation** (`409 session_in_other_tenant`): the join is refused with the
  server's sentence, which names the workspace. The server ends that session by itself first when
  nothing is there (no station attached, nothing in flight, OS7); a working one is left alone.
- **Ended after 2 h offline** (OS9): a session the app left `offline` (the app killed or swiped
  away, the phone out of signal; never Mode B's away-ring) is ended by the server after 2 h with
  nothing in it. The next reconnect's mint is refused `session_ended` and the app shows that the
  work here has ended; going on duty again opens a new session.
- **A take-over is spent** by the one mint it arms, whatever that mint answers: a "Use this phone"
  whose mint fails does not carry into a later automatic reconnect.

## The station socket

`/proxy/agency/station/:sessionId?token=…&client=mobile&media=alaw8&caps=inbound,floor_assist`.
`station_ws_url` is a path relative to the API origin; the app resolves it against `API_ORIGIN`
(`Env.resolveStationUrl`). `caps=inbound` (see "Inbound calls") and `floor_assist` (see "Floor
assist") are sent on every connect, a re-minted one included.

- **`client=mobile`** tunes liveness and is written to `agency_agent_sessions.client_kind` (0006)
  on every attach. The server pings a mobile station every 3 s (`MOBILE_STATION_PROBE_MS`); a
  protocol pong or an app ping renews it in memory. It drops a silent phone 10–15 s after its
  last sign of life (`MOBILE_STATION_HEARTBEAT_GRACE_MS` 10 s, swept every 5 s), on a call or
  not, with `terminate` rather than a close: a close handshake on a dead transport would hold
  the agent dialable for 30 s. The app sees an abnormal close (1006, not 4408) and reconnects
  either way; a console gets 30 s, is probed every 10 s and its pongs also renew its lease (a
  hidden tab pings once a minute), which a phone's pongs never do: only its app ping renews its
  lease, so a backgrounded phone still leaves the pool when its lease lapses (above). On a campaign call the agent can see (decision M1), the
  terminate starts the bridge's 8 s deferred hangup at once: back in time, the call resumes;
  otherwise it ends. On a live soft-phone call (M1 as amended) it meets the bridge's rule for a
  manual leg: before the answer the call is hung up at once, after it the same 8 s decide. A
  campaign dial still ringing before the bind keeps its pre-bind grace (armed for the silence, so
  the phone's next pong disarms it; a close is never disarmed), and a console with a live
  call of either kind is never closed.
- **`media=alaw8`**: audio travels as binary frames of raw G.711 A-law, 8 kHz mono, 160 bytes per
  20 ms, both ways. Text frames stay JSON control. With VoiceLink, whose wire audio is already
  A-law, the server relays the bytes untouched: no transcoding, no base64, no JSON per frame.
  Other carriers are transcoded. An unknown `client=` or `media=` is refused 1008 before the
  single-use token is spent (`parseStationUpgradeQuery`).
- **Reconnects** follow the console's ladder (0.5, 1, 2, 5, 10, 15 s; reset on pong, not on open).
  Every attempt mints a new token (a mint replaces the previous one, so the app never pre-mints a
  spare). An OS network change reconnects at once. Mid-call, the server ends the call if the
  socket is not back within `deferred_hangup_ms` (8 s); the station shows that deadline. A
  soft-phone call shows it only once answered: a ringing one is ended by the server at once.
- **The phase follows the call**, not `agent_state` alone. The server sends no `agent_state` for
  `reserved` or `on_call` on the dial path, so a paced call or a wrap-up redial arrives as
  `reserved`, `bridged` and `released` frames. A live attempt decides the phase (bridged: on call,
  else ringing), then a call still owing its outcome or a wrap-up anchor (wrap-up), then
  `agent_state`, as the console's rail does (`StationState.effectiveState`). The screen, the
  shell's signals (`callActive`), the away rules (a call queues `device_away` and never closes the
  socket; a call that ends with nothing owed asks for the pause at once), the notification, the
  notes route and the soft phone's host view all read it.
- **Close codes**:
  - 4401 / 4408, or a drop: re-mint and retry.
  - 4404: the session is gone. The station closes on this phone at once (socket, on-duty service,
    audio, wake lock, listeners; held notes are sent) and the screen says why until the agent
    goes back to the campaigns. On a soft-phone session, Reconnect opens the soft phone again
    (the server rehydrates a session that is still live). The server also sends it, with reason
    `access_removed`, when an admin removed the agent's seat, once no call is in flight
    (docs/security.md SEC29), and with reason `signed_out` when the agent was signed out of all
    devices (SEC34); the app needs nothing new for either: its next request is refused
    `session_revoked` and the gate signs out with its notice.
  - 4409: superseded by another device. The on-duty service and the audio stop at once, and the
    notification loses Mute / Hang up: the call moved, and nothing on this phone may end it (a
    notification hang-up carries no call id, so it is ignored when this phone holds no call).
    "Use this phone" starts them again and takes the session back (its mint carries
    `take_over`); going back to the campaigns forgets the station here.
  - A re-mint refused `409 station_on_other_device` (the agent moved the station to the console or
    another phone while this one's socket was down): handled exactly as 4409, never retried.
  - 1008: the server refused the upgrade (`invalid_client` / `invalid_media`): terminal, never
    retried. The station says to update the app, leaves the session (best effort; not while a
    soft-phone call owes its outcome, which would lapse) and closes here.
  - 1011: the server could not run the station: retried on the ladder, but three in a row with no
    `pong` between give up like a flapping socket (held while a call is live).
  - A give-up (silence, flapping, 1011) is the agent's to undo with Reconnect; returning to the app
    retries only a silence give-up.

## The station's screens (the agent station redesign, phases 0 to 2)

The station follows the redesign ([`agent-station.md`](agent-station.md), rulings AS1–AS20;
[`agent-station/design-spec.md`](agent-station/design-spec.md), the phone column of its §4). Phase 0
built the screens on the data every server sends (backend plan BE-0); phases 1–2 read stream F's
optional fields (the list at the end of this section). Every one of them is optional (AS18): from a
server without it, its tile or line is not shown and the screen is phase 0's. Nothing changed under the screens: the socket, the
reducer, the foreground rule and `device_away`, Mode B, inbound, the soft phone's hand-over, the wake
lock, the app gate's 401 rules and the media path are as they were.

**One state, one screen (AS1).** `stationStageOf` (`station_screen.dart`) maps the view to one
screen; every screen is a `StationPage` (`parts/layouts.dart`): the top bar (`parts/top_bar.dart`:
the agent and the work, Need help, ⋮ More), a full-width band in the state's colour with its icon,
title and subtitle (`widgets/state_band.dart`; the colours are `StateTokens` in
`app/theme/tokens.dart`, the palette's `st-*` tokens generated from the web palettes, light and dark,
[`theming.md`](theming.md) §7), the
content, and the main action full width at the bottom in thumb reach (`widgets/action_buttons.dart`,
64 dp). What does not belong to the state is hidden, not greyed; the one exception is Save on What
happened?, faded until it is ready, whose press says what is missing ("Choose one first."). At 200%
text the band scrolls with the content and the main action keeps its place.

**With the keyboard up.** The page ends at the on-screen keyboard's top and the actions stay where
they are, on the keyboard, with the main action in view (AS1). The shell's `Scaffold` makes room for
the keyboard once and takes it out of its body's `MediaQuery`; each tab is built with that
`MediaQuery` (`ShellBody`, inside `ShellContent`, `lib/app/shell.dart`; the test harnesses' shell
uses the same `ShellContent`, a supervisor's message included). It once rebuilt the tab's
`MediaQuery` from the shell's own, above its `Scaffold`, which put the keyboard back: every
`Scaffold` in a tab (the station, the Phone tab, My calls, Performance, Me) then made room for it a
second time, so the page ended a keyboard's height above the keyboard, an empty grey band between
them, and the outcomes and the note were squeezed out (the testers' report: the buttons jump up, the
Notes label is gone). The same put the gesture bar's inset back under the tab bar, and gave a sheet
over a tab a keyboard's height of empty space. With the keyboard up the actions take at most 45% of
the page (`StationActionArea`); past that they scroll inside themselves and keep the main action
whole in view (Save & next call first, Slide to end call last), so the secondary ones (Save & take
break, Call again) are what scrolls, with a scroll bar beside them that says there is more. A
refusal shows at the top of the area, at most 20% of the page and never leaving the main action
under 64 dp; while one shows the area takes at least its first line (48 dp) and those 64 dp, more
than its share on the smallest page, so one that comes while the agent types is seen. With the
keyboard down the actions take at most half the window under their padding, as they always have (at
200% text on 360×640, the whole of Save & next call, Save & take break and Call again), and never
more than 70% of the page, so the top bar and some content keep their place under a supervisor's
message. A supervisor's message takes one row (64 dp) while the keyboard is up (below). The band:
on a page with 520 dp or more over the keyboard, at normal text, it stays whole; on a shorter one
(the testers' phone under a message leaves 499, 360×800 with a 300 dp keyboard 476), or at 200%
text, it keeps only its title and clock, in one 48 dp row, and stays, so the time left to choose an
outcome is in view while the agent types (when it runs out with a tile picked, the outcome saves
and the station moves on); on the shortest (under 440 dp: 360×800 under a message leaves 412,
360×640 316) it scrolls with the content and goes out of view as the note comes into it. While the
agent types, the note's label ("Note", "Note (needed)") and its save status are brought into view
with the field once the keyboard settles, and again when a refusal shortens the content
(`RevealWhileTyping`, `KeepTypingInView`, `lib/ui/keyboard.dart`; the soft phone's notes do the
same); when they cannot all fit, the line being typed is. Measured in tests with the app's fonts, a
24 dp status bar and gesture bar, at 411×917 with a 330 dp keyboard (the testers' phone), 360×800
and 360×640 with 300 dp, 100% and 200% text, with and without three supervisor's messages queued:

| Phone, keyboard | Page over the keyboard | Note in view (with a refusal) | Band while typing |
|---|---|---|---|
| 411×917, 330 | 563 | 233 to 363 (162 to 250) | whole at 100%, its row at 200% |
| 411×917, 330, a message | 499 | 169 to 299 (162 to 199) | its row |
| 360×800, 300 | 476 | 150 to 276 (150 to 181) | its row |
| 360×800, 300, a message | 412 | 163 to 260 (163 to 178) | scrolls away |
| 360×640, 300 | 316 | 110 to 164 (110) | scrolls away |
| 360×640, 300, a message | 252 | 75 to 100 (52) | scrolls away |

The label, status and first line of the note are in view, the main action whole, and a refusal's
first line in view, but on 360×640: there, at 200% text, "Note (needed)" puts the status on a line
of its own and the label is a scroll away; under a message's row the label is a scroll away at 200%
text, and while a refusal shows at any size, and at 200% text the area holds 89 of the two-line Save
& next call's 116 dp (its top, which takes a press). The line being typed stays in view in every
case. 100 dp or less at the bottom (a hardware keyboard's suggestion strip) is not the keyboard
(`keyboardOpenOf`). Guarded by `test/features/station/station_keyboard_test.dart` and, for the
shell, `test/app/shell_test.dart` and `test/app/supervisor_message_room_test.dart`.
None of this has been checked on a real phone yet.

| Screen | When | Main action |
|---|---|---|
| 01 Start of day | the pre-flight (before the join), and `offline` after it | Start work |
| 01b A check failed | the microphone or the internet check failed | its fix (Allow microphone, Open Settings, Check again) |
| 02 Ready, 02b banners | `available`, calls coming | Take break |
| 02c No calls right now | `available`, the campaign not dialling (why, from `campaign_state.reason`: the supervisor stopped calls, the system's own short pause, every customer on the list called, or not started yet) or nothing due for the agent (the `queue` frame, on every assignment mode since BE-5) | Take break |
| 03 Call coming | `reserved` | none: "The call connects by itself." (AS11) |
| 04 On call (04c), 04b | `on_call` | Slide to end call (AS3); Mute and Speaker beside it |
| 05 What happened?, 05b–05d | `wrapup` | Save & next call; Save & take break; Call again · N left |
| 06 Which break? | a bottom sheet over 02 or 05 | a tile |
| 07 On break, 08 Break over | `break` (past its reason's `limit_minutes`: 08, red-orange) | Start calls again |
| Paused | the app's own `device_away` / `away_ring` pause | Start calls again |
| 09 Internet problem | the line down with no call on screen (not the app's own pause) | Try again now, once the retries gave up |
| 10 Call problem | the line down on a call: the customer card stays, "Call is kept for 0:12" | Try again now, once the retries gave up |
| 11 Finish work | ⋮ More, or the quiet link on 07/08 | No, keep working (Yes, finish work under it) |
| 12 Open on another device | 4409 | Use this phone |

- **Start work in one press.** The pre-flight is Start of day: the checks as tiles (Microphone,
  Headset, Internet, Battery; the sound check while it listens or when it found a problem, the
  battery saver only when it is in the way), today's work, How will you work? (Calls come to me / I
  dial the number, the second only while the soft phone may start calls) and Start work, which joins.
  The press is kept (`startWorkIntentProvider`) and acted on at the station's first open: it goes
  ready (`/available`), or switches to the soft phone; a station that opens on a break or a call is
  left as it is. The join is still a separate request; the server is never asked for `/available`
  before the socket is open.
- **Need help** is in the top bar on every working screen (AS5, BE-9), and beside Return to campaign
  on the station's soft phone, whose header replaces the top bar (beside Close soft phone on the
  Phone tab too, LF39: "Floor assist" below); an open request shows as
  "Help asked · 0:42", and pressing it again cancels. A server older than BE-9 refuses a raise off a
  call `409 help_not_on_call`: the button is then offered on a call and while finishing one only, for
  the rest of the session (`HelpView.onlyOnCall`). With no internet it says "Call your supervisor to
  your desk."
- **⋮ More**: My customers (contact assignment), Dial a number myself (SP7), Monitoring and
  recording (listening on), Sound (sounds, vibration and the dark screen), Finish work for today.
  On a call and on What happened? it holds only Sound.
- **Ready**: My day as three tiles and the call-later list, from `GET /proxy/agency/my-day`
  (BE-1 to BE-3): calls today (connected) with "/ 120" and a bar when the campaign has a daily target,
  talk time, and Will pay when it is sent (else numbers dialled); the call-laters this agent booked,
  soonest first, a late one marked, one with no name said as "Customer" (never the number). A server
  without my-day (a 404), or a failed read, falls back to the agent's own `/my-stats` for today and,
  where My contacts serves it, `/my-contacts?bucket=callback`. They are read when the my-day contract
  says (`StationReadsRefresher`, `station_reads.dart`): on join, on every `ready` frame (a reconnect's
  too), after each saved outcome, back on Ready, every 60 s while Ready, and again just past the end
  of the campaign's day (my-day's `day_end`; the phone's midnight from the fallback). They belong to
  the signed-in agent and account (`agentWorkspaceProvider`): a new sign-in reads afresh. A 401 goes
  to the app gate, as every feature's does, and a failed read is not retried between those times.
  The list's line is the server's `comes_to_me` (AS8): "These calls will come to you on time." or "We
  will call them on time. Another agent may get the call." (from the fallback read, judged by the
  bootstrap's assignment mode: `strict` or `preferred` yes, `pool` no; never by the `queue` frame,
  which a pool campaign gets too since BE-5). Start of day shows the
  target and today's call-laters; Finish work says how many are left today and who will make them
  (`left_today_goes_to`), naming the first one still to come (an overdue one is not "left for
  today"). A call that ended without needing an
  outcome is the one-line banner "The last call did not connect. You do not need to do anything." for
  6 s, in the station's own words (AS15).
- **The customer card** (Call coming, On call). On a campaign that chose its facts (agent station
  AS19, `docs/agent-station.md`; chosen when the bootstrap's `context_display.facts` is a list, even
  an empty one, R8): headed by the server's `facts.name`, else "Customer", always with the number
  under it, then the place on one line ending in "…" (R9, S12); then the chosen facts in a 2 × 2
  grid (`features/station/parts/fact_grid.dart`): the highlighted fact first and across the whole
  row in the call colour, a lone last tile the full width, at large text one under the other; each
  named by the supervisor's name (`label`, else its column); money as `₹1,25,000`, numbers as
  `1,25,000`, dates as "20 Nov" ("20 Nov 2027" in another year), yes / no as Yes / No, a value the
  server could not read as uploaded (trimmed, R13), an empty one "—"; text on one line with "…",
  figures shrinking to fit (to 65 %) before they are ever cut (`features/station/logic/facts.dart`).
  Press and hold a fact for a bottom sheet with its name, its full value and "From column: X", and
  OK; it closes only when the call changes (S12). No Last call tile (R7): Last calls has its own
  card. `facts: []` shows no tiles. A phone fact follows the one phone rule (R6, S3; `agency_wire`'s
  `formatFactPhone` / `maskFactPhone`, held to `fact-rules.json`): `+91 98765 43210`, and
  `98••• ••210` when the campaign hides numbers (AS9), on the tile, the sheet, the script and the
  screen-reader text. On any other campaign the card is as before AS19: the server's facts (BE-6)
  when it sends them, its name, place and up to three tiles in a row, amount due and due date first,
  money the campaign typed as ₹ with Indian grouping and typed dates as "20 Nov", untyped values
  exactly as written; else the campaign's hero fields; the last call's date takes the third tile.
  A booked call-later coming due is tagged above the name, "Call later · You said you will call
  at 3:00 PM" (BE-4). A campaign that masks the number (AS9) shows `98••• ••321` on the card, the
  band, Details and the Don't call again sheets. A tap opens Details (the hero cap is the name and
  4 facts on a chosen campaign, R2; under them the line under the name, then the server's More
  details, or every field from an older server). Under the card on Call coming and On call, More
  details (AS20, `parts/more_details_card.dart`): closed at first, 4 more rows per drag down while
  its end is on screen (at most one step per 300 ms), "Show all" / "Hide" (after which a drag opens nothing until "Show all"). The compact card (What happened?, the soft
  phone's) of a chosen campaign with no name is "Customer" over the number and then the first fact
  with a value (S4).
- **The script** (BE-8), when the campaign has one: "First, say this" with the opening line on Call
  coming; "What to say" on On call, the current step and the next two with "1 of 4 done", a tap
  marking a step (and every one before it) done, afresh for each call. Each line is read by the
  domain's one reading of braces (`agency_wire`'s `scriptPieces`) and filled by `fillScriptRuns`
  (`core/station/script_fill.dart`) with the campaign's keys (`ScriptView.placeholders`: on a chosen
  campaign `{name}`, `{place}`, `{agent_name}`, `{campaign_name}` and each fact's key, filled from
  the tile carrying that key as the card writes it; else the legacy six). A `{word}` the campaign
  does not have stays as written. On a chosen campaign `{name}`, `{place}` or a fact's key with no
  value reads "<name> not given" in a muted style, never read aloud; on any other campaign a key
  with no value is left out, as before; `{agent_name}` and `{campaign_name}` with no value are
  always left out (R5). Read aloud says `spokenScript`: without the "not given" runs, runs of
  spaces made one, no space before a full stop or comma, as the console does (R13).
- **On call**: the customer card, then the script when the campaign has one, else Last calls (04c);
  the note; nothing about AI (AS2); no break button (AS10: Save & take break on the next screen).
  Don't call again is a row on the call and on What happened? when the campaign's outcomes have no
  such tile (the server marks an attempt after it ended too: `POST /attempts/:id/dnc` checks only
  that it is this account's), until the outcome is saved; its result never shows the number (AS9).
  Details shows the fields (the server's More details when it sends them, AS20) and the history,
  without "Attempt N" or "Calling from" (spec §8).
- **What happened?**: one tile per outcome of the campaign's own list, two across (ten or more: the
  first eight and a More tile that opens the rest, spec §6.2), with the picture
  the supervisor chose (BE-13; else one by the outcome's flags: ₹, a clock, a stop sign, a
  thumbs-up, a dot) and a speaker that reads the label aloud;
  the pay date or the call-later time in a bottom sheet with large chips (Call when?: In 1 hour, Today
  6:00 PM while it is more than an hour away, Tomorrow 10:00 AM, Tomorrow 6:00 PM, Other time) and OK,
  then one summary row with Change; the pay date sheet offers Full and Half from the customer's typed
  amount due (a parsed money fact, BE-6; none without one), with Indian grouping and no ₹ (PT5), and
  a follow-up outcome says "We will call again on 4 Nov." once the date is picked; the call-later line
  says who makes it (AS8, as Ready's list); the note with Speak a note (it puts the cursor in the note, so the
  keyboard's own microphone dictates, AS13). Don't call again asks on a bottom sheet. Save & take break
  asks which break (queued behind this screen) and then saves; a break picked after the screen has
  gone is still sent and saves nothing. The time running out with nothing saved turns the band
  red-orange, "Time is over", with the banner "This call is not saved yet. …" (05d); nothing is
  ever picked or saved for the agent, a picked tile included.
- **Read aloud (AS13)** uses the phone's own text-to-speech (`flutter_tts`, `core/speech/read_aloud.dart`):
  the speaker on each What happened? tile and on the opening line before the call connects. Never
  while a customer is on the line (Call coming once connected, On call): speech on the phone's
  speaker can reach them through the microphone. Every change of screen stops what is being read. An
  Indian English voice (`en-IN`) where the phone has one, else its default; each read stops the one
  before. A phone with no engine (`getEngines`, Android) or no language (`getLanguages`) shows no
  speaker (AS1: hidden, not disabled). The Android manifest declares the
  `android.intent.action.TTS_SERVICE` query that Android 11+ needs to see the engines.
- **An inbound caller** follows the campaign's `phone_display` (AS9): the caller's line, the band,
  the announcer, Details, Your customer is waiting and the Don't call again sheets mask the number
  when the campaign masks numbers. Since AV2 and AV3 (`decisions.md`) the server strips the
  matched contact's `context` and history to what the campaign shows its agents and masks its
  phone values before the frame is sent; the caller's own `from_e164` stays in full (AV10, AV15).
  The caller is named by the domain's one rule (`customerNameOf`,
  AS19 S1: the matched campaign's `name` role, else the name guess); on a campaign that has not
  chosen its facts and names no name column, a caller the rule cannot name is named by the card's
  guess from before AS19 (`callerNameOf`). When the matched campaign chose its facts the match shows
  the chosen card's grid (`FactGrid`), and a nameless caller is "Customer" with the number under
  it (S4); otherwise the hero fields. Either way a phone-typed fact is hidden by the station's
  number setting, as the caller's own number is (S3(c)). Its What happened? is the outbound screen's: the tiles, the
  follow-up sheet, the note with Speak a note, the Don't call again row and Save, faded until ready.
  A call-later follows the matched campaign's routing (AS8): "This call will come to you" on a
  `strict` or `preferred` one (this station's, or another's read from its My contacts summary), "We
  will call … Another agent may get the call." on `pool`, and for a caller on no list, that the agent
  calls back themselves.
- **The station's own words (AS15).** Refusals and notices are keyed on the server's code, then its
  status, never its sentence: the join (the pre-flight's and the fatal screen's: `not_staffed`,
  `feature_disabled`, another organisation, …), Start calls again, a break, the save, Call again,
  Finish work, End call, Don't call again and Need help; why a call ended (a reason this build does
  not know gets a plain line); a call that ended while the internet was down is one sentence ("While
  your internet was down, the customer hung up."). A guard test reads every literal of
  `StationCopy`, `InboundCopy` and `FloorAssistCopy` against the spec's §6.6 list plus "campaign",
  "station", "disposition", "DNC", "Do Not Call", "outcome" and "queue". The work list says what a
  list is doing in the console's words ("Calling is on", "Paused by your supervisor", …). Start
  of day's join screens say it as the console's do ("You are working somewhere else", "You are on
  Renewals, on a call.", "Leave Renewals and work here", "You are on the soft phone", "Your work did
  not open"). An inbound call's refusals, rules and notices are the console's words too, and a code
  this build does not know gets "That did not go through. Try again in a moment.", never the
  server's sentence. The guard reads `PreflightCopy` as well, and the soft phone's What happened?
  lines.
- **The soft phone's What happened?** (on the Phone tab and on the station) is the station's: the
  picture tiles (More past nine; the speaker only once the call has ended, AS13), Call when? with
  the station's chips and who makes the call (on a contact a list is waiting on, another agent may
  get it; otherwise the agent calls back), the pay date picker, and the station's words for why
  Save is not ready.
- **My customers** shows each row's number as its campaign does (AS9): the server's
  `phone_display` on the row, masked with `stationPhone` (in the list and the Call button's spoken
  label); an older server sends none, and the number shows in full. On a campaign that hides
  numbers, My customers' phone-typed hero values arrive masked from the server (AS19 S3(d)), and
  since AV2 and AV3 so does the row's own number and every phone-like hero value; "Only the name"
  and "Only the facts on the card" cut the hero list on the server (`decisions.md` AV). Since
  2026-12-21 each row's **See calls** opens that customer's calls in a sheet ("My calls" below);
  its spoken label names the customer by the same masked name or number.
  **My calls** goes further (CL32, [`call-log.md`](call-log.md) §7): a number its campaign hides is
  masked by the server and never reaches the app on that route; the card shows it as it arrived.
- **Light by default (AS14).** The app opens light whatever the phone's setting until the agent
  turns the dark theme on (the Me tab, or ⋮ More → Sound); every station screen is tested in light
  and its colours' contrast in both, for every palette ([`theming.md`](theming.md) §7).

**The optional fields and where they show** (stream F, AS18): the bootstrap's `script` (the script
cards) and `phone_display` (`StationView.maskPhone`); `Disposition.icon`, `BreakReason.icon`
(`DispositionOption.icon`, `BreakOption.icon`, `TilePicture`); the `reserved` frame's
`attempt.callback` (`CallView.callback`, the tag) and `attempt.facts` (`CallView.facts`, the card and
the script's values; AS19's tile `label`, `key` and `highlight`); the bootstrap's `context_display.facts`
(AS19: whether the campaign chose its facts, its script keys and their names); `GET /my-day` (`station_reads.dart`); `help_not_on_call` from an older server
(`HelpView.onlyOnCall`). The mapper reads them in `station_view_mapper.dart`; the contract's own
samples drive them through the real station core (`test/core/station/station_agent_station_test.dart`).

## Wrap-up redial

On a campaign with `allow_wrapup_redial` (decisions WR1–WR13), What happened? shows **Call again ·
N left** beside Save & take break, under Save & next call, while an outcome is owed and a redial is left
(at most 2 per call); spent, it is hidden. The `wrapup` frame's `redial_remaining` decides; the bootstrap's
`allow_wrapup_redial` is decoded but not used to gate it. Pressing it sends
`POST /proxy/agency/sessions/:id/redial` `{ attempt_id }`. The redial then runs on the station
socket like any call (`reserved` with `attempt.redial`, shown as "Calling again · 1 of 2", `bridged`,
`released`), and ends in a new wrap-up on the redial attempt, whether or not it connected. The
pad, Save and Redial are locked from the press. Notes typed in the last 2 s are saved to the call
first (bounded at 2 s), because the server copies the call's saved notes onto the redial. Once
the server answers that it placed the redial, the wrap-up's clock and its save-by notice are
hidden (the server stopped it). The lock lasts until the new call reaches the station, or 10 s,
after which the pad comes back with "The redial hasn't reached your station yet." A refusal
(six `redial_*` / `disposition_already_submitted` codes, with copy for each) unlocks them and the
agent can still save the outcome; a wrap-up frame that arrived meanwhile keeps its own redial
count. No usable answer (no network, a timeout, a 5xx) says the redial may still go through. The
notes draft follows the call onto the redial attempt, even when the redial's own wrap-up arrives
before the answer naming it, and text not yet on the server is saved to the redial.
Telemetry: `agency_redial_requested` / `agency_redial_refused`, as on the console;
`agency_redial_refused` is sent for every failure, with no `code` when none came back, so pressed
minus refused is not the number placed.

## Promise to pay

An outcome whose catalogue entry sets `requires_promise` (decisions PT1–PT14) asks "When will
the customer pay?" (on the station, in What happened?'s follow-up sheet, then one summary row "Will
pay on Sun 1 Nov · 12,500"; inbound, in the same sheet; on the soft phone, under the tiles): chips for Today, Tomorrow and In a week, a date picker (a day
before today up to 30 days ahead; the server judges the customer's today), and an optional
amount (digits and a point). Save stays held, with the reason, until a date is picked and the
amount reads as a number with at most two places; the request carries `promise_date` and the
amount's two-place string only for that outcome. When the entry books a follow-up
(`promise_follow_up_days`), the line under it says when, once a date is picked ("We will call again
on 4 Nov."); spec §8 dropped the old system explanations ("Saving a promise doesn't book a call.",
"The date is the customer's, as they said it."). Full and Half chips fill the amount from the
customer's typed amount due when the station has one. The same picker serves the station's wrap-up, an inbound call's
outcome and the soft phone (`lib/features/station/parts/promise_picker.dart`); the rules are a
hand port of the shared module (`lib/core/station/promise_rules.dart`). The contact's latest
promise rides on the `reserved` frame (`attempt.promise`) and shows under the contact's name while
ringing, on call and in Details, with its state ("Due today", "Missed": no outcome since the
date, not unpaid); each prior attempt shows its own. The amount has no currency (PT5) and is
grouped as the console groups it (`12,500`, `1,25,000`). The date picker offers the agent's
yesterday to 31 days ahead (`promisePickerBounds`), the days the client rule accepts; the server
decides the edge in the customer's zone. A refused promise shows its reason in the console's words
on the station, the soft phone and inbound (`promiseRefusalCopy`). On a tagged soft-phone call that
claimed no roster contact (`contact.claimed` false or no contact) the pad offers no promise
entries (PT13). An older app that does not know the field gets the server's refusal text ("update
it or pick another outcome") on the station only; on the soft phone and inbound it shows its own
generic outcome line, since the refusal's code is one it knows (PT8). The app does not show a soft-phone
or inbound call's own saved promise (only the contact's and the prior attempts'), so its `ManualCall`
and `InboundCall` do not read `promise_date` / `promise_amount`.

## Live call listening: the agent's notice

Supervisors listen to calls from the console only ([`listening.md`](listening.md); LS3 leaves
mobile supervisors out of scope), so the app's part is the agent's half of LS2: telling the agent,
while the account allows listening, that calls may be listened to. No wire type changes, and the
app shows no live "Supervisor listening" indicator (none is built). All of it is behind the
client-exposed flag `agency_live_listen_enabled`, read as `FeatureFlags.liveListenEnabled`
(`agency_wire`, pinned against the contract's `platform.json` fixture) through
`stationListenNoticeProvider` (`lib/features/station/station_providers.dart`):

- "Monitoring and recording" under the station's ⋮ More between calls (`parts/top_bar.dart`; on a
  call the menu holds only Sound), the line "Your supervisor may listen to calls for training." on
  Start of day, and an info button in the soft phone's header on both surfaces (the Phone tab and the
  station's), each opening a sheet with the standing line "Calls may be listened to by a supervisor
  for quality and training." (`StationCopy.listenNotice`).
- `ListenFirstNoticeCard` at the top of the station's idle and call layouts and of the soft phone,
  shown the first time per agent and account on this phone until Got it (LS22 u):
  `listenFirstNoticeProvider`, kept in the app's key-value store under
  `listen.agent_notice_seen:<user:tenant:account>`. Between calls it says the line can be read again
  under ⋮ More; on a call, where the menu holds only Sound, it says so "between calls"
  (`StationCopy.listenFirstDetailOnCall`).

Tests: `test/features/station/station_listen_notice_test.dart`. Not run on a phone (below).

## My contacts (contact assignment)

Behind `agency_contact_assignment_enabled` (decisions CA1–CA15), which the app reads per
workspace from `GET /feature-flags` (`lib/core/flags/feature_flags.dart`; every flag reads off
until that answer arrives; a map that was read stays for the workspace, and a failed read is read
again on the next return to the app or a pull to refresh of the campaign list). **My contacts**
(`lib/features/contacts/`, route `/home/contacts/:campaignId`) is offered on the console's rule:
the flag on, and the join bootstrap saying the campaign assigns contacts (`assignment_mode` not
`pool`) or lets agents retry (`allow_agent_retry`) (`StationView.myContactsOffered`). So it opens
from the station's waiting screen and from the card of the campaign the agent is on duty on; off
duty there is no bootstrap, and no entry. It shows the agent's counts per bucket
(`GET /proxy/agency/my-contacts/summary`), **Retry not reached (N)**
(`POST /proxy/agency/my-contacts/retry`, offered only while the campaign allows it, nothing is due
now and N > 0; picking rows for **Retry selected** follows the same rule), and their contacts in
due order, filtered by bucket and by number (digits only), paged (`GET /proxy/agency/my-contacts`).
**Call** is offered while the agent is on duty on the campaign, the campaign is dialling (the
`campaign_state` frame; a paused campaign refuses `campaign_not_running`) and the agent is
available, on a contact they may call now (retry-eligible, due, or holding a retry-delay override),
and sends `POST /proxy/agency/my-contacts/:contactId/call`; the call then arrives on the station
like any other. A calling-hours note is asked for when the call, sent without one, is refused
`400 override_note_invalid`: the server's answer outside the window for a contact holding an
unspent calling-hours override (without one it answers `409 outside_calling_hours`, said as a
refusal). The same refusal with a note sent is said as an error, not asked again. While the agent
is on duty on that campaign the router keeps My contacts open (it is the station's own page) until
a call takes the screen.

On a `strict` or `preferred` campaign the waiting screen shows why nothing is coming when the
`queue` state says so ("No contacts are waiting for you. Your supervisor can assign more.",
outside calling hours, callbacks later, waiting for retry, with the next due time). The state
comes from the bootstrap, `ready` (an absent `queue` clears it) and the `queue` frame. The
`agency_wire` types are in `packages/agency_wire/lib/src/assignment.dart`; a disposition's
`override` decodes as `Disposition.overrideGrant`, and a bootstrap without `assignment_mode` reads
`pool`. Telemetry: `agency_my_contacts_viewed`, `agency_agent_retry_requested`,
`agency_my_contact_call_requested`, the same names and property sets as the console's
`EventCatalog`. The console sends `code: null` (placed, reopened, or a failure with no refusal
body); the app's telemetry layer sends no null properties, so there the property is absent, which
PostHog reads the same way.

On a late-binding account (`FF_AGENCY_LATE_BINDING`) the dialer rings a customer for an idle agent
and shows the call only if it is answered, so the waiting screen says when that is happening, from
the `dial_activity` frame and `ready`'s `dial_activity` (`DialActivityFrame` in
`packages/agency_wire/lib/src/station.dart`): "Dialling a customer…" with "You’ll be connected as
soon as they answer.", and "No answer from the last N numbers" once hidden dials have gone
unanswered (the count resets at the next campaign call the agent is shown, `reserved`; an
inbound or soft-phone call does not reset it). A dial refused before or by the carrier is never
announced, and a reconnect mid-ring gets `ready` with `state: available` and the dial activity
(the server said `reserved` before, which showed "A call is coming through"). The controller holds
"Dialling…" for 4 s after a dial ends (`dialGapHold`) so the screen does not flick to "Waiting for
a call" between one dial and the next; the hold drops at once on `reserved`, when the agent leaves
available, when the campaign stops dialling or when the socket drops. Any `reserved` clears it,
because the server resets its count there and sends nothing to say so. A ringing dial outranks
"Nothing due now"; a paused campaign keeps its copy. It names no contact. An early-binding account
is never sent the frame and its screen is unchanged; the app does not know which kind it is on.
The waiting hint no longer says the customer's details appear before they pick up, which is false
under late binding.

On a predictive campaign (ring first, `docs/agent-station.md` AS21) the dials ring with no agent
and the agent who has waited longest is picked when the customer answers, so no agent gets a
`dial_activity` for them. The server tells the campaign's waiting agents as a team instead: the
`team_dial_activity` frame (`{ event, campaign_id, ringing }`, a yes or no; `TeamDialActivityFrame`
in `packages/agency_wire/lib/src/station.dart`), sent on a change at most once a second per
campaign, only to the campaign's agents who are `available`, and once to an agent entering
`available`; and `ready.team_dial_activity`, present exactly when the campaign is predictive. Its
presence on `ready` is how the app knows the campaign rings for the team (`StationState.teamDialActivity`,
`StationView.teamCalls`); a frame is taken only once a `ready` said so, and only for the station's
campaign. The waiting card then says "Calls are ringing for your team…" with "You will see the
customer as soon as they answer." under it, or, with nothing ringing, "Next call is coming…" with
"Calls ring for your whole team. You will see the customer as soon as they answer." (in the card,
not the band: at 200% text the band's clock leaves its subtitle too narrow). Ringing outranks
"Nothing due now", a paused campaign keeps its copy, a hidden dial of the agent's own is said
first, and it names no customer. A power campaign's screen is unchanged.

**A switch of mode while connected.** The mode changes only while the campaign is paused, and the
agents stay connected through a pause, so the resume's `campaign_state` frame says it: it carries
the campaign's `dialling_mode` (optional, `CampaignStateFrame.diallingMode`, the `DiallingMode`
enum, literals `dialling_modes`). `power` clears the team value (the team words go, and later team
frames are not taken until a `ready` says predictive again); `predictive` sets it to not ringing
outright, a held "ringing" included, until a team frame says otherwise (amended 2026-12-09: pacing
lets a paused campaign go while a call may still ring, so a "ringing" held from before the pause
stayed on the waiting card after the resume). Absent (an older server), not a string, or a mode
this build does not know leaves what `ready` said. The server stops sending team frames to a
campaign pacing lets go or finds made power, after one closing "not ringing" to every station of
the campaign when the last value it sent was "ringing" (AS21).

**What an older build does with it.** `StationFrame.decode` turns the unknown event into an
`UnknownFrame` (`reason: unknown event`), never a throw; the controller's `UnknownFrame` arm logs it
at `debug`, which a release build drops (`Log.minLevel` is `info` there), so nothing reaches
telemetry (only `warn` and above become PostHog events) and nothing changes on screen.
`ReadyFrame.fromJson` reads only the fields it knows, so the extra `team_dial_activity` costs the
snapshot nothing. Checked by running the decoder as it was before this change on the new frames.
The same for `campaign_state.dialling_mode`: `CampaignStateFrame.fromJson` before it read only its
own fields, checked by decoding the `campaign_state_resumed_power` fixture with that decoder.
No capability is asked for the frame (AS21): there is nothing in it an older build could misread.

**The call screen on a predictive campaign (AS22).** The customer answered before the agent was
picked, so they are already waiting when the call is put through. While the station holds a team
value (above), `OnCallView` shows one card at its top for the call's first 6 seconds from the
bridge (`CallView.bridgedAt`, `greetLineDuration`): "The customer is already on the line. Greet
them now." (`StationCopy.greetNow`, the console's words), then it goes by one timer. Never on a
power campaign, nor after a reconnect past the first seconds. Fits a 360×640 phone at 200% text
(`station_greet_now_test.dart`).

**Calls taken and a few dials of one's own (CP19).** My performance's connect rate with calls
taken and no dial of the agent's own reads "—" with "Rung for the team"; with a few dials of their
own under the roster's floor it reads "—" with "Not enough of your own dials" (the console says
"their" on its supervisor screens), and the campaign row "— (not enough of your own dials)"
(`logic/readouts.dart`).

## The soft phone

The console's soft phone ([`softphone.md`](softphone.md)) on the phone: dial a typed number
outside pacing, optionally logged to a campaign, and save its outcome. It uses the console's
routes and the `manual_call` station frame; the app adds no server route. Agent-only (M2).

- **One session host.** The server allows one live session per agent, across tenants (OS1), so the station
  core (`StationController`) hosts either kind as a `HostedSession`
  (`lib/core/station/hosted_session.dart`): a campaign station from the join, or a soft-phone
  session from `POST /softphone/sessions`. One socket, one audio engine, one on-duty service,
  whichever it is. The core publishes the shell's signals and the soft phone's host view through
  `stationHostProvider`, so the campaign `StationView` is unchanged, and implements
  `SoftphoneHostActions` (open, close, switch, cancel the switch, return, adopt and retire a
  call, ring mute, system hang-up). A soft-phone open whose URL carries no token mints one first.
- **The call domain.** `SoftphoneController` (`lib/core/softphone/`) is a port of the console's
  `useSoftphone`. It never touches the socket or the audio: it reads the host view and asks the
  host. It is built per workspace and never auto-disposed. The screens read only
  `softphone_view.dart` (`SoftphoneView`, `SoftphoneActions`), the same pattern as the station's
  seam. The console's rules are kept, each with a test:
  - one dial in flight, never retried; a timeout re-reads the bootstrap and says the call may
    have been placed;
  - redial fills the pad and focuses Call, it never dials;
  - Log to and Call from lock once a call is placed;
  - every call must belong to a campaign when the bootstrap says so (`campaign_required`,
    [`call-log.md`](call-log.md) §5): "Log to (required)", no "Not logged to a campaign", Call
    off with "Choose a campaign to log this call to." until one is chosen; a redial of a call
    logged to none leaves Log to empty and says "This call was not logged to a campaign. Choose
    one to call again.", and so does a Missed call's Call back whose campaign cannot be chosen;
    an agent on no running campaign gets "You are not on any running
    campaign, so you cannot dial. Ask your supervisor to add you to one." in place of the pad.
    The server refuses a dial with no campaign whatever the app shows (`campaign_required`), and
    an older build shows that refusal's message. The app's **inbound** wrap-up has no
    Change-campaign control: a call arrives filed by its route, and one that did arrive under
    no campaign while the setting is on is refused its outcome (`campaign_required`) and closes
    with none when its window ends, unless a supervisor files it from the console;
  - call fields are never sent before the field set has loaded, and autosave 700 ms after the
    last edit; unsent notes are kept on the phone under `manual:<id>`;
  - notes the agent cleared go with the outcome as `''`, notes never touched are left out;
  - a refused outcome carried nothing, so the notes' save is armed again and text typed since the
    last save goes by the notes' own route (the status never sits at saving);
  - the DNC and calling-hours overrides (SP1, SP2) need a note of 10–500 characters, and a
    second refusal of the other kind keeps the first note;
  - no note is asked for where the server would refuse it (docs/security.md SEC144): a DNC number
    this caller may not call (`dnc_override_not_allowed`), the daily cap on overrides
    (`dnc_override_limit_reached`, its numbers named), calling hours only a supervisor may
    override or nobody may (`hours_override_not_allowed`, `limit: 'ceiling'`, `overridable:
    false`), a number another call is on (`customer_being_called`) and a destination the
    organisation may not call (`destination_not_allowed`) close the prompt and say why on the pad;
  - Mark DNC names the number and says the mark covers the account (SEC5);
  - "Without one, it closes in m:ss" counts down to `outcome_due_at`, on the server's clock.
- **The frames are the authority.** The station core reduces `manual_call` frames
  (`newerCall`; the frame wins a tie) and adopts HTTP answers into the same copy. On a reconnect
  the soft phone re-reads the bootstrap, and a `call: null` there retires the copy held when it
  asked, by its version key (`id@updated_at`), so a newer frame survives. The station core checks
  too: after a reconnect `ready` with an unsettled call held and no `manual_call` frame within 2 s
  (the server re-sends one only for a call still unsettled), it reads the bootstrap itself,
  retrying after 4, 8, 16, then every 30 s while the socket is open, and lets go of a
  call the server no longer holds. So the router's hold and the audio never depend on the
  soft-phone controller.
- **Where the Phone tab shows (M3).** The bootstrap (`GET /softphone/bootstrap`) answered 200 and
  the flag is on, or there is a session or call to finish here; or this phone hosts a soft-phone
  session or a campaign switched to the soft phone. A 403 (no `agency.softphone.dial`) or no
  answer yet hides it: the app keeps no role matrix. The bootstrap is re-read on a workspace
  change, on return to the app at most every 5 min, after the hosted session closes, after a
  reconnect and after a `softphone_disabled` refusal.
- **Opening.** An explicit "Open the soft phone" on the Phone screen asks for the microphone and
  notifications first, in the foreground (Android 14 refuses a microphone foreground service
  started from the background), then opens. The on-duty service runs for the session's whole
  life, titled "Soft phone" ("Ready to dial", "Calling…", "On a call", "Outcome needed"), with
  Mute and Hang up while a call is on the line. "Close soft phone" leaves the session, never
  while its call is live or owes its outcome.
- **Auto-resume, only for this phone's own session.** The phone remembers, per workspace, the
  session it hosts (`hosted_here.dart`), and forgets it when the session ends or another device
  takes it over (4409). At the bootstrap's first read in a workspace, in the foreground, the
  session it remembers is opened again (the server rehydrates it even with the flag off), and a
  campaign session it remembers, on the soft phone with an unsettled call, has its station
  started. A resume put off in the background asks the server again on return rather than
  trusting the earlier answer. A session this phone did not host (the web console mid-call, or
  another phone) is never taken silently: the Phone screen says "Your soft phone is open on
  another device" and offers "Use it on this phone", which moves it and any call on it here, and
  "Close it" when nothing there is unfinished.
- **Finish mode.** With `softphone_enabled` off (the bootstrap says so, or a dial was refused
  `softphone_disabled`), typing, paste, redial and Call do nothing. The call, hang-up, the
  outcome, the notes and Close or Return still work: the server keeps the routes that finish work
  open. The Phone tab stays while there is something to finish.
- **Conflicts.** The Phone screen says why there is no soft phone and offers the way to one:
  - live on a campaign in this account: "Switch to soft phone", then that campaign's station on
    this phone, which shows the soft phone in place;
  - live on a campaign or with the soft phone open in another account: it names the account and
    offers the account switch when the agent has that account (no in-place cross-account switch);
  - the soft phone open in another account: "Close it and open the soft phone here", refused while
    its call is live or owes its outcome;
  - off, with a session stranded in another account: close it there; a supervisor can save an
    owed outcome.

  Joining a campaign with the soft phone open: the pre-flight's "Close the soft phone and join"
  reads the soft-phone bootstrap in the session's own account first and closes nothing while a
  call there is live or owes its outcome (`close_softphone.dart`, a port of the console's
  `closeSoftphoneSession`; the soft phone's own Close runs the same). `leave` refuses only a live
  call, so without this an owed outcome would lapse.
- **On the station (SP7).** "Switch to soft phone" is in the waiting and break views and in the
  break sheet, shown only while new calls may start. While reserved, on a call or in wrap-up it is
  queued: the pill reads "Switching after this call" and its ✕ cancels. On `break/soft_phone` the
  station renders the same `SoftphonePanel` in place (surface `station`), with Return to campaign
  in its header, disabled with the reason while a call is live or owes its outcome; End break and
  the break menu are suspended. The station's campaign is preselected as the tag once the
  bootstrap confirms it is taggable.
- **Audio.** A soft-phone call arms the microphone when placed and opens the uplink only from
  `bridged_at`. While it rings the engine plays ringback (M5). Mute while ringing is "Mute ring"
  (the ringback only, reset for each call); otherwise it is the microphone, and answering with the
  microphone muted is announced assertively. A campaign attempt always wins the audio. CallKit and
  the notification's Hang up end a soft-phone call at once; in the app hang-up is
  hold-to-confirm. While the call rings the SP3 warning (which names no carrier) sits above it, and
  is the screen reader's confirm text, only when the call's `can_cancel_ringing` is not `true`, as
  on the console (`softphone.md` §1); on a carrier that cancels a ringing call, hanging up while it
  rings just cancels it. A system hang-up the server refused shows on
  the soft phone, and a call CallKit already ended on its side is reported to it again. CallKit
  names the call by the matched contact, else the number.
- **The contact on a tagged call (AS19).** A call tagged to a campaign shows its matched contact by
  that campaign's `context_display` and its own `phone_display` (`AgencySoftphoneCampaign.phone_display`;
  absent from an older server, `full`), whatever campaign the station is on: a phone-typed fact is
  hidden by it, while the dialled number shows as typed (S3(b)). The name is the domain's one rule,
  else, on a campaign that has not chosen its facts, the card's guess from before AS19 (S1); a
  chosen campaign's compact card with no name is "Customer" over the number (S4).
- **My calls.** The agent's soft-phone calls are in My calls' one list, under the **Soft phone**
  chip, which shows where the Phone tab shows ("My calls" below). A card says the campaign the
  call was logged to, or "No campaign", and "Soft phone · Call back" for a call placed from a
  missed call's Call back. The list carries no media. (Until 2026-11-22 this was a "Soft-phone
  calls" segment with its own filters and a detail sheet; both went with the segments, CL38.)
- **What differs from the console.** No keyboard shortcuts. The calling-hours prompt shows the
  window as the server states it and the next opening as time from now plus the phone's own clock
  (the app has no IANA time-zone database). Conflicts with another account are settled by
  switching account. The copy says the ringback "plays on your phone".

## My calls

One list of the agent's own calls of every type (CL9, [`call-log.md`](call-log.md) §7), from
`GET /proxy/agency/my-calls`. Code: `lib/features/calls/` (`calls_screen.dart`,
`my_calls_controller.dart`, `my_calls_copy.dart`, `widgets/my_call_card.dart`); the wire types are
`agency_wire`'s `my_calls.dart`.

- **Chips, where the three segments were:** To follow up · All · Dialler · Soft phone · Inbound,
  wrapped so all are on screen at 360 dp. The tab opens on All. To follow up is in the warning
  colour with what the agent still owes as a badge (their open missed calls and the callbacks
  due). Soft phone shows where the Phone tab shows; Inbound and To follow up where Missed calls
  show (`missed_access.dart`), To follow up also whenever something is owed.
- **A card per call:** the type in its colour ("Dialler · Try 1", "Soft phone · Call back",
  "Inbound · missed") and the time ("3:42 PM"; the day too on another day), who the call was with
  (the customer's name over the number, or the number), then "campaign · outcome · day · talk
  time", and the agent's notes. Play recording where the row allows it (below); no call page.
- **Play recording (CL62, 2026-12-21).** A card whose row has `can_play: true` shows **Play
  recording** (`widgets/recording_player.dart`, `recordings.dart`). The press fetches the bytes
  through `GET /proxy/agency/my-recordings/:callType/:callId` (`ApiClient.getBytes`, 60 s
  timeout; the route judges every play again and writes the audit row) and plays them at once,
  with pause and play, a position slider (it seeks when let go) and "0:42 / 3:34". One recording
  at a time in the whole app (`playingRecordingProvider` holds the player that is playing, so the
  same call in the tab and in a sheet are two players and starting one pauses the other).
  - **Kept, paused, never started out of sight.** A playing card is kept alive while it is
    scrolled off; a paused one scrolled away goes with its card, and Play then fetches it again
    (one player at most is kept off screen). The player pauses, and does not start or resume, while
    its list is off the screen (another tab of the shell, or a page pushed over it; a sheet over
    it is not, and it plays on under the sheet) or the app is not in the foreground: a press whose
    recording lands then is loaded and waits for the agent to press play.
  - **Refusals** are said in the console's words (`RecordingCopy`, which mirrors the console's
    `MY_RECORDING_COPY`: not allowed, not ready or not recorded, a codeless 404 included,
    recording switched off, the call removed or not found, never placed, cannot be played here),
    the connection's words when offline, else "The recording could not be loaded. Try again." (a
    403 with no code too, as the console: that is a membership check, not the recording's rule);
    bytes the phone cannot play: "This recording could not be played on this phone.", also when
    the player reports an error mid-play or cannot be created.
  - **The player** is `audioplayers`: from bytes in memory on Android; on iOS from a file of its
    own in the app's temporary folder, deleted with the player (the plugin's own file for bytes is
    never deleted and is named by a short hash two recordings can share). It is never given an
    audio context: one would set Android's audio mode and speakerphone for the whole phone, which
    belong to the station's call audio (`agent_audio`). It asks for media audio focus when it
    plays and holds that request until it is released (a pause keeps it): on duty the station's
    prepared session is told of a lasting loss and holds "another app" as its interruption (shown
    only on a call) until its engine starts for the next call and asks for focus again. The plugin
    pauses natively when it loses focus and tells Dart nothing, so a position that has not moved
    for 1.5 s while the plugin says playing reads as paused (`StallWatch`, its ticks only while
    playing) and the card shows play; after a brief loss the plugin starts again by itself and the
    moving position reads as playing. Play after such a loss pauses the plugin for real first, or
    it would skip the resume. A call reaching the agent closes the sheet it is in, which disposes
    the player; the tab's own list is not closed, and its player pauses as the tab is left. Not
    checked on a phone, nor whether a phone in communication mode plays it on the earpiece ("Not
    verified yet").
- **On duty (M4 as amended 2026-12-21, default, pending Manas).** On duty on a campaign and not on
  a break, the My calls tab opens the whole of My calls (every chip, the cards, To follow up) in a
  bottom sheet over the station (`my_calls_sheets.dart`, `showMyCallsOnDuty`,
  `myCallsOnDutyOpenerProvider`), the app's counterpart of the console opening My calls in a new
  tab from the station (CL65). The station stays underneath and nothing is paused; the agent keeps
  their place in the queue, and the sheet closes itself when another call reaches the agent
  (`CloseWhenAnotherCall`, `missed_on_duty.dart`). The tab's tooltip on duty: "My calls. Opens
  over your station, which keeps your place in the queue." In the sheet, **Missed calls list**
  closes it and opens the Missed list's own sheet (IQ48), and Call back from To follow up closes
  it before going to the soft phone. It has no customer search icon: customer history stays off
  duty only. Before this, an agent without Missed calls (inbound off, the common case) had the tab
  greyed out for the whole shift (QA, Reshma, 21 Dec 2026).
- **See calls on My customers (CL64, CL65, 2026-12-21).** Each My customers row has a **See
  calls** text button under Call (in words, as the console's: a tooltip never shows on touch;
  read out once, as "See calls with <name or number>": the
  name by the card's rule, `customerNameFrom` over the row's hero fields, else the number as the
  row shows it, masked where the campaign masks), on every row, not only where Call shows. It
  opens "Calls with <name>" in a sheet over My customers (`showCustomerCalls`,
  `customerCallsOpenerProvider`) from `GET /proxy/agency/my-calls?contact_id=<id>`, with no
  campaign: the app has no campaign filter, so the agent's calls tied to that customer on every
  campaign show. Its own provider (`customerCallsControllerProvider`, an autoDispose family keyed
  by `MyCallsCustomer`), so it never moves the tab's chip, rows or cursor; every chip and page
  keeps the `contact_id`. The title is the page's `contact` (the name, else the number as it
  arrived) once the first page lands, the row's label until then. To follow up always shows, with
  no badge (the counts are everything the agent owes, not this customer's). Empty All: "No calls
  with this customer yet" / "Your calls with them show here, newest first." A 404
  `contact_not_found`, or a 400 naming `contact_id`: "This customer is not in your list any more,
  so their calls cannot be shown here.", with no chips and no retry; Close is the way out (the
  console's "Show all my calls" is not offered). "Back to My customers" is closing the sheet. To
  follow up has no **Missed calls list** link there: that list is every missed call of the
  agent's, not this customer's. Opened on duty (a station under it), it closes when a call reaches
  the agent, as the on-duty sheet does; off duty there is no station call to give way to. The
  customer leaving the agent's list between pages is the same refusal, and the rows shown go too.
  It asks for no counts (`include_counts`): the server does not narrow them to the customer.
- **Numbers are as the campaign allows.** The server masks a number its campaign hides from
  agents; the card shows what arrived (`phone_masked`) and never regroups it.
- **To follow up:** the agent's open missed calls as warning cards with **Call back** and **Mark
  handled** (the Missed list's own action), then **Callbacks due**: "Callback due", "Due 4:00 PM"
  or "Late by 2 hours", the customer, and "campaign · you booked it for 1:45 PM". Empty: "Nobody
  is waiting for a call from you." **Missed calls list** under it opens the Missed list (below).
- **Call back** reads that one Missed row by its id when it is pressed
  (`MissedCallsApi.one`, `GET /inbound/missed/:id`; the number is not in My calls' rows where the
  campaign hides it) and is the Missed list's own Call back from there (`startCallBack`):
  nothing is dialled until the agent presses Call. By id, so it works however many rows the
  agent has open.
- **The badges agree.** To follow up's badge and the My calls tab's badge count the same open
  Missed rows. When the tab's count moves to a number the list did not read
  (`MyCallsController.missedCountChanged`), the list is read again under To follow up, and the
  counts alone (a one-row read) under another chip, so the cards and pages on screen stay. Mark
  handled here reads the list itself and is not followed twice.
- **Paging:** keyset pages of 50, the next one fetched about 20 cards before the end; a chip
  restarts from the first page, and a page that belongs to a chip no longer on is dropped.
- **Gone with the segments (CL38):** the attempts list's filters (day, outcome, campaign, number)
  and detail sheet, and the soft-phone calls list's filters and detail sheet. So the app has no
  read-only page for one soft-phone call: its call fields, its override note and who saved its
  outcome are not shown in the app.
- **Not in the app yet:** My calls' outcome filter (CL61) and its campaign filter (the wire's
  `MyCallsPage.outcomeFilter` is decoded and unused); Play in the station's Last calls and in
  customer history (`PriorAttempt.canPlay` is decoded, AV13); customer history from the on-duty
  sheet.

## Missed calls

The console's Missed calls page ([`inbound.md`](inbound.md) §7, §8.4) in an agent's view (M2): the
inbound calls that reached nobody and were assigned to this agent. The routes are the console's
(`/proxy/agency/inbound/missed`, `…/:id/handled`, `…/:id/reopen`, `…/count`); the app adds none.
Code: `lib/features/missed/`.

- **Where it is.** The agent's own open rows are My calls' **To follow up** chip ("My calls"
  above), and the list itself (Mine and Team, voicemails, the handled rows) opens from **Missed
  calls list** under that chip. The open count is a badge on the My calls tab ("100+" past the
  server's cap, `InboundMissedCountResponse.badge`); the chip's own badge adds the callbacks due.
  It was a third segment of My calls until 2026-11-22 (CL9). Not a sixth tab: five already leave
  about 72 dp each on a 360 dp phone, and Material's bar holds three to five. On duty on a
  campaign the tab opens the whole of My calls in a sheet over the station (M4 as amended
  2026-12-21; until then it opened only the Missed list, IQ48), and the Missed list is two taps from
  it (To follow up, then **Missed calls list**, shown while the list is): that link closes that sheet and opens the Missed list in its own sheet over the
  station (`missed_on_duty.dart`), which changes nothing on it (no pause, no switch) and closes when
  another call reaches the agent. The station's waiting, campaign wrap-up and inbound outcome
  screens show "N customers to call back" (the agent's own open rows; hidden at 0, unknown or
  forbidden), a 48 dp row that opens the Missed list's sheet directly.
- **When it shows** (the console's `useMissedCallsAccess`, with the server's answer in place of a
  role check, as for the Phone tab): `GET /inbound/missed/count` answered 200 (the agent holds
  `agency.inbound.read`), and `agency_inbound_enabled` is on or the agent has rows (`has_rows`).
  A 403 (or a 404 from a server without the route) hides it; no answer yet, or only failed reads,
  hides it too, and a failed re-read keeps the last answer. With the flag off and rows there, the
  list shows under the console's notice (callers hear the closed message and are still listed). The
  shell and My calls read a seam (`missed_access.dart`, hidden by default) that `main.dart` plugs
  the count into.
- **Kept fresh mid-shift.** Agents keep the app open all shift, and rows change under it: a Call
  back that reaches the customer, or the customer ringing in and being put through, closes their
  rows as reached, and new rows are assigned. So:
  - the count is polled every 60 s while `agency_inbound_enabled` is on and the app is in the
    foreground (the console's poll; never in the background, and not after a 403);
  - the count is read when a workspace starts, on return to the app when the last answer is older
    than the poll (older than 5 min with inbound off; at once after a failed read), after a Mark
    handled or a Reopen, and on a pull to refresh;
  - the count is read again when a call settles on this phone: the station's signals
    (`callActive || outcomeOwed`) going from true to false, which covers a campaign call, an
    inbound call put through and a soft-phone call on either host (`missedCallsSettledProvider`);
  - the list and the count are read again when the Missed list comes on screen (opened, or its
    route back in front: the shell's indexed stack turns its tickers back on) and the rows
    are a minute old or a call has settled since; the rows stay on screen until the new page lands.
  An answer from a previous workspace never touches this one's (a generation guards the read in
  flight).
- **The list.** "Mine" and "Team" (IQ49). Mine is the agent's rows: every page asks for
  `assignee=me` (the server forces it without `agency.supervise`, and without it would widen a
  supervisor's list to the whole account), and there is no Reassign; the count asks for
  `assignee=me` too (IQ57), so the badge counts what the list shows, a supervisor's included. Team
  is the account's open rows nobody owns (`assignee=unassigned`: callers who were not matched or
  withheld their number), with Claim as the only action (`POST /inbound/missed/:id/claim`, one at a
  time): a claimed row leaves Team, the badge is re-read and the claim announced; a refusal
  (someone else took it, handled, gone) is said on the row and its Claim switched off until the
  next read drops it; no answer leaves Claim on. Team has no badge. In Mine, "To follow up" / "Handled" and the reason
  filter (the console's dates are not offered), newest first, keyset pages of 50, the next page
  fetched ten rows before the end, pull to refresh. Rows are cards of varying height (the
  actions), not the fixed-height rows of the other lists. Each row: the matched contact's name
  (`match_name`, IQ54) when there is one, above the caller's number (the name is cut short, the
  number never), or "Number withheld"; a DNC badge, why it was missed in the console's
  words ("Out of hours", or the closed cause: "Inbound switched off", "Number not on a route",
  "Phone line not active"; "Hung up while waiting", "Nobody free to answer", "All lines busy",
  "Couldn't be answered"), when, the number rung and the route, the matched campaign and any
  callback the call booked (the number is never cut short: the number and the DNC badge, then the
  reason, wrap onto a second line when they do not fit, at any text size); on a handled row who handled it ("You", "Customer reached by …") and
  the reached note.
- **Call back on duty (IQ48).** On duty on a campaign that is not on the soft phone, Call back
  hands the number to the soft phone, goes to the station and switches the campaign to the soft
  phone (SP7's `switchToSoftphone`, unconfirmed as the station's own switch is): applied, the number
  lands on the pad; queued behind a call or wrap-up, it waits as `afterCall` (the 5-minute wait
  starts when the switch applies: "Switching to the soft phone after this call…"); refused, the
  reason is said and the number keeps waiting for a switch. It never dials. A DNC row's Call back
  says that a missed call isn't consent and that the agent will be asked why the call has to go
  ahead (IQ55): the soft phone's SP1 note and override, as for a typed number.
- **Call back** (shown where the soft phone may start a call: the Phone tab shows and the soft
  phone is not in finish mode; otherwise the console's note says to call another way and mark the
  call handled). It hands the number, the campaign the call is filed under (a matched caller's own,
  else the campaign the inbound number files unknown callers under, [`call-log.md`](call-log.md) §5;
  the row names it) and the Missed row's id to the soft
  phone (`SoftphoneActions.callBack`; the id is sent with the first dial of that number as
  `callback_of_inbound_call_id`, so the console's Call log can tie the call to the missed call it
  answers, `docs/call-log.md` CL15) and goes to the pad: the Phone tab, or the station for a campaign
  switched to the soft phone (SP7). Like redial it fills the pad, sets "Log to" to the matched
  campaign when the agent may log to it (else leaves it), and focuses Call; it never dials, so the
  DNC check and its note (SP1) and the calling hours apply as to a typed number; an open override
  prompt goes (it was for another number, and "Call anyway" redials that one), as it does on a
  redial. It waits while the soft phone cannot take it (not open here yet, its bootstrap not read,
  a call on screen, finish mode) and fills the pad when it can, and the agent is told why it
  waits: with the soft phone not open, that the number will be on the pad if the agent switches
  to the soft phone within 5 minutes; with a call on the soft phone (on the Phone tab or the
  station's), that the number goes on the pad once the call is finished; with the soft phone open
  here and its setup still being read, nothing (it lands in a moment). The feature reads where the
  number stands from the soft phone itself (`SoftphoneView.callBackWaiting`: `none`, `afterCall`,
  `onceOpen`, `setup`, `notKept`), never from its own reading of the screen. A dial already placed
  when Call back is pressed keeps its own answer: the number waits until that call is on screen
  and settles, and a refusal (or an override prompt) of that dial stays on the pad until a call
  settles or the agent dismisses it; Call back never erases it. A waiting number lapses after 5 minutes (time behind
  a call on screen does not count: the wait starts again when the call settles), on any session
  change but the first session to open after it (so it never fills a later session's pad or sets
  its "Log to"), when another device takes the session, and on a workspace change. With the soft
  phone open on another device or in another account nothing here can take it: the number is not
  kept and the agent is told to bring the soft phone to this phone and press Call back again. A
  withheld caller's Call back is disabled with the reason. The number never goes in a route.
- **Mark handled / Reopen.** One of each at a time, still one across a reload of the list (only
  the action that set the row's flag clears it). The row leaves the view it no longer matches
  (or takes the server's copy), the badge is re-read, and the result is announced. A refusal is
  said on the row: `inbound_missed_call_not_found` in the console's words, a code it has no words
  for in the server's sentence, no answer in the app's.
- **Voicemail.** `voicemail_url` is served by `GET /proxy/agency/inbound/missed/:id/voicemail`
  (`audio/wav`, bearer token and scope headers required, `Cache-Control: private, no-store`); the
  console fetches it into a blob URL. The app has no player that can send those headers (the
  `agent_audio` engine plays 8 kHz A-law station frames, not a 16 kHz WAV file), and adding a pub
  dependency for playback is left for later (iOS does not build yet). A row with a voicemail says
  "Left a voicemail · Listen on the web console". The wire row carries no voicemail length, so none is
  shown.
- **Telemetry.** The console sends no event of its own for the Missed list, so neither does the
  app. A call placed after Call back carries `entry: 'inbound_callback'` on
  `agency_softphone_call_placed`, which now has the console's `entry` (`typed`, `pasted`, `redial`,
  `inbound_callback`) and `surface` (`softphone_page`, `station`). No number is sent.

## Inbound calls

The console's inbound flow ([`inbound.md`](inbound.md) §6, "The console (built, WP-D)") on the
phone, with the app on screen: an agent on duty on a campaign is offered a caller who rang one of
the account's numbers, sees and hears them, talks, and saves the outcome. The server's side is
IQ46, the app's defaults IQ47 (both decided, `decisions.md` §4, "Inbound calls on the mobile app");
the server's paths for a phone are `inbound.md` §6 "Mobile stations". The foreground rule above
stands: a phone that leaves the app while `available` is paused and offered nothing on its station,
unless the agent opted in to having it rung ("Ringing while away (Mode B)" below). The calls that reach nobody are the
agent's Missed calls (above).

- **The gate.** The station socket declares `caps=inbound` on every upgrade
  (`StationSocket.capabilities`, `StationCapability.withQuery`). Only a station that declares it is
  sent `inbound_call` and `customer_waiting` frames and is searched for callers; an older build
  that does not is never offered one.
- **One row, replaced whole.** Every `inbound_call` frame carries the whole call; the station
  reducer keeps the newest copy from any source (`newerInboundCall` in
  `lib/core/inbound/inbound_call_rules.dart`, a port of the console's: a later offer wins, then
  settled over unsettled, then progress within one offer; the frame wins a tie). HTTP answers are
  adopted into the same copy. A frame for another session, or one that does not read, is ignored.
  A copy the station let go of (retired by the reconnect check, or dropped by a campaign
  `reserved`) is remembered, as the console's `staleKeys`: a frame of that snapshot is ignored,
  and an HTTP answer no further along (a late hang-up, `PATCH` or `GET` answer) is never adopted.
  A live campaign attempt is always the call on screen (`StationState.inboundOnScreen`): the
  phase, the screen and where notes, the outcome, Mark DNC and Hang up go read the same call.
- **The phase follows the call** (`StationState.effectiveState`), as for a campaign call: offered
  reads `reserved`, connected `on_call`, ended owing its outcome `wrapup`. The server sends
  `agent_state` around the call's frames (`reserved` just before the offer, `on_call` before the
  connected call, `wrapup` before the ended one, `available` before the settled one); the call
  still decides. Reserved with no call on the station (before the offer lands, or for the moment
  between an offer leaving and the agent being returned, or a campaign reconnect before its dial
  is restated) shows a neutral "A call is coming through · Connecting…" screen (not the campaign's
  ringing pop, no Hang up), said once politely by the live region; "Incoming call" is only for a
  held inbound offer, which is announced ("Incoming call from …") when it lands, though the phase did not change. Everything
  that reads the phase treats a live inbound call as a call: the shell's `callActive` (the call
  takes the screen, the bar hides), the away rules (leaving the app during an offer, the call or an owed outcome
  QUEUES `device_away`, never closes the socket, and the pause is cancelled on return; while the
  outcome is owed the notification carries its save-by time, `outcome_due_at`), the wake lock, the
  heartbeat's hold on a stalled socket, the mid-call reconnect countdown (8 s, for a connected call
  only: the server cancels an offer whose socket is gone at `connects_at`), and the on-duty
  notification ("Incoming call", "On a call", "Outcome needed"; Mute and Hang up once connected,
  never while only offered). A new offer clears what a campaign call left on screen; a campaign
  `reserved` drops an inbound copy still held.
- **Audio.** The microphone arms on the offer (CallKit `startCall` on iOS, named by the matched
  contact, else the number, else "Number withheld") and the uplink opens only at `bridged_at`.
  CallKit is told of an outgoing call, as for a campaign call; its own incoming-call screen is not
  used (IQ47: the offer is the station's, with the app on screen). The
  call's end reaches CallKit as `local` when this phone hung it up, else as ended by the other
  side, also when the copy is retired (never an earlier campaign call's release reason).
- **The chime** is the console's `inbound_ring` cue, made in the engine
  (`AgentAudio.playChime`, `packages/agent_audio/README.md` "Inbound chime"): mixed into playout,
  never sent to the caller, played once per offer (the call id and `offered_at`), from the frame
  handler right after the arm, so it sounds before the caller's audio binds at `connects_at`. A
  restatement after a reconnect is silent, a re-offer after a requeue rings again, and a call
  already connected (or a held copy already past its offer) never chimes. Me → Sounds off silences it (the screen and the haptic still
  say a call arrived).
- **The same chime is a campaign call's get-ready tone** (AS23, `docs/agent-station.md`): once per
  attempt, on its `reserved` frame, from the controller (so anywhere in the app), queued behind the
  call's start and arm; never on a resync (`ready` restating the attempt), nothing on connect, Me →
  Sounds off silences it, and the vibration on `reserved` stays. On a predictive campaign
  (`reserved` and `bridged` back to back) it sounds as the customer starts speaking, heard only on
  the phone. The push-offer ring (Mode B) is the phone's own ringtone and is not under Sounds. A
  campaign whose supervisor turned call tones off (`call_tones: false` on the join, AS24) plays no
  get-ready tone whatever Sounds says, and ⋮ More › Sound says so; the inbound chime and the
  vibration stay, and a change reaches the agent on their next join.
- **A ringing tone while the agent's own power dial rings** (AS25, `docs/agent-station.md`): while a
  hidden dial rings for them (late binding's `dial_activity`) the engine's ringback plays with no
  call (on Android a playout-only `AudioTrack`, no microphone; not yet on iPhone); on early binding
  it follows the get-ready chime until `bridged` or `released`. It is turned off ahead of a call's
  start, arm and uplink, never plays on a resync or a predictive campaign, and Me → Sounds off (at
  once) or call tones off silences it.
- **The screens** (`lib/features/station/parts/inbound_views.dart`, reading only
  `StationView.inbound`): the offer (the caller's name, else number, else "Number withheld"; "Your
  customer" and why, or whose customer they usually are; Recording; the DNC badge and why they are
  still taken; "Number not verified" when the phone network did not vouch for the caller's number
  (anything but `caller_id_verification: verified`, never for a withheld number), with the
  console's "Check who you are talking to before you share any account details." where the
  station names them a customer (matched, or someone's customer; SEC95); the number they rang, the route, how long they waited, the matched campaign and the
  contact as the campaign pop shows it, prior attempts included; "Connecting…" in the band, and
  "Connecting you to the caller…" where Hang up is, which is not offered yet); on the call (talk
  timer from `bridged_at`, notes, Mute, Audio, Details, Mark DNC, hold-to-confirm Hang up; the
  "Number not verified" pill and its check stay above the notes); the
  outcome (the pad from the call's `disposition_catalog`, with where it comes from, the callback
  picker when the code needs a date, notes, Mark DNC, Save outcome, and "Without one, it closes in
  m:ss" in the band, counted to `outcome_due_at` on the server's clock). They reuse the campaign
  call's band, layout, notes field, pad, callback picker and hang-up bar.
- **Actions** go through the same `StationActions` the campaign call uses, routed to the inbound
  call while one is on the station (`lib/core/inbound/inbound_call_api.dart`: `GET`, `PATCH`,
  `hangup`, `disposition`, `dnc` under `/proxy/agency/inbound/calls/:id`, every refusal a typed
  `InboundRefusal`). Hang up only once connected (a CallKit or notification hang-up while offered is
  ignored and the call reported to CallKit again); a refused hang-up says so and keeps the call.
  Notes autosave 700 ms after the last keystroke (the soft phone's `CallAutosave`: a 403 or a call
  gone gives up, a 401 is retried after 4, 8, 16, then every 30 s through the token refresh, and
  a save that goes through resets it), are kept on the
  phone under `inbound:<id>` until the server has them, reach a field the agent has not typed in
  when the server comes to hold others (text restored from the phone after a restart, which no
  save has carried yet, is never replaced by the server's older copy), and go with the outcome:
  cleared notes as `''`, untouched ones left out. A refused outcome carried nothing, so text typed
  since the last save goes by the notes' own route again. Leaving the station, 4404 and signing
  out send unsent notes at once (bounded at 2 s), not only store them. An
  `inbound_disposition_invalid` refusal with `allowed_codes` rebuilds the pad; each refusal is
  said in the console's words. Mark DNC confirms the number and that the mark covers the account
  ("We will not call this number again for any work in this account", SEC5), and is not offered
  for a withheld number. An outcome that stops calling the number confirms first with the same
  words; for a withheld caller nothing is added, so it saves without asking.
- **Reconnect.** `ready` keeps the call (it does not carry it). The server restates a call it still
  holds for this session right after; when no `inbound_call` frame comes within 2 s the station
  asks `GET /inbound/calls/:id`, and on any other failure asks again after 4, 8, 16, then every
  30 s while the socket is open, until a frame or an answer settles it. That includes a 401 (the
  API client has forced one token refresh, and each retry refreshes again) and a 403: retiring on
  a guess could take a connected call or an owed outcome off the screen. An answer for this
  session is adopted; one for another session, or `inbound_call_not_found`, retires the copy held
  when it asked (a newer frame survives). An OFFER is not left waiting on that read: the server
  states `reserved` for as long as it holds an offer for the station (IQ46), so a `ready` that says
  `available`, `break` or `offline` retires a held offer at once, as a requeue (a `ready` that
  says `on_call` or `wrapup` leaves it to the read: the offer may have connected). As a backstop
  an offer still on offer 10 s past its `connects_at` on the server's clock, and at least 10 s
  after it reached the phone, with no frame having replaced it, is retired as a requeue, so the
  microphone, CallKit, the notification and the away rules stop holding a call that is not
  there. A connected call or an owed outcome is never retired without the server's answer.
- **Why a call left.** When a call leaves the station without the agent's outcome the station
  says why for 30 s, or until the next call of any kind (campaign or inbound): the caller hung up before they were connected; it
  went back to the queue (also when a reconnect finds an offer no longer this station's); the time
  to save the outcome ran out; a supervisor closed it.
- **"Your customer is waiting"** (`customer_waiting`): a banner first in every station layout's
  content, naming the caller (or their number). Cleared by the server's `cleared: true` for that
  caller, and as a backstop by an offer, a `ready` (re-sent while they wait) and the station
  leaving reserved / on a call / wrap-up.
- **Telemetry.** The console sends no inbound call events, so the app's follow the soft phone's
  names: `agency_inbound_call_offered` (once per chimed offer), `_connected`, `_ended` (with the
  call's audio counts, and `retired: true` when the station let go of the copy without the call's
  own end: a reconnect check, a campaign `reserved`, a newer offer), `agency_inbound_outcome_saved`
  and `_refused`. Each offer is tracked on its own (the call id and `offered_at`), so a re-offer
  after a requeue reports its own whole funnel. Ids, codes and flags only:
  never the number, a name or the notes.

## Ringing while away (Mode B)

Built 2026-11-12 for Android; iOS is designed only ("iOS: the design (Mode B)" below). An agent on
duty in a campaign session who opted in on this phone, on an account with
`agency_inbound_ring_enabled` on, is not just paused when they leave the app: the phone is rung like
a phone call for an inbound caller, and Answer puts the caller through to the app's station. It is
the one exception to the foreground rule above. The server's side is [`inbound.md`](inbound.md)
§6.1; the rulings are IQ58–IQ74 and N1–N5 ([`decisions.md`](decisions.md) §4, "Mode B"): Manas
decided IQ59, IQ62, IQ63, IQ65, IQ67 and IQ73 on 2026-11-13, and IQ74 for now (to revisit); the
others (IQ58, IQ60, IQ61, IQ64, IQ66, IQ68–IQ72, N1–N5) are still **default, pending Manas**. The
channel between Dart and native code is the next section. Nothing of it has run on a phone ("Not
verified yet").

- **The card** (Me, "Inbound calls"; `features/settings/ring_settings_card.dart`), shown where the
  device status says `account_allows_ring`. It opens with a headline: "Ready: this phone rings when
  you leave the app", or "Won't ring: …" with the first thing in the way (`ringBlockerOf`: the
  server's push credentials, the opt-in, the push token, the device's registration, then
  notifications, phone calling permission, the microphone). A toggle, "Ring this phone for inbound
  calls" (off by default; `PATCH /push-devices/:deviceId {ring_enabled}`), with "When you leave the
  app while available, inbound callers ring this phone like a normal call. Answer to take the call
  in the app. You won't get campaign calls while you're away."; the checklist "What this phone
  needs", six items each Ready or with a Fix button that opens the system screen (native
  `openSettings`): Notifications (allowed, and the ring channel not blocked), Full-screen calls
  (Android 14+'s `canUseFullScreenIntent`), Battery optimisation (off for the app; its Fix is
  agent_audio's prompt, `BatteryExemption`, with the list screen where an OEM removed it), Microphone,
  Phone calling permission (the app's self-managed Telecom account enabled) and Do Not Disturb
  (lets calls through, or the ring channel bypasses it); the miss rule ("If you miss two inbound
  calls, this phone stops ringing until you open the app again…"; a decline does not reset the
  count); and "Send a test ring" (below). When the server has no push credentials or the phone has
  no push token the toggle is off-limits: the headline says which (no push token ranks before
  "turned off", since turning it on would not help) and a note under the toggle says what follows,
  one sentence per fact ("Ask your administrator to set it up.", "Ringing can't be turned on
  here."). While its first load is on
  its way it shows "Loading this phone's ringing settings…"; a failed first load shows "Couldn't
  load this phone's ringing settings." with Try again. On an iPhone the status is read (never
  registered, `ringStatusOnlyProvider`) and, where the account rings phones, the card says "Ringing
  for inbound calls isn't available on this phone yet."
- **Registration** (`lib/core/ring/ring_registration.dart`): `PUT /push-devices/:deviceId` (the
  station device id, the FCM token, the app build) once the gate is ready, on a new token and on
  a return to the app, reading the checklist on every return (a return within 6 h of the last PUT,
  with the token, the app build and the opt-in unchanged, sends none and keeps its status);
  `DELETE` at sign-out, before Firebase
  signs out (bounded at 3 s), so the next person signed in on the phone is never rung for the last
  one's callers.
- **Leaving the app** asks `away_ring` instead of `device_away` when `ringAvailable` holds (no
  `ringBlockerOf`): the account allows it and the server can push, opted in, a token, a live device
  row, and the three essentials (notifications, phone calling permission, the microphone). A 409
  away-ring refusal asks `device_away` at once; a pause queued in wrap-up queues `away_ring`
  (IQ72). When ringing is on for this phone but `device_away` is asked (a blocker, or the 409), the
  paused notification says so: "You're paused, and this phone won't ring for inbound calls:
  notifications are off. Open the app to take calls again." (the refusal's reason, else the
  blocker), and the away card on return has the same line; not opted in, it is the plain "You're
  paused". Once `away_ring` applies with nothing on the line, the station socket is parked, the
  on-duty service stops (no microphone service while away) and native shows the ongoing "Away ·
  this phone rings for inbound calls" notification ("Open the app to take calls on screen again.",
  with "Back to calls" and "Stop ringing"), naming the absence it is for (its session and its start,
  the break's `since`); "You're paused" is not shown for it. The station's away card reads "Away ·
  this phone rings for inbound calls" (one label for it everywhere in the app; the supervisor
  floor's is the console's).
- **Coming back** (back from a parked `away_ring`) first asks native whether the launch was the
  notification's "Stop ringing" (below); if not, it reopens the socket and drops the notification.
  The server ends `away_ring` as `device_away` on the attach (no `ring_off`), sending `agent_state`
  break/`device_away` with the absence's start kept as `since`, then `ready` on the same break
  (the contract's `agent_state_after_away_ring_return` and `ready_after_away_ring_return`). So the
  return itself says nothing about whether the phone stopped ringing meanwhile, and IQ50's 30 s
  return reads the absence from its start: back within 30 s returns to calls, longer waits for the
  tap. The away card still says the phone was ringing for inbound calls (the app asked `away_ring`
  itself), and the Missed summary counts from the absence's start. A banner above the tab bar says
  "Your phone stopped ringing for inbound calls: …" (for `left`, "…: you left the session.") only
  on a concrete reason (`ringOffReasonOnReturn`): the `ring_off` native took for this absence
  (`takeRingOff`, matched to the session and the absence's start), else two misses heard while
  away, the device status read then (revoked, or a last push failure the server revokes on:
  `unregistered` or `invalid`; opted out, the flag off, no push), or an absence of 4 hours (the
  server's default maximum age). No reason, no banner.
- **The ring** (Android, `android/app/src/main/kotlin/com/magickagency/agent/ring/`). FCM without a
  Flutter plugin: `firebase-messaging` in the app module (Firebase BoM 34.19.0, the one
  `firebase_core` 4.15.2 builds against), and Firebase's default app built natively at process start
  from string resources Gradle writes from the build's dart-defines (`google_app_id`,
  `google_api_key`, `project_id`, `gcm_defaultSenderId`; [`apps/mobile/dev-setup.md`](../apps/mobile/dev-setup.md)),
  so a ring push wakes the app with no Flutter running. `RingMessagingService` hands each data push
  to `RingCoordinator`, which feeds the pure `RingStateMachine` (`Idle → Ringing → Answering →
  Answered`, or `→ Ended(reason)`; one ring at a time; a duplicate, late or expired ring, and a
  cancel for another call, change nothing) and carries out its effects. A ring on a phone on a
  cellular call (the audio mode is in call, call screening or call redirect, read with
  `agent_audio`'s own `callModeKindOf`; or, with no ring of ours ringing, Telecom does not permit
  an incoming call or the mode is ringtone, which our own ring can cause), or while the phone is
  answering or on a call from an earlier ring, is declined at once `busy_on_phone` (IQ70). The
  calling account is registered once per process on a ring's path (the checklist refreshes it). A
  new ring replaces one of ours still ringing (rung by its notification alone if Telecom refuses it
  meanwhile). Otherwise the phone rings for what the server left, on the server's clock as far as
  the phone knows it (`RingTiming`): with the server clock offset the station measured on its
  socket (`setServerClock`, handed over each time the station parks for `away_ring`, trusted for
  24 h), `ring_expires_at − (now + offset)` (never reading the server's present as before the
  push's send time), so a push delivered late rings no longer than the server offers the call and a
  phone clock running fast or slow changes nothing; without one, `ring_expires_at` less the push's
  FCM send time (both server-side clocks) less the delivery delay `now − sent` clamped to 0–3 s, so
  a phone clock running fast shortens a ring by 3 s at most and never drops it, one running slow
  takes nothing off, and a push delivered late rings a little long (an Answer after the expiry is
  refused); with neither, the phone's clock. The rule is continuous in the phone's clock (no
  boundary where it jumps). At most 20 s plus 2 s of slack, timed from arrival: a self-managed
  Telecom call (`MANAGE_OWN_CALLS`, the account "Magick Agency"), whose `onShowIncomingCallUi`
  posts a `CallStyle.forIncomingCall` notification, "Inbound call · Magick Agency" (never a name or
  a number, IQ61), on the high-importance channel `magick_agency_ring` with the ringtone looped
  (`FLAG_INSISTENT`), Answer and Decline, and a full-screen intent. Without Telecom (refused, or no
  UI asked for in time) the notification rings alone. Silenced (a volume key), it is cancelled and
  posted again on the soundless channel `magick_agency_ring_quiet`. No foreground service while it
  rings, so no `FOREGROUND_SERVICE_PHONE_CALL`. While our ring is live (`OwnRing.live` in
  `agent_audio`, set by the ring coordinator), `agent_audio` does not read the ringtone mode as a
  cellular call (only in call, call screening and call redirect are), so our own ring, a test ring
  included, is neither a `phone_call` pause nor an audio interruption.
- **The lock-screen ring** (`RingActivity`) is the full-screen intent, shown over the lock screen
  with the screen turned on. It is its own small native activity, not `MainActivity`, because it
  must not start Flutter: opening the app attaches the station, and the server takes an attach with
  `caps=inbound` during a ring as an answer (N5). Answer there starts `MainActivity` while the ring
  activity is still in front (an activity start from the foreground), then answers; Decline posts
  the decline. It closes itself when the ring ends. Its buttons are bold 20sp white on `#15803D`
  (Answer, 5.0:1) and `#DC2626` (Decline, 4.8:1), WCAG AA; TalkBack reads "Inbound call.
  Double-tap Answer." as it opens. `MainActivity` shows over the lock screen
  (`setShowWhenLocked`, `setTurnScreenOn`, `requestDismissKeyguard`) while a ring the agent
  answered is live, and then while Dart holds it (`holdOverLockScreen`: from the call reaching the
  station until its outcome is saved or it leaves), so the outcome screen does not fall behind a
  secure lock screen; a stale tap does not keep it there.
- **Launches carry a ticket** (docs/security.md SEC140–SEC143). `MainActivity` is exported (it is
  the launcher), so every launch the ring makes carries a single-use ticket for its action and
  call (`EXTRA_TICKET`; Answer and the answered notification's tap 38 s, "Stop ringing" while its
  absence lasts), and `MainActivity` acts on a ring launch only with a live one, spending it.
  Without one the app just opens. Before Flutter reads the launch the ring's extras are taken
  off; a release build also drops every other extra and any data but an invite link.
- **Answer** (the notification's Answer is a `PendingIntent.getActivity` to `MainActivity`, never a
  broadcast or a service): native posts `…/ring/answering` at once (`RingApi`: `HttpURLConnection` to
  the build's `API_ORIGIN`, the offer token only), marks the Telecom call active, replaces the
  ringing notification with "Connecting the call…" (with Hang up, on the soundless channel), saves
  the answer (`pendingAnswer`, in app-private preferences) and tells Dart (`ringAnswered`); the
  grace timer is the server's 15 s plus a 3 s margin. An answer from a headset or a car (Telecom's
  `onAnswer`) does the same and tries to bring the app up; only then is "Connecting the call…" an
  ongoing CallStyle with a full-screen intent, which covers the rest (a field-test item).
- **Cold start on Answer.** Flutter starts from `MainActivity`; once the gate is ready the coordinator
  reads `pendingAnswer` (cleared on read; dropped once the grace has lapsed) and accepts
  (`POST …/ring/accept` with the station device id). `StationController.resumeForRing` opens the
  station on the accept's URL (a parked station reopened, or one opened from the accept alone,
  `HostedSession.ring`), adopts the inbound frame and starts the on-duty service from the
  foreground; the server binds, the app tells native (`reportBound`) and the call notification gives
  way to the on-duty one. From there it is the "Inbound calls" flow above. From the answer until the
  accept answers, the accept's URL is the station's only attach: an app brought to the front by the
  answer does not reopen its parked socket on a mint of its own (that attach would answer the ring
  first, N5): while the accept is in flight the station's `_onShow` does not reconnect and a
  reconnect never mints for itself. A return already asking native whether its launch was "Stop
  ringing" when the answer arrives (the lock screen's Answer on a warm parked app brings it to the
  front before `RingCoordinator.answer` reaches Dart) ends without reconnecting and takes the "Stop
  ringing" as moot (no `device_away`), and "Stop ringing"'s `device_away` applying during an accept
  does not reopen the socket either: the accept's URL does, or, if the accept fails, the keep-alive
  once the hold is released. A socket already open when the accept answers is kept. A
  failure that says nothing about the call is retried once after 1 s; then "This call
  stopped ringing or someone else took it." and `reportEnded(accept_failed)`. `already_accepted` for
  a call the station holds (or receives within 5 s) is this phone's own attach having won, not a
  failure. Answers are deduped by call id; a second answer held before the gate is ready reports
  the one it replaces ended (`accept_failed`).
- **Decline** (the notification's Decline, the lock-screen Decline, or Telecom's reject) posts
  `…/ring/decline {reason: declined}` natively, at once, inside an 8 s budget; the notification's
  receiver finishes by 9 s whatever happens (and a request that throws still finishes it), so it
  never holds past Android's limit; not a miss. A ring route answered 429 is sent once more, after
  the server's `Retry-After` when it fits (inside the decline's budget; at most 5 s for
  `…/ring/answering`), else not. Hang up on the "Connecting the call…" notification
  (or a headset's or car's) declines too, which the server accepts only until Dart's accept (N4);
  for a call Dart has answered, its `ringEnded` `declined` makes the station hang the call up once
  it connects, and an accept refused after that hang-up is not reported as a failure.
- **A missed ring** (it rang out, or `ring_cancel` said `expired`) posts "Missed inbound call"
  ("You didn't answer an inbound call. It went back to the queue."; no name, no number): Dart asks
  native for it (`showMissedRing`) on `ringEnded` `expired` or `accept_lapsed` for a call it did not
  take, and native posts it itself when no Dart handler heard the `ringEnded`. Two misses and the
  server ends `away_ring` (IQ62).
- **`ring_cancel`** stops the ring with the server's reason (an answered ring keeps going if the
  reason is `answered`, the server having bound it first); **`ring_off`** for the absence the
  phone shows drops the away notification, ends a ring still ringing, posts "Your phone stopped
  ringing for inbound calls" with the reason ("You missed two inbound calls. Open the app to turn it
  back on.", "It stops after 4 hours away.", "Your station was opened on another device." for
  `taken_over`, "You left the session." for `left`, the agent's own Leave or the idle session's
  end, and so on; nothing for `opted_out`) and keeps it for
  Dart's return (`takeRingOff`). A `ring_off` delivered late is dropped (`RingStateMachine
  .acceptsRingOff`): another session's, one whose `away_since` starts more than 2 s before the
  shown absence, or one arriving once the agent is back (the notification taken down). Without
  `away_since` (an older server) the push's send time decides: sent before the shown absence began
  (less 2 s), dropped. A phone that knows of no absence takes it, as before. Native handles both
  pushes; Dart hears only the `ringEnded` that follows, and reads the `ring_off` on return.
- **"Stop ringing"** on the away notification is for this absence only (the permanent switch is
  the Me card's toggle). It opens the app with an extra; native declines a ring ringing at the tap,
  and one arriving in the next ring window (an app attaching during a ring would answer it, N5),
  keeping that window across a process start, and keeps the tap for Dart (`peekStopRinging`), which
  clears it (`clearStopRinging`) only once `device_away` applied; native drops a tap older than one
  ring window plus the accept grace (35 s) unread, so it never pauses a later absence. The
  returning station keeps its socket parked and asks `device_away` over HTTP (the server's switch
  from `away_ring`); while a ring is in flight the answer may say `reserved` (the pause queued
  behind the ring's offer) or still `away_ring`, and it is asked again each second, up to 10 s.
  Coming back again meanwhile (the agent left during the wait) does not reopen the socket. Once it
  applied: the socket reopens with `caps=inbound` as usual, the banner "Ringing stopped. You're
  paused.", no IQ50 return, and the app's task goes back (`moveTaskToBack`). Not applied by then
  (still `reserved` or `away_ring`, or a failure not worth retrying): the socket reopens **without**
  `caps=inbound` (`StationSocket.declareInbound`), which ends an un-answered ring rather than
  answering it (N5 needs the capability), and every connect stays that way until a frame says the
  agent is on a pause other than `away_ring`, or available; then the station attaches afresh with
  `caps=inbound`, and, paused, the banner and the move to the back follow. No such frame within
  another 10 s: "Couldn't stop ringing. Open your station to pause.", and the app stays in front.
  Hidden again in that absence, the app asks `device_away`, not `away_ring`, until the agent is
  back in the pool, and the paused notification reads "Ringing stopped. You're paused. Open the app
  to take calls again." On a cold start (no station in memory) the answer coordinator does the same
  for the session the absence was in, once the gate is ready: applied, the banner, the move to the
  back and the tap cleared; not, "Couldn't stop ringing. Open your station to pause.", the app in
  front, and the tap kept for the next start inside its 35 s.
- **The test ring.** "Send a test ring" posts `POST /push-devices/:deviceId/test-ring` (202; one per
  10 s, "You just sent one. Wait a few seconds, then try again."); the server sends a `test_ring`
  push and the phone rings locally through Telecom ("Test ring · Magick Agency", "This is how an
  inbound call rings while you're away."), with no call and no server round trip behind it; Answer
  or Decline just dismisses it. Native tells Dart once the ringing notification is up
  (`testRingReceived {shown: true}`): "Your phone rang. Ringing works on this phone."; a push that
  arrived but whose notification could not be posted (or that ended before it was) says "The test
  ring reached this phone, but it couldn't show the call. Check notifications." Nothing within 30
  s: "No test ring arrived. Check the list above, then try again." A phone on a cellular call drops
  a test ring.
- **Telemetry** (ids and codes only): `agency_inbound_ring_received`, `_answered` (`cold_start`),
  `_declined`, `_expired` (with `accept_failed` and the refusal code), `agency_ring_optin_changed`.
- **Tests:** `test/core/ring/` (the rules, registration, the answer coordinator, the channel's
  native → Dart side, over a fake channel), `test/core/station/station_away_ring_test.dart` (the
  return driven by the contract's frames, "Stop ringing", the lock-screen hold), the card and the
  banner widgets; Android's `src/test/kotlin/.../ring/` (the state machine, the push parser, the
  request builders, the copy and the lock-screen ring's contrast; JVM, run in CI as
  `./gradlew :app:testDevDebugUnitTest`).

## The ring channel (Mode B)

**The contract the Android native code and Flutter are built against** (2026-11-12, Mode B,
decisions IQ58–IQ74; the wire types are `agency_wire`'s `push_devices.dart` and the ring fields of
`InboundCall`). Built on Android (both sides, "Ringing while away (Mode B)" above); iOS opens
nothing on it yet. Change it only deliberately, on both sides at once, and update this section in
the same commit. Changed 2026-11-13 (the review fixes): `showAwayNotification` names its absence,
`testRingReceived` says whether the call was shown, and `takeRingOff`, `takeStopRinging`,
`moveTaskToBack` and `holdOverLockScreen` were added; `stopRingingTapped` was removed (Dart takes
the tap instead). Changed again 2026-11-13: `takeStopRinging` became `peekStopRinging` (not
cleared on read) with `clearStopRinging`, and `setServerClock` was added. Changed 2026-11-13
(cleanup): `peekStopRinging` answers `{session_id}` only; its `since` (the absence's start) was
never read by Dart, so native no longer keeps it with the tap. A tap is dropped by its own age (the
tap time native keeps), as before.

One `MethodChannel` named **`magick_agency/ring`**, standard codec, used in both directions. Every
argument and result is a map with string keys (or `null`, a string, a bool); ids and tokens are
strings exactly as the server sent them; instants are ISO 8601 in UTC. The offer token is never
logged on either side.

**Dart → native** (`invokeMethod`):

| Method | Arguments | Result |
|---|---|---|
| `getToken` | none | `String?`: the FCM registration token; `null` when push is unavailable (no Firebase defines, no Play services) |
| `pendingAnswer` | none | `{call_id, offer_token, session_id}` or `null`: the ring the agent answered while Flutter was not running (a cold start from the full-screen intent). **Cleared on read**: a second call answers `null` |
| `checklist` | none | `{notifications, full_screen, battery_exempt, microphone, phone_account, dnd_allows_calls}`, each a `bool`: whether that permission or setting lets the phone ring |
| `openSettings` | `{item}`: one of the `checklist` keys | `null`: opens the system screen that fixes it |
| `reportBound` | `{call_id}` | `null`: the station has bound the call's audio; native marks the Telecom connection active and stops the grace |
| `reportEnded` | `{call_id, reason}`: `ended` (the call ended after it bound), `accept_failed` (accept or the attach failed inside the grace, after one retry), `cancelled` (the server says the ring is over, or another agent took the caller) | `null`: native disconnects the Telecom connection and drops the call notification |
| `showAwayNotification` | `{on, since?, session_id?}`: `since` the absence's start (the break's `since`), both optional | `null`: shows or removes the ongoing "Away · this phone rings for inbound calls" notification (actions "Back to calls", "Stop ringing"). On: native keeps the absence (across a process start) to drop a late `ring_off` for an earlier one, and drops a `ring_off` or "Stop ringing" never taken |
| `showMissedRing` | none | `null`: posts the local "Missed inbound call" notification (no name, no number) |
| `takeRingOff` | none | `{session_id, away_since, reason}` (each may be `null`) or `null`: the `ring_off` native took for the absence it showed. **Cleared on read** |
| `peekStopRinging` | none | `{session_id}` (`session_id` may be `null`) or `null`: the away notification's "Stop ringing" Dart has not cleared, with the session of the absence it was tapped in. **Not cleared on read**: Dart clears it once `device_away` applied, so a process that dies first reads it again. Native drops one tapped more than 35 s ago (one ring window plus the accept grace), or when a new absence shows, and answers `null` for it |
| `clearStopRinging` | none | `null`: the "Stop ringing" `peekStopRinging` read is done with (`device_away` applied, or nothing to pause) |
| `setServerClock` | `{offset_ms, measured_at}`: `offset_ms` an int, how far the server's clock reads ahead of the phone's (negative: behind); `measured_at` when the station measured it (the phone's clock, ISO 8601 UTC) | `null`: native keeps it (across a process start) and times a ring on the server's clock with it while it is no more than 24 h old |
| `moveTaskToBack` | none | `bool`: the app's task went to the back |
| `holdOverLockScreen` | `{on}`: `bool` | `null`: while on, `MainActivity` stays over the lock screen after the ring's Answered state ends (a call answered from a ring, until its outcome is saved or it leaves) |

**Native → Dart** (native calls `invokeMethod` on the same channel; Dart's handler answers `null`,
or a `PlatformException` `no_listener` when nothing in Dart listens yet, which native reads as not
taken):

| Method | Arguments | When |
|---|---|---|
| `token` | `{token}` | FCM issued a new token (`onNewToken`); Dart registers it (`PUT /push-devices/:deviceId`). A token native already holds is not sent again (`onNewToken`/`onRegistered` with the same token send nothing) |
| `ringAnswered` | `{call_id, offer_token, session_id}` | The agent answered with Flutter running; native has already posted `…/ring/answering`. Dart accepts (`…/ring/accept`) and attaches the station |
| `ringEnded` | `{call_id, reason}`: an `InboundRingResult` wire value (`declined`, `busy_on_phone`, `expired`, `accept_lapsed`, `cancelled`, or a `ring_cancel` push's reason) | A ring ended on the phone without being bound |
| `testRingReceived` | `{shown}`: `bool` (absent reads `true`) | A `test_ring` push rang locally: `shown` once its notification was posted, `false` when it could not be (or the ring ended first) |

A push reaches native only (`RingMessagingService`, payload `AgencyRingPush`); Dart never handles a
push itself. Native posts `…/ring/answering` and `…/ring/decline` (the offer token only, IQ71) at
the tap without starting Flutter; `…/ring/accept` (Firebase Bearer and the station device id) is
always Dart's.

**Native's side, as built** (`android/app/src/main/kotlin/com/magickagency/agent/ring/`; WP3).
`RingChannel` is registered on `MainActivity`'s Flutter engine (it holds the activity weakly, for
`moveTaskToBack`). Where the build goes beyond the tables above:

- **`ringEnded` reasons** are also `accept_lapsed` (Answer was tapped but `reportBound` did not come
  within the grace: the server's 15 s plus a 3 s margin) and `cancelled` (a newer ring replaced this
  one, or a `ring_off` arrived while it rang). A test ring never sends `ringEnded`.
- **No `ring_off` event.** Native handles the `ring_off` push itself (drops the away notification,
  ends a ringing ring, posts why) when it is for the absence shown, and keeps it for `takeRingOff`.
- **Duplicates and order.** The state machine drops a ring for a call already ringing, one that
  ended here (the last calls are remembered, so a ring that arrives after its cancel is dropped), one
  past its expiry, a cancel for another call, and a `ring_off` for another absence. Answers reach
  Dart twice by design (`ringAnswered`, and `pendingAnswer` on a cold start); Dart dedupes them by
  call id.
- **What Dart has not heard is kept.** Each native → Dart call reports whether Dart's handler took
  it: an answer stays in `pendingAnswer` (app-private preferences, across a process start; cleared on
  read, on bind and on any end, and dropped once the grace has lapsed), and an unheard `expired`
  posts the missed notification natively. An accepted `ring_off` waits in the store for Dart to
  take it; a "Stop ringing" tap waits for Dart to clear it, for 35 s at most.
- **"Stop ringing"** (`MainActivity`, before Flutter hears of the launch, and only with its
  ticket: SEC140) declines a ring ringing
  then, and any ring arriving in the next ring window (`RingWire.STOP_RINGING_HOLD_MS`), as
  `declined` (not a miss). The tap and the window's end go to the store in one `commit` (the
  launch may be a cold start in a new process, and a process restarted inside the window must
  still decline); a restored window is kept only while it has at most one ring window left (a
  phone clock set back never holds rings off for longer). The tap is dropped unread once older
  than `RingWire.STOP_RINGING_KEEP_MS` (35 s); Dart's clear is an `apply` (a lost one only leaves
  a tap that lapses).
- **The ring's time left** (`RingTiming.remainingMs`) reads the offset from `setServerClock`
  (`ServerClockOffset`, fresh for `RingWire.SERVER_CLOCK_MAX_AGE_MS`, 24 h; stored with `apply`,
  as Dart says it again at every park), else the push's send time less at most
  `RingWire.DELIVERY_CAP_MS` (3 s) of delivery, as "The ring" above says.
- **`reportBound` during a ring** (the agent opened the app by its icon and the attach answered it,
  N5) marks the call answered and active without an answer post.
- **The full-screen intent opens `RingActivity`**, not `MainActivity` with an extra, so the lock
  screen never starts Flutter (above).

**Dart's side** (`lib/core/ring/`, the station controller; WP4):

- **Registration** (`ring_registration.dart`): `PUT /push-devices/:deviceId` (the station device
  id) once the gate is ready, on `token` and on a return to the app, reading `checklist` on every
  return (leaving the app reads it synchronously, so it must be current). The PUT is skipped on a
  return within 6 h of the last one when the token, the app build and the opt-in are unchanged
  (`registerFreshFor`); another agent, sign-out, or a status saying the server holds no live
  registration sends it again. The station's status read on a return from `away_ring`
  (`readStatus`) reuses the status the return's own register asked for, in flight or answered,
  and reads it only when none was asked. `getToken`, `checklist` and the device id are read in
  parallel. Opt-in is `PATCH` (the Me card only); sign-out sends `DELETE` through the gate's
  `pushDeviceTeardownProvider`, before Firebase signs out. Android only (`ringPlatformProvider`); iOS
  registers nothing (IQ64) and reads the status for the card's note.
- **Leaving the app** asks `away_ring` when `ringAvailable` (no `ringBlockerOf`), else
  `device_away`; a 409 away-ring refusal asks `device_away` at once; either way, with ringing on
  for this phone, the paused notification and the away card say why it won't ring. A pause queued
  in wrap-up queues `away_ring`. Once `away_ring` applies with nothing on the line, the station
  socket is parked, the on-duty service stops and `showAwayNotification(true, since, session_id)`;
  the station's own "You're paused" notification is not shown for it.
- **Coming back** from a parked `away_ring` asks `peekStopRinging` first ("Stop ringing", above),
  else reopens the socket (`showAwayNotification(false)`); a tap for another session is cleared.
  A ring answered meanwhile (`holdForRingAnswer`) wins: the return and "Stop ringing" leave the
  parked socket to the accept's URL (`resumeForRing`).
  "Stop ringing" clears the tap once `device_away` applied (or once the station's frames say the
  agent is paused, after an attach without `caps=inbound`). Parking for `away_ring` hands native
  the server clock offset measured on the socket (`setServerClock`), when a pong has measured it. IQ50's 30 s return waits for the
  reopened socket's `ready`, and reads the absence from the return's `since`. The ring-off banner
  needs a concrete reason (`ringOffReasonOnReturn`): `takeRingOff` for this absence
  (`ringOffEndsAbsence`), two `ringEnded` misses while away, the device status read then, or 4 h
  away.
- **Answering** (`ring_answer_coordinator.dart`): `ringAnswered`, or `pendingAnswer` once the gate
  is ready after a cold start, deduped by call id; `…/ring/accept`, one retry on a failure that
  says nothing about the call, then "This call stopped ringing or someone else took it." and
  `reportEnded(accept_failed)`. `StationController.resumeForRing` reopens a parked station on the
  accept's URL (no second mint), or opens one from the accept alone on a cold start
  (`HostedSession.ring`), which a rehydrating join (`take_over: false`) fills in once the call has
  left the station. `reportBound` when the push offer connects, `reportEnded(ended)` when it ends,
  `cancelled` when it leaves before binding; `holdOverLockScreen(true)` while it is on the station,
  `false` once it leaves (its outcome saved). A push offer does not chime, and the offer backstop
  keeps it until 10 s past `accepted_at` + the accept grace (`inboundOfferStaleAt`). On a cold start
  with no pending answer, the coordinator reads a "Stop ringing" (`peekStopRinging`) and pauses that
  session (`StationController.stopRingingWithoutStation`, which clears it once `device_away`
  applied); a tap with no session is cleared.
- `ringEnded` `expired` or `accept_lapsed` posts `showMissedRing`, except for a call the agent
  answered.

## iOS: the design (Mode B)

Not built (IQ64): the app has never compiled for iOS, and Swift that has never been compiled would
be the first thing to break it. The server already has the APNs VoIP sender (`PUSH_APNS_*`,
[`seams.md`](seams.md) §3.6) and the contract carries `platform: 'ios'` and `voip_token`; the app
registers nothing on iOS (`ringPlatformProvider`) and the card says ringing is not available on the
phone. When iOS compiles, the design is:

- **PushKit** `.voIP` registration; the VoIP token goes in `PUT /push-devices/:deviceId`
  (`platform: 'ios'`, `voip_token`).
- **`reportNewIncomingCall` inside the push handler, every time.** iOS ends an app that receives a
  VoIP push without reporting a call to CallKit, so even a ring whose offer is already gone is
  reported, then ended at once (`.answeredElsewhere`). The server sends iOS `ring` and `test_ring`
  only.
- **CallKit incoming call.** `CallKitController` (in `agent_audio`, today the outgoing-call side of
  campaign and soft-phone calls) gains the incoming answer and end actions, carried over the same
  `magick_agency/ring` channel: Answer posts `…/ring/answering` and hands the call to Dart for
  `…/ring/accept` and the station, as on Android; End before accept posts the decline.
- **Capabilities:** the `voip` background mode beside today's `audio`, and the `aps-environment`
  entitlement. `PUSH_APNS_ENV` on the server must match the build: `sandbox` for a debug build's
  tokens, `production` for TestFlight and the App Store (a mismatch is refused `BadDeviceToken` and
  revokes the device).
- **No `ring_cancel` or `ring_off` over VoIP** (every VoIP push must be a call): the APNs sender
  answers them `ok` unsent. The app checks the call instead (`GET /inbound/calls/:id`) when CallKit
  answers or the app opens, and re-reads the device status on every open.
- **Blocked on** the first iOS compile, an Apple developer account and an APNs auth key.

## Floor assist: Need help, a supervisor's messages, break limits

The agent's half of the Live floor's Phase 3 (decisions LF4–LF6, LF11–LF20 for the server, the
app's LF34–LF39). Need help is behind the client-exposed flag `agency_floor_assist_enabled`, read as
`FeatureFlags.floorAssistEnabled` through `stationNeedHelpProvider`
(`lib/features/station/station_providers.dart`); off, and while the flag map loads or failed, no
control shows. A supervisor's message is shown whenever one arrives (the server sends one only while
the flag is on). Break limits are not behind it.

- **The capability.** The station declares `caps=inbound,floor_assist` on every connect; while
  an attach must not answer a ring (N5, `declareInbound` off) it declares `floor_assist` alone
  (`StationSocket.capabilities`). Without it the server sends a phone none of the three frames,
  leaves `ready.help` out and refuses a supervisor's message `409 agent_not_live` (LF16, LF34).
- **Need help** (the top bar's `NeedHelpButton`, `lib/features/station/parts/top_bar.dart`; how it
  ended under the band, `NeedHelpCard`, `parts/need_help.dart`; core
  `lib/core/station/floor_assist.dart`). On every working screen (AS5, BE-9; on a call and in
  wrap-up only once an older server refused a raise elsewhere, `help_not_on_call`), "Need help" raises it (`POST /proxy/agency/sessions/:id/help`); open, the button turns solid
  red and reads "Help asked · 0:42", and pressing it again cancels (`DELETE`). It has its own
  stage, never the station's busy state, so asking for help never holds up hanging up or saving the
  outcome. A request raised in wrap-up stays open after the outcome is saved (the server's rule): the
  button shows it, and cancels it, on the waiting screen too (LF35).
  - **On the soft phone** (LF39): beside Return to campaign on the station switched to the soft
    phone, and beside Close soft phone on the Phone tab, with its notice or refusal under the
    header (`softphone_panel.dart`), the same controls and states as on the station. A soft-phone
    session has no campaign view (`stationViewProvider` is null for it), so the request and its
    actions are read from the hosted session's own seam, `sessionHelpProvider` and
    `sessionHelpActionsProvider` (`station_view.dart`; the core publishes `StationHost.help` for
    either kind of session, as it does the messages); on the Phone tab the soft phone says whether a
    call is on screen and whether the socket is open (`NeedHelpButton.phoneTab`). The server takes a
    raise on a soft-phone session in any state (AS5); were an older one to refuse one off a call
    (`help_not_on_call`), the button is then offered with a call on screen only, as on the station.
  - **Which request.** One at a time, identified by its `raised_at`. It is open from the raise's
    answer, or `ready.help` after a reconnect or a relaunch, until the `help_cleared` that names that
    same instant, or the cancel's answer. A frame about another request never touches the one shown.
    A `ready` with no `help` clears the one shown, with nothing said (the frame that ended it was
    missed). The frames can beat the raise's own reply: while it is in flight, `help_answered` is
    kept and `help_cleared` leaves its notice at once, for a request stamped no earlier than a
    minute before the press on the server-aligned clock (`FloorAssistState.inFlightSlack`): an
    older request the raise itself expired (one never shown here, say after a relaunch, at least
    15 minutes old), whose `help_cleared {expired}` the server sends ahead of the reply, is not the
    raise's and says nothing. A reply naming a request already ended
    (its `help_cleared` or the cancel's answer) opens nothing, so a slow reply never re-opens it.
    A `help_cleared` with nothing shown and no raise in flight is remembered the same way, with
    nothing said, and a `ready.help` naming a request already ended is stale and opens nothing: the
    server does not remember which requests it cleared for a socket, so the app does.
  - **How it ended** (LF35): `help_answered` says who and how; the `help_cleared {answered}` that
    follows ends it and leaves a notice: "Anitha N is listening to your call." or "Anitha N answered
    with a message.", "Your supervisor …" when the server sends no name, "A supervisor answered your
    request for help." when the `help_answered` was missed. `expired`: "No supervisor answered within
    15 minutes. Ask again if you still need help.", in the warning tone, the minutes from the
    contract's `AGENCY_HELP_EXPIRY_MS` (`agencyHelpExpiryMs` in `agency_wire`, pinned to
    `literals.json`'s `help_expiry_ms`). `cancelled` (the agent's own) and `session_ended` say
    nothing. A notice stays until dismissed or the next raise.
  - **A cancel that lost the race** (LF35): a supervisor's listen or message can answer the request
    while the agent's cancel is on its way; the server's cancel then finds nothing open and answers
    `help: null`, and `help_answered` and `help_cleared {answered}` can land before or after that
    reply. In every order the agent is told who answered, as above, never only that it was
    cancelled (the app says nothing on a cancel, as the console does not after an answer): an answer
    held when the reply lands becomes the notice, and a `help_answered` or `help_cleared {answered}`
    for the request the cancel ended, arriving after the reply, says it too.
  - **Screen readers.** Only "Help requested" is a live region, said once as the request opens; the
    ticking "asked 0:42 ago" is outside it (inside, it would be said every second over the
    customer). Cancel is a button that acts, and while cancelling reads "Cancelling your request for
    help", disabled.
  - **Refusals** (LF37), in the card, never the station's action error line: `403
    floor_assist_disabled` ("Need help is turned off for your workspace…"), `409 help_not_on_call`
    ("You can ask for help during a call, or while you finish one."), `409 session_ended`, a 404 or
    400 in the server's sentence, a 5xx or a body with no sentence ("didn't go through. Try again."),
    no network ("didn't reach the server. Check your connection…"; a retried raise is idempotent on
    the server), a 401 reported to the app gate as every station request's is. A refused cancel keeps
    the request open, except `floor_assist_disabled` and `session_ended`, after which nothing the agent
    can act on is open.
- **A supervisor's message** (`lib/features/station/supervisor_message_banner.dart`, LF36): the
  shell shows it at the top of every tab, over a call too, never as a dialog: plain text as sent
  (never markup or a link), "Anitha N · 10:05" ("Your supervisor" with no name), on this device's
  clock. Several queue, oldest first: the banner shows one, its own Dismiss, and a "Show 2 more
  messages" button (48 dp) that opens it to every queued message, oldest first, each with its
  sender, time, text and Dismiss, beside "Dismiss all"; the same button then reads "Show less"
  (LF36's addendum: testers did not find the next message behind Dismiss). A message arriving while
  the list is open joins it and the list scrolls to it (animated, at once with reduced motion; not
  while the agent's finger is on the list; no focus moves). The list closes by itself once one is
  left, and when a call arrives (`callArrivalProvider`: a campaign call coming, an inbound call
  offered, either connecting, a soft-phone call connecting; never wrap-up or an owed outcome),
  which dismisses nothing. Each id is shown once (a resent frame is ignored), at most 20 are held,
  and leaving the station forgets them. Manas decided the review on 2026-11-26 (LF36): no replies
  from the agent.
  - **Dismiss all and Undo.** Dismiss all takes the messages off the banner at once and leaves
    "3 messages dismissed" with a 48 dp Undo in its place for 6 seconds (12 with a screen reader
    on), said once, politely ("3 messages dismissed. Press Undo to bring them back.", below). The banner
    holds the dismissal itself and calls the seam's dismiss for each id only when the window ends,
    so the controller is unchanged and the shell keeps the banner (the queue is not empty yet).
    Undo brings them back where they were, oldest first, the list open as it was when Dismiss all
    was pressed (shut if a call arrived in the window), with nothing announced or vibrated again
    (they never left the queue). A message arriving in the window shows, with Undo under it while
    there is room for both (not with the keyboard up: the one row is the new message's), and Undo
    puts the others back before it. A second Dismiss all sends the first at once, and the banner
    going while the messages are still queued (the shell leaving) sends one still pending. The
    station closing sends nothing: its queue empties first, and the banner lets the pending ids go
    with it. The 20-message cap is the controller's: one dropped in the window is simply not
    brought back.
  - **Room.** The shell gives the banner its body's height (the keyboard and the tab bar already
    off it), and the banner, shut or open, takes at most about a third of what is left under the
    status bar, never less than one message beside its 48 dp Dismiss (64 dp); its text and list
    scroll inside, so the tab under it keeps the rest and nothing overflows. While the on-screen
    keyboard is up it takes only that one row, on any phone: a third of the room over the keyboard
    left a note being typed on a 360×640 phone 52 to 58 dp, its label and, at 200% text, the line
    being typed out of view, and a refusal over the station's actions 7 to 12 dp. With no room for
    the open list the banner shows the first message and says how to get the room (LF36, decided
    2026-11-26): with the keyboard up, and room for the list once it is down (counted as the room
    now, the keyboard's height back, less what a tab bar may take: 80 dp and the navigation bar's
    inset, so never more than the shell will give), a 48 dp "See all 3" beside its Dismiss, inside
    the one row (labelled "Hide the keyboard to see all 3 messages"), which takes focus off the
    field being typed in and hides the keyboard, then opens the list once the keyboard is down
    (asked to see all, the list opens; pressed from a hardware keyboard, focus goes to the list's
    button; with no room for it by then, turned on its side since, the wish goes, and nothing
    opens later unasked). The button takes at most half of what the row leaves beside the icon and
    the Dismiss, so the message keeps at least as much; where "See all 3" does not fit whole there
    it reads "All 3", and narrower still it is its icon alone, its label the whole sentence every
    way (measured with the app's fonts, 3 and 20 messages: its words at 100% on 320 to 411 dp, but
    "All 20" on 320 dp, and at 150% on 411 dp; "All 3" or "All 20" at 150% on 320 and 360 dp and at
    200%, but the icon alone with 20 on 320 dp; the first cut's ellipsis cut it short from 130% on
    320 dp and at 200% on 360 dp, and left the message 116 dp). On a phone on
    its side, keyboard up or down, the third is too small for the list (144 dp) even with the
    keyboard gone: "Turn your phone upright to see all 3 messages" after its time, words and not a
    button (the first cut offered See all there, which hid the keyboard and opened nothing, then
    opened the list unasked once the phone was upright); in a short window standing up (split
    screen), "· 2 more messages". The list opens again once there is room, if it was open and no
    call arrived since. The first cut sized it from the whole window, so with the keyboard up the
    list could leave the tab nothing.
  - **Screen readers and focus.** Each message is said once as it arrives ("Message from
    Anitha N: …", polite), sender and text together, and Dismiss all's line once as it is pressed.
    On iOS they are announcements (`SemanticsService.sendAnnouncement`, where
    `MediaQuery.supportsAnnounceOf` is true). Android takes no announcements: its embedding always
    reports `supportsAnnounce` false, so until 2026-11-26 TalkBack heard neither a message arriving
    nor that Undo was there (a screen reader's press moves no input focus to it). There the banner
    has a one-pixel live region of its own, out of sight, as `PhaseAnnouncer` and the soft phone's
    announcer do: its words are only ever what is to be said (the newest arrivals, or Dismiss all's
    line), and it is a new node for each, so TalkBack reads each once and nothing else (a
    dismissal, opening or closing the list, Undo, the keyboard moving) changes it. The banner
    itself is not a live region: one would say a message twice as it arrives and again on a second
    message, a dismissal or opening the list, where nothing new arrived. The tests hear both ways
    (`supportsAnnounce` true and false), the live region by the embedding's rule (a live region
    whose words are new to its node is read). "Show 2 more messages" and "Show less" are one button, which keeps
    focus as it opens and closes the list and says whether the list is open (expanded). Each
    Dismiss says whose message it takes away ("Dismiss the message from Anitha N"). Nothing takes
    focus on arrival; only when one of its controls had focus and went (its message dismissed, the
    list closed by itself) does focus move: to the next message's Dismiss, else the one before,
    else the button, else Undo. The list closed by a call moves focus in it to the button (or keeps
    it on the first message's Dismiss), never to another message's Dismiss; Dismiss all moves it to
    Undo, and Undo to the button. A banner mounted afresh while an earlier one's Dismiss all is
    still on its way to the seam would show and say those messages once more; the shell keeps one
    banner mounted while the queue is not empty, so it does not arise.
  - Messages are one-way (LF5): once a message answers Need help, the request has ended and Need
    help can be pressed again, on the station and on the Phone tab. A soft-phone session gets them
    too: the core publishes them beside the shell's signals (`StationHost.messages`,
    `supervisorMessagesProvider`), not in the campaign view.
  - **One vibration, never a sound** (LF39): the phone vibrates once (`HapticFeedback.vibrate`)
    when a new message arrives, on a call too (a tone could be heard by the customer; a vibration
    cannot), only while Me → Vibration (also ⋮ More → Sound) is on. Once per message id, at
    arrival, in the core where the id is first queued (`StationController._messageArrived`), not in
    the banner: never again for the same id (a resent frame), nor when Dismiss brings the next one
    up; messages arriving within 2 seconds of the one before are one burst and vibrate once
    (`StationController.messageBuzzQuiet`). The preference and the vibration are the core's seams
    `stationHapticsProvider` and `stationVibrateProvider` (`station_deps.dart`).
  - **The Vibration switch** ("A buzz when a call arrives, when it connects and when your
    supervisor sends a message"; on the station "Feel a call come and connect, and a message from
    your supervisor.") gates exactly those three: the message's vibration above, and the station's
    buzz when a call arrives (`reserved`) and when it connects (`on_call`, `station_screen.dart`
    `_onPhase`), each reading the preference at that moment. The short buzz of a refused Save
    (What happened? and an inbound call's outcome) is the form's feedback, not an alert, and does
    not follow it.
- **Telemetry** (LF39; `lib/core/telemetry/floor_assist_telemetry.dart`), the same names,
  properties and rules as the console's, closed values, counts and booleans only (never a
  message's text, a name, a number or who answered):
  - `agency_help_raised` (`surface`: `station`, `inbound` or `softphone`, where the agent pressed
    it; `on_call`; both as at the press) on the first raise answer (the `POST …/help` reply with a
    request) naming a `raised_at` this phone has not reported, whether or not the request is still
    on screen when it lands (the frames may have ended it, or a `ready.help` shown it, first). A
    `ready.help` or a frame never sends it.
  - The end events count a `help_answered` or `help_cleared` only for a request **in scope** when
    it lands: the one on screen, the one a raise in flight is opening (stamped no earlier than 60 s
    before the press, on the server-aligned clock; a raise whose reply failed is no longer in
    flight), or one the agent pressed Cancel for this session (from the press, not the cancel's
    reply; every such request, so an earlier one's late `help_cleared {cancelled}` still counts). A
    request a reconnect's `ready` said is over is remembered as ended. Either way an older
    request's `help_cleared {expired}`, which the server sends ahead of a new raise's reply, is
    never taken for the new one (nor shown as its expiry).
  - `agency_help_answered` (`how`: `listen` or `message` from the frame; `wait_bucket`) on
    `help_answered`, a cancel that lost the race to the answer included; on `help_cleared
    {answered}` only when no `help_answered` was seen for it (`how: unknown`).
    `agency_help_expired` on `help_cleared {expired}`, `agency_help_cancelled` (`wait_bucket`) on
    `help_cleared {cancelled}` (the cancel won), on either side of the cancel's reply. At most one
    end event per request; `session_ended` sends none.
  - `agency_help_refused` (`action`: `raise` or `cancel`; `code`: `floor_assist_disabled`,
    `help_not_on_call`, `session_ended`, `not_found`, `network` or `other`), once per refusal; a 2xx
    reply the app cannot read is `other` too (the screen treats it as before), and no sign-in token
    offline is `network`.
  - `agency_supervisor_message_shown` (`on_call`) once per message id.
  - `on_call`: on a campaign or inbound call or in its wrap-up; on the soft phone only while its
    call is connected or owes its outcome (dialling and ringing are not on a call).
    `wait_bucket`: the time from the request's `raised_at` to the moment this phone learnt it
    ended, on the server-aligned clock, in `agency_floor_intervention`'s buckets (`under_60`,
    `1_5m`, `5_15m`, `over_15m`).
  - Each raised and end event is sent at most once per `raised_at` in the process, across
    reconnects and a repeated raise answered with the same request.
- **Break countdown** (LF38): on a break whose reason has `limit_minutes` (the bootstrap's
  `break_reasons`, found by the break's code as its label is), On break counts from the
  `agent_state` frame's `since`: "4:18 / 15:00", a bar, "10:42 left of your 15 minutes." (rounded up,
  as every countdown here, so "0:00 left" never shows); at the limit the screen turns red-orange,
  Break over (08): "Break time is over", "You are 2:05 late. Start calls now.", "Your break was 15
  minutes. Your supervisor can see this." A reason with no limit shows only the time used and, after
  30 minutes, "You have been on break for 30 minutes.". None on a reason with no limit, and never on a
  reserved code (the app's own pauses, the soft phone), whatever a catalog says
  (`StationViewMapper.breakLimitMinutes`). A limit edited mid-shift reaches the agent at their next
  join (the server's rule).
Tests: `test/core/station/station_floor_assist_test.dart`,
`test/core/station/station_floor_assist_events_test.dart` (the Phone tab's help state, the
vibration, the events), `test/features/station/station_floor_assist_test.dart`,
`test/features/softphone/softphone_need_help_test.dart`, `test/app/supervisor_message_banner_test.dart`,
and the wire package's `station_test.dart`, `session_test.dart`, `platform_test.dart`. Not run on a
phone (below).

## Inside the app

```
lib/
  app/        router (gate-driven redirects), tabbed shell, theme (colours generated from the web
              palettes into theme/palettes.g.dart, theming.md §7)
  core/
    api/        ApiClient: bearer, scope headers, X-Client, request ids, typed errors
    auth/       the app gate: client-config → Firebase user → session → accounts → ready
    session/    account choice, local preferences, the read of /client-config, the code step kept
                for ten minutes
    station/    reducer (a port of the console's), server clock, socket, controller, view mapper;
                the hosted session (campaign or soft phone) and the soft phone's close; the
                inbound call held beside a campaign call; CallAutosave (notes of a soft-phone or
                inbound call)
    softphone/  the soft phone's API client, controller, call rules and its UI seam
    inbound/    the inbound call's API client (typed refusals), its rules (newerInboundCall) and copy
    audio/      orchestration of packages/agent_audio by phase
    lifecycle/  foreground rules (device_away), wake lock, local notifications
  features/   auth, join, accounts, campaigns, preflight, station, softphone (the Phone tab and
              the panel), performance, calls (My calls: one list of every call type), missed
              (the Missed list, opened from My calls' To follow up), settings
packages/
  agency_wire/  hand-written Dart types for the API and station frames
  agent_audio/  the native voice engine (Kotlin, Swift), the soft phone's ringback, the chime (inbound, get-ready)
```

- **The station seam.** `lib/core/station/station_view.dart` is the only thing the station
  screens read (`StationView`, `StationActions`, `StationLauncher`); the core derives the view with
  memoisation so an unchanged slice keeps its identity and widgets `select` narrowly.
  `station_signals.dart` gives the router and the shell their facts (on duty, call active, on a
  break, campaign, the session's kind, an owed soft-phone outcome, a campaign on the soft phone,
  and where the session's screen is). The soft phone has its own seam,
  `lib/core/softphone/softphone_view.dart`.
- **The app gate** (`lib/core/auth/app_gate.dart`) decides every top-level screen. An expired
  sign-in (a 401 anywhere) signs out, but never during a call or wrap-up, or while a soft-phone
  call is live or owes its outcome: it waits for them to end, and leaves the station before
  signing out. A sign-out held for a call the app never saw
  (an unannounced dial the leave was refused for) looks again every 15 s, and a 401 during the
  hold still signs out, with its notice, once nothing is live. The notice says why: "You have
  been signed out. Please sign in again." for a sign-in the server ended (`session_revoked`: Sign
  out of all devices, or a removal), else "Your sign-in has expired. Please sign in again."
  (docs/security.md SEC145). A person who signs in with a mobile number is told "Your sign-in has
  ended. Please sign in again with a new code." in both cases, on the screen that asks for the number,
  not on the email page ("Mobile number sign-in" below). Being offline never signs out:
  start-up shows the splash's offline notice and retries.
- **Leaving with no network**: Leave is always offered. When the server cannot be reached and no
  call is live, the station closes on this phone anyway and the agent is told plainly; the socket
  is gone, so the server's silence grace takes the agent off duty and the session is reaped or
  picked up again as for any lost phone. With a call live, the station stays.
- **Notes** save as the agent types (2 s debounce, a replace on the server). Unsent text is kept
  in the keystore until the server has it; the last saved text is kept too (until the 24 h
  sweep), so a call that comes back on screen (a `released` with no disposition owed, then its
  `wrapup`; or a restart rejoined into `active_wrapup`) shows what the server holds, never an
  empty field whose next keystroke would wipe it. Before a wrap-up redial the pending save is
  sent and waited for (2 s bound).
- **Routing** (`lib/app/router.dart`): one redirect, the gate's first and then, once ready, the
  station's (`stationRedirect`, the tab rule above). It sends the agent to the session's screen
  (`StationSignals.home`: the campaign's station, or `/phone` for a soft-phone session) while a
  call is active, a soft-phone outcome is owed, or a campaign station holds; the pre-flight
  exception applies to a campaign only. `/phone` goes home when the Phone tab is hidden. The
  redirect re-runs whenever the gate, the station signals or the soft phone's availability
  change, so it holds on every route and is a state, not a transition.
- **Per-workspace data** (the campaign list, email preferences, My calls, My performance, the soft
  phone's bootstrap, drafts and recent calls) is
  keyed by `agentWorkspaceProvider` (`user:tenant:account`): another account or another agent on
  the same phone starts empty, never from the previous one's data.
- **Logs** stay on the phone (a 2,000-line ring the Me tab copies for support). Phone numbers in
  the usual written forms and email addresses are masked in messages and in every field value;
  invite tokens are cut from request paths.
- **Telemetry** (`lib/core/telemetry/`) goes to PostHog when the build has `POSTHOG_KEY`, so a
  tester's failure can be read without their logs. Nothing leaves without a key.
  - Every warning and error the log keeps is sent, masked the same way: one logged with an
    exception as a PostHog exception (its real type, its stack, its text masked), the rest as
    `agency_app_warning` / `agency_app_error` with the line's tag, message and fields. Each message
    is capped at 5 a minute and all of them at 60, and the next line admitted says how many were
    dropped. Info and debug lines stay on the phone.
  - Call events, named and shaped as the console's where it has them, so one dashboard reads both:
    `agency_attempt_bridged` and `agency_attempt_released` for campaign calls,
    `agency_softphone_call_placed` / `_refused` (as the console's), `_bridged`, `_ended` and
    `agency_softphone_dial_failed` for the soft phone. Need help and a supervisor's messages send
    the console's floor assist events ("Floor assist" above). Each call's end carries what the phone saw of
    its audio: A-law frames received, JSON `pcm16` frames received (on the app's `alaw8` socket,
    the sign of a server that ignored the format: the caller is heard as noise), microphone frames
    sent and refused by a closed socket.
  - Who: the user's server id; the tenant and account ids and names and PostHog groups, as the
    console tags them; `product: agency`, `client: mobile`, `environment` (the flavour) and
    `api_host` on every event. Never a person's name, email or a phone number. Sign-out starts a
    new anonymous identity.
  - Native exceptions (the Kotlin and Swift engine) are captured by the SDK. Its Dart error hooks
    stay off: `main.dart`'s handlers log the error and the log sends it masked. No session replay,
    surveys or feature flags. The SDK starts from Dart (`AUTO_INIT` off in the manifest and
    `Info.plist`) and never holds the launch screen.
- **Audio** (`packages/agent_audio`):
  - The engine is pre-warmed when the station opens and at `available`.
  - The microphone is armed at `reserved` (with CallKit `startCall` on iOS).
  - Uplink starts at `bridged`.
  - It stops at `released`.
  - Capture uses the platform's voice processing (echo cancellation).
  - Playout goes through an adaptive jitter buffer, specified by the Dart model and ported to Kotlin and Swift, checked by a shared replay trace.
  - Audio never moves to the loudspeaker on its own, and a route chosen during a call lasts for that call only.
  - One plugin instance serves the station, the soft phone and the pre-flight loopback.
  - Ringback for a soft-phone call is made in the engine (`AgentAudio.setRingback`, M5): the
    console's tone (400 + 450 Hz, 0.4 / 0.2 / 0.4 / 2.0 s, peak 0.12 of full scale), mixed into
    each 20 ms playout frame after the jitter buffer, so any early media is still heard. A Dart
    reference and shared golden vectors pin the Kotlin and Swift copies
    (`packages/agent_audio/README.md`, "Ringback").
  - The inbound chime is made the same way (`AgentAudio.playChime`, the console's `inbound_ring`
    cue), once per offer ("Inbound calls" above; `packages/agent_audio/README.md`, "Inbound
    chime"), and once per campaign attempt on `reserved` as its get-ready tone (AS23).
  - The same ringback plays while the agent's own power dial rings with no call yet (AS25,
    docs/agent-station.md): on Android a playout-only `AudioTrack` (`RingbackPlayer.kt`, no
    microphone, no uplink), stopped before a call's microphone is armed; on iPhone the request is
    kept until a call's engine starts, so nothing rings while waiting (not built).
- **Pre-flight**:
  - Checks the microphone permission, a loopback sound check ("Say hello"), the audio route, the network (round trip and measured upload), the battery and Android battery optimisation.
  - Only the microphone and the network block "Go on duty"; the rest is advice.
  - Grading lives in pure functions (`preflight_checks.dart`), separate from the measurements (`device_preflight_checks.dart`).
- **Wire types.** `agency_wire` is written by hand against `packages/contracts`. Drift is caught from both sides:
  - `packages/contracts/fixtures/agent/*.json` samples are type-checked against the TS contract (`agent-fixtures.test.ts`) and decoded by the Dart tests.
  - `tooling/contracts-literals.mjs` regenerates `literals.json`, the literal unions the app switches on (96: the soft phone's, customer history's, inbound calls' and floor assist's included, with `station_capabilities`, and one number, `help_expiry_ms`). `--check` fails when it is stale, and so does `pnpm test` in contracts.
  - The same script writes `labels.json`, the contract's label maps the app shows word for word (`ATTEMPT_STATE_LABELS`, `ATTEMPT_OUTCOME_LABELS`); `attempt_copy_test.dart` holds the call list's labels to it, so the app cannot say "Dialing" while the console says "Dialling".
  - Every Dart enum has an `unknown` member, and the raw wire string is kept beside it, so a newer server never crashes an older app.
  - Customer history's types are `customer_history.dart` (the number rule's port is `customer_search_number.dart`); the review round of 2026-11-06 added three shapes, each decoded from the shared fixture: `CustomerHistoryOpenOverride.followUpAt` (`follow_up_at`, nullable), `CustomerHistorySummary.contactsTruncated` (`contacts_truncated`, false when absent) and `CustomerSearchOptionsResponse` (`default_country_code`, the options read). Not yet run ("Not verified yet"). Call log P6 (2026-11-22) added `CustomerTimelineInboundCall` with `CustomerTimelineFollowUp` (`kind: inbound_call`; its `call_page` is not decoded, the app opens none), `CustomerHistoryInboundTotals` (`totals.inbound`, null from an older server), and `inbound` in `CustomerTimelineChannel`; `dart test` and `flutter test` ran on them.
  - My calls' types are `my_calls.dart`; 2026-12-21 added `MyCallRow.canPlay` (`can_play`, false when absent), `MyCallsPage.contact` (`MyCallsContact`), `MyCallsPage.outcomeFilter` (`MyCallsOutcomeFilter`, decoded but not used: the app has no outcome filter) and `MyCallsQuery.contactId`, each decoded from the shared fixture (`my_calls_customer` in `fixtures/agent/reads.json`).

## Mobile number sign-in

An agent with no email address signs in with a mobile number and a code sent by SMS. The rulings and
the wire are [`mobile-number-sign-in.md`](mobile-number-sign-in.md); this is the app's half.

- **The option.** The sign-in screen shows "Sign in with mobile number" only when `/client-config`
  says it is on with at least one country (MN9). While a screen that needs the answer is open, a
  failed read is tried again after 3, 6, 12 and then every 30 s, so the option appears by itself on a
  slow network. The number screen and an invitation to a number say so in words when the switch is
  off or the network is down.
- **The steps** (`lib/features/auth/phone_steps.dart`, one widget for the sign-in screen and the
  invitation). The number goes through `parseSignInNumber`, the domain's rule in Dart, held to
  `sign-in-numbers.json`. An invitation shows the invited number's ending and refuses another ending
  before a code is asked for (MN5). Somebody already signed in with a number of that ending is
  offered "Accept invitation" at once, with no code, and "Use a different number"; when the server
  does not take that sign-in (401 `session_too_old`, or 409 `phone_required`: another number with the
  same ending) the number is asked for, with the reason. The code step fills itself in from the SMS
  where the phone can, sends at the sixth digit, and offers "Send again" after 30 s.
- **Firebase** is behind `AuthService.verifyPhone` (a stream: the code was sent, or Android proved
  the number by itself) and `signInWithPhone`. Every refusal has its own words in `auth_copy.dart`,
  the console's (`phoneAuthErrors.ts`) but for what only one of them can say.
  A send with no answer is given up with "This is taking too long".
- **Leaving the app to read the SMS.** The number and Firebase's verification id are kept in the
  app's preferences for ten minutes, so an app that Android stopped in between opens on the code step again.
  They go on sign-in, on a claim and on sign-out. The code itself is never kept.
- **After the code** the gate picks the screen: the accounts, "You have an invitation" (Accept / Not
  now, MN6), "Your invitation has expired", "Your access is paused" (MN12), or "This number is not
  invited". "Check again" uses the same sign-in and sends no new SMS. If the server cannot be
  reached after a code was accepted, the splash keeps trying; the agent does not need a new code.
- **When the sign-in is over** (a 401 from "Check again", Accept, start-up or anything else, or
  Firebase dropping the person) the app opens the number screen with "Your sign-in has ended. Please
  sign in again with a new code." This is the usual way back for a paused agent: turning the seat on
  ends sign-ins older than an hour (MN18). "Back to sign in" and back still lead to email and Google.
  A sign-out of their own opens the sign-in screen as ever.
- **An invitation opened by somebody signed in.** The code is checked first, and their own session
  (the station, the push device, what is kept on the phone) goes only when it was right: a mistyped
  code costs nothing. Firebase has one person at a time, so the old session's last requests are sent
  with its own token, held for them (`IdTokenHold`). A call that goes live in that moment keeps the
  old session until it ends; then both are signed out and the link is opened again.
- **No email address.** `User.email` is null for these people (MN2). Me shows the person their own
  number in full and says no emails are sent (MN15); elsewhere a person is named by `personLabel`.
- **Telemetry** never carries the number (MN11): the person is their id, and the log masks numbers.

**Set-up in the Firebase project** (the operator's; nothing in the app's files can do it):

1. Authentication › Sign-in method: turn on **Phone**. The project needs **billing**; SMS are charged.
   Settings › SMS region policy: allow the countries of `PHONE_SIGN_IN_CALLING_CODES`.
2. Android: add the **SHA-256** (and SHA-1) of every certificate that signs a build handed out to the
   Android app of that package name: the debug key for development, the release APK's key, and Play's
   own app signing key once the app is on Play. Without it Firebase cannot check the app with Play
   Integrity and falls back to a web check in the browser, or refuses ("app-not-authorized").
3. iOS: in the Apple developer account give the app id **Push Notifications**, add the capability in
   Xcode (it writes the `aps-environment` entitlement, which is left out of the repo: signing fails
   for a team without it), and upload the **APNs auth key** under Project settings › Cloud Messaging.
   Firebase proves the app with a silent push; the `remote-notification` background mode is in
   `Info.plist`. Without a push it falls back to a web check, which returns through a URL scheme.
   So phone sign-in on iOS needs **`GOOGLE_IOS_CLIENT_ID`** in the env file (it is empty in the
   committed ones) and its reversed form in `Info.plist` (`CFBundleURLTypes`), both of the **same
   Firebase project** as the other `FIREBASE_*` keys. Firebase looks for the scheme before it sends
   anything and stops the app when it is not there. A build with no client id therefore never asks
   Firebase and does not offer the option (`Env.canPhoneSignIn`). The app cannot see a client id that
   does not match `Info.plist`: that one still stops the app at "Send code", so check the pair.
4. Test without an SMS: Authentication › Sign-in method › Phone › *Phone numbers for testing*.
5. `PHONE_SIGN_IN_ENABLED` on the server, last.

**App Check** (`firebase_app_check` 0.4.9, on the pinned Firebase line; no other version moved) is in
the app and **off**: a build turns it on with `"APP_CHECK": "true"` in its env file. Before that,
register the apps under App Check (Play Integrity for Android; DeviceCheck for iOS, with its own key).
Play Integrity by default vouches only for an app installed from the Play Store, so the staging APK
gets no token: do not enforce App Check on the project it uses. A build that
cannot start it logs that and goes on. A debug build gets no Play Integrity token, so keep it off in
development. Enforce it for Authentication only when **every** client in use sends a token, the web
console and older APKs included: enforcement stops email and Google sign-in on the others too.

## Performance and UX rules the code keeps

- No per-frame JSON or copies on the 50 fps media path. One platform message per 20 ms frame, downlink handled off the main thread. A pooled uplink on Android.
- Timers that show a ticking clock use a 1 Hz timer aligned to its start, not a frame ticker.
- Lists use `ListView.builder` with fixed-height rows. My calls is a list of cards of varying height (a missed call carries its actions) and prefetches the next page about 20 cards early; My customers debounces its number search by 400 ms.
- Stale-while-revalidate for Performance: the last result shows at once and refreshes behind it.
- 48 dp touch targets, reduced-motion respected, layouts tested at 200% text on a 360×640 phone.
- A tab label that would wrap (five tabs on a 360 dp phone leave about 72 dp each) takes its short
  name: "Performance" → "Stats", "My calls" → "Calls". Measured at the bar's own 1.3× text cap.
- Live-region announcements for station phases ("Call coming", "On call", "What happened?", "Saved").
- Copy follows the console's words wherever the console has them; on the station's screens it is the
  redesign's simple Indian English (AS15), keyed on codes, never a server sentence.

## Builds and releases

- **Toolchain:** Flutter 3.47.7, pinned in `.github/workflows/mobile.yml` (`mobile-release.yml` reads it from there).
- **CI:**
  - Contract literal drift, `flutter analyze`, the app's tests, `agency_wire` and `agent_audio` tests (Dart), on a pull request or push touching the app (prose and the release version bump aside) or the contracts.
  - The builds run only when what they compile beyond Dart changes (`ANDROID_INPUTS` and `IOS_INPUTS` in `tooling/ci-scope.mjs`: `android/` or `ios/`, a plugin's `android/` or `ios/`, the pubspecs, `pubspec.lock`, `env/`, `mobile.yml`); a Dart-only change runs none of them. `docs/operations.md`, "What CI runs".
  - On a pull request, a debug Android build, then `agent_audio`'s Kotlin unit tests (`./gradlew :agent_audio:testDebugUnitTest` from `apps/mobile/android`) and the app's own (Mode B's ring logic, `./gradlew :app:testDevDebugUnitTest`).
  - On `main`, a release build of the `staging` flavour (R8 minify and resource shrinking, debug-signed, not kept): the build the release APK uses, compiled before a release is tagged.
  - An unsigned iOS build on `main` (macOS, the costly runner), and on a manual run of the Mobile workflow.
  - Every job but iOS weekly (Monday 03:47 UTC), and every job on a manual run.
  - A signed `staging` release APK on every `mobile` release, attached to its GitHub Release ("The release APK" below).
- **Android:**
  - minSdk 28, compileSdk 37 (`permission_handler_android` requires it), targetSdk Flutter's default.
  - Flavours `dev`, `staging` and `prod` install side by side (`com.magickagency.agent[.dev|.staging]`).
  - AGP 9.1 looks for platform 37 as `android-37` while the SDK installs `android-37.0`; CI links the two.
  - Mode B: `firebase-messaging` from the Firebase BoM 34.19.0 in the app module only (the BoM `firebase_core` 4.15.2 builds against: bump them together), `androidx.core` 1.17.0 for `CallStyle`, and `USE_FULL_SCREEN_INTENT` and `MANAGE_OWN_CALLS` in the manifest. Gradle decodes the build's dart-defines (`-Pdart-defines`) and writes `API_ORIGIN` (`magick_api_origin`) and the Firebase client config (`google_app_id`, `google_api_key`, `project_id`, `gcm_defaultSenderId`) into string resources; without the Firebase ones push is unavailable (`getToken` answers `null`) and the build still works. A Play release needs the full-screen-intent declaration for a calling app (Play Console, App content).
- **iOS:**
  - Deployment target 16.0, background mode `audio`, CallKit for the system call UI.
  - Google sign-in needs the reversed iOS client id as a URL scheme. It is in `ios/Runner/Info.plist`, hard-coded for this repo's Firebase project; another project replaces it (`apps/mobile/dev-setup.md`).
  - **iOS dependency pin.** Firebase is held on the iOS SDK 12 line: `firebase_core` ^4.15.2 and `firebase_auth` ^6.7.1 (SDK 12.19.3). SDK 13 (`firebase_core` 5, `firebase_auth` 7) needs `gtm-session-fetcher` >=4, while `google_sign_in_ios` 6.3.8, the latest release (`google_sign_in` ^7.2.0), pins GoogleSignIn-iOS 9, which needs `gtm-session-fetcher` <4, so the Swift packages cannot resolve. On SDK 12 they resolve to `gtm-session-fetcher` 3.5.0 with GoogleSignIn-iOS 9.2.0. Move Firebase up again, both plugins together, when a `google_sign_in_ios` release depends on GoogleSignIn-iOS 10.1 or later: 10.0 accepts `gtm-session-fetcher` 4 but still caps `app-check` below 12, which SDK 13 needs. The app's Dart calls are the same on both lines. Android follows the same pin: Firebase BoM 34.19.0, down from the BoM 35.1.0 and `firebase_auth` 7.0.1 that ran on the first Android phone, so Android sign-in on a phone needs a fresh check. SDK 12.19.3 needs Xcode 16.3 or newer.
- **Versions:** `pubspec.yaml` `version:` belongs to release-please (component `mobile`, `release-type: dart`). Store build numbers come from CI (`--build-number`).

### The release APK

When release-please publishes a `mobile-vX.Y.Z` release, `.github/workflows/release-please.yml`
calls `.github/workflows/mobile-release.yml`, which builds a release-signed APK of the `staging`
flavour (`com.magickagency.agent.staging`, "MA Agent Staging") and attaches
`magick-agency-agent-staging-X.Y.Z.apk` and its `.sha256` to that GitHub Release (also kept as a
workflow artifact for 90 days, or less if the repository's retention setting is lower). To find
it, open the repository's Releases and pick the newest `mobile-v…` one: in this multi-component
repository the "Latest" release is often another component's. Android asks once to allow installs
from the browser or file manager it was opened from.

- **By hand:** Actions → "Mobile release APK" → Run workflow, with the tag, builds an existing
  release or rebuilds one (its APK is replaced). If the job fails inside a release-please run, use
  "Re-run failed jobs" (it keeps that run's outputs) or run it by hand: "Re-run all jobs" re-runs
  release-please, which releases nothing the second time, so the APK job is skipped.
- **Version:** `versionName` is the tag's version; `versionCode` is `major × 1 000 000 + minor ×
  1 000 + patch` (0.12.0 is 12000), so it rises with every release and each APK installs over the
  one before; a rebuild of a tag keeps its code. The `+N` release-please keeps in `pubspec.yaml` is
  not used. Keep this scheme for any later staging or production build: a build numbered by the
  `+N` (14, 15, …) could not be installed over these. The job refuses a tag whose `pubspec.yaml`
  version differs, and a version the scheme cannot hold (major above 2099, minor or patch above 999).
- **SDK:** the Flutter version is read from `FLUTTER_VERSION` in `mobile.yml` at the tag, so there is
  one pin and an older tag builds with the SDK it was tested on.
- **Config:** the committed `env/staging.json` holds placeholders, so the build reads the Actions
  **variable** `MOBILE_ENV_STAGING` (a secret of that name works too, but GitHub advises against
  JSON secrets and nothing in it is secret: the values ship inside the APK). It is the whole env
  JSON, with the keys of `env/staging.json` and the values of `apps/mobile/dev-setup.md`
  ("Configure the app"), on one line or several. `FIREBASE_APP_ID_ANDROID` is the App ID of an
  Android app registered for `com.magickagency.agent.staging` in the Firebase project. The job
  refuses it without `"FLAVOR": "staging"`, a real `https://host[:port]` `API_ORIGIN`, or any of
  `FIREBASE_API_KEY`, `FIREBASE_PROJECT_ID`, `FIREBASE_APP_ID_ANDROID` (without them the APK
  signs nobody in), and warns without `FIREBASE_MESSAGING_SENDER_ID` (no ring push while away),
  `GOOGLE_SERVER_CLIENT_ID` (no Google sign-in) or `POSTHOG_KEY` (no telemetry).
- **Signing:** Actions secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` (printable ASCII, no leading space), passed to
  the build by name, never inherited. The job opens the keystore with them before the build, so a
  wrong one fails in seconds; it writes `android/key.properties` only for the build and removes it
  after, and refuses a debug-signed APK. Make the key once and keep it safe: an APK signed with
  another key cannot be installed over one signed with this.

  ```bash
  keytool -genkeypair -v -keystore release.jks -keyalg RSA -keysize 2048 -validity 10000 -alias release
  base64 -w0 release.jks   # macOS: base64 -i release.jks
  ```

- **Fingerprints:** the job's summary prints the signing certificate's SHA-1 and SHA-256. Mobile
  number sign-in needs **both** ("Mobile number sign-in" above; an APK from outside the Play Store
  goes through the check that uses the SHA-1) and Google sign-in the **SHA-1** added to the `com.magickagency.agent.staging` Android app in Firebase
  (as `dev-setup.md` says for the debug key). App Links need the **SHA-256** on the staging console
  host (`MOBILE_ANDROID_PACKAGE=com.magickagency.agent.staging`, `MOBILE_ANDROID_CERT_SHA256`,
  `docker/mobile-app-links.sh`) and the staging flavour's `appLinkHost`, which is still
  `staging.agency.example.invalid` (`android/app/build.gradle.kts`): until both are set, invite
  links open the browser, not this APK.
- **Obfuscated** (SEC124, `docs/security.md` §7): the build passes `--obfuscate
  --split-debug-info=build/symbols` and saves the obfuscation map there too, and so does `main`'s
  release compile check in `mobile.yml`. The symbols and `obfuscation-map.json` go to a workflow
  artifact (`<apk name>-symbols`, 90 days), never to the Release. A stack trace from a release
  build is unreadable without them: download the artifact of that run and
  `flutter symbolize -i trace.txt -d app.android-arm64.symbols`. Keep the artifact of any build
  given to agents past 90 days (download it). `runtimeType` names in the app's own logs are
  obfuscated too; read them against the map.
- **Jobs:** the `apk` job builds with a read-only token; a separate `publish` job, which runs no
  build code, checks the `.sha256` and attaches the APK to the Release (SEC123).
- **Concurrency:** the build runs inside the release-please run and holds its concurrency group
  (10–20 minutes), so release-PR updates for pushes in that time wait for it.

## Not verified yet

- **iOS has not compiled yet.** CI's first iOS build (on `main`, 2026-11-01) stopped at package resolution: `firebase_core` 5.1.0 needs `gtm-session-fetcher` 4–6 and `google_sign_in_ios` 6.3.8 needs 3.x. The Firebase pin ("Builds and releases", iOS) fixes the resolution: SwiftPM reproduced the conflict with the plugins' constraints and resolved them with the pin. That check ran on Linux, so no Swift or Objective-C was compiled. The next `main` build is the first compile, and the Swift engine and CallKit code (the Swift ringback written to the shared vectors and CallKit for soft-phone calls included) is reviewed against the SDK headers only until it passes.
- **Customer history (2026-11-06) has not run under Dart or Flutter.** The wire types, the number-rule port, the controller and the two screens were written, reviewed and then fixed (the filters sheet, the copy button, the options read, the three wire additions) in an environment without the SDK; no `dart test`, `flutter test` or `flutter analyze` ran. A Python transcription of the port passed every row of the shared table. The mobile CI job (run on changes to `apps/mobile`, `packages/contracts` and `packages/domain/src/customer-search-number.ts`) is the first run.
- **Mobile number sign-in (2026-12-22) has run only under `flutter test`**, with a fake Firebase. No
  SMS was sent, and neither the phone provider, the SMS auto-fill, the Play Integrity or browser check,
  the APNs path nor App Check has run. No Android or iOS build was made with `firebase_app_check` in it.
- **The release APK pipeline has not run (2026-11-13).** `mobile-release.yml` and the release
  build on `main` were written and their scripts tested locally (the tag, secret and config checks;
  the keystore check and `key.properties` read back through `java.util.Properties`), but no release
  (R8-minified) build of the app has run anywhere, nor the upload. The first push to `main` after
  merging runs the release build; the first APK needs `MOBILE_ENV_STAGING` and the signing secrets,
  then a run by hand for `mobile-v0.12.0` or the next mobile release.
- **The station's redesigned screens (2026-11-20) are widget-tested only** (`flutter test`, light
  theme, 390×844 and 360×640 at 200% text, with the frame sequences the server sends): Slide to end
  call, the bottom sheets and Start work in one press have not been used on a phone, and Speak a note
  depends on the phone's keyboard offering a microphone. The my-day read, the facts, the script and
  the masked number were tested with the contract's samples, not against a running server (my-day
  was not served yet when they were wired).
- **The app review's fixes (2026-11-20) are tested against fakes only**: the my-day reads' new times
  (every `ready` frame, 60 s, the day's end) and their 401 to the gate, the matched campaign's routing
  read from its My contacts summary, and Don't call again on What happened? (read off the server's
  route, which takes an ended attempt, but not run against it), and My customers
  masking from each row's `phone_display` (tested with the rows' fields set by hand, not against a
  running server). My calls' rows (P5 of the call log) are tested against fakes and the contract's
  fixtures in the app; the server's masking is tested against real Postgres on the server. Nothing of them has run on a phone or against a running server.
- **Read aloud (2026-11-20) has not run on a device.** Nor has its check for an engine and a
  language (`getEngines`, `getLanguages`): which phones answer them how is unverified. `flutter_tts` 4.2.5 resolved from pub.dev and
  its Dart side is tested against a faked channel; no Android or iOS build with it has run here (no
  Android SDK or Xcode in this environment), nor has a voice been heard. Whether a phone offers an
  `en-IN` voice, the manifest's `TTS_SERVICE` query on Android 11+ and the plugin's iOS audio session
  beside the call's are unverified.
- **The listening notice (2026-11-16/17) is widget-tested only**: the button, the sheet and `ListenFirstNoticeCard` have not been seen on a phone.
- **The message banner's review fixes (2026-11-26) are widget-tested only.** See all calls
  `TextInput.hide` after the field lets go of focus: whether Android's keyboards (Gboard, Samsung
  Keyboard) go down on it, and how their insets animate as they do, is unverified. Nor has TalkBack
  been heard reading a message as it arrives, or Dismiss all's line and its Undo, through the
  banner's live region: the tests follow the Android embedding's rule for live regions, not a
  phone. VoiceOver has not heard the announcements either (iOS does not build).
- **Floor assist (2026-11-19) has run only against the fixtures and fakes.** Need help, the message
  banner and the break countdown are unit- and widget-tested with the contract's sample frames in the
  server's order (`flutter test`, `dart test`), and the server's side drives a simulated phone station
  declaring `caps=floor_assist` (`floor-assist-e2e.test.ts`); nothing has run on a phone or against a
  running server with this app build. The message's vibration (LF39) has not been felt on a phone,
  and has two known risks there. On iOS, the system mutes vibration while the call's
  `.playAndRecord` audio session records, so a message on a call may not buzz; the fix would be
  `setAllowHapticsAndSystemSoundsDuringRecording(true)` in `VoiceEngine.swift` `configureSession`
  (`packages/agent_audio`). On Android, `HapticFeedback.vibrate` is
  `performHapticFeedback(LONG_PRESS)`, which follows the system's touch feedback setting, so a
  phone with it off does not buzz; the fix would be the `Vibrator` service through a platform
  channel (`VIBRATE` is already in the manifest). Neither is made: there is no Android SDK here to
  compile the Kotlin, and iOS does not build.
- **The generated palettes (2026-12-19, B29) are widget-tested only.** Newsprint, the default,
  and classic are checked by `flutter test` and the generator's own tests, not seen on a phone.
  The native screens' colour edits (the two Android `launch_background.xml`, iOS's
  `LaunchScreen.storyboard`, the ring screen's `RingCopy.kt`) were checked as text against the
  palette (`tooling/palette-dart.test.mjs`) but not built here (no Android SDK; iOS does not
  build); the Mobile workflow's debug Android build is where the Android ones are first compiled ([`theming.md`](theming.md) §7).
- **No real device or carrier.** Nothing has run on a real phone, a real carrier call, or a real Firebase or Google sign-in. Without a carrier a soft-phone dial ends `failed` and unplaced, which tests only that path; ringing, the answer and A-law media need the VoiceLink sandbox.
- **My calls' Play recording, the on-duty sheet and See calls (2026-12-21) are tested against
  fakes and the contract's fixtures only** (the `my_calls_customer` sample included). No recording has been played on a phone: the `audioplayers` playback, its
  media audio focus beside the station's call audio (whether the plugin's silent pause on losing
  focus is read as paused, and whether communication mode puts it on the earpiece), and the Android build with the new plugin
  were not run here (no Android SDK; the Mobile workflow's Android build is the first compile).
  Nothing of it has run against a running server. On iOS (which does not build yet),
  `audioplayers_darwin` sets the audio session's category to playback when it registers at launch;
  `agent_audio` sets play-and-record again when the station prepares, which should win, but that
  order has not been seen on an iPhone.
- **The get-ready tone (2026-12-17, AS23) has run only against the fakes.** `flutter test` drives the
  controller and a fake engine; the tone has not been heard on a phone, and it inherits the
  chime's own caveats (the Swift copy never compiled, `ChimeTest.kt` not run in CI).
- **The dial ringback (2026-12-19, AS25) has run only against the fakes.** `flutter test` drives
  the controller and orchestrator with a fake engine, and `RingbackTest.kt` the `EngineSlot` with a
  fake player (on a JVM, as the Mobile workflow runs it); the playout-only `AudioTrack`
  has not been heard on a phone, and the iPhone has no waiting ring.
- **Inbound calls (2026-11-10) have run only against the fixtures.** The app's flow is tested
  with the contract's sample frames and answers, played in the server's own frame order, not
  against a running server offering a real call to a station that declares `caps=inbound` (the
  server's side is tested on its own, with a simulated phone station: `inbound-mobile-e2e` and
  `inbound-mobile-wall-clock`), nor on a phone or a carrier. Of the chime, the Dart reference and
  its vectors run in CI (`flutter test` in `agent_audio`). Its Kotlin (`Chime.kt`, the `EngineSlot`
  and `VoiceEngine` changes) was compiled and `ChimeTest.kt` passed offline on a JVM during review;
  CI compiles it again in the debug Android build and, since 2026-11-11, runs the Kotlin unit
  tests after it (`./gradlew :agent_audio:testDebugUnitTest`; all 44 passed on a JVM with Gradle
  9.3.1 and Kotlin 2.4.0 when the step was added, outside AGP: the step's first CI run is its first
  run under the Android Gradle plugin). Its Swift (`Chime.swift`, the `Playout` and `VoiceEngine`
  changes) has never been compiled, like the rest of the iOS engine (iOS does not compile yet,
  above).
- **Mode B (2026-11-12) has not run on a phone.** CI built it under Gradle for the first time on
  2026-11-13 (PR #80's Mobile workflow at `95a0db9`: the debug APK, so the manifest, the resources
  and the Gradle changes were processed, and `:app:testDevDebugUnitTest` and
  `:agent_audio:testDebugUnitTest` under the Android Gradle plugin, all green). Before that, every Kotlin file of the app module (the Telecom, notification, activity, channel and FCM
  adapters included) and `agent_audio`'s `PhoneCalls.kt` compiled with `kotlinc` outside Gradle
  against the AOSP framework jar (Robolectric's android-all, API 37), Flutter's embedding jar,
  androidx.core 1.17.0 and firebase-messaging 25.1.3 with its Firebase and GMS dependencies, and a
  stub `R` class (105 classes, no errors, on the branch's final run of 2026-11-13, after the cleanup pass); the manifest, the resources
  and the Gradle changes (the Firebase BoM and `firebase-messaging`, the dart-defines written into
  string resources) were first processed by that CI build.
  Their pure logic (`RingStateMachine`, the push parser, the request builders, the copy and
  checklist rules, the lock-screen ring's contrast: 115 tests, on that same run) passed on a JVM with `kotlinc` and JUnit, outside Gradle; CI runs them
  under the Android Gradle plugin (`./gradlew :app:testDevDebugUnitTest`) from its first run. The
  Dart side ran under `flutter test` with a fake channel; the server's against a mock push carrier.
  Not done at all: a real FCM push (no service account was used), the native Firebase app built from
  the resources, a ring on a locked phone, the lock-screen `RingActivity`, an answer from a headset
  or a car and whether Android 14/15 lets the app come up from it, battery killers and a force-stop
  (which drops FCM), the full-screen-intent permission on Android 14+ (Play Console's declaration
  for a calling app is not filed, so a Play build may get it withheld; the checklist reports it), and
  the self-managed calling account (its `CAPABILITY_SELF_MANAGED` is deprecated as of API 37, the
  compile SDK). Also unverified: whether our own self-managed ring sets the ringtone audio mode
  (assumed it can), the Telecom call's audio route against `agent_audio`'s routing once the station
  binds, and a headset's hang-up after the bind. Nor, from the 2026-11-13 fixes: "Stop ringing"
  launching the app (warm or cold) and `moveTaskToBack` sending it back, the ring declined at that
  tap reaching the server before the station attaches, the window held over a secure lock screen
  through the outcome, a test ring's notification refused with notifications off, a late `ring_off`
  from a real carrier, and `Retry-After` on a real 429. Nor, from the launch tickets (SEC140,
  SEC141): `MainActivity` refusing a forged launch (`adb shell am start -n
  <package>/com.magickagency.agent.MainActivity -a com.magickagency.agent.ring.ANSWER --ez
  com.magickagency.agent.ring.EXTRA_RING true --es com.magickagency.agent.ring.EXTRA_CALL_ID <id>`
  must only open the app), and the real Answer, lock-screen Answer, headset answer, answered
  notification tap, "Stop ringing" and invite App Link still working, in a release build. The
  ticket rules ran as JVM tests with the Kotlin compiler directly, not under the Android Gradle
  plugin. iOS: designed only; never compiled, no APNs key or Apple account.
- **A network change while a soft-phone call rings ends it** (no grace before the answer), and on a carrier that cannot cancel a ringing call (SP3) the customer's phone may keep ringing. More likely on a phone than in a browser; accepted, not changed.
- **Untested behaviour:** echo cancellation on low-end Android phones on speaker, and Bluetooth rate switches on iOS, need field testing.
