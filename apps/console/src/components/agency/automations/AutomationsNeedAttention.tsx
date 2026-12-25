import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import type { AgencyCampaign } from '../../../types/agency-campaign';
import type { Role } from '../../../types/auth';
import { hasPermission } from '../../../utils/permissions';
import { attentionWords, useAutomationChecks } from './useAutomationChecks';
import strip from '../CampaignHealthStrip.module.css';

/**
 * "Needs attention" on a campaign's pages (`docs/integrations.md` MV180): the automations its rules
 * run that cannot do all they should now, each with the server's words. Read once and again at most
 * every minute as the page re-reads the campaign; only for a campaign that has not ended, with an
 * automation rule switched on, the flag on, and `agency.supervise` (the read's floor). A failed read
 * says nothing: it is no problem of the campaign's.
 */
export function AutomationsNeedAttention({ campaign, role, asOf }: {
  campaign: Pick<AgencyCampaign, 'id' | 'status' | 'automation_rules'>;
  role: Role | undefined;
  /** When the page last read the campaign: a new time may read the checks again. */
  asOf: Date | null;
}) {
  const checks = useAutomationChecks(campaign, role, asOf);
  const { id } = campaign;
  const wrong = checks.map((check) => ({ check, words: attentionWords(check) })).filter(({ words }) => words.length > 0);
  if (wrong.length === 0) return null;
  const ruleName = (ruleId: string) => campaign.automation_rules?.find((rule) => rule.id === ruleId)?.name?.trim();
  return (
    <div className={strip.wrap}>
      <section className={strip.diagnosis} aria-label="Automations that need attention" aria-live="polite" data-testid="automations-need-attention">
        <span className={strip.diagnosisIcon} aria-hidden="true"><AlertTriangle size={18} /></span>
        <div className={strip.diagnosisBody}>
          <p className={strip.headline}>
            {wrong.length === 1 ? 'Needs attention: an automation of this campaign' : `Needs attention: ${wrong.length} automations of this campaign`}
          </p>
          <ul className={strip.othersList}>
            {wrong.map(({ check, words }) => (
              <li key={check.rule_id} data-testid={`automation-attention-${check.rule_id}`}>
                <strong>{check.automation_name ?? ruleName(check.rule_id) ?? 'An automation'}</strong>: {words.join(' ')}
              </li>
            ))}
          </ul>
        </div>
        {hasPermission(role, 'agency.campaigns.write') ? (
          <div className={strip.diagnosisActions}>
            <Link className={strip.diagnosisAction} to={`/agency/campaigns/${id}/settings#wrap-up`}>Open the rules</Link>
          </div>
        ) : null}
      </section>
    </div>
  );
}
