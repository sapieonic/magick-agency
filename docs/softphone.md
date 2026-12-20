# Soft phone

The soft phone lets an agent type a number and call it from the browser or the agent app,
outside campaign pacing. The call can be logged to one of the agent's campaigns, so it uses that
campaign's outcome list, caller IDs, recording setting and summary profile, and its outcome
updates the roster contact when the number is on that campaign's roster. This page is the design
the code implements: the data model, the runtime, the API, the console, the agent app and the
rules. Read it before changing anything under `apps/server/src/agency/softphone/`, the
`softphone` routes, the console's soft-phone screens or the app's (`apps/mobile`).
Rulings are Manas's of 2026-10-30 (`decisions.md`, "Soft phone"); the app's are M2–M6 of
2026-11-01. Written 2026-10-30; §4.1, §6 and §7 updated to the code as built the same day; §4.1,
§7 and §8 updated 2026-11-01 for the agent app.

## 1. Rulings it rests on (Manas, 2026-10-30)

| # | Question | Ruling | What the code does |
|---|---|---|---|
| SP1 | Does DNC block soft-phone dials? | **Override with a note** (who may: superseded by SEC1–SEC4, [`security.md`](security.md) §1.1) | A DNC hit refuses the dial with `dnc_listed` and the matching entry; a supervisor (`agency.supervise`), or an agent where the account's soft-phone setting allows it, may redial with an override note (10–500 chars); anyone else is refused `dnc_override_not_allowed` (403) and is not offered the note (SEC1). Each person may override at most `SOFTPHONE_DNC_OVERRIDE_DAILY_MAX` times in `SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS` hours (`dnc_override_limit_reached`, 429; SEC3), and each override raises a supervisor alert (SEC4). The note, the entry id and the actor are stored on the call and audited. A DNC **lookup failure** still refuses (fail closed) and cannot be overridden |
| SP2 | Do calling hours apply? | **Override with a note** | A call logged to a campaign whose calling window is closed (contact timezone when the number is on the roster, else the campaign default) is refused with `outside_calling_hours`; the agent may redial with an override note. Untagged calls have no window. **Superseded in part by SEC10, SEC11 and SEC13 (`docs/security.md` §1.2):** every call, untagged too, is held to the tenant's calling ceiling, which nothing overrides; an untagged call is judged by the account's own window; and only a supervisor or above may call with a note while the window is closed |
| SP3 | VoiceLink cannot cancel a ringing call | **Accept** | Hang-up while ringing is hold-to-confirm and the console says the customer's phone may keep ringing. Nothing else is built for it |
| SP4 | Who gets the soft phone? | **Every agent** in an account where `agency_softphone_enabled` is on | One permission at the agent floor; no per-agent switch |
| SP5 | Metering | **Same agency rate** | Manual calls are counted in usage counts and sit in the `agency` call scope |
| SP6 | Does a soft-phone outcome change the roster contact? | **Yes** | When the number is on the tagged campaign's roster the call claims the contact and its outcome settles it (§5) |
| SP7 | Swap from a running campaign | Agents can break from a campaign and use the soft phone, and back; audited | §4.2 |

SP3 is about VoiceLink, the service's own carrier, and stands. A call on a tenant's own Plivo
account (decisions B18–B22, PL8) can be cancelled while it rings: the bridge's teardown before the
answer cancels the dial by its request id, so the ringing stops. The live call says which it is:
`AgencyManualCall.can_cancel_ringing`, the media leg's carrier module's `cancelsRinging` (true for
Plivo, false for VoiceLink, and false before the leg is placed), held equal to the adapter's
`capabilities.cancelRinging` by `provider-capabilities.test.ts`. The console shows the SP3 warning
only when it is not `true`, and the warning names no carrier ("This carrier cannot stop a ringing
call…"). Hang-up while ringing stays hold-to-confirm on every carrier. The agent app follows the
same rule (`ManualCall.canCancelRinging` in `apps/mobile/packages/agency_wire`; the panel's
warning and its screen-reader confirm text).

## 2. Shape

- **The soft phone is a break.** While on the soft phone an agent's session is in `break` with the
  reserved reason code `soft_phone` (`SOFTPHONE_BREAK_REASON`). Pacing reserves only `available`
  agents, so pacing can never reserve an agent who is on the soft phone, by construction, and
  occupancy reports soft-phone time as a break reason with no new agent state. No campaign's
  break catalog lists it: `resolveBreakReasons` drops it whatever the column holds, so
  `POST /sessions/:id/break` refuses it as `unknown_break_reason`, and a campaign config listing it
  is refused at the write. Whether a session is on the soft phone is one rule,
  `onSoftphoneBreak` (`session-guard.ts`): Redis says `break` and the row's reason is `soft_phone`.
- **Two ways in, one dialer.**
  - An agent who is not on a campaign opens a **soft-phone session**:
    `agency_agent_sessions.kind = 'softphone'`, `campaign_id IS NULL`. It is created in
    `break/soft_phone` and can never become `available`.
  - An agent live on a campaign **switches**: their campaign session goes to `break/soft_phone`
    (queued like any break while they are on a call or in wrap-up), and they dial from the same
    session and socket. **Return to campaign** ends that break.
  - Either way `uq_agency_agent_live_agent` still allows one live session per agent, across tenants (OS1):
    one pair of ears. That session may be in a sibling account of the one the console is in, so
    the refusals that name it carry its `account_id` (§6), and a soft-phone open never rehydrates
    a session from another account.
- **Calls live in `agency_manual_calls`**, never in `agency_contacts` / `agency_call_attempts`.
  Retries, roster completion, pacing headroom per campaign, the abandonment predicate and its 24 h
  guardrail never read it. The media leg is an ordinary `agency_calls` row with
  `origin = 'manual'` and `manual_call_id`; its `campaign_id` stays NULL so no campaign
  aggregation over `agency_calls` counts it.
- **The campaign is a tag**, chosen before Call and fixed for the call (caller ID, recording and
  summary profile are immutable on `agency_calls` after insert).

## 3. Data model (migration `0005_softphone.sql`)

- `agency_agent_sessions`: `kind VARCHAR(16) NOT NULL DEFAULT 'campaign'` (`campaign|softphone`);
  `campaign_id` nullable; `CHECK ((kind = 'campaign') = (campaign_id IS NOT NULL))`.
  `agency_agent_session_events`: `campaign_id` nullable.
- `agency_manual_calls`, one row per soft-phone dial: `id`, `tenant_id`, `account_id`,
  `session_id` (FK sessions), `agent_user_id`, `campaign_id` (tag, nullable, no FK), `contact_id`
  (roster match, nullable, no FK), `contact_claimed` (did this call move the contact to
  `in_flight`), `contact_prior_state`, `webrtc_call_id` (no FK), `destination_e164`, `caller_id`,
  `state` (`queued|dialing|ringing|answered|bridged|ended`), `outcome`, `end_reason`,
  `disposition_code`, `disposition_source` (`campaign|softphone`), `notes`, `callback_at`,
  `fields JSONB` (call details the agent entered), `recording_requested`, `analysis_profile_id`,
  `dnc_override_note`, `dnc_override_entry_id`, `hours_override_note`, `dialed_at`,
  `answered_at`, `bridged_at`, `ended_at`, `talk_seconds`, `dispositioned_by_user_id`,
  `dispositioned_at`, `dispositioned_on_behalf`, `settled_at` (outcome saved, lapsed, or an
  unanswered call closed), `created_at`, `updated_at`. Partial unique: one **unsettled** call per
  session (`settled_at IS NULL`), which covers a live call and one awaiting its outcome, so an
  agent cannot dial again before saving the last outcome.
  Indexes for the agent's own list, the account list (keyset on `created_at DESC, id DESC`),
  live calls, the tag (`campaign_id, created_at DESC`), the contact's unsettled call (`contact_id`
  WHERE unsettled) and the contact's history (`contact_id, created_at DESC, id DESC`).
- `agency_calls`: `origin VARCHAR(16) NOT NULL DEFAULT 'campaign'` (`campaign|manual`),
  `manual_call_id UUID` (correlation, no FK, like `agency_attempt_id`).
- `agency_softphone_settings`, one row per (tenant, account), all optional: `disposition_catalog`
  (`[]` = follow the account's campaign template chain while campaign templates are on, CT11
  ([`campaign-templates.md`](campaign-templates.md)): the account's default template, else the
  organisation's, else the built-in catalog, read at each call and passed through the soft phone's
  own catalog rules, so no agent override and no promise (CT21); with templates off, the built-in
  catalog), `call_fields` (`[]` = none), `analysis_profile_id`, `record_calls`,
  `default_caller_id`. Used for untagged calls; call fields apply to every call. The one function
  that decides the untagged list is `agency/softphone/untagged-outcomes.ts`: the bootstrap's pad,
  the outcome's settlement and the settings answer's `outcomes_template` all read it.

`call_fields` entries: `{ key, label, type: 'text'|'number'|'choice'|'boolean'|'date', options?,
required? }`, at most 20, snake_case keys up to 50 chars, unique, and none of the names a plain
object answers through its prototype (`constructor`, `prototype`, …;
`SOFTPHONE_CALL_FIELD_RESERVED_KEYS`, refused `settings_invalid` at `PUT /settings`; values are
read as own properties only). Values on a call are validated
against the set in force when they are saved; unknown keys are refused. A request's `fields`
(`PATCH /calls/:id`, the outcome) replaces the stored values wholesale; omitted, it leaves them
unchanged, and so does `{}` while the account has NO call fields in force (that client could not
have entered anything, so its empty object is not a clear of values saved under an earlier set).
While call fields are in force, `{}` is a real clear. An outcome that omits `fields` checks the
stored values of the fields still in force only; a value kept for a field since removed is not
re-validated (it was valid when saved, and the agent would have nothing to fix).

## 4. Runtime (`apps/server/src/agency/softphone/`)

### 4.1 `ManualDialer`

Owned by `AgencyRuntime`. One call at a time per session.

1. **Claim the session in Redis.** A Lua CAS on `agency:agent:{sessionId}:state` requires
   `state = break` and an empty `manual` field, and sets `manual = <manualCallId>`. Every write
   to `available` (the route, end-break, `releaseAgent`, the CAS) refuses inside its own script
   while `manual` is set, or while the hash carries `softphone = 1` (a soft-phone session, written
   at rehydrate), so ending the break and dialing cannot interleave and a soft-phone session can
   never be `available`. Released when the call settles (outcome saved, lapsed, or an unanswered
   call closed), by that call's id only. The DB session row must carry
   `break_reason = 'soft_phone'`. The claim is taken right AFTER step 3 commits, so it always names
   a row that exists; an end-break that wins the race leaves the session `available` and the row
   is closed undialled (`not_on_softphone`). Two dials from one session serialise on a row lock of
   the session inside step 3's transaction, so the second meets the first's call
   (`manual_call_live`), also when its pre-dial ran after the first committed and saw the contact
   the first had claimed (a pre-dial refusal is answered as the session's unsettled call when there
   is one). A rehydrate (reconnect, lapsed lease) of a soft-phone session, of a
   campaign session on the `soft_phone` break, or of ANY session holding an unsettled call
   (whatever its row's break reason says) lands in `break/soft_phone` and re-claims the
   session's unsettled call. An `offline` write (station drop, `releaseAgent` for a departed
   agent) keeps the row's `break_reason`, so a dropped campaign session on the soft phone comes
   back on it. Every route to `available` (`available`, `/softphone/return`, `force-available`)
   reads the session's unsettled call from the database BEFORE the Lua write
   (`setAvailableGuarded`, `owedSoftphoneCall`): one that exists refuses `manual_call_live` and
   re-claims the `manual` field, so a lease that lapsed and was rewritten without it cannot let
   an agent owing an outcome into the pacing pool.
   **Every call must belong to a campaign** ([`call-log.md`](call-log.md) §5): after the session,
   its unsettled call, the `soft_phone` break and the station socket are checked, and before the
   tag and the call fields are judged, a dial with no `campaign_id` in an account whose setting
   is on is refused `campaign_required` (409). A supervisor is not exempt (CL5). The setting is
   read fresh for each such dial; a call already placed with no campaign finishes as any other
   (CL19).
2. **Pre-dial** (`manual-predial.ts`), in order: override notes when given (bounds, in characters
   as the CHECK counts them); E.164 (a bracketed trunk `(0)` directly after the country code dropped,
   `+44 (0)20…` → `+4420…`, a soft-phone-local step; then `normalizePhoneToE164` then `normalizeE164`; the schema has no account country, so the default
   region is the platform's, `DEFAULT_PHONE_COUNTRY_CODE`, `+91` by default); caller ID in the
   allowed set, else `caller_id_not_allowed` with the set (tagged: the campaign's `caller_ids` that are still dialable on its carrier account (PL13: on a
   tenant's own account, only the numbers still active on it), default the rotation's round-robin pick as pacing dials; when the number matches a contact of the
   tag, the one the roster guard below would pick, whose owner has a dedicated caller ID on the
   campaign that it still has, the call goes out from that number whatever in-set caller ID was
   requested or defaulted; otherwise an in-set request is kept only while it is in the rotation,
   else the rotation's pick, so another agent's dedicated number never goes out for a contact that
   is not theirs; the response's `caller_id` reports what was dialled: decisions DN4, the dial
   paths' one rule `resolveCallerId` with the request as its sticky number; the mobile app sends
   the campaign's first caller ID by default (the console's tagged default is Automatic, sending
   none, and a redial resends the number it went from), so a request is replaced rather than
   refused; the match is read first, its refusals answered in their
   own place, so a caller ID outside the set is still refused before `contact_in_flight`; untagged: the account's assigned numbers, `findAvailableForAccount`, which offers a number
   synced from a tenant's own carrier account only while its credential is `active` (PL4), default the
   settings' `default_caller_id` while still assigned, else the account's default number); roster
   guard, one live call per number across the account (decisions MC4) — tagged, the match on the
   tag (`campaign_id` + phone digits, the existing index), and a contact `in_flight` refuses
   `contact_in_flight` with no override; then, tagged or untagged, the number `in_flight` on ANY
   campaign of the account (`findInFlightForAccount`, the partial in-flight index: a running retry
   parent, another roster carrying the number) refuses `contact_in_flight` naming that campaign and
   contact, with no override; untagged, nothing is claimed or linked. Only `in_flight` is refused:
   a number `connected` elsewhere (bridged, or in wrap-up) is not (decisions §5). Both are reads,
   not locks, so a pacing claim of another row of the number can still land before step 3's claim
   (decisions §5, "Soft phone vs one live call per number across the account"). Then, tagged on a `strict` campaign
   (contact assignment, decision CA15), a picked contact assigned to another agent refuses
   `contact_assigned_elsewhere` (409) with no override, unless the caller supervises (the pool, the
   caller's own contacts and `pool` / `preferred` campaigns are not checked);
   the destination (SEC14, SEC15) → `destination_not_allowed` (403), no override; the calling
   window (the tag's, or untagged the account's, SEC13) under the tenant's ceiling (SEC11) →
   `outside_calling_hours` unless a supervisor overrides it inside the ceiling (an agent's note
   → `hours_override_not_allowed`, 403); DNC, one read →
   `dnc_listed` unless overridden, lookup error → `dnc_unavailable` (503). A hit for a caller who
   may not override (not supervising, and the account's `agents_may_override_dnc` off) is
   `dnc_override_not_allowed` (403) with the entry, note or no note (SEC1). Tagged, it reads the
   tag's own dials' scopes (tenant, account, the tag); untagged, tenant, account and a
   campaign-scoped entry of any campaign of the account (`findMatchingEntryForAccount`), so a
   campaign-scoped row (B8's station default before SEC5, or an explicit `scope: 'campaign'`) stops
   an untagged call too.
3. **The number lock (SEC7, `docs/security.md` §1.1)**, in the transaction under the session
   lock, after the session's own unsettled call is checked (so a second dial from one session
   still meets `manual_call_live`): the dial takes the account's lock on the destination's digits,
   held by `manual:<session>`; a number another dial of the account holds (pacing, a pooled dial,
   another agent's soft phone) refuses `customer_being_called` (409) with no override, and the
   transaction rolls back, so nothing is written. The lock goes to the `ManualDialer` with the call
   and is released at `untrack`; a refusal or an error before the dial releases it at once. A Redis
   error lets the dial go unlocked (SEC8). This is the lock the reads in step 2 are not: it closes
   the race they leave and covers an untagged call, which claims no contact. Then **insert** the
   manual-call row (`queued`) and, for a roster match in `pending`, claim the
   contact (`pending → in_flight`, `FOR UPDATE SKIP LOCKED`, recording its prior state). A
   contact in any other state is linked, not claimed.
4. **Dial agent first**: `createBridgedCall` with the session's station socket and the
   correlation `{ kind: 'manual', manualCallId }`, `browserCloseGraceMs: 0` before answer (the
   bridge honours the grace on a manual leg only once answered; after the answer the
   deferred-hangup window applies, so a wifi blip mid-conversation survives), on a carrier account
   `softphoneCarrier` (`manual-predial.ts`) picks: tagged, the campaign's carrier and pinned
   credential; untagged, the carrier and credential of the chosen caller ID's number (a number
   synced from a tenant's Plivo account dials on that account; the service's own numbers on the
   service's carrier). `ringing` is
   written when the carrier accepts the dial. A dial the bridge refuses before the carrier
   (`429 concurrency_limit` for a busy line or a calls-per-second limit, `carrier_rate_limited`:
   retry in a moment; `409 carrier_account_unavailable` for a carrier account that cannot dial,
   `telephony_credential_unavailable`, `carrier_auth_rejected`, or `carrier_dial_not_sent` for the
   carrier's configuration (no webhook base, a caller ID the carrier cannot take): not retryable, the agent is told
   to contact support or use another caller ID, and nothing is paused here; a dead socket; or
   `dial_failed` for a refusal the soft phone does not name, and for any failure inside the bridge
   before the carrier is asked: the row INSERT, the
   carrier tokens, the carrier request's inputs such as the webhook base or the provider's
   adapter, which the bridge tears down with no `ended`) or the carrier refuses outright is
   ended `failed` and **unplaced**: `dialed_at` (stamped by
   the `dialing` write just before the bridge is asked) is cleared, so it is no dial in the usage
   counts (SP5), its contact claim is released and no attempt is charged; the carrier's refusal
   answers 201 with the row as it ended and settled. So is a dial that throws before the bridge is asked (a
   database fault on the `dialing` write): it is abandoned unplaced and the error reaches the
   caller, so nothing is left `queued` holding the session. A dial whose **outcome is unknown**
   (`add_lead` timed out, or answered 200 with a body that cannot be read: the carrier may still
   ring the customer, `TELEPHONY_INIT_OUTCOME_UNKNOWN`) is not unplaced: it ends `failed` with
   `dialed_at` kept, answers 201 the same way (the console's "The call didn't go through."), and
   its claimed contact is held (§5). When the call ends unanswered while the dial is still out
   (the agent hangs up during `add_lead`), the agent gets the ended `manual_call` at once and the
   contact waits for the dial's answer before it is settled.
   Recording: tag's `record_calls`, else settings' `record_calls`, under the account's
   `allow_recording` (NULL or an unreadable row: off). The call's `recording_requested` takes the
   ceiling (so the "Recording" badge and customer history never claim a recording the account
   cannot make), and the bridge applies it again to the media leg. Profile: tag's `analysis_profile_id`, else
   settings', else the account default (the analysis hook's fallback).
5. **Lifecycle → station frames.** Every state change sends `manual_call` (the full
   `AgencyManualCall` wire row). `bridged` starts audio both ways. The client plays ringback: the console
   in the browser, the agent app in its voice engine (§7, "The agent app").
6. **Ended** → write `ended`, outcome, talk seconds; if the call never bridged there is no
   outcome owed: settle it immediately, its claimed contact by the tag's retry policy (§5, "no
   outcome"), then clear the Redis claim. The settle is tried three times; if it still fails, the
   lapse sweep closes the call within `MANUAL_UNANSWERED_SETTLE_GRACE_MS` (30 s) plus one sweep,
   not after 30 minutes. Otherwise the call waits for an outcome. The call stays in the dialer's
   live set until its `ended` row is written, so the orphan sweep (step 10) cannot end it
   `orphaned` mid-teardown.
7. **Outcome** (`manual-disposition.ts`): the existing pure functions (`resolveDisposition`,
   `validateDispositionFields`, `resolveDispositionDecision`) against the tag's catalog or, untagged,
   the settings' catalog, else (empty) the followed template catalog or the built-in one
   (`untagged-outcomes.ts`, CT11, read again at the outcome; a tag whose catalog is empty falls
   back to the built-in, still source `campaign`: a bridged call always owes an outcome); call fields with `required`
   enforced; suppress codes write DNC in the same transaction (B8; the call's ACCOUNT, always,
   since SEC5 (`docs/security.md` §1.1, superseding the campaign case of CL6): a tagged call whose
   number is on the tag's list names the tag as the entry's `origin_campaign_id`, so Insights still
   counts it there (`manualDncScope`, `dncMarkScope`) — never tenant-wide,
   which the station keeps behind
   `agency.dnc.manage`; `markDnc`'s `accountScope`, used by this path only); then the contact
   settles (§5); then the Redis `manual` field is released.
   **Mark DNC** on a tagged call also suppresses every roster row of the tag carrying the number,
   as the station's mark does, and so does a suppress outcome on a tagged call (after the call's
   own contact settles; a swept row keeps any reason it was already suppressed for).
8. **Lapse.** An ended call with no outcome after `SOFTPHONE_OUTCOME_LAPSE_MS` (30 min), or
   whose session left, is closed `no_disposition` (`settled_at` set) by the reaper sweep, and its
   claimed contact is settled by the tag's retry policy (§5, "no outcome"). Only a call that bridged
   (so owed an outcome) gets the `no_disposition` code; one that never bridged is just settled, and
   is closed once `MANUAL_UNANSWERED_SETTLE_GRACE_MS` has passed (step 6's backstop). The sweep
   (`lapseUnsettled`) returns the rows and settles nothing else; the caller settles each claim
   (`manual-settlement.ts`) and clears the Redis `manual` field.
9. **Reconnect.** A station reconnect reattaches a live manual call's browser leg
   (`reattachBorrowedBrowserLeg(manualCallId, ws)`) and resends `manual_call` right after `ready`
   (the ready frame has no field for it) with the session's unsettled call — live or awaiting
   its outcome — so a reloaded console restores the call. A socket close mid-call does not write
   the agent `offline` (the call's media leg owns the outcome), and `leave` is refused while a
   call is live. A console's socket is never closed mid-call by the silent-station sweep; the
   agent app's is, once silent past its 10 s grace (decision M1, amended for the soft phone), with
   `terminate`. The drop then meets step 4's rule: an immediate hangup before the answer, the
   8 s deferred hangup after it, and a phone back in time re-adopts the leg.
10. **Restart.** The startup reaper ends non-terminal manual rows `orphaned` and settles their
    contact claims; the periodic sweep does the same for rows not owned by this process. A reaped row that
    never bridged is settled in the same statement and its claim settled (§5, "no outcome": a placed
    one on the our-fault ledger, back on the roster as a reaped attempt's contact is: at once, or,
    for a dial sent and never answered, no earlier than 15 min after `dialed_at`); one that bridged is ended and left
    awaiting its outcome (the agent talked to the customer and can still write it up after reconnecting), so
    its claim is kept until the outcome or the lapse (`reapOrphaned`). The periodic sweep spares
    this process's live calls and any row younger than 5 minutes. Both sweeps write an
    `audit_logs` system event per closed call (`agency_manual_call.orphaned` / `.lapsed`, actor
    `system:agency-reaper`).

Pacing headroom subtracts live calls on the **whole account** (attempts of every campaign plus
live manual calls): `countLiveForAccount`, over the attempts' account index
(`idx_agency_attempts_account_live`) and `idx_agency_manual_calls_live`. Live manual calls are
exported beside the attempts as `agency_live_manual_calls_current` (tenant, state), and the
dashboard's capacity panel stacks them on the attempts.

### 4.2 Switching from a campaign (SP7)

- `POST /proxy/agency/sessions/:id/softphone` → break with reason `soft_phone` on the campaign
  session. While the agent is reserved, on a call or in wrap-up the break is queued exactly like a
  normal break, and the console switches when the `agent_state` frame reports `break/soft_phone`.
  The queue is applied by `releaseAgent`: at the end of the call or wrap-up, and also when pacing
  hands a reserved agent back unused (surplus, a deferred or suppressed contact), so a switch or
  break queued while reserved is never stranded.
- `POST /proxy/agency/sessions/:id/softphone/return` → refuses `manual_call_live` while a manual
  call is live or awaiting an outcome; while the organisation's account is on hold it refuses 423
  `tenant_read_only` rather than end a break that has started (`tenant-access.md` TA51; a queued
  switch is still withdrawn); otherwise ends the break (`available`).
- `available` and another break from the soft phone refuse `manual_call_live` the same way. A
  break to another reason checks the owed call and writes the reason under the session row's
  lock (`setBreakLeavingSoftphone`), which the dial's transaction takes too and re-checks the
  reason under, so a Call pressed just before the break either lands first (the break refuses) or
  is refused `not_on_softphone`. When the state store does not take the write (`available` from
  the soft phone with Redis down, or a stale `manual` claim that will not clear on any break),
  both answer `503 dial_failed`: nothing is written or audited, retry.
- Audit (`softphone-audit.ts`, the one writer): `agency_session.softphone_started` and
  `agency_session.softphone_ended` in `platform_audit_log` (session, campaign, from-state), plus the
  existing `audit_logs` session events. `started`: the switch route (`queued` when deferred), and
  the queued switch actually applying (`queued: true, applied: true`, actor `system`); a repeated
  switch while already on the soft phone or already queued writes nothing. `ended` carries `via`,
  one for every way off the `soft_phone` break: `return`, `available`, `break` (another reason,
  with `break_reason`), `force_available` (the supervisor as actor); and `withdrawn: true` for a
  queued switch taken back, by the return route (`via: return`), the station's ✕ (`break/cancel`,
  `via: break_cancel`, which then writes no `break_cancelled` row), or a break with another reason
  queued over it (`via: break`, with `break_reason`: the queue holds one break, so it replaces
  the switch). The campaign session routes tell
  the public layer through a `softphone_audit` key on their internal answer, which never reaches
  the client.

### 4.3 Bridge seam (§3.1 of `seams.md`)

`WebRtcBridgedCallParams` replaces `campaignId` + `agencyAttemptId` with
`correlation: { kind: 'attempt'; campaignId; agencyAttemptId } | { kind: 'manual'; manualCallId }`.
The session's `correlationId` is the attempt id or the manual call id; the `agency_calls` insert
writes `origin` and `manual_call_id`. Changed in one commit with the type-level seam test and
`seams.md`.

## 5. Roster contact settlement (SP6)

Only when the call is tagged and the number matched a contact of that campaign.

| Contact at dial | At dial | Outcome saved |
|---|---|---|
| `pending` | claimed → `in_flight` | the disposition decision applies as on the station: suppress → `suppressed` (+ DNC), terminal / success → `completed`, callback → `pending` at the callback time (inside the window), retry → `pending` after the delay (or `exhausted` past max attempts), none → back to `pending` unchanged. `attempt_count` + 1 when the call was placed. With **no outcome** (below) the tag's retry policy decides |
| `in_flight` (live campaign attempt) | refused `contact_in_flight` | — |
| any state (or no match, or untagged), while another dial of the account holds the number's lock (SEC7) | refused `customer_being_called` | — |
| any state, while the number is `in_flight` on another campaign of the account (MC4) | refused `contact_in_flight`, naming that campaign's contact | — |
| any state (or no match, or untagged), while the number's customer is on an inbound call to the account (live, or bridged and owing its outcome; inbound.md §5.4) | refused `customer_on_inbound_call`, naming the inbound call | — |
| `connected` (campaign call awaiting its own disposition) | linked only | only suppress applies |
| `completed`, `exhausted`, `suppressed` | linked only | only suppress applies; a terminal contact is never reopened |

A number only `connected` on another campaign of the account (bridged, or in wrap-up) does not
refuse the dial, as a `connected` match on the tag does not (decisions §5). The stranded-contact
sweep ignores a contact with a live or unsettled manual call.

A claimed contact whose call settles with **no outcome saved** (an unanswered call, §4.1 step 6;
a refused dial, step 4; a lapsed outcome, step 8; an unbridged orphan, step 10) gets the campaign
path's rules (`manualNoOutcomeSettlement`, `manual-settlement.ts`), so pacing never rings the
customer straight back:

| The call | The contact |
|---|---|
| the dial's outcome unknown, never answered (the bridge's `TELEPHONY_INIT_OUTCOME_UNKNOWN`, or an end that raced such a dial) | the campaign path's hold: `our_fault_attempts` + 1, `pending` no earlier than 15 min on (`DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS`), `exhausted` at the our-fault bound (the tag's `canceled` / `agent_disconnected` cap applies to a raced hang-up). The reaper's sweeps, which have only the rows, read the media leg's `error_code` (`mediaLegEndedWith`) |
| never placed (`dialed_at` NULL: refused before the carrier, or by it) | the claim released to its prior state; nothing charged |
| placed, ended by our side before it bridged (`canceled`: the agent hung up the ring; `agent_disconnected`) | `our_fault_attempts` + 1 and `resolveOurFaultRedial`: `pending` after the our-fault delay, `exhausted` at the bound; the customer's allowance untouched |
| placed, `orphaned` before it bridged (a restart, a dead media worker) | the same ledger and bound, and the reaper's rule for an attempt (`dialOutcomeUnknownNotBefore`): dialled and never answered, the carrier may still place it, so `pending` no earlier than 15 min after `dialed_at`; answered, or dialled longer ago than that, `pending` at once |
| any other placed call (`no_answer`, `busy`, `unreachable`, `failed`, `invalid`; a lapsed bridged call) | `attempt_count` + 1 and the tag's `retry_policy` (`resolveRetryDecision`): `pending` after the outcome's delay, `exhausted` past its max, `completed` when never retried (a lapsed `connected` call under the defaults), `suppressed` for `invalid`; `last_disposition` is `no_disposition` for a lapse |

A retry's `next_attempt_at` is not moved into the calling window, as a campaign retry's is not:
pacing's pre-dial gate defers a contact it claims while the window is closed. Only a callback is
placed in the window, at the outcome.
`AgencyContactRepository.settleFromManual` applies both tables (its `charge` names the ledger);
`claimForManual`, `releaseManualClaim` and `findForManualMatch` are the claim and the match.

## 6. API

Public routes in `api/routes/proxy-agency-softphone.routes.ts` (with `proxy-agency-softphone/`),
registered by the agency plugin under `/proxy/agency`; each runs an internal handler
(`api/routes/agency/softphone.ts`, under `/api/v1/agency`) through `callCore` (B16). Every route
authenticates and applies its RBAC floor. The routes that START work — open a NEW soft-phone
session, place a call, switch a campaign session to the soft phone — and the recording and settings then
require `agency_softphone_enabled` (403 `softphone_disabled`; after RBAC, so a caller without the
permission is told that). The routes that FINISH work already started are not gated, so an agent
the flag is switched off under mid-call is never stranded: details, hang-up, the outcome, Mark
DNC, `GET /softphone/calls` and `/calls/:id`, `/sessions/:id/softphone/return`, `POST
/softphone/sessions` when it REHYDRATES the agent's existing live soft-phone session in the account
(200 with its station details, so a console reloaded mid-call reconnects; with no such session it
is `softphone_disabled` and nothing is opened), and bootstrap,
which reports the flag as `softphone_enabled` (the console shows only the finish view when it is
`false`; a failed flag read reports `false`). Each route then validates its
body or query (ids are UUIDs at the edge; a malformed `:id` is the family's not-found), and answers a
runtime refusal as `{ error, code, message, ...fields }` with the status `errors.ts` names beside the
code (`SOFTPHONE_REFUSAL_STATUS`, pinned against those comments). `503 dnc_unavailable` and `503 dial_failed`
(Redis could not answer the session claim, or the bridge refused in a way the soft phone does
not name; nothing was dialled) are passed through the error mask as reviewed bodies.

`supervise` (act on another agent's call, read the account's calls, tag any campaign) is derived by
the public layer from the caller's ROLE holding `agency.supervise`, sent as `on_behalf` (body) or
`supervise=true` (GET query), and never read from the request. The audited routes' internal
answer is an envelope `{ answer, audit }`; the public layer sends `answer` and writes the audit row
from `audit` (a success without the envelope is a 502).

| Method and path (`/proxy/agency`) | Permission | What |
|---|---|---|
| `GET /softphone/bootstrap` | `softphone.dial` | `softphone_enabled` (the flag; bootstrap answers while it is off); `campaign_required` (the account's "Every call must belong to a campaign": the pad then asks for a campaign and offers no "none", `docs/call-log.md` §5); taggable campaigns — `running` or `paused` only (`SOFTPHONE_TAGGABLE_CAMPAIGN_STATUSES`, the rule `placeCall`'s `campaign_not_taggable` applies too); agent: active staffing, filtered in the query before the 500 cap; supervise: every such campaign of the account — each with status, caller IDs, catalog (the built-in when empty), calling window and whether it is open now, recording and summary profile, context display; untagged caller IDs (`findAvailableForAccount`), default caller ID, catalog (the soft phone's own, else the followed template's or the built-in, `untagged-outcomes.ts`, CT11) and recording/profile; call fields; `default_country_code` (`+<digits>`); the caller's live session in the tenant (`account_id`, the account it is in; `on_softphone`, a queued switch as `pending_state` / `pending_break_reason`) and, in this account, its live or unsettled call (`agent_name` filled) with `call_campaign`, that call's campaign described as a taggable one whatever its status now (completed, or the agent unstaffed, since the dial), so the outcome pad keeps the catalog the server saves against |
| `POST /softphone/sessions` | `softphone.dial` | open (201) or rehydrate (200) the soft-phone session in THIS account: `rehydrateAgent`, a station token, `station_ws_url` on `/proxy/agency/station`; 409 `session_on_campaign` with `session_id`, `campaign_id`, `campaign_name`, `state`, `account_id` and `account_name` (the account the campaign session is in, which may be a sibling one: the switch is scoped to it); 409 `session_on_softphone` with `session_id`, `account_id` and `account_name` when the agent's soft-phone session is in another account of the tenant, which is never rehydrated here (the join upsert's rehydrate arm matches the account as well as the kind and campaign: `joinSoftphone`'s `softphone_elsewhere`), since every route on it is scoped to its account. `account_name` is best-effort (NULL when the read failed). With the flag off it only rehydrates an existing live soft-phone session in this account (the internal handler's `rehydrate_only`); else 403 `softphone_disabled` |
| `POST /softphone/calls` | `softphone.dial` | `{ session_id, to, caller_id?, campaign_id? (null = untagged), fields?, overrides?: { dnc_note?, hours_note? }, callback_of_inbound_call_id? }` → 201 `AgencyManualCall`. A `dnc_note` counts only for a supervisor, or an agent while the account's `agents_may_override_dnc` is on (else 403 `dnc_override_not_allowed`, SEC1); an override dial past the person's day's cap is 429 `dnc_override_limit_reached` with `limit` and `window_hours`, checked in step 3's transaction under a per-person lock (SEC3). A number another dial of the account is placing or on (pacing, a pooled dial, another agent) is 409 `customer_being_called` (SEC7, SEC9). With the account's setting **Every call must belong to a campaign** on (`docs/call-log.md` §5), a dial with no `campaign_id` is refused `409 campaign_required`, whoever dials, before the call details are judged. `callback_of_inbound_call_id` is the Missed inbound call the dial rings back: kept on the call only when it is a Missed row of the account from the number dialled, else dropped without refusing the dial, a string that is not an id included (CL15, `docs/call-log.md` §4) |
| `PATCH /softphone/calls/:id` | `softphone.dial` | `{ fields?, notes? }` while live or awaiting an outcome → the row (`fields` per §3: omitted, or `{}` with no call fields in force, is unchanged) |
| `POST /softphone/calls/:id/hangup` | `softphone.dial` | → the row; a supervisor may act on behalf |
| `POST /softphone/calls/:id/disposition` | `softphone.dial` | `{ code, notes?, callback_at?, fields? }` → `AgencyManualCallDispositionResponse`; a supervisor may act on behalf. The same code again is a replay: notes and callback last-write-wins, and a corrected callback moves the `next_attempt_at` of the contact this call settled while it is still `pending` on that code (`rescheduleFromManualReplay`, as the station's replay moves its contact through `releaseFromDisposition`); no DNC mark, settlement or claim release repeats, and its audit row carries `replay: true` |
| `POST /softphone/calls/:id/dnc` | `softphone.dial` | `{ reason? }`: the call's account, always (`scope: 'account'`, SEC5; the campaign case of CL6 is superseded); never tenant-wide |
| `GET /softphone/calls` | `softphone.dial` | own calls; the account's with supervise. Query: `limit` (1–100, default 50), `cursor`, `agent_user_id` (an agent naming another agent: 403), `campaign_id` (uuid or `untagged`), `status`, `outcome`, `disposition_code`, `phone` (digits, suffix match), `contact_id` (the roster contact the call matched, claimed or linked, settled calls included: `idx_agency_manual_calls_contact_history`; an agent still sees only their own calls), `from`, `to` (exclusive). Rows carry `agent_name`, the media leg's `analysis_status` and, beside a `pending` one, `analysis_delay` (`vendor_unavailable` while the AI service refuses, decision AD1). Since 2026-11-22 the console's lists do not read it (the account's is All calls, the agent's is My calls: [`call-log.md`](call-log.md) §7); a roster contact's soft-phone calls (`contact_id`) and app builds from before then do |
| `GET /softphone/calls/:id` | `softphone.dial` | `AgencyManualCallDetail`: the call (contact context, prior attempts, `agent_name`), `dispositioned_by_name`, the override notes, `call_availability`, and — with supervise only — the media leg (recording, transcript, AI analysis) with the attempt detail's entitlement strip (`allow_recording`, `analyze_calls` of the account). An agent reading their own call gets the call record with `media: null`: a call's media is `agency.supervise`'s, as a campaign call's is (`rbac.ts`); the internal handler and the public route both withhold it |
| `GET /softphone/calls/:id/recording` | `agency.supervise` | the bytes through the authenticated proxy (no signed URL), range forwarded; 403 `capability_disabled` without `allow_recording`; 404 `call_never_placed` / `call_purged` / no recording; any call of the account. An agent's own call is refused too (RBAC 403; the internal handler refuses a non-supervise actor itself) |
| `GET /softphone/settings` | `softphone.dial` | `{ settings, campaign_required, outcomes_template }`: `campaign_required` is the account's "Every call must belong to a campaign", under which the untagged settings are not used and the page greys them; `outcomes_template` is what "Follow campaign template" gives (the template it follows, or null for the built-in outcomes, and the catalog), sent whenever campaign templates are on, whether or not the soft phone sets its own list; `null` while they are off (CT11, CT21) |
| `PUT /softphone/settings` | `softphone.manage` | the whole row; answers `{ settings, outcomes_template }`; 400 `settings_invalid` with `details[].path` (`disposition_catalog[i].code`, `call_fields[i].key`, `default_caller_id` not one of the account's numbers, `analysis_profile_id` not an active profile of the account, …) |
| `POST /sessions/:id/softphone` | `softphone.dial` | switch a campaign session to the soft phone (§4.2), queued while reserved, on a call or in wrap-up; `wrong_session_kind` on a soft-phone session |
| `POST /sessions/:id/softphone/return` | `softphone.dial` | back to `available`, or withdraw a queued switch; 409 `manual_call_live` (with the call) while a call is live or awaiting its outcome; 423 `tenant_read_only` for a started break while the account is on hold (`tenant-access.md` TA51) |

The two switch routes take the session routes' guard (`requireOwnedSession`: the caller's own
session, else 404; a left session 409 `session_ended`). The campaign session routes answer 409
`wrong_session_kind` on a soft-phone session: `available`, `break`, `break/cancel` and
`force-available` (`available` and `force-available` also 409 `manual_call_live` with the call
while one is live or awaiting its outcome, and so does `break` with another reason from the soft
phone's break, which would leave the call behind; `force-available` answers the state it actually wrote:
`available`, `break` for a queued break, `offline` when the station is gone). `break/cancel` on a CAMPAIGN session
cancels a queued switch to the soft phone like any queued break. `leave` and `station-token` work
on a soft-phone session; `leave` is refused while a call is live. The campaign join answers 409
`session_on_softphone` with the session's `session_id`, `account_id` and `account_name`, the same
shape as the soft-phone open's (`leave` is scoped to the session's account, so the console closes
it with that one). New station frame: `manual_call { call: AgencyManualCall }`.

Audit (`platform_audit_log`, resource types `agency_manual_call`, `agency_softphone_settings`, and
`agency_session`), each with the real actor and `campaign_id` set to the tag:
`agency_manual_call.placed` (session, `dnc_overridden` / `hours_overridden` flags),
`.dnc_overridden` (the note, the `dnc_entries` id and `allowed_by`: `supervisor`, or `agent` under the account's setting, SEC1), `.hours_overridden` (the note), `.hung_up`
(only when a hang-up was issued: none for a call that had already ended, nor for a live row this
process does not hold, a crash's leftover the orphan sweep ends),
`.dispositioned` (code, `replay`), `.dnc_marked` (scope, `dnc_recorded`; never the number), each
with `on_behalf` when the call was another agent's; and, when Mark DNC or a `suppress` outcome
recorded a NEW `dnc_entries` row (not on a replay, not for a number already listed at that
scope), the DNC trail's own `dnc_entry.created` (resource type `dnc_entry`, the entry id;
`manual_call_id`, scope, `disposition_code` for an outcome), as the station's mark writes it;
`agency_softphone_settings.updated` (`changed` keys); `agency_session.softphone_started`
(from-state, `queued`, `applied`) and `.softphone_ended` (from-state, `withdrawn`, `via`, §4.2);
`agency_session.joined` (`kind: softphone`) for the soft-phone session. Notes and
call-field values never go in `details`. The campaign activity trail offers the session and
manual-call actions (not the account-wide settings one) and the reaper's `audit_logs` events
`agency_manual_call.orphaned` / `.lapsed`, which carry the tag in `event_data.campaign_id`.

## 7. Console

- **`/dialer/phone`** (`SoftphonePage`): the soft phone, a fourth agent nav item ("Soft phone",
  shown when the flag is on and the caller has `agency.softphone.dial`). The route is gated like
  `/station`; the page reads the soft-phone flag itself (finish mode, below). Since the agent
  station redesign (`docs/agent-station.md`, AS1) it is the station soft phone's own screen
  (`SoftphoneScreen`, below under "The station") in the station's frame: the agent nav ("My work",
  My calls, Soft phone, …; locked while a call is unsettled) and the listening notice in the top
  bar, the band (Dial a number, Calling, On call, What happened?), and **Close soft phone** bottom
  right while nothing is dialled (hidden, with "Finish your call and save what happened first.",
  while a call holds the page). Recent calls carry their day: Today, or a date, with the time.
  Every line it says is the station's own words keyed on a code (AS15): refusals, the dial pad's
  reasons, Save's blocks, announcements and the override dialog; a code the console has no words
  for gets "That did not go through. Try again in a moment.", never the server's sentence.
- **Need help and supervisors' messages on `/dialer/phone` (LF39).** The page's socket is a station
  socket like the station's (`/proxy/agency/station`). The console sends no `client` parameter, so
  the server takes it as `web` (`DEFAULT_STATION_UPGRADE` in `apps/server/src/agency/
  station-upgrade.ts`), and a `web` station has `floor_assist` without declaring it; so it hears `ready.help`, `help_answered`, `help_cleared` and
  `supervisor_message`, and runs them through the station's reducer. The top bar has the station's
  **Need help** after the agent nav and the listening notice (`SideNeedHelpButton`, the station's
  soft phone and inbound views use the same): shown while `agency_floor_assist_enabled` is on and
  the socket is open, raising in any state of the call (the server takes a raise on a soft-phone
  session in any state, AS5) and cancelling with the same button; its states, words, refusals and
  announcements are the station's (`useStationHelp`, LF24). The supervisor line under the band is
  the station's too (`SupervisorBanner`): a message, one at a time with the rest counted and OK
  showing the next, else what became of the request or why the press was refused; each message
  and each change of the request is said once in the page's polite region (`FloorAssistAnnouncer`).
  Messages show whatever the console's flag map says, as on the station (the server sends them
  only while the account's flag is on).
- **Telemetry for Need help and messages (LF39, amendment 2).** In `analytics/events.ts`, sent by
  `utils/agency/helpTelemetry.ts`: raised, answered, expired and cancelled at most once per request
  (`raised_at`), refused once per refused or failed press.
  - `agency_help_raised` (`surface`: `softphone` on this page and the station's soft phone view,
    `inbound` on an inbound call, `station` on the campaign's screens): the first raise answer
    naming a `raised_at` not yet reported, on screen or not when it lands. A `ready.help` or a frame
    never sends it.
  - `on_call` (raised and `agency_supervisor_message_shown`) is what the screen shows: on the
    campaign's screens, the call bridged (the dialler sends `reserved` then `bridged`, never an
    `agent_state` of `on_call`) or its outcome owed; on an inbound call, connected or owing its
    outcome, not while it is offered; on the soft phone, its call connected or owing its outcome,
    never while dialling or ringing.
  - The end events come from the frames, only for a request in scope when the frame landed: the one
    on screen; with nothing on screen, a raise in flight (pressed, its reply not back), for any
    request it names except the one the station last saw end (`helpEndedAt`) and one raised more
    than 60 s before Need help was pressed on the server-aligned clock (`HELP_IN_FLIGHT_WINDOW_MS`:
    a request this page never showed, which the server expires before answering the new raise);
    or one the agent pressed Cancel for (from the press), even after the cancel's reply and a new
    raise put another request on screen. The reducer hears every `help_answered` and `help_cleared`,
    about the request on screen or not, without changing the screen, and keeps the last 32 in
    `helpFrames` with a growing `seq` and the scope decided as each landed (`helpRaisingSince` holds
    the raise in flight, `helpCancelsPressed` the last 16 requests the agent pressed Cancel for); `useStationHelp` reads every entry past the last `seq` it read, so frames
    that land in one render (the server sends `help_answered` and `help_cleared` back to back) all
    count, in order. A raise whose reply failed (no answer, 5xx) is no longer in flight, nor is one
    whose answer came back, so a later frame for another request sends nothing, though the screen
    still shows it (LF24).
  - `agency_help_answered` on `help_answered` (`how` from the frame), or on `help_cleared
    { answered }` with `how: 'unknown'` when no `help_answered` was sent; `agency_help_expired` on
    `help_cleared { expired }`; `agency_help_cancelled` on `help_cleared { cancelled }`, never on the
    cancel's reply (`help: null` whether it won or lost). One end event per request; a cancel that
    lost the race to an answer sends answered. `session_ended` sends nothing.
  - `agency_help_refused`, from the request's own failure only (never an error thrown while
    handling its answer): `network` when no response came back (`fetch` threw, or the sign-in token
    could not be had before any request went, as offline), `other` for an answer that could not be
    read or a 2xx with no usable `help`, which the station treats as a failed press;
    `agency_supervisor_message_shown` once per message id.

  The app sends the same names by the same rules.
- **Dialing.** Digits by click or keyboard; paste normalises `+91`, `00`, a trunk `0` (also a
  bracketed `(0)` after a country code, `+44 (0)20…`), spaces and `tel:`; typing drops a leading
  trunk `0` (the field reads after the country-code chip) and turns `00` into `+`; Enter calls.
  One dial is in flight at a time (a ref, not only the disabled button), so a double-click or
  Enter on top of a click places one call. Redial fills the pad and focuses Call rather than
  dialling at once, so a misclick never rings a customer. "Log to" is locked once a call is
  placed; a closed calling window under it reads "(campaign time)" and "may need a reason", since
  the dial checks the contact's timezone when the number is on the roster (SP2). A
  `fields_invalid` refusal at Call marks the fields it names (`fields.<key>` or `<key>`).
- **Every call must belong to a campaign** ([`call-log.md`](call-log.md) §5, CL22). When the
  bootstrap says `campaign_required`, the station's box reads "Save this call to (required)",
  "Not in any work" is not a choice, and Call stays off with "Choose the work to save this call
  to." until one is chosen. A redial of a call saved to no work leaves the box empty and says
  "This call was not saved to any work. Choose one to call again." An agent in no running work
  gets, in place of the pad, "You are not in any work that is running, so you cannot dial. Ask
  your supervisor to add you to one." The server refuses a dial with no campaign whatever the
  pad does (`campaign_required`), and that refusal re-reads the bootstrap.
  Single-key shortcuts are ignored while typing in a field or a focused `<select>`. On a call the letters are the
  station's: `M` mute, `N` notes, `C` callback, `D` the Mark DNC confirmation; in Ready every key
  that means anything is a dial character, and `D` is not one.
- **Audio.** On `/dialer/phone` the playback context is warmed and the microphone probed on the
  agent's first gesture on the page, so the permission prompt never lands mid-call. The mic opens
  when dialing starts and sends only once bridged; it is released when the call ends. The audio
  rides the station socket in the console's format, binary A-law (`media=alaw8`) unless the
  tenant's `agency_console_alaw8` flag is off ([`architecture.md`](architecture.md), "Browser leg
  media"), the same as a campaign call. The ringback
  is generated in the browser (400 + 450 Hz, ring-ring). While ringing, Mute silences only the
  ringback ("Mute ring"); the microphone's mute is separate, and answering with the microphone
  muted is announced assertively. The SP3 warning shows while ringing unless the call's
  `can_cancel_ringing` is `true` (§1); hang-up is hold-to-confirm (or `E` twice).
- **Outcome.** The outcome pad uses the tagged campaign's catalog (from `taggable_campaigns`,
  else bootstrap's `call_campaign` for a campaign that can no longer be tagged), else the
  soft-phone catalog, else the built-ins, with the station's rules (keys 1–9, required notes,
  callback times). Notes the agent cleared are sent as `notes: ''` with the outcome (the pending
  autosave is cancelled at Save, and an absent `notes` keeps the stored text); notes never touched
  are left out. An
  unsettled call blocks the next dial; the dial-pad column shows "Without one, it closes in m:ss" from
  `outcome_due_at` before the call lapses to `no_disposition`.
- **Call details.** A yes/no field nobody has answered reads "Not answered", never "No". The
  fields form is hydrated from the call and saved debounced (700 ms). Until
  the field set has loaded (for example a reload where the `manual_call` frame beats the
  bootstrap) the console sends no `fields`, so stored values are never wiped; on the server an
  omitted `fields` is "unchanged", and `{}` clears only when the account has call fields.
- **Finish mode (the flag turned off).** With `agency_softphone_enabled` off, an agent with a
  soft-phone session or an unsettled call keeps what finishes it: the live call, hang-up, the
  outcome pad and notes, and Return to campaign or Close soft phone; the dial column shows "The
  soft phone has been turned off for this account. Finish this call; you can't start new ones."
  instead of the pad (and, with nothing left, that no new calls can start), and typing, paste,
  redial and Enter start nothing. The console enters it when its flag map says off, when the
  bootstrap's `softphone_enabled` is `false`, or when a dial is refused `softphone_disabled`.
  `/dialer/phone` therefore reads the flag itself rather than through a route `RequireFlag`:
  with it off the page rehydrates only an existing soft-phone session (reading the bootstrap
  first, never opening a new one; the server's `rehydrate_only` serves a session in this account)
  and is "Not available for your account" otherwise. The one session it cannot rehydrate is one in
  a sibling account of the tenant (one live session per agent, across tenants since OS1; the bootstrap's
  `session.account_id` names where it is): the page says the soft phone is open in another
  account, reads that call in that account, says a supervisor can save an owed outcome, and can
  close it, with the session's own account (`leave` is scoped to it). The station shows the soft phone in place on `break/soft_phone`
  whatever the flag map says; only the switch to it needs the flag on.
- **Calling hours and destinations (SEC11, SEC13, SEC14).** An `outside_calling_hours` refusal
  that is not `overridable` for this caller (outside the ceiling, or an agent outside the window)
  opens no dialog: the pad says when calls can be made, or that only a supervisor can call now. A
  `destination_not_allowed` refusal says the country (or the blocked range) and offers nothing.
- **Who may override a DNC hit (SEC1).** `dnc_override_not_allowed` opens no dialog: the pad says
  "Only a supervisor can call this number. Ask your supervisor to place the call." A supervisor's
  override past the day's cap (`dnc_override_limit_reached`, SEC3) closes the dialog and says so.
- **Overrides (SP1, SP2).** A `dnc_listed` or `outside_calling_hours` refusal opens a dialog that
  shows what matched (the DNC entry's scope, reason and date; the window, timezone and next
  opening), says the call is logged with the agent's name and note, and requires a note of 10–500
  characters before "Call anyway". "Don't call" is the dialog's primary action and "Call anyway"
  the secondary one. A campaign entry an untagged call met is named "One of this account's
  campaigns". A second refusal of the other kind keeps the first note.
  `dnc_unavailable` and `dial_failed` are plain errors with no override; `contact_in_flight` says
  the campaign is calling that customer right now. `customer_being_called` (SEC9) says "This customer is
  being called right now. Try again when that call ends."
- **Opened with a number (a Missed inbound call's Call back, `docs/inbound.md` §8.4).**
  `/dialer/phone` reads a prefill from history state, never the URL (`utils/softphone/prefill.ts`):
  the number goes on the pad as Redial puts it (Call takes focus, nothing is dialled) and the
  campaign is preselected as "Log to" when the agent may log to it (`presetCampaignId`, the
  station's mechanism), else the call is untagged. A call that is live or owes its outcome keeps
  the screen; the number is filled once it settles. Every rule of a typed number applies, the DNC
  check and its override note included (SP1). Live on a campaign, the page shows its
  `session_on_campaign` screen and the prefill is not carried through the switch. The prefill also
  carries the Missed row's id (`inboundCallId`): the first dial of that number sends it as
  `callback_of_inbound_call_id`, so the call is linked to the missed call it answers (CL1, CL15);
  a dial of any other number sends none. The Call log's To follow up rows and the inbound Call
  page open the soft phone the same way.
- **Inbound calls (a stopgap).** An agent on the soft phone is on `break/soft_phone`, which is
  never offered an inbound caller, and a caller nobody on a campaign station could take overflows
  at once to a Missed row ([`inbound.md`](inbound.md) §4.3, §5.1); taking one on the soft phone is
  P3's (§12, "Remaining"). So that a call that never rang does not read as a fault, the dial
  column says so under Call while the soft phone is ready to dial (not during a call, not in
  finish mode): "Customers who call us do not ring here." then "Open today’s work to take them." on
  `/dialer/phone`, or "Go back to your calls to take them." on a campaign switched to the soft
  phone (the screen's `inboundNote`, `role="note"`, never announced). It shows while the account's
  `agency_inbound_enabled` flag is on: whether the account has a route or a linked number is read
  only with `agency.inbound.write`, so an agent cannot see it, and no read was added for a note.
  The agent app's Phone tab has no such note yet.
- **The station (SP7).** **Dial a number myself** in ⋮ More, or **I dial the number** on Start of
  day (the redesign, `docs/agent-station.md`). While the agent is reserved, on a call or in wrap-up
  the switch is queued: a chip "Dial a number myself after this call" with ✕ cancels it. When
  `agent_state` reports `break/soft_phone` the soft phone renders in place on the same socket and
  microphone, with the campaign preselected as the tag, in the station's frame and band and in its
  look (`StationSoftphone`, AS1): **Dial a number** is the number box, a big keypad and Call (faded,
  with the reason in the station's words, until it can dial), "Save this call to" and "Call from",
  the call details and My recent calls, with **Back to my calls** bottom right (hidden, with the
  reason, while a manual call is live or awaiting its outcome) and Finish work in ⋮ More;
  **Calling** is the station's customer card (the number dialled, and the roster contact's name and
  facts when the number is on the tag's list, read with the tagged campaign's `context_display`:
  the name by the domain's one rule, `customerNameFrom`, and its chosen facts when it has them,
  agent station AS19, `docs/agent-station.md`; a phone-typed fact follows the tagged campaign's own
  `phone_display`, `AgencySoftphoneCampaign.phone_display` on `taggable_campaigns` and
  `call_campaign`, whatever campaign the station is on, while the dialled number shows as typed,
  AS19 S3(b); since AV2 and AV3 the server sends an agent the contact's `context` and earlier
  calls already cut and masked by the tagged campaign's "What agents can see", `decisions.md` AV), the SP3 warning while ringing, Mute ring and End
  call held (or `E` twice); **On call** adds Last calls, the note and the call details; **What
  happened?** is the station's outcome tiles and follow-ups with Save bottom right, faded until it
  can save, and Don't call again asked first. The keys are the soft phone's. The ordinary End break
  and the station's own shortcuts are suspended. After a reload during a soft-phone break the
  station reads `session.on_softphone` from the bootstrap. A switch or return refused
  `dial_failed` (the agent state store did not take the write) says the agent's status did not
  change, not that a call was not placed (`refusalCopy`'s `status` context). `/dialer/phone` shows
  the same screen with its own way out.
- **Joining a campaign with the soft phone open.** The join's 409 `session_on_softphone` screen
  offers **Close the soft phone and join** (`useStationJoin.closeSoftphoneAndJoin`): it reads the
  soft-phone bootstrap first and closes nothing while a call there is live or owes its outcome
  (`leave` refuses only a live one, and an owed outcome would lapse), saying to finish it on the
  soft phone; otherwise it leaves the refusal's `session_id` (`POST /sessions/:id/leave`; a session
  already gone counts as closed) and joins. A session in a sibling account is read and left with
  its own account: the refusal's `account_id` (the bootstrap's `session.account_id` when a refusal
  names none). The close is `closeSoftphoneSession` (`pages/agency/softphone/`), so every way of
  closing the soft phone for something else decides alike. "Open the soft phone" stays as the second way. The soft
  phone is not closed when the agent navigates away (a reload, StrictMode's double mount and a
  second tab make an unmount a poor signal); the nav says it stays open instead.
- **Live on a campaign (`session_on_campaign`).** `/dialer/phone` offers **Use the soft phone**
  on that campaign session and goes to its station, which shows the soft phone in place (§4.2). The
  session may be in a sibling account (the refusal's `account_id`): every route on it, and the
  station that shows the soft phone, are scoped to that account, so the switch is sent with it and,
  once taken, the console moves to that account (`setActiveAccountId`, what the account switcher
  does) before going to the station; the soft phone then runs wholly in its session's account, and
  "Open <campaign> in <account>" moves the same way. The screen names the account ("You are on
  <campaign> in <account>, ready for calls.") and says the switch takes the agent there. When the
  account is not in the console's account list it says "You are working on <campaign> in
  <account>. Go to that account to use the soft phone there." ("another account" when the refusal
  has no name) and offers no switch, since one could not land. A refused switch keeps the
  console where it is and says why (`refusalCopy`'s `status` context).
- **Every screen before the soft phone opens** (opening, did not open, open in another account
  with the flag off or on, still on the calls) is the station's frame, band and words, as the
  station's own join screens are (`JoinFrame`): the remedy bottom right, the way home bottom left,
  the copy `SOFTPHONE_PAGE_COPY` (`utils/agency/sideViewCopy.ts`) keyed on a state or a code. A
  refusal is said by `refusalCopy`; a close that fails by `SOFTPHONE_CLOSE_COPY`; nothing shows a
  server's sentence or an exception's message (`closeSoftphoneSession` returns the code,
  `useSoftphoneSession`'s error the refusal).
- **The soft phone open in a sibling account (the flag on here).** `POST /softphone/sessions`
  refuses `session_on_softphone` with that session's account (§6), and `/dialer/phone` says "Your
  soft phone is open in another account", naming it (the refusal's `account_name`, else the
  account list's). **Close it and open the soft phone here** runs `closeSoftphoneSession` with the
  refusal's `session_id` and `account_id`, as the campaign join does: while a call there is live
  or owes its outcome it closes nothing and says to finish it there; otherwise it leaves that
  session and opens the soft phone here. When the account is in the console's account list, **Use
  the soft phone in <account>** moves the console to it (`setActiveAccountId`, what the account
  switcher does), where the page rehydrates that session; it is the primary action while a call
  there is unfinished.
- **Live floor.** A campaign agent on `break/soft_phone` reads "Soft phone" on the floor and in its
  drawer (`floorStateLabel`), never "On break · soft_phone", and is exempt from the 30-minute
  long-break flag. Whether they are on a call right now is not in the floor's data
  (`AgencySupervisorAgent` carries the session's state and reason only).
- **Supervisor.** The account's soft-phone calls are in **All calls** in the agency sidebar
  (`/agency/calls`, `agency.supervise`; [`call-log.md`](call-log.md) §7), with the Soft phone
  chip on: the campaign Call log's table over the whole account, with a Campaign column, a
  Campaign filter ("No campaign" lists the calls logged to none), the Soft-phone status filter
  and the DNC / hours override badges. It took the place of the **Soft-phone calls** list on
  2026-11-22 (CL34): `/agency/softphone` redirects to it with the chip on. That list's stats
  strip and Summary column are not on All calls. The call detail
  (`/agency/softphone/calls/:id`, unchanged) reuses the call view (summary, sentiment, custom dimensions, recording,
  transcript) plus the outcome, who saved it (with the on-behalf marker) and the agent's call
  details, each labelled with its source (Agent / AI), and any override note with the DNC entry it
  overrode as the agent saw it (reach, reason, date: the detail's `overrides.dnc_entry`), never as
  an id. Without the media it shows the record alone and says why from `call_availability`: never
  placed, purged, or (`available` with `media: null`, a caller without `agency.supervise`) that the
  recording and analysis are available to supervisors. Each campaign's **Call log** lists the
  soft-phone calls logged to it beside its dialler calls, in one list with type chips ("All ·
  Dialler · Soft phone"; CL11, [`call-log.md`](call-log.md)); the old view's path,
  `/manual-calls`, redirects to `/attempts?type=soft_phone`. **Settings → Soft phone** (`agency.softphone.manage` to edit, read-only
  otherwise): the untagged outcome list (while campaign templates are on, "Follow campaign template
  (<name>)" or "Set for the soft phone", CT11: Follow reads "Calls not logged to a campaign use the
  outcomes of <template>, the account's (or organisation's) default campaign template", or "… use
  the built-in outcomes" when no template is the default; which of the two is chosen comes from the
  soft phone's own list, empty or not), the call fields editor (keys locked once saved), summary
  profile, recording, default caller ID, and the **Do-not-call list** card's switch "Agents may call
  numbers on the do-not-call list" (`agents_may_override_dnc`, off by default; applies to every
  soft-phone call, logged or not, so it stays usable while every call must belong to a campaign;
  SEC1). While the account's **Every call must belong to a campaign**
  is on (Settings → Calls, [`call-log.md`](call-log.md) §5) the untagged settings, the outcome list's
  template choice included, are greyed with "Not used while every call must belong to a campaign.";
  the call fields still apply to every call.
- **Campaign results** (SR1–SR10, [`decisions.md`](decisions.md)). A tagged call is counted on its
  campaign by one definition (`db/repositories/agency/softphone-campaign-sql.ts`): placed
  (`dialed_at` set), connected (outcome `connected`), reached a person (bridged, coded neither
  voicemail nor `no_disposition`), `created_at` in `[from, to)`. Insights' `calls.softphone` and
  `/stats` `softphone` (lifetime) serve the three counts and the placed calls' talk time; the
  Calls tab and the Overview show them as the **Soft phone** column of the campaign's **Calls by
  type** table, beside the dialler's and inbound's and an **All calls** total of the counts
  ([`call-log.md`](call-log.md) §6), and each Analytics card shows the soft phone's connect rate
  (reached ÷ placed). They are never inside the dialler's connect rate, which is then labelled
  "Dialler connect rate"; the dialler and the soft phone together are the **Outbound connect
  rate** ("All calls connect rate" until 2026-11-22, CL7). They show while the flag is on or
  when the counts hold any call. The campaign call export (`attempts.csv`) carries the tagged calls
  as `soft_phone` rows (its `source` column; the call details and override notes are not
  exported, as its preamble says; a call back names the missed inbound call it answered in the
  trailing `callback_of` column), and the Call log names them beside its Export button by the
  same rule; the campaign report draws the same Calls by type table and labels the dialler's
  rate when the window holds any. Untagged calls are in no campaign's results.
- **My calls** lists the agent's soft-phone calls with their other calls, under the Soft phone
  chip (CL9; `?view=softphone`, the old tab's URL, opens it). A number is shown as the call's
  campaign allows: the server masks it there (CL32); a call logged to no campaign shows it.
- **Roster contact detail.** Where the flag is on and the caller holds `agency.supervise`, a
  "Soft-phone calls" section below the attempts lists the soft-phone calls that matched the contact
  (`GET /softphone/calls?contact_id=`), each saying whether it claimed the contact and opening the
  soft-phone call's detail. Below supervise the section is not shown: the list would hold only the
  caller's own calls, and "none" would be untrue when a colleague called the number.
- **DNC page.** Where `agency_softphone_enabled` is on, its copy says exactly what the soft phone
  reads (a tagged call the tag's scopes; an untagged one the workspace's, its account's and any of
  the account's campaigns'), with an audited override (SP1; supervisors only unless the account
  allows agents, SEC1), and the account and campaign scope
  tooltips say the soft phone honours them; where it is off, the page does not mention the soft phone.

### The agent app

The agent mobile app (`apps/mobile`, [`mobile.md`](mobile.md), "The soft phone") has the agent's
soft phone, on the same routes and the same `manual_call` frame; the server has nothing of its own
for it. Rulings M2–M6 (`decisions.md`, 2026-11-01).

- **The Phone tab** shows when the bootstrap answers 200 and `softphone_enabled` is on, or there is
  a session or call to finish there, or the phone hosts a soft-phone session or a campaign on the
  soft phone. A 403 hides it. "Open the soft phone" is an explicit tap that asks for the microphone
  and notifications first; the session this phone hosts, or its campaign on the soft phone with
  an unsettled call, is resumed without one. A session open on another device (the console, or
  another phone) is never taken silently: the app offers "Use it on this phone", since taking it
  moves the station socket, and any live call's audio, to the phone. The open is the same `POST /softphone/sessions`; the app's
  `X-Client` gets the mobile station intervals and its socket `client=mobile&media=alaw8`.
- **Parity with the console.** Everything above that an agent uses: the rail, the pad, paste
  cleaning, one dial in flight, redial that fills, "Log to" and "Call from" locked once placed,
  call details (never sent before the field set has loaded; 700 ms autosave), notes `''` versus
  omitted (a refused outcome carried nothing, so the notes typed since the last save are sent by
  their own route again), the outcome pad with the catalog rules and the countdown, finish mode, the DNC and
  hours overrides that keep the first note, every refusal's copy, Mark DNC, recent calls,
  hold-to-confirm hang-up with the SP3 warning, Mute ring versus the microphone's mute, the
  station in place (SP7) with the queued switch, its pill and Return to campaign, "Close the soft
  phone and join" (`closeSoftphoneSession`, read in the session's own account first), and My
  calls' Soft phone chip (the agent's own calls from `GET /proxy/agency/my-calls`, which carries
  no media; [`call-log.md`](call-log.md) §7); the contact's card on a
  tagged call, by the tagged campaign's `context_display` and its own `phone_display` (agent
  station AS19 S3(b), S4; the server strips and masks the contact for an agent since AV2, AV3); Need help and supervisors' messages on the Phone tab and the station's
  soft phone alike, as on `/dialer/phone` (LF39 (a); [`mobile.md`](mobile.md) "Floor assist").
- **Every call must belong to a campaign** in the app ([`call-log.md`](call-log.md) §5): with
  `campaign_required` the picker reads "Log to (required)", "Not logged to a campaign" is not
  offered, Call says "Choose a campaign to log this call to." until one is chosen, a redial of a
  call logged to none says "This call was not logged to a campaign. Choose one to call again.",
  and an agent on no running campaign sees "You are not on any running campaign, so you cannot
  dial. Ask your supervisor to add you to one." in place of the pad. An older build still offers
  "Not logged to a campaign" and shows the server's refusal.
- **Call back from a Missed row** ([`mobile.md`](mobile.md) "Missed calls"): the console's prefill
  (`SoftphoneActions.callBack`: the number, the campaign the missed call is filed under as "Log to" where taggable (a matched caller's own, else its route's campaign for unknown callers), the
  Missed row's id for the dial's `callback_of_inbound_call_id` (CL15), Call focused, never
  dialled; an open override prompt closed, as on a redial), and the dial's
  `agency_softphone_call_placed` carries `entry: 'inbound_callback'`. While the soft phone cannot
  take it (not open here yet, a call on screen, finish mode) the app holds the number for at most
  five minutes (time behind a call on screen does not count) and drops it on any session change
  but the first session to open after it, when another device takes the session, or on a workspace
  change; with the soft phone open on another device or account it keeps nothing.
- **Ringback** is made in the app's voice engine (`packages/agent_audio`, `setRingback`), to the
  console's tone and cadence, mixed into the playout frames so any early media is still heard.
- **What differs.** No keyboard shortcuts. The calling-hours prompt shows the window as the server
  states it and the next opening as time from now plus the phone's clock (no IANA time-zone
  database on the phone). A session in a sibling account is reached by switching account, never
  switched in place. While a soft-phone call is live the app holds the agent on its screen; an
  owed outcome keeps the other tabs closed and a sign-out waiting.
- **Liveness.** A phone silent mid-call is dropped (M1, §4.1 step 9). A ringing call whose phone
  changes network therefore ends, and on a carrier that cannot cancel a ringing call (SP3) the
  customer's phone may keep ringing; accepted.

## 8. Not built (yet)

Call details in the analysis prompt (needs a `context_pending` job hold), a callbacks list, DTMF,
per-campaign call fields, a "every call must be tagged" setting, transfer and conference.
The agent app has no DTMF and no recordings; the supervisor's lists and Settings → Soft phone
stay on the console.
