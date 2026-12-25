import {
  AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS,
  type AgencyAutomationCampaignTriggerKind,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import { automationRulesListed, useAutomationEditorContext } from './AutomationEditorContext';
import { GateLine } from './OutcomeWhatsAppRules';
import { OutcomeRulesList } from './OutcomeRulesList';
import { isCampaignRule, ruleSummary, rulesFor } from '../../../utils/integrations/automationRuleForm';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { AUTOMATIONS_FLAG } from '../../../utils/integrations/automationsFlag';
import styles from './AutomationRules.module.css';

/** Each campaign trigger as its row says it, and as the editor's legend continues it. */
export const CAMPAIGN_TRIGGER_ROWS: Readonly<Record<AgencyAutomationCampaignTriggerKind, { label: string; phrase: string }>> = {
  'campaign.paused': { label: 'When this campaign is paused', phrase: 'when the campaign is paused' },
  'campaign.stopped': { label: 'When this campaign is stopped', phrase: 'when the campaign is stopped' },
  'campaign.completed': { label: 'When this campaign is completed', phrase: 'when the campaign is completed' },
};

/**
 * The campaign's own changes (MV145, CS26): "When this campaign is paused / stopped / completed",
 * each with "Then run automation" only (MV26: a campaign trigger has no customer, so no WhatsApp and
 * no conditions), its values limited to the campaign's facts (its name, what it did, and on a pause
 * why: the server's catalogue for that trigger, `factAllowedOn`). Under Agents & timing's Advanced
 * on New campaign and campaign Settings, and at the end of an account template's Automations
 * section. Nothing with the flag off; without a link, the gate's line and the rules it holds, kept.
 */
export function CampaignAutomationRules({
  rules, onRulesChange, live, server, testId = 'campaign-automations', title = 'Automations when the campaign changes', gateLine = true,
}: {
  /** Say the gate's line here; a section that says it once above leaves it out. */
  gateLine?: boolean;
  rules: readonly AgencyAutomationRule[];
  onRulesChange: (next: AgencyAutomationRule[]) => void;
  live: Readonly<Record<string, string>>;
  server: Readonly<Record<string, string>>;
  testId?: string;
  title?: string;
}) {
  const ctx = useAutomationEditorContext();
  if (!ctx || !automationRulesListed(ctx)) return null;
  const ready = ctx.gate.state === 'ready';
  const listed = AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS.filter(
    (trigger) => ready || rulesFor(rules, { kind: 'campaign', trigger }).length > 0,
  );
  if (!ready && !gateLine && listed.length === 0) return null;
  return (
    <div className={styles.block} data-testid={testId}>
      <h3 className={styles.blockTitle}>{title}</h3>
      <p className={styles.note}>
        Start a MagickVoice automation when the campaign is paused, stopped or completed. It gets the campaign’s name, what it did and, on a pause, why.
      </p>
      {ready || !gateLine ? null : <GateLine gate={ctx.gate} purpose="automation" />}
      <OutcomeRulesList
        items={listed.map((trigger) => ({
          key: trigger,
          label: CAMPAIGN_TRIGGER_ROWS[trigger].label,
          what: CAMPAIGN_TRIGGER_ROWS[trigger].phrase,
          target: { kind: 'campaign', trigger },
          testId: `campaign-automation-${trigger.slice('campaign.'.length)}`,
        }))}
        rules={rules}
        onRulesChange={onRulesChange}
        live={live}
        server={server}
      />
    </div>
  );
}

/**
 * The campaign's own changes for a reader who cannot edit the campaign (MV145): each rule in words,
 * read-only ("When this campaign is paused: Then starts the MagickVoice automation ‘Tell the team’."), with
 * the automations flag on. Nothing is read: the editor's reads are for whoever edits (MV77).
 */
export function CampaignAutomationSummaries({ rules }: { rules: readonly AgencyAutomationRule[] }) {
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const mine = rules.filter((rule) => isCampaignRule(rule));
  if (!flagOn || mine.length === 0) return null;
  return (
    <div className={styles.block} data-testid="campaign-automations-read-only">
      <h3 className={styles.blockTitle}>Automations when the campaign changes</h3>
      <ul className={styles.others}>
        {mine.map((rule) => {
          const row = CAMPAIGN_TRIGGER_ROWS[rule.trigger.kind as AgencyAutomationCampaignTriggerKind];
          return (
            <li key={rule.id} className={styles.other}>
              <span className={styles.otherName}>{rule.name?.trim() || rule.id}</span>
              <span className={styles.note}>{`${row?.label ?? rule.trigger.kind}: ${ruleSummary(rule)}`}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
