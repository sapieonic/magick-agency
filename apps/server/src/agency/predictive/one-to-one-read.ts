/**
 * The health strip's reading of why a running predictive campaign dials 1:1 (the stall
 * `predictive_one_to_one`, PD9, PD10): the pacing tick's own rule (`runtime-conditions.ts`) on the
 * strip's inputs. The flag is read through the feature-flag service, `MEDIA_WORKERS` from config,
 * the carrier from the row, and the agents from the roster's tally (`agents_by_state`, the
 * session mirror, where the tick reads Redis: the two can differ for a moment on the count).
 * Power campaigns, and campaigns not running, read nothing and answer null.
 */
import type { AgencyAgentsByState, AgencyPredictiveOneToOneReason } from '@magick-agency/contracts/agency';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import { predictiveFlagOn } from './flag.js';
import { countsTowardMinimum, predictiveOneToOneReason } from './runtime-conditions.js';

/** The agents of the floor's tally that count towards the campaign's minimum (PD9). */
export function agentsOnCampaign(agentsByState: Partial<AgencyAgentsByState>): number {
  let n = 0;
  for (const [state, count] of Object.entries(agentsByState)) {
    if (countsTowardMinimum(state as keyof AgencyAgentsByState)) n += count ?? 0;
  }
  return n;
}

export async function readPredictiveOneToOne(
  campaign: AgencyCampaignRecord,
  agentsByState: Partial<AgencyAgentsByState>,
  mediaWorkers: number,
): Promise<AgencyPredictiveOneToOneReason | null> {
  if (campaign.status !== 'running' || campaign.dialling_mode !== 'predictive') return null;
  const predictiveEnabled = await predictiveFlagOn({ tenantId: campaign.tenant_id, accountId: campaign.account_id });
  return predictiveOneToOneReason({
    campaign, predictiveEnabled, mediaWorkers, agentsOnCampaign: agentsOnCampaign(agentsByState),
  });
}
