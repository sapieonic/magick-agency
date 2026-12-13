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
type StatusMeta = { label: string; color: string; tooltip: string };

const STATUS_META: Record<AgencyCampaignStatus, StatusMeta> = {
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
 * A status's label, colour and tooltip; null for a status this build does not know.
 *
 * A paused campaign the account hold paused (`pause_reason = 'account_on_hold'`, docs/tenant-access.md
 * TA7) says so. It stays paused after a restore until a supervisor resumes it, so the badge keeps
 * saying why: "Paused: account on hold" while the hold lasts, "Paused while on hold" once access is
 * restored (TA50). Every other pause is "Paused".
 */
function statusMeta(
  status: string,
  pauseReason: AgencyCampaignPauseReason | null | undefined,
  onHold: boolean,
): StatusMeta | null {
  if (!isKnown(status)) return null;
  if (status === 'paused' && pauseReason === 'account_on_hold') {
    const color = STATUS_META.paused.color;
    return onHold
      ? { label: ON_HOLD_CAMPAIGN_STATUS, color, tooltip: ON_HOLD_CAMPAIGN_TOOLTIP }
      : { label: RESTORED_CAMPAIGN_STATUS, color, tooltip: RESTORED_CAMPAIGN_TOOLTIP };
  }
  return STATUS_META[status];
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
  return statusMeta(status, pauseReason, onHold)?.label ?? status;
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
  const meta = statusMeta(status, pauseReason, readOnly);
  // An unrecognised status is shown as-is rather than mapped to a default.
  // The API's CHECK constraint is the authority on this column; if it grows a value
  // this build has never heard of, showing it raw is honest and showing
  // "Draft" would be a fabrication.
  if (!meta) {
    return <StatusBadge label={status} status={status} />;
  }
  return <StatusBadge label={meta.label} color={meta.color} tooltip={meta.tooltip} status={status} />;
}
