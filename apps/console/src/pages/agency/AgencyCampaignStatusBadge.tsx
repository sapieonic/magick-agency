import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import type { AgencyCampaignPauseReason, AgencyCampaignStatus } from '../../types/agency-campaign';
import { useTenantAccess } from '../../contexts/TenantAccessContext';
import {
  ON_HOLD_CAMPAIGN_STATUS,
  ON_HOLD_CAMPAIGN_TOOLTIP,
  RESTORED_CAMPAIGN_STATUS,
  RESTORED_CAMPAIGN_TOOLTIP,
} from '../../utils/tenantAccessCopy';

/**
 * Campaign status, in the operator's words.
 *
 * `stopping` gets its own label rather than collapsing into "Stopped", because
 * it is a state a supervisor genuinely sits in: `POST /stop` answers 200 with
 * `stopping`, and only the API's pacing leader writes `stopped`, once in-flight
 * attempts drain. Showing "Stopped" while calls are still connected would be
 * telling them the opposite of what is happening on the phones.
 */
const STATUS_META: Record<AgencyCampaignStatus, { label: string; color: string; tooltip: string }> = {
  draft: {
    label: 'Draft',
    color: 'var(--text-muted)',
    tooltip: 'Not started. Nothing is being dialled.',
  },
  running: {
    label: 'Running',
    color: 'var(--success)',
    tooltip: 'Dialling now, within the campaign’s calling hours.',
  },
  paused: {
    label: 'Paused',
    color: 'var(--warning)',
    tooltip: 'No new calls. Calls already in progress finish normally.',
  },
  stopping: {
    label: 'Stopping',
    color: 'var(--warning)',
    tooltip: 'No new calls. Waiting for calls already in progress to finish.',
  },
  stopped: {
    label: 'Stopped',
    color: 'var(--text-muted)',
    tooltip: 'Ended by a supervisor. It cannot be restarted.',
  },
  completed: {
    label: 'Completed',
    color: 'var(--accent)',
    tooltip: 'Every contact has been dialled or exhausted its retries.',
  },
};

function isKnown(status: string): status is AgencyCampaignStatus {
  return status in STATUS_META;
}

/**
 * A paused campaign the account hold paused (`pause_reason = 'account_on_hold'`, docs/tenant-access.md
 * TA7) says so. It stays paused after a restore until a supervisor resumes it, so the badge keeps
 * saying why: "Paused: account on hold" while the hold lasts, "Paused while on hold" once access is
 * restored (TA50). Every other pause is "Paused".
 */
function heldPause(status: string, pauseReason: AgencyCampaignPauseReason | null | undefined): boolean {
  return status === 'paused' && pauseReason === 'account_on_hold';
}

/** A held pause's label and tooltip, by whether the account is still on hold (TA50). */
function heldPauseMeta(onHold: boolean): { label: string; tooltip: string } {
  return onHold
    ? { label: ON_HOLD_CAMPAIGN_STATUS, tooltip: ON_HOLD_CAMPAIGN_TOOLTIP }
    : { label: RESTORED_CAMPAIGN_STATUS, tooltip: RESTORED_CAMPAIGN_TOOLTIP };
}

/**
 * A status in the badge's words (`Stopping`); one this build does not know, as sent. `onHold` is
 * whether the account is on hold now (`useTenantAccess().readOnly`).
 */
export function agencyCampaignStatusLabel(
  status: string,
  pauseReason?: AgencyCampaignPauseReason | null,
  onHold = false,
): string {
  if (heldPause(status, pauseReason)) return heldPauseMeta(onHold).label;
  return isKnown(status) ? STATUS_META[status].label : status;
}

export function AgencyCampaignStatusBadge({
  status,
  pauseReason,
}: {
  status: string;
  /** The campaign's `pause_reason`, where the caller has it. */
  pauseReason?: AgencyCampaignPauseReason | null;
}) {
  const { readOnly } = useTenantAccess();
  // An unrecognised status is shown as-is rather than mapped to a default.
  // The API's CHECK constraint is the authority on this column; if it grows a value
  // this build has never heard of, showing it raw is honest and showing
  // "Draft" would be a fabrication.
  if (!isKnown(status)) {
    return <StatusBadge label={status} status={status} />;
  }
  if (heldPause(status, pauseReason)) {
    const { label, tooltip } = heldPauseMeta(readOnly);
    return <StatusBadge label={label} color={STATUS_META.paused.color} tooltip={tooltip} status={status} />;
  }
  const meta = STATUS_META[status];
  return <StatusBadge label={meta.label} color={meta.color} tooltip={meta.tooltip} status={status} />;
}
