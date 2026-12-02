import { useEffect, useId, useRef, useState } from 'react';
import { compareMetricId, type AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import { COMPARE_OUTCOME_LABEL_MAX, COMPARE_OUTCOME_SET_MAX_CODES } from '@magick-agency/contracts/api/agency/compare';
import type { AgencyCoachingResultRef } from '@magick-agency/contracts/api/agency/coaching';
import { buildOutcomeSet, toggleCode } from '../../../utils/agency/compare/compareMetrics';
import { STATES, resultWords } from '../../../utils/coaching/copy';
import { asCoachingResult } from '../../../utils/coaching/coachingUrl';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * The Result menu (`docs/talking-style.md` §8.3 Region B, TS6, D4): Promises made (when the
 * campaign records promises), Success, or "An outcome set…" (higher is better, CP17). There is no
 * default: until one is chosen the menu says "Choose the result to compare on" and is marked, and
 * the page shows nothing that needs a result. With `prompt` it takes focus, so a supervisor who
 * lands on the page is put straight on it.
 */
export interface CoachingResultPickerProps {
  value: AgencyCoachingResultRef | null;
  recordsPromises: boolean;
  codes: readonly AgencyCompareOutcomeCode[];
  onChange: (ref: AgencyCoachingResultRef) => void;
  /** Focus the menu (no result chosen yet, §8.5). */
  prompt: boolean;
}

const SET = '__set__';

export function CoachingResultPicker({ value, recordsPromises, codes, onChange, prompt }: CoachingResultPickerProps) {
  const id = useId();
  const selectRef = useRef<HTMLSelectElement>(null);
  const [building, setBuilding] = useState(false);
  useEffect(() => {
    if (prompt) selectRef.current?.focus();
  }, [prompt]);

  const current = value ? compareMetricId(value) : '';
  const options: Array<{ id: string; label: string }> = [];
  if (recordsPromises) options.push({ id: 'promises_rate', label: resultWords({ kind: 'builtin', key: 'promises_rate' }).menu });
  options.push({ id: 'success_rate', label: resultWords({ kind: 'builtin', key: 'success_rate' }).menu });
  if (value && value.kind === 'outcomes') options.push({ id: current, label: resultWords(value).menu });
  // A result the URL holds that this campaign does not offer (Promises made on a catalog that records
  // none): shown as held but not offered, so the menu does not pretend another result is chosen, and
  // choosing that other result is a change. The page says why (and the server refuses it).
  const unoffered = value !== null && !options.some((o) => o.id === current);

  return (
    <>
      <div className={compareStyles.field}>
        <label className={compareStyles.fieldLabel} htmlFor={id}>
          Result
        </label>
        <select
          ref={selectRef}
          id={id}
          className={styles.resultSelect}
          data-unchosen={value === null || unoffered || undefined}
          value={building ? SET : current}
          onChange={(e) => {
            const v = e.target.value;
            if (v === SET) {
              setBuilding(true);
              return;
            }
            setBuilding(false);
            if (v === 'promises_rate' || v === 'success_rate') onChange({ kind: 'builtin', key: v });
          }}
          data-testid="coaching-result"
        >
          {value === null && !building ? <option value="">{STATES.chooseResult}</option> : null}
          {value !== null && unoffered && !building ? (
            <option value={current} disabled>
              {resultWords(value).menu}
            </option>
          ) : null}
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
          <option value={SET}>{STATES.outcomeSet}</option>
        </select>
      </div>
      {building ? (
        <OutcomeSetBuilder
          codes={codes}
          onUse={(ref) => {
            setBuilding(false);
            onChange(ref);
          }}
          onCancel={() => setBuilding(false)}
        />
      ) : null}
    </>
  );
}

function OutcomeSetBuilder({
  codes,
  onUse,
  onCancel,
}: {
  codes: readonly AgencyCompareOutcomeCode[];
  onUse: (ref: AgencyCoachingResultRef) => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [name, setName] = useState('');
  const nameId = useId();
  const tooLong = name.trim().length > COMPARE_OUTCOME_LABEL_MAX;
  const ref = chosen.length > 0 ? asCoachingResult(buildOutcomeSet(chosen, 'higher', name, codes)) : null;
  return (
    <div className={`${compareStyles.card} ${styles.outcomeBuilder}`} role="group" aria-label={STATES.outcomeSetTitle} data-testid="coaching-outcome-set">
      <strong>{STATES.outcomeSetTitle}</strong>
      <p className={compareStyles.hint}>{STATES.outcomeSetHint}</p>
      <fieldset className={styles.codeList}>
        <legend className="sr-only">Outcomes</legend>
        {codes.map((c) => {
          const on = chosen.includes(c.code);
          const full = !on && chosen.length >= COMPARE_OUTCOME_SET_MAX_CODES;
          return (
            <label key={c.code}>
              <input type="checkbox" checked={on} disabled={full} onChange={() => setChosen((prev) => toggleCode(prev, c.code))} />
              {c.label}
            </label>
          );
        })}
      </fieldset>
      <div className={compareStyles.field}>
        <label className={compareStyles.fieldLabel} htmlFor={nameId}>
          {STATES.outcomeSetName}
        </label>
        <input id={nameId} value={name} onChange={(e) => setName(e.target.value)} maxLength={COMPARE_OUTCOME_LABEL_MAX + 20} />
      </div>
      {chosen.length === 0 ? <p className={compareStyles.hint}>{STATES.noOutcomes}</p> : null}
      {tooLong ? <p className={compareStyles.inlineError}>{`Keep the name to ${COMPARE_OUTCOME_LABEL_MAX} characters.`}</p> : null}
      <div className={styles.pickFoot}>
        <button type="button" className="btn-primary" disabled={!ref || tooLong} onClick={() => ref && onUse(ref)} data-testid="coaching-outcome-set-use">
          {STATES.outcomeSetUse}
        </button>
        <button type="button" className="btn-secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
