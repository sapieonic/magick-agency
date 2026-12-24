import { AGENCY_AUTOMATION_FREQUENCY_MODES, type AgencyAutomationFrequencyMode, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { FREQUENCY_CHOICES, withFrequencyMode } from '../../../utils/integrations/automationDetails';
import type { useRuleFieldErrors } from './RuleEditorShell';
import { NumberField } from './NumberField';
import styles from './AutomationRules.module.css';

/**
 * "How often" (`docs/integrations.md` MV162): how many times the rule may run for one contact. A rule
 * saved before the choice existed reads "Every call", and is written only once it is changed.
 */
export function HowOftenField({ rule, onChange, index, idBase, fields }: {
  rule: AgencyAutomationRule;
  onChange: (rule: AgencyAutomationRule) => void;
  index: number;
  idBase: string;
  fields: Pick<ReturnType<typeof useRuleFieldErrors>, 'keys' | 'errors' | 'invalid'>;
}) {
  const { keys, errors, invalid } = fields;
  const { frequency } = rule;
  const id = `${idBase}-often`;
  const isMode = (value: string): value is AgencyAutomationFrequencyMode => (AGENCY_AUTOMATION_FREQUENCY_MODES as readonly string[]).includes(value);
  return (
    <div className={styles.block}>
      <div className={styles.row}>
        <div className={styles.field}>
          <label htmlFor={id}>How often</label>
          <select
            id={id}
            value={frequency?.mode ?? 'every_call'}
            onChange={(e) => { if (isMode(e.target.value)) onChange(withFrequencyMode(rule, e.target.value)); }}
            aria-invalid={frequency?.mode === 'once_in_hours' ? undefined : invalid(keys.frequency)}
            aria-describedby={errors.describedBy(keys.frequency)}
            data-testid={`rule-often-${index}`}
          >
            {FREQUENCY_CHOICES.map((choice) => <option key={choice.mode} value={choice.mode}>{choice.label}</option>)}
          </select>
        </div>
        {frequency?.mode === 'once_in_hours' ? (
          <div className={styles.field}>
            <label htmlFor={`${id}-hours`}>Hours between two runs for one contact</label>
            <NumberField
              id={`${id}-hours`}
              value={frequency.hours > 0 ? frequency.hours : undefined}
              // 0 hours is what a box with no number in it is kept as: its finding asks for one.
              onChange={(hours) => onChange({ ...rule, frequency: { mode: 'once_in_hours', hours: hours ?? 0 } })}
              invalid={invalid(keys.frequency)}
              describedBy={errors.describedBy(keys.frequency)}
              testId={`rule-often-hours-${index}`}
            />
          </div>
        ) : null}
      </div>
      {errors.render(keys.frequency)}
    </div>
  );
}
