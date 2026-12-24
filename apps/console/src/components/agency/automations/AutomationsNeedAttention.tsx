import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { AGENCY_AUTOMATION_SUMMARY_STATE_WORDS } from '@magick-agency/contracts/api/agency/integrations';
import type { AgencyCampaign } from '../../../types/agency-campaign';
import type { AgencyCampaignAutomationCheck } from '../../../types/integrations';
import type { Role } from '../../../types/auth';
import { getCampaignAutomationChecks } from '../../../api/automationRuns';
import { useTenant } from '../../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { AUTOMATIONS_FLAG } from '../../../utils/integrations/automationsFlag';
import { isTerminalCampaignStatus } from '../../../utils/agencyCampaignControls';
import { hasPermission } from '../../../utils/permissions';
import { problemWords } from './AutomationSummaryView';
import strip from '../CampaignHealthStrip.module.css';

/** The server's answer is up to a minute old, so asking sooner learns nothing (MV168). */
const REREAD_MS = 60_000;

/**
 * What one check says, in the server's words, or nothing: only a problem found, or an automation
 * switched off, needs attention. One MagickVoice did not describe, or that could not be checked just
 * now, is no problem of the campaign's.
 */
export function attentionWords(check: AgencyCampaignAutomationCheck): string[] {
  const problems = check.problems.map(problemWords);
  return check.state === 'paused' ? [AGENCY_AUTOMATION_SUMMARY_STATE_WORDS.paused, ...problems] : problems;
}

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
  const { tenantId, accountId } = useTenant();
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const [answer, setAnswer] = useState<{ campaignId: string; checks: AgencyCampaignAutomationCheck[] } | null>(null);
  const last = useRef<{ campaignId: string; at: number } | null>(null);
  const { id } = campaign;
  const wanted = flagOn && hasPermission(role, 'agency.supervise') && !isTerminalCampaignStatus(campaign.status)
    && (campaign.automation_rules ?? []).some((rule) => rule.enabled && rule.action.kind === 'run_automation');

  useEffect(() => {
    if (!wanted || !tenantId || !accountId) return;
    if (last.current?.campaignId === id && Date.now() - last.current.at < REREAD_MS) return;
    const mine = { campaignId: id, at: Date.now() };
    last.current = mine;
    getCampaignAutomationChecks(id, tenantId, accountId)
      .then((res) => { if (last.current === mine) setAnswer({ campaignId: id, checks: res.rules }); })
      .catch(() => { /* Nothing to say: the next read may answer. */ });
  }, [wanted, id, tenantId, accountId, asOf]);

  const checks = wanted && answer?.campaignId === id ? answer.checks : [];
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
