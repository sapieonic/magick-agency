/**
 * The customer-history reads, composed (`docs/customer-history.md`): who the caller is in the
 * tenant (CH2); the summary, built once at search time from roster rows and SQL aggregates; and
 * one timeline page, read as keyset heads per source, merged, cut and enriched by primary key
 * (CH9). The pure halves are in `./assemble.ts`.
 */
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { agencyCampaignAgentRepository } from '@magick-agency/db/repositories/agency-campaign-agent.repository';
import type { CustomerHistorySummary, CustomerTimelineKind, CustomerTimelinePage } from '@magick-agency/contracts/api/agency/customer-history';
import {
  agencyCustomerHistoryRepository,
  CUSTOMER_HISTORY_MAX_CONTACT_ROWS,
  type CustomerHistoryPageQuery,
  type CustomerHistoryCallStatsRow,
  type CustomerHistoryCampaignRow,
  type CustomerHistoryLastPlacedRow,
  type CustomerHistoryScope,
} from '../../db/repositories/agency.repository.js';
import { agentNamesOrNone } from '../agency-agent-identity.js';
import { agentPolicyFor, buildViewer, campaignHiddenFrom, isTenantWide, membershipAccountIds, type CustomerHistoryViewer } from './visibility.js';
import { maySeeOutcomeOf } from '../visibility/policy.js';
import {
  buildSummary,
  buildTimeline,
  contactsAwaitingCallback,
  cutPage,
  entryCount,
  pageCampaignIds,
  pageUserIds,
  sourceBound,
  summaryCampaignIds,
  summaryUserIds,
  timelinePage,
} from './assemble.js';
import type { TimelinePosition } from './cursor.js';
import type { TimelineFilter } from './requests.js';

const repo = agencyCustomerHistoryRepository;

/** The caller's visible accounts and role in each, from their active memberships in the tenant. */
export async function resolveViewer(userId: string, tenantId: string): Promise<CustomerHistoryViewer> {
  const [memberships, staffing] = await Promise.all([
    membershipRepository.findByUserAndTenant(userId, tenantId),
    // AV7, AV9: the campaigns the caller is staffed on now.
    agencyCampaignAgentRepository.listActiveForUser(tenantId, userId),
  ]);
  const accounts = isTenantWide(memberships)
    ? await accountRepository.findByTenantId(tenantId)
    : await accountRepository.findByIds(membershipAccountIds(memberships), tenantId);
  return {
    ...buildViewer(
      userId,
      memberships.map((m) => ({ account_id: m.account_id, role: m.role, status: m.status })),
      accounts.map((a) => ({ id: a.id, name: a.name ?? null })),
    ),
    staffedCampaignIds: new Set(staffing.map((s) => s.campaign_id)),
  };
}

const scopeOf = (viewer: CustomerHistoryViewer, tenantId: string): CustomerHistoryScope =>
  ({ tenantId, accountIds: [...viewer.accounts.keys()] });

/**
 * The summary of `phone` (E.164) in the viewer's accounts, and how many timeline entries the
 * viewer can see (the audit's `result_count`). Read once, at search time.
 */
export async function loadCustomerSummary(
  viewer: CustomerHistoryViewer,
  tenantId: string,
  phone: string,
  now: Date = new Date(),
): Promise<{ summary: CustomerHistorySummary; resultCount: number }> {
  const scope = scopeOf(viewer, tenantId);
  const [contactRows, stats, lastPlaced, liveCalls, dnc] = await Promise.all([
    repo.summaryContacts(scope, phone, CUSTOMER_HISTORY_MAX_CONTACT_ROWS + 1),
    repo.callStats(scope, phone),
    repo.lastPlaced(scope, phone),
    repo.liveCalls(scope, phone),
    repo.dncForNumber(scope, phone),
  ]);
  const contactsTruncated = contactRows.length > CUSTOMER_HISTORY_MAX_CONTACT_ROWS;
  const firstContacts = contactsTruncated ? contactRows.slice(0, CUSTOMER_HISTORY_MAX_CONTACT_ROWS) : contactRows;

  // Each campaign with its chain root (CH7: the filter names roots).
  const campaignRows = await repo.campaignsWithRoots(scope, summaryCampaignIds({ contacts: firstContacts, stats, liveCalls, dnc }));
  const campaigns = new Map(campaignRows.map((g) => [g.id, g]));
  // What agents can see (AV9): an agent is not shown what a campaign's "Search a number" keeps
  // from them. AV5: the last call's outcome only where its campaign shows it.
  const shown = agentSummaryRows(viewer, campaigns, { contacts: firstContacts, stats, lastPlaced, liveCalls, dnc });
  const contacts = shown.contacts;
  const awaiting = contactsAwaitingCallback(contacts, campaigns).map((c) => c.id);
  const uploadCampaigns = new Set<string>();
  for (const c of contacts) {
    uploadCampaigns.add(c.campaign_id);
    const root = campaigns.get(c.campaign_id)?.root_id;
    if (root) uploadCampaigns.add(root);
  }
  const userIds = summaryUserIds({ contacts, stats: shown.stats, lastPlaced: shown.lastPlaced, liveCalls: shown.liveCalls, dnc: shown.dnc });
  const [bookingRows, uploads, names] = await Promise.all([
    repo.latestBookings(scope, phone, awaiting),
    repo.uploads(scope, [...uploadCampaigns]),
    agentNamesOrNone(userIds, tenantId, 'customer history'),
  ]);
  const bookings = new Map(bookingRows.map((b) => [b.contact_id, b.booked_by_user_id]));
  // The bookers' names come with their bookings (same rule as `agentNamesOrNone`): no second lookup.
  for (const b of bookingRows) {
    if (b.booked_by_user_id && !names.has(b.booked_by_user_id)) names.set(b.booked_by_user_id, b.booked_by_name);
  }

  const summary = buildSummary({
    now, viewer, contacts, contactsTruncated, campaigns,
    stats: shown.stats, lastPlaced: shown.lastPlaced, liveCalls: shown.liveCalls, bookings, dnc: shown.dnc, uploads, names,
  });
  return { summary, resultCount: entryCount(stats, dnc.length) };
}

/**
 * How many timeline entries the viewer can see of `phone` (the export audit's `result_count`):
 * the search's own count, from the same two reads (`callStats` and the DNC entries).
 */
export async function countCustomerEntries(viewer: CustomerHistoryViewer, tenantId: string, phone: string): Promise<number> {
  const scope = scopeOf(viewer, tenantId);
  const [stats, dnc] = await Promise.all([repo.callStats(scope, phone), repo.dncForNumber(scope, phone)]);
  return entryCount(stats, dnc.length);
}

/**
 * One timeline page: each source's rows strictly after `cursor` under the filters, at most
 * `limit + 1` each (keyset, in SQL), merged; the first `limit` are enriched and returned with the
 * cursor of the next page. A source a filter rules out is not read: the call-only filters read
 * only the call sources, `channel` only its own.
 */
export async function loadTimelinePage(
  viewer: CustomerHistoryViewer,
  tenantId: string,
  phone: string,
  filter: TimelineFilter,
  cursor: TimelinePosition | null,
  limit: number,
  now: Date = new Date(),
): Promise<CustomerTimelinePage> {
  const scope = scopeOf(viewer, tenantId);
  const q = (kind: CustomerTimelineKind): CustomerHistoryPageQuery => {
    const bound = sourceBound(kind, cursor);
    return { ...filter, cursorAt: bound.at, cursorId: bound.id, limit: limit + 1 };
  };
  const campaignCalls = filter.channel === null || filter.channel === 'campaign';
  const softphoneCalls = filter.channel === null || filter.channel === 'softphone';
  const inboundCallsRead = filter.channel === null || filter.channel === 'inbound';
  const others = !filter.callsOnly;
  const none = Promise.resolve([] as never[]);

  const [attempts, manualCalls, inboundCalls, callbacks, dnc, contacts] = await Promise.all([
    campaignCalls ? repo.pageAttempts(scope, phone, q('campaign_call')) : none,
    softphoneCalls ? repo.pageManualCalls(scope, phone, q('softphone_call')) : none,
    inboundCallsRead ? repo.pageInboundCalls(scope, phone, q('inbound_call')) : none,
    others ? repo.pageCallbacks(scope, phone, q('callback')) : none,
    others ? repo.pageDnc(scope, phone, q('dnc_mark')) : none,
    others ? repo.pageContacts(scope, phone, q('roster_entry')) : none,
  ]);
  const cut = cutPage({ attempts, manualCalls, inboundCalls, callbacks, dnc, contacts }, limit);
  const rows = cut.rows;

  const legIds = [
    ...rows.attempts.map((a) => a.webrtc_call_id),
    ...rows.manualCalls.map((m) => m.webrtc_call_id),
    ...rows.inboundCalls.map((i) => i.webrtc_call_id),
  ]
    .filter((id): id is string => typeof id === 'string');
  const [campaignRows, legs, uploads, callbackNext, names] = await Promise.all([
    repo.campaignsByIds(scope, pageCampaignIds(rows)),
    repo.mediaLegs(scope, legIds),
    repo.uploads(scope, rows.contacts.map((c) => c.campaign_id)),
    repo.callbackNext(scope, phone, rows.callbacks.map((c) => ({ id: c.id, at: c.booked_at }))),
    agentNamesOrNone(pageUserIds(rows), tenantId, 'customer history'),
  ]);

  const entries = buildTimeline({
    ...rows,
    now,
    viewer,
    campaigns: new Map(campaignRows.map((g) => [g.id, g])),
    mediaLegs: new Map(legs.map((l) => [l.id, { recording_url: l.recording_url }])),
    uploads,
    names,
    callbackNext,
    // AV14: under an outcome-code filter, a call whose outcome the caller may not see is left out.
    dispositionFiltered: (filter.dispositionCodes?.length ?? 0) > 0,
  });
  return timelinePage(entries, cut);
}

/**
 * The summary's rows an agent may be shown (AV): the roster rows, live calls and DNC marks of a
 * campaign whose "Search a number" keeps them from the caller are left out, and so is that
 * campaign from the filter's campaigns; the last call is left out when its campaign is hidden, and
 * keeps its outcome code only where its campaign shows another agent's outcomes (AV5). A caller not
 * judged by a policy gets the rows as read. The call counts (`totals`) are the SQL aggregate's and
 * still count a hidden campaign's calls (AV9, a known gap, docs/decisions.md).
 */
export function agentSummaryRows<C extends { campaign_id: string }, L extends { campaign_id: string | null }, D extends { campaign_id: string | null }>(
  viewer: CustomerHistoryViewer,
  campaigns: ReadonlyMap<string, CustomerHistoryCampaignRow>,
  rows: { contacts: readonly C[]; stats: CustomerHistoryCallStatsRow; lastPlaced: CustomerHistoryLastPlacedRow | null; liveCalls: readonly L[]; dnc: readonly D[] },
): { contacts: C[]; stats: CustomerHistoryCallStatsRow; lastPlaced: CustomerHistoryLastPlacedRow | null; liveCalls: L[]; dnc: D[] } {
  const hidden = (id: string | null | undefined): boolean => (id ? campaignHiddenFrom(viewer, campaigns.get(id)) : false);
  let lastPlaced = rows.lastPlaced;
  if (lastPlaced && hidden(lastPlaced.campaign_id)) lastPlaced = null;
  if (lastPlaced && lastPlaced.campaign_id && lastPlaced.account_id) {
    const campaign = campaigns.get(lastPlaced.campaign_id);
    const policy = agentPolicyFor(viewer, lastPlaced.account_id, campaign);
    const byMe = lastPlaced.agent_user_id !== null && lastPlaced.agent_user_id === viewer.userId;
    if (policy && !maySeeOutcomeOf(policy, byMe)) lastPlaced = { ...lastPlaced, disposition_code: null };
  }
  // AV14: the filter's options are aggregates over every call. Where any campaign of the number's
  // calls is hidden from this agent, or hides other agents' outcomes, the outcome, outcome-code
  // and agent options would tell them what the timeline does not: none are offered.
  const restricted = rows.stats.campaign_ids.some((id) => {
    const campaign = campaigns.get(id);
    if (!campaign) return false;
    const policy = agentPolicyFor(viewer, campaign.account_id, campaign);
    return policy !== null && (hidden(id) || !policy.pastOutcomes);
  });
  const stats = restricted ? { ...rows.stats, outcomes: [], disposition_codes: [], agent_ids: [] } : rows.stats;
  return {
    contacts: rows.contacts.filter((c) => !hidden(c.campaign_id)),
    stats: { ...stats, campaign_ids: rows.stats.campaign_ids.filter((id) => !hidden(id)) },
    lastPlaced,
    liveCalls: rows.liveCalls.filter((l) => !hidden(l.campaign_id)),
    dnc: rows.dnc.filter((d) => !hidden(d.campaign_id)),
  };
}
