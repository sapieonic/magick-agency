import {
  AGENCY_ACTION_RUN_STATUSES,
  type AgencyActionRunStatus,
  type AgencyAutomationActionKind,
  type AgencyAutomationCallType,
  type AgencyAutomationPauseReason,
  type AgencyAutomationTriggerKind,
} from '../../agency/automation-rules';
import type { AgencyKeysetPage } from '../../agency/spine';
import { MAGICKVOICE_API_ERROR_CODES, MAGICKVOICE_CLIENT_ERROR_CODES, INTEGRATION_VALIDATION_REASONS } from './integrations';

/**
 * A campaign's automation run log (docs/integrations.md §7, "Routes and wire", rulings
 * MV56–MV63): one row per time one of its automation rules fired, newest first.
 *
 *  - `GET /proxy/agency/campaigns/:id/automation-runs` → {@link AgencyAutomationRunsPage}
 *
 * The campaign Call log's floor and scope (`agency.supervise`, the account scope, the dialer's
 * flag; another tenant's or account's campaign is a 404), whatever `agency_automations_enabled`
 * says (MV57). The query: `status` (one or more of {@link AGENCY_AUTOMATION_RUN_STATUS_FILTERS}, repeated or
 * comma-separated), `rule_id`, `from` and `to` (inclusive, on when the run was written), `attempt_id`
 * (one call's runs: what the call's own page reads, MV61), `cursor`, `limit`. An unknown key or
 * value is a 400.
 *
 * **What a row never carries (MV59):** the rendered `payload` (its variables are the customer's
 * roster fields and number), the stored rule's conditions and variable map, and the idempotency key.
 * The action's names are picked out one by one ({@link AgencyAutomationRunWhatsapp},
 * {@link AgencyAutomationRunAutomation}).
 */

/**
 * The server's own reason codes for a run (MV62): a skip at the enqueue (the domain's
 * `AutomationRenderRefusal`), and the worker's. A run's `reason` is one of these or a MagickVoice
 * error code (the transport's, {@link AGENCY_ACTION_RUN_REASONS}). A new reason is added here, and
 * the console's words for it with it (`automationRunsCopy.ts` is keyed on this list, and the
 * server's test holds every reason its writers spell to it).
 */
export const AGENCY_ACTION_RUN_SERVER_REASONS = [
  'variable_unavailable',
  'rule_invalid',
  'tries_exhausted',
  'automations_disabled',
  'integration_not_linked',
  'integration_link_failed',
  'integration_key_unreadable',
  'internal_error',
  'unexpected_error',
  // The safety checks' (MV49–MV55): at the enqueue and just before the send.
  'campaign_stopped',
  'outcome_suppressed',
  'call_not_found',
  'dnc_listed',
  'number_unverifiable',
  'dnc_unavailable',
  'contact_cap_reached',
  'no_calling_window',
  'outside_calling_hours',
  'pace_limited',
  // Phase 2's send (MV69, MV72): a `run_automation` run (phase 3's), and the delivery check's ceiling.
  'automations_not_available',
  'delivery_status_unchecked',
  // MV81: the key replaced while a send's outcome was unclear; never sent again.
  'key_rotated_after_unclear_send',
  // MV98: the campaign stopped and a send's unclear outcome was not confirmed in time; never sent again.
  'unclear_send_after_stop',
  // Phase 3 (MV116): MagickVoice's `automation_run.finished` said the automation failed or was
  // cancelled there. `automations_not_available` stays for the runs phase 2 wrote (MV75 amended).
  'automation_failed',
  'automation_cancelled',
  // MV149: an automation run MagickVoice ended `cancelled` because it did nothing: the event name is
  // not one it listens for (`event_not_accepted`), or its conditions did not match (`conditions_not_met`).
  'automation_event_not_accepted',
  'automation_conditions_not_met',
  // docs/tenant-access.md TA10: a queued run cancelled because the tenant's account is on hold.
  'account_on_hold',
  // MV162: the rule runs once per contact (or once in so many hours) and it already did, or an
  // earlier run of it has not finished.
  'already_ran_for_contact',
] as const;

/**
 * Why MagickVoice says a message it accepted then failed (`Message.failure.code`, MV71): the
 * status check's reasons, `message_` and the code (`INTEGRATION_MESSAGE_FAILURE_CODES`), so a
 * delivery failure never reads as the API error of the same name (`rate_limited`).
 */
export const AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS = [
  'message_outside_service_window',
  'message_recipient_unavailable',
  'message_template_invalid',
  'message_template_paused',
  'message_rate_limited',
  'message_connection_unavailable',
  'message_provider_error',
  'message_unknown',
] as const;

/**
 * Every reason a run can carry: the server's own, MagickVoice's error codes (`internal_error` is
 * both), its `422 validation_failed` reasons (MV68) and its delivery failures (MV71).
 */
export const AGENCY_ACTION_RUN_REASONS = [
  ...new Set([
    ...AGENCY_ACTION_RUN_SERVER_REASONS,
    ...MAGICKVOICE_API_ERROR_CODES,
    ...MAGICKVOICE_CLIENT_ERROR_CODES,
    ...INTEGRATION_VALIDATION_REASONS,
    ...AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS,
  ]),
] as readonly AgencyActionRunReason[];
export type AgencyActionRunReason =
  | (typeof AGENCY_ACTION_RUN_SERVER_REASONS)[number]
  | (typeof MAGICKVOICE_API_ERROR_CODES)[number]
  | (typeof MAGICKVOICE_CLIENT_ERROR_CODES)[number]
  | (typeof INTEGRATION_VALIDATION_REASONS)[number]
  | (typeof AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS)[number];

/**
 * The reasons whose `detail` the server writes itself, a fixed line (MV59, MV62): only these
 * put `detail` on the wire. Every other reason's detail is, or may be, a thrown error's message
 * (`internal_error`, `unexpected_error`, the transport's codes: an exception's or MagickVoice's
 * text) and is never sent. An allow-list, so a new reason sends no detail until it is listed.
 */
export const AGENCY_ACTION_RUN_DETAIL_REASONS = [
  'variable_unavailable',
  'rule_invalid',
  'tries_exhausted',
  'automations_disabled',
  'integration_not_linked',
  'integration_link_failed',
  'integration_key_unreadable',
  // The safety checks' (MV49–MV55): at the enqueue and just before the send.
  'campaign_stopped',
  'outcome_suppressed',
  'call_not_found',
  'dnc_listed',
  'number_unverifiable',
  'dnc_unavailable',
  'contact_cap_reached',
  'no_calling_window',
  'outside_calling_hours',
  'pace_limited',
  'automations_not_available',
  'delivery_status_unchecked',
  'key_rotated_after_unclear_send',
  'unclear_send_after_stop',
  'automation_failed',
  'automation_cancelled',
  'automation_event_not_accepted',
  'automation_conditions_not_met',
  'account_on_hold',
  'already_ran_for_contact',
  // MagickVoice's 422 reasons and delivery failures: the worker writes its own fixed line for each
  // (MV68, MV71), never MagickVoice's message.
  ...INTEGRATION_VALIDATION_REASONS,
  ...AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS,
] as const satisfies readonly AgencyActionRunReason[];

/** The longest `detail` the route sends (the column holds 500). */
export const AGENCY_ACTION_RUN_DETAIL_MAX = 300;

/** The query keys the route takes. */
export const AGENCY_AUTOMATION_RUNS_QUERY_PARAMS = ['status', 'rule_id', 'from', 'to', 'attempt_id', 'cursor', 'limit'] as const;

/** The WhatsApp template a `whatsapp_template` run sends (as rendered, else as the rule says). */
export interface AgencyAutomationRunWhatsapp {
  template_name: string | null;
  /** The template's language code (`en`, `en_US`, `hi`). */
  language: string | null;
  /** The MagickVoice WhatsApp connection it is sent from. */
  connection_id: string | null;
}

/**
 * What a started automation came to for the customer (MV184), beside the run's own `status`, which says
 * how far the run got. Derived on read from the steps its `line` is written from; never stored.
 *
 *  - `sent`: a message was sent, and none failed.
 *  - `partly_sent`: a message was sent and another failed, or the automation broke or was cancelled
 *    before every message was reached.
 *  - `not_sent`: it finished and no message reached the customer: each failed, or every step was skipped.
 *  - `waiting`: it is at a wait (`waiting_until`).
 *  - `failed`: the run failed (its `status`) and no message is known to be sent.
 *  - `not_confirmed`: it finished, no message is known to be sent, and nobody can say whether a message
 *    went or a web address was called (its `line` says "we could not confirm"). It wins over `not_sent`
 *    when another message is known not to have gone.
 *
 * Null when MagickVoice did not say, or the steps say nothing of the customer. A client reads a value it
 * does not know as the run's own `status`.
 */
export const AGENCY_AUTOMATION_RUN_RESULTS = ['sent', 'partly_sent', 'not_sent', 'not_confirmed', 'waiting', 'failed'] as const;
export type AgencyAutomationRunResult = (typeof AGENCY_AUTOMATION_RUN_RESULTS)[number];

/**
 * What the `status` query takes (MV184): a run's own status, or a result its status does not show. Every
 * run is listed under exactly one: a run whose result is `partly_sent`, `not_sent`, `not_confirmed` or
 * `waiting` under that alone, every other under its status.
 */
export const AGENCY_AUTOMATION_RUN_STATUS_FILTERS = [
  ...AGENCY_ACTION_RUN_STATUSES, 'partly_sent', 'not_sent', 'not_confirmed', 'waiting',
] as const satisfies ReadonlyArray<AgencyActionRunStatus | AgencyAutomationRunResult>;
export type AgencyAutomationRunStatusFilter = (typeof AGENCY_AUTOMATION_RUN_STATUS_FILTERS)[number];

/** The MagickVoice automation a `run_automation` run starts. */
export interface AgencyAutomationRunAutomation {
  automation_id: string | null;
  /**
   * The automation's name as the rule held it when it fired (MV174), from the run's own copy of the
   * rule: a rule renamed, changed or removed since does not change it. Null when the rule held none
   * (the console says "MagickVoice automation"). Absent from an older server.
   */
  automation_name?: string | null;
  /**
   * What the automation did for this customer, in the server's own words (MV169): "WhatsApp and email
   * sent", "1 of 2 sent. Email not sent: no email address for this contact.", "Started. No result
   * yet.", "Skipped. Already ran for this contact.". Built from the steps MagickVoice reported, and
   * says so when it reported none. Never a customer's name, number or address. Null while the run
   * has not started, and when its `reason` says all there is. Absent from an older server.
   */
  line?: string | null;
  /**
   * What it came to for the customer (MV184). Null when MagickVoice did not say, the automation has no
   * message, or the run is still going or was cancelled before any message: `status` says it then. Absent
   * from an older server.
   */
  result?: AgencyAutomationRunResult | null;
  /** ISO-8601: when the automation's present wait ends, while it is at one; else null (MV170). */
  waiting_until?: string | null;
}

/**
 * The customer of the call a run is about, as the campaign Call log shows them to the same reader
 * (MV60): the roster contact's name by the station card's rule (AS19 S1) and the number in full,
 * as the Call log sends it at `agency.supervise` (AS9 hides numbers from agents only; no agent reads
 * this route). Null on a campaign trigger's run (no call), and when the call or its contact is gone
 * (the run log outlives the call's purge, MV39).
 */
export interface AgencyAutomationRunContact {
  contact_id: string;
  /** Null: the roster row has no name column. */
  name: string | null;
  phone_e164: string;
}

/** One run of the log. */
export interface AgencyAutomationRunRow {
  id: string;
  rule_id: string;
  /** The rule's name as it fired (the run's copy of the rule); null when it had none. */
  rule_name: string | null;
  trigger: AgencyAutomationTriggerKind;
  action_kind: AgencyAutomationActionKind;
  call_type: AgencyAutomationCallType;
  status: AgencyActionRunStatus;
  /**
   * The last failure's or skip's code: one of {@link AGENCY_ACTION_RUN_REASONS} (typed `string`, so a
   * reason a newer server writes still reads). The console says it in its own words.
   */
  reason: string | null;
  /**
   * The server's own fixed line about `reason`, only for {@link AGENCY_ACTION_RUN_DETAIL_REASONS},
   * at most {@link AGENCY_ACTION_RUN_DETAIL_MAX} characters; null otherwise (never a thrown error's
   * message, a key, a body or a variable's value). Shown only as a secondary line.
   */
  detail: string | null;
  /** Sends begun. */
  tries: number;
  /** ISO-8601: when the worker next takes it; meaningful while `pending`. */
  next_attempt_at: string;
  /** ISO-8601: when MagickVoice accepted it. */
  sent_at: string | null;
  /** ISO-8601: when it reached a final status. */
  finished_at: string | null;
  /** ISO-8601: when the rule fired (the run was written). The list's order. */
  created_at: string;
  /** MagickVoice's id for what it did. */
  external_id: string | null;
  /** The call the run is about (a call trigger), else null. */
  attempt_id: string | null;
  /** ISO-8601: the campaign transition the run is about (a campaign trigger), else null. */
  transition_at: string | null;
  /**
   * Why the campaign paused, on a `campaign.paused` run that was rendered: the row's code as the
   * run's `data` carries it (MV117, MV132), one of `AGENCY_AUTOMATION_PAUSE_REASONS`; null on every
   * other run, a skipped one, or a code this build does not list (MV144).
   */
  pause_reason: AgencyAutomationPauseReason | null;
  contact: AgencyAutomationRunContact | null;
  /** Set on a `whatsapp_template` run, null otherwise. */
  whatsapp: AgencyAutomationRunWhatsapp | null;
  /** Set on a `run_automation` run, null otherwise. */
  automation: AgencyAutomationRunAutomation | null;
}

export type AgencyAutomationRunsPage = AgencyKeysetPage<AgencyAutomationRunRow>;
