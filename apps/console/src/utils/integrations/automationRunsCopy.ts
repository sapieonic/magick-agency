import type { AgencyActionRunStatus, AgencyAutomationRunRow } from '../../types/automation-runs';
import type { AgencyAutomationTriggerKind } from '@magick-agency/contracts/agency';
import { formatCheckedAt } from './integrationsCopy';

/**
 * The words of a campaign's automation run log (`docs/integrations.md` §7, MV-RL7): the Automations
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
  columns: { when: 'When', status: 'Status', rule: 'Rule', contact: 'Customer', action: 'What it does', reason: 'Why' },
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

/** The chips' order in the Status filter: as a run moves, then the ways it can stop. */
export const AUTOMATION_RUN_STATUS_ORDER: readonly AgencyActionRunStatus[] = [
  'pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled',
];

/** How a status chip looks: the word always says it, the tone only adds to it. */
export type AutomationRunTone = 'neutral' | 'progress' | 'good' | 'bad' | 'muted';

export function automationRunTone(status: AgencyActionRunStatus): AutomationRunTone {
  switch (status) {
    case 'pending':
    case 'sending':
      return 'progress';
    case 'sent':
    case 'delivered':
    case 'read':
      return 'good';
    case 'failed':
      return 'bad';
    case 'skipped':
    case 'cancelled':
      return 'muted';
    default:
      return 'neutral';
  }
}

/** What made the rule fire. */
export const AUTOMATION_TRIGGER_LABELS: Readonly<Record<AgencyAutomationTriggerKind, string>> = {
  'call.dispositioned': 'After an outcome',
  'call.unanswered': 'After an unanswered call',
  'campaign.paused': 'When the campaign paused',
  'campaign.stopped': 'When the campaign stopped',
  'campaign.completed': 'When the campaign completed',
};

/** Our words for the server's reason codes, used only when the server sent no line of its own. */
const REASON_WORDS: Readonly<Record<string, string>> = {
  variable_unavailable: 'A value the message needs was missing for this customer.',
  rule_invalid: 'The rule could not be read.',
  integration_not_linked: 'This account is not connected to MagickVoice.',
  integration_link_failed: 'The MagickVoice link is not working. Fix it in Settings › Integrations.',
  integration_key_unreadable: 'The saved MagickVoice key could not be opened here.',
  automations_disabled: 'Automations were switched off before it was sent.',
  internal_error: 'Something went wrong on our side. It will be tried again.',
};

/**
 * The line under a run: the server's own words when it sent some, else ours for its reason, and for
 * a run still waiting after a try, when it is tried next ("Trying again at 20 Nov, 3:00 PM").
 */
export function automationRunReasonLine(run: Pick<AgencyAutomationRunRow, 'status' | 'reason' | 'detail' | 'tries' | 'next_attempt_at'>): string | null {
  const said = run.detail?.trim() || (run.reason ? REASON_WORDS[run.reason] ?? null : null);
  if (run.status === 'pending' && run.tries > 0) {
    const next = `Trying again at ${formatCheckedAt(run.next_attempt_at)}.`;
    return said ? `${said} ${next}` : next;
  }
  return said;
}

/** "Thank payers", else the rule's id. */
export function automationRuleLabel(run: Pick<AgencyAutomationRunRow, 'rule_id' | 'rule_name'>): string {
  return run.rule_name ?? run.rule_id;
}

/** What the run does: "WhatsApp: payment_thanks (en)", or "MagickVoice automation auto_1". */
export function automationActionLine(run: Pick<AgencyAutomationRunRow, 'action_kind' | 'whatsapp' | 'automation'>): string {
  if (run.action_kind === 'whatsapp_template') {
    const name = run.whatsapp?.template_name ?? 'a template';
    return run.whatsapp?.language ? `WhatsApp: ${name} (${run.whatsapp.language})` : `WhatsApp: ${name}`;
  }
  return `MagickVoice automation ${run.automation?.automation_id ?? ''}`.trim();
}

/** "20 Nov, 3:00 PM", on the reader's clock: when the rule fired. */
export const formatRunWhen = formatCheckedAt;
