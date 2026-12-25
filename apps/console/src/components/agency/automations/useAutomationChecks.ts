import { useEffect, useMemo, useRef, useState } from 'react';
import { AGENCY_AUTOMATION_SUMMARY_STATE_WORDS } from '@magick-agency/contracts/api/agency/integrations';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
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

type CheckedCampaign = Pick<AgencyCampaign, 'id' | 'status' | 'automation_rules'>;

const NO_CHECKS: AgencyCampaignAutomationCheck[] = [];

/**
 * The campaign's automation checks (MV168, MV180), for its pages' "Needs attention" and its closed
 * rules in Settings: read once and again at most every minute as the page re-reads the campaign
 * (`asOf`), or as soon as its rules were saved; none for a campaign that has ended, with no
 * automation rule switched on, the flag off, or below `agency.supervise` (the read's floor). A
 * failed read is no check.
 */
export function useAutomationChecks(campaign: CheckedCampaign | null, role: Role | undefined, asOf: Date | null): AgencyCampaignAutomationCheck[] {
  const { tenantId, accountId } = useTenant();
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const [answer, setAnswer] = useState<{ campaignId: string; checks: AgencyCampaignAutomationCheck[] } | null>(null);
  const last = useRef<{ campaignId: string; rules: string; at: number } | null>(null);
  const id = campaign?.id;
  const wanted = id !== undefined && flagOn && hasPermission(role, 'agency.supervise') && !isTerminalCampaignStatus(campaign!.status)
    && (campaign!.automation_rules ?? []).some((rule) => rule.enabled && rule.action.kind === 'run_automation');
  /** The rules saved now: the last answer was about others when they differ. */
  const rules = JSON.stringify(campaign?.automation_rules ?? []);

  useEffect(() => {
    if (!wanted || !tenantId || !accountId) return;
    if (last.current?.campaignId === id && last.current.rules === rules && Date.now() - last.current.at < REREAD_MS) return;
    const mine = { campaignId: id, rules, at: Date.now() };
    last.current = mine;
    getCampaignAutomationChecks(id, tenantId, accountId)
      .then((res) => { if (last.current === mine) setAnswer({ campaignId: id, checks: res.rules }); })
      .catch(() => { /* Nothing to say: the next read may answer. */ });
  }, [wanted, id, tenantId, accountId, asOf, rules]);

  return wanted && answer?.campaignId === id ? answer.checks : NO_CHECKS;
}

/**
 * What is wrong with `rule`'s automation, in the server's words, or null: only for a rule switched
 * on, and while it still starts the automation that was checked.
 */
export function ruleAttention(rule: AgencyAutomationRule, checks: readonly AgencyCampaignAutomationCheck[]): string | null {
  if (!rule.enabled || rule.action.kind !== 'run_automation') return null;
  const { automation_id } = rule.action;
  const check = checks.find((c) => c.rule_id === rule.id && c.automation_id === automation_id);
  const words = check ? attentionWords(check) : [];
  return words.length > 0 ? `Needs attention: ${words.join(' ')}` : null;
}

/** {@link ruleAttention} of any rule on campaign Settings, kept while the checks are the same. */
export function useRuleAttention(campaign: CheckedCampaign | null, role: Role | undefined, asOf: Date | null): (rule: AgencyAutomationRule) => string | null {
  const checks = useAutomationChecks(campaign, role, asOf);
  return useMemo(() => (rule: AgencyAutomationRule) => ruleAttention(rule, checks), [checks]);
}
