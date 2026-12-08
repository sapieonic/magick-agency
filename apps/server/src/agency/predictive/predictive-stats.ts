/**
 * The `predictive` block of the campaign stats (`AgencyPredictiveStats`): what a predictive
 * campaign's health screens read of its engine. Assembled by the stats route from four readings it
 * makes best-effort: the brake's ratio and its hold from the pacing engine of this process (null
 * when it does not lead the campaign, PR18), the 1:1 reason (`one-to-one-read.ts`, the stall's own reading), the
 * floor's tally, and today's figures (`predictive-today.repository.ts`, null when that read failed).
 *
 * Reports only: nothing here changes what the campaign's own figures count (PR21, PR23 open).
 */
import type {
  AgencyAgentsByState,
  AgencyPredictiveHoldReason,
  AgencyPredictiveOneToOneReason,
  AgencyPredictiveStats,
  AgencyPredictiveToday,
} from '@magick-agency/contracts/agency';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import { brakeSettingsOf } from '../pacing/predictive-pacing-state.js';
import { agentsOnCampaign } from './one-to-one-read.js';

/** The brake's gate before it judges the day's rate (PD8), from the campaign's settings. */
export function judgedFromAnswered(
  campaign: Pick<AgencyCampaignRecord, 'predictive_ceiling' | 'predictive_target_abandoned_pct' | 'predictive_min_agents'>,
): number {
  return brakeSettingsOf(campaign).enforceFromAnswered;
}

export function predictiveStats(input: {
  campaign: Pick<
    AgencyCampaignRecord,
    'status' | 'dialling_mode' | 'predictive_ceiling' | 'predictive_target_abandoned_pct' | 'predictive_min_agents'
  >;
  agentsByState: Partial<AgencyAgentsByState>;
  oneToOne: AgencyPredictiveOneToOneReason | null;
  /** The leading process's ratio (`PredictivePacingState.ratioNow`), or null. */
  ratio: number | null;
  /** The leading process's brake hold (`PredictivePacingState.holdReasonNow`), or null. */
  holdReason?: AgencyPredictiveHoldReason | null;
  today: AgencyPredictiveToday | null;
}): AgencyPredictiveStats | null {
  const { campaign } = input;
  if (campaign.dialling_mode !== 'predictive') return null;
  // The brake's own reading of the columns (a value pg hands as a string is read as a number).
  const settings = brakeSettingsOf(campaign);
  const running = campaign.status === 'running';
  return {
    // A paused or stopped campaign has no brake: the engine forgets it. Running and not led here: null.
    ratio: running ? input.ratio : null,
    ceiling: settings.ceiling,
    target_abandoned_pct: settings.targetAbandonedPct,
    min_agents: settings.minimumAgents,
    agents_on_campaign: agentsOnCampaign(input.agentsByState),
    one_to_one_reason: running ? input.oneToOne : null,
    hold_reason: running ? input.holdReason ?? null : null,
    today: input.today,
  };
}
