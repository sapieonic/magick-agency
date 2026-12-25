import type { AgencyAutomationVariableSource } from '@magick-agency/contracts/agency';
import type { AgencyAutomationSummaryLine } from '../../../types/integrations';
import { missingColumnWarning, type DetailRows } from '../../../utils/integrations/automationDetails';
import type { useRuleFieldErrors } from './RuleEditorShell';
import { ColumnField } from './ColumnField';
import styles from './AutomationRules.module.css';

/**
 * "This campaign’s details" (`docs/integrations.md` MV166, MV178): one row for each detail Agency
 * cannot fill by itself, with the column of the customer's row that holds it, and one line naming
 * those it fills from the call. A row with no column says what is not sent until one is picked, and
 * holds nothing.
 */
export function AutomationDetailsEditor({ rows, notes, lines, strict, columns, onPick, index, idBase, fields }: {
  rows: DetailRows;
  /** What some of the rule's calls never have, a line each (MV183). */
  notes: readonly string[];
  /** "What it does", to say which message a detail is for. */
  lines: readonly AgencyAutomationSummaryLine[];
  /** A step with an empty detail is not sent (an automation made for Agency). */
  strict: boolean;
  columns: readonly string[] | null;
  /** The column picked for a detail; null takes it away. */
  onPick: (name: string, source: AgencyAutomationVariableSource | null) => void;
  index: number;
  idBase: string;
  fields: Pick<ReturnType<typeof useRuleFieldErrors>, 'keys' | 'errors' | 'invalid'>;
}) {
  const headingId = `${idBase}-details`;
  const { keys, errors, invalid } = fields;
  return (
    <div className={styles.block} role="group" aria-labelledby={headingId} data-testid={`rule-details-${index}`}>
      <p className={styles.blockTitle} id={headingId}>This campaign’s details</p>
      {rows.columns.length > 0 ? (
        <ul className={styles.vars}>
          {rows.columns.map(({ input, source, suggestion }) => {
            const { name } = input;
            const field = keys.variable(name);
            const controlId = `${idBase}-detail-${name}`;
            const warnId = `${controlId}-warn`;
            const chosen = source?.source === 'contact_field' ? source.field : '';
            const missing = chosen.trim() === '';
            const describedBy = [errors.describedBy(field), missing ? warnId : null].filter(Boolean).join(' ') || undefined;
            return (
              <li key={name} className={styles.varRow} data-testid={`rule-detail-${index}-${name}`}>
                <label className={styles.varLabel} htmlFor={controlId}>{input.label}</label>
                <ColumnField
                  id={controlId}
                  value={chosen}
                  columns={columns}
                  onChange={(column) => onPick(name, column.trim() === '' ? null : { source: 'contact_field', field: column })}
                  invalid={invalid(field)}
                  describedBy={describedBy}
                  testId={`rule-detail-column-${index}-${name}`}
                />
                {missing ? <p className={styles.note} id={warnId}>{missingColumnWarning(input, lines, strict)}</p> : null}
                {missing && suggestion !== null ? (
                  <div className={styles.actions}>
                    <button type="button" className="btn-secondary" onClick={() => onPick(name, { source: 'contact_field', field: suggestion })}>
                      Use the column ‘{suggestion}’
                    </button>
                  </div>
                ) : null}
                {errors.render(field)}
              </li>
            );
          })}
        </ul>
      ) : null}
      {rows.auto.length > 0 ? (
        <p className={styles.note} data-testid={`rule-details-auto-${index}`}>
          Agency fills in from the call: {rows.auto.map((input) => input.label).join(', ')}.
        </p>
      ) : null}
      {notes.map((note) => <p key={note} className={styles.note} data-testid={`rule-details-sometimes-${index}`}>{note}</p>)}
      {rows.columns.length === 0 && rows.auto.length === 0 ? (
        <p className={styles.note}>This automation needs nothing from this campaign.</p>
      ) : null}
    </div>
  );
}
