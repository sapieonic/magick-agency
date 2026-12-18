import { PillGroup, SentenceSelect, SetupCard, SwitchRow } from '../../../../components/campaign-setup';
import {
  CALL_HISTORY_OPTIONS,
  CUSTOMER_DETAILS_OPTIONS,
  NUMBER_SEARCH_OPTIONS,
  RECORDING_OPTIONS,
  outcomeFilterError,
  recordingOffNote,
  type AgentVisibilityForm,
} from '../../../../utils/agency/agentVisibility';
import styles from './AgentsTimingStep.module.css';

/** The outcome filter's finding, by the server's path for it (the page holds Save on it). */
const FILTER_FIELD = 'agent_visibility.outcome_filter_codes';

export interface AgentVisibilityCardProps {
  value: AgentVisibilityForm;
  onChange: (next: AgentVisibilityForm) => void;
  /** The campaign's outcomes, in its order: the chips the outcome filter offers. */
  outcomes: ReadonlyArray<{ code: string; label: string }>;
  /** Whether the campaign records its calls (the form's, as Agents & timing has it). */
  campaignRecords: boolean;
  /** Whether the account allows recording. */
  accountAllowsRecording: boolean;
  /** The server's refusal for a field, by its path (`agent_visibility.recordings`). */
  fieldErrors?: Record<string, string>;
  readOnly?: boolean;
}

/**
 * Campaign Settings › What agents can see (docs/decisions.md AV). Each choice is a plain sentence
 * with the choice in it; the server enforces each one (what is hidden is not sent to agents). The
 * customer's number is the row on Agents & timing ("Show full phone number to agents").
 */
export function AgentVisibilityCard({
  value,
  onChange,
  outcomes,
  campaignRecords,
  accountAllowsRecording,
  fieldErrors = {},
  readOnly = false,
}: AgentVisibilityCardProps) {
  const set = (patch: Partial<AgentVisibilityForm>) => onChange({ ...value, ...patch });
  const recordingNote = recordingOffNote({ campaignRecords, accountAllows: accountAllowsRecording });
  const filterHint = outcomeFilterError(value);
  const error = (field: string) => {
    const message = fieldErrors[`agent_visibility.${field}`] ?? null;
    return message ? <p className={styles.hint} role="alert" data-testid={`visibility-error-${field}`}>{message}</p> : null;
  };
  const sentence = (testId: string, ariaLabel: string, current: string, options: ReadonlyArray<{ value: string; label: string }>, pick: (v: string) => void) =>
    ({ describedBy }: { describedBy?: string }) => (
      <SentenceSelect
        value={current}
        options={options}
        onChange={pick}
        ariaLabel={ariaLabel}
        describedBy={describedBy}
        disabled={readOnly}
        testId={testId}
      />
    );

  return (
    <SetupCard
      id="agent-visibility"
      title="What agents can see"
      helper="What this campaign’s agents are shown about its customers. What you hide is not sent to their screens or the app. Changes apply from each agent’s next call. Whether agents see the customer’s full phone number is set on Agents & timing, under “Show full phone number to agents”."
      testId="agent-visibility"
    >
      <div className={styles.rows}>
        <SwitchRow
          label="Customer details"
          hint={value.customer_details === 'all'
            ? 'Agents see every column of the customer’s row.'
            : value.customer_details === 'card_facts'
              ? 'Agents see the name, the line under it and the facts you chose for the card. Nothing else.'
              : 'Agents see the customer’s name and nothing else.'}
          checked={value.customer_details !== 'name_only'}
          onChange={() => {}}
          testId="visibility-details-row"
          control={sentence('visibility-details', 'Customer details agents see', value.customer_details, CUSTOMER_DETAILS_OPTIONS,
            (v) => set({ customer_details: v as AgentVisibilityForm['customer_details'] }))}
        />
        {error('customer_details')}

        <SwitchRow
          label="Call history with this customer"
          hint={value.call_history === 'off'
            ? 'Agents do not see earlier calls.'
            : 'Each earlier call shows its date and time, its type, what happened and who called.'}
          checked={value.call_history !== 'off'}
          onChange={() => {}}
          testId="visibility-history-row"
          control={sentence('visibility-history', 'Call history agents see', value.call_history, CALL_HISTORY_OPTIONS,
            (v) => set({ call_history: v as AgentVisibilityForm['call_history'] }))}
        />
        {error('call_history')}

        <SwitchRow
          label="Past outcomes and notes"
          hint={value.past_outcomes
            ? 'Agents see what other agents chose and wrote on earlier calls.'
            : 'Agents see only their own outcomes and notes. Other agents’ calls show only whether the customer picked up.'}
          checked={value.past_outcomes}
          onChange={(on) => set({ past_outcomes: on })}
          disabled={readOnly}
          testId="visibility-outcomes-row"
        />
        {error('past_outcomes')}

        <SwitchRow
          label="Play recordings"
          hint={recordingNote ?? (value.recordings === 'off'
            ? 'Agents cannot play recordings.'
            : value.recordings === 'own'
              ? 'Agents can play the recordings of calls they took themselves.'
              : 'Agents on this campaign can play every recorded call of this campaign. Each play is logged.')}
          checked={value.recordings !== 'off'}
          onChange={() => {}}
          testId="visibility-recordings-row"
          control={sentence('visibility-recordings', 'Recordings agents can play', value.recordings, RECORDING_OPTIONS,
            (v) => set({ recordings: v as AgentVisibilityForm['recordings'] }))}
        />
        {error('recordings')}

        <SwitchRow
          label="Filter My customers by outcome"
          hint={value.outcome_filter
            ? !value.past_outcomes
              ? 'Agents see this filter only while “Past outcomes and notes” is on: a customer’s latest outcome may be another agent’s.'
              : filterHint && !fieldErrors[FILTER_FIELD]
                ? filterHint
                : 'Agents can show only their customers whose latest outcome is one of these.'
            : 'Agents cannot filter their customers by outcome.'}
          checked={value.outcome_filter}
          onChange={(on) => set({ outcome_filter: on })}
          disabled={readOnly}
          testId="visibility-filter-row"
        />
        {value.outcome_filter ? (
          outcomes.length === 0 ? (
            <p className={styles.hint} data-testid="visibility-filter-empty">This campaign has no outcomes yet.</p>
          ) : (
            <PillGroup
              multiple
              legend="Outcomes agents can filter by"
              size="sm"
              value={value.outcome_filter_codes.filter((code) => outcomes.some((o) => o.code === code))}
              options={outcomes.map((o) => ({ value: o.code, label: o.label || o.code }))}
              onChange={(codes) => set({ outcome_filter_codes: codes })}
              disabled={readOnly}
              testId="visibility-filter-codes"
            />
          )
        ) : null}
        {error('outcome_filter_codes')}

        <SwitchRow
          label="“Search a number”"
          hint={value.number_search === 'off'
            ? 'Agents cannot find this campaign’s customers or calls by their number.'
            : value.number_search === 'campaign'
              ? 'Only agents on this campaign can find its customers and calls by their number.'
              : 'Anyone in the account can find this campaign’s customers and calls by their number.'}
          checked={value.number_search !== 'off'}
          onChange={() => {}}
          testId="visibility-search-row"
          control={sentence('visibility-search', 'Who agents can find with Search a number', value.number_search, NUMBER_SEARCH_OPTIONS,
            (v) => set({ number_search: v as AgentVisibilityForm['number_search'] }))}
        />
        {error('number_search')}
      </div>
    </SetupCard>
  );
}
