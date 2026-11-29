import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { AGENCY_AUTO_DISPOSITION_OUTCOMES } from '../../../types/agency-campaign';
import { OUTCOME_LABELS } from '../../../utils/agencyCampaignConfigForm';
import { useAutomationEditorContext } from './AutomationEditorContext';
import { GateLine, OutcomeWhatsAppRules } from './OutcomeWhatsAppRules';
import { rulesFor } from '../../../utils/integrations/automationRuleForm';
import styles from './AutomationRules.module.css';

/**
 * WhatsApp after an unanswered call (MV22, CS23): "Then send WhatsApp" on each outcome of the
 * unanswered set (`call.unanswered`, one outcome per rule), under Purpose & buttons' Advanced, in
 * "When a call is not answered", beside the automatic outcomes those calls are filed as. The
 * values offered are the catalogue's for `call.unanswered` (MV65: no notes, call-back or promise).
 */
export function UnansweredWhatsAppRules({ rules, onRulesChange, live, server, gateLine = true }: {
  /** Say the gate's line here; a section that says it once above leaves it out. */
  gateLine?: boolean;
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
}) {
  const ctx = useAutomationEditorContext();
  if (!ctx || ctx.gate.state === 'off' || ctx.gate.state === 'checking') return null;
  const gate = ctx.gate;
  // Without a usable link, only the outcomes that already have a message are listed.
  const listed = AGENCY_AUTO_DISPOSITION_OUTCOMES.filter(
    (outcome) => gate.state === 'ready' || rulesFor(rules, { kind: 'unanswered', outcome }).length > 0,
  );
  if (gate.state !== 'ready' && listed.length === 0 && !gateLine) return null;
  return (
    <div className={styles.block} data-testid="unanswered-whatsapp">
      <h3 className={styles.blockTitle}>WhatsApp after an unanswered call</h3>
      <p className={styles.note}>
        Send the customer a WhatsApp message when a call ends this way. It is sent once per call, within the campaign’s calling hours.
      </p>
      {gateLine ? <GateLine gate={ctx.gate} /> : null}
      <ul className={styles.unanswered}>
        {listed.map((outcome) => (
          <li key={outcome} className={styles.unansweredRow}>
            <span className={styles.otherName}>{OUTCOME_LABELS[outcome]}</span>
            <OutcomeWhatsAppRules
              target={{ kind: 'unanswered', outcome }}
              what={OUTCOME_LABELS[outcome]}
              rules={rules}
              onRulesChange={onRulesChange}
              live={live}
              server={server}
              testId={`unanswered-whatsapp-${outcome}`}
              gateLine={false}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
