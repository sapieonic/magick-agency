import { API_BASE } from '../config';
import { apiFetch } from './client';
import type { AGENCY_MY_CALLS_QUERY_PARAMS, AgencyCallLogTypeFilter, AgencyMyCallsPage } from '../types/agency-call-log';

/**
 * Each option's wire key, held to the server's own list (`AGENCY_MY_CALLS_QUERY_PARAMS`): a key
 * the server does not take fails the type check here, not at runtime with a 400.
 */
export const MY_CALLS_WIRE_KEYS = {
  type: 'type',
  campaign: 'campaign_id',
  from: 'from',
  to: 'to',
  cursor: 'cursor',
  limit: 'limit',
  includeCounts: 'include_counts',
  outcome: 'disposition_code',
  contact: 'contact_id',
} as const satisfies Record<string, (typeof AGENCY_MY_CALLS_QUERY_PARAMS)[number]>;

/**
 * The signed-in person's own calls (`docs/call-log.md` §7): their dials, the soft-phone calls
 * they placed, the inbound calls they answered and their open Missed rows, newest first.
 *
 *   GET /proxy/agency/my-calls → AgencyMyCallsPage
 *
 * The server decides whose calls these are (the session's user) and how each number may be
 * shown: a number its campaign hides from agents arrives already masked. It also says which
 * outcomes a chosen campaign may be filtered by (`outcome_filter`), who a customer filter is for
 * (`contact`) and which rows may be played (`can_play`).
 */
export interface MyCallsOptions {
  type?: AgencyCallLogTypeFilter;
  /** A campaign's id, or `none`. */
  campaign?: string | null;
  /** Inclusive, ISO-8601, on when the call began. To follow up is not narrowed by them. */
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
  /** Ask for `counts` (what the To follow up badge shows). */
  includeCounts?: boolean;
  /**
   * An outcome code (CL61): only with one campaign that offers the filter (the page's
   * `outcome_filter`), never under To follow up. The server refuses anything else (400).
   */
  outcome?: string | null;
  /** One of the agent's own customers in My customers (CL64): only the calls with them. */
  contact?: string | null;
}

export function getMyCalls(options: MyCallsOptions = {}, tenantId?: string, accountId?: string): Promise<AgencyMyCallsPage> {
  const qs = new URLSearchParams();
  const K = MY_CALLS_WIRE_KEYS;
  if (options.type && options.type !== 'all') qs.set(K.type, options.type);
  if (options.campaign) qs.set(K.campaign, options.campaign);
  if (options.from) qs.set(K.from, options.from);
  if (options.to) qs.set(K.to, options.to);
  if (options.cursor) qs.set(K.cursor, options.cursor);
  if (options.limit !== undefined) qs.set(K.limit, String(options.limit));
  if (options.includeCounts) qs.set(K.includeCounts, '1');
  if (options.outcome) qs.set(K.outcome, options.outcome);
  if (options.contact) qs.set(K.contact, options.contact);
  const text = qs.toString();
  return apiFetch<AgencyMyCallsPage>(`${API_BASE}/proxy/agency/my-calls${text ? `?${text}` : ''}`, {}, tenantId, accountId);
}
