/**
 * What agents can see (docs/decisions.md "What agents can see (AV)"). One campaign setting,
 * `agency_campaigns.agent_visibility` (JSONB, 0104, `NOT NULL DEFAULT '{}'`), that a supervisor
 * sets in campaign Settings → What agents can see. Every key is optional: a key the object does
 * not hold reads as its default ({@link AGENCY_AGENT_VISIBILITY_DEFAULTS}), and the defaults are
 * today's behaviour, so a campaign nobody has touched (and every campaign saved before 0104) sends
 * agents exactly what it sent before.
 *
 * The customer's number is the existing `phone_display` (AS9, 0056), kept in its own column: since
 * AV it is enforced by the server (a masked number is sent masked, never in full) on every surface
 * an agent receives customer data on.
 *
 * **Hidden means not sent.** The server resolves a campaign's effective policy in one module
 * (`apps/server/src/agency/visibility/policy.ts`) and strips what an agent may not see before a
 * frame or a read leaves it. Supervisors (`agency.supervise`) are not affected. Old app builds
 * (AS18) still get every key they require: a masked string, `{}` or `[]` in place of a hidden value.
 *
 * Part of the dialer contract; `../agency.ts` is the barrel.
 */
import type { AllListed } from '../primitives';

/**
 * Customer details (AV2): `all` (today's: every column), `card_facts` (the card's facts only: the
 * name, the line under it and the chosen facts, AS19; no More details, `context` reduced to those
 * columns) or `name_only` (the customer's name and nothing else).
 */
export type AgencyCustomerDetailsVisibility = 'all' | 'card_facts' | 'name_only';

export const AGENCY_CUSTOMER_DETAILS_VISIBILITIES = [
  'all',
  'card_facts',
  'name_only',
] as const satisfies readonly AgencyCustomerDetailsVisibility[];

const _allDetailsListed: AllListed<AgencyCustomerDetailsVisibility, typeof AGENCY_CUSTOMER_DETAILS_VISIBILITIES> = true;
void _allDetailsListed;

/**
 * Call history with this customer (AV4): `off` (no earlier calls), `last_3` (the newest
 * {@link AGENCY_CALL_HISTORY_LAST_N}) or `full` (up to the panel's cap, 20). The default is `full`,
 * because that is what the station has always sent (AV4).
 */
export type AgencyCallHistoryVisibility = 'off' | 'last_3' | 'full';

export const AGENCY_CALL_HISTORY_VISIBILITIES = ['off', 'last_3', 'full'] as const satisfies readonly AgencyCallHistoryVisibility[];

const _allHistoryListed: AllListed<AgencyCallHistoryVisibility, typeof AGENCY_CALL_HISTORY_VISIBILITIES> = true;
void _allHistoryListed;

/** How many earlier calls `last_3` sends. */
export const AGENCY_CALL_HISTORY_LAST_N = 3;

/**
 * Play recordings (AV6): `off` (the default: an agent plays none), `own` (the calls the agent took)
 * or `all` ("All calls with this customer": any call of the campaign, AV7). Only where the campaign
 * records calls and the account allows recording.
 */
export type AgencyRecordingVisibility = 'off' | 'own' | 'all';

export const AGENCY_RECORDING_VISIBILITIES = ['off', 'own', 'all'] as const satisfies readonly AgencyRecordingVisibility[];

const _allRecordingListed: AllListed<AgencyRecordingVisibility, typeof AGENCY_RECORDING_VISIBILITIES> = true;
void _allRecordingListed;

/**
 * "Search a number" (AV9): `off` (an agent finds nothing of this campaign), `campaign` (only when
 * the agent is staffed on this campaign) or `account` (the default, today's reach: anyone in the
 * account).
 */
export type AgencyNumberSearchVisibility = 'off' | 'campaign' | 'account';

export const AGENCY_NUMBER_SEARCH_VISIBILITIES = ['off', 'campaign', 'account'] as const satisfies readonly AgencyNumberSearchVisibility[];

const _allSearchListed: AllListed<AgencyNumberSearchVisibility, typeof AGENCY_NUMBER_SEARCH_VISIBILITIES> = true;
void _allSearchListed;

/** The most outcomes the My customers filter may offer. */
export const AGENCY_OUTCOME_FILTER_CODES_MAX = 50;

/**
 * The stored setting (`agency_campaigns.agent_visibility`). Every key optional: absent reads as
 * its default. A PATCH replaces the object whole.
 */
export interface AgencyAgentVisibility {
  customer_details?: AgencyCustomerDetailsVisibility;
  call_history?: AgencyCallHistoryVisibility;
  /** Past outcomes and notes of OTHER agents' calls (AV5). Default `true`. */
  past_outcomes?: boolean;
  recordings?: AgencyRecordingVisibility;
  /** Filter My customers by outcome (AV8). Default `false`. */
  outcome_filter?: boolean;
  /** The outcome codes (`disposition_catalog[].code`) the filter offers; at most {@link AGENCY_OUTCOME_FILTER_CODES_MAX}. */
  outcome_filter_codes?: string[];
  number_search?: AgencyNumberSearchVisibility;
}

/** Every key with its default: today's behaviour. */
export const AGENCY_AGENT_VISIBILITY_DEFAULTS: Readonly<Required<AgencyAgentVisibility>> = {
  customer_details: 'all',
  call_history: 'full',
  past_outcomes: true,
  recordings: 'off',
  outcome_filter: false,
  outcome_filter_codes: [],
  number_search: 'account',
};

/**
 * The type of an earlier call on the agent's panel (`AgencyPriorAttempt.call_type`). The panel's
 * history holds dialler calls only today (AV4); the field is there so soft-phone and inbound calls
 * can join it without a contract change.
 */
export type AgencyPriorCallType = 'dialler' | 'soft_phone' | 'inbound';

export const AGENCY_PRIOR_CALL_TYPES = ['dialler', 'soft_phone', 'inbound'] as const satisfies readonly AgencyPriorCallType[];

const _allPriorTypesListed: AllListed<AgencyPriorCallType, typeof AGENCY_PRIOR_CALL_TYPES> = true;
void _allPriorTypesListed;
