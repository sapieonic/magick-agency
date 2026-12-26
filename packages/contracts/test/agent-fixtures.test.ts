import { describe, expect, it } from 'vitest';
import type * as Core from '../src/agency';
import { AGENCY_HELP_EXPIRY_MS } from '../src/agency/floor-assist';
import { AGENCY_SCRIPT_FIXED_PLACEHOLDERS } from '../src/agency/agent-script';
import {
  AGENCY_FACT_FIELDS_MAX,
  AGENCY_FACT_KEY_MAX_CHARS,
  AGENCY_FACT_KEY_PATTERN,
  AGENCY_FACT_LABEL_MAX_CHARS,
} from '../src/agency/customer-facts';
import type { AgencyApi, PlatformApi } from '../src/index';
import type { AgencyClientFlagMap } from '../src/flags';
import { buildLabels, buildLiterals, type LabelMap } from '../../../tooling/contracts-literals.mjs';
import actions from '../fixtures/agent/actions.json';
import customerHistory from '../fixtures/agent/customer-history.json';
import floorAssist from '../fixtures/agent/floor-assist.json';
import inbound from '../fixtures/agent/inbound.json';
import labels from '../fixtures/agent/labels.json';
import literals from '../fixtures/agent/literals.json';
import platform from '../fixtures/agent/platform.json';
import push from '../fixtures/agent/push.json';
import reads from '../fixtures/agent/reads.json';
import session from '../fixtures/agent/session.json';
import softphone from '../fixtures/agent/softphone.json';
import stationClient from '../fixtures/agent/station-client.json';
import station from '../fixtures/agent/station.json';

/**
 * The agent app's golden wire samples (`fixtures/agent/*.json`) against the contract.
 *
 * The mobile app is Dart, so it cannot compile against these types; its wire package
 * (`apps/mobile/packages/agency_wire`) decodes the same JSON files in its own suite. This
 * file is the TypeScript half: a contract change that a fixture no longer satisfies fails
 * `pnpm lint` here, and the fixture then has to be updated, which fails the Dart suite
 * until the Dart type follows.
 *
 * ── What the type check can and cannot see ──────────────────────────────────
 * A JSON import is typed with its literals WIDENED (`"ready"` is `string`), so a fixture
 * cannot be checked against a literal union directly. {@link fits} therefore checks the
 * fixture against the contract type with every literal union widened to its primitive
 * (`Widen`), plus a strict no-extra-keys rule (`Stray`), which together catch:
 *
 *   - a required field added to the contract and missing from the fixture;
 *   - a field removed or renamed in the contract and still present in the fixture
 *     (the error names the path, as `__stray_keys__: ".attempt.old_name"`);
 *   - a type or nullability change (`string` → `number`, `string | null` → `string`).
 *
 * The literal VALUES are covered elsewhere: `literals.json` is extracted from the sources
 * (and checked fresh below), the Dart suite fails on a literal its enums do not know, and
 * {@link LITERAL_FIELDS} checks the discriminants here at runtime.
 *
 * Type-level failures surface in `pnpm lint`; the runtime checks in `pnpm test`.
 */

// ── The type-level checks ────────────────────────────────────────────────────

/** `T` with every literal widened to its primitive, recursively. Optionality is kept. */
type Widen<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends null | undefined
        ? T
        : T extends readonly (infer E)[]
          ? Widen<E>[]
          : T extends object
            ? { [K in keyof T]: Widen<T[K]> }
            : T;

/** The object part of `T` (drops `null`, `undefined` and primitives from a union). */
type ObjectPart<T> = Extract<NonNullable<T>, object>;

/**
 * The paths of keys in the fixture `J` that the contract type `T` does not declare, as a
 * union of `".a.b"` strings; `never` when there are none. An index-signature object
 * (`Record<string, unknown>`) declares every key, and `unknown` ends the walk.
 */
type Stray<J, T, P extends string = ''> = unknown extends T
  ? never
  : J extends readonly (infer JE)[]
    ? ObjectPart<T> extends readonly (infer TE)[]
      ? Stray<JE, TE, `${P}[]`>
      : never
    : J extends object
      ? {
          [K in keyof J & string]: K extends keyof ObjectPart<T>
            ? Stray<J[K], ObjectPart<T>[K], `${P}.${K}`>
            : `${P}.${K}`;
        }[keyof J & string]
      : never;

/**
 * Checks one fixture against its contract type at compile time and returns it unchanged.
 * `fits<T>()(json)` fails `tsc` when `json` does not fit `Widen<T>` or has a stray key.
 */
function fits<T>() {
  return <J extends Widen<T>>(
    json: J & ([Stray<J, T>] extends [never] ? unknown : { __stray_keys__: Stray<J, T> }),
  ): J => json;
}

/** The request bodies the app sends: the server injects the actor fields itself. */
type AppBody<T> = Omit<T, keyof Core.AgencyActorFields>;

/** The body the invite-claim route sends on a 404/409 (`invites.routes.ts`). */
interface InviteClaimRefusalBody {
  error: string;
  message: string;
  status: PlatformApi.InviteUnavailableStatus | PlatformApi.InviteClaimRefusalStatus;
  email?: string;
  phone_last4?: string;
}

// Customer history (docs/customer-history.md): the search, the timeline and their refusals.
/**
 * The search answer with its timeline's entries checked one by one below: a JSON array of mixed
 * entries is typed as a union of shapes, which the stray-key walk cannot match to the
 * contract's discriminated union as a whole.
 */
type CustomerSearchResponseShell = Omit<AgencyApi.CustomerSearchResponse, 'timeline'> & {
  timeline: { entries: unknown[]; next_cursor: string | null };
};

const CUSTOMER_HISTORY = {
  search_request: fits<AgencyApi.CustomerSearchRequest>()(customerHistory.search_request),
  search_response: fits<CustomerSearchResponseShell>()(customerHistory.search_response),
  // The answer's timeline entries, one sample per kind (the runtime test below holds them equal).
  entry_softphone_call: fits<AgencyApi.CustomerTimelineSoftphoneCall>()(customerHistory.entry_softphone_call),
  entry_callback: fits<AgencyApi.CustomerTimelineCallback>()(customerHistory.entry_callback),
  entry_campaign_call: fits<AgencyApi.CustomerTimelineCampaignCall>()(customerHistory.entry_campaign_call),
  entry_dnc_mark: fits<AgencyApi.CustomerTimelineDncMark>()(customerHistory.entry_dnc_mark),
  entry_roster_entry: fits<AgencyApi.CustomerTimelineRosterEntry>()(customerHistory.entry_roster_entry),
  entry_inbound_call: fits<AgencyApi.CustomerTimelineInboundCall>()(customerHistory.entry_inbound_call),
  search_response_empty: fits<AgencyApi.CustomerSearchResponse>()(customerHistory.search_response_empty),
  timeline_request: fits<AgencyApi.CustomerTimelineRequest>()(customerHistory.timeline_request),
  timeline_page_last: fits<AgencyApi.CustomerTimelinePage>()(customerHistory.timeline_page_last),
  error_invalid_number: fits<AgencyApi.CustomerHistoryErrorResponse>()(customerHistory.error_invalid_number),
  error_search_expired: fits<AgencyApi.CustomerHistoryErrorResponse>()(customerHistory.error_search_expired),
  options_response: fits<AgencyApi.CustomerSearchOptionsResponse>()(customerHistory.options_response),
};

// The station frames are the dialer runtime's own shapes (the proxy relays them unchanged).
const STATION = {
  ready_first_join: fits<Core.AgencyStationReadyFrame>()(station.ready_first_join),
  ready_reconnect_live: fits<Core.AgencyStationReadyFrame>()(station.ready_reconnect_live),
  ready_reconnect_wrapup: fits<Core.AgencyStationReadyFrame>()(station.ready_reconnect_wrapup),
  ready_missed_release: fits<Core.AgencyStationReadyFrame>()(station.ready_missed_release),
  ready_device_away: fits<Core.AgencyStationReadyFrame>()(station.ready_device_away),
  // Mode B: back from `away_ring`. The `agent_state` the return sends first keeps the absence's start
  // as `since` (one absence, `away_ring` → `device_away`); `ready` follows on the same break.
  agent_state_after_away_ring_return: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_after_away_ring_return),
  ready_after_away_ring_return: fits<Core.AgencyStationReadyFrame>()(station.ready_after_away_ring_return),
  reserved: fits<Core.AgencyStationReservedFrame>()(station.reserved),
  reserved_redial: fits<Core.AgencyStationReservedFrame>()(station.reserved_redial),
  reserved_promise: fits<Core.AgencyStationReservedFrame>()(station.reserved_promise),
  countdown: fits<Core.AgencyStationCountdownFrame>()(station.countdown),
  bridged: fits<Core.AgencyStationBridgedFrame>()(station.bridged),
  released_completed: fits<Core.AgencyStationReleasedFrame>()(station.released_completed),
  released_no_answer: fits<Core.AgencyStationReleasedFrame>()(station.released_no_answer),
  wrapup_timed: fits<Core.AgencyStationWrapupFrame>()(station.wrapup_timed),
  wrapup_held_timerless: fits<Core.AgencyStationWrapupFrame>()(station.wrapup_held_timerless),
  wrapup_redial_offered: fits<Core.AgencyStationWrapupFrame>()(station.wrapup_redial_offered),
  wrapup_redial_used_up: fits<Core.AgencyStationWrapupFrame>()(station.wrapup_redial_used_up),
  agent_state_available: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_available),
  agent_state_break: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_break),
  agent_state_break_queued: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_break_queued),
  campaign_state_exhausted: fits<Core.AgencyStationCampaignStateFrame>()(station.campaign_state_exhausted),
  campaign_state_resumed_power: fits<Core.AgencyStationCampaignStateFrame>()(station.campaign_state_resumed_power),
  pong: fits<Core.AgencyStationPongFrame>()(station.pong),
  pong_without_ts: fits<Core.AgencyStationPongFrame>()(station.pong_without_ts),
  error: fits<Core.AgencyStationErrorFrame>()(station.error),
  bridge_status: fits<Core.AgencyStationBridgeStatusFrame>()(station.bridge_status),
  bridge_ended: fits<Core.AgencyStationBridgeEndedFrame>()(station.bridge_ended),
  media: fits<Core.AgencyStationMediaFrame>()(station.media),
  manual_call: fits<Core.AgencyStationManualCallFrame>()(station.manual_call),
  manual_call_owed: fits<Core.AgencyStationManualCallFrame>()(station.manual_call_owed),
  ready_softphone_session: fits<Core.AgencyStationReadyFrame>()(station.ready_softphone_session),
  agent_state_soft_phone: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_soft_phone),
  agent_state_switch_queued: fits<Core.AgencyStationAgentStateFrame>()(station.agent_state_switch_queued),
  queue_nothing_due: fits<Core.AgencyStationQueueFrame>()(station.queue_nothing_due),
  queue_due: fits<Core.AgencyStationQueueFrame>()(station.queue_due),
  // Late binding: a hidden dial ringing, then the count after unanswered ones, and the state at reconnect.
  dial_activity_ringing: fits<Core.AgencyStationDialActivityFrame>()(station.dial_activity_ringing),
  dial_activity_unanswered: fits<Core.AgencyStationDialActivityFrame>()(station.dial_activity_unanswered),
  ready_dial_activity: fits<Core.AgencyStationReadyFrame>()(station.ready_dial_activity),
  team_dial_activity_ringing: fits<Core.AgencyStationTeamDialActivityFrame>()(station.team_dial_activity_ringing),
  team_dial_activity_quiet: fits<Core.AgencyStationTeamDialActivityFrame>()(station.team_dial_activity_quiet),
  ready_team_dial_activity: fits<Core.AgencyStationReadyFrame>()(station.ready_team_dial_activity),
  // Inbound calls (docs/inbound.md §6): one call through its states, a withheld caller, the wait notice.
  inbound_call_offered: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_offered),
  inbound_call_connected: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_connected),
  inbound_call_outcome_owed: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_outcome_owed),
  inbound_call_settled: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_settled),
  inbound_call_withheld: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_withheld),
  customer_waiting: fits<Core.AgencyStationCustomerWaitingFrame>()(station.customer_waiting),
  customer_waiting_cleared: fits<Core.AgencyStationCustomerWaitingFrame>()(station.customer_waiting_cleared),
  // Mode B (IQ66): a push offer as the station's attach restates it, answered and not yet bound.
  inbound_call_push_accepted: fits<Core.AgencyStationInboundCallFrame>()(station.inbound_call_push_accepted),
  // Floor assist (LF4, LF5, LF15): sent once the app declares `caps=floor_assist`.
  ready_help_open: fits<Core.AgencyStationReadyFrame>()(station.ready_help_open),
  supervisor_message: fits<Core.AgencyStationSupervisorMessageFrame>()(station.supervisor_message),
  supervisor_message_unnamed: fits<Core.AgencyStationSupervisorMessageFrame>()(station.supervisor_message_unnamed),
  help_answered_listen: fits<Core.AgencyStationHelpAnsweredFrame>()(station.help_answered_listen),
  help_answered_message_unnamed: fits<Core.AgencyStationHelpAnsweredFrame>()(station.help_answered_message_unnamed),
  help_cleared_answered: fits<Core.AgencyStationHelpClearedFrame>()(station.help_cleared_answered),
  help_cleared_expired: fits<Core.AgencyStationHelpClearedFrame>()(station.help_cleared_expired),
  // Agent station (docs/agent-station.md): a booked call-later coming due, with typed facts (BE-4,
  // BE-6), and Need help raised while Ready (BE-9).
  reserved_call_later: fits<Core.AgencyStationReservedFrame>()(station.reserved_call_later),
  // AS19: the supervisor's chosen facts, labelled and keyed, one highlighted, one of each new type.
  reserved_facts_chosen: fits<Core.AgencyStationReservedFrame>()(station.reserved_facts_chosen),
  ready_help_open_ready: fits<Core.AgencyStationReadyFrame>()(station.ready_help_open_ready),
  // Tenant access (docs/tenant-access.md TA14): the account on hold (the agent view), and restored.
  tenant_access_on: fits<Core.AgencyStationTenantAccessFrame>()(station.tenant_access_on),
  tenant_access_off: fits<Core.AgencyStationTenantAccessFrame>()(station.tenant_access_off),
};

const STATION_CLIENT = {
  ping: fits<Core.AgencyStationPingFrame>()(stationClient.ping),
  ping_without_ts: fits<Core.AgencyStationPingFrame>()(stationClient.ping_without_ts),
  media: fits<Core.AgencyStationMediaFrame>()(stationClient.media),
};

const SESSION = {
  create_session_request: fits<Omit<Core.AgencyCreateSessionRequest, 'agent_user_id'>>()(
    session.create_session_request,
  ),
  bootstrap_first_join: fits<Core.AgencySessionBootstrap>()(session.bootstrap_first_join),
  bootstrap_retry_rehydrated: fits<Core.AgencySessionBootstrap>()(session.bootstrap_retry_rehydrated),
  // Agent station: icons, context roles and types, the script, the masked number, a pool queue.
  bootstrap_agent_station: fits<Core.AgencySessionBootstrap>()(session.bootstrap_agent_station),
  // AS19: the campaign's chosen facts and a script that uses their keys.
  bootstrap_facts_chosen: fits<Core.AgencySessionBootstrap>()(session.bootstrap_facts_chosen),
  station_token: fits<Core.AgencyStationTokenResponse>()(session.station_token),
  break_request: fits<Core.AgencySessionBreakRequest>()(session.break_request),
  session_state_available: fits<Core.AgencySessionStateResponse>()(session.session_state_available),
  session_state_break_queued: fits<Core.AgencySessionStateResponse>()(session.session_state_break_queued),
  break_request_device_away: fits<Core.AgencySessionBreakRequest>()(session.break_request_device_away),
  session_state_device_away: fits<Core.AgencySessionStateResponse>()(session.session_state_device_away),
  break_request_phone_call: fits<Core.AgencySessionBreakRequest>()(session.break_request_phone_call),
  session_state_phone_call: fits<Core.AgencySessionStateResponse>()(session.session_state_phone_call),
  break_request_away_ring: fits<Core.AgencySessionBreakRequest>()(session.break_request_away_ring),
  session_state_away_ring: fits<Core.AgencySessionStateResponse>()(session.session_state_away_ring),
  session_state_left: fits<Core.AgencySessionStateResponse>()(session.session_state_left),
  conflict_other_campaign: fits<Core.AgencySessionCampaignConflict>()(session.conflict_other_campaign),
  conflict_softphone: fits<Core.AgencySoftphoneSessionOnSoftphoneRefusal>()(session.conflict_softphone),
};

const ACTIONS = {
  hangup_response: fits<Core.AgencyHangupResponse>()(actions.hangup_response),
  disposition_request_callback: fits<AppBody<Core.AgencyDispositionRequest>>()(actions.disposition_request_callback),
  disposition_request_plain: fits<AppBody<Core.AgencyDispositionRequest>>()(actions.disposition_request_plain),
  disposition_response_callback: fits<Core.AgencyDispositionResponse>()(actions.disposition_response_callback),
  disposition_response_completed: fits<Core.AgencyDispositionResponse>()(actions.disposition_response_completed),
  disposition_response_suppress_unlisted: fits<Core.AgencyDispositionResponse>()(actions.disposition_response_suppress_unlisted),
  notes_request: fits<AppBody<Core.AgencyNotesRequest>>()(actions.notes_request),
  notes_response: fits<Core.AgencyNotesResponse>()(actions.notes_response),
  dnc_request: fits<AppBody<Core.AgencyDncRequest>>()(actions.dnc_request),
  dnc_response: fits<Core.AgencyDncResponse>()(actions.dnc_response),
  error_unknown_disposition_code: fits<Core.AgencyActionErrorResponse>()(actions.error_unknown_disposition_code),
  error_break_already_applied: fits<Core.AgencyActionErrorResponse>()(actions.error_break_already_applied),
  error_session_ended: fits<Core.AgencyActionErrorResponse>()(actions.error_session_ended),
  redial_request: fits<AppBody<Core.AgencyRedialRequest>>()(actions.redial_request),
  redial_response: fits<Core.AgencyRedialResponse>()(actions.redial_response),
  error_redial_limit_reached: fits<Core.AgencyActionErrorResponse>()(actions.error_redial_limit_reached),
  error_redial_blocked_dnc: fits<Core.AgencyActionErrorResponse>()(actions.error_redial_blocked_dnc),
  // Contact assignment: the agent's own-contact actions (public API layer shapes).
  agent_retry_request_selected: fits<AgencyApi.AgencyAgentRetryRequest>()(actions.agent_retry_request_selected),
  agent_retry_request_all: fits<AgencyApi.AgencyAgentRetryRequest>()(actions.agent_retry_request_all),
  agent_retry_response: fits<AgencyApi.AgencyAgentRetryResponse>()(actions.agent_retry_response),
  my_contact_call_request: fits<AgencyApi.AgencyMyContactCallRequest>()(actions.my_contact_call_request),
  my_contact_call_request_hours_override: fits<AgencyApi.AgencyMyContactCallRequest>()(
    actions.my_contact_call_request_hours_override,
  ),
  my_contact_call_response: fits<AgencyApi.AgencyMyContactCallResponse>()(actions.my_contact_call_response),
  error_contact_not_retryable: fits<AgencyApi.AgencyAgentRetryErrorResponse>()(actions.error_contact_not_retryable),
};

// The soft phone's routes (`/proxy/agency/softphone/*` and the SP7 switch). Bodies the
// app sends are the console's (`AgencyApi`, no actor fields); answers and refusals are
// the dialer contract's, which the public API layer passes through (the list and the
// detail are `AgencyApi` shapes: `agent_name` filled, `analysis_status`, the media leg).
const SOFTPHONE = {
  bootstrap_enabled: fits<Core.AgencySoftphoneBootstrap>()(softphone.bootstrap_enabled),
  bootstrap_finish_mode: fits<Core.AgencySoftphoneBootstrap>()(softphone.bootstrap_finish_mode),
  bootstrap_idle: fits<Core.AgencySoftphoneBootstrap>()(softphone.bootstrap_idle),
  session_response: fits<Core.AgencySoftphoneSessionResponse>()(softphone.session_response),
  call_create_request: fits<AgencyApi.AgencyManualCallCreateRequest>()(softphone.call_create_request),
  call_update_request: fits<AgencyApi.AgencyManualCallUpdateRequest>()(softphone.call_update_request),
  call_disposition_request: fits<AgencyApi.AgencyManualCallDispositionRequest>()(softphone.call_disposition_request),
  call_disposition_response: fits<Core.AgencyManualCallDispositionResponse>()(softphone.call_disposition_response),
  call_hangup_response: fits<Core.AgencyManualCall>()(softphone.call_hangup_response),
  call_dnc_request: fits<AgencyApi.AgencyManualCallDncRequest>()(softphone.call_dnc_request),
  call_dnc_response: fits<Core.AgencyManualCallDncResponse>()(softphone.call_dnc_response),
  calls_page: fits<AgencyApi.AgencyManualCallsPage>()(softphone.calls_page),
  call_detail_agent: fits<AgencyApi.AgencyManualCallDetail>()(softphone.call_detail_agent),
  session_state_switch_queued: fits<Core.AgencySessionStateResponse>()(softphone.session_state_switch_queued),
  refusal_dnc_listed: fits<Core.AgencySoftphoneDncListedRefusal>()(softphone.refusal_dnc_listed),
  refusal_dnc_override_not_allowed: fits<Core.AgencySoftphoneDncOverrideNotAllowedRefusal>()(
    softphone.refusal_dnc_override_not_allowed,
  ),
  refusal_dnc_override_limit_reached: fits<Core.AgencySoftphoneDncOverrideLimitRefusal>()(
    softphone.refusal_dnc_override_limit_reached,
  ),
  refusal_outside_hours: fits<Core.AgencySoftphoneOutsideHoursRefusal>()(softphone.refusal_outside_hours),
  refusal_outside_hours_ceiling: fits<Core.AgencySoftphoneOutsideHoursRefusal>()(softphone.refusal_outside_hours_ceiling),
  refusal_destination_not_allowed: fits<Core.AgencySoftphoneDestinationRefusal>()(softphone.refusal_destination_not_allowed),
  refusal_contact_in_flight: fits<Core.AgencySoftphoneContactInFlightRefusal>()(softphone.refusal_contact_in_flight),
  refusal_session_on_campaign: fits<Core.AgencySoftphoneSessionOnCampaignRefusal>()(
    softphone.refusal_session_on_campaign,
  ),
  refusal_outcome_pending: fits<Core.AgencySoftphoneCallPendingRefusal>()(softphone.refusal_outcome_pending),
  refusal_fields_invalid: fits<Core.AgencySoftphoneErrorResponse>()(softphone.refusal_fields_invalid),
  refusal_disposition_invalid: fits<Core.AgencySoftphoneDispositionInvalidRefusal>()(softphone.refusal_disposition_invalid),
  refusal_softphone_disabled: fits<Core.AgencySoftphoneErrorResponse>()(softphone.refusal_softphone_disabled),
  refusal_contact_assigned_elsewhere: fits<Core.AgencySoftphoneErrorResponse>()(
    softphone.refusal_contact_assigned_elsewhere,
  ),
};

// Inbound calls (`/proxy/agency/inbound/*`). Bodies the app sends are the console's (`AgencyApi`,
// no actor fields); the call routes' answers are the dialer contract's, which the public layer
// passes through; the Missed list, its count and the refusals are `AgencyApi` shapes.
const INBOUND = {
  call_response: fits<Core.AgencyInboundCallResponse>()(inbound.call_response),
  call_update_request: fits<AgencyApi.AgencyInboundCallUpdateRequest>()(inbound.call_update_request),
  call_hangup_response: fits<Core.AgencyInboundCallResponse>()(inbound.call_hangup_response),
  call_disposition_request: fits<AgencyApi.AgencyInboundCallDispositionRequest>()(inbound.call_disposition_request),
  call_disposition_response: fits<Core.AgencyInboundCallDispositionResponse>()(inbound.call_disposition_response),
  call_dnc_request: fits<AgencyApi.AgencyInboundCallDncRequest>()(inbound.call_dnc_request),
  call_dnc_response: fits<Core.AgencyInboundCallDncResponse>()(inbound.call_dnc_response),
  missed_page: fits<AgencyApi.AgencyInboundMissedPage>()(inbound.missed_page),
  missed_page_last: fits<AgencyApi.AgencyInboundMissedPage>()(inbound.missed_page_last),
  missed_handled_response: fits<AgencyApi.AgencyInboundMarkHandledResponse>()(inbound.missed_handled_response),
  missed_reopen_response: fits<AgencyApi.AgencyInboundReopenResponse>()(inbound.missed_reopen_response),
  missed_count: fits<AgencyApi.AgencyInboundMissedCountResponse>()(inbound.missed_count),
  missed_count_capped: fits<AgencyApi.AgencyInboundMissedCountResponse>()(inbound.missed_count_capped),
  missed_claim_response: fits<AgencyApi.AgencyInboundMissedClaimResponse>()(inbound.missed_claim_response),
  missed_count_since: fits<AgencyApi.AgencyInboundMissedCountResponse>()(inbound.missed_count_since),
  refusal_disposition_unknown_code: fits<AgencyApi.AgencyInboundErrorResponse>()(
    inbound.refusal_disposition_unknown_code,
  ),
  refusal_disposition_note_required: fits<AgencyApi.AgencyInboundErrorResponse>()(
    inbound.refusal_disposition_note_required,
  ),
  refusal_outcome_already_saved: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_outcome_already_saved),
  refusal_call_not_found: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_call_not_found),
  refusal_call_live: fits<AgencyApi.AgencyInboundCallLiveRefusal>()(inbound.refusal_call_live),
  refusal_inbound_disabled: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_inbound_disabled),
  refusal_missed_call_claimed: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_missed_call_claimed),
  // Mode B's ring routes (IQ71).
  refusal_ring_not_offered: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_ring_not_offered),
  refusal_already_accepted: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_already_accepted),
  refusal_ring_expired: fits<AgencyApi.AgencyInboundErrorResponse>()(inbound.refusal_ring_expired),
};

// Mode B (IQ58–IQ74): the push devices, the ring pushes, the ring routes and the away-ring
// refusals. The dialer contract's shapes (`agency/push-devices.ts`, `agency/inbound.ts`).
// Floor assist (LF4, LF13, LF15): the agent's Need help raise and cancel, and their refusals.
const FLOOR_ASSIST = {
  help_response_raised: fits<Core.AgencyHelpResponse>()(floorAssist.help_response_raised),
  help_response_raised_in_wrapup: fits<Core.AgencyHelpResponse>()(floorAssist.help_response_raised_in_wrapup),
  help_response_raised_on_break: fits<Core.AgencyHelpResponse>()(floorAssist.help_response_raised_on_break),
  help_response_cleared: fits<Core.AgencyHelpResponse>()(floorAssist.help_response_cleared),
  refusal_floor_assist_disabled: fits<Core.AgencyFloorAssistErrorResponse>()(floorAssist.refusal_floor_assist_disabled),
  refusal_help_not_on_call: fits<Core.AgencyFloorAssistErrorResponse>()(floorAssist.refusal_help_not_on_call),
};

const PUSH = {
  device_status_ringing: fits<Core.AgencyPushDeviceStatus>()(push.device_status_ringing),
  device_status_unregistered: fits<Core.AgencyPushDeviceStatus>()(push.device_status_unregistered),
  device_status_failed_opted_out: fits<Core.AgencyPushDeviceStatus>()(push.device_status_failed_opted_out),
  put_request: fits<Core.AgencyPushDevicePutRequest>()(push.put_request),
  put_request_refresh: fits<Core.AgencyPushDevicePutRequest>()(push.put_request_refresh),
  patch_request_stop_ringing: fits<Core.AgencyPushDevicePatchRequest>()(push.patch_request_stop_ringing),
  push_ring: fits<Core.AgencyRingPush>()(push.push_ring),
  push_ring_cancel: fits<Core.AgencyRingPush>()(push.push_ring_cancel),
  push_ring_off: fits<Core.AgencyRingPush>()(push.push_ring_off),
  push_test_ring: fits<Core.AgencyRingPush>()(push.push_test_ring),
  ring_answering_request: fits<Core.AgencyInboundRingAnsweringRequest>()(push.ring_answering_request),
  ring_answering_response: fits<Core.AgencyInboundRingAnsweringResponse>()(push.ring_answering_response),
  ring_decline_request: fits<Core.AgencyInboundRingDeclineRequest>()(push.ring_decline_request),
  ring_decline_request_busy: fits<Core.AgencyInboundRingDeclineRequest>()(push.ring_decline_request_busy),
  ring_decline_response: fits<Core.AgencyInboundRingDeclineResponse>()(push.ring_decline_response),
  ring_accept_request: fits<Core.AgencyInboundRingAcceptRequest>()(push.ring_accept_request),
  ring_accept_response: fits<Core.AgencyInboundRingAcceptResponse>()(push.ring_accept_response),
  refusal_ring_not_allowed: fits<Core.AgencyAwayRingRefusal>()(push.refusal_ring_not_allowed),
  refusal_no_push_device: fits<Core.AgencyAwayRingRefusal>()(push.refusal_no_push_device),
};

// The agent's reads are public-API-layer shapes, so they are checked against `AgencyApi`.
const READS = {
  my_assignments: fits<AgencyApi.AgencyMyAssignments>()(reads.my_assignments),
  my_assignments_empty: fits<AgencyApi.AgencyMyAssignments>()(reads.my_assignments_empty),
  my_campaigns: fits<AgencyApi.AgencyStaffingHistory>()(reads.my_campaigns),
  my_stats: fits<AgencyApi.AgencyAgentStats>()(reads.my_stats),
  my_stats_unmeasured: fits<AgencyApi.AgencyAgentStats>()(reads.my_stats_unmeasured),
  my_stats_calls_taken: fits<AgencyApi.AgencyAgentStats>()(reads.my_stats_calls_taken),
  my_attempts: fits<AgencyApi.AgencyKeysetPage<AgencyApi.AgencyAttempt>>()(reads.my_attempts),
  my_attempts_last_page: fits<AgencyApi.AgencyKeysetPage<AgencyApi.AgencyAttempt>>()(reads.my_attempts_last_page),
  my_contacts_summary: fits<AgencyApi.AgencyMyContactsSummary>()(reads.my_contacts_summary),
  my_contacts: fits<AgencyApi.AgencyKeysetPage<AgencyApi.AgencyMyContact>>()(reads.my_contacts),
  my_contacts_last_page: fits<AgencyApi.AgencyKeysetPage<AgencyApi.AgencyMyContact>>()(reads.my_contacts_last_page),
  // Agent station (BE-1 to BE-3): My day with a target and call-laters, and a pool campaign's empty day.
  my_day: fits<AgencyApi.AgencyMyDay>()(reads.my_day),
  my_day_pool_no_target: fits<AgencyApi.AgencyMyDay>()(reads.my_day_pool_no_target),
  my_day_calls_taken: fits<AgencyApi.AgencyMyDay>()(reads.my_day_calls_taken),
  // My calls (docs/call-log.md §7): every type on one page, To follow up with its callbacks, a last page.
  my_calls: fits<AgencyApi.AgencyMyCallsPage>()(reads.my_calls),
  my_calls_to_follow_up: fits<AgencyApi.AgencyMyCallsPage>()(reads.my_calls_to_follow_up),
  my_calls_last_page: fits<AgencyApi.AgencyMyCallsPage>()(reads.my_calls_last_page),
  // CL62, CL64 (docs/call-log.md §12): one customer's calls, with Play hints and the outcome filter.
  my_calls_customer: fits<AgencyApi.AgencyMyCallsPage>()(reads.my_calls_customer),
};

const PLATFORM = {
  session_request: fits<PlatformApi.SessionRequest>()(platform.session_request),
  session_response: fits<PlatformApi.SessionResponse>()(platform.session_response),
  session_response_phone: fits<PlatformApi.SessionResponse>()(platform.session_response_phone),
  // Tenant access (TA14): the agent's tenant on hold, its view in the agent audience.
  session_response_on_hold: fits<PlatformApi.SessionResponse>()(platform.session_response_on_hold),
  me_response: fits<PlatformApi.MeResponse>()(platform.me_response),
  me_response_paused: fits<PlatformApi.MeResponse>()(platform.me_response_paused),
  session_refusal: fits<PlatformApi.SessionRefusal>()(platform.session_refusal),
  session_refusal_invite_expired: fits<PlatformApi.SessionRefusal>()(platform.session_refusal_invite_expired),
  session_refusal_invite_pending: fits<PlatformApi.SessionRefusal>()(platform.session_refusal_invite_pending),
  my_accounts: fits<PlatformApi.MyAccountsResponse>()(platform.my_accounts),
  invite_lookup_pending: fits<Extract<PlatformApi.InviteLookup, { status: 'pending' }>>()(
    platform.invite_lookup_pending,
  ),
  invite_lookup_pending_phone: fits<Extract<PlatformApi.InviteLookup, { status: 'pending' }>>()(
    platform.invite_lookup_pending_phone,
  ),
  invite_lookup_expired: fits<Exclude<PlatformApi.InviteLookup, { status: 'pending' }>>()(
    platform.invite_lookup_expired,
  ),
  invite_claim_request: fits<{ id_token: string }>()(platform.invite_claim_request),
  invite_claim_refusal: fits<InviteClaimRefusalBody>()(platform.invite_claim_refusal),
  invite_claim_refusal_phone: fits<InviteClaimRefusalBody>()(platform.invite_claim_refusal_phone),
  feature_flags: fits<AgencyClientFlagMap>()(platform.feature_flags),
  notification_preferences: fits<PlatformApi.NotificationPreferencesResponse>()(platform.notification_preferences),
  notification_update: fits<PlatformApi.NotificationPreferenceUpdate>()(platform.notification_update),
  error_generic: fits<{ error: string; code?: string; message: string }>()(platform.error_generic),
  client_config: fits<PlatformApi.ClientConfigResponse>()(platform.client_config),
  uplink_probe_response: fits<PlatformApi.UplinkProbeResponse>()(platform.uplink_probe_response),
  error_not_staffed: fits<Core.AgencyActionErrorResponse>()(platform.error_not_staffed),
  // TA5: the 423 any tenant-scoped write may answer while the account is on hold.
  error_tenant_read_only: fits<PlatformApi.TenantAccessRefusalBody>()(platform.error_tenant_read_only),
};

// ── The runtime checks ───────────────────────────────────────────────────────

type Vocabulary = { source: string; values: string[] };
const vocab = (key: string): string[] => {
  const entry = (literals as unknown as Record<string, Vocabulary | undefined>)[key];
  if (!entry) throw new Error(`literals.json has no "${key}"`);
  return entry.values;
};

/**
 * The literal-typed fields of the fixtures, checked against the extracted vocabularies at
 * runtime because the JSON import cannot carry them to the type check. `path` is a dotted
 * path into one sample; a `null`/absent value is skipped (nullability is the type check's).
 */
const LITERAL_FIELDS: Array<[file: string, sample: string, path: string, vocabulary: string]> = [
  ...Object.keys(station).map((s): [string, string, string, string] => ['station', s, 'event', 'station_server_events']),
  ['station', 'ready_first_join', 'state', 'agent_states'],
  ['station', 'ready_reconnect_live', 'state', 'agent_states'],
  ['station', 'ready_reconnect_live', 'pending_state', 'agent_states'],
  ['station', 'ready_reconnect_live', 'active_attempt.state', 'attempt_states'],
  ['station', 'ready_reconnect_live', 'active_attempt.prior_attempts.0.outcome', 'attempt_outcomes'],
  ['station', 'ready_missed_release', 'missed_release.reason', 'release_reasons'],
  ['station', 'ready_device_away', 'state', 'agent_states'],
  ['station', 'ready_device_away', 'break_reason', 'reserved_break_codes'],
  ...['agent_state_after_away_ring_return', 'ready_after_away_ring_return'].flatMap((s): Array<[string, string, string, string]> => [
    ['station', s, 'state', 'agent_states'],
    ['station', s, 'break_reason', 'reserved_break_codes'],
  ]),
  ['station', 'reserved', 'attempt.prior_attempts.0.outcome', 'attempt_outcomes'],
  ['station', 'released_completed', 'reason', 'release_reasons'],
  ['station', 'released_no_answer', 'reason', 'release_reasons'],
  ['station', 'wrapup_held_timerless', 'wrapup.held_reason', 'wrapup_hold_reasons'],
  ['station', 'agent_state_available', 'state', 'agent_states'],
  ['station', 'agent_state_break', 'state', 'agent_states'],
  ['station', 'agent_state_break_queued', 'pending_state', 'agent_states'],
  ['station', 'campaign_state_exhausted', 'status', 'campaign_statuses'],
  ['station', 'campaign_state_exhausted', 'reason', 'campaign_change_reasons'],
  ['station', 'campaign_state_resumed_power', 'status', 'campaign_statuses'],
  ['station', 'campaign_state_resumed_power', 'reason', 'campaign_change_reasons'],
  ['station', 'campaign_state_resumed_power', 'dialling_mode', 'dialling_modes'],
  ['station', 'error', 'code', 'station_error_codes'],
  ['station', 'bridge_status', 'status', 'bridge_statuses'],
  ['station', 'manual_call', 'call.state', 'attempt_states'],
  ['session', 'bootstrap_first_join', 'state', 'agent_states'],
  ['session', 'bootstrap_first_join', 'campaign_status', 'campaign_statuses'],
  ['session', 'bootstrap_retry_rehydrated', 'state', 'agent_states'],
  ['session', 'bootstrap_retry_rehydrated', 'break_reason', 'reserved_break_codes'],
  ['session', 'session_state_break_queued', 'kind', 'session_kinds'],
  ['session', 'session_state_break_queued', 'pending_state', 'agent_states'],
  ['session', 'session_state_device_away', 'state', 'agent_states'],
  ['session', 'session_state_device_away', 'break_reason', 'reserved_break_codes'],
  ['session', 'break_request_device_away', 'reason', 'reserved_break_codes'],
  ['session', 'session_state_phone_call', 'state', 'agent_states'],
  ['session', 'session_state_phone_call', 'break_reason', 'reserved_break_codes'],
  ['session', 'break_request_phone_call', 'reason', 'reserved_break_codes'],
  ['platform', 'error_not_staffed', 'code', 'action_error_codes'],
  ['session', 'conflict_other_campaign', 'code', 'action_error_codes'],
  ['session', 'conflict_other_campaign', 'state', 'agent_states'],
  ['actions', 'hangup_response', 'state', 'attempt_states'],
  ['actions', 'disposition_response_callback', 'contact_state', 'contact_states'],
  ['actions', 'disposition_response_callback', 'agent_state', 'agent_states'],
  ['actions', 'dnc_request', 'scope', 'dnc_scopes'],
  ['actions', 'dnc_response', 'contact_state', 'contact_states'],
  ['actions', 'error_unknown_disposition_code', 'code', 'action_error_codes'],
  ['actions', 'error_break_already_applied', 'code', 'action_error_codes'],
  ['actions', 'error_session_ended', 'code', 'action_error_codes'],
  ['reads', 'my_attempts', 'rows.0.state', 'attempt_states'],
  ['reads', 'my_attempts', 'rows.0.outcome', 'attempt_outcomes'],
  ['reads', 'my_attempts', 'rows.1.outcome', 'attempt_outcomes'],
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((i): [string, string, string, string] => ['reads', 'my_calls', `rows.${i}.type`, 'call_log_types']),
  ...[0, 1, 2].map((i): [string, string, string, string] => ['reads', 'my_calls_to_follow_up', `rows.${i}.type`, 'call_log_types']),
  ...[0, 1, 2].map((i): [string, string, string, string] => ['reads', 'my_calls_to_follow_up', `rows.${i}.follow_up.reason`, 'inbound_missed_reasons']),
  ...[0, 1, 2].map((i): [string, string, string, string] => ['reads', 'my_calls_to_follow_up', `rows.${i}.follow_up.status`, 'inbound_follow_up_statuses']),
  ['reads', 'my_calls_to_follow_up', 'rows.2.follow_up.closed_cause', 'inbound_closed_causes'],
  ['platform', 'session_response', 'memberships.0.role', 'roles'],
  ['platform', 'invite_lookup_pending', 'invite.role', 'roles'],
  ['platform', 'invite_lookup_expired', 'status', 'invite_unavailable_statuses'],
  ['platform', 'invite_claim_refusal', 'status', 'invite_claim_refusal_statuses'],
  ['platform', 'invite_claim_refusal_phone', 'status', 'invite_claim_refusal_statuses'],
  // The soft phone.
  ['station', 'ready_softphone_session', 'state', 'agent_states'],
  ['station', 'ready_softphone_session', 'break_reason', 'reserved_break_codes'],
  ['station', 'agent_state_soft_phone', 'state', 'agent_states'],
  ['station', 'agent_state_soft_phone', 'break_reason', 'reserved_break_codes'],
  ['station', 'agent_state_switch_queued', 'state', 'agent_states'],
  ['station', 'agent_state_switch_queued', 'pending_state', 'agent_states'],
  ['station', 'agent_state_switch_queued', 'pending_break_reason', 'reserved_break_codes'],
  ['station', 'manual_call', 'call.state', 'manual_call_states'],
  ['station', 'manual_call_owed', 'call.state', 'manual_call_states'],
  ['station', 'manual_call_owed', 'call.outcome', 'manual_call_outcomes'],
  ['station', 'manual_call_owed', 'call.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'bootstrap_enabled', 'session.kind', 'session_kinds'],
  ['softphone', 'bootstrap_enabled', 'session.state', 'agent_states'],
  ['softphone', 'bootstrap_enabled', 'session.break_reason', 'reserved_break_codes'],
  ['softphone', 'bootstrap_enabled', 'call.state', 'manual_call_states'],
  ['softphone', 'bootstrap_enabled', 'call.contact.state', 'contact_states'],
  ['softphone', 'bootstrap_enabled', 'call.contact.prior_attempts.0.outcome', 'attempt_outcomes'],
  ['softphone', 'bootstrap_enabled', 'taggable_campaigns.0.status', 'campaign_statuses'],
  ['softphone', 'bootstrap_enabled', 'call_campaign.status', 'campaign_statuses'],
  ...[0, 1, 2, 3, 4].map((i): [string, string, string, string] => [
    'softphone', 'bootstrap_enabled', `call_fields.${i}.type`, 'call_field_types',
  ]),
  ['softphone', 'bootstrap_finish_mode', 'session.kind', 'session_kinds'],
  ['softphone', 'bootstrap_finish_mode', 'session.state', 'agent_states'],
  ['softphone', 'bootstrap_finish_mode', 'call.state', 'manual_call_states'],
  ['softphone', 'bootstrap_finish_mode', 'call.outcome', 'manual_call_outcomes'],
  ['softphone', 'bootstrap_finish_mode', 'call.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'bootstrap_finish_mode', 'call_fields.0.type', 'call_field_types'],
  ['softphone', 'bootstrap_idle', 'taggable_campaigns.0.status', 'campaign_statuses'],
  ['softphone', 'session_response', 'kind', 'session_kinds'],
  ['softphone', 'session_response', 'state', 'agent_states'],
  ['softphone', 'session_response', 'break_reason', 'reserved_break_codes'],
  ['softphone', 'call_disposition_response', 'call.state', 'manual_call_states'],
  ['softphone', 'call_disposition_response', 'call.outcome', 'manual_call_outcomes'],
  ['softphone', 'call_disposition_response', 'call.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'call_disposition_response', 'call.disposition_source', 'manual_call_disposition_sources'],
  ['softphone', 'call_disposition_response', 'contact_state', 'contact_states'],
  ['softphone', 'call_hangup_response', 'state', 'manual_call_states'],
  ['softphone', 'call_dnc_response', 'scope', 'dnc_entry_scopes'],
  ['softphone', 'call_dnc_response', 'contact_state', 'contact_states'],
  ['softphone', 'calls_page', 'rows.0.state', 'manual_call_states'],
  ['softphone', 'calls_page', 'rows.0.outcome', 'manual_call_outcomes'],
  ['softphone', 'calls_page', 'rows.0.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'calls_page', 'rows.0.disposition_source', 'manual_call_disposition_sources'],
  ['softphone', 'calls_page', 'rows.0.contact.state', 'contact_states'],
  ['softphone', 'calls_page', 'rows.1.outcome', 'manual_call_outcomes'],
  ['softphone', 'calls_page', 'rows.1.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'call_detail_agent', 'call.state', 'manual_call_states'],
  ['softphone', 'call_detail_agent', 'call.outcome', 'manual_call_outcomes'],
  ['softphone', 'call_detail_agent', 'call.end_reason', 'manual_call_end_reasons'],
  ['softphone', 'call_detail_agent', 'call.disposition_source', 'manual_call_disposition_sources'],
  ['softphone', 'call_detail_agent', 'call.contact.state', 'contact_states'],
  ['softphone', 'call_detail_agent', 'call.contact.prior_attempts.0.outcome', 'attempt_outcomes'],
  ['softphone', 'call_detail_agent', 'overrides.dnc_entry.scope', 'dnc_entry_scopes'],
  ['softphone', 'call_detail_agent', 'call_availability', 'call_availabilities'],
  // Contact assignment.
  ['station', 'queue_nothing_due', 'reason', 'queue_idle_reasons'],
  ['session', 'bootstrap_first_join', 'assignment_mode', 'assignment_modes'],
  ['session', 'bootstrap_first_join', 'queue.reason', 'queue_idle_reasons'],
  ['reads', 'my_contacts_summary', 'assignment_mode', 'assignment_modes'],
  ['reads', 'my_contacts_summary', 'queue.reason', 'queue_idle_reasons'],
  ['reads', 'my_contacts', 'rows.0.bucket', 'my_contact_buckets'],
  ['reads', 'my_contacts', 'rows.0.state', 'contact_states'],
  ['reads', 'my_contacts', 'rows.1.bucket', 'my_contact_buckets'],
  ['reads', 'my_contacts', 'rows.2.bucket', 'my_contact_buckets'],
  ['reads', 'my_contacts', 'rows.1.retry.blocked', 'agent_retry_blocks'],
  ['reads', 'my_contacts', 'rows.2.retry.blocked', 'agent_retry_blocks'],
  ['actions', 'agent_retry_response', 'skipped.0.blocked', 'agent_retry_blocks'],
  ['actions', 'my_contact_call_response', 'override_applied.0', 'override_kinds'],
  ['actions', 'error_contact_not_retryable', 'code', 'agent_retry_error_codes'],
  ['actions', 'error_contact_not_retryable', 'details.blocked', 'agent_retry_blocks'],
  ['softphone', 'refusal_contact_assigned_elsewhere', 'code', 'softphone_error_codes'],
  ['softphone', 'session_state_switch_queued', 'kind', 'session_kinds'],
  ['softphone', 'session_state_switch_queued', 'state', 'agent_states'],
  ['softphone', 'session_state_switch_queued', 'pending_state', 'agent_states'],
  ['softphone', 'session_state_switch_queued', 'break_reason', 'reserved_break_codes'],
  ['softphone', 'refusal_dnc_listed', 'entry.scope', 'dnc_entry_scopes'],
  ['softphone', 'refusal_dnc_override_not_allowed', 'code', 'softphone_error_codes'],
  ['softphone', 'refusal_dnc_override_not_allowed', 'entry.scope', 'dnc_entry_scopes'],
  ['softphone', 'refusal_dnc_override_limit_reached', 'code', 'softphone_error_codes'],
  ['softphone', 'refusal_outside_hours', 'timezone_source', 'hours_timezone_sources'],
  ['softphone', 'refusal_outside_hours_ceiling', 'code', 'softphone_error_codes'],
  ['softphone', 'refusal_outside_hours_ceiling', 'timezone_source', 'hours_timezone_sources'],
  ['softphone', 'refusal_outside_hours_ceiling', 'limit', 'hours_limits'],
  ['softphone', 'refusal_destination_not_allowed', 'code', 'softphone_error_codes'],
  ['softphone', 'refusal_destination_not_allowed', 'reason', 'destination_refusal_reasons'],
  ['softphone', 'refusal_session_on_campaign', 'state', 'agent_states'],
  ['softphone', 'refusal_outcome_pending', 'call.state', 'manual_call_states'],
  // Customer history.
  ['customer-history', 'search_request', 'by', 'customer_search_bys'],
  ['customer-history', 'search_response', 'key.by', 'customer_search_bys'],
  ['customer-history', 'search_response', 'summary.contacts.0.state', 'contact_states'],
  ['customer-history', 'search_response', 'summary.contacts.1.state', 'contact_states'],
  ['customer-history', 'search_response', 'summary.contacts.0.campaign.status', 'campaign_statuses'],
  ['customer-history', 'search_response', 'summary.totals.last_contacted.channel', 'customer_timeline_channels'],
  ['customer-history', 'search_response', 'summary.totals.last_contacted.outcome', 'attempt_outcomes'],
  ['customer-history', 'search_response', 'summary.dnc.0.scope', 'dnc_entry_scopes'],
  ['customer-history', 'search_response', 'summary.open.live_calls.0.channel', 'customer_timeline_channels'],
  ['customer-history', 'search_response', 'summary.filter_options.outcomes.0', 'attempt_outcomes'],
  ...[0, 1, 2, 3, 4, 5].map((i): [string, string, string, string] => [
    'customer-history', 'search_response', `timeline.entries.${i}.kind`, 'customer_timeline_kinds',
  ]),
  ['customer-history', 'search_response', 'timeline.entries.0.outcome', 'attempt_outcomes'],
  ['customer-history', 'search_response', 'timeline.entries.0.recording', 'customer_recording_states'],
  ['customer-history', 'search_response', 'timeline.entries.1.status', 'customer_callback_statuses'],
  ['customer-history', 'search_response', 'timeline.entries.1.source.channel', 'customer_timeline_channels'],
  ['customer-history', 'search_response', 'timeline.entries.2.recording', 'customer_recording_states'],
  ['customer-history', 'search_response', 'timeline.entries.2.override_applied.0', 'override_kinds'],
  ['customer-history', 'search_response', 'timeline.entries.3.entry.scope', 'dnc_entry_scopes'],
  ['customer-history', 'search_response', 'timeline.entries.5.outcome', 'inbound_call_outcomes'],
  ['customer-history', 'search_response', 'timeline.entries.5.recording', 'customer_recording_states'],
  ['customer-history', 'search_response', 'timeline.entries.5.follow_up.status', 'inbound_follow_up_statuses'],
  ['customer-history', 'search_response', 'timeline.entries.5.follow_up.reason', 'inbound_missed_reasons'],
  ['customer-history', 'search_response', 'timeline.entries.5.follow_up.handled_reason', 'inbound_handled_reasons'],
  ['customer-history', 'timeline_request', 'filters.channel', 'customer_timeline_channels'],
  ['customer-history', 'timeline_request', 'filters.outcomes.0', 'attempt_outcomes'],
  ['customer-history', 'error_invalid_number', 'code', 'customer_history_error_codes'],
  ['customer-history', 'error_invalid_number', 'number_error', 'customer_search_number_errors'],
  ['customer-history', 'error_search_expired', 'code', 'customer_history_error_codes'],
  // Inbound calls: the vocabularies they share with outbound (the inbound ones: INBOUND_LITERAL_FIELDS).
  ...['inbound_call_offered', 'inbound_call_connected', 'inbound_call_outcome_owed', 'inbound_call_settled']
    .flatMap((s): Array<[string, string, string, string]> => [
      ['station', s, 'call.match.contact_state', 'contact_states'],
      ['station', s, 'call.match.prior_attempts.0.outcome', 'attempt_outcomes'],
      ['station', s, 'call.match.prior_attempts.1.outcome', 'attempt_outcomes'],
    ]),
  ['inbound', 'call_disposition_response', 'contact_state', 'contact_states'],
  ['inbound', 'call_dnc_response', 'scope', 'dnc_entry_scopes'],
  ['inbound', 'call_dnc_response', 'contact_state', 'contact_states'],
  ...Object.keys(softphone)
    .filter((s) => s.startsWith('refusal_'))
    .map((s): [string, string, string, string] => ['softphone', s, 'code', 'softphone_error_codes']),
];

/**
 * The inbound literal fields, checked against the inbound vocabularies `literals.json` extracts
 * (the ones the app switches on). Same path and vocabulary rules as {@link LITERAL_FIELDS}.
 */
const INBOUND_CALL_SAMPLES = [
  'inbound_call_offered', 'inbound_call_connected', 'inbound_call_outcome_owed', 'inbound_call_settled',
  'inbound_call_withheld', 'inbound_call_push_accepted',
] as const;
const MISSED_ROWS: Array<[string, string]> = [
  ['missed_page', 'rows.0'], ['missed_page', 'rows.1'], ['missed_page', 'rows.2'], ['missed_page_last', 'rows.0'],
  ['missed_handled_response', 'call'], ['missed_reopen_response', 'call'], ['missed_claim_response', 'call'],
];
type InboundField = [file: string, sample: string, path: string, vocabulary: string];
const INBOUND_LITERAL_FIELDS: InboundField[] = [
  ...INBOUND_CALL_SAMPLES.flatMap((s): InboundField[] => [
    ['station', s, 'call.state', 'inbound_call_states'],
    ['station', s, 'call.outcome', 'inbound_call_outcomes'],
    ['station', s, 'call.catalog_source', 'inbound_catalog_sources'],
    ['station', s, 'call.sticky.reason', 'inbound_sticky_reasons'],
    ['station', s, 'call.offer_channel', 'inbound_offer_channels'],
  ]),
  ...['call_response', 'call_hangup_response', 'call_disposition_response'].flatMap((s): InboundField[] => [
    ['inbound', s, 'call.state', 'inbound_call_states'],
    ['inbound', s, 'call.outcome', 'inbound_call_outcomes'],
    ['inbound', s, 'call.catalog_source', 'inbound_catalog_sources'],
    ['inbound', s, 'call.sticky.reason', 'inbound_sticky_reasons'],
    ['inbound', s, 'call.offer_channel', 'inbound_offer_channels'],
  ]),
  ...MISSED_ROWS.flatMap(([s, row]): InboundField[] => [
    ['inbound', s, `${row}.reason`, 'inbound_missed_reasons'],
    ['inbound', s, `${row}.closed_cause`, 'inbound_closed_causes'],
    ['inbound', s, `${row}.outcome`, 'inbound_call_outcomes'],
    ['inbound', s, `${row}.status`, 'inbound_follow_up_statuses'],
    ['inbound', s, `${row}.handled_reason`, 'inbound_handled_reasons'],
  ]),
  ...Object.keys(inbound)
    .filter((s) => s.startsWith('refusal_'))
    .map((s): InboundField => ['inbound', s, 'code', 'inbound_error_codes']),
  // Mode B.
  ...['device_status_ringing', 'device_status_failed_opted_out'].map((s): InboundField => ['push', s, 'device.platform', 'push_platforms']),
  ['push', 'device_status_failed_opted_out', 'device.last_failure_reason', 'push_failure_reasons'],
  ...['put_request', 'put_request_refresh'].map((s): InboundField => ['push', s, 'platform', 'push_platforms']),
  ...['push_ring', 'push_ring_cancel', 'push_ring_off', 'push_test_ring'].map((s): InboundField => ['push', s, 'type', 'ring_push_types']),
  ['push', 'push_ring_cancel', 'reason', 'inbound_ring_results'],
  ['push', 'push_ring_off', 'reason', 'ring_off_reasons'],
  ...['ring_decline_request', 'ring_decline_request_busy'].map((s): InboundField => ['push', s, 'reason', 'inbound_ring_decline_reasons']),
  ['push', 'ring_decline_response', 'ring_result', 'inbound_ring_results'],
  ['push', 'ring_accept_response', 'call.state', 'inbound_call_states'],
  ['push', 'ring_accept_response', 'call.offer_channel', 'inbound_offer_channels'],
  ...['refusal_ring_not_allowed', 'refusal_no_push_device'].map((s): InboundField => ['push', s, 'code', 'away_ring_refusal_codes']),
  ['session', 'break_request_away_ring', 'reason', 'reserved_break_codes'],
  ['session', 'session_state_away_ring', 'break_reason', 'reserved_break_codes'],
  // Floor assist.
  ['station', 'ready_help_open', 'state', 'agent_states'],
  ...['help_answered_listen', 'help_answered_message_unnamed'].map((s): InboundField => ['station', s, 'how', 'help_answer_hows']),
  ...['help_cleared_answered', 'help_cleared_expired'].map((s): InboundField => ['station', s, 'reason', 'help_cleared_reasons']),
  ...Object.keys(floorAssist)
    .filter((s) => s.startsWith('refusal_'))
    .map((s): InboundField => ['floor-assist', s, 'code', 'floor_assist_error_codes']),
  // Agent station (docs/agent-station.md).
  ['station', 'ready_help_open_ready', 'help.state_at_raise', 'agent_states'],
  ['floor-assist', 'help_response_raised_on_break', 'help.state_at_raise', 'agent_states'],
  ['station', 'reserved_call_later', 'attempt.callback.source', 'attempt_callback_sources'],
  ['station', 'reserved_call_later', 'attempt.prior_attempts.0.outcome', 'attempt_outcomes'],
  ...[0, 1, 2, 3].map((i): InboundField => ['station', 'reserved_call_later', `attempt.facts.tiles.${i}.type`, 'context_field_types']),
  ...[1, 2].map((i): InboundField => ['station', 'reserved_call_later', `attempt.facts.tiles.${i}.role`, 'fact_tile_roles']),
  ['session', 'bootstrap_agent_station', 'phone_display', 'phone_displays'],
  ['session', 'bootstrap_agent_station', 'assignment_mode', 'assignment_modes'],
  ['session', 'bootstrap_agent_station', 'queue.reason', 'queue_idle_reasons'],
  ['session', 'bootstrap_agent_station', 'state', 'agent_states'],
  ...[0, 1, 2, 3, 4, 5].map((i): InboundField => ['session', 'bootstrap_agent_station', `disposition_catalog.${i}.icon`, 'tile_icons']),
  ...[0, 1].map((i): InboundField => ['session', 'bootstrap_agent_station', `break_reasons.${i}.icon`, 'tile_icons']),
  ...['Amount Due', 'Due Date', 'EMI'].map((c): InboundField => ['session', 'bootstrap_agent_station', `context_display.types.${c}`, 'context_field_types']),
  // AS19.
  ...[0, 1, 2, 3].map((i): InboundField => ['station', 'reserved_facts_chosen', `attempt.facts.tiles.${i}.type`, 'context_field_types']),
  ['station', 'reserved_facts_chosen', 'attempt.facts.tiles.0.role', 'fact_tile_roles'],
  // AS20: More details' tiles are typed from the same vocabulary.
  ...[0, 1, 2].map((i): InboundField => ['station', 'reserved_facts_chosen', `attempt.facts.more.${i}.type`, 'context_field_types']),
  ...['Amount Due', 'Due Date', 'Tenure (months)', 'Alt Phone', 'Auto Debit'].map(
    (c): InboundField => ['session', 'bootstrap_facts_chosen', `context_display.types.${c}`, 'context_field_types'],
  ),
  ...['my_day', 'my_day_pool_no_target', 'my_day_calls_taken'].map((s): InboundField => ['reads', s, 'call_later.left_today_goes_to', 'my_call_later_left_goes_to']),
  ['reads', 'my_day', 'target.metric', 'my_day_target_metrics'],
  // Tenant access (docs/tenant-access.md TA14).
  ['station', 'tenant_access_on', 'access.level', 'tenant_access_levels'],
  ['station', 'tenant_access_on', 'access.audience', 'tenant_access_audiences'],
  ['platform', 'session_response_on_hold', `access.${platform.session_response_on_hold.tenants[0]!.id}.level`, 'tenant_access_levels'],
  ['platform', 'session_response_on_hold', `access.${platform.session_response_on_hold.tenants[0]!.id}.audience`, 'tenant_access_audiences'],
  ['platform', 'error_tenant_read_only', 'code', 'tenant_access_error_codes'],
];

const FILES: Record<string, Record<string, unknown>> = {
  station, session, softphone, actions, reads, platform, 'customer-history': customerHistory, inbound, push,
  'floor-assist': floorAssist,
};

function at(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((v, k) => (v == null ? v : (v as Record<string, unknown>)[k]), value);
}

describe('agent fixtures (fixtures/agent/*.json)', () => {
  it('registers every sample of every file with a contract type', () => {
    const registered: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['station', station, STATION],
      ['station-client', stationClient, STATION_CLIENT],
      ['session', session, SESSION],
      ['softphone', softphone, SOFTPHONE],
      ['actions', actions, ACTIONS],
      ['reads', reads, READS],
      ['platform', platform, PLATFORM],
      ['customer-history', customerHistory, CUSTOMER_HISTORY],
      ['inbound', inbound, INBOUND],
      ['push', push, PUSH],
      ['floor-assist', floorAssist, FLOOR_ASSIST],
    ];
    for (const [name, file, checked] of registered) {
      expect(Object.keys(checked).sort(), `${name}.json`).toEqual(Object.keys(file).sort());
    }
  });

  it('covers every station server event the contract declares', () => {
    // The inbound frames included: a station that declares the inbound capability (the app's
    // `caps=inbound`) is sent them, so the app decodes them like every other frame.
    const events = new Set(Object.values(station).map((frame) => frame.event));
    expect([...events].sort()).toEqual([...vocab('station_server_events')].sort());
  });

  it.each(LITERAL_FIELDS)('%s.%s: `%s` is a member of %s', (file, sample, path, vocabulary) => {
    const value = at(FILES[file]?.[sample], path);
    expect(value, `${file}.${sample} has no ${path}`).not.toBeUndefined();
    if (value !== null) expect(vocab(vocabulary)).toContain(value);
  });

  it.each(INBOUND_LITERAL_FIELDS)('%s.%s: `%s` is a member of %s', (file, sample, path, vocabulary) => {
    const value = at(FILES[file]?.[sample], path);
    expect(value, `${file}.${sample} has no ${path}`).not.toBeUndefined();
    if (value !== null) expect(vocab(vocabulary)).toContain(value);
  });

  it('inbound: one call through offered, connected, owed and settled, as the frames send it', () => {
    const calls = INBOUND_CALL_SAMPLES.slice(0, 4).map((s) => station[s].call);
    expect(new Set(calls.map((c) => c.id)).size).toBe(1);
    expect(calls.map((c) => c.state)).toEqual(['offered', 'connected', 'ended', 'ended']);
    expect(calls.map((c) => c.connects_at !== null)).toEqual([true, false, false, false]);
    expect(calls.map((c) => c.outcome_due_at !== null)).toEqual([false, false, true, false]);
    expect(calls.map((c) => c.settled_at !== null)).toEqual([false, false, false, true]);
    expect(station.inbound_call_withheld.call.from_e164).toBeNull();
    expect(inbound.call_hangup_response.call).toEqual(station.inbound_call_outcome_owed.call);
    expect(inbound.call_disposition_response.call).toEqual(station.inbound_call_settled.call);
    // Mode A: every station offer says so, and no ring fields.
    for (const c of calls) {
      expect([c.offer_channel, c.ring_expires_at, c.accepted_at]).toEqual(['station', null, null]);
    }
  });

  it('Mode B: a push offer has no connects_at, says when it was answered, and is what accept answered', () => {
    const c = station.inbound_call_push_accepted.call;
    expect([c.state, c.offer_channel, c.connects_at, c.ring_expires_at]).toEqual(['offered', 'push', null, null]);
    expect(c.accepted_at).not.toBeNull();
    expect(push.ring_accept_response.call).toEqual(c);
    expect(push.push_ring.call_id).toBe(c.id);
    // IQ61: a ring push never carries a name or a number.
    for (const p of [push.push_ring, push.push_ring_cancel, push.push_ring_off, push.push_test_ring]) {
      expect(Object.keys(p).sort()).toEqual(
        Object.keys(p).filter((k) => ['type', 'call_id', 'offer_token', 'ring_expires_at', 'session_id', 'reason', 'away_since'].includes(k)).sort());
      for (const v of Object.values(p)) expect(typeof v).toBe('string');
    }
  });

  it('Mode B: back from away_ring, the station keeps the absence\'s start, and ring_off names that absence', () => {
    // One absence: the `agent_state` the return sends keeps `since`, and the `ring_off` that ends an
    // absence carries the same instant as `away_since`, so the phone can drop a late one.
    expect(station.agent_state_after_away_ring_return.break_reason).toBe('device_away');
    expect(station.ready_after_away_ring_return.break_reason).toBe('device_away');
    expect(push.push_ring_off.away_since).toBe(station.agent_state_after_away_ring_return.since);
    expect(new Date(push.push_ring_off.away_since).toISOString()).toBe(push.push_ring_off.away_since);
  });

  it('customer history: the search answer\'s timeline is the six per-kind entry samples, in order', () => {
    expect(customerHistory.search_response.timeline.entries).toEqual([
      customerHistory.entry_softphone_call,
      customerHistory.entry_callback,
      customerHistory.entry_campaign_call,
      customerHistory.entry_dnc_mark,
      customerHistory.entry_roster_entry,
      customerHistory.entry_inbound_call,
    ]);
  });

  it('agent station: the sample\'s roles name its columns, and its script uses only known placeholders', () => {
    const display = session.bootstrap_agent_station.context_display;
    const roles = vocab('context_roles');
    for (const [role, column] of Object.entries(display.roles)) {
      expect(roles).toContain(role);
      expect(display.hidden).not.toContain(column);
    }
    const script = session.bootstrap_agent_station.script;
    const texts = [script.opening, ...script.steps.map((s) => s.text)];
    const used = texts.flatMap((t) => [...t.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]));
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(vocab('script_placeholders')).toContain(name);
    // The call-later's facts: the money and date tiles parsed beside their raw text.
    const tiles = station.reserved_call_later.attempt.facts.tiles;
    expect(tiles.find((t) => t.role === 'amount_due')).toMatchObject({ type: 'money', value: '12500.00' });
    expect(tiles.find((t) => t.role === 'due_date')).toMatchObject({ type: 'date', value: '2026-11-20' });
    for (const t of tiles.filter((t) => t.type === 'text')) expect(t.value).toBeNull();
  });

  it('agent station (AS19): the chosen facts are bounded, keyed, and the tiles and the script follow them', () => {
    const display = session.bootstrap_facts_chosen.context_display;
    const facts = display.facts;
    expect(facts.length).toBeLessThanOrEqual(AGENCY_FACT_FIELDS_MAX);
    expect(facts.filter((f) => f.highlight === true)).toHaveLength(1);
    const fixed: readonly string[] = AGENCY_SCRIPT_FIXED_PLACEHOLDERS;
    for (const f of facts) {
      const label = f.label.trim();
      expect([...label].length).toBeGreaterThan(0);
      expect([...label].length).toBeLessThanOrEqual(AGENCY_FACT_LABEL_MAX_CHARS);
      expect(f.key).toMatch(AGENCY_FACT_KEY_PATTERN);
      expect(f.key.length).toBeLessThanOrEqual(AGENCY_FACT_KEY_MAX_CHARS);
      expect(fixed).not.toContain(f.key);
      expect(display.hidden).not.toContain(f.column);
      expect([display.roles.name, display.roles.place]).not.toContain(f.column);
    }
    expect(new Set(facts.map((f) => f.key)).size).toBe(facts.length);
    expect(new Set(facts.map((f) => f.label.toLowerCase())).size).toBe(facts.length);
    // The new path names no tile roles: only name and place.
    expect(Object.keys(display.roles).sort()).toEqual(['name', 'place']);

    // The script uses only the fixed placeholders and the facts' keys, and at least one fact key.
    const allowed = [...fixed, ...facts.map((f) => f.key)];
    const script = session.bootstrap_facts_chosen.script;
    const used = [script.opening, ...script.steps.map((s) => s.text)].flatMap((t) =>
      [...t.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((m) => m[1]),
    );
    for (const key of used) expect(allowed).toContain(key);
    expect(used.some((key) => !fixed.includes(key!))).toBe(true);

    // The panel's tiles are the facts in order, highlighted first, labelled and keyed; the
    // amount_due-keyed tile carries the role; one tile of each new type, parsed.
    const tiles = station.reserved_facts_chosen.attempt.facts.tiles;
    expect(tiles.map((t) => [t.column, t.label, t.key])).toEqual(facts.map((f) => [f.column, f.label, f.key]));
    expect(tiles[0]).toMatchObject({ highlight: true, key: 'amount_due', role: 'amount_due', type: 'money', value: '12500.00' });
    expect(tiles.slice(1).every((t) => t.highlight === undefined && t.role === undefined)).toBe(true);
    expect(tiles.find((t) => t.type === 'number')).toMatchObject({ raw: '24', value: '24' });
    expect(tiles.find((t) => t.type === 'phone')).toMatchObject({ value: '09876543210' });
    expect(tiles.find((t) => t.type === 'yes_no')).toMatchObject({ raw: 'Haan', value: 'yes' });
    for (const t of tiles) expect(t.type).toBe(display.types[t.column as keyof typeof display.types]);
  });

  it('keeps the client frames the server reads to ping and media', () => {
    expect(new Set(Object.values(STATION_CLIENT).map((f) => f.event))).toEqual(new Set(['ping', 'media']));
  });
});

describe('fixtures/agent/labels.json', () => {
  it('matches the label maps extracted from the sources (run `node tooling/contracts-literals.mjs`)', () => {
    expect(labels).toEqual(buildLabels());
  });

  it('reads each map whole, in British English', () => {
    expect(buildLabels()['attempt_state_labels']).toMatchObject({ labels: { dialing: 'Dialling', bridged: 'On the call' } });
    expect(Object.keys((buildLabels()['attempt_outcome_labels'] as LabelMap).labels)).toHaveLength(11);
  });
});

describe('fixtures/agent/literals.json', () => {
  it('matches the vocabularies extracted from the sources (run `node tooling/contracts-literals.mjs`)', () => {
    expect(literals).toEqual(buildLiterals());
  });

  it('extracts the station close codes the console switches on', () => {
    expect(buildLiterals()['station_close_codes']).toMatchObject({
      values: {
        TOKEN_REJECTED: 4401,
        SESSION_GONE: 4404,
        HEARTBEAT_TIMEOUT: 4408,
        SUPERSEDED: 4409,
        INVALID_UPGRADE: 1008,
        INTERNAL_ERROR: 1011,
      },
    });
  });

  it('extracts the Need help expiry the app says in minutes, as the contract computes it', () => {
    expect(buildLiterals()['help_expiry_ms']).toMatchObject({ values: AGENCY_HELP_EXPIRY_MS });
  });
});
