/**
 * What agents can see (docs/decisions.md "What agents can see (AV)"): THE one place a campaign's
 * stored setting becomes the policy every reader applies. A LEAF: no I/O.
 *
 * Rules are per campaign today (AV1, decided by Manas on 17 Dec 2026). A later team- or agent-level
 * override goes in {@link resolveAgentVisibility} (one more input, merged over the campaign's) and
 * no reader changes: they all take an {@link AgentVisibilityPolicy}.
 *
 *  - **Stored:** `agency_campaigns.agent_visibility` (0104), an object of optional keys; a key it
 *    does not hold reads as its default (`AGENCY_AGENT_VISIBILITY_DEFAULTS`, today's behaviour),
 *    and a key it holds with a value this build does not know reads as that key's STRICTEST choice
 *    (fail closed, review fix 2026-12-18). The write refuses anything else
 *    ({@link agentVisibilityIssues}), so an unknown value only comes from a newer build's write.
 *  - **The number:** `phone_display` (AS9, 0056), its own column, read by the station's rule
 *    (`phoneDisplayOf`: an unknown value is `masked`). Every reader that asks "does this campaign
 *    mask numbers for this viewer" asks {@link masksNumbersFor}.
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

/**
 * Each key's STRICTEST choice: what a stored value this build does not know reads as (fail closed).
 * A missing key is not unknown: it reads as its default.
 */
export const AGENT_VISIBILITY_STRICTEST: Readonly<Required<AgencyAgentVisibility>> = {
  customer_details: 'name_only',
  call_history: 'off',
  past_outcomes: false,
  recordings: 'off',
  outcome_filter: false,
  outcome_filter_codes: [],
  number_search: 'off',
};

/** `value` when it is one of `list`; absent → `fallback` (the default); anything else → `strictest`. */
const oneOf = <T extends string>(list: readonly T[], value: unknown, fallback: T, strictest: T): T => {
  if (value === undefined) return fallback;
  return (list as readonly unknown[]).includes(value) ? value as T : strictest;
};
const boolOf = (value: unknown, fallback: boolean, strictest: boolean): boolean => {
  if (value === undefined) return fallback;
  return typeof value === 'boolean' ? value : strictest;
};

/**
 * The stored object read key by key: a missing key is its default, a value this build does not
 * know is that key's strictest choice ({@link AGENT_VISIBILITY_STRICTEST}). A stored value that is
 * not an object at all (the column's CHECK forbids it) reads as every key's strictest.
 */
export function readAgentVisibility(raw: unknown): Required<AgencyAgentVisibility> {
  const d = AGENCY_AGENT_VISIBILITY_DEFAULTS;
  const x = AGENT_VISIBILITY_STRICTEST;
  if (raw === null || raw === undefined) return { ...d, outcome_filter_codes: [...d.outcome_filter_codes] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...x, outcome_filter_codes: [] };
  const o = raw as Record<string, unknown>;
  const rawCodes = o['outcome_filter_codes'];
  const codes = rawCodes === undefined
    ? [...d.outcome_filter_codes]
    : Array.isArray(rawCodes)
      ? [...new Set((rawCodes as unknown[]).filter((c): c is string => typeof c === 'string' && c.length > 0))]
      : [];
  return {
    customer_details: oneOf(AGENCY_CUSTOMER_DETAILS_VISIBILITIES, o['customer_details'], d.customer_details, x.customer_details),
    call_history: oneOf(AGENCY_CALL_HISTORY_VISIBILITIES, o['call_history'], d.call_history, x.call_history),
    past_outcomes: boolOf(o['past_outcomes'], d.past_outcomes, x.past_outcomes),
    recordings: oneOf(AGENCY_RECORDING_VISIBILITIES, o['recordings'], d.recordings, x.recordings),
    outcome_filter: boolOf(o['outcome_filter'], d.outcome_filter, x.outcome_filter),
    outcome_filter_codes: codes,
    number_search: oneOf(AGENCY_NUMBER_SEARCH_VISIBILITIES, o['number_search'], d.number_search, x.number_search),
  };
}

/**
 * Who the policy is resolved for. Today only the campaign decides (AV1); a later team- or
 * agent-level override is looked up by this and merged in {@link resolveAgentVisibility}, the one
 * place it goes. Optional so a reader that has no agent in hand yet (a pooled dial's panel before
 * its pick) still resolves the campaign's own policy.
 */
export interface AgentVisibilityViewer {
  /** The agent's user id, null when no agent is known yet. */
  userId: string | null;
}

/**
 * A campaign → its effective policy for an agent (`viewer`, see {@link AgentVisibilityViewer}).
 * `null` (a call that belongs to no campaign) is the defaults: today's behaviour, number in full. A
 * reader whose call names a campaign it could not read must not come here with `null`: it fails
 * closed itself (sends no context and no history, or hides the row).
 */
export function resolveAgentVisibility(
  campaign: AgentVisibilityCampaign | null | undefined,
  viewer?: AgentVisibilityViewer | null,
): AgentVisibilityPolicy {
  void viewer; // AV1: no override yet; this is where one is merged.
  const stored = readAgentVisibility(campaign?.agent_visibility);
  const records = campaign ? campaign.record_calls === true : false;
  return {
    customerDetails: stored.customer_details,
    phone: phoneDisplayOf(campaign?.phone_display),
    callHistory: stored.call_history,
    pastOutcomes: stored.past_outcomes,
    recordings: records ? stored.recordings : 'off',
    outcomeFilter: { enabled: stored.outcome_filter, codes: stored.outcome_filter_codes },
    numberSearch: stored.number_search,
  };
}

/**
 * AV3: whether `campaign` masks the customer's number for an agent (`viewer`: the agent, when
 * known): the policy's `phone`. A caller who supervises sees numbers whole, so the caller asks
 * only for one who does not. THE question every list asks (My calls, the per-agent reads,
 * `my-attempts`, the station's Mark DNC answer), so the stored value is read in one place and an
 * unknown one masks.
 */
export function masksNumbersFor(
  campaign: Pick<AgentVisibilityCampaign, 'phone_display'> | null | undefined,
  viewer: { userId?: string | null } = {},
): boolean {
  return resolveAgentVisibility(campaign ?? null, { userId: viewer.userId ?? null }).phone === 'masked';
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

/** AV14: a My customers word search with a digit in it where numbers are hidden from agents. */
export const MASKED_DIGIT_SEARCH_MESSAGE = 'Numbers are hidden from agents here, so search by name or other words, without digits.';

// ─── The write's rule ──────────────────────────────────────────────────────────

export interface AgentVisibilityIssue {
  field: string;
  message: string;
}

/** The contract's keys, read from {@link AGENT_VISIBILITY_STRICTEST} (a `Required` record of them), so a new key cannot be missed. */
const KEYS = Object.keys(AGENT_VISIBILITY_STRICTEST) as ReadonlyArray<keyof AgencyAgentVisibility>;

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
  // AV8: the filter on with nothing to filter by would offer agents an empty filter.
  if (o['outcome_filter'] === true && (codes === undefined || (Array.isArray(codes) && codes.length === 0))) {
    issues.push({
      field: 'agent_visibility.outcome_filter_codes',
      message: 'Choose at least one outcome agents can filter by, or turn the filter off.',
    });
  }
  return issues;
}
