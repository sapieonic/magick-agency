import type {
  AgencyAccountCallback,
  AgencyCallbackSource,
  AgencyCallbacksDue,
} from '@magick-agency/contracts/api/agency/callbacks';
import { AGENCY_HOME_ACTIVE_STATUSES } from '@magick-agency/contracts/api/agency/home';
import { CALLBACKS_PATH } from '../consoleNav';
import { errorStatus } from '../agencyErrors';
import { CALLBACKS_ERROR, CALLBACKS_REFUSED } from './liveFloor';

/**
 * The account's Callbacks page (LF1, LF22, LF32): the words and rules over `GET /callbacks`. Pure,
 * so each is tested where it is made. A row names the customer, never the number (the read carries
 * none).
 */

/** The page's `?due=` (the tab) and `?campaign=` (the filter). */
export const CALLBACKS_DUE_PARAM = 'due';
export const CALLBACKS_CAMPAIGN_PARAM = 'campaign';

/**
 * The Callbacks page on one campaign's callbacks: the Overdue tab (the page's default, so no
 * `?due=`) or Due later today. Overdue is the allocation's `callbacks_overdue` (LF22), the number a
 * campaign's "Overdue now" and its tab badge show, so the list and the figure agree.
 */
export function campaignCallbacksHref(campaignId: string, due: AgencyCallbacksDue = 'overdue'): string {
  const query = new URLSearchParams({ [CALLBACKS_CAMPAIGN_PARAM]: campaignId });
  if (due === 'today') query.set(CALLBACKS_DUE_PARAM, 'today');
  return `${CALLBACKS_PATH}?${query.toString()}`;
}

/**
 * Whether the Callbacks page lists a campaign's callbacks: only an active campaign's (running,
 * stopping or paused, LF22's set, `AGENCY_HOME_ACTIVE_STATUSES`). Any other campaign's link would
 * open an empty list whatever its figures say, so it is not offered.
 */
export function callbacksListCovers(status: string | null | undefined): boolean {
  return status != null && (AGENCY_HOME_ACTIVE_STATUSES as readonly string[]).includes(status);
}

/**
 * The tab a campaign's "See the callbacks" opens: Overdue, unless none is overdue and some are
 * due later today, when the Overdue tab would only say there are none.
 */
export function campaignCallbacksTab(cb: { open_overdue: number; open_due_today: number }): AgencyCallbacksDue {
  return cb.open_overdue === 0 && cb.open_due_today > 0 ? 'today' : 'overdue';
}

/** The tab a `?due=` names: `today` only when it says so, otherwise overdue (the read's default). */
export function callbacksDueOf(value: string | null): AgencyCallbacksDue {
  return value === 'today' ? 'today' : 'overdue';
}

/** The tabs, in order. */
export const CALLBACKS_TABS: ReadonlyArray<{ id: AgencyCallbacksDue; label: string }> = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'today', label: 'Due later today' },
];

/** Where a callback came from, in words. */
export const CALLBACK_SOURCE_LABELS: Record<AgencyCallbackSource, string> = {
  outcome: 'Booked on a call',
  inbound: 'Missed inbound call',
};

/** The customer as the row names them: the roster's name, or that it has none. Never the number. */
export function callbackCustomer(row: Pick<AgencyAccountCallback, 'customer_name'>): string {
  return row.customer_name?.trim() || 'No name on file';
}

/** Who has the callback: the owner's name, or the shared queue (pool). */
export function callbackOwner(row: Pick<AgencyAccountCallback, 'owner'>): { name: string; live: boolean | null } {
  if (!row.owner) return { name: 'Shared queue', live: null };
  return { name: row.owner.name?.trim() || 'Former member', live: row.owner.live };
}

/** The link to the contact in its campaign (the roster's contact page). */
export function callbackContactHref(row: Pick<AgencyAccountCallback, 'campaign_id' | 'contact_id'>): string {
  return `/agency/campaigns/${encodeURIComponent(row.campaign_id)}/contacts/${encodeURIComponent(row.contact_id)}`;
}

/**
 * The list when it holds nothing: what was asked for, never a wider all-clear. `campaign` is the
 * filter: null for every active campaign; a campaign whose name is not known here (past the board's
 * first 25, or not active) is "this campaign", never the account-wide line.
 */
export function callbacksEmptyText(due: AgencyCallbacksDue, campaign: { name: string | null } | null): string {
  const where = campaign === null ? '' : campaign.name ? ` on ${campaign.name}` : ' in this campaign';
  return due === 'overdue'
    ? `No callback is overdue${where} right now.`
    : `No more callbacks are due today${where}.`;
}

/** The read failed: refused (403) or anything else, in the page's own words. */
export function callbacksErrorText(err: unknown): string {
  return errorStatus(err) === 403 ? CALLBACKS_REFUSED : CALLBACKS_ERROR;
}

/** Rows of a further page appended to those held, each callback (campaign and contact) once. */
export function appendCallbackRows<R extends { campaign_id: string; contact_id: string }>(held: readonly R[], page: readonly R[]): R[] {
  const seen = new Set(held.map(callbackRowKey));
  const added = page.filter((row) => {
    const key = callbackRowKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return added.length === 0 ? [...held] : [...held, ...added];
}

/** A callback row's identity on the page: one contact's open callback in one campaign. */
export function callbackRowKey(row: { campaign_id: string; contact_id: string }): string {
  return `${row.campaign_id}:${row.contact_id}`;
}
