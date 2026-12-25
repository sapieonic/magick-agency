import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import { SetupSection, Switch } from '../../campaign-setup';
import {
  FINISHED_TARGET,
  finishedRuleSentence,
  isFinishedRule,
  newFinishedRule,
  RULE_COPY,
  rulesFor,
} from '../../../utils/integrations/automationRuleForm';
import { AUTOMATIONS_FLAG } from '../../../utils/integrations/automationsFlag';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { automationRulesListed, useAutomationEditorContext } from './AutomationEditorContext';
import { AutomationRuleEditor } from './AutomationRuleEditor';
import { GateLine } from './OutcomeWhatsAppRules';
import { useRuleFieldErrors } from './RuleEditorShell';
import styles from './AutomationRules.module.css';

export const AFTER_EACH_CALL_TITLE = 'After each call';

interface Props {
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  dispositions: readonly AgencyDispositionEntry[];
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
}

/**
 * "After each call" (`docs/integrations.md` MV176, `docs/campaign-setup.md` CS50): the rules that run
 * a MagickVoice automation when any call finishes, each read as one sentence with its on/off, its
 * editor opened under it. In New campaign, campaign Settings and an account template's Automations
 * section. Nothing with the flag off; without a link, the gate's line and the rules it holds, kept.
 */
export function AfterEachCallRules({ rules, onRulesChange, dispositions, live, server, gateLine = true }: Props & {
  /** Say the gate's line here; a section that says it once above leaves it out. */
  gateLine?: boolean;
}) {
  const ctx = useAutomationEditorContext();
  const [open, setOpen] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  /** The rule just added, until the person leaves it: what is still to pick is not called wrong yet (MV182). */
  const [untouched, setUntouched] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const [focusAdd, setFocusAdd] = useState(false);
  const idBase = useId();
  const mine = rulesFor(rules, FINISHED_TARGET);
  const ready = ctx?.gate.state === 'ready';
  const named = ready && mine.length > 0;
  // Each sentence names its automation: the list is read before an editor opens (MV146).
  useEffect(() => {
    if (named) ctx?.loadAutomations();
  }, [named, ctx]);
  useEffect(() => {
    if (!focusAdd) return;
    setFocusAdd(false);
    addRef.current?.focus();
  }, [focusAdd]);

  if (!ctx || !automationRulesListed(ctx)) return null;
  if (!ready && !gateLine && mine.length === 0) return null;
  const full = rules.length >= AGENCY_AUTOMATION_LIMITS.rules_per_campaign;
  return (
    <SetupSection
      title={AFTER_EACH_CALL_TITLE}
      helper="Run a MagickVoice automation when a call finishes, whatever the outcome or only for the calls you choose."
      testId="after-each-call"
    >
      {ready || !gateLine ? null : <GateLine gate={ctx.gate} purpose="each_call" />}
      {mine.length > 0 ? (
        <ul className={styles.others}>
          {mine.map(({ rule, index }) => (ready ? (
            <AfterCallRow
              key={rule.id}
              rule={rule}
              index={index}
              dispositions={dispositions}
              automationName={ctx.automationName}
              attention={ctx.attention?.(rule) ?? null}
              live={live}
              server={server}
              open={open === rule.id}
              onOpen={(next) => setOpen(next ? rule.id : null)}
              autoFocus={added === rule.id}
              onAutoFocused={() => setAdded(null)}
              untouched={untouched === rule.id}
              onLeft={() => setUntouched(null)}
              onChange={(next) => onRulesChange(rules.map((r, i) => (i === index ? next : r)))}
              onRemove={() => {
                setOpen(null);
                setFocusAdd(true);
                onRulesChange(rules.filter((_, i) => i !== index));
              }}
            />
          ) : (
            <li key={rule.id} className={styles.ruleRow}>
              <span className={styles.otherName}>{ruleName(rule)}{rule.enabled ? '' : ' (switched off)'}</span>
              <span className={styles.note}>{finishedRuleSentence(rule, dispositions)} It is kept as it is.</span>
            </li>
          )))}
        </ul>
      ) : null}
      {ready ? (
        <button
          type="button"
          ref={addRef}
          className={styles.addBtn}
          disabled={full}
          aria-describedby={full ? `${idBase}-full` : undefined}
          onClick={() => {
            const rule = newFinishedRule(dispositions);
            setOpen(rule.id);
            setAdded(rule.id);
            setUntouched(rule.id);
            onRulesChange([...rules, rule]);
          }}
          data-testid="after-each-call-add"
        >
          <Plus size={14} aria-hidden="true" /> Add a rule after each call
        </button>
      ) : null}
      {ready && full ? <p className={styles.note} id={`${idBase}-full`}>{RULE_COPY.tooMany}</p> : null}
    </SetupSection>
  );
}

const ruleName = (rule: AgencyAutomationRule): string => rule.name?.trim() || 'Rule with no name';

function AfterCallRow({ rule, index, dispositions, automationName, attention, live: findings, server, open, onOpen, autoFocus, onAutoFocused, untouched, onLeft, onChange, onRemove }: {
  rule: AgencyAutomationRule;
  index: number;
  dispositions: readonly AgencyDispositionEntry[];
  automationName: (id: string) => string | null;
  /** What is wrong with its automation now, said while the row is closed; open, "What it does" says it. */
  attention: string | null;
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
  open: boolean;
  onOpen: (open: boolean) => void;
  autoFocus: boolean;
  onAutoFocused: () => void;
  /** Just added and not left yet: the automation still to pick is not said as an error. */
  untouched: boolean;
  onLeft: () => void;
  onChange: (rule: AgencyAutomationRule) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const name = ruleName(rule);
  const live = useMemo(() => {
    const toPick = `automation_rules[${index}].action.automation_id`;
    return untouched && open && toPick in findings
      ? Object.fromEntries(Object.entries(findings).filter(([field]) => field !== toPick))
      : findings;
  }, [findings, untouched, open, index]);
  // Closed, the row says every finding of the rule as one: its editor says each on its field.
  const { keys, merged, errors } = useRuleFieldErrors(live, server, index, []);
  const said = [...new Set([keys.rule, ...Object.keys(merged)])];
  const wrong = Object.keys(merged).length > 0;
  return (
    <li
      className={styles.ruleRow}
      data-invalid={wrong || undefined}
      data-testid={`after-call-rule-${index}`}
      onBlur={untouched ? (e) => {
        // Another window taking the focus leaves it on the same control here.
        const to = e.relatedTarget ?? document.activeElement;
        if (!e.currentTarget.contains(to)) onLeft();
      } : undefined}
    >
      <div className={styles.ruleHead}>
        <span className={styles.ruleText}>
          <span className={styles.otherName}>{name}</span>
          <span className={styles.note} id={`${id}-sentence`} data-testid={`after-call-sentence-${index}`}>
            {finishedRuleSentence(rule, dispositions, automationName)}
          </span>
        </span>
        <span className={styles.ruleSwitch}>
          <span aria-hidden="true">{rule.enabled ? 'On' : 'Off'}</span>
          <Switch
            checked={rule.enabled}
            onChange={(enabled) => onChange({ ...rule, enabled })}
            ariaLabel={`Run the rule ${name}`}
            describedBy={`${id}-sentence`}
            testId={`after-call-switch-${index}`}
          />
        </span>
        <button
          type="button"
          className="btn-secondary"
          aria-expanded={open}
          aria-controls={open ? `${id}-editor` : undefined}
          aria-label={`${open ? 'Close' : 'Edit'} the rule ${name}`}
          // Closed, "Show me" and "Go to" land here, the way to the fix.
          aria-describedby={open ? undefined : [errors.describedBy(...said), attention ? `${id}-attention` : null].filter(Boolean).join(' ') || undefined}
          onClick={() => onOpen(!open)}
          data-testid={`after-call-edit-${index}`}
        >
          {open ? 'Close' : 'Edit'}
        </button>
      </div>
      {!open && attention ? (
        <p className={styles.warn} id={`${id}-attention`} data-testid={`after-call-attention-${index}`}>
          <AlertTriangle size={14} aria-hidden="true" /> {attention}
        </p>
      ) : null}
      {open ? (
        <div id={`${id}-editor`}>
          <AutomationRuleEditor
            rule={rule}
            index={index}
            what="after each call"
            onChange={onChange}
            onRemove={onRemove}
            live={live}
            server={server}
            autoFocus={autoFocus}
            onAutoFocused={onAutoFocused}
            afterEachCall={{ dispositions }}
          />
        </div>
      ) : said.map((field) => <span key={field}>{errors.render(field)}</span>)}
    </li>
  );
}

/**
 * The same rules for a reader who cannot edit the campaign: each in one sentence, read-only, with
 * the automations flag on. Nothing is read (MV77), so an automation is named as its rule keeps it.
 */
export function AfterEachCallSummaries({ rules, dispositions }: {
  rules: readonly AgencyAutomationRule[];
  dispositions: readonly AgencyDispositionEntry[];
}) {
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const mine = rules.filter(isFinishedRule);
  if (!flagOn || mine.length === 0) return null;
  return (
    <div className={styles.block} data-testid="after-each-call-read-only">
      <h3 className={styles.blockTitle}>{AFTER_EACH_CALL_TITLE}</h3>
      <ul className={styles.others}>
        {mine.map((rule) => (
          <li key={rule.id} className={styles.other}>
            <span className={styles.otherName}>{ruleName(rule)}{rule.enabled ? '' : ' (switched off)'}</span>
            <span className={styles.note}>{finishedRuleSentence(rule, dispositions)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
