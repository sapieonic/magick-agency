import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { Link } from 'react-router-dom';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { MessageCircle, Trash2, Workflow } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import { FieldError } from '../../common/FieldError';
import {
  isRulePath,
  newAutomationRule,
  newWhatsappRule,
  RULE_COPY,
  otherRules,
  ruleAt,
  rulesFor,
  ruleSummary,
  type RuleTarget,
} from '../../../utils/integrations/automationRuleForm';
import { automationRuleWords } from '../../../utils/integrations/automationRuleWords';
import { automationRulesListed, useAutomationEditorContext, type AutomationGate } from './AutomationEditorContext';
import { WhatsAppRuleEditor } from './WhatsAppRuleEditor';
import { AutomationRuleEditor } from './AutomationRuleEditor';
import styles from './AutomationRules.module.css';

/** Settings › Integrations, where an account admin connects MagickVoice. */
export const INTEGRATIONS_SETTINGS_PATH = '/settings/integrations';

interface RulesListProps {
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
}

/**
 * "Then send WhatsApp" and "Then run automation" for one outcome (MV85, MV87, MV140), or "Then run
 * automation" alone for one of the campaign's own changes (MV145: a campaign trigger has no
 * WhatsApp, MV26): the rules about it, each in its own editor, and the buttons that add one. A rule
 * names this one outcome or change. Rendered only where the page gives the editor's state; with the
 * flag off it is nothing, and without a link it is one line pointing to Settings › Integrations
 * (MV94).
 */
export function OutcomeWhatsAppRules({
  target,
  what,
  rules,
  onRulesChange,
  live,
  server,
  testId,
  gateLine = true,
}: RulesListProps & {
  /** Say the gate's line here when there is no usable link; a list of outcomes says it once itself. */
  gateLine?: boolean;
  target: RuleTarget;
  /**
   * The outcome in words: the button's name, or the unanswered outcome's label; for a campaign's
   * change, the whole phrase ("when the campaign is paused").
   */
  what: string;
  testId?: string;
}) {
  const ctx = useAutomationEditorContext();
  const [added, setAdded] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const addAutomationRef = useRef<HTMLButtonElement>(null);
  /** After a Remove, focus goes back to the button that adds that kind (MV146). */
  const [focusAdd, setFocusAdd] = useState<'whatsapp' | 'automation' | null>(null);
  useEffect(() => {
    if (focusAdd === null) return;
    setFocusAdd(null);
    (focusAdd === 'automation' ? addAutomationRef : addRef).current?.focus();
  }, [focusAdd]);

  if (!ctx || !automationRulesListed(ctx)) return null;
  const mine = rulesFor(rules, target);
  // WhatsApp follows one outcome only: a campaign's own change has no customer (MV26), and any
  // finished call has a list of its own (`AfterEachCallRules`).
  const outcome = target.kind === 'code' || target.kind === 'unanswered' ? target : null;
  const campaign = target.kind === 'campaign';
  const phrase = campaign ? what : `after ${what}`;
  const name = campaign ? `Automations ${what}` : `WhatsApp and automations after ${what}`;

  if (ctx.gate.state !== 'ready') {
    if (!gateLine && mine.length === 0) return null;
    return (
      <div className={styles.block} data-testid={testId}>
        {/* A campaign's own changes say their gate once, in their own list (`CampaignAutomationRules`). */}
        {gateLine ? <GateLine gate={ctx.gate} /> : null}
        {/* No link, so no list of automations: each by the name its rule keeps. */}
        {mine.map(({ rule }) => (
          <p key={rule.id} className={styles.note}>{ruleSummary(rule)} It is kept as it is.</p>
        ))}
      </div>
    );
  }

  const full = rules.length >= AGENCY_AUTOMATION_LIMITS.rules_per_campaign;
  const replace = (index: number, rule: AgencyAutomationRule) => onRulesChange(rules.map((r, i) => (i === index ? rule : r)));
  const fullId = full ? `${testId ?? 'rules'}-full` : undefined;
  const add = (rule: AgencyAutomationRule) => {
    setAdded(rule.id);
    onRulesChange([...rules, rule]);
  };

  return (
    <div className={styles.block} role="group" aria-label={name} data-testid={testId}>
      {mine.map(({ rule, index }) => {
        const common = {
          rule,
          index,
          onChange: (next: AgencyAutomationRule) => replace(index, next),
          onRemove: () => {
            onRulesChange(rules.filter((_, i) => i !== index));
            setFocusAdd(rule.action.kind === 'run_automation' ? 'automation' : 'whatsapp');
          },
          live,
          server,
          autoFocus: rule.id === added,
          // Focus is put on a rule once, as it is added: an editor opened again later does not take it.
          onAutoFocused: () => setAdded(null),
        };
        return rule.action.kind === 'run_automation'
          ? <AutomationRuleEditor key={rule.id} {...common} what={phrase} />
          : <WhatsAppRuleEditor key={rule.id} {...common} what={what} />;
      })}
      <div className={styles.addRow}>
        {outcome ? (
          <AddRuleButton
            buttonRef={addRef} disabled={full} label={`Then send WhatsApp after ${what}`} describedBy={fullId}
            onAdd={() => add(newWhatsappRule(outcome, what))} testId={testId ? `${testId}-add` : undefined}
            icon={<MessageCircle size={14} aria-hidden="true" />} text="Then send WhatsApp"
          />
        ) : null}
        {/* The visible words lead the name (WCAG 2.5.3). */}
        <AddRuleButton
          buttonRef={addAutomationRef} disabled={full} label={`Then run automation ${phrase}`} describedBy={fullId}
          onAdd={() => add(newAutomationRule(target, what))} testId={testId ? `${testId}-add-automation` : undefined}
          icon={<Workflow size={14} aria-hidden="true" />} text="Then run automation"
        />
      </div>
      {full ? (
        <p className={styles.note} id={fullId}>
          {RULE_COPY.tooMany}
        </p>
      ) : null}
    </div>
  );
}

/** A button that adds one rule to this outcome or change: its visible words, its accessible name, its icon. */
function AddRuleButton({ buttonRef, disabled, label, describedBy, onAdd, testId, icon, text }: {
  buttonRef: Ref<HTMLButtonElement>;
  disabled: boolean;
  label: string;
  describedBy: string | undefined;
  onAdd: () => void;
  testId: string | undefined;
  icon: ReactNode;
  text: string;
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
      className={styles.addBtn}
      disabled={disabled}
      aria-label={label}
      aria-describedby={describedBy}
      onClick={onAdd}
      data-testid={testId}
    >
      {icon} {text}
    </button>
  );
}

/** The line shown in the editor's place without a usable link (MV94); `purpose` words what a link is for. */
export function GateLine({ gate, purpose = 'whatsapp' }: { gate: AutomationGate; purpose?: 'whatsapp' | 'automation' | 'each_call' }) {
  const lead = purpose === 'automation' ? 'To start a MagickVoice automation when the campaign changes,'
    : purpose === 'each_call' ? 'To run a MagickVoice automation after each call,'
    : 'To send a WhatsApp message or start an automation after an outcome,';
  if (gate.state === 'unknown') {
    return (
      <div data-testid="automation-gate-unknown">
        <ErrorAlert message={`Could not check whether this account is connected to MagickVoice. ${gate.message}`.trim()} onRetry={gate.retry} />
      </div>
    );
  }
  if (gate.state === 'not_linked') {
    return gate.canLink ? (
      <p className={styles.note} data-testid="automation-gate-not-linked">
        {lead} connect MagickVoice in{' '}
        <Link to={INTEGRATIONS_SETTINGS_PATH}>Settings › Integrations</Link>.
      </p>
    ) : (
      <p className={styles.note} data-testid="automation-gate-not-linked">
        {lead} an account admin connects MagickVoice in Settings › Integrations.
      </p>
    );
  }
  return null;
}

/**
 * The rules this editor does not edit (MV86, amended by MV140): a rule over several outcomes, a
 * WhatsApp rule on a campaign trigger, the automatic close, a code no button has. Each is shown
 * read-only, in words, and saved exactly as it is; Remove takes one away on purpose, never by
 * accident. Shown with the flag on, linked or not.
 */
export function OtherAutomationRules({ rules, dispositions, onRulesChange, live, server }: RulesListProps & {
  dispositions: readonly AgencyDispositionEntry[];
}) {
  const ctx = useAutomationEditorContext();
  if (!ctx || !automationRulesListed(ctx)) return null;
  const others = otherRules(rules, dispositions);
  if (others.length === 0) return null;
  const messages = { ...live, ...server };
  return (
    <div className={styles.block} data-testid="other-automation-rules">
      <p className={styles.blockTitle}>Other automation rules</p>
      <p className={styles.note}>These rules were set up outside this screen. They cannot be changed here, and are kept as they are when you save.</p>
      <ul className={styles.others}>
        {others.map(({ rule, index }) => {
          const words = automationRuleWords(rule, dispositions, ctx.automationName);
          const at = ruleAt(index);
          const said = Object.entries(messages).filter(([path]) => isRulePath(path, index));
          const errorId = `${at}-errors`;
          return (
            <li key={`${rule.id}-${index}`} className={styles.other} data-testid={`other-rule-${index}`}>
              <span className={styles.otherName}>{rule.name?.trim() || rule.id}{rule.enabled ? '' : ' (switched off)'}</span>
              <span className={styles.note}>{words.what}</span>
              {words.note ? (
                <span className={styles.note} data-testid={`other-rule-note-${index}`}>{words.note}</span>
              ) : null}
              <div id={errorId}>
                {said.map(([path, message]) => (
                  <FieldError key={path} id={`${errorId}-${path.replace(/[^A-Za-z0-9_]/g, '_')}`} message={message} className="error-text" announce={path in server} />
                ))}
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label={`Remove the rule ${rule.name?.trim() || rule.id}`}
                  aria-describedby={said.length > 0 ? said.map(([path]) => `${errorId}-${path.replace(/[^A-Za-z0-9_]/g, '_')}`).join(' ') : undefined}
                  onClick={() => onRulesChange(rules.filter((_, i) => i !== index))}
                  data-testid={`other-rule-remove-${index}`}
                >
                  <Trash2 size={14} aria-hidden="true" /> Remove rule
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
