import { useMemo } from 'react';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import { useAutomationEditorContext } from './AutomationEditorContext';
import { GateLine, OtherAutomationRules } from './OutcomeWhatsAppRules';
import { OutcomeRulesList } from './OutcomeRulesList';
import { UnansweredWhatsAppRules } from './UnansweredWhatsAppRules';
import { AfterEachCallRules } from './AfterEachCallRules';
import { CampaignAutomationRules } from './CampaignAutomationRules';
import { firstOfCode, onlyRuleErrors, rulesFor } from '../../../utils/integrations/automationRuleForm';
import styles from './AutomationRules.module.css';

/**
 * An account template's Automations section (MV34, CT24): the same editor as campaign pages, "After
 * each call" (MV176), then one
 * "Then send WhatsApp" per outcome of the template's buttons (its own, or the ones it follows),
 * then the unanswered outcomes, then the campaign's own changes (paused, stopped, completed: "Then
 * run automation" only, MV145; in the template they sit in this one section, which a template sets
 * whole, CT2, rather than under Agents & timing as on a campaign), then the rules the editor does
 * not edit. With the flag off the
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
  const live = useMemo(() => onlyRuleErrors(liveErrors), [liveErrors]);
  const server = useMemo(() => onlyRuleErrors(serverErrors), [serverErrors]);
  if (!ctx || ctx.gate.state === 'off') return null;
  if (ctx.gate.state === 'checking') return <p className={styles.status} role="status">Checking the link to MagickVoice…</p>;
  const ready = ctx.gate.state === 'ready';
  // One row per code, as the station files it (the first entry with it).
  const buttons = firstOfCode(dispositions);
  const shown = ready ? buttons : buttons.filter((d) => rulesFor(rules, { kind: 'code', code: d.code }).length > 0);
  return (
    <div className={styles.block} data-testid="template-automations">
      <p className={styles.note}>
        MagickVoice automations after each call, a WhatsApp message to the customer or an automation after the outcomes below, and automations when the campaign changes. Every campaign made from this template starts with them.
      </p>
      {ready ? null : <GateLine gate={ctx.gate} />}
      <AfterEachCallRules rules={rules} onRulesChange={onRulesChange} dispositions={dispositions} live={live} server={server} gateLine={false} />
      <OutcomeRulesList
        items={shown.map((entry) => ({
          key: entry.code, label: entry.label.trim() || entry.code, target: { kind: 'code', code: entry.code }, testId: `template-whatsapp-${entry.code}`,
        }))}
        rules={rules}
        onRulesChange={onRulesChange}
        live={live}
        server={server}
      />
      <UnansweredWhatsAppRules rules={rules} onRulesChange={onRulesChange} live={live} server={server} gateLine={false} />
      <CampaignAutomationRules
        rules={rules}
        onRulesChange={onRulesChange}
        live={live}
        server={server}
        title="When a campaign made from this template changes"
        testId="template-campaign-automations"
        gateLine={false}
      />
      <OtherAutomationRules rules={rules} dispositions={dispositions} onRulesChange={onRulesChange} live={live} server={server} />
    </div>
  );
}
