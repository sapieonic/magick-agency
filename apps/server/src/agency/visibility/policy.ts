/**
 * What agents can see (docs/decisions.md "What agents can see (AV)"): THE one place a campaign's
 * stored setting becomes the policy every reader applies. A LEAF: no I/O.
 *
 * Rules are per campaign today (AV1, decided by Manas on 17 Dec 2026). A later team- or agent-level
 * override goes in {@link resolveAgentVisibility} (one more input, merged over the campaign's) and
 * no reader changes: they all take an {@link AgentVisibilityPolicy}.
 *
 *  - **Stored:** `agency_campaigns.agent_visibility` (0105), an object of optional keys; a key it
 *    does not hold, or holds with a value this build does not know, reads as its default
 *    (`AGENCY_AGENT_VISIBILITY_DEFAULTS`, today's behaviour). The write refuses anything else
 *    ({@link agentVisibilityIssues}), so an unknown value only comes from a newer build's write.
 *  - **The number:** `phone_display` (AS9, 0056), its own column, read by the station's rule
 *    (`phoneDisplayOf`).
 *  - **Recordings** resolve to `off` where the campaign does not record its calls (`record_calls`):
 *    there is nothing an agent could play. The account's `allow_recording` is judged by the
 *    recording route itself, per request (AV6).
 *
 * Who it applies to: an AGENT. A caller with `agency.supervise` (or `agency.campaigns.read`, in
 * customer history, CH8) is not judged by it; each reader says which check it uses.
 */
import {
  AGENCY_AGENT_VISIBILITY_DEFAULTS,
  AGENCY_CALL_HISTORY_LAST_N,
  AGENCY_CALL_HISTORY_VISIBILITIES,
  AGENCY_CUSTOMER_DETAILS_VISIBILITIES,
  AGENCY_NUMBER_SEARCH_VISIBILITIES,
  AGENCY_OUTCOME_FILTER_CODES_MAX,
  AGENCY_RECORDING_VISIBILITIES,
  type AgencyAgentVisibility,
  type AgencyCallHistoryVisibility,
  type AgencyCustomerDetailsVisibility,
  type AgencyNumberSearchVisibility,
  type AgencyPhoneDisplay,
  type AgencyRecordingVisibility,
} from '@magick-agency/contracts/agency';
import { phoneDisplayOf } from '../station-tiles.js';

/** The campaign's effective policy, as every reader applies it. */
export interface AgentVisibilityPolicy {
  customerDetails: AgencyCustomerDetailsVisibility;
  phone: AgencyPhoneDisplay;
  callHistory: AgencyCallHistoryVisibility;
  /** Other agents' outcomes and notes (AV5). The agent's own calls always keep theirs. */
  pastOutcomes: boolean;
  /** `off` where the campaign does not record (AV6). */
  recordings: AgencyRecordingVisibility;
  /** The supervisor's choice as stored, before the campaign's recording is judged: Settings' note. */
  recordingsChosen: AgencyRecordingVisibility;
  /** My customers' outcome filter (AV8): off, or on with the codes it offers. */
  outcomeFilter: { enabled: boolean; codes: string[] };
  numberSearch: AgencyNumberSearchVisibility;
}

/** What {@link resolveAgentVisibility} reads of a campaign. */
export interface AgentVisibilityCampaign {
  agent_visibility?: unknown;
  phone_display?: unknown;
  record_calls?: boolean | null;
}

const oneOf = <T extends string>(list: readonly T[], value: unknown, fallback: T): T =>
  (list as readonly unknown[]).includes(value) ? value as T : fallback;

/** The stored object read key by key, every missing or unknown value its default. */
export function readAgentVisibility(raw: unknown): Required<AgencyAgentVisibility> {
  const d = AGENCY_AGENT_VISIBILITY_DEFAULTS;
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const codes = Array.isArray(o['outcome_filter_codes'])
    ? [...new Set((o['outcome_filter_codes'] as unknown[]).filter((c): c is string => typeof c === 'string' && c.length > 0))]
    : [...d.outcome_filter_codes];
  return {
    customer_details: oneOf(AGENCY_CUSTOMER_DETAILS_VISIBILITIES, o['customer_details'], d.customer_details),
    call_history: oneOf(AGENCY_CALL_HISTORY_VISIBILITIES, o['call_history'], d.call_history),
    past_outcomes: typeof o['past_outcomes'] === 'boolean' ? o['past_outcomes'] : d.past_outcomes,
    recordings: oneOf(AGENCY_RECORDING_VISIBILITIES, o['recordings'], d.recordings),
    outcome_filter: typeof o['outcome_filter'] === 'boolean' ? o['outcome_filter'] : d.outcome_filter,
    outcome_filter_codes: codes,
    number_search: oneOf(AGENCY_NUMBER_SEARCH_VISIBILITIES, o['number_search'], d.number_search),
  };
}

/**
 * A campaign → its effective policy for its agents. `null` (a call that belongs to no campaign, or
 * one whose row is gone) is the defaults: today's behaviour, number in full.
 */
export function resolveAgentVisibility(campaign: AgentVisibilityCampaign | null | undefined): AgentVisibilityPolicy {
  const stored = readAgentVisibility(campaign?.agent_visibility);
  const records = campaign ? campaign.record_calls === true : false;
  return {
    customerDetails: stored.customer_details,
    phone: phoneDisplayOf(campaign?.phone_display),
    callHistory: stored.call_history,
    pastOutcomes: stored.past_outcomes,
    recordings: records ? stored.recordings : 'off',
    recordingsChosen: stored.recordings,
    outcomeFilter: { enabled: stored.outcome_filter, codes: stored.outcome_filter_codes },
    numberSearch: stored.number_search,
  };
}

/** The defaults as a policy: what a call with no campaign is shown by. */
export const DEFAULT_AGENT_VISIBILITY_POLICY: Readonly<AgentVisibilityPolicy> = resolveAgentVisibility(null);

/** How many earlier calls the panel may carry (AV4): `Infinity` is "up to the read's own cap". */
export function callHistoryLimit(policy: Pick<AgentVisibilityPolicy, 'callHistory'>): number {
  switch (policy.callHistory) {
    case 'off': return 0;
    case 'last_3': return AGENCY_CALL_HISTORY_LAST_N;
    default: return Number.POSITIVE_INFINITY;
  }
}

/** AV5: whether an agent sees a call's outcome and notes. Their own call always; another's only when on. */
export function maySeeOutcomeOf(policy: Pick<AgentVisibilityPolicy, 'pastOutcomes'>, byMe: boolean): boolean {
  return byMe || policy.pastOutcomes;
}

/**
 * AV6 / AV7: whether the policy lets an agent play a call's recording. `own`: the agent took the
 * call. `all` ("All calls with this customer"): the agent took it, or is staffed on the call's
 * campaign now (`staffed`). The recording itself, the campaign's `record_calls` and the account's
 * `allow_recording` are the route's further checks.
 */
export function mayPlayRecording(
  policy: Pick<AgentVisibilityPolicy, 'recordings'>,
  call: { byMe: boolean; staffed: boolean },
): boolean {
  if (policy.recordings === 'own') return call.byMe;
  if (policy.recordings === 'all') return call.byMe || call.staffed;
  return false;
}

/**
 * AV9: whether "Search a number" shows an agent this campaign's data. `off`: never; `campaign`:
 * only while the agent is staffed on it; `account` (the default): as before AV.
 */
export function numberSearchAllows(policy: Pick<AgentVisibilityPolicy, 'numberSearch'>, staffed: boolean): boolean {
  if (policy.numberSearch === 'off') return false;
  if (policy.numberSearch === 'campaign') return staffed;
  return true;
}

/** AV8: the codes My customers may filter by, those of `catalog` the campaign allows, in the catalog's order; none with past outcomes off. */
export function allowedOutcomeCodes(
  policy: Pick<AgentVisibilityPolicy, 'outcomeFilter' | 'pastOutcomes'>,
  catalog: ReadonlyArray<{ code: string }> | null | undefined,
): string[] {
  // AV8: with other agents' outcomes hidden (AV5) the filter is not offered: a customer's latest
  // outcome may be another agent's, and filtering by it would tell it.
  if (!policy.outcomeFilter.enabled || !policy.pastOutcomes) return [];
  const allowed = new Set(policy.outcomeFilter.codes);
  return (catalog ?? []).map((d) => d.code).filter((code) => allowed.has(code));
}

/** AV14: a search by part of a number where numbers are hidden from agents. */
export const MASKED_PHONE_SEARCH_MESSAGE = 'Numbers are hidden from agents here. Search by the whole number, starting with +.';

// ─── The write's rule ──────────────────────────────────────────────────────────

export interface AgentVisibilityIssue {
  field: string;
  message: string;
}

const KEYS: ReadonlyArray<keyof AgencyAgentVisibility> = [
  'customer_details', 'call_history', 'past_outcomes', 'recordings', 'outcome_filter', 'outcome_filter_codes', 'number_search',
];

/** The longest outcome code the filter keeps (a catalog code's own bound is far below it). */
const OUTCOME_CODE_MAX_CHARS = 64;

/**
 * `agent_visibility`, when the body carries it: an object whose keys are the contract's and whose
 * values are each one of that key's choices. Each refusal is keyed by its path
 * (`agent_visibility.recordings`) and says what to choose, in the supervisor's words. Both
 * campaign-config validators call it, so the wizard and the internal handler refuse alike.
 */
export function agentVisibilityIssues(record: Record<string, unknown>): AgentVisibilityIssue[] {
  const value = record['agent_visibility'];
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [{ field: 'agent_visibility', message: 'Choose what agents can see as a set of choices.' }];
  }
  const o = value as Record<string, unknown>;
  const issues: AgentVisibilityIssue[] = [];
  for (const key of Object.keys(o)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      issues.push({ field: `agent_visibility.${key}`, message: 'This is not a setting of what agents can see.' });
    }
  }
  const check = (key: keyof AgencyAgentVisibility, ok: (v: unknown) => boolean, message: string) => {
    if (o[key] !== undefined && !ok(o[key])) issues.push({ field: `agent_visibility.${key}`, message });
  };
  const isOne = (list: readonly string[]) => (v: unknown) => typeof v === 'string' && list.includes(v);
  const isBool = (v: unknown) => typeof v === 'boolean';
  check('customer_details', isOne(AGENCY_CUSTOMER_DETAILS_VISIBILITIES),
    'Choose which customer details agents see: all of them, the card’s facts only, or the name only.');
  check('call_history', isOne(AGENCY_CALL_HISTORY_VISIBILITIES),
    'Choose how much call history agents see: none, the last 3 calls, or the full history.');
  check('past_outcomes', isBool, 'Choose whether agents see past outcomes and notes: on or off.');
  check('recordings', isOne(AGENCY_RECORDING_VISIBILITIES),
    'Choose which recordings agents can play: none, their own calls, or all calls with this customer.');
  check('outcome_filter', isBool, 'Choose whether agents can filter their customers by outcome: on or off.');
  check('number_search', isOne(AGENCY_NUMBER_SEARCH_VISIBILITIES),
    'Choose who agents can find with “Search a number”: nobody, this campaign’s customers, or anyone in the account.');
  const codes = o['outcome_filter_codes'];
  if (codes !== undefined) {
    if (!Array.isArray(codes) || codes.some((c) => typeof c !== 'string' || c.trim().length === 0 || c.length > OUTCOME_CODE_MAX_CHARS)) {
      issues.push({ field: 'agent_visibility.outcome_filter_codes', message: 'Choose the outcomes agents can filter by from this campaign’s outcomes.' });
    } else if (codes.length > AGENCY_OUTCOME_FILTER_CODES_MAX) {
      issues.push({
        field: 'agent_visibility.outcome_filter_codes',
        message: `Choose at most ${AGENCY_OUTCOME_FILTER_CODES_MAX} outcomes for agents to filter by.`,
      });
    } else if (new Set(codes).size !== codes.length) {
      issues.push({ field: 'agent_visibility.outcome_filter_codes', message: 'Each outcome can be chosen only once.' });
    }
  }
  return issues;
}
