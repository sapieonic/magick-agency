/**
 * The actions and resource types actually written to `platform_audit_log`.
 *
 * There are no super-admin or notification-preference actions here: super-admin
 * writes `super_admin_audit_log`.
 *
 * A write that is not in this catalog is a type error on
 * `CreateAuditLogInput.action`, so a filter offering an action this service
 * never writes cannot arise from this list.
 *
 * These arrays are not mirrored anywhere. `audit/platform/vocabulary.ts` labels
 * every value here and `GET /audit-log` SERVES that list on the response it
 * filters, so adding an action or a resource type to this file is the whole
 * change: the vocabulary is exhaustive against these arrays at compile time (and
 * in `test/unit/audit/platform/vocabulary.test.ts`, since vitest does not
 * type-check), and no client has a copy to update.
 */
export const PLATFORM_AUDIT_ACTIONS = [
  'agency_campaign.started',
  'agency_campaign.paused',
  'agency_campaign.resumed',
  'agency_campaign.stopped',
  // A retry campaign authored from a finished (or stopped) campaign's results;
  // the retry is a new campaign row, never a mutation of the parent. The
  // internal handler records the child's own `agency_campaign.created` in
  // `audit_logs`, but only the retry route knows the act was a retry, which
  // parent it came from, and which selector the supervisor chose. Without this row the parent's trail
  // says nothing happened on the day someone re-dialled 812 of its contacts.
  'agency_campaign.retry_created',
  // Archived campaigns (AR1–AR7): a draft or stopped campaign taken off the Campaigns page, and
  // put back. Written by the public archive and unarchive routes on success only; `details` carry
  // `{ campaign_id, status }`. Only here, not in `audit_logs`: the public layer alone knows who.
  'agency_campaign.archived',
  'agency_campaign.restored',
  // Contact assignment (CA10): the campaign's `assignment_mode` changed (only while draft
  // or paused). Written by the public PATCH route on success only; `details` carry
  // `{ campaign_id, from, to }`. Sending the stored mode again is not a change.
  'agency_campaign.assignment_mode_changed',
  // A campaign's configuration changed (IN8). Written by the public PATCH route on
  // success, one row per PATCH that changed anything; `details` carry `{ campaign_id,
  // fields, changes }`: every changed field's name, and `{ from, to }` for the small
  // ones (scalars, short lists). JSON fields (retry policy, catalog) are names only.
  'agency_campaign.config_changed',
  // The roster upload (IN8, `agency/agency-ingest-audit.ts`): a committed upload job was
  // created (the uploader; details: job, file name, mode, duplicate rule), and it ended
  // (the system actor; details: status, rows read, accepted, rejected, duplicates, error
  // code). `_failed` covers a cancelled job too (`details.status`). A dry run writes none.
  'agency_campaign.roster_upload_started',
  'agency_campaign.roster_upload_completed',
  'agency_campaign.roster_upload_failed',
  // The roster-clear route retired the roster, or could not confirm whether it had
  // (`details.roster_state`). Only reachable with `AGENCY_ROSTER_REPLACE_ENABLED` (B15).
  'agency_campaign.roster_cleared',
  'agency_session.joined',
  'agency_session.left',
  'agency_session.break_started',
  'agency_session.break_cancelled',
  'agency_session.force_available',
  // The soft phone's switch from a campaign session and back (docs/softphone.md §4.2,
  // SP7). Their own actions rather than `break_started` / `left`: the switch is entered
  // only through the soft-phone routes, and a supervisor reading the campaign's trail is
  // asking "when was this agent off the campaign, dialling by hand" — `details` carries
  // the from-state and whether the start was queued behind a call or wrap-up.
  'agency_session.softphone_started',
  'agency_session.softphone_ended',
  // Mode B (IQ67): the server ended an agent's `away_ring` (their phone stopped ringing for
  // inbound callers): `details.reason` is the `ring_off` reason (`ring_missed`, `max_age`,
  // `flag_off`, `revoked`, `opted_out`, `taken_over`), with the state it left and the one it wrote
  // (`device_away` on a break, or `offline`). The system actor, unless the agent's own "Stop
  // ringing" or device removal ended it. Ids only.
  'agency_session.away_ring_ended',
  // Floor assist (LF4, LF5; `agency/floor-assist.ts`): one row per Need help request at each end of
  // it, filed under the session. `help_raised` (the agent), then exactly one of `help_cancelled` (the
  // agent), `help_answered` (the supervisor who listened or messaged: `details.how`), `help_expired`
  // (the system actor: 15 minutes unanswered) or `help_session_ended` (the system actor: the session
  // ended first); `details.raised_at` names the request, `call_id` its call. `message_sent`: a
  // supervisor's message to the agent's station (the supervisor; `details` the message id, the agent,
  // whether a station took it and its length, never the text, which `agency_supervisor_messages`
  // keeps 90 days).
  'agency_session.help_raised',
  'agency_session.help_cancelled',
  'agency_session.help_answered',
  'agency_session.help_expired',
  'agency_session.help_session_ended',
  'agency_session.message_sent',
  'agency_attempt.hung_up',
  // Wrap-up redial: the agent redialled the customer from wrap-up (`wrapup-redial.ts`).
  'agency_attempt.redialed',
  'agency_disposition.created',
  // The bulk export of a campaign's attempts or roster is not gated behind a
  // permission of its own — the decision is that a second gate to keep aligned with `agency.supervise` is a second gate to
  // drift, and that attribution answers the exposure instead. These two actions
  // ARE that attribution: without them the decision has nothing behind it.
  'agency_attempts.exported',
  'agency_contacts.exported',
  // Contact assignment (CA5): due callbacks whose owner stayed away past the campaign's grace
  // went to the pool. One row per sweep batch (the system actor); the per-contact moves are in
  // `agency_contact_assignment_events` under the same `batch_id`.
  'agency_contacts.callback_fallback',
  'agency_campaign_agent.assigned',
  'agency_campaign_agent.unassigned',
  // ── Contact assignment ─────────────────────────────────────────────────────
  // One row per committed operation (details: batch_id, kind, moved, skipped_live, to_pool,
  // per_agent; the per-contact history rows carry the same batch_id), and one per campaign
  // where an unstaffed agent held contacts (moved to the pool, or `kept: true`).
  'agency_contacts.assigned',
  'agency_contacts.unassigned_on_unstaff',
  // ── Dedicated caller IDs (decision DN10) ──────────────────────────────────────────
  // A supervisor dedicated one of the campaign's caller IDs to an agent (`details`:
  // campaign_id, user_id, caller_id, previous_caller_id), or the dedication was released
  // (`details`: campaign_id, user_id, caller_id, cause: `supervisor` | `unstaff`). Ids and the
  // number only.
  'agency_campaign.agent_caller_id_set',
  'agency_campaign.agent_caller_id_cleared',
  // ── Contact assignment: the agent's own contacts (decision CA12) ─────────────────────
  // An agent reopened their not-reached contacts into their queue (one row per request that
  // reopened any; `details`: campaign, counts). And an agent dialled one of their contacts
  // themselves (one row per dial; `details`: the attempt, the session, what it spent).
  'agency_contacts.agent_retry_reopened',
  'agency_contact.agent_dialed',
  // ── The soft phone (docs/softphone.md §6) ─────────────────────────────────
  // One row per soft-phone dial and per act on it. The two overrides are rows of
  // their own beside `placed` (SP1, SP2): a dial placed THROUGH a DNC hit or a closed
  // calling window is the compliance question, and its `details` carry the agent's
  // note (and, for DNC, the `dnc_entries` id it overrode), so the answer does not
  // depend on the call row outliving its retention.
  'agency_manual_call.placed',
  'agency_manual_call.dnc_overridden',
  'agency_manual_call.hours_overridden',
  'agency_manual_call.hung_up',
  'agency_manual_call.dispositioned',
  'agency_manual_call.dnc_marked',
  // The account's soft-phone settings (`PUT /softphone/settings`): the untagged
  // outcome catalog, the call fields, recording, the summary profile, the default
  // caller ID. Account-wide, never campaign-scoped.
  'agency_softphone_settings.updated',
  // The account's call settings (`PUT /call-settings`, docs/call-log.md §5): "Every call must
  // belong to a campaign" switched on or off (`details.require_campaign`). Account-wide.
  'agency_call_settings.updated',
  // The account's own calling window for calls filed under no campaign (`PUT
  // /call-settings/calling-window`, docs/security.md SEC13, SEC19c): `details.before`, `details.after`
  // and the organisation's ceiling it was judged by. Written in the change's own transaction.
  'agency_call_settings.calling_window_updated',
  // The account's MagickVoice link (docs/integrations.md §2, MV14): connected, checked again
  // (`details.status`, `details.error_code`), its key replaced (`details.key_version`,
  // `details.previous_key_prefix`) or disconnected. Filed under the link
  // (`agency_integration_links.id`); `details` carry the provider, MagickVoice's integration and
  // account ids and the key's prefix, never the key. Account-wide, never campaign-scoped.
  'agency_integration.connected',
  'agency_integration.checked',
  'agency_integration.key_replaced',
  'agency_integration.disconnected',
  // A connect or a Replace key refused (`details.outcome: 'refused'`, `details.code`, and
  // `details.reason` when MagickVoice's answer decided it), filed under the link when there is one.
  'agency_integration.connect_refused',
  'agency_integration.key_replace_refused',
  // The link's signing secret (MV108–MV110): saved, replaced (`details.previous_fingerprint`,
  // `details.previous_accepted_until`) or removed. `details` carry its fingerprint, never the secret.
  'agency_integration.signing_secret_set',
  'agency_integration.signing_secret_replaced',
  'agency_integration.signing_secret_removed',
  // ── Customer history (docs/customer-history.md CH10) ─────────────────────────
  // One row per search and per export of one number's history, zero results included.
  // `resource_id` is the search id; `details` carry the E.164 searched, the result count, the
  // accounts the caller could see and their role (an export adds rows, filters, truncated).
  // Tenant-wide reads, never campaign-scoped.
  'agency_customer_history.searched',
  'agency_customer_history.exported',
  // ── Listening history (docs/listening.md §12) ─────────────────────────────────
  // The account's listening history exported as CSV (who listened to which call). `resource_id` is
  // the account; `details` carry the rows written, the filters and any truncation. Account-wide,
  // never campaign-scoped.
  'agency_listen_sessions.exported',
  // ── Reports (docs/reports.md) ─────────────────────────────────────────────────
  // A report run asked for (`details.via`: `request`, `retry` or `run_now`; kind, subject,
  // window, zone, formats, audience) and one file of it downloaded (`details.format`). Filed under
  // the run (`resource_id`). A subscription created, changed (`details.fields`) or deleted, filed
  // under it. Account-wide, never campaign-scoped (a campaign report names its campaign in
  // `details.subject_id`).
  'agency_report.requested',
  'agency_report.downloaded',
  'agency_report_subscription.created',
  'agency_report_subscription.updated',
  'agency_report_subscription.deleted',
  // ── Inbound calls (docs/inbound.md §9) ───────────────────────────────────────
  // An account's inbound route created, changed (`details.fields`; `details.numbers_added` /
  // `numbers_removed` with the phone number ids) or deleted (its numbers detached), filed under
  // the route. A Missed inbound row marked handled, filed under the inbound call
  // (`agency_inbound_calls.id`; `details.reason`), or reassigned by a supervisor (`details.from`,
  // `details.to`: user ids, null for the account). Ids and numbers only. Account-wide, never
  // campaign-scoped. What the super-admin does (enable inbound, link numbers) is in
  // `super_admin_audit_log` (`INBOUND_SUPER_ADMIN_AUDIT_ACTIONS`).
  'agency_inbound_route.created',
  'agency_inbound_route.updated',
  'agency_inbound_route.deleted',
  'agency_inbound_call.handled',
  'agency_inbound_call.reassigned',
  // A handled Missed inbound row put back on the list (`details.handled_reason`,
  // `details.handled_by_user_id`: how and by whom it had been handled).
  'agency_inbound_call.reopened',
  // An unassigned Missed inbound row an agent took from the Team view (IQ49; `details.from` null,
  // `details.to` the claimant).
  'agency_inbound_call.claimed',
  // An answered inbound call (P2, docs/inbound.md §6): hung up, its outcome saved, its caller marked
  // DNC, by the agent who took it or a supervisor (`details.on_behalf`), filed under the inbound
  // call; `campaign_id` the matched campaign, when the caller matched one. Ids and codes only.
  'agency_inbound_call.hung_up',
  'agency_inbound_call.dispositioned',
  'agency_inbound_call.dnc_marked',
  // An unknown caller's call filed under another campaign at wrap-up (docs/call-log.md §5):
  // `campaign_id` the campaign it is under now, `details.from_campaign_id` the one before.
  'agency_inbound_call.campaign_changed',
  // A supervisor's force-available closed an outcome the agent owed (`no_disposition`, as the
  // lapse would): filed under the call, the supervisor the actor (`details.via`, the session).
  'agency_inbound_call.closed',
  // Mode B (IQ71): the agent declined the ring of their phone (token only: the agent the ring was
  // for, `details.reason`: declined or busy_on_phone), or accepted it (`details.device_id`, the
  // station's device). Filed under the inbound call, `details.session_id`. Never the offer token.
  'agency_inbound_call.ring_declined',
  'agency_inbound_call.ring_accepted',
  // A recording uploaded for inbound routes (`details.size_bytes`, `duration_seconds`) or deleted,
  // filed under the recording (`audio_files.id`). Account-wide.
  'agency_inbound_clip.uploaded',
  'agency_inbound_clip.deleted',
  // An abandon clip uploaded for the account's campaigns (`details.size_bytes`, `duration_seconds`),
  // filed under the clip (`announcements.id`). Account-wide (docs/predictive.md PR16).
  'agency_abandon_clip.uploaded',
  // Mode B (IQ65): an agent turned ringing on or off for one of their phones (`details.ring_enabled`,
  // the device id), or removed the phone (`DELETE`, sign-out). Filed under the device row
  // (`agency_push_devices.id`). Never a push token.
  'agency_push_device.ring_opt_in_changed',
  'agency_push_device.revoked',
  // ── Live call listening (docs/listening.md, LS6) ─────────────────────────────
  // A supervisor started listening to a call in progress, and stopped (however it ended). Filed
  // under the call (`agency_calls.id`), the supervisor the actor on both, whoever ended it (the end
  // reason says: the supervisor, the call, a revocation, a restart). `campaign_id` the call's campaign, so
  // they show on the campaign's History. `details` ids and counts only: the listen id, the call's
  // origin and spine row (`correlation_id`), the agent's user id; `_ended` adds the duration, the
  // end reason and the frames dropped. Never audio, never a number. The session row
  // (`agency_listen_sessions`) is the record; these can be lost with the audit buffer.
  'agency_call.listen_started',
  'agency_call.listen_ended',
  // ── Talking style coaching (docs/talking-style.md §10.6) ──────────────────────
  // A supervisor's "Right" or "Not right?" on a call's cited moment (TS24), filed under the call
  // (`agency_calls.id`); `details` the facet, the turn and the verdict. Ids and codes only.
  'agency_call.style_feedback_given',
  // ── Retrying a call's analysis (docs/call-log.md §11) ─────────────────────────────────────
  // A supervisor's "Try again" on one call's failed summary, filed under the call
  // (`agency_calls.id`), with the call's campaign when it has one; `details` the status it
  // retried from and the job's lifetime attempts. `_bulk`: "Retry failed summaries" over the
  // account (no `resource_id`) or one campaign (`campaign_id`); `details` how many were requeued
  // and how many are left. Ids and counts only.
  'agency_call.analysis_retried',
  'agency_call.analysis_retried_bulk',
  // What agents can see (docs/decisions.md AV6): an agent played a call's recording through
  // `GET /proxy/agency/my-recordings/:callType/:callId`, filed under the media leg
  // (`agency_calls.id`) with the call's campaign; `details` the call type and spine id, the
  // campaign's recordings setting and whether the agent took the call. One row per play (each
  // request for the bytes, a seek's range request included). Ids only, never a number or audio.
  'agency_call.recording_played_by_agent',
  // docs/security.md SEC83: a supervisor or admin heard (or saved) a call's recording through an
  // authenticated recording route: the attempt's, the inbound call's or the soft-phone call's
  // (`helpers/recording-played-audit.ts`). Filed under that spine row (`agency_attempt`,
  // `agency_inbound_call`, `agency_manual_call`) with its campaign when it has one; `details` the
  // call type and whether the request was a range. One row per request for the bytes. Ids only.
  'agency_call.recording_played',
  // A coaching plan created, reviewed (kept going, or its focus changed), completed or cancelled
  // (TS28), filed under the plan (`agency_coaching_plans.id`); `details` the campaign, the agent's
  // user id, the focus facets, the review date, the decision. Never the note. None of these carries
  // `campaign_id`: a campaign's History does not show who is being coached.
  'agency_coaching_plan.created',
  'agency_coaching_plan.reviewed',
  'agency_coaching_plan.completed',
  'agency_coaching_plan.cancelled',
  // ── Campaign templates (docs/campaign-templates.md CT9) ───────────────────────
  // A template created, its content replaced (a new version: `details.sections_changed`, the
  // versions `from` and `to`), archived, restored, made its scope's default (`details.replaced`,
  // the default it took over from) or no longer the default, and applied to draft campaigns
  // (CT16; `details.sections`, the campaigns applied and refused; each campaign's own
  // `agency_campaign.config_changed` row is written by the PATCH path it goes through). Filed under
  // the template (`resource_id`); an account template's under its account, an organisation
  // template's under the tenant alone. Never campaign-scoped.
  'campaign_template.created',
  'campaign_template.updated',
  'campaign_template.archived',
  'campaign_template.restored',
  'campaign_template.default_set',
  'campaign_template.default_cleared',
  'campaign_template.applied',
  'dnc_entry.created',
  'dnc_entry.deleted',
  // "Erase this number" (docs/security.md SEC111–SEC116): a customer's data deleted on their
  // request, from the console (a human actor) or by a super admin (the SYSTEM actor; who, on the
  // `super_admin_audit_log` row `erase_customer_data`). Filed under the tenant, with the caller's
  // account when there is one; `resource_type` `customer_data`, no `resource_id`. `details` carry
  // `{ number_hash, scope: 'tenant' | 'accounts', account_ids, counts, add_to_dnc, dnc, via }`: a
  // keyed hash of the number (SEC102), never the number, and whether the caller chose to block it
  // (SEC113). Written in the erasure's own transaction (SEC104).
  'customer_data.erased',
  // ── Membership invitations ─────────────────────────────────────────────────
  // Two actions rather than one with a state field, because they are written by
  // two different principals, minutes or days apart, and only one of them is a
  // person acting inside the tenant.
  //
  // `user.invite_sent` is a supervisor's act: a membership was created and a
  // token was mailed. `user.invite_claimed` is written by the PUBLIC,
  // unauthenticated `POST /invites/:token/claim`, on behalf of somebody who had
  // no account here until that request. That second row is the only record
  // anywhere that a particular Firebase identity was bound to a particular
  // membership — and the only place the **address mismatch** is recorded, since
  // the claim deliberately accepts a Firebase address that differs from the
  // invited one (the token is the authority). Neither `memberships` nor `users`
  // retains that fact afterwards, so without this row "who actually walked
  // through this door" is unanswerable.
  'user.invite_sent',
  'user.invite_claimed',
  // A tenant admin added an account to the tenant (`POST /accounts`). Filed under
  // the NEW account (`account_id`, `resource_id`), so its own trail opens with its
  // creation; `details` carry `{ name, slug }`. An account a super admin creates is
  // recorded in `super_admin_audit_log` (`create_account`), not here.
  'account.created',
  // An organisation admin renamed an account (`PUT /accounts/:id`, AX1). Filed under the
  // account; `details` carry `{ from, to }`.
  'account.renamed',
  // Who changed which accounts a member opens (`PUT /users/:id/access`, AX9). Filed under the
  // member's seat set (`resource_type` `membership`, `resource_id` the member's user id), once
  // per affected account (each account's admins read their own trail) and once with no account
  // for an organisation-wide seat; `details` carry `{ user_id, from, to }`, each a list of
  // `{ account_id, account_name, role }` (`account_id` null for "All accounts").
  'user.access_changed',
  // Remove (`DELETE /users/:id/membership`, docs/security.md SEC25, SEC27): one row per seat
  // revoked, written in the removal's own transaction, so a removal is never without its row nor a
  // row without its removal. Filed under the seat's account (none for an organisation-wide seat);
  // `resource_type` `membership`, `resource_id` the person's user id (as `user.access_changed`);
  // `details` carry `{ user_id, membership_id, role, account_id, sessions_revoked }` (`sessions_revoked`: the person had no seat left anywhere, so
  // their sign-ins ended too, SEC21).
  'user.membership_removed',
  // Change role (`PUT /users/:id/role`, SEC27): in the change's own transaction. Filed under the
  // seat's account (none for an organisation-wide seat); `resource_type` `membership`, `resource_id`
  // the person's user id; `details` carry `{ user_id, membership_id, from, to, account_id }`.
  'user.role_changed',
  // Mobile number sign-in (docs/mobile-number-sign-in.md MN12, MN13), one row per seat, written with
  // the change. Paused: the system actor; `details` carry `{ user_id, membership_id, account_id,
  // cause }` (`unused`: the number went unproved too long; `not_invited`: the number was accepted
  // but this seat's own invitation had closed, MN6; `released`: the number was invited again as
  // somebody else's, MN14). Resumed: the supervisor. Neither carries the number (MN11). Released: the
  // number was taken off the person (MN14), by the system, one row per seat they still had, paused or
  // not; `{ user_id, membership_id, account_id, phone_last4 }`, never who invited the number.
  'user.access_paused',
  'user.access_resumed',
  'user.phone_released',
  // Sign out everywhere by an admin for someone they manage (`POST /users/:id/sign-out-everywhere`,
  // SEC22). Filed with no account, in the caller's organisation, in the revocation's own
  // transaction (SEC34, a critical action); `resource_type` `membership`, `resource_id` the
  // person's user id; `details` carry `{ user_id, signed_out_at, actor_tenant_id, actor_account_id }`
  // (the caller's organisation and account, null for an organisation-wide seat: the sign-out reaches
  // the person's other organisations too). A person signing themselves out writes no row (the route
  // is not an organisation's; the log line records it).
  'user.signed_out_everywhere',
  // An Organisation admin changed which accounts may use one of the organisation's numbers
  // (`PUT /phone-numbers/organisation/:assignmentId/accounts`, AN12). Resource `phone_number`
  // (`phone_numbers.id`), filed under each account that gained or lost it, or once with no
  // account when "All accounts" is on either side; `details` carry `{ phone_number, from, to,
  // defaults, inbound? }` (`from`/`to` are `'all'` or the accounts, `inbound` what was done
  // with the number's inbound route).
  'phone_number.accounts_changed',
  // Tenant access (docs/tenant-access.md TA12): a super admin put the tenant's account on hold,
  // changed the hold's text, or restored it. The SYSTEM actor (a super admin is not a platform
  // user), filed under the tenant (`resource_id` is the tenant id, no account); `details` carry
  // `{ level, previous_level, reason, message, agent_message, since }`. Never the internal note
  // and never who: those are on the `super_admin_audit_log` row (`tenant_access_set`,
  // `tenant_access_restored`). Written in the same transaction as the `tenant_access` change.
  'tenant.access_changed',
  // Where calls may go (docs/security.md SEC16): a call refused because of its destination (the
  // built-in block of international-network and premium ranges, or a country the tenant has not
  // allowed), and the tenant's first call to a country other than the home one. The SYSTEM actor,
  // filed under the tenant and, when known, the account (`resource_type` `tenant`); `details`
  // carry `{ calling_code, reason?, path, user_id? }`: the country code and never the number.
  'dialling.destination_refused',
  'dialling.first_foreign_destination',
] as const;

export type PlatformAuditAction = (typeof PLATFORM_AUDIT_ACTIONS)[number];

export const PLATFORM_AUDIT_RESOURCE_TYPES = [
  'agency_campaign',
  'agency_session',
  'agency_attempt',
  'agency_disposition',
  'agency_campaign_agent',
  // One roster contact (`agency_contacts.id`): an agent's dial of one of their own contacts.
  'agency_contact',
  // One soft-phone dial (`agency_manual_calls.id`), and the account's soft-phone
  // settings row (`resource_id` is absent: one row per account, named by it).
  'agency_manual_call',
  'agency_softphone_settings',
  // The account's call settings row (`resource_id` absent: one row per account).
  'agency_call_settings',
  // One link of an account to MagickVoice (`agency_integration_links.id`).
  'agency_integration_link',
  // One customer-history search (`resource_id`: its `search_id`, `chs_` + 32 hex).
  'customer_history',
  // One report run (`report_runs.id`) and one report subscription (`report_subscriptions.id`).
  'agency_report',
  'agency_report_subscription',
  // One inbound route (`agency_inbound_routes.id`) and one inbound call (`agency_inbound_calls.id`).
  'agency_inbound_route',
  'agency_inbound_call',
  // One recording (`audio_files.id`) uploaded for inbound routes.
  'agency_inbound_clip',
  // One abandon clip (`announcements.id`) a campaign may play (docs/predictive.md PR16).
  'agency_abandon_clip',
  // One of an agent's push devices (`agency_push_devices.id`; Mode B).
  'agency_push_device',
  // One call (`agency_calls.id`), whatever its origin: a supervisor listening to it.
  'agency_call',
  // One campaign template (`agency_campaign_templates.id`), an organisation's or an account's.
  'campaign_template',
  // One coaching plan (`agency_coaching_plans.id`, docs/talking-style.md TS28).
  'agency_coaching_plan',
  'dnc_entry',
  // The INVITATION, not the membership and not the user.
  //
  // `resource_id` is the `membership_invites` row, which is the thing both
  // actions are about and the thing a support question is asked about ("we sent
  // it three times"). Filing these under a `membership` or `user` resource type
  // would be wrong in a way that matters at claim time: the claim's subject is a
  // token, the user it eventually binds is discovered THROUGH that token, and on
  // the refusal paths (expired, revoked, already claimed) there is no user to
  // name at all.
  'membership_invite',
  // An account of the tenant (`accounts.id`).
  'account',
  // A member's seats in the tenant, by their user id (`user.access_changed`, AX9).
  'membership',
  // One of the tenant's phone numbers (`phone_numbers.id`, AN12).
  'phone_number',
  // The tenant itself (`tenants.id`): its account access (docs/tenant-access.md TA12).
  'tenant',
  // One customer's data, named by a keyed hash of their number in `details` (SEC111): no row id.
  'customer_data',
] as const;

export type PlatformAuditResourceType = (typeof PLATFORM_AUDIT_RESOURCE_TYPES)[number];

/**
 * WHAT KIND of principal performed an audited action.
 *
 * A third axis alongside the action and the resource type, and the one that
 * makes `user_id` mean what it reads as: `user_id` is written only when a person
 * performed the action.
 *
 *  - `human` — a signed-in user. `user_id` is set and is the actor.
 *  - `system` — a background write with no caller at all. Distinct from a
 *    person, and a NULL actor must not stand in for it: a NULL would conflate
 *    "genuinely automatic" with "attribution lost".
 *
 * There is no value for "unknown". A NULL `actor_type` is that absence: reading
 * a missing value as a real one is the defect above, and adding an `unknown`
 * member would invite a call site to write it deliberately. Nothing in `src/` may stamp NULL
 * — the field is required on `CreateAuditLogInput`.
 */
export const PLATFORM_AUDIT_ACTOR_TYPES = ['human', 'system'] as const;

export type PlatformAuditActorType = (typeof PLATFORM_AUDIT_ACTOR_TYPES)[number];
