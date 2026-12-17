import {
  AGENCY_AGENT_VISIBILITY_DEFAULTS,
  type AgencyAgentVisibility,
  type AgencyCallHistoryVisibility,
  type AgencyCustomerDetailsVisibility,
  type AgencyNumberSearchVisibility,
  type AgencyRecordingVisibility,
} from '@magick-agency/contracts/agency';

/**
 * Campaign Settings › What agents can see (docs/decisions.md AV): the form, what a save sends and
 * the words each choice is shown in. The server enforces every choice (it does not send what is
 * hidden); this file only edits the setting.
 *
 * The stored object holds only the keys a supervisor moved off their default
 * ({@link agentVisibilityPayload}), so `{}` is "as before" and a default changed later reaches the
 * campaigns that never chose otherwise.
 */
export type AgentVisibilityForm = Required<AgencyAgentVisibility>;

const oneOf = <T extends string>(list: readonly { value: T }[], value: unknown, fallback: T): T =>
  list.some((o) => o.value === value) ? (value as T) : fallback;

export const CUSTOMER_DETAILS_OPTIONS: ReadonlyArray<{ value: AgencyCustomerDetailsVisibility; label: string }> = [
  { value: 'all', label: 'all the details' },
  { value: 'card_facts', label: 'only the facts on the card' },
  { value: 'name_only', label: 'only the name' },
];

export const CALL_HISTORY_OPTIONS: ReadonlyArray<{ value: AgencyCallHistoryVisibility; label: string }> = [
  { value: 'off', label: 'no earlier calls' },
  { value: 'last_3', label: 'the last 3 calls' },
  { value: 'full', label: 'the full history' },
];

export const RECORDING_OPTIONS: ReadonlyArray<{ value: AgencyRecordingVisibility; label: string }> = [
  { value: 'off', label: 'no recordings' },
  { value: 'own', label: 'their own calls' },
  { value: 'all', label: 'all calls with this customer' },
];

export const NUMBER_SEARCH_OPTIONS: ReadonlyArray<{ value: AgencyNumberSearchVisibility; label: string }> = [
  { value: 'off', label: 'nobody from this campaign' },
  { value: 'campaign', label: 'this campaign’s customers' },
  { value: 'account', label: 'anyone in the account' },
];

/** The form as the campaign stores it: a missing or unknown value is its default. */
export function agentVisibilityFormOf(raw: unknown): AgentVisibilityForm {
  const d = AGENCY_AGENT_VISIBILITY_DEFAULTS;
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const codes = Array.isArray(o['outcome_filter_codes'])
    ? [...new Set((o['outcome_filter_codes'] as unknown[]).filter((c): c is string => typeof c === 'string' && c !== ''))]
    : [];
  return {
    customer_details: oneOf(CUSTOMER_DETAILS_OPTIONS, o['customer_details'], d.customer_details),
    call_history: oneOf(CALL_HISTORY_OPTIONS, o['call_history'], d.call_history),
    past_outcomes: typeof o['past_outcomes'] === 'boolean' ? o['past_outcomes'] : d.past_outcomes,
    recordings: oneOf(RECORDING_OPTIONS, o['recordings'], d.recordings),
    outcome_filter: typeof o['outcome_filter'] === 'boolean' ? o['outcome_filter'] : d.outcome_filter,
    outcome_filter_codes: codes,
    number_search: oneOf(NUMBER_SEARCH_OPTIONS, o['number_search'], d.number_search),
  };
}

/**
 * What a save sends: only the keys that differ from their default. The outcome codes go only
 * with the filter on (a list kept for a filter that is off would be a choice nobody can see).
 */
export function agentVisibilityPayload(form: AgentVisibilityForm): AgencyAgentVisibility {
  const d = AGENCY_AGENT_VISIBILITY_DEFAULTS;
  return {
    ...(form.customer_details !== d.customer_details ? { customer_details: form.customer_details } : {}),
    ...(form.call_history !== d.call_history ? { call_history: form.call_history } : {}),
    ...(form.past_outcomes !== d.past_outcomes ? { past_outcomes: form.past_outcomes } : {}),
    ...(form.recordings !== d.recordings ? { recordings: form.recordings } : {}),
    ...(form.outcome_filter ? { outcome_filter: true, outcome_filter_codes: form.outcome_filter_codes } : {}),
    ...(form.number_search !== d.number_search ? { number_search: form.number_search } : {}),
  };
}

/** Whether two forms would save the same. */
export function sameAgentVisibility(a: AgentVisibilityForm, b: AgentVisibilityForm): boolean {
  return JSON.stringify(agentVisibilityPayload(a)) === JSON.stringify(agentVisibilityPayload(b));
}

/** The note under "Play recordings" when nothing could be played (AV6), or null. */
export function recordingOffNote(input: { campaignRecords: boolean; accountAllows: boolean }): string | null {
  if (!input.accountAllows) return 'Recording is turned off for this account, so agents cannot play any recording.';
  if (!input.campaignRecords) return 'This campaign does not record its calls, so there is nothing for agents to play.';
  return null;
}

/** A finding on the form, said on its row and holding Save, or null. */
export function outcomeFilterError(form: AgentVisibilityForm): string | null {
  return form.outcome_filter && form.outcome_filter_codes.length === 0
    ? 'Choose at least one outcome agents can filter by, or turn the filter off.'
    : null;
}
