import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  AGENCY_AUTOMATION_CONDITION_FACTS,
  AGENCY_AUTOMATION_LIMITS,
  type AgencyAutomationCondition,
  type AgencyAutomationConditionFact,
  type AgencyAutomationConditionOp,
} from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import {
  areSpokenToConditions,
  CONDITION_FACT_LABELS,
  conditionOps,
  conditionProblem,
  conditionWords,
  isEditableCondition,
  newCondition,
  outcomeChoices,
  withConditionOp,
  withConditionValue,
} from '../../../utils/integrations/automationConditions';
import type { useRuleFieldErrors } from './RuleEditorShell';
import { ColumnField } from './ColumnField';
import { NumberField } from './NumberField';
import styles from './AutomationRules.module.css';

type Fields = Pick<ReturnType<typeof useRuleFieldErrors>, 'keys' | 'errors' | 'invalid'>;

const CALL_FACTS = Object.keys(CONDITION_FACT_LABELS).filter(
  (fact): fact is AgencyAutomationConditionFact => fact !== 'contact_field' && (AGENCY_AUTOMATION_CONDITION_FACTS as readonly string[]).includes(fact),
);
/** A column's value in the "what" list; the rest of the value is the column's name. */
const COLUMN = 'column:';

/**
 * "Only if" (`docs/integrations.md` MV161, MV177): what must hold of the call, a line each, all of
 * them together: the outcome, the try number, the talk time, a promised amount, a call-back booked,
 * or any column of the customer's row. No line at all: every finished call.
 */
export function RuleConditionsEditor({ conditions, onChange, dispositions, columns, index, idBase, fields }: {
  conditions: readonly AgencyAutomationCondition[];
  /** Undefined when the last one is removed. */
  onChange: (next: AgencyAutomationCondition[] | undefined) => void;
  dispositions: readonly AgencyDispositionEntry[];
  columns: readonly string[] | null;
  index: number;
  idBase: string;
  fields: Fields;
}) {
  const headingId = `${idBase}-only-if`;
  const listRef = useRef<HTMLUListElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  /** The line to focus once it is on screen (one added, or the one after a line removed); 'add': the button. */
  const [focus, setFocus] = useState<number | 'add' | null>(null);
  useEffect(() => {
    if (focus === null) return;
    setFocus(null);
    if (focus === 'add') addRef.current?.focus();
    else listRef.current?.children[focus]?.querySelector<HTMLElement>('select, input, button')?.focus();
  }, [focus]);
  const full = conditions.length >= AGENCY_AUTOMATION_LIMITS.conditions_per_rule;
  return (
    <div className={styles.block} role="group" aria-labelledby={headingId} data-testid={`rule-conditions-editor-${index}`}>
      <p className={styles.blockTitle} id={headingId}>Only if</p>
      {conditions.length === 0 ? (
        <p className={styles.note}>Nothing is checked, so it runs after every finished call.</p>
      ) : (
        <>
          {areSpokenToConditions(conditions, dispositions) ? (
            <p className={styles.note} data-testid={`rule-conditions-start-${index}`}>
              For calls where someone was spoken to. Change or remove these if you want other calls.
            </p>
          ) : null}
          <ul className={styles.vars} ref={listRef}>
            {conditions.map((condition, i) => (
              <ConditionLine
                // By place: a line has no id of its own, and two may say the same thing.
                key={i}
                condition={condition}
                line={i}
                dispositions={dispositions}
                columns={columns}
                index={index}
                fields={fields}
                onChange={(next) => onChange(conditions.map((c, at) => (at === i ? next : c)))}
                onRemove={() => {
                  const left = conditions.filter((_, at) => at !== i);
                  setFocus(left.length === 0 ? 'add' : Math.min(i, left.length - 1));
                  onChange(left.length === 0 ? undefined : left);
                }}
              />
            ))}
          </ul>
        </>
      )}
      {conditions.length > 1 ? <p className={styles.note}>All of these must be true.</p> : null}
      <button
        type="button"
        ref={addRef}
        className={styles.addBtn}
        disabled={full}
        onClick={() => {
          setFocus(conditions.length);
          onChange([...conditions, newCondition('outcome_code')]);
        }}
        data-testid={`rule-condition-add-${index}`}
      >
        <Plus size={14} aria-hidden="true" /> {conditions.length === 0 ? 'Add a condition' : 'Add another'}
      </button>
    </div>
  );
}

function ConditionLine({ condition, line, dispositions, columns, index, fields, onChange, onRemove }: {
  condition: AgencyAutomationCondition;
  line: number;
  dispositions: readonly AgencyDispositionEntry[];
  columns: readonly string[] | null;
  index: number;
  fields: Fields;
  onChange: (next: AgencyAutomationCondition) => void;
  onRemove: () => void;
}) {
  const { keys, errors, invalid } = fields;
  const field = keys.condition(line);
  const at = `${index}-${line}`;
  const words = conditionWords(condition, dispositions);
  const describedBy = errors.describedBy(field);
  const wrong = invalid(field);
  const onField = conditionProblem(condition)?.on === 'field';
  const remove = (
    <button type="button" className="btn-secondary" aria-label={`Remove the condition: ${words}`} onClick={onRemove} data-testid={`rule-condition-remove-${at}`}>
      <Trash2 size={14} aria-hidden="true" /> Remove
    </button>
  );
  if (!isEditableCondition(condition)) {
    return (
      <li className={styles.varRow} data-testid={`rule-condition-${at}`}>
        <span>{words}</span>
        <p className={styles.note}>This was set outside this screen, and is kept as it is.</p>
        {errors.render(field)}
        <div className={styles.actions}>{remove}</div>
      </li>
    );
  }
  const column = condition.fact === 'contact_field' ? condition.field ?? '' : null;
  const listed = columns ?? [];
  const columnOptions = column && !listed.includes(column) ? [...listed, column] : listed;
  // With no columns known (a template, a new campaign with no file yet) the column is typed.
  const typed = column !== null && listed.length === 0;
  return (
    <li className={styles.varRow} data-testid={`rule-condition-${at}`}>
      <div className={styles.row}>
        <div className={styles.field}>
          <select
            aria-label={`Condition ${line + 1}: what to check`}
            value={column === null ? condition.fact : typed ? 'contact_field' : `${COLUMN}${column}`}
            onChange={(e) => {
              const next = e.target.value;
              if (next.startsWith(COLUMN)) {
                const name = next.slice(COLUMN.length);
                onChange(column === null ? newCondition('contact_field', name) : { ...condition, field: name });
              } else onChange(newCondition(next as AgencyAutomationConditionFact));
            }}
            aria-invalid={onField && !typed ? wrong : undefined}
            aria-describedby={onField && !typed ? describedBy : undefined}
            data-testid={`rule-condition-fact-${at}`}
          >
            {CALL_FACTS.map((fact) => <option key={fact} value={fact}>{CONDITION_FACT_LABELS[fact]}</option>)}
            {listed.length === 0 ? <option value="contact_field">{CONDITION_FACT_LABELS.contact_field}</option> : (
              <optgroup label="A column of the customer’s row">
                {column === '' ? <option value={COLUMN}>Choose a column</option> : null}
                {columnOptions.map((c) => <option key={c} value={`${COLUMN}${c}`}>{c}</option>)}
              </optgroup>
            )}
          </select>
        </div>
        {typed ? (
          <div className={styles.field}>
            <ColumnField
              id={`${keys.rule}-condition-${line}-column`}
              label={`Condition ${line + 1}: the column`}
              value={column}
              columns={null}
              onChange={(name) => onChange({ ...condition, field: name })}
              invalid={onField ? wrong : undefined}
              describedBy={onField ? describedBy : undefined}
              testId={`rule-condition-column-${at}`}
            />
          </div>
        ) : null}
        <div className={styles.field}>
          <select
            aria-label={`Condition ${line + 1}: how it compares`}
            value={condition.op}
            onChange={(e) => onChange(withConditionOp(condition, e.target.value as AgencyAutomationConditionOp))}
            data-testid={`rule-condition-op-${at}`}
          >
            {conditionOps(condition.fact).map(({ op, label }) => <option key={op} value={op}>{label}</option>)}
          </select>
        </div>
        {condition.op === 'exists' ? null : (
          <div className={styles.field}>
            <ConditionValue
              condition={condition} label={`Condition ${line + 1}: the value`} dispositions={dispositions} onChange={onChange}
              invalid={onField ? undefined : wrong} describedBy={onField ? undefined : describedBy} testId={`rule-condition-value-${at}`}
            />
          </div>
        )}
        {remove}
      </div>
      {errors.render(field)}
    </li>
  );
}

/** The control for what a condition compares with, by what it is about. */
function ConditionValue({ condition, label, dispositions, onChange, invalid, describedBy, testId }: {
  condition: AgencyAutomationCondition;
  label: string;
  dispositions: readonly AgencyDispositionEntry[];
  onChange: (next: AgencyAutomationCondition) => void;
  invalid: true | undefined;
  describedBy: string | undefined;
  testId: string;
}) {
  const { fact, op, value } = condition;
  const set = (next: AgencyAutomationCondition['value']) => onChange(withConditionValue(condition, next));
  const common = { 'aria-invalid': invalid, 'aria-describedby': describedBy };
  if (fact === 'callback_booked') {
    return (
      <select aria-label={label} value={value === 'no' ? 'no' : 'yes'} onChange={(e) => set(e.target.value)} data-testid={testId} {...common}>
        <option value="yes">Yes</option>
        <option value="no">No</option>
      </select>
    );
  }
  if (fact === 'outcome_code') {
    const { buttons, others } = outcomeChoices(dispositions);
    const known = [...buttons, ...others];
    if (op === 'in') {
      const picked = Array.isArray(value) ? value.map(String) : [];
      const gone = picked.filter((code) => !known.some((c) => c.code === code)).map((code) => ({ code, label: `${code} (no button has it)` }));
      return (
        <fieldset className={styles.ticks} data-testid={testId} aria-describedby={describedBy}>
          <legend className="sr-only">{label}</legend>
          {[...known, ...gone].map((c) => (
            <label key={c.code} className={styles.check}>
              <input
                type="checkbox"
                checked={picked.includes(c.code)}
                onChange={(e) => {
                  const next = e.target.checked ? [...picked, c.code] : picked.filter((code) => code !== c.code);
                  set(next.length === 0 ? undefined : next);
                }}
              />
              {c.label}
            </label>
          ))}
        </fieldset>
      );
    }
    const code = typeof value === 'string' ? value : '';
    return (
      <select aria-label={label} value={code} onChange={(e) => set(e.target.value === '' ? undefined : e.target.value)} data-testid={testId} {...common}>
        <option value="">Choose an outcome</option>
        {buttons.length > 0 ? (
          <optgroup label="This campaign’s buttons">
            {buttons.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
          </optgroup>
        ) : null}
        <optgroup label="Calls with no button picked">
          {others.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
        </optgroup>
        {code !== '' && !known.some((c) => c.code === code) ? <option value={code}>{`${code} (no button has it)`}</option> : null}
      </select>
    );
  }
  if (fact !== 'contact_field') {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined;
    const box = <NumberField label={label} value={number} decimals={fact === 'promise_amount'} onChange={set} invalid={invalid} describedBy={describedBy} testId={testId} />;
    return fact === 'talk_seconds' ? <span className={styles.unit}>{box} seconds</span> : box;
  }
  return (
    <input
      type="text"
      aria-label={label}
      value={value === undefined || Array.isArray(value) ? '' : String(value)}
      maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
      onChange={(e) => set(e.target.value === '' ? undefined : e.target.value)}
      data-testid={testId}
      {...common}
    />
  );
}
