import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { RuleTarget } from '../../../utils/integrations/automationRuleForm';
import { OutcomeWhatsAppRules } from './OutcomeWhatsAppRules';
import styles from './AutomationRules.module.css';

/** One outcome of an {@link OutcomeRulesList}: its name, what its messages follow, its test id. */
export interface OutcomeRulesItem {
  key: string;
  label: string;
  /** What the editors' legends and buttons say it is ("when the campaign is paused"); the label when left out. */
  what?: string;
  target: RuleTarget;
  testId: string;
}

/**
 * A list of outcomes, each with its WhatsApp messages and "Then send WhatsApp" (MV85): the
 * account template's buttons and the unanswered outcomes, which both list outcomes by name rather
 * than on a button's row. The gate's line is said once by whoever holds the list.
 */
export function OutcomeRulesList({ items, rules, onRulesChange, live, server }: {
  items: readonly OutcomeRulesItem[];
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
}) {
  if (items.length === 0) return null;
  return (
    <ul className={styles.unanswered}>
      {items.map((item) => (
        <li key={item.key} className={styles.unansweredRow}>
          <span className={styles.otherName}>{item.label}</span>
          <OutcomeWhatsAppRules
            target={item.target}
            what={item.what ?? item.label}
            rules={rules}
            onRulesChange={onRulesChange}
            live={live}
            server={server}
            testId={item.testId}
            gateLine={false}
          />
        </li>
      ))}
    </ul>
  );
}
