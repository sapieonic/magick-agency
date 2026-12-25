import type { AgencyActionRunReason, AgencyActionRunStatus, AgencyAutomationRunRow, AgencyAutomationRunStatusFilter } from '../../types/automation-runs';
import type { AgencyAutomationPauseReason, AgencyAutomationTriggerKind } from '@magick-agency/contracts/agency';
import { formatCheckedAt } from './integrationsCopy';

/**
 * The words of a campaign's automation run log (`docs/integrations.md` §7, MV62): the Automations
 * tab and a call's runs on its Call page. Simple Indian English with British spelling (AS15). The
 * server owns the `detail` line of a failure or a skip; these are the page's own words.
 */
export const AUTOMATION_RUNS_COPY = {
  title: 'Automations',
  description: 'What this campaign’s automation rules sent after its calls, and what did not go.',
  callTitle: 'Automations after this call',
  loadFailed: 'Could not load the automations. Try again in a moment.',
  refresh: 'Refresh automations',
  loadMore: 'Show more',
  loadingMore: 'Loading…',
  emptyTitle: 'Nothing has been sent yet',
  emptyBody: 'When one of this campaign’s automation rules fires after a call, it is listed here.',
  noMatchTitle: 'Nothing matches those filters',
  clear: 'Clear',
  statusFilter: 'Status',
  ruleFilter: 'Rule',
  allRules: 'Every rule',
  flagOff: 'Automations are switched off for this account. Nothing new is sent; what was sent before is listed here.',
  columns: { when: 'When', status: 'Status', rule: 'Rule', contact: 'Customer', action: 'What it does', reason: 'Result' },
  campaignSubject: 'The campaign',
  callGone: 'Call no longer kept',
  noName: 'No name',
} as const;

/** Each status in plain words. `pending` is "Waiting": it waits for its next try. */
export const AUTOMATION_RUN_STATUS_LABELS: Readonly<Record<AgencyActionRunStatus, string>> = {
  pending: 'Waiting',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
};

/**
 * A `run_automation` run's two statuses in its own words (MV115): MagickVoice took the start
 * (`sent`, "Started") and the automation finished well (`delivered`, "Completed"). The run log's
 * status list is the same for both kinds of rule; only the words differ.
 */
export const AUTOMATION_RUN_AUTOMATION_STATUS_LABELS: Readonly<Partial<Record<AgencyActionRunStatus, string>>> = {
  sent: 'Started',
  delivered: 'Completed',
};

/** What a status alone does not say of an automation's run (MV184). */
type AutomationRunShortfall = Exclude<AgencyAutomationRunStatusFilter, AgencyActionRunStatus>;

const SHORTFALL_LABELS: Readonly<Record<AutomationRunShortfall, string>> = {
  partly_sent: 'Partly sent',
  not_sent: 'Not sent',
  not_confirmed: 'Not confirmed',
  waiting: 'Waiting',
};

/**
 * The one value of the Status filter a run is listed under, which its badge names (MV184): what the
 * automation came to for the customer where its status does not say it, else its status. So a run
 * whose messages did not go never reads "Completed", and the badge agrees with the Result beside it.
 */
export function automationRunShown(run: Pick<AgencyAutomationRunRow, 'status'> & Partial<Pick<AgencyAutomationRunRow, 'automation'>>): AgencyAutomationRunStatusFilter {
  const result = run.automation?.result;
  return result != null && Object.hasOwn(SHORTFALL_LABELS, result) ? result as AutomationRunShortfall : run.status;
}

/** What a run's badge says, by the kind of rule it is (MV62, MV115, MV184). */
export function automationRunStatusLabel(shown: AgencyAutomationRunStatusFilter, actionKind?: AgencyAutomationRunRow['action_kind']): string {
  if (Object.hasOwn(SHORTFALL_LABELS, shown)) return SHORTFALL_LABELS[shown as AutomationRunShortfall];
  const status = shown as AgencyActionRunStatus;
  if (actionKind === 'run_automation') {
    const own = AUTOMATION_RUN_AUTOMATION_STATUS_LABELS[status];
    if (own) return own;
  }
  return AUTOMATION_RUN_STATUS_LABELS[status] ?? status;
}

/**
 * The Status filter's choices, as a run moves, then the ways it can stop: each the badge's word, both
 * words where a message's and an automation's differ, and what it asks the server for. "Waiting" is
 * one word for two: waiting for its next try, and an automation at its own wait.
 */
export const AUTOMATION_RUN_STATUS_CHOICES: Array<{ value: string; label: string; statuses: readonly AgencyAutomationRunStatusFilter[] }> = [
  { value: 'pending', label: 'Waiting', statuses: ['pending', 'waiting'] },
  { value: 'sending', label: 'Sending', statuses: ['sending'] },
  { value: 'sent', label: 'Sent or started', statuses: ['sent'] },
  { value: 'delivered', label: 'Delivered or completed', statuses: ['delivered'] },
  { value: 'read', label: 'Read', statuses: ['read'] },
  { value: 'partly_sent', label: 'Partly sent', statuses: ['partly_sent'] },
  { value: 'not_sent', label: 'Not sent', statuses: ['not_sent'] },
  { value: 'not_confirmed', label: 'Not confirmed', statuses: ['not_confirmed'] },
  { value: 'failed', label: 'Failed', statuses: ['failed'] },
  { value: 'skipped', label: 'Skipped', statuses: ['skipped'] },
  { value: 'cancelled', label: 'Cancelled', statuses: ['cancelled'] },
];

/** What the chosen values ask the server for. */
export function statusesOf(chosen: readonly string[]): AgencyAutomationRunStatusFilter[] {
  return AUTOMATION_RUN_STATUS_CHOICES.flatMap((c) => (chosen.includes(c.value) ? c.statuses : []));
}

/** How a status chip looks: the word always says it, the tone only adds to it. `warn`: under way, not all of it went, or nobody can say. */
export type AutomationRunTone = 'neutral' | 'warn' | 'good' | 'bad' | 'muted';

export function automationRunTone(shown: AgencyAutomationRunStatusFilter): AutomationRunTone {
  switch (shown) {
    case 'pending':
    case 'sending':
    case 'waiting':
    case 'partly_sent':
    case 'not_confirmed':
      return 'warn';
    case 'sent':
    case 'delivered':
    case 'read':
      return 'good';
    case 'failed':
    case 'not_sent':
      return 'bad';
    case 'skipped':
    case 'cancelled':
      return 'muted';
    default:
      return 'neutral';
  }
}

/**
 * What made the rule fire, one word set for the run log and for a rule the editor does not edit
 * (`automationRuleWords`, which spells out a call trigger's outcomes itself).
 */
export const AUTOMATION_TRIGGER_LABELS: Readonly<Record<AgencyAutomationTriggerKind, string>> = {
  'call.dispositioned': 'After an outcome',
  'call.unanswered': 'After an unanswered call',
  'call.finished': 'When any call finishes',
  'campaign.paused': 'When the campaign is paused',
  'campaign.stopped': 'When the campaign is stopped',
  'campaign.completed': 'When the campaign is completed',
};

/**
 * Why the campaign paused, for a `campaign.paused` run (MV144): keyed on the contract's closed list
 * (`AGENCY_AUTOMATION_PAUSE_REASONS`), so a reason added there without words here does not compile.
 */
export const AUTOMATION_PAUSE_REASON_WORDS: Readonly<Record<AgencyAutomationPauseReason, string>> = {
  supervisor: 'paused by a supervisor',
  abandonment_ceiling: 'paused because too many calls were abandoned',
  carrier_auth: 'paused because the carrier did not accept the account’s details',
  carrier_account_unavailable: 'paused because the carrier account is not available',
  carrier_refusing_calls: 'paused because the carrier was refusing calls',
  account_on_hold: 'paused because the account was put on hold',
};

/**
 * What made the rule fire, for the run log's Rule column (MV144): the trigger in words, and for a
 * campaign's pause why it paused, when the run carries it ("When the campaign is paused: paused by a
 * supervisor").
 */
export function automationRunTriggerLine(run: Pick<AgencyAutomationRunRow, 'trigger' | 'pause_reason'>): string {
  const when = AUTOMATION_TRIGGER_LABELS[run.trigger] ?? run.trigger;
  const why = run.trigger === 'campaign.paused' && run.pause_reason ? AUTOMATION_PAUSE_REASON_WORDS[run.pause_reason] : undefined;
  return why ? `${when}: ${why}` : when;
}

/**
 * What happened, in the page's own words, for every reason a run can carry (MV62). Keyed on the
 * contract's closed list (`AGENCY_ACTION_RUN_REASONS`), so a reason added there without words here
 * does not compile, and `automationRunsCopy.test.ts` checks each has a sentence. The server's
 * `detail` is never the main line: it is engineering text, shown only as the muted Details line.
 */
export const AUTOMATION_RUN_REASON_WORDS: Readonly<Record<AgencyActionRunReason, string>> = {
  // A skip at the enqueue: nothing to send.
  variable_unavailable: 'A value the message needs was missing for this customer.',
  rule_invalid: 'The rule could not be used as it was saved.',
  // The worker's own.
  tries_exhausted: 'It could not be sent after every try.',
  automations_disabled: 'Automations were switched off before it was sent.',
  // Cancelled in the queue: the tenant's account was put on hold (docs/tenant-access.md TA10).
  // The pinned "Not run: account on hold", said in the past, as the run log reads after a restore.
  account_on_hold: 'Not run: the account was on hold.',
  integration_not_linked: 'This account is not connected to MagickVoice.',
  integration_link_failed: 'The MagickVoice link is not working. Fix it in Settings › Integrations.',
  integration_key_unreadable: 'The saved MagickVoice key could not be read here.',
  internal_error: 'Something went wrong on our side.',
  unexpected_error: 'Something went wrong while sending.',
  // The safety checks' (MV49–MV55).
  campaign_stopped: 'The campaign was stopped before it was sent.',
  outcome_suppressed: 'This outcome is set to suppress the customer, so nothing is sent.',
  call_not_found: 'The call this message was for is no longer on record.',
  dnc_listed: 'The number is on the do-not-call list.',
  number_unverifiable: 'The number could not be checked against the do-not-call list.',
  dnc_unavailable: 'The do-not-call list could not be checked.',
  contact_cap_reached: 'This message was already sent to this number recently.',
  already_ran_for_contact: 'It already ran for this contact, or is waiting to.',
  no_calling_window: "The customer's calling hours never open, so nothing was sent.",
  outside_calling_hours: "Waiting for the customer's calling hours to open.",
  pace_limited: "Waiting to keep this account's steady sending pace.",
  // MagickVoice's answers (the transport's codes).
  invalid_request: 'MagickVoice did not accept the request the rule makes.',
  unauthenticated: 'MagickVoice did not accept the saved key.',
  insufficient_credits: 'The MagickVoice account has run out of credits.',
  permission_denied: 'The MagickVoice key is not allowed to do this.',
  capability_disabled: 'This feature is switched off on the MagickVoice account.',
  not_found: 'MagickVoice could not find the template, connection or automation the rule names.',
  conflict: 'MagickVoice was still handling the same request.',
  idempotency_key_reused: 'MagickVoice had already seen this request with other details.',
  validation_failed: 'MagickVoice did not accept the message’s details.',
  rate_limited: 'MagickVoice asked us to slow down.',
  service_unavailable: 'MagickVoice was not available.',
  connection_error: 'MagickVoice could not be reached.',
  timeout: 'MagickVoice took too long to answer.',
  unexpected_response: 'MagickVoice sent an answer we could not read.',
  // Phase 2's send and its delivery checks (MV68–MV76).
  automations_not_available: 'Starting a MagickVoice automation was not available yet when this rule fired, so nothing was sent.',
  // Phase 3: MagickVoice's word on an automation it started (MV116).
  automation_failed: 'The MagickVoice automation failed.',
  automation_cancelled: 'The MagickVoice automation was cancelled on MagickVoice.',
  automation_event_not_accepted: 'The MagickVoice automation does not listen for this event, so it did nothing. Check the event names it listens for in MagickVoice.',
  automation_conditions_not_met: 'The MagickVoice automation’s conditions did not match, so it did nothing.',
  delivery_status_unchecked: 'Sent. Delivery was not checked after 48 hours.',
  key_rotated_after_unclear_send: 'The MagickVoice key was replaced while this message’s send was unclear, so it was not sent again to avoid a duplicate.',
  unclear_send_after_stop: 'The campaign was stopped and an earlier send of this message could not be confirmed in time, so it was not sent again. It may already have gone.',
  // MagickVoice refused the message (its 422 reasons).
  template_not_found: 'MagickVoice has no approved template of this name and language.',
  template_not_approved: 'The template is not approved on WhatsApp yet.',
  missing_variables: 'The template needs values the rule does not give.',
  unknown_variables: 'The rule gives values the template does not take.',
  components_required: 'The template needs an image, video, document or location, which rules cannot send.',
  template_not_supported: 'This WhatsApp number does not send templates.',
  text_not_supported: 'This WhatsApp number sends templates only.',
  connection_inactive: 'The WhatsApp number the rule sends from is not active.',
  rejected_by_provider: 'WhatsApp refused the message.',
  // MagickVoice refused the start of an automation (MV148).
  automation_paused: 'The MagickVoice automation is paused, so it was not started. Switch it back on in MagickVoice.',
  // MagickVoice accepted the message, then WhatsApp could not deliver it.
  message_outside_service_window: 'WhatsApp would not deliver it: the customer has not messaged this number recently enough.',
  message_recipient_unavailable: 'WhatsApp could not deliver it to this number.',
  message_template_invalid: 'WhatsApp did not accept the template with these values.',
  message_template_paused: 'WhatsApp has paused this template.',
  message_rate_limited: 'WhatsApp refused it for sending too fast.',
  message_connection_unavailable: 'The WhatsApp number it was sent from was not available.',
  message_provider_error: 'WhatsApp could not send it.',
  message_unknown: 'MagickVoice said the message failed.',
};

/** For a reason this build has no words for (a newer server's). */
export const AUTOMATION_RUN_UNKNOWN_RETRYING = 'Something went wrong. It will be tried again.';
export const AUTOMATION_RUN_UNKNOWN_FINAL = 'Something went wrong and it was not sent.';

const REASON_WORDS: Readonly<Record<string, string>> = AUTOMATION_RUN_REASON_WORDS;

/**
 * The reasons whose words name a message, in an automation's words for a `run_automation` run:
 * what the server's own line says for it (`unclearAfterStopDetail`, `KEY_ROTATED_DETAIL`).
 */
export const AUTOMATION_RUN_AUTOMATION_REASON_WORDS: Readonly<Partial<Record<AgencyActionRunReason, string>>> = {
  delivery_status_unchecked: 'Started. Whether it finished was not checked after 48 hours.',
  key_rotated_after_unclear_send: 'The MagickVoice key was replaced while this automation’s start was unclear, so it was not started again to avoid a duplicate.',
  unclear_send_after_stop: 'The campaign was stopped and an earlier start of this automation could not be confirmed in time, so it was not started again. It may already have started.',
};
const AUTOMATION_REASON_WORDS: Readonly<Record<string, string>> = AUTOMATION_RUN_AUTOMATION_REASON_WORDS as Record<string, string>;

/** The page's words for `reason` on a run of `actionKind`, if it has any. */
function reasonWords(reason: string, actionKind: AgencyAutomationRunRow['action_kind']): string | undefined {
  if (actionKind === 'run_automation' && Object.hasOwn(AUTOMATION_REASON_WORDS, reason)) return AUTOMATION_REASON_WORDS[reason];
  return Object.hasOwn(REASON_WORDS, reason) ? REASON_WORDS[reason] : undefined;
}

/** An automation that failed, said beside the server's line of what it did (MV169). */
const AUTOMATION_RUN_ENDED_EARLY = 'The MagickVoice automation did not finish.';

/** The statuses a reason line is said on: a run waiting for another try, or one that stopped unsent. */
const RETRYING: ReadonlySet<AgencyActionRunStatus> = new Set(['pending', 'sending']);
const UNSENT: ReadonlySet<AgencyActionRunStatus> = new Set(['failed', 'skipped', 'cancelled']);

/**
 * When a waiting run is taken next, if the row says: a `pending` run's `next_attempt_at`, whether
 * or not it has tried (a run deferred at the enqueue, such as one outside the customer's calling
 * hours, has `tries` 0 and its time set), and a run in a try after an earlier one. Null otherwise.
 */
function nextTryAt(run: Pick<AgencyAutomationRunRow, 'status' | 'tries' | 'next_attempt_at'>): string | null {
  if (!run.next_attempt_at || Number.isNaN(Date.parse(run.next_attempt_at))) return null;
  return run.status === 'pending' || run.tries > 0 ? run.next_attempt_at : null;
}

/**
 * The line under a run, always in the page's words for its `reason` (MV62): what happened, then
 * for a run waiting for a try that it will be tried again, and when whenever the row says ("It
 * will be tried again at 20 Nov, 3:00 PM.", on the reader's clock as the log's other times; a
 * pending run's `next_attempt_at`, its first try included). A reason with no words reads as the
 * generic line. None for a run that went, or one with no reason. A reason whose words name a
 * message is said in an automation's words on a `run_automation` run. None where the server's own
 * line says the reason itself (`lineSaysReason`); beside any other line it stays: a run that sent a
 * message and then failed says both (MV169).
 */
export function automationRunReasonLine(run: ReasonRow): string | null {
  return lineSaysReason(run) ? null : reasonLine(run);
}

/** Whether the server's line is itself the reason: only a run skipped for its contact's turn (MV169). */
function lineSaysReason(run: Partial<Pick<AgencyAutomationRunRow, 'status' | 'reason' | 'automation'>>): boolean {
  return run.status === 'skipped' && run.reason === 'already_ran_for_contact' && automationRunResultLine(run) !== null;
}

type ReasonRow = Pick<AgencyAutomationRunRow, 'status' | 'reason' | 'tries' | 'next_attempt_at' | 'action_kind'> & Partial<Pick<AgencyAutomationRunRow, 'automation'>>;

/**
 * What an automation did for this customer, in the server's own words (MV169): "WhatsApp and email
 * sent", "1 of 2 sent. Email not sent: no email address for this contact.". Shown as it is. Null on
 * a message's run, one not started, and from an older server.
 */
export function automationRunResultLine(run: Partial<Pick<AgencyAutomationRunRow, 'automation'>>): string | null {
  return run.automation?.line?.trim() || null;
}

function reasonLine(run: ReasonRow): string | null {
  if (!run.reason) return null;
  const words = reasonWords(run.reason, run.action_kind);
  // A sent run says one thing only: that its delivery checks stopped (MV73).
  if (run.status === 'sent') return run.reason === 'delivery_status_unchecked' ? (words ?? null) : null;
  if (!(RETRYING.has(run.status) || UNSENT.has(run.status))) return null;
  if (RETRYING.has(run.status)) {
    const at = nextTryAt(run);
    const next = at ? ` It will be tried again at ${formatCheckedAt(at)}.` : ' It will be tried again.';
    return words ? `${words}${next}` : (at ? `Something went wrong.${next}` : AUTOMATION_RUN_UNKNOWN_RETRYING);
  }
  // Its own line says what was sent and what was not, and why (switched off, a message refused): this only that it ended early.
  if (run.reason === 'automation_failed' && automationRunResultLine(run) !== null) return AUTOMATION_RUN_ENDED_EARLY;
  // The chip already says Failed, Skipped or Cancelled: the words say why.
  return words ?? AUTOMATION_RUN_UNKNOWN_FINAL;
}

/**
 * The server's own line about the reason, when it sent one: shown muted under the reason, never
 * instead of it, and left out with it where `automation.line` already says it.
 */
export function automationRunDetailLine(
  run: Pick<AgencyAutomationRunRow, 'detail'> & Partial<Pick<AgencyAutomationRunRow, 'status' | 'reason' | 'automation'>>,
): string | null {
  const line = lineSaysReason(run) ? null : run.detail?.trim();
  return line ? `Details: ${line}` : null;
}

/** "Thank payers", else the rule's id. */
export function automationRuleLabel(run: Pick<AgencyAutomationRunRow, 'rule_id' | 'rule_name'>): string {
  return run.rule_name ?? run.rule_id;
}

/**
 * What the run does: "WhatsApp: payment_thanks (en)", or "MagickVoice automation ‘Follow up’" by the
 * name kept with the run; "MagickVoice automation" on a run that kept none, never its id (MV181).
 */
export function automationActionLine(run: Pick<AgencyAutomationRunRow, 'action_kind' | 'whatsapp' | 'automation'>): string {
  if (run.action_kind === 'whatsapp_template') {
    const name = run.whatsapp?.template_name ?? 'a template';
    return run.whatsapp?.language ? `WhatsApp: ${name} (${run.whatsapp.language})` : `WhatsApp: ${name}`;
  }
  const name = run.automation?.automation_name?.trim();
  return name ? `MagickVoice automation ‘${name}’` : 'MagickVoice automation';
}

/** "20 Nov, 3:00 PM", on the reader's clock: when the rule fired. */
export const formatRunWhen = formatCheckedAt;
