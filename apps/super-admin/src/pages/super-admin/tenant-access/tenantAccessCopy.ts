/**
 * Copy and the small rules of the tenant page's Access tab (docs/tenant-access.md §8.1).
 *
 * The super-admin is a technical operator, but the message it types is shown to the tenant's
 * users, so the default messages follow the console's copy rules: simple Indian English, British
 * spelling. Labels shown only to the operator may stay operational.
 */
import type { TenantAccessReason } from '@magick-agency/contracts/api/platform/tenant-access';
import { AGENCY_INBOUND_ON_HOLD_WORDS } from '@magick-agency/contracts/api/agency/inbound';
import type {
  SuperAdminTenantAccess,
  SuperAdminTenantAccessImpact,
} from '@magick-agency/contracts/api/platform/super-admin';

export const REASON_LABELS: Record<TenantAccessReason, string> = {
  payment_due: 'Payment due',
  trial_ended: 'Trial ended',
  compliance_review: 'Compliance review',
  customer_request: 'Customer request',
  other: 'Other',
};

/** The message a reason fills in. Editable: the operator may change every word. */
export const DEFAULT_MESSAGES: Record<TenantAccessReason, string> = {
  payment_due:
    'Your account is on hold because a payment is due. You can still sign in, view and export your data. Please contact us to restore full access.',
  trial_ended:
    'Your trial has ended, so your account is on hold. You can still sign in, view and export your data. Please contact us to continue.',
  compliance_review:
    'Your account is on hold while we complete a compliance review. You can still sign in, view and export your data.',
  customer_request: 'Your account is on hold as you asked. You can still sign in, view and export your data.',
  other: 'Your account is on hold. You can still sign in, view and export your data. Please contact us for details.',
};

export const ON_HOLD_LABEL = 'On hold';
export const ON_HOLD_TOOLTIP = 'Read-only: its users can sign in, view and export, but cannot dial or change anything';

export const RESTORE_CONFIRM = 'Restore full access? Paused campaigns stay paused until a supervisor resumes them.';

/**
 * What the reason select does to the message (docs/tenant-access.md §8.1): a new reason fills in its default
 * only while the message is untouched (or blank), or still reads exactly as the previous
 * reason's default. Text the operator wrote, or a hold's own text loaded from the server, is
 * never replaced.
 */
export function messageAfterReasonChange(input: {
  message: string;
  /** The operator has typed in the message, or it was loaded from an existing hold. */
  touched: boolean;
  previousReason: TenantAccessReason | null;
  nextReason: TenantAccessReason;
}): string {
  const { message, touched, previousReason, nextReason } = input;
  const replaceable =
    !touched
    || message.trim() === ''
    || (previousReason !== null && message === DEFAULT_MESSAGES[previousReason]);
  return replaceable ? DEFAULT_MESSAGES[nextReason] : message;
}

/** Agents see the standard line, the same message as staff, or text of their own. */
export type AgentMessageMode = 'standard' | 'same' | 'custom';

/** The mode a stored hold implies: null is Standard, equal to the message is Same, else Custom. */
export function inferAgentMessageMode(access: Pick<SuperAdminTenantAccess, 'message' | 'agent_message'>): AgentMessageMode {
  if (access.agent_message === null) return 'standard';
  if (access.agent_message === access.message) return 'same';
  return 'custom';
}

/** What the PUT sends as `agent_message` for a mode. */
export function agentMessageFor(mode: AgentMessageMode, message: string, custom: string): string | null {
  switch (mode) {
    case 'standard': return null;
    case 'same': return message.trim();
    case 'custom': return custom.trim();
  }
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/**
 * The impact preview shown before a hold is confirmed, one sentence per count. A held tenant's
 * callers hear the on-hold words (docs/tenant-access.md TA49), not the closed message's "call again
 * during our opening hours", so the line quotes them from the contract the router speaks from.
 */
export function impactSentences(impact: SuperAdminTenantAccessImpact): string[] {
  return [
    `${plural(impact.running_campaigns, 'running campaign', 'running campaigns')} will be paused.`,
    `${plural(impact.calls_in_progress, 'call in progress', 'calls in progress')} will finish.`,
    `${plural(impact.agents_online, 'agent online', 'agents online')} cannot take new calls.`,
    `Callers to ${plural(impact.inbound_numbers, 'inbound number', 'inbound numbers')} will hear “${AGENCY_INBOUND_ON_HOLD_WORDS}”`,
  ];
}

/**
 * The success line after a PUT that started a hold. An empty `campaigns_paused` does not mean
 * nothing was running: the pacing reconciler may pause a campaign first, or the pause hook may
 * fail and leave it to the reconciler, so zero promises only that they will be paused.
 */
export function holdStartedNote(campaignsPaused: number): string {
  return campaignsPaused === 0
    ? 'Account put on hold. Any running campaigns are paused within a few seconds.'
    : `Account put on hold. ${plural(campaignsPaused, 'campaign', 'campaigns')} paused.`;
}

/** How close to its limit a field must be before a screen reader is told (characters left). */
const COUNTER_ANNOUNCE_WITHIN = 20;

/**
 * What a field counter's live region says: nothing until the text is within 20 characters of its
 * limit, then how many are left, or how many over.
 */
export function counterAnnouncement(length: number, max: number): string {
  const n = (count: number) => `${count.toLocaleString('en-IN')} ${count === 1 ? 'character' : 'characters'}`;
  if (length > max) return `${n(length - max)} over the limit`;
  if (max - length <= COUNTER_ANNOUNCE_WITHIN) return `${n(max - length)} left`;
  return '';
}
