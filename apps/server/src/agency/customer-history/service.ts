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
import { agentPolicyFor, buildViewer, isTenantWide, membershipAccountIds, readsCampaigns, rowHiddenFrom, type CustomerHistoryViewer } from './visibility.js';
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
  timelinePositions,
  visibleSourceRows,
  type TimelineSourceRows,
} from './assemble.js';
import { compareTimeline, type TimelinePosition } from './cursor.js';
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

/** The most rows one source is asked for in one read while a page fills past hidden rows. */
const MAX_SOURCE_BATCH = 1000;

/**
 * One timeline page: each source's rows strictly after `cursor` under the filters (keyset, in
 * SQL), merged in one order; the first `limit` the caller is shown are enriched and returned with
 * the cursor of the next page. A source a filter rules out is not read: the call-only filters read
 * only the call sources, `channel` only its own.
 *
 * The page is cut from the rows the caller is SHOWN (`visibleSourceRows`, AV), never from the rows
 * as read: a cursor at a dropped row would tell an agent a hidden call's time and id (review fix
 * 2026-12-18). Where rows were dropped, the sources are read on (each from its own last row, in
 * growing batches) until `limit + 1` shown rows are known to be the merge's first, or every
 * source is read out. A caller shown every row is answered from the first read, as before.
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
  const others = !filter.callsOnly;
  type Source = keyof TimelineSourceRows;
  const readers: Record<Source, { kind: CustomerTimelineKind; on: boolean; read: (q: CustomerHistoryPageQuery) => Promise<readonly TimelineRow[]> }> = {
    attempts: { kind: 'campaign_call', on: filter.channel === null || filter.channel === 'campaign', read: (q) => repo.pageAttempts(scope, phone, q) },
    manualCalls: { kind: 'softphone_call', on: filter.channel === null || filter.channel === 'softphone', read: (q) => repo.pageManualCalls(scope, phone, q) },
    inboundCalls: { kind: 'inbound_call', on: filter.channel === null || filter.channel === 'inbound', read: (q) => repo.pageInboundCalls(scope, phone, q) },
    callbacks: { kind: 'callback', on: others, read: (q) => repo.pageCallbacks(scope, phone, q) },
    dnc: { kind: 'dnc_mark', on: others, read: (q) => repo.pageDnc(scope, phone, q) },
    contacts: { kind: 'roster_entry', on: others, read: (q) => repo.pageContacts(scope, phone, q) },
  };
  const sources = Object.keys(readers) as Source[];
  // Per source: where its next read starts, and whether it is read out.
  const from = new Map<Source, TimelinePosition | null>(sources.map((s) => [s, cursor]));
  const done = new Set<Source>(sources.filter((s) => !readers[s].on));
  const shown: { [S in Source]: TimelineSourceRows[S][number][] } = { attempts: [], manualCalls: [], inboundCalls: [], callbacks: [], dnc: [], contacts: [] };
  const campaigns = new Map<string, CustomerHistoryCampaignRow>();
  const askedCampaigns = new Set<string>();
  const dispositionFiltered = (filter.dispositionCodes?.length ?? 0) > 0;
  let batch = limit + 1;

  for (;;) {
    const open = sources.filter((s) => !done.has(s));
    const read = await Promise.all(open.map((s) => {
      const bound = sourceBound(readers[s].kind, from.get(s) ?? null);
      return readers[s].read({ ...filter, cursorAt: bound.at, cursorId: bound.id, limit: batch });
    }));
    const raw: { -readonly [S in Source]: TimelineSourceRows[S][number][] } = { attempts: [], manualCalls: [], inboundCalls: [], callbacks: [], dnc: [], contacts: [] };
    open.forEach((s, n) => {
      const rows = read[n]!;
      (raw[s] as TimelineRow[]).push(...rows);
      if (rows.length < batch) done.add(s);
      const last = rows[rows.length - 1];
      if (last) from.set(s, { at: last.at, key: `${readers[s].kind}:${last.id}` });
    });
    const newIds = pageCampaignIds(raw).filter((id) => !askedCampaigns.has(id));
    newIds.forEach((id) => askedCampaigns.add(id));
    for (const g of await repo.campaignsByIds(scope, newIds)) campaigns.set(g.id, g);
    const kept = visibleSourceRows(raw, { viewer, campaigns, dispositionFiltered });
    for (const s of sources) (shown[s] as TimelineRow[]).push(...(kept[s] as readonly TimelineRow[]));
    if (done.size === sources.length) break;
    // A shown row is known to be in its place once every source still open was read past it.
    const frontiers = sources.filter((s) => !done.has(s)).map((s) => from.get(s)!);
    const known = timelinePositions(shown).filter((p) => frontiers.every((f) => compareTimeline(p, f) <= 0));
    if (known.length > limit) break;
    batch = Math.min(batch * 2, Math.max(MAX_SOURCE_BATCH, limit + 1));
  }
  const cut = cutPage(shown, limit);
  const rows = cut.rows;

  const legIds = [
    ...rows.attempts.map((a) => a.webrtc_call_id),
    ...rows.manualCalls.map((m) => m.webrtc_call_id),
    ...rows.inboundCalls.map((i) => i.webrtc_call_id),
  ]
    .filter((id): id is string => typeof id === 'string');
  const [legs, uploads, callbackNext, names] = await Promise.all([
    repo.mediaLegs(scope, legIds),
    repo.uploads(scope, rows.contacts.map((c) => c.campaign_id)),
    repo.callbackNext(scope, phone, rows.callbacks.map((c) => ({ id: c.id, at: c.booked_at }))),
    agentNamesOrNone(pageUserIds(rows), tenantId, 'customer history'),
  ]);

  const entries = buildTimeline({
    ...rows,
    now,
    viewer,
    campaigns,
    mediaLegs: new Map(legs.map((l) => [l.id, { recording_url: l.recording_url }])),
    uploads,
    names,
    callbackNext,
    // AV14: under an outcome-code filter, a call whose outcome the caller may not see is left out.
    dispositionFiltered,
  });
  return timelinePage(entries, cut);
}

/** A source row as the page loop handles it: its position. */
type TimelineRow = { at: string; id: string };

/**
 * The summary's rows an agent may be shown (AV): the roster rows, live calls and DNC marks of a
 * campaign whose "Search a number" keeps them from the caller are left out, and so is that
 * campaign from the filter's campaigns; the last call is left out when its campaign is hidden, and
 * keeps its outcome code only where its campaign shows another agent's outcomes (AV5). A caller not
 * judged by a policy gets the rows as read. A row naming a campaign the read did not return is
 * hidden from an agent (fail closed). The call counts (`totals`) are the SQL aggregate's and
 * still count a hidden campaign's calls (AV9, a known gap, docs/decisions.md).
 */
export function agentSummaryRows<C extends { campaign_id: string; account_id?: string }, L extends { campaign_id: string | null }, D extends { campaign_id: string | null }>(
  viewer: CustomerHistoryViewer,
  campaigns: ReadonlyMap<string, CustomerHistoryCampaignRow>,
  rows: { contacts: readonly C[]; stats: CustomerHistoryCallStatsRow; lastPlaced: CustomerHistoryLastPlacedRow | null; liveCalls: readonly L[]; dnc: readonly D[] },
): { contacts: C[]; stats: CustomerHistoryCallStatsRow; lastPlaced: CustomerHistoryLastPlacedRow | null; liveCalls: L[]; dnc: D[] } {
  // A campaign the read did not return cannot be judged: hidden from an agent (fail closed).
  const hidden = (id: string | null | undefined, accountId: string | null = null): boolean =>
    rowHiddenFrom(viewer, accountId, id, campaigns);
  let lastPlaced = rows.lastPlaced;
  if (lastPlaced && hidden(lastPlaced.campaign_id, lastPlaced.account_id ?? null)) lastPlaced = null;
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
    if (!campaign) return !readsCampaigns(viewer, null);
    const policy = agentPolicyFor(viewer, campaign.account_id, campaign);
    return policy !== null && (hidden(id) || !policy.pastOutcomes);
  });
  const stats = restricted ? { ...rows.stats, outcomes: [], disposition_codes: [], agent_ids: [] } : rows.stats;
  return {
    contacts: rows.contacts.filter((c) => !hidden(c.campaign_id, c.account_id ?? null)),
    stats: { ...stats, campaign_ids: rows.stats.campaign_ids.filter((id) => !hidden(id)) },
    lastPlaced,
    liveCalls: rows.liveCalls.filter((l) => !hidden(l.campaign_id)),
    dnc: rows.dnc.filter((d) => !hidden(d.campaign_id)),
  };
}
