import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule, type AgencyAutomationVariableSource } from '@magick-agency/contracts/agency';
import type { AgencyIntegrationTemplate, AgencyIntegrationTemplateParameter } from '../../../types/integrations';
import { useConfigFieldErrors } from '../../../pages/campaigns/agency/configFieldErrors';
import {
  catalogueFor,
  choiceOf,
  connectionLabel,
  ruleFieldKeys,
  ruleFieldMessages,
  sourceOfChoice,
  templateKey,
  templateLabel,
  templateOf,
  UNSENDABLE_SHORT,
  UNSENDABLE_WORDS,
  whatsappAction,
  withAction,
  withTemplate,
} from '../../../utils/integrations/automationRuleForm';
import { useAutomationEditorContext } from './AutomationEditorContext';
import styles from './AutomationRules.module.css';

export interface WhatsAppRuleEditorProps {
  rule: AgencyAutomationRule;
  /** Its place in the campaign's list: every refusal key names it (MV92). */
  index: number;
  /** What it follows, in words: the button's name, or the unanswered outcome's. */
  what: string;
  onChange: (rule: AgencyAutomationRule) => void;
  onRemove: () => void;
  /** The form's own findings, by body path: said quietly. */
  live: Readonly<Record<string, string>>;
  /** The server's refusal of the last save, by body path: announced, and wins. */
  server: Readonly<Record<string, string>>;
  /** Put focus on the first control as it opens (a message just added). */
  autoFocus?: boolean;
  /** Focus was put there: the owner stops asking, so an editor opened again later does not take it. */
  onAutoFocused?: () => void;
}

/**
 * One WhatsApp message after an outcome (`docs/integrations.md` MV85–MV92): the number it is sent
 * from, the template (its language shown, one that cannot be sent marked with why), one row per
 * parameter the template needs, each filled from the server's variable catalogue for the rule's
 * trigger (MV65), a column of the customer's row, or a fixed text, and an example of the values
 * filled in when the template gives examples. Writes the existing model (MV20–MV27); the rule's
 * id, name, trigger and any conditions are kept on every edit (MV88). Every control is a native,
 * labelled one, so it works by keyboard alone, and each finding is tied to its control.
 */
export function WhatsAppRuleEditor({ rule, index, what, onChange, onRemove, live, server, autoFocus = false, onAutoFocused }: WhatsAppRuleEditorProps) {
  const ctx = useAutomationEditorContext();
  useEffect(() => { ctx?.load(); }, [ctx]);
  const idBase = useId();
  const firstRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    firstRef.current?.focus();
    onAutoFocused?.();
    // Once, as it opens: a new `onAutoFocused` each render asks nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);
  /** Rows set to "Fixed text" whose text is still empty: shown as fixed text, not as "Choose". */
  const [literalRows, setLiteralRows] = useState<ReadonlySet<string>>(new Set());

  const action = whatsappAction(rule);
  const connections = ctx?.connections;
  const templatesRead = ctx?.templates;
  const templates = templatesRead?.data?.templates ?? [];
  const catalogue = templatesRead?.data?.variables ?? [];
  const template = templateOf(rule, templates);
  const params: AgencyIntegrationTemplateParameter[] = template
    ? template.parameters.filter((p) => p.variable !== null)
    : Object.keys(action.variables).map((key) => ({ variable: key, label: `{{${key}}}`, component: 'body', type: 'text', example: null }));
  const variableKeys = params.map((p) => p.variable!);

  const keys = ruleFieldKeys(index);
  const merged = useMemo(() => ruleFieldMessages({ ...live, ...server }, index, variableKeys), [live, server, index, variableKeys.join('\u0000')]);
  const fromServer = useMemo(() => ruleFieldMessages(server, index, variableKeys), [server, index, variableKeys.join('\u0000')]);
  const quiet = useMemo(() => new Set(Object.keys(merged).filter((f) => !(f in fromServer))), [merged, fromServer]);
  const errors = useConfigFieldErrors(merged, quiet);
  const invalid = (field: string) => (errors.message(field) !== null ? true : undefined);

  const set = (next: AgencyAutomationRule) => onChange(next);
  const setVariable = (key: string, source: AgencyAutomationVariableSource) =>
    set(withAction(rule, { variables: { ...action.variables, [key]: source } }));

  const offered = catalogueFor(catalogue, rule.trigger.kind);
  const columns = ctx?.columns ?? null;

  // ── The number ─────────────────────────────────────────────────────────────
  const connectionId = `${idBase}-connection`;
  const knownConnection = connections?.data?.find((c) => c.id === action.connection_id);
  const connectionField = (
    <div className={styles.field}>
      <label htmlFor={connectionId}>WhatsApp number to send from</label>
      <select
        id={connectionId}
        ref={firstRef}
        value={action.connection_id}
        onChange={(e) => set(withAction(rule, { connection_id: e.target.value }))}
        aria-invalid={invalid(keys.connection)}
        aria-describedby={errors.describedBy(keys.connection)}
        data-testid={`rule-connection-${index}`}
      >
        <option value="">Choose a number</option>
        {(connections?.data ?? []).map((c) => (
          <option key={c.id} value={c.id} disabled={!c.active && c.id !== action.connection_id}>
            {connectionLabel(c)}{c.active ? '' : ' (not active)'}
          </option>
        ))}
        {action.connection_id !== '' && connections?.status === 'ready' && !knownConnection ? (
          <option value={action.connection_id}>{`${action.connection_id} (not found in MagickVoice)`}</option>
        ) : null}
        {action.connection_id !== '' && connections?.status !== 'ready' ? (
          <option value={action.connection_id}>{action.connection_id}</option>
        ) : null}
      </select>
      <ReadState read={connections} loading="Loading the WhatsApp numbers…" what="the WhatsApp numbers" />
      {connections?.status === 'ready' && connections.truncated ? (
        <p className={styles.note} data-testid={`rule-connection-truncated-${index}`}>Showing the first 200 numbers. Some numbers are not listed.</p>
      ) : null}
      {knownConnection && !knownConnection.active ? (
        <p className={styles.warn} data-testid={`rule-connection-inactive-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          This number is not active in MagickVoice, so messages from it are not sent until it is.
        </p>
      ) : null}
      {connections?.status === 'ready' && connections.data?.length === 0 ? (
        <p className={styles.note}>The MagickVoice account has no WhatsApp Business number yet.</p>
      ) : null}
      {errors.render(keys.connection)}
    </div>
  );

  // ── The template ───────────────────────────────────────────────────────────
  const templateId = `${idBase}-template`;
  const currentKey = action.template_name ? templateKey({ name: action.template_name, language: action.language }) : '';
  const templateField = (
    <div className={styles.field}>
      <label htmlFor={templateId}>Template</label>
      <select
        id={templateId}
        value={currentKey}
        onChange={(e) => {
          const picked = templates.find((t) => templateKey(t) === e.target.value);
          if (picked) set(withTemplate(rule, picked));
          else if (e.target.value === '') set(withAction(rule, { template_name: '', language: '', variables: {} }));
        }}
        aria-invalid={invalid(keys.template)}
        aria-describedby={[errors.describedBy(keys.template), template && !template.sendable ? `${templateId}-why` : null].filter(Boolean).join(' ') || undefined}
        data-testid={`rule-template-${index}`}
      >
        <option value="">Choose a template</option>
        {templates.map((t) => (
          <option key={templateKey(t)} value={templateKey(t)} disabled={!t.sendable && templateKey(t) !== currentKey}>
            {templateLabel(t)}{t.sendable || !t.unsendable_reason ? '' : `: ${UNSENDABLE_SHORT[t.unsendable_reason]}`}
          </option>
        ))}
        {currentKey !== '' && !template ? (
          <option value={currentKey}>
            {templateLabel({ name: action.template_name, language: action.language })}{templatesRead?.status === 'ready' ? ' (not found in MagickVoice)' : ''}
          </option>
        ) : null}
      </select>
      <ReadState read={templatesRead} loading="Loading the templates…" what="the templates" />
      {templatesRead?.status === 'ready' && templatesRead.truncated ? (
        <p className={styles.note} data-testid={`rule-template-truncated-${index}`}>Showing the first 200 templates. Some templates are not listed.</p>
      ) : null}
      {template && !template.sendable ? (
        <p className={styles.warn} id={`${templateId}-why`} data-testid={`rule-template-why-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          {template.unsendable_reason ? UNSENDABLE_WORDS[template.unsendable_reason] : 'This template cannot be sent.'}
        </p>
      ) : null}
      {currentKey !== '' && !template && templatesRead?.status === 'ready' ? (
        <p className={styles.warn} data-testid={`rule-template-missing-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          MagickVoice no longer lists this template, so the message would not be sent. Pick another.
        </p>
      ) : null}
      {errors.render(keys.template)}
    </div>
  );

  // ── What goes in each part ─────────────────────────────────────────────────
  const varsHeading = `${idBase}-vars`;
  const variablesBlock = action.template_name === '' ? null : params.length === 0 ? (
    template ? <p className={styles.note}>This template needs nothing filled in.</p> : null
  ) : (
    <div className={styles.block}>
      <p className={styles.blockTitle} id={varsHeading}>What goes in the message</p>
      <ul className={styles.vars} aria-labelledby={varsHeading}>
        {params.map((p) => {
          const key = p.variable!;
          const field = keys.variable(key);
          const source = action.variables[key];
          const choice = choiceOf(source, literalRows.has(key));
          const selectId = `${idBase}-var-${key}`;
          const current = source?.source === 'fact' ? catalogue.find((e) => e.fact === source.fact) : undefined;
          const currentOffered = source?.source !== 'fact' || offered.some((e) => e.fact === source.fact);
          const describedBy = errors.describedBy(field);
          return (
            <li key={key} className={styles.varRow} data-testid={`rule-var-${index}-${key}`}>
              <label className={styles.varLabel} htmlFor={selectId}>
                {p.label}
                {p.example ? <span className={styles.varHint}> (example: {p.example})</span> : null}
              </label>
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
                {offered.map((entry) => (
                  <option key={entry.key} value={entry.source === 'contact_field' ? 'contact' : `fact:${entry.fact}`}>
                    {entry.label}
                  </option>
                ))}
                {!currentOffered && source?.source === 'fact' ? (
                  <option value={`fact:${source.fact}`}>{`${current?.label ?? source.fact} (not known for this trigger)`}</option>
                ) : null}
                <option value="literal">Fixed text</option>
              </select>
              {source?.source === 'contact_field' ? (
                <ColumnField
                  id={`${selectId}-column`}
                  label={`Column for ${p.label}`}
                  value={source.field}
                  columns={columns}
                  onChange={(column) => setVariable(key, { source: 'contact_field', field: column })}
                  invalid={invalid(field)}
                  describedBy={describedBy}
                  testId={`rule-var-column-${index}-${key}`}
                />
              ) : null}
              {source?.source === 'literal' && choice === 'literal' ? (
                <input
                  type="text"
                  aria-label={`Text for ${p.label}`}
                  value={source.value}
                  maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
                  onChange={(e) => setVariable(key, { source: 'literal', value: e.target.value })}
                  aria-invalid={invalid(field)}
                  aria-describedby={describedBy}
                  data-testid={`rule-var-text-${index}-${key}`}
                />
              ) : null}
              {errors.render(field)}
            </li>
          );
        })}
      </ul>
    </div>
  );

  const preview = template ? <ExamplePreview template={template} rule={rule} catalogue={catalogue} index={index} /> : null;
  const conditions = rule.conditions?.length ?? 0;

  return (
    <fieldset className={styles.rule} data-invalid={Object.keys(merged).length > 0 || undefined} data-testid={`rule-editor-${index}`}>
      <legend className={styles.legend}>WhatsApp message after {what}</legend>
      {errors.render(keys.rule)}
      {errors.render(keys.trigger)}
      <div className={styles.row}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={rule.enabled}
            onChange={(e) => set({ ...rule, enabled: e.target.checked })}
            aria-describedby={errors.describedBy(keys.enabled)}
            data-testid={`rule-enabled-${index}`}
          />
          Send this message
        </label>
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
              set(name.trim() === '' ? rest : { ...rule, name });
            }}
            aria-invalid={invalid(keys.name)}
            aria-describedby={errors.describedBy(keys.name)}
            data-testid={`rule-name-${index}`}
          />
          {errors.render(keys.name)}
        </div>
      </div>
      {errors.render(keys.enabled)}
      <div className={styles.row}>
        {connectionField}
        {templateField}
      </div>
      {variablesBlock}
      {preview}
      {conditions > 0 ? (
        <p className={styles.note} data-testid={`rule-conditions-${index}`}>
          This rule also has {conditions === 1 ? 'a condition' : `${conditions} conditions`} set outside this screen. {conditions === 1 ? 'It is' : 'They are'} kept as {conditions === 1 ? 'it is' : 'they are'}.
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" className="btn-danger" onClick={onRemove} data-testid={`rule-remove-${index}`}>
          <Trash2 size={14} aria-hidden="true" /> Remove this message
        </button>
      </div>
    </fieldset>
  );
}

/** A read's loading line, or its refusal in the server's words with Try again. */
function ReadState({ read, loading, what }: {
  read: { status: string; message: string | null; retry: () => void } | undefined;
  loading: string;
  what: string;
}) {
  if (!read) return null;
  if (read.status === 'loading') return <p className={styles.status} role="status">{loading}</p>;
  if (read.status === 'error') {
    return (
      <p className={styles.readError} role="alert">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>Could not load {what}. {read.message}</span>
        <button type="button" className="btn-secondary" onClick={read.retry}>Try again</button>
      </p>
    );
  }
  return null;
}

/** The roster column a `contact.*` value is read from: picked from the campaign's columns, else typed. */
function ColumnField({ id, label, value, columns, onChange, invalid, describedBy, testId }: {
  id: string;
  label: string;
  value: string;
  columns: readonly string[] | null;
  onChange: (column: string) => void;
  invalid: true | undefined;
  describedBy: string | undefined;
  testId: string;
}) {
  if (columns && columns.length > 0) {
    const listed = columns.includes(value) || value === '' ? columns : [...columns, value];
    return (
      <select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} aria-describedby={describedBy} data-testid={testId}>
        <option value="">Choose a column</option>
        {listed.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
    );
  }
  return (
    <input
      id={id}
      type="text"
      aria-label={label}
      placeholder="The column’s name, as in the uploaded file"
      value={value}
      maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
      onChange={(e) => onChange(e.target.value)}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      data-testid={testId}
    />
  );
}

/**
 * The values filled in, with examples (MV79: the template's own examples, the catalogue's for a
 * fact). Shown only when the template gives examples: without them there is nothing to show but
 * the labels again.
 */
function ExamplePreview({ template, rule, catalogue, index }: {
  template: AgencyIntegrationTemplate;
  rule: AgencyAutomationRule;
  catalogue: readonly { fact: string | null; source: string; example: string }[];
  index: number;
}) {
  const params = template.parameters.filter((p) => p.variable !== null);
  if (!params.some((p) => p.example)) return null;
  const variables = whatsappAction(rule).variables;
  const valueOf = (p: AgencyIntegrationTemplateParameter): string => {
    const source = variables[p.variable!];
    if (!source || (source.source === 'literal' && source.value.trim() === '')) return p.example ? `${p.example} (not picked yet)` : 'Not picked yet';
    if (source.source === 'literal') return source.value;
    if (source.source === 'contact_field') {
      return p.example ?? catalogue.find((e) => e.source === 'contact_field')?.example ?? `the customer’s ${source.field}`;
    }
    return catalogue.find((e) => e.fact === source.fact)?.example ?? p.example ?? source.fact;
  };
  return (
    <div className={styles.preview} data-testid={`rule-preview-${index}`}>
      <p className={styles.previewTitle}>Example of what is filled in</p>
      <dl className={styles.previewList}>
        {params.map((p) => (
          <div key={p.variable} style={{ display: 'contents' }}>
            <dt>{p.label}</dt>
            <dd>{valueOf(p)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
