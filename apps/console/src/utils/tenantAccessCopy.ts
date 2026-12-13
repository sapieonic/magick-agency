import type { TenantAccessLevel, TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';
import { formatDayMonthYear } from './format/date';
import { clockTime } from './agency/stationFormat';

/**
 * The console's words for an account on hold (docs/tenant-access.md §8, "Fixed copy"). The level
 * is `read_only` on the wire; people are told the account is "on hold".
 */

/** The hint, tooltip and `title` of every control the hold disables. */
export const ON_HOLD_CONTROL_HINT = 'Not available while on hold';

/**
 * The campaign status badge on a campaign the hold paused (`pause_reason = 'account_on_hold'`) while
 * the hold lasts; also the agent work picker's line for a paused list while on hold (TA50).
 */
export const ON_HOLD_CAMPAIGN_STATUS = 'Paused: account on hold';

/** The badge's tooltip on that campaign. */
export const ON_HOLD_CAMPAIGN_TOOLTIP =
  'Paused because your organisation’s account is on hold. Calls start again only after access is restored and you resume the campaign.';

/** The badge on a campaign the hold paused, once access is restored and nobody has resumed it yet (TA50). */
export const RESTORED_CAMPAIGN_STATUS = 'Paused while on hold';

/** The badge's tooltip on that campaign. */
export const RESTORED_CAMPAIGN_TOOLTIP =
  'Paused while your organisation’s account was on hold. Access is restored: resume the campaign to start calls again.';

/** The station's "no calls" subtitle while the account is on hold, whatever paused the list (TA50). */
export const ON_HOLD_STATION_PAUSED = 'Calls are paused while your organisation’s account is on hold.';

/**
 * A campaign the account hold paused, in the pieces the carrier pause's copy has (`CarrierPauseCopy`):
 * Insights' "Paused by" and its sub ("Automatic, <when>: <cause>. <action>"), and its lifecycle line
 * ("Paused <when> automatically: <cause>. <action>"). Nobody pressed Pause, and nothing resumes it
 * by itself (TA7).
 */
export const ACCOUNT_HOLD_PAUSE = {
  by: 'The account hold',
  cause: 'your organisation’s account was put on hold',
  action: 'Calls start again only after access is restored and you resume the campaign.',
} as const;

/**
 * {@link ACCOUNT_HOLD_PAUSE} for a campaign paused now, where the reader is told what to do next:
 * while the hold lasts, as it is; once access is restored (the campaign stays paused until someone
 * resumes it), the action says access is back, as the badge's tooltip does (TA50). `onHold` is
 * `useTenantAccess().readOnly`. A record of a past pause (the activity log, the lifecycle) keeps
 * {@link ACCOUNT_HOLD_PAUSE}.
 */
export function accountHoldPause(onHold: boolean): { by: string; cause: string; action: string } {
  return onHold ? ACCOUNT_HOLD_PAUSE : { ...ACCOUNT_HOLD_PAUSE, action: 'Access is restored: resume the campaign to start calls again.' };
}

/** "On hold since 13 Dec 2026, 3:00 PM", on the reader’s clock; null when `since` does not parse. */
export function formatOnHoldSince(since: string): string | null {
  const at = new Date(since);
  if (Number.isNaN(at.getTime())) return null;
  return `On hold since ${formatDayMonthYear(at)}, ${clockTime(at)}`;
}

/**
 * Whether a level refuses the console's writes. Exhaustive over the levels (TA2): a level added
 * later (`notice`, `locked`) does not compile until it is decided here.
 */
export function levelBlocksWrites(level: TenantAccessLevel): boolean {
  switch (level) {
    case 'active':
      return false;
    case 'read_only':
      return true;
    default: {
      const unreachable: never = level;
      return unreachable;
    }
  }
}

/**
 * The banner's lines for a view: a staff member reads the super admin's message, then since when;
 * an agent reads the agent line (`view.message` is already it, TA13), with no date.
 */
export function tenantAccessBannerLines(view: TenantAccessView): { message: string; since: string | null } {
  return { message: view.message, since: bannerSince(view) };
}

function bannerSince(view: TenantAccessView): string | null {
  switch (view.audience) {
    case 'staff':
      return formatOnHoldSince(view.since);
    case 'agent':
      return null;
    default: {
      const unreachable: never = view.audience;
      return unreachable;
    }
  }
}
