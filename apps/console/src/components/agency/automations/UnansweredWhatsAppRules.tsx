import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { AGENCY_AUTO_DISPOSITION_OUTCOMES } from '../../../types/agency-campaign';
import { OUTCOME_LABELS } from '../../../utils/agencyCampaignConfigForm';
import { automationRulesListed, useAutomationEditorContext } from './AutomationEditorContext';
import { GateLine } from './OutcomeWhatsAppRules';
import { OutcomeRulesList } from './OutcomeRulesList';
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
  if (!ctx || !automationRulesListed(ctx)) return null;
  const gate = ctx.gate;
  // Without a usable link, only the outcomes that already have a message are listed.
  const listed = AGENCY_AUTO_DISPOSITION_OUTCOMES.filter(
    (outcome) => gate.state === 'ready' || rulesFor(rules, { kind: 'unanswered', outcome }).length > 0,
  );
  if (gate.state !== 'ready' && listed.length === 0 && !gateLine) return null;
  return (
    <div className={styles.block} data-testid="unanswered-whatsapp">
      <h3 className={styles.blockTitle}>WhatsApp or an automation after an unanswered call</h3>
      <p className={styles.note}>
        Send the customer a WhatsApp message, or start a MagickVoice automation, when a call ends this way. It happens once per call, within the campaign’s calling hours.
      </p>
      {gateLine ? <GateLine gate={ctx.gate} /> : null}
      <OutcomeRulesList
        items={listed.map((outcome) => ({
          key: outcome, label: OUTCOME_LABELS[outcome], target: { kind: 'unanswered', outcome }, testId: `unanswered-whatsapp-${outcome}`,
        }))}
        rules={rules}
        onRulesChange={onRulesChange}
        live={live}
        server={server}
      />
    </div>
  );
}
