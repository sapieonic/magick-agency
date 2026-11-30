import { useCampaignTabBadge } from './useCampaignTabBadges';
import { useFeatureFlags } from '../contexts/FeatureFlagsContext';
import { AUTOMATIONS_FLAG } from '../utils/integrations/automationsFlag';
import { hasPermission } from '../utils/permissions';
import type { Role } from '../types/auth';

/** The automations flag, and whether the flags have answered (no provider reads as answered, off). */
function useAutomationsFlag(): { on: boolean; resolved: boolean } {
  try {
    const flags = useFeatureFlags();
    return { on: flags.isEnabled(AUTOMATIONS_FLAG), resolved: flags.status !== 'loading' };
  } catch {
    return { on: false, resolved: true };
  }
}

/**
 * Whether a campaign's automation runs are offered (MV62): the Automations tab in the bar and a
 * call's runs on its Call page. With `agency_automations_enabled` on, always (nothing is read for
 * it). Off, only when the campaign has a run, from one one-row read of the run log shared by every
 * campaign screen (`useCampaignTabBadge('automationRuns')`): runs exist only where the flag was on,
 * and what was sent stays readable when it goes off. The read waits for the flags to answer, so a
 * flag that comes back on costs no read. Never below `agency.supervise`, the run log's floor.
 * `false` until the read answers, and when it fails.
 */
export function useCampaignAutomationsShown(campaignId: string, role: Role | undefined): boolean {
  const flag = useAutomationsFlag();
  const supervisor = hasPermission(role, 'agency.supervise');
  const runs = useCampaignTabBadge('automationRuns', campaignId, supervisor && flag.resolved && !flag.on);
  return supervisor && (flag.on || (runs ?? 0) > 0);
}
