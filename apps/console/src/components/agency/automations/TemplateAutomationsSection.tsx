import { useMemo } from 'react';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import { useAutomationEditorContext } from './AutomationEditorContext';
import { GateLine, OtherAutomationRules, OutcomeWhatsAppRules } from './OutcomeWhatsAppRules';
import { UnansweredWhatsAppRules } from './UnansweredWhatsAppRules';
import { rulesFor } from '../../../utils/integrations/automationRuleForm';
import styles from './AutomationRules.module.css';

/**
 * An account template's Automations section (MV34, CT24): the same editor as campaign pages, one
 * "Then send WhatsApp" per outcome of the template's buttons (its own, or the ones it follows),
 * then the unanswered outcomes, then the rules the editor does not edit. With the flag off the
 * section is not shown at all (`templateSectionKeys`); without a link the gate's line stands in
 * for the editor and the rules it holds are kept.
 */
export function TemplateAutomationsSection({ dispositions, rules, onRulesChange, liveErrors, serverErrors }: {
  dispositions: readonly AgencyDispositionEntry[];
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  liveErrors: Readonly<Record<string, string>>;
  serverErrors: Readonly<Record<string, string>>;
}) {
  const ctx = useAutomationEditorContext();
  const live = useMemo(() => onlyRules(liveErrors), [liveErrors]);
  const server = useMemo(() => onlyRules(serverErrors), [serverErrors]);
  if (!ctx || ctx.gate.state === 'off') return null;
  if (ctx.gate.state === 'checking') return <p className={styles.status} role="status">Checking the link to MagickVoice…</p>;
  const ready = ctx.gate.state === 'ready';
  // One row per code, as the station files it (the first entry with it).
  const buttons = dispositions.filter((d, i) => dispositions.findIndex((e) => e.code === d.code) === i);
  const shown = ready ? buttons : buttons.filter((d) => rulesFor(rules, { kind: 'code', code: d.code }).length > 0);
  return (
    <div className={styles.block} data-testid="template-automations">
      <p className={styles.note}>
        A WhatsApp message to the customer after the outcomes below. Every campaign made from this template starts with them.
      </p>
      {ready ? null : <GateLine gate={ctx.gate} />}
      {shown.length > 0 ? (
        <ul className={styles.unanswered}>
          {shown.map((entry) => (
            <li key={entry.code} className={styles.unansweredRow}>
              <span className={styles.otherName}>{entry.label.trim() || entry.code}</span>
              <OutcomeWhatsAppRules
                target={{ kind: 'code', code: entry.code }}
                what={entry.label.trim() || entry.code}
                rules={rules}
                onRulesChange={onRulesChange}
                live={live}
                server={server}
                testId={`template-whatsapp-${entry.code}`}
                gateLine={false}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <UnansweredWhatsAppRules rules={rules} onRulesChange={onRulesChange} live={live} server={server} gateLine={false} />
      <OtherAutomationRules rules={rules} dispositions={dispositions} onRulesChange={onRulesChange} live={live} server={server} />
    </div>
  );
}

function onlyRules(errors: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(errors).filter(([field]) => field.startsWith('automation_rules')));
}
