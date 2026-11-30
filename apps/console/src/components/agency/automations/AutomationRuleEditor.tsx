import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule, type AgencyAutomationVariableSource } from '@magick-agency/contracts/agency';
import type { AgencyIntegrationAutomation } from '../../../types/integrations';
import { getIntegrationAutomation, integrationReadMessage } from '../../../api/integrations';
import { useTenant } from '../../../contexts/TenantContext';
import { errorCode } from '../../../utils/agencyErrors';
import {
  automationAction,
  automationVariableNameProblem,
  catalogueFor,
  choiceOf,
  isCampaignTriggerKind,
  RULE_COPY,
  sourceOfChoice,
  UNMAPPED,
  UNSELECTABLE_SHORT,
  UNSELECTABLE_WORDS,
  withAutomation,
  withAutomationAction,
  withoutVariable,
} from '../../../utils/integrations/automationRuleForm';
import { useAutomationEditorContext } from './AutomationEditorContext';
import { ReadState, RuleEditorShell, useAutoFocusOnce, useRuleFieldErrors } from './RuleEditorShell';
import styles from './AutomationRules.module.css';

export interface AutomationRuleEditorProps {
  rule: AgencyAutomationRule;
  /** Its place in the campaign's list: every refusal key names it (MV92). */
  index: number;
  /**
   * What it follows, in words, as the legend says it: "after Will pay", "when the campaign is
   * paused".
   */
  what: string;
  onChange: (rule: AgencyAutomationRule) => void;
  onRemove: () => void;
  /** The form's own findings, by body path: said quietly. */
  live: Readonly<Record<string, string>>;
  /** The server's refusal of the last save, by body path: announced, and wins. */
  server: Readonly<Record<string, string>>;
  /** Put focus on the first control as it opens (a rule just added). */
  autoFocus?: boolean;
  onAutoFocused?: () => void;
}

/** One automation a rule names, read alone when the cut list does not show it (MV140). */
function useAutomationLookup(id: string, wanted: boolean): { automation: AgencyIntegrationAutomation | null; missing: boolean; message: string | null } {
  const { tenantId, accountId } = useTenant();
  const [state, setState] = useState<{ id: string; automation: AgencyIntegrationAutomation | null; missing: boolean; message: string | null } | null>(null);
  useEffect(() => {
    if (!wanted || id === '') return;
    let live = true;
    getIntegrationAutomation(id, tenantId ?? undefined, accountId ?? undefined)
      .then((res) => { if (live) setState({ id, automation: res.automation, missing: false, message: null }); })
      .catch((err: unknown) => {
        if (!live) return;
        setState({ id, automation: null, missing: errorCode(err) === 'integration_automation_not_found', message: integrationReadMessage(err) });
      });
    return () => { live = false; };
  }, [id, wanted, tenantId, accountId]);
  if (!wanted || state === null || state.id !== id) return { automation: null, missing: false, message: null };
  return state;
}

/**
 * "Then run automation" (`docs/integrations.md` MV140–MV145): the MagickVoice automation a rule
 * starts, picked from the linked account's list (only an `active` one offered; a paused, draft or
 * other one greyed with why), and the values it is given, each a name (the automation's declared
 * names offered, else typed: `[A-Za-z0-9_]`, at most 64, at most 20) and where its value comes from
 * (the server's catalogue for the rule's trigger, MV64, MV65: on a campaign's own change only its
 * name, what it did and why it paused; or fixed text). Writes the existing model (MV26); the rule's
 * id, name, trigger and any conditions are kept on every edit (MV88). Native, labelled controls, each
 * finding tied to its control.
 */
export function AutomationRuleEditor({ rule, index, what, onChange, onRemove, live, server, autoFocus = false, onAutoFocused }: AutomationRuleEditorProps) {
  const ctx = useAutomationEditorContext();
  useEffect(() => { ctx?.loadAutomations(); }, [ctx]);
  const idBase = useId();
  const firstRef = useRef<HTMLSelectElement>(null);
  useAutoFocusOnce(firstRef, autoFocus, onAutoFocused);
  const [literalRows, setLiteralRows] = useState<ReadonlySet<string>>(new Set());
  const [newName, setNewName] = useState('');
  /** After a value's Remove: the next row's source, else the new name's field, takes focus. */
  const [focusAfterRemove, setFocusAfterRemove] = useState<{ next: string | null } | null>(null);
  const [nameTried, setNameTried] = useState(false);

  const action = automationAction(rule);
  const read = ctx?.automations;
  const list = read?.data?.automations ?? [];
  const catalogue = read?.data?.variables ?? [];
  const listed = list.find((a) => a.id === action.automation_id);
  const lookup = useAutomationLookup(action.automation_id, read?.status === 'ready' && read.truncated && !listed);
  const current = listed ?? lookup.automation ?? undefined;
  const trigger = rule.trigger.kind;
  const campaignTrigger = isCampaignTriggerKind(trigger);
  const offered = catalogueFor(catalogue, trigger);
  const variableKeys = Object.keys(action.variables);

  const { keys, merged, errors, invalid } = useRuleFieldErrors(live, server, index, variableKeys);

  const set = (next: AgencyAutomationRule) => onChange(next);
  const setVariable = (key: string, source: AgencyAutomationVariableSource) =>
    set(withAutomationAction(rule, { variables: { ...action.variables, [key]: source } }));

  // ── The automation ─────────────────────────────────────────────────────────
  const automationId = `${idBase}-automation`;
  const whyId = `${automationId}-why`;
  const notFound = action.automation_id !== '' && !current && read?.status === 'ready' && (!read.truncated || lookup.missing);
  const listens = current?.event_names ?? null;
  const notListening = current !== undefined && listens !== null && listens.length > 0 && !listens.includes(trigger);
  const missingId = `${automationId}-missing`;
  const eventsId = `${automationId}-events`;
  const lookupId = `${automationId}-lookup`;
  const lookupNote = lookup.message && !lookup.missing ? lookup.message : null;
  const pickerDescribedBy = [
    errors.describedBy(keys.automation),
    current && !current.selectable ? whyId : null,
    notFound ? missingId : null,
    notListening ? eventsId : null,
    lookupNote ? lookupId : null,
  ].filter(Boolean).join(' ') || undefined;
  const automationField = (
    <div className={styles.field}>
      <label htmlFor={automationId}>MagickVoice automation to start</label>
      <select
        id={automationId}
        ref={firstRef}
        value={action.automation_id}
        onChange={(e) => {
          const picked = list.find((a) => a.id === e.target.value);
          if (picked) set(withAutomation(rule, picked));
          else if (e.target.value === '') set(withAutomationAction(rule, { automation_id: '' }));
        }}
        aria-invalid={invalid(keys.automation)}
        aria-describedby={pickerDescribedBy}
        data-testid={`rule-automation-${index}`}
      >
        <option value="">Choose an automation</option>
        {list.map((a) => (
          <option key={a.id} value={a.id} disabled={!a.selectable && a.id !== action.automation_id}>
            {a.name}{a.selectable || !a.unselectable_reason ? '' : ` (${UNSELECTABLE_SHORT[a.unselectable_reason]})`}
          </option>
        ))}
        {action.automation_id !== '' && !listed ? (
          <option value={action.automation_id}>
            {current ? current.name : action.automation_id}{notFound ? ' (not found in MagickVoice)' : ''}
          </option>
        ) : null}
      </select>
      <ReadState read={read} loading="Loading the automations…" what="the automations" />
      {read?.status === 'ready' && read.truncated ? (
        <p className={styles.note} data-testid={`rule-automation-truncated-${index}`}>Showing the first 200 automations. Some automations are not listed.</p>
      ) : null}
      {read?.status === 'ready' && list.length === 0 ? (
        <p className={styles.note} data-testid={`rule-automation-empty-${index}`}>
          The MagickVoice account has no automation that starts on an event from this app yet. Make one in MagickVoice, then come back.
        </p>
      ) : null}
      {current && !current.selectable ? (
        <p className={styles.warn} id={whyId} data-testid={`rule-automation-why-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          {current.unselectable_reason ? UNSELECTABLE_WORDS[current.unselectable_reason] : 'This automation does not run now.'}
        </p>
      ) : null}
      {notFound ? (
        <p className={styles.warn} id={missingId} data-testid={`rule-automation-missing-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          MagickVoice no longer lists this automation, so nothing would be started. Pick another.
        </p>
      ) : null}
      {lookupNote ? <p className={styles.note} id={lookupId} data-testid={`rule-automation-lookup-${index}`}>{lookupNote}</p> : null}
      {notListening ? (
        <p className={styles.warn} id={eventsId} data-testid={`rule-automation-events-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          {`This automation says it listens for ${listens.map((n) => `‘${n}’`).join(', ')}. This rule sends ‘${trigger}’, so MagickVoice may not start it.`}
        </p>
      ) : null}
      {errors.render(keys.automation)}
    </div>
  );

  // ── The values ─────────────────────────────────────────────────────────────
  const varsHeading = `${idBase}-vars`;
  const nameId = `${idBase}-new-name`;
  const nameHintId = `${nameId}-hint`;
  /** The suggestions' list: an id without `useId`'s colons, which a `list` attribute's lookup reads as a selector in some DOMs. */
  const listId = `${nameId.replace(/[^A-Za-z0-9_-]/g, '')}-list`;
  const nameProblem = automationVariableNameProblem(newName.trim(), action.variables);
  const nameError = nameTried && nameProblem ? nameProblem : null;
  const suggestions = (current?.variable_keys ?? []).filter((k) => !Object.hasOwn(action.variables, k));
  const full = variableKeys.length >= AGENCY_AUTOMATION_LIMITS.variables_per_action;
  useEffect(() => {
    if (focusAfterRemove === null) return;
    setFocusAfterRemove(null);
    const target = focusAfterRemove.next !== null ? `${idBase}-var-${focusAfterRemove.next}` : nameId;
    document.getElementById(target)?.focus();
  }, [focusAfterRemove, idBase, nameId]);
  const addName = () => {
    const name = newName.trim();
    setNameTried(true);
    if (automationVariableNameProblem(name, action.variables) !== null) return;
    set(withAutomationAction(rule, { variables: { ...action.variables, [name]: UNMAPPED } }));
    setNewName('');
    setNameTried(false);
  };
  const variablesBlock = (
    <div className={styles.block}>
      <p className={styles.blockTitle} id={varsHeading}>Values the automation gets</p>
      <p className={styles.note}>
        {campaignTrigger
          ? 'Each value has a name the automation reads it by. A campaign’s own change has no customer, so only the campaign’s facts and fixed text can be used.'
          : 'Each value has a name the automation reads it by.'}
      </p>
      {errors.render(`${keys.rule}.action.variables`)}
      {variableKeys.length > 0 ? (
        <ul className={styles.vars} aria-labelledby={varsHeading}>
          {variableKeys.map((key) => {
            const field = keys.variable(key);
            const source = action.variables[key];
            const choice = choiceOf(source, literalRows.has(key));
            const selectId = `${idBase}-var-${key}`;
            const known = source?.source === 'fact' ? catalogue.find((e) => e.fact === source.fact) : undefined;
            const factOffered = source?.source !== 'fact' || offered.some((e) => e.fact === source.fact);
            const describedBy = errors.describedBy(field);
            return (
              <li key={key} className={styles.varRow} data-testid={`rule-var-${index}-${key}`}>
                <label className={styles.varLabel} htmlFor={selectId}>{key}</label>
                <select
                  id={selectId}
                  value={choice}
                  onChange={(e) => {
                    const next = e.target.value;
                    setLiteralRows((rows) => {
                      const out = new Set(rows);
                      if (next === 'literal') out.add(key);
                      else out.delete(key);
                      return out;
                    });
                    setVariable(key, sourceOfChoice(next, source));
                  }}
                  aria-invalid={invalid(field)}
                  aria-describedby={describedBy}
                  data-testid={`rule-var-source-${index}-${key}`}
                >
                  <option value="">Choose what goes here</option>
                  {offered.filter((entry) => entry.source === 'fact').map((entry) => (
                    <option key={entry.key} value={`fact:${entry.fact}`}>{entry.label}</option>
                  ))}
                  {!campaignTrigger && offered.some((entry) => entry.source === 'contact_field') ? (
                    <option value="contact">A column of the customer’s roster row</option>
                  ) : null}
                  {source?.source === 'contact_field' && campaignTrigger ? (
                    <option value="contact">A column of the customer’s roster row (not known for a campaign’s change)</option>
                  ) : null}
                  {!factOffered && source?.source === 'fact' ? (
                    <option value={`fact:${source.fact}`}>{`${known?.label ?? source.fact} (not known for this trigger)`}</option>
                  ) : null}
                  <option value="literal">Fixed text</option>
                </select>
                {source?.source === 'contact_field' ? (
                  <input
                    type="text"
                    aria-label={`Column for ${key}`}
                    placeholder="The column’s name, as in the uploaded file"
                    value={source.field}
                    maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
                    onChange={(e) => setVariable(key, { source: 'contact_field', field: e.target.value })}
                    aria-invalid={invalid(field)}
                    aria-describedby={describedBy}
                    data-testid={`rule-var-column-${index}-${key}`}
                  />
                ) : null}
                {source?.source === 'literal' && choice === 'literal' ? (
                  <input
                    type="text"
                    aria-label={`Text for ${key}`}
                    value={source.value}
                    maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
                    onChange={(e) => setVariable(key, { source: 'literal', value: e.target.value })}
                    aria-invalid={invalid(field)}
                    aria-describedby={describedBy}
                    data-testid={`rule-var-text-${index}-${key}`}
                  />
                ) : null}
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label={`Remove the value ${key}`}
                  onClick={() => {
                    const at = variableKeys.indexOf(key);
                    setFocusAfterRemove({ next: variableKeys[at + 1] ?? null });
                    set(withAutomationAction(rule, { variables: withoutVariable(action.variables, key) }));
                  }}
                  data-testid={`rule-var-remove-${index}-${key}`}
                >
                  <Trash2 size={14} aria-hidden="true" /> Remove
                </button>
                {errors.render(field)}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={styles.note}>No values yet: the automation gets only the event itself.</p>
      )}
      <div className={styles.row}>
        <div className={styles.field}>
          <label htmlFor={nameId}>Name of a new value</label>
          <input
            id={nameId}
            type="text"
            value={newName}
            list={suggestions.length > 0 ? listId : undefined}
            maxLength={AGENCY_AUTOMATION_LIMITS.variable_name_chars}
            disabled={full}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addName();
              }
            }}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${nameHintId} ${nameId}-error` : nameHintId}
            data-testid={`rule-var-new-name-${index}`}
          />
          {suggestions.length > 0 ? (
            <datalist id={listId}>
              {suggestions.map((k) => <option key={k} value={k} />)}
            </datalist>
          ) : null}
          <p className={styles.note} id={nameHintId}>
            {suggestions.length > 0
              ? `This automation expects ${suggestions.map((k) => `‘${k}’`).join(', ')}. Letters, numbers and _ only.`
              : 'Letters, numbers and _ only, up to 64 characters.'}
          </p>
          {nameError ? <p className="error-text" id={`${nameId}-error`} role="alert">{nameError}</p> : null}
        </div>
        <div className={styles.actions}>
          <button type="button" className="btn-secondary" onClick={addName} disabled={full} data-testid={`rule-var-add-${index}`}>
            <Plus size={14} aria-hidden="true" /> Add value
          </button>
        </div>
      </div>
      {full ? <p className={styles.note}>{RULE_COPY.tooManyValues}</p> : null}
    </div>
  );

  return (
    <RuleEditorShell
      rule={rule} index={index} idBase={idBase} legend={`MagickVoice automation ${what}`} testId={`automation-rule-editor-${index}`}
      enabledLabel="Start this automation" removeLabel="Remove this automation"
      merged={merged} errors={errors} keys={keys} invalid={invalid} onChange={set} onRemove={onRemove}
    >
      {automationField}
      {variablesBlock}
    </RuleEditorShell>
  );
}
