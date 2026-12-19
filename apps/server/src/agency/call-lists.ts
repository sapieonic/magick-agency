/**
 * The account's All calls and the agent's My calls (`docs/call-log.md` §7, CL31–CL38): what
 * the two routes do to the call log read's rows before they leave the server. Pure: no fastify,
 * no db.
 *
 *  - {@link parseCallLogQuery}: the Call log's query (the attempt list's filters, `source`,
 *    `status`, the two outcome vocabularies, `include_counts`), parsed once for the campaign's
 *    internal read and for the account's.
 *  - {@link toMyCallRow}: a row as the agent may see it. The customer's number is MASKED HERE
 *    when the row's campaign hides numbers from agents (`phone_display: 'masked'`, AS9), on
 *    every type of row, and nothing of the call's media leaves (no leg id, no recording).
 */
import type { CustomerNameDisplay } from '@magick-agency/domain/customer-name';
import type { AgencyDisposition } from '@magick-agency/contracts/agency';
import {
  allowedOutcomeCodes,
  masksNumbersFor,
  mayPlayRecording,
  maySeeOutcomeOf,
  resolveAgentVisibility,
  type AgentVisibilityPolicy,
} from './visibility/policy.js';
import { agentCustomerName, agentPhone, maskedPhone } from './visibility/strip.js';
import {
  AGENCY_CALL_LOG_STATUSES,
  AGENCY_MY_CALLS_FILTER_MESSAGES,
  type AgencyCallLogInboundOutcomeFilter,
  type AgencyCallLogStatus,
  type AgencyMyCallbackDue,
  type AgencyMyCallRow,
  type AgencyMyCallsContact,
  type AgencyMyCallsOutcomeFilter,
} from '@magick-agency/contracts/api/agency/call-log';
import type { AgencyAttemptFilters } from './spine-filters.js';
import { parseAttemptFilters, parseFlagParam, type FilterIssue } from './spine-filters.js';
import {
  CAMPAIGN_CALL_LOG_SOURCE_FILTERS,
  isCallLogStatus,
  isCampaignCallLogSourceFilter,
  splitCallLogOutcomes,
  type CampaignCallLogRow,
  type CampaignCallLogSourceFilter,
} from './campaign-call-log.js';
import { matchName } from './inbound/match-name.js';
import { UUID_RE } from '../utils/uuid.js';

/**
 * The Call log's query, parsed ({@link parseCallLogQuery}). `softphoneStatus` and
 * `inboundOutcomes` are the read's narrowing, each ABSENT when the query has none: a caller takes
 * `{ filters, source, includeCounts, ...narrowed }` and spreads `narrowed` into the read.
 */
export interface ParsedCallLogQuery {
  filters: AgencyAttemptFilters;
  source: CampaignCallLogSourceFilter | null;
  softphoneStatus?: AgencyCallLogStatus;
  inboundOutcomes?: AgencyCallLogInboundOutcomeFilter[];
  includeCounts: boolean;
}

/**
 * The Call log's query: the attempt list's filters, `source` (one type, or `to_follow_up`),
 * `status` (the soft-phone status), `outcome` in its two vocabularies and `include_counts`.
 * `cursor` and `limit` are the route's. One parse for every scope the log is read at, so a
 * filter cannot mean one thing on a campaign's log and another on the account's.
 */
export function parseCallLogQuery(
  query: Record<string, unknown>,
): { ok: true; value: ParsedCallLogQuery } | { ok: false; issues: FilterIssue[] } {
  // `outcome` holds two vocabularies here: the attempt list's, and what only an inbound call
  // can have happened to it (Missed, Voicemail, Abandoned). The attempt parser knows its own.
  const happened = splitCallLogOutcomes(query['outcome']);
  const { outcome: _outcome, ...withoutOutcome } = query;
  void _outcome;
  const parsed = parseAttemptFilters({ ...withoutOutcome, ...(happened.attempt !== undefined ? { outcome: happened.attempt } : {}) });
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  if (parsed.filters.agentUserId !== undefined && !UUID_RE.test(parsed.filters.agentUserId)) {
    return { ok: false, issues: [{ param: 'agent_user_id', message: 'must be an agent id' }] };
  }
  const rawSource = query['source'];
  if (rawSource !== undefined && !isCampaignCallLogSourceFilter(rawSource)) {
    return { ok: false, issues: [{ param: 'source', message: `must be one of: ${CAMPAIGN_CALL_LOG_SOURCE_FILTERS.join(', ')}` }] };
  }
  const rawStatus = query['status'];
  if (rawStatus !== undefined && !isCallLogStatus(rawStatus)) {
    return { ok: false, issues: [{ param: 'status', message: `must be one of: ${AGENCY_CALL_LOG_STATUSES.join(', ')}` }] };
  }
  const countsFlag: FilterIssue[] = [];
  const includeCounts = parseFlagParam('include_counts', query['include_counts'], countsFlag) === true;
  if (countsFlag.length > 0) return { ok: false, issues: countsFlag };
  return {
    ok: true,
    value: {
      filters: parsed.filters,
      source: rawSource === undefined ? null : rawSource,
      ...(rawStatus === undefined ? {} : { softphoneStatus: rawStatus }),
      ...(happened.inbound.length > 0 ? { inboundOutcomes: happened.inbound } : {}),
      includeCounts,
    },
  };
}

/** A campaign as a list of calls labels it (`AgencyCallListRepository.campaigns`). */
export interface CallListCampaignLabel {
  name: string;
  phone_display: string | null;
  disposition_catalog: AgencyDisposition[] | null;
  /** What agents can see (AV): My calls' outcome strip and play hint. Absent reads as the defaults. */
  agent_visibility?: unknown;
  record_calls?: boolean | null;
}

/** The ids a page of rows needs labels for. */
export function callListLabelIds(rows: readonly CampaignCallLogRow[]): { campaignIds: string[]; contactIds: string[] } {
  const ids = (values: Array<string | null>): string[] => [...new Set(values.filter((v): v is string => typeof v === 'string'))];
  return { campaignIds: ids(rows.map((r) => r.campaign_id)), contactIds: ids(rows.map((r) => r.contact_id)) };
}

/** Each contact's display name by the station card's rule (`matchName`, AS19 S1); a contact with none is absent. */
/** Each contact's own campaign's stored `phone_display` ({@link MyCallLabels.contactPhoneDisplays}). */
export function contactPhoneDisplayMap(contacts: ReadonlyArray<{ id: string; phone_display?: string | null }>): Map<string, string | null> {
  return new Map(contacts.map((c) => [c.id, c.phone_display ?? null]));
}

export function contactNameMap(
  contacts: ReadonlyArray<{ id: string; context: Record<string, unknown> | null; display: CustomerNameDisplay | null }>,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const c of contacts) {
    const name = matchName(c.context, c.display);
    if (name) names.set(c.id, name);
  }
  return names;
}

/**
 * The customer's number as an agent may see it on a row that names `campaigns`: the campaign
 * the call is filed under and, for an inbound call filed under none, the campaign of the
 * contact it matched (`matched_campaign_id`: a row written while an older server ran has that
 * and no `campaign_id`). One entry per campaign the row names; `undefined` for one the label
 * read did not return.
 *
 * Shown in full only when the policy shows every campaign named in full (`masksNumbersFor`).
 * **Anything else masks** (fail closed): a campaign that hides numbers, one the read did not
 * return, and a stored setting this code does not know. A call that names no campaign has no setting to hide it by,
 * and is shown in full.
 */
export function myCallPhone(
  phone: string | null,
  campaigns: ReadonlyArray<Pick<CallListCampaignLabel, 'phone_display'> | undefined>,
): { phone: string | null; phone_masked: boolean } {
  if (phone === null) return { phone: null, phone_masked: false };
  // The policy's one question (`masksNumbersFor`, an unknown value masking); a campaign the read
  // did not return cannot be judged: masked.
  const masked = campaigns.some((campaign) => campaign === undefined || masksNumbersFor(campaign));
  return masked ? { phone: maskedPhone(phone), phone_masked: true } : { phone, phone_masked: false };
}

/** What {@link toMyCallRow} labels a page of rows with. */
export interface MyCallLabels {
  campaigns: ReadonlyMap<string, CallListCampaignLabel>;
  contactNames: ReadonlyMap<string, string>;
  /**
   * The agent the list is for (the session's user): whose calls are "theirs" (AV5, AV6). Absent:
   * no row is theirs, so nothing is played and the open Missed rows' outcomes follow the setting.
   */
  viewerUserId?: string;
  /**
   * The play hint's inputs (CL62): whether the account allows recording (`allow_recording`, a
   * failed read is false), which soft-phone and inbound rows asked for a recording
   * (`soft_phone:<id>`, `inbound:<id>`) and which media legs hold a recording they asked for
   * (`leg:<id>`). Absent: no row can be played.
   */
  play?: { allowRecording: boolean; requested: ReadonlySet<string> };
  /**
   * Inbound call id → the campaign of the contact it matched, for the inbound rows filed under
   * no campaign (`AgencyCallListRepository.inboundMatchedCampaigns`). Read for the mask and for
   * the outcome strip (CL63): the row still says it has no campaign.
   */
  matchedCampaignIds?: ReadonlyMap<string, string>;
  /**
   * Contact id → its OWN campaign's stored `phone_display` (`AgencyCallListRepository.contactNames`).
   * The name a row shows is read from the contact, whose campaign may not be the one the call is
   * filed under (a soft-phone call filed under B to a contact of A): the row masks where either
   * does (AV3, review fix 2026-12-19). When given, a row naming a contact absent from it masks
   * (fail closed); the route always gives it.
   */
  contactPhoneDisplays?: ReadonlyMap<string, string | null>;
}

/** The inbound rows of a page that are filed under no campaign: the ones whose matched campaign the mask needs. */
export function unfiledInboundIds(rows: readonly CampaignCallLogRow[]): string[] {
  return rows.filter((r) => r.source === 'inbound' && r.campaign_id === null).map((r) => r.id);
}

/**
 * A row of the call log read → the agent's own row (`AgencyMyCallRow`). Built field by field,
 * never spread, so a column added to the read (a recording link, the media leg, another
 * agent's name) cannot reach an agent by being forgotten here.
 */
export function toMyCallRow(
  row: CampaignCallLogRow,
  labels: MyCallLabels,
): AgencyMyCallRow {
  const campaign = row.campaign_id ? labels.campaigns.get(row.campaign_id) : undefined;
  const matchedId = row.source === 'inbound' && row.campaign_id === null ? labels.matchedCampaignIds?.get(row.id) : undefined;
  const named = [
    ...(row.campaign_id ? [campaign] : []),
    ...(matchedId ? [labels.campaigns.get(matchedId)] : []),
  ];
  // AV3: the row masks where any campaign it names hides numbers (or was not read), and where the
  // campaign of the contact its name comes from does: the number, and a name that looks like one.
  const contactCampaign = row.contact_id && labels.contactPhoneDisplays
    ? (labels.contactPhoneDisplays.has(row.contact_id) ? [{ phone_display: labels.contactPhoneDisplays.get(row.contact_id) ?? null }] : [undefined])
    : [];
  const shownBy = [...named, ...contactCampaign];
  const masks = shownBy.some((c) => c === undefined || masksNumbersFor(c));
  const inbound = row.source === 'inbound' ? row.inbound : null;
  const followUp = inbound?.follow_up ?? null;
  const byMe = labels.viewerUserId !== undefined && row.agent_user_id === labels.viewerUserId;
  // AV5 (CL63): the row's own campaign decides; an inbound row filed under none is judged by the
  // campaign it matched, as its mask is; one named but not read hides (fail closed); a call that
  // names no campaign at all is the defaults.
  const judgedBy = row.campaign_id !== null ? campaign : matchedId ? labels.campaigns.get(matchedId) : null;
  const policy = judgedBy === null ? resolveAgentVisibility(null) : judgedBy ? resolveAgentVisibility(judgedBy) : null;
  const outcomes = policy !== null && maySeeOutcomeOf(policy, byMe);
  const name = row.contact_id ? labels.contactNames.get(row.contact_id) ?? null : null;
  return {
    type: row.source,
    id: row.id,
    created_at: row.created_at,
    campaign_id: row.campaign_id,
    campaign_name: campaign?.name ?? null,
    contact_id: row.contact_id,
    customer_name: name === null ? null : agentCustomerName(name, masks),
    ...myCallPhone(row.phone_e164, shownBy),
    state: row.state,
    outcome: row.outcome,
    disposition_code: outcomes ? row.disposition_code : null,
    disposition_label: outcomes && row.disposition_code
      ? campaign?.disposition_catalog?.find((d) => d.code === row.disposition_code)?.label ?? null
      : null,
    auto_disposition_code: outcomes ? row.auto_disposition_code ?? null : null,
    callback_at: outcomes ? row.callback_at : null,
    promise_date: outcomes ? row.promise_date ?? null : null,
    promise_amount: outcomes ? row.promise_amount ?? null : null,
    talk_seconds: row.talk_seconds,
    notes: outcomes ? row.notes : null,
    attempt_number: row.attempt_number,
    redial: row.source === 'dialler' && (row.redial_number ?? 0) > 0,
    dialed_at: row.dialed_at,
    requires_disposition: row.source === 'dialler' ? false : row.requires_disposition,
    callback_of: row.source === 'soft_phone' ? row.callback_of : null,
    wait_seconds: inbound ? inbound.wait_seconds : null,
    queued: inbound?.queued ?? false,
    voicemail_seconds: inbound?.voicemail_seconds ?? null,
    follow_up: followUp
      ? {
        status: followUp.status,
        reason: followUp.reason,
        closed_cause: followUp.closed_cause,
        handled_reason: followUp.handled_reason,
      }
      : null,
    called_back: inbound?.called_back ?? null,
    can_play: myCallCanPlay(row, row.campaign_id === null ? null : policy, byMe, labels.play),
  };
}

/**
 * CL62: whether My calls offers Play on a row. The row's OWN campaign's policy lets this agent
 * play it (`mayPlayRecording`: their own call under "Their own calls" or "All calls with this
 * customer"; staffing is not looked up, so a row that is not theirs, an open Missed call, offers
 * none), the call asked for a recording (a dialler call's campaign records: `recordings` is off
 * where it does not; a soft-phone or inbound call's own `recording_requested`), its media leg
 * holds a recording it asked for (a `recording_url`, the leg's `recording_requested`: the route's
 * own gate, so a recording not yet landed offers no Play until the list is read again), the call was
 * put through to the customer (`bridged_at`: the recording is of the bridged conversation, so a
 * dial that rang out, was busy or never answered has none, on every type) and the account
 * allows recording. A call with no campaign, or one whose campaign was not read, offers none. A
 * hint: the route judges every play.
 */
export function myCallCanPlay(
  row: Pick<CampaignCallLogRow, 'source' | 'id' | 'campaign_id' | 'webrtc_call_id' | 'bridged_at'>,
  policy: Pick<AgentVisibilityPolicy, 'recordings'> | null,
  byMe: boolean,
  play: MyCallLabels['play'],
): boolean {
  if (!play?.allowRecording || row.campaign_id === null || policy === null || row.webrtc_call_id === null) return false;
  if (row.bridged_at === null) return false;
  if (!mayPlayRecording(policy, { byMe, staffed: false })) return false;
  // The media leg holds a recording it asked for (`leg:<id>`), as the route judges it.
  if (!play.requested.has(`leg:${row.webrtc_call_id}`)) return false;
  return row.source === 'dialler' || play.requested.has(`${row.source}:${row.id}`);
}

/**
 * The rows the play hint must look further at: put through and filed under a campaign. Their
 * media legs (each checked for a recording it asked for), and the soft-phone and inbound rows'
 * own recording flags.
 */
export function playCandidates(rows: readonly CampaignCallLogRow[]): { softPhone: string[]; inbound: string[]; legs: string[] } {
  const placed = rows.filter((r) => r.campaign_id !== null && r.webrtc_call_id !== null && r.bridged_at !== null);
  return {
    softPhone: placed.filter((r) => r.source === 'soft_phone').map((r) => r.id),
    inbound: placed.filter((r) => r.source === 'inbound').map((r) => r.id),
    legs: [...new Set(placed.map((r) => r.webrtc_call_id!))],
  };
}

/**
 * CL61: the outcome filter My calls offers on one campaign, by My customers' rule (AV8:
 * `allowedOutcomeCodes`, none while "Past outcomes and notes" is off), in the campaign's order
 * and words; null where it offers none.
 */
export function myCallsOutcomeFilter(
  campaign: { id: string; disposition_catalog: AgencyDisposition[] | null; agent_visibility?: unknown; phone_display?: unknown; record_calls?: boolean | null },
): AgencyMyCallsOutcomeFilter | null {
  const codes = allowedOutcomeCodes(resolveAgentVisibility(campaign), campaign.disposition_catalog);
  if (codes.length === 0) return null;
  return {
    campaign_id: campaign.id,
    outcomes: codes.map((code) => ({ code, label: campaign.disposition_catalog?.find((d) => d.code === code)?.label ?? code })),
  };
}

/**
 * CL61: `disposition_code` on My calls, judged. Refused, never ignored (a list that looks
 * filtered and is not would mislead): without one campaign named, under To follow up, on a
 * campaign that does not offer the filter, and with a code it does not allow. The message is the
 * one the console shows.
 */
export function myCallsOutcomeIssue(
  codes: readonly string[],
  q: { campaign: 'none' | AgencyMyCallsOutcomeFilter | null | undefined; toFollowUp: boolean; asked?: boolean },
): string | null {
  // Asked for (`disposition_code` present) with no code in it (`=`, `=,`, `= ,`): refused, not
  // read as "every outcome".
  if (codes.length === 0) return q.asked ? AGENCY_MY_CALLS_FILTER_MESSAGES.outcomeEmpty : null;
  if (q.campaign === undefined || q.campaign === 'none') return AGENCY_MY_CALLS_FILTER_MESSAGES.outcomeNeedsCampaign;
  if (q.toFollowUp) return AGENCY_MY_CALLS_FILTER_MESSAGES.outcomeNotOnFollowUp;
  if (q.campaign === null) return AGENCY_MY_CALLS_FILTER_MESSAGES.outcomeFilterOff;
  const allowed = new Set(q.campaign.outcomes.map((o) => o.code));
  return codes.every((code) => allowed.has(code)) ? null : AGENCY_MY_CALLS_FILTER_MESSAGES.outcomeNotAllowed;
}

/**
 * CL64: the customer My calls is narrowed to, as the agent may see them: the name by the station
 * card's rule (`matchName`) and the number, each masked where the customer's campaign hides
 * numbers (AV3: a name that looks like a number too). "Name only" (AV2) keeps the name.
 */
export function myCallsContact(
  contact: {
    id: string; campaign_id: string; campaign_name: string | null; phone_e164: string;
    context: Record<string, unknown> | null; display: CustomerNameDisplay | null; phone_display: unknown;
  },
): AgencyMyCallsContact {
  const policy = resolveAgentVisibility({ phone_display: contact.phone_display });
  const masked = policy.phone === 'masked';
  const name = matchName(contact.context, contact.display);
  return {
    contact_id: contact.id,
    campaign_id: contact.campaign_id,
    campaign_name: contact.campaign_name,
    name: name ? agentCustomerName(name, masked) : null,
    phone: agentPhone(contact.phone_e164, policy),
    phone_masked: masked,
  };
}

/** The most callbacks To follow up lists. */
export const MY_CALLBACKS_DUE_MAX = 50;

/** The callbacks of several campaigns as one list, soonest due first, at most {@link MY_CALLBACKS_DUE_MAX}. */
export function mergeCallbacksDue(lists: ReadonlyArray<readonly AgencyMyCallbackDue[]>): AgencyMyCallbackDue[] {
  return lists.flat()
    .sort((a, b) => (a.due_at < b.due_at ? -1 : a.due_at > b.due_at ? 1 : a.contact_id.localeCompare(b.contact_id)))
    .slice(0, MY_CALLBACKS_DUE_MAX);
}
