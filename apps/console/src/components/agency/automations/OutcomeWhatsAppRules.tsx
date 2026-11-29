import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { MessageCircle, Trash2 } from 'lucide-react';
import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import { FieldError } from '../../common/FieldError';
import {
  newWhatsappRule,
  otherRules,
  ruleAt,
  rulesFor,
  ruleSummary,
  type RuleTarget,
} from '../../../utils/integrations/automationRuleForm';
import { automationRuleWords } from '../../../utils/integrations/automationRuleWords';
import { useAutomationEditorContext, type AutomationGate } from './AutomationEditorContext';
import { WhatsAppRuleEditor } from './WhatsAppRuleEditor';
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
 * "Then send WhatsApp" for one outcome (MV85, MV87): the WhatsApp messages sent after it, each in
 * its own editor, and the button that adds one. A message is one rule naming this one outcome.
 * Rendered only where the page gives the editor's state; with the flag off it is nothing, and
 * without a link it is one line pointing to Settings › Integrations (MV94).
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
  /** The outcome in words: the button's name, or the unanswered outcome's label. */
  what: string;
  testId?: string;
}) {
  const ctx = useAutomationEditorContext();
  const [added, setAdded] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const [focusAdd, setFocusAdd] = useState(false);
  useEffect(() => {
    if (!focusAdd) return;
    setFocusAdd(false);
    addRef.current?.focus();
  }, [focusAdd]);

  if (!ctx || ctx.gate.state === 'off' || ctx.gate.state === 'checking') return null;
  const mine = rulesFor(rules, target);
  const name = `WhatsApp after ${what}`;

  if (ctx.gate.state !== 'ready') {
    if (!gateLine && mine.length === 0) return null;
    return (
      <div className={styles.block} data-testid={testId}>
        {gateLine ? <GateLine gate={ctx.gate} /> : null}
        {mine.map(({ rule }) => (
          <p key={rule.id} className={styles.note}>{ruleSummary(rule)} It is kept as it is.</p>
        ))}
      </div>
    );
  }

  const full = rules.length >= AGENCY_AUTOMATION_LIMITS.rules_per_campaign;
  const replace = (index: number, rule: AgencyAutomationRule) => onRulesChange(rules.map((r, i) => (i === index ? rule : r)));

  return (
    <div className={styles.block} role="group" aria-label={name} data-testid={testId}>
      {mine.map(({ rule, index }) => (
        <WhatsAppRuleEditor
          key={rule.id}
          rule={rule}
          index={index}
          what={what}
          onChange={(next) => replace(index, next)}
          onRemove={() => {
            onRulesChange(rules.filter((_, i) => i !== index));
            setFocusAdd(true);
          }}
          live={live}
          server={server}
          autoFocus={rule.id === added}
          // Focus is put on a message once, as it is added: an editor opened again later does not take it.
          onAutoFocused={() => setAdded(null)}
        />
      ))}
      <button
        type="button"
        ref={addRef}
        className={styles.addBtn}
        disabled={full}
        aria-label={`Then send WhatsApp after ${what}`}
        aria-describedby={full ? `${testId ?? 'rules'}-full` : undefined}
        onClick={() => {
          const rule = newWhatsappRule(target, what);
          setAdded(rule.id);
          onRulesChange([...rules, rule]);
        }}
        data-testid={testId ? `${testId}-add` : undefined}
      >
        <MessageCircle size={14} aria-hidden="true" /> Then send WhatsApp
      </button>
      {full ? (
        <p className={styles.note} id={`${testId ?? 'rules'}-full`}>
          A campaign can have up to {AGENCY_AUTOMATION_LIMITS.rules_per_campaign} automation rules.
        </p>
      ) : null}
    </div>
  );
}

/** The line shown in the editor's place without a usable link (MV94). */
export function GateLine({ gate }: { gate: AutomationGate }) {
  if (gate.state === 'unknown') {
    return (
      <p className={styles.readError} role="alert" data-testid="automation-gate-unknown">
        <span>Could not check whether this account is connected to MagickVoice. {gate.message}</span>
        <button type="button" className="btn-secondary" onClick={gate.retry}>Try again</button>
      </p>
    );
  }
  if (gate.state === 'not_linked') {
    return gate.canLink ? (
      <p className={styles.note} data-testid="automation-gate-not-linked">
        To send a WhatsApp message after an outcome, connect MagickVoice in{' '}
        <Link to={INTEGRATIONS_SETTINGS_PATH}>Settings › Integrations</Link>.
      </p>
    ) : (
      <p className={styles.note} data-testid="automation-gate-not-linked">
        To send a WhatsApp message after an outcome, an account admin connects MagickVoice in Settings › Integrations.
      </p>
    );
  }
  return null;
}

/**
 * The rules this editor does not edit (MV86): a `run_automation` (phase 3's, MV75), a rule over
 * several outcomes, a campaign trigger, the automatic close, a code no button has. Each is shown
 * read-only, in words, and saved exactly as it is; Remove takes one away on purpose, never by
 * accident. Shown with the flag on, linked or not.
 */
export function OtherAutomationRules({ rules, dispositions, onRulesChange, live, server }: RulesListProps & {
  dispositions: readonly AgencyDispositionEntry[];
}) {
  const ctx = useAutomationEditorContext();
  if (!ctx || ctx.gate.state === 'off' || ctx.gate.state === 'checking') return null;
  const others = otherRules(rules, dispositions);
  if (others.length === 0) return null;
  const messages = { ...live, ...server };
  return (
    <div className={styles.block} data-testid="other-automation-rules">
      <p className={styles.blockTitle}>Other automation rules</p>
      <p className={styles.note}>These rules were set up outside this screen. They cannot be changed here, and are kept as they are when you save.</p>
      <ul className={styles.others}>
        {others.map(({ rule, index }) => {
          const words = automationRuleWords(rule, dispositions);
          const at = ruleAt(index);
          const said = Object.entries(messages).filter(([path]) => path === at || path.startsWith(`${at}.`) || path.startsWith(`${at}[`));
          const errorId = `${at}-errors`;
          return (
            <li key={`${rule.id}-${index}`} className={styles.other} data-testid={`other-rule-${index}`}>
              <span className={styles.otherName}>{rule.name?.trim() || rule.id}{rule.enabled ? '' : ' (switched off)'}</span>
              <span className={styles.note}>{words.what}</span>
              {words.notAvailable ? (
                <span className={styles.note} data-testid={`other-rule-not-available-${index}`}>{words.notAvailable}</span>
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
