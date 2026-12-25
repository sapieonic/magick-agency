import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule, type AgencyAutomationVariableSource } from '@magick-agency/contracts/agency';
import { isCallTrigger } from '@magick-agency/domain/automation-rules';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import {
  detailRows,
  isAgencyCallAutomation,
  missingColumnWarning,
  ruleDrift,
  sometimesUnknownNotes,
  unknownDetailWarning,
  withDetails,
} from '../../../utils/integrations/automationDetails';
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
import { withAutomationId } from '../../../utils/integrations/automationName';
import { useAutomationEditorContext } from './AutomationEditorContext';
import { AutomationDetailsEditor } from './AutomationDetailsEditor';
import { AutomationSummaryView, problemWords } from './AutomationSummaryView';
import { HowOftenField } from './HowOftenField';
import { RuleConditionsEditor } from './RuleConditionsEditor';
import { useAutomationDetail } from './useAutomationDetail';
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
  /**
   * An "After each call" rule (MV176): "When" and "Only if" lead, with these buttons to choose an
   * outcome from; its on/off is on its row.
   */
  afterEachCall?: { dispositions: readonly AgencyDispositionEntry[] };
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
 *
 * Under the picker, what the automation does and whether it can run now (MV167, MV179). Where it says
 * which details it reads, "This campaign’s details" asks only for the ones Agency cannot fill
 * (MV178); where it does not (an older MagickVoice), the values are named as before. A rule is
 * brought in step with its automation when the person picks one or presses "Update the rule", never
 * by being opened: one nobody edits saves as it was.
 */
export function AutomationRuleEditor({ rule, index, what, onChange, onRemove, live, server, autoFocus = false, onAutoFocused, afterEachCall }: AutomationRuleEditorProps) {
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
  const unreadable = listed?.unselectable_reason === 'invalid_id';
  const detail = useAutomationDetail(action.automation_id, !unreadable && (listed !== undefined || read?.data?.truncated === true));
  const current = listed ?? detail.automation ?? undefined;
  const trigger = rule.trigger.kind;
  const campaignTrigger = isCampaignTriggerKind(trigger);
  const offered = catalogueFor(catalogue, trigger);
  const variableKeys = Object.keys(action.variables);

  const repeats = isCallTrigger(trigger);
  const fields = useRuleFieldErrors(live, server, index, variableKeys, {
    conditions: afterEachCall ? rule.conditions?.length ?? 0 : 0,
    frequency: repeats,
  });
  const { keys, merged, errors, invalid } = fields;

  const set = (next: AgencyAutomationRule) => onChange(next);
  const from = { columns: ctx?.columns ?? null, nameColumn: ctx?.nameColumn ?? null };

  // ── What it does, and what it needs ────────────────────────────────────────
  const summary = detail.automation?.summary;
  const inputs = summary?.inputs ?? null;
  const described = detail.automation ?? undefined;
  const strict = isAgencyCallAutomation(described);
  const rows = inputs === null ? null : detailRows(inputs, action.variables, trigger, from);
  const drift = described ? ruleDrift(action.variables, trigger, described, inputs).map(problemWords) : [];
  const said = { lines: summary?.lines ?? [], messages: summary?.messages };
  const warnings = [
    ...drift,
    ...(rows?.columns ?? []).filter((row) => row.source === undefined).map((row) => missingColumnWarning(row.input, said, strict)),
    ...(rows?.unknown ?? []).map((input) => unknownDetailWarning(input, trigger, said, strict)),
  ];
  /** The automation just picked here, until what it needs is read: only then is the map filled (MV178). */
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    if (picked === null || detail.status !== 'ready' || described?.id !== picked) return;
    setPicked(null);
    if (picked === action.automation_id && inputs !== null) onChange(withDetails(rule, action, described, inputs, from));
    // Once, as the answer for the automation picked arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, detail.status, described]);
  const setVariable = (key: string, source: AgencyAutomationVariableSource) =>
    set(withAutomationAction(rule, { variables: { ...action.variables, [key]: source } }));

  // ── The automation ─────────────────────────────────────────────────────────
  const automationId = `${idBase}-automation`;
  const whyId = `${automationId}-why`;
  const notFound = action.automation_id !== '' && read?.status === 'ready' && ((!current && !read.truncated) || (!listed && detail.missing));
  const listens = current?.event_names ?? null;
  const notListening = current !== undefined && listens !== null && listens.length > 0 && !listens.includes(trigger);
  const missingId = `${automationId}-missing`;
  const eventsId = `${automationId}-events`;
  const lookupId = `${automationId}-lookup`;
  // Read alone because the list is cut short, and refused: its name is not known either.
  const lookupNote = !listed && detail.message && !detail.missing ? detail.message : null;
  const pickerDescribedBy = [
    errors.describedBy(keys.automation),
    current && !current.selectable ? whyId : null,
    notFound ? missingId : null,
    notListening ? eventsId : null,
    lookupNote ? lookupId : null,
  ].filter(Boolean).join(' ') || undefined;
  const automationField = (
    <div className={styles.field}>
      <label htmlFor={automationId}>{afterEachCall ? 'Then run' : 'MagickVoice automation to start'}</label>
      <select
        id={automationId}
        ref={firstRef}
        value={action.automation_id}
        onChange={(e) => {
          const picked = list.find((a) => a.id === e.target.value);
          if (picked) {
            setPicked(picked.id);
            set(withAutomation(rule, picked, from));
          } else if (e.target.value === '') set({ ...rule, action: withAutomationId(action, '') });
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
            {current?.name ?? action.automation_name ?? 'MagickVoice automation'}{notFound ? ' (not found in MagickVoice)' : ''}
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
      {list.some((a) => a.unselectable_reason === 'paused') && current?.unselectable_reason !== 'paused' ? (
        <p className={styles.note} data-testid={`rule-automation-greyed-${index}`}>
          For one marked ‘paused’: {UNSELECTABLE_WORDS.paused}
        </p>
      ) : null}
      <div className={styles.refreshRow}>
        <button
          type="button"
          className="btn-secondary"
          disabled={read?.status === 'loading' || detail.status === 'loading'}
          onClick={() => {
            ctx?.refreshAutomations();
            detail.refresh();
          }}
          data-testid={`rule-automation-refresh-${index}`}
        >
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
        {/* Plain help, not a link: nothing here opens MagickVoice (B17). */}
        <p className={styles.note}>
          <strong>Create in MagickVoice</strong>: make the automation there, starting {campaignTrigger ? 'on an event from this app' : '‘After a Magick Agency call’'}. Switch it on, then press Refresh.
        </p>
      </div>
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
  /** The names listed as values: all of them, or those that are not already a detail above. */
  const readNames = new Set((inputs ?? []).map((input) => input.name));
  const listedNames = rows === null ? variableKeys : strict ? rows.others.filter((key) => readNames.has(key)) : rows.others;
  const suggestions = (current?.variable_keys ?? []).filter((k) => !Object.hasOwn(action.variables, k) && !readNames.has(k));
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
      <p className={styles.blockTitle} id={varsHeading}>{rows === null ? 'Values the automation gets' : 'Other values the automation gets'}</p>
      <p className={styles.note}>
        {campaignTrigger
          ? 'Each value has a name the automation reads it by. A campaign’s own change has no customer, so only the campaign’s facts and fixed text can be used.'
          : 'Each value has a name the automation reads it by.'}
      </p>
      {errors.render(`${keys.rule}.action.variables`)}
      {listedNames.length > 0 ? (
        <ul className={styles.vars} aria-labelledby={varsHeading}>
          {listedNames.map((key) => {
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
                    const at = listedNames.indexOf(key);
                    setFocusAfterRemove({ next: listedNames[at + 1] ?? null });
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
      ) : rows === null ? (
        <p className={styles.note}>No values yet: the automation gets only the event itself.</p>
      ) : null}
      {strict && rows !== null ? null : <div className={styles.row}>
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
      </div>}
      {full ? <p className={styles.note}>{RULE_COPY.tooManyValues}</p> : null}
    </div>
  );

  const heading = (name: string) => `${idBase}-${name}`;
  const label = afterEachCall ? 'Rule' : `MagickVoice automation ${what}`;
  /** What the automation needs is still being read: nothing to ask for yet. */
  const waiting = strict || isAgencyCallAutomation(current) ? detail.status === 'loading' && summary === undefined : false;
  const nothingPicked = action.automation_id === '' && variableKeys.length === 0;
  return (
    <RuleEditorShell
      rule={rule} index={index} idBase={idBase} legend={label} testId={`automation-rule-editor-${index}`}
      enabledLabel="Start this automation" removeLabel={afterEachCall ? 'Remove this rule' : 'Remove this automation'}
      merged={merged} errors={errors} keys={keys} invalid={invalid} onChange={set} onRemove={onRemove} ownRow={afterEachCall !== undefined}
    >
      {afterEachCall ? (
        <>
          <div className={styles.block}>
            <p className={styles.blockTitle}>When</p>
            <p className={styles.note}>
              Any call finishes: the agent saved an outcome, the time to save one ran out, or the call was not answered.
            </p>
          </div>
          <RuleConditionsEditor
            conditions={rule.conditions ?? []}
            onChange={(conditions) => {
              const { conditions: _conditions, ...rest } = rule;
              void _conditions;
              set(conditions === undefined ? rest : { ...rest, conditions });
            }}
            dispositions={afterEachCall.dispositions}
            columns={from.columns}
            index={index}
            idBase={idBase}
            fields={fields}
          />
        </>
      ) : null}
      {automationField}
      {/* A read alone that was refused is said under the picker, once. */}
      {lookupNote ? null : (
        <AutomationSummaryView detail={detail} warnings={warnings} headingId={heading('does')} testId={`rule-summary-${index}`} />
      )}
      {drift.length > 0 && described && inputs ? (
        <div className={styles.actions}>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => set(withDetails(rule, action, described, inputs, from))}
            data-testid={`rule-update-${index}`}
          >
            Update the rule
          </button>
          <span className={styles.note}>The rule then sends what the automation asks for now, once you save.</span>
        </div>
      ) : null}
      {rows ? (
        <AutomationDetailsEditor
          rows={rows}
          notes={afterEachCall ? sometimesUnknownNotes(rows.auto, rule.conditions ?? [], afterEachCall.dispositions, said, strict) : []}
          said={said} strict={strict} columns={from.columns} index={index} idBase={idBase} fields={fields}
          onPick={(name, source) => (source === null
            ? set(withAutomationAction(rule, { variables: withoutVariable(action.variables, name) }))
            : setVariable(name, source))}
        />
      ) : null}
      {/* Nothing is asked for before an automation is picked (MV182). */}
      {waiting || nothingPicked || (rows && strict && listedNames.length === 0) ? null : variablesBlock}
      {repeats ? <HowOftenField rule={rule} onChange={set} index={index} idBase={idBase} fields={fields} /> : null}
    </RuleEditorShell>
  );
}
