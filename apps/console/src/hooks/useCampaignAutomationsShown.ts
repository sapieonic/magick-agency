import { useCampaignTabBadge } from './useCampaignTabBadges';
import { useFeatureFlagEnabled } from './useFeatureFlagEnabled';
import { AUTOMATIONS_FLAG } from '../utils/integrations/automationsFlag';
import { hasPermission } from '../utils/permissions';
import type { Role } from '../types/auth';

/**
 * Whether a campaign's automation runs are offered (MV-RL7): the Automations tab in the bar and a
 * call's runs on its Call page. With `agency_automations_enabled` on, always (nothing is read for
 * it). Off, only when the campaign has a run, from one one-row read of the run log shared by every
 * campaign screen (`useCampaignTabBadge('automationRuns')`): runs exist only where the flag was on,
 * and what was sent stays readable when it goes off. Never below `agency.supervise`, the run log's
 * floor. `false` until the read answers, and when it fails.
 */
export function useCampaignAutomationsShown(campaignId: string, role: Role | undefined): boolean {
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const supervisor = hasPermission(role, 'agency.supervise');
  const runs = useCampaignTabBadge('automationRuns', campaignId, supervisor && !flagOn);
  return supervisor && (flagOn || (runs ?? 0) > 0);
}
