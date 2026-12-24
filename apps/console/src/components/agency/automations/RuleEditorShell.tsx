import { useEffect, useMemo, type ReactNode, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { useConfigFieldErrors } from '../../../pages/campaigns/agency/configFieldErrors';
import { ruleFieldKeys, ruleFieldMessages } from '../../../utils/integrations/automationRuleForm';
import styles from './AutomationRules.module.css';

/**
 * The parts both rule editors share (the WhatsApp message's and the automation's, MV85–MV92,
 * MV140–MV146): one rule's findings by its fields, the first control's focus as it opens, the
 * frame (the legend, the rule's own findings, on/off and its name, the conditions kept, Remove) and
 * a read's loading line or refusal. Each editor keeps its own controls between them.
 */

type FieldErrors = ReturnType<typeof useConfigFieldErrors>;

/**
 * One rule's findings (MV92): the form's own (`live`, said quietly) and the server's refusal of the
 * last save (`server`, announced, and winning), keyed to the rule's fields at `index` and its
 * variables' names; `invalid` marks a control with a finding.
 */
export function useRuleFieldErrors(
  live: Readonly<Record<string, string>>,
  server: Readonly<Record<string, string>>,
  index: number,
  variableKeys: readonly string[],
  shown: { conditions?: number; frequency?: boolean } = {},
): { keys: ReturnType<typeof ruleFieldKeys>; merged: Record<string, string>; errors: FieldErrors; invalid: (field: string) => true | undefined } {
  const keys = ruleFieldKeys(index);
  const names = `${shown.conditions ?? 0}\u0000${shown.frequency ?? false}\u0000${variableKeys.join('\u0000')}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const merged = useMemo(() => ruleFieldMessages({ ...live, ...server }, index, variableKeys, shown), [live, server, index, names]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fromServer = useMemo(() => ruleFieldMessages(server, index, variableKeys, shown), [server, index, names]);
  const quiet = useMemo(() => new Set(Object.keys(merged).filter((f) => !(f in fromServer))), [merged, fromServer]);
  const errors = useConfigFieldErrors(merged, quiet);
  const invalid = (field: string) => (errors.message(field) !== null ? true : undefined);
  return { keys, merged, errors, invalid };
}

/**
 * Focus on `ref` once, as the editor opens, when asked (a rule just added); then the owner is told,
 * so an editor opened again later does not take it.
 */
export function useAutoFocusOnce(ref: RefObject<HTMLElement | null>, autoFocus: boolean, onAutoFocused?: () => void): void {
  useEffect(() => {
    if (!autoFocus) return;
    ref.current?.focus();
    onAutoFocused?.();
    // Once, as it opens: a new `onAutoFocused` each render asks nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);
}

/** A read's loading line, or its refusal in the server's words with Try again. */
export function ReadState({ read, loading, what }: {
  read: { status: string; message: string | null; retry: () => void } | undefined;
  loading: string;
  what: string;
}) {
  if (!read) return null;
  if (read.status === 'loading') return <p className={styles.status} role="status">{loading}</p>;
  if (read.status === 'error') return <ErrorAlert message={`Could not load ${what}. ${read.message ?? ''}`.trim()} onRetry={read.retry} />;
  return null;
}

/**
 * One rule's frame: the fieldset and its legend, the rule's and its trigger's findings, on/off
 * (`enabledLabel`) and the name in the Automations log, the editor's own controls (`children`),
 * the conditions it keeps (set outside this screen), and Remove (`removeLabel`). An "After each
 * call" rule (`ownRow`) has its on/off on its row and its conditions among its own controls (MV176).
 */
export function RuleEditorShell({
  rule, index, idBase, legend, testId, enabledLabel, removeLabel, merged, errors, keys, invalid, onChange, onRemove, children, ownRow = false,
}: {
  rule: AgencyAutomationRule;
  index: number;
  idBase: string;
  legend: string;
  testId: string;
  enabledLabel: string;
  removeLabel: string;
  merged: Readonly<Record<string, string>>;
  errors: FieldErrors;
  keys: ReturnType<typeof ruleFieldKeys>;
  invalid: (field: string) => true | undefined;
  onChange: (rule: AgencyAutomationRule) => void;
  onRemove: () => void;
  children: ReactNode;
  ownRow?: boolean;
}) {
  const conditions = ownRow ? 0 : rule.conditions?.length ?? 0;
  return (
    <fieldset className={styles.rule} data-invalid={Object.keys(merged).length > 0 || undefined} data-testid={testId}>
      <legend className={styles.legend}>{legend}</legend>
      {errors.render(keys.rule)}
      {errors.render(keys.trigger)}
      <div className={styles.row}>
        {ownRow ? null : (
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={rule.enabled}
              onChange={(e) => onChange({ ...rule, enabled: e.target.checked })}
              aria-describedby={errors.describedBy(keys.enabled)}
              data-testid={`rule-enabled-${index}`}
            />
            {enabledLabel}
          </label>
        )}
        <div className={styles.field}>
          <label htmlFor={`${idBase}-name`}>Name in the Automations log</label>
          <input
            id={`${idBase}-name`}
            type="text"
            value={rule.name ?? ''}
            maxLength={AGENCY_AUTOMATION_LIMITS.rule_name_chars}
            onChange={(e) => {
              const name = e.target.value;
              // An empty name is left out (the server refuses an empty one): the log then shows the id.
              const { name: _name, ...rest } = rule;
              void _name;
              onChange(name.trim() === '' ? rest : { ...rule, name });
            }}
            aria-invalid={invalid(keys.name)}
            aria-describedby={errors.describedBy(keys.name)}
            data-testid={`rule-name-${index}`}
          />
          {errors.render(keys.name)}
        </div>
      </div>
      {errors.render(keys.enabled)}
      {children}
      {conditions > 0 ? (
        <p className={styles.note} data-testid={`rule-conditions-${index}`}>
          This rule also has {conditions === 1 ? 'a condition' : `${conditions} conditions`} set outside this screen. {conditions === 1 ? 'It is' : 'They are'} kept as {conditions === 1 ? 'it is' : 'they are'}.
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" className="btn-danger" onClick={onRemove} data-testid={`rule-remove-${index}`}>
          <Trash2 size={14} aria-hidden="true" /> {removeLabel}
        </button>
      </div>
    </fieldset>
  );
}
