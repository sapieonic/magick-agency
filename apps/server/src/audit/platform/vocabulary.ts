import {
  PLATFORM_AUDIT_ACTIONS,
  PLATFORM_AUDIT_ACTOR_TYPES,
  PLATFORM_AUDIT_RESOURCE_TYPES,
  type PlatformAuditAction,
  type PlatformAuditActorType,
  type PlatformAuditResourceType,
} from './catalog.js';
import {
  PLATFORM_AUDIT_RESOURCE_TYPE_VOCABULARY,
  type AuditResourceTypeOption,
} from '@magick-agency/contracts/api/platform/audit';

/**
 * The vocabulary of the tenant-wide audit log — served, not mirrored.
 *
 * ── Why the server publishes it ─────────────────────────────────────────────
 * `platform_audit_log` is written by this service and read by this service;
 * `catalog.ts` is the complete, frozen truth about what can appear in it. A
 * hand-written copy in the console, to draw the Audit Log page's dropdowns,
 * could not be checked against the catalog by anything. Publishing the
 * vocabulary on the response it filters means there is no second copy.
 *
 * This case is strictly easier than the campaign trail's
 * (`src/agency/agency-activity-actions.ts`), and the difference is worth
 * naming: that trail merges `platform_audit_log` with `audit_logs`, whose event
 * types have no typed catalog to import, so its list contains an irreducible
 * transcription of action names. Nothing here is transcribed. Every value below is `Exclude`-checked against the catalog it
 * comes from, in both directions, at compile time.
 *
 * ── What a client may assume ────────────────────────────────────────────────
 * This is the set worth OFFERING as a filter, not a claim about what the table
 * can contain. A row whose action or resource type is absent here must still
 * render: an unrecognised audit row is exactly the one nobody anticipated, and
 * hiding it is the one omission an audit view cannot afford.
 *
 * ── Why the labels are not the campaign trail's labels ──────────────────────
 * `CAMPAIGN_ACTIVITY_ACTIONS` labels `agency_campaign.paused` as "Paused" and
 * `agency_session.joined` as "Agent joined". It can: that filter only ever
 * renders inside one campaign, so the subject is on the screen already. This
 * view is tenant-wide and the reader is inside nothing — "Paused" beside
 * "Invitation sent" does not say what was paused. So the labels here are
 * self-standing ("Campaign paused", "Agent joined session"), and the two lists
 * are deliberately NOT deduplicated into one. Anyone tempted to fold them
 * together will have to pick one register, and either choice is wrong on the
 * other screen.
 */

/**
 * The filter's sections, in the operator's vocabulary rather than the schema's.
 *
 * `Team` is the newest and the only one that is not about work being done: it
 * covers who is IN the workspace and how they got there. It is kept apart from
 * `Staffing` deliberately, and the two are easy to confuse — `Staffing` is which
 * campaign an agent is pointed at TODAY, `Team` is whether that person is a
 * member of this tenant at all. A reader asking "who let this person in" and a
 * reader asking "who is on the queue this afternoon" are not the same reader.
 *
 * `Settings` is an account's links to other services (Settings › Integrations): what an admin
 * connected, checked, replaced or disconnected. Not `Calls`: a link is set up once for the
 * account and no call is in it.
 */
export type AuditActionGroup = 'Campaign' | 'Calls' | 'Staffing' | 'Reports' | 'Settings' | 'Team';

/**
 * WHICH ZONE an audited action belongs to: the agency dialer, or the shared
 * workspace.
 *
 * `group` says what KIND of thing happened ("Calls", "Team"); this axis says
 * which surface it happened on, so a reader can ask *what did the dialer side do
 * today* separately from workspace administration.
 *
 * ── A derived property, not a column ────────────────────────────────────────
 * `platform_audit_log` rows are historical record: the action keys in `catalog.ts` are already persisted and
 * cannot be renamed or renumbered to carry a product prefix. Adding the axis as
 * a DERIVED property of the action key costs nothing today and stays correct for
 * every row already written; adding it as a persisted column later would need a
 * migration plus a backfill that could only ever re-derive what this function
 * already computes.
 *
 * ── Two values ──────────────────────────────────────────────────────────────
 * `'agency'` is the dialer. `'platform'` is the shared workspace zone — team and
 * settings. `user.invite_sent` and `user.invite_claimed` are platform-zone
 * actions and cannot honestly be filed under the dialer: a membership is what a
 * person holds in the WORKSPACE, and the same invite mechanism serves an `agent`
 * and an `account_admin`. Filing them under `'agency'` because the only role
 * currently receiving mail is an agent would bake today's scope into a
 * historical record that outlives it.
 *
 * The mechanism that forced the choice rather than letting it default is worth
 * keeping in view for whatever lands next: `product` is a REQUIRED field on
 * every entry of {@link PLATFORM_AUDIT_ACTION_VOCABULARY}, and the catalog
 * exhaustiveness checks below mean a new action cannot be written without one.
 * The same "no default, so the compiler enumerates the call sites" discipline
 * a required repository `scope` parameter gives.
 */
export type AuditProduct = 'agency' | 'platform';

/**
 * The product axis as a value list, for a Zod enum and for the served
 * vocabulary. Declaration order is presentation order, primary product first.
 */
export const AUDIT_PRODUCTS = ['agency', 'platform'] as const satisfies readonly AuditProduct[];

export interface AuditActionOption {
  /** The wire value, passed back unchanged as `?action=`. */
  value: string;
  /** Operator-facing copy. Rendered as the control's label. */
  label: string;
  group: AuditActionGroup;
  /**
   * Which product's surface this action happens on. See {@link AuditProduct}.
   *
   * Required, with no default, on purpose — a new action must state its product
   * or it does not compile. It sits here rather than in `catalog.ts` for the
   * same reason `group` does: it is a property of the action, this is the file
   * that describes actions, and one declaration per action is one place for the
   * two axes to be read together. `catalog.ts` stays the frozen list of keys.
   */
  product: AuditProduct;
}

export type { AuditResourceTypeOption };

/**
 * The served action vocabulary, in the order a filter should render it.
 *
 * Declaration order IS the presentation order — within each group the campaign
 * or session's lifecycle runs top to bottom, which is how someone scanning for
 * "where did it stop" reads it. Do not sort this client-side: alphabetical order
 * scatters a lifecycle and reads as noise.
 *
 * ── `product` is the second axis, and it is orthogonal to `group` ────────────
 * `group` says what kind of thing happened; `product` says which zone it
 * happened in ({@link AuditProduct}). DNC is agency despite the product-neutral
 * action name, which is exactly why the axis is stated per action rather than
 * derived from the name.
 */
export const PLATFORM_AUDIT_ACTION_VOCABULARY = [
  // The campaign lifecycle, as `platform_audit_log` records it: only the four
  // operator-pressed transitions. The ones the dialer runtime observes
  // (`created`, `running`, `auto_paused`, `stopping`, `completed`) go to
  // `audit_logs`, are not in this catalog, and so are not offered here.
  { value: 'agency_campaign.started', label: 'Campaign start pressed', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.paused', label: 'Campaign paused', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.resumed', label: 'Campaign resumed', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.stopped', label: 'Campaign stopped', group: 'Campaign', product: 'agency' },
  // The label says "retry campaign", never "retry", because `attempts_retried`
  // on the campaign stats already means a WITHIN-campaign redial of one contact.
  // Two unrelated things called "retry" on adjacent surfaces is how an operator
  // reads a roster of 812 new contacts as 812 redials.
  { value: 'agency_campaign.retry_created', label: 'Retry campaign created', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.archived', label: 'Campaign archived', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.restored', label: 'Campaign restored from the archive', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.assignment_mode_changed', label: 'Campaign assignment mode changed', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.config_changed', label: 'Campaign settings changed', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.roster_upload_started', label: 'Campaign roster upload started', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.roster_upload_completed', label: 'Campaign roster upload completed', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.roster_upload_failed', label: 'Campaign roster upload failed or cancelled', group: 'Campaign', product: 'agency' },
  { value: 'agency_campaign.roster_cleared', label: 'Campaign roster cleared', group: 'Campaign', product: 'agency' },
  // Campaign templates (docs/campaign-templates.md CT9): "template" in every label, so none reads
  // as an act on a campaign.
  { value: 'campaign_template.created', label: 'Campaign template created', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.updated', label: 'Campaign template changed', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.archived', label: 'Campaign template archived', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.restored', label: 'Campaign template restored from the archive', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.default_set', label: 'Campaign template made the default', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.default_cleared', label: 'Campaign template no longer the default', group: 'Campaign', product: 'agency' },
  { value: 'campaign_template.applied', label: 'Campaign template applied to draft campaigns', group: 'Campaign', product: 'agency' },

  { value: 'agency_disposition.created', label: 'Call outcome saved', group: 'Calls', product: 'agency' },
  { value: 'agency_attempts.exported', label: 'Call attempts exported', group: 'Calls', product: 'agency' },
  { value: 'agency_contacts.exported', label: 'Contact roster exported', group: 'Calls', product: 'agency' },
  { value: 'agency_attempt.hung_up', label: 'Call ended by agent', group: 'Calls', product: 'agency' },
  { value: 'agency_attempt.redialed', label: 'Customer redialled from wrap-up', group: 'Calls', product: 'agency' },
  { value: 'agency_contacts.agent_retry_reopened', label: 'Agent reopened their not-reached contacts', group: 'Calls', product: 'agency' },
  { value: 'agency_contact.agent_dialed', label: 'Agent called one of their contacts', group: 'Calls', product: 'agency' },
  { value: 'dnc_entry.created', label: 'Number marked do-not-call', group: 'Calls', product: 'agency' },
  { value: 'dnc_entry.deleted', label: 'Do Not Call entry removed', group: 'Calls', product: 'agency' },
  { value: 'customer_data.erased', label: 'Customer data erased', group: 'Calls', product: 'agency' },
  // The soft phone (docs/softphone.md §6). "Soft-phone call" in every label: on this
  // tenant-wide screen a bare "Call placed" would read as a campaign dial.
  { value: 'agency_manual_call.placed', label: 'Soft-phone call placed', group: 'Calls', product: 'agency' },
  { value: 'agency_manual_call.dnc_overridden', label: 'Soft-phone call placed despite do-not-call', group: 'Calls', product: 'agency' },
  { value: 'agency_manual_call.hours_overridden', label: 'Soft-phone call placed outside calling hours', group: 'Calls', product: 'agency' },
  { value: 'agency_manual_call.hung_up', label: 'Soft-phone call ended', group: 'Calls', product: 'agency' },
  { value: 'agency_manual_call.dispositioned', label: 'Soft-phone call outcome saved', group: 'Calls', product: 'agency' },
  { value: 'agency_manual_call.dnc_marked', label: 'Soft-phone number marked do-not-call', group: 'Calls', product: 'agency' },
  { value: 'agency_softphone_settings.updated', label: 'Soft-phone settings changed', group: 'Calls', product: 'agency' },
  { value: 'agency_call_settings.updated', label: 'Call settings changed', group: 'Calls', product: 'agency' },
  { value: 'agency_call_settings.calling_window_updated', label: 'Calling hours for calls with no campaign changed', group: 'Calls', product: 'agency' },
  { value: 'agency_customer_history.searched', label: 'Customer history searched', group: 'Calls', product: 'agency' },
  { value: 'agency_customer_history.exported', label: 'Customer history exported', group: 'Calls', product: 'agency' },

  // Reports (docs/reports.md): who asked for which report, who downloaded it, and the schedules.
  { value: 'agency_report.requested', label: 'Report requested', group: 'Reports', product: 'agency' },
  { value: 'agency_report.downloaded', label: 'Report downloaded', group: 'Reports', product: 'agency' },
  { value: 'agency_report_subscription.created', label: 'Scheduled report created', group: 'Reports', product: 'agency' },
  { value: 'agency_report_subscription.updated', label: 'Scheduled report changed', group: 'Reports', product: 'agency' },
  { value: 'agency_report_subscription.deleted', label: 'Scheduled report deleted', group: 'Reports', product: 'agency' },

  // Inbound calls (docs/inbound.md §9): the account's routes and its Missed inbound rows.
  { value: 'agency_inbound_route.created', label: 'Inbound route created', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_route.updated', label: 'Inbound route changed', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_route.deleted', label: 'Inbound route deleted', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.handled', label: 'Missed inbound call marked handled', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.reassigned', label: 'Missed inbound call reassigned', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.reopened', label: 'Missed inbound call reopened', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.claimed', label: 'Missed inbound call taken from the team', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.hung_up', label: 'Inbound call ended', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.dispositioned', label: 'Inbound call outcome saved', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.dnc_marked', label: 'Inbound caller marked do-not-call', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.campaign_changed', label: 'Inbound call filed under another campaign', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.closed', label: 'Inbound call closed by a supervisor', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.ring_declined', label: 'Agent declined an inbound call ringing their phone', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_call.ring_accepted', label: 'Agent answered an inbound call ringing their phone', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_clip.uploaded', label: 'Inbound recording uploaded', group: 'Calls', product: 'agency' },
  { value: 'agency_inbound_clip.deleted', label: 'Inbound recording deleted', group: 'Calls', product: 'agency' },
  { value: 'agency_abandon_clip.uploaded', label: 'Abandon clip uploaded', group: 'Campaign', product: 'agency' },
  { value: 'agency_push_device.ring_opt_in_changed', label: 'Agent turned inbound ringing on or off for a phone', group: 'Calls', product: 'agency' },
  { value: 'agency_push_device.revoked', label: 'Agent removed a phone from inbound ringing', group: 'Calls', product: 'agency' },
  // Live call listening (docs/listening.md): "listening" in both, so neither reads as the agent's act.
  { value: 'agency_call.listen_started', label: 'Supervisor started listening to a call', group: 'Calls', product: 'agency' },
  { value: 'agency_call.listen_ended', label: 'Supervisor stopped listening to a call', group: 'Calls', product: 'agency' },
  { value: 'agency_call.style_feedback_given', label: 'Talking style reading marked right or not right', group: 'Calls', product: 'agency' },
  { value: 'agency_call.analysis_retried', label: 'Call summary retried', group: 'Calls', product: 'agency' },
  { value: 'agency_call.analysis_retried_bulk', label: 'Failed call summaries retried', group: 'Calls', product: 'agency' },
  { value: 'agency_call.recording_played_by_agent', label: 'Agent played a call recording', group: 'Calls', product: 'agency' },
  { value: 'agency_call.recording_played', label: 'Call recording played or saved', group: 'Calls', product: 'agency' },
  { value: 'agency_coaching_plan.created', label: 'Coaching plan started', group: 'Team', product: 'agency' },
  { value: 'agency_coaching_plan.reviewed', label: 'Coaching plan reviewed', group: 'Team', product: 'agency' },
  { value: 'agency_coaching_plan.completed', label: 'Coaching plan completed', group: 'Team', product: 'agency' },
  { value: 'agency_coaching_plan.cancelled', label: 'Coaching plan cancelled', group: 'Team', product: 'agency' },
  { value: 'agency_listen_sessions.exported', label: 'Listening history exported', group: 'Calls', product: 'agency' },

  { value: 'agency_contacts.callback_fallback', label: 'Overdue callbacks returned to the pool', group: 'Staffing', product: 'agency' },
  { value: 'agency_campaign_agent.assigned', label: 'Agent assigned to campaign', group: 'Staffing', product: 'agency' },
  { value: 'agency_campaign_agent.unassigned', label: 'Agent unassigned from campaign', group: 'Staffing', product: 'agency' },
  { value: 'agency_contacts.assigned', label: 'Contacts assigned to agents', group: 'Staffing', product: 'agency' },
  { value: 'agency_contacts.unassigned_on_unstaff', label: "Unstaffed agent's contacts returned to the pool (or kept)", group: 'Staffing', product: 'agency' },
  { value: 'agency_campaign.agent_caller_id_set', label: 'Caller ID dedicated to an agent', group: 'Staffing', product: 'agency' },
  { value: 'agency_campaign.agent_caller_id_cleared', label: "Agent's dedicated caller ID released", group: 'Staffing', product: 'agency' },
  { value: 'agency_session.joined', label: 'Agent joined session', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.left', label: 'Agent left session', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.break_started', label: 'Agent break started', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.break_cancelled', label: 'Agent break cancelled', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.force_available', label: 'Agent made available by supervisor', group: 'Staffing', product: 'agency' },
  // One action each way (softphone-audit.ts): `started` is a switch asked for (applied or
  // queued) or a queued one applying (`applied`); `ended` is any way off the soft phone
  // (`via`) or a queued switch withdrawn (`withdrawn`). The labels say both halves.
  { value: 'agency_session.softphone_started', label: 'Agent switched (or queued a switch) to the soft phone', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.softphone_ended', label: 'Agent left the soft phone (or withdrew a queued switch)', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.away_ring_ended', label: "Agent's phone stopped ringing for inbound calls", group: 'Staffing', product: 'agency' },
  // Floor assist (LF4, LF5): an agent's Need help and how it ended, and a supervisor's message.
  { value: 'agency_session.help_raised', label: 'Agent asked for help', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.help_cancelled', label: 'Agent cancelled their request for help', group: 'Staffing', product: 'agency' },
  { value: 'agency_session.help_answered', label: "Supervisor answered an agent's request for help", group: 'Staffing', product: 'agency' },
  { value: 'agency_session.help_expired', label: "Agent's request for help expired unanswered", group: 'Staffing', product: 'agency' },
  { value: 'agency_session.help_session_ended', label: "Agent's request for help ended with their session", group: 'Staffing', product: 'agency' },
  { value: 'agency_session.message_sent', label: 'Supervisor sent an agent a message', group: 'Staffing', product: 'agency' },

  // Settings › Integrations (docs/integrations.md MV14): the account's link to MagickVoice.
  { value: 'agency_integration.connected', label: 'MagickVoice connected', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.checked', label: 'MagickVoice link checked', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.key_replaced', label: 'MagickVoice key replaced', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.disconnected', label: 'MagickVoice disconnected', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.connect_refused', label: 'MagickVoice connect refused', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.key_replace_refused', label: 'MagickVoice key replace refused', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.signing_secret_set', label: 'MagickVoice signing secret saved', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.signing_secret_replaced', label: 'MagickVoice signing secret replaced', group: 'Settings', product: 'agency' },
  { value: 'agency_integration.signing_secret_removed', label: 'MagickVoice signing secret removed', group: 'Settings', product: 'agency' },

  // Team, and the PLATFORM product — see {@link AuditProduct}. The labels say
  // "invitation" rather than "invite" because the noun is what the reader is
  // filtering for, and they name the two ENDS of the hand-off ("sent" /
  // "accepted") rather than its internal state, since the row that matters in a
  // dispute is the second one: it is the only record that a particular Firebase
  // identity was bound to this membership, and the only place a mismatch between
  // the invited address and the one used is written down.
  { value: 'user.invite_sent', label: 'Invitation sent', group: 'Team', product: 'platform' },
  { value: 'user.invite_claimed', label: 'Invitation accepted', group: 'Team', product: 'platform' },
  // Under Team: the group is the workspace's administration, and an account is
  // where a team works.
  { value: 'account.created', label: 'Account created', group: 'Team', product: 'platform' },
  { value: 'account.renamed', label: 'Account renamed', group: 'Team', product: 'platform' },
  // "Member's accounts", so it is not read as the organisation's hold below.
  { value: 'user.access_changed', label: "Member's accounts changed", group: 'Team', product: 'platform' },
  { value: 'user.membership_removed', label: 'Member removed', group: 'Team', product: 'platform' },
  { value: 'user.role_changed', label: "Member's role changed", group: 'Team', product: 'platform' },
  { value: 'user.access_paused', label: "Member's access paused", group: 'Team', product: 'platform' },
  { value: 'user.access_resumed', label: "Member's access turned back on", group: 'Team', product: 'platform' },
  { value: 'user.phone_released', label: "Mobile number no longer the member's", group: 'Team', product: 'platform' },
  { value: 'user.signed_out_everywhere', label: 'Member signed out everywhere', group: 'Team', product: 'platform' },
  { value: 'phone_number.accounts_changed', label: "Number's accounts changed", group: 'Team', product: 'platform' },
  // Under Team, with the account: the hold is on the whole organisation (docs/tenant-access.md).
  { value: 'tenant.access_changed', label: 'Account access changed', group: 'Team', product: 'platform' },
  // Where calls may go (docs/security.md SEC16), under Calls: a call refused for its destination,
  // and the first call to a new country.
  { value: 'dialling.destination_refused', label: 'Call refused: country or number range not allowed', group: 'Calls', product: 'platform' },
  { value: 'dialling.first_foreign_destination', label: 'First call to a new country', group: 'Calls', product: 'platform' },
] as const satisfies readonly AuditActionOption[];

/**
 * The served resource-type vocabulary, in the same order as the actions above. Its labels are
 * the contract's (`@magick-agency/contracts/api/platform/audit`), which the console's campaign
 * Activity page reads too; the checks below hold it to the catalog.
 */
export { PLATFORM_AUDIT_RESOURCE_TYPE_VOCABULARY };

/**
 * The product axis as a filter, in the same shape as the two above.
 *
 * A label names the zone, not its pages: an operator filtering here is asking
 * "which part of my workspace did this", not "which page".
 *
 * `'platform'` is offered because actions are written under it (see
 * {@link AuditProduct}): an option that always returns nothing reads to an
 * operator as "this never happened", which is the failure the two-direction
 * checks below exist to prevent.
 */
export const PLATFORM_AUDIT_PRODUCT_VOCABULARY = [
  { value: 'agency', label: 'Agency dialer' },
  // The shared zone: team and settings. "Organisation" rather than "Platform"
  // because "platform" is our word for the service, not the operator's for the
  // thing they administer.
  { value: 'platform', label: 'Organisation' },
] as const satisfies readonly { value: AuditProduct; label: string }[];

/**
 * The actor-type axis, served the same way and for the same reason.
 *
 * ── The labels are the reader's question, not the schema's word ─────────────
 * "Person" rather than "human", and "Automatic" rather than "system", because
 * the distinction this axis draws only pays off if a non-engineer reading the log
 * can act on it. The descriptions carry what two labels alone cannot.
 *
 * ── There is no option for a NULL `actor_type` ──────────────────────────────
 * A row may have none (the column is nullable), and that is not offerable as a
 * filter: "unknown" is an absence rather than a value. The module header's rule
 * applies to those rows as it does to an unrecognised action — they must still
 * RENDER, and `normalizeMasterRow` renders them.
 */
export const PLATFORM_AUDIT_ACTOR_TYPE_VOCABULARY = [
  {
    value: 'human',
    label: 'Person',
    description: 'A signed-in user performed this action.',
  },
  {
    value: 'system',
    label: 'Automatic',
    description: 'No caller — a scheduled or background process performed this action.',
  },
] as const satisfies readonly { value: PlatformAuditActorType; label: string; description: string }[];

/**
 * The product an action belongs to, or `null` for one this deployment does not
 * know.
 *
 * ── `null`, not a guess, and not a prefix rule ───────────────────────────────
 * The obvious shortcut is `action.startsWith('agency_')`. It is **already wrong
 * today**: `dnc_entry.created` and `dnc_entry.deleted` carry no such prefix and
 * are agency actions, so a prefix rule would misfile every DNC mark — silently,
 * and on the one surface whose whole job is to be believable. The mapping is
 * therefore stated per action, where a reader can disagree with it.
 *
 * `null` for an unrecognised action is the same rule the module header states
 * for the vocabulary as a whole: a row whose action is absent here must still
 * render. An unrecognised audit row is exactly the one nobody anticipated, and
 * labelling it with a guessed product is worse than saying nothing.
 */
export function auditProductForAction(action: string): AuditProduct | null {
  return PRODUCT_BY_ACTION.get(action) ?? null;
}

/**
 * Every action belonging to one product — what a `?product=` filter expands to.
 *
 * Derived from the vocabulary rather than listed again: a second list is a
 * second thing to forget, and this one has a compile-time guarantee of covering
 * exactly the catalog (see the `Exclude` pairs below).
 */
export function auditActionsForProduct(product: AuditProduct): string[] {
  return PLATFORM_AUDIT_ACTION_VOCABULARY
    .filter((action) => action.product === product)
    .map((action) => action.value);
}

const PRODUCT_BY_ACTION: ReadonlyMap<string, AuditProduct> = new Map(
  PLATFORM_AUDIT_ACTION_VOCABULARY.map((action) => [action.value, action.product]),
);

type ServedAction = (typeof PLATFORM_AUDIT_ACTION_VOCABULARY)[number]['value'];
type ServedResourceType = (typeof PLATFORM_AUDIT_RESOURCE_TYPE_VOCABULARY)[number]['value'];

/**
 * Exhaustiveness against the catalog, at compile time, in both directions.
 *
 * `satisfies` above only proves each entry is well-SHAPED; it says nothing about
 * anything missing, and nothing about an entry the catalog does not contain.
 *
 * Missing: a new action or resource type added to `catalog.ts` and forgotten
 * here is a filter that cannot select rows this service is already writing.
 *
 * Extra: an entry the catalog does not contain is worse than a crash — it is a
 * dropdown option an operator can pick that always returns nothing, which reads
 * as "this never happened".
 *
 * These are `tsc --noEmit` checks and `npm run lint` is exactly that, but vitest
 * does NOT type-check: a source file with a type error still runs. So
 * `test/unit/audit/vocabulary.test.ts` re-states all four checks at runtime,
 * and that is what fails under `npm test`.
 */
type MissingAction = Exclude<PlatformAuditAction, ServedAction>;
const _allActionsServed: MissingAction extends never ? true : MissingAction = true;
void _allActionsServed;

type UnwrittenAction = Exclude<ServedAction, PlatformAuditAction>;
const _noUnwrittenActions: UnwrittenAction extends never ? true : UnwrittenAction = true;
void _noUnwrittenActions;

type MissingResourceType = Exclude<PlatformAuditResourceType, ServedResourceType>;
const _allResourceTypesServed: MissingResourceType extends never ? true : MissingResourceType = true;
void _allResourceTypesServed;

type UnwrittenResourceType = Exclude<ServedResourceType, PlatformAuditResourceType>;
const _noUnwrittenResourceTypes: UnwrittenResourceType extends never ? true : UnwrittenResourceType = true;
void _noUnwrittenResourceTypes;

/**
 * Length, which the `Exclude` pairs above cannot see: they compare the union of
 * values, and a union collapses duplicates. Two entries with the same `value`
 * (a copy-paste while adding a group) would satisfy both directions and render
 * as the same option twice.
 */
type _ActionCountMatches = typeof PLATFORM_AUDIT_ACTIONS extends { length: infer N }
  ? typeof PLATFORM_AUDIT_ACTION_VOCABULARY extends { length: N } ? true : never
  : never;
const _actionCountMatches: _ActionCountMatches = true;
void _actionCountMatches;

type _ResourceTypeCountMatches = typeof PLATFORM_AUDIT_RESOURCE_TYPES extends { length: infer N }
  ? typeof PLATFORM_AUDIT_RESOURCE_TYPE_VOCABULARY extends { length: N } ? true : never
  : never;
const _resourceTypeCountMatches: _ResourceTypeCountMatches = true;
void _resourceTypeCountMatches;

type ServedActorType = (typeof PLATFORM_AUDIT_ACTOR_TYPE_VOCABULARY)[number]['value'];

/**
 * The same two-direction exhaustiveness the actions and resource types get, for
 * the same two reasons: a member of the enum with no entry here is a principal
 * kind the filter cannot select but the table contains, and an entry the enum
 * does not contain is an option that always returns nothing.
 */
type MissingActorType = Exclude<PlatformAuditActorType, ServedActorType>;
const _allActorTypesServed: MissingActorType extends never ? true : MissingActorType = true;
void _allActorTypesServed;

type UnwrittenActorType = Exclude<ServedActorType, PlatformAuditActorType>;
const _noUnwrittenActorTypes: UnwrittenActorType extends never ? true : UnwrittenActorType = true;
void _noUnwrittenActorTypes;

type _ActorTypeCountMatches = typeof PLATFORM_AUDIT_ACTOR_TYPES extends { length: infer N }
  ? typeof PLATFORM_AUDIT_ACTOR_TYPE_VOCABULARY extends { length: N } ? true : never
  : never;
const _actorTypeCountMatches: _ActorTypeCountMatches = true;
void _actorTypeCountMatches;
