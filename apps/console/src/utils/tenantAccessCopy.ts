import type { TenantAccessLevel, TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { formatDayMonthYear } from './format/date';
import { clockTime } from './agency/stationFormat';

/**
 * The console's words for an account on hold (docs/tenant-access.md §8, "Fixed copy"). The level
 * is `read_only` on the wire; people are told the account is "on hold".
 */

/** The hint, tooltip and `title` of every control the hold disables. */
export const ON_HOLD_CONTROL_HINT = 'Not available while on hold';

/** What a refused write says (the server's 423 body carries the same sentence). */
export { TENANT_ACCESS_REFUSAL_MESSAGE };

/** The campaign status badge on a campaign the hold paused (`pause_reason = 'account_on_hold'`). */
export const ON_HOLD_CAMPAIGN_STATUS = 'Paused: account on hold';

/** The badge's tooltip on that campaign. */
export const ON_HOLD_CAMPAIGN_TOOLTIP =
  'Paused because your organisation’s account is on hold. Calls start again only after access is restored and you resume the campaign.';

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
  switch (view.audience) {
    case 'staff':
      return { message: view.message, since: formatOnHoldSince(view.since) };
    case 'agent':
      return { message: view.message, since: null };
    default: {
      const unreachable: never = view.audience;
      return unreachable;
    }
  }
}
