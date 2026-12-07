/**
 * ─── WHICH PATH A PREDICTIVE CAMPAIGN DIALS BY, RIGHT NOW (docs/predictive.md PD9, PD10) ───
 *
 * A predictive campaign rings first (pooled dials, the brake's ratio, PR14) only while every
 * condition below holds; otherwise it dials 1:1 by the power path (the agent reserved before the
 * dial), keeps its mode and is never paused or refused for it. One pure function decides it, read
 * by the pacing tick (`pacing-engine.ts`, every tick of a predictive campaign) and by the health
 * read (`campaign-health.ts`, the stall `predictive_one_to_one`), so the two can never disagree on
 * the rule. Their INPUTS differ by where they are read: the tick counts the agents from Redis, the
 * health read from the roster's mirror (`agents_by_state`), so for a moment the two can disagree on
 * the count, never on what a count means.
 *
 * The reasons, first that applies wins (`AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS`' order):
 *
 *  1. `flag_off`: `agency_predictive_enabled` is off for the campaign's tenant and account now
 *     (turned off after the campaign started, PD10).
 *  2. `media_workers`: the server runs media workers (`MEDIA_WORKERS > 0`, PD5): a carrier call and
 *     an agent's station can sit in different processes, and a pooled dial joins whichever agent
 *     is free at the answer.
 *  3. `carrier_not_capable`: the campaign's carrier no longer declares `cancelsRinging`
 *     (`carrierSupportsPredictive`, PD3 as amended by PR2).
 *  4. `agents_below_minimum`: fewer agents on the campaign and not on a break than its
 *     `predictive_min_agents` (PD9). An agent counts in `available`, `reserved`, `on_call` or
 *     `wrapup` ({@link countsTowardMinimum}): on the campaign and working it. `break` does not
 *     (PD9's own words), and neither does `offline` (a session whose station dropped: nobody is
 *     there to take a call) nor a lapsed key (gone).
 */
import type { AgencyAgentState, AgencyPredictiveOneToOneReason } from '@magick-agency/contracts/agency';
import { carrierSupportsPredictive } from '../../telephony/carrier-catalog.js';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import { AGENCY_CAMPAIGN_COLUMN_DEFAULTS } from '@magick-agency/contracts/agency';

/** What the decision reads. Every value is the caller's reading now. */
export interface PredictiveRuntimeInputs {
  campaign: Pick<AgencyCampaignRecord, 'telephony_provider' | 'predictive_min_agents'>;
  /** `agency_predictive_enabled` for the campaign's tenant and account. */
  predictiveEnabled: boolean;
  /** `MEDIA_WORKERS` (`config.processes.mediaWorkers`). */
  mediaWorkers: number;
  /** The campaign's agents that count toward its minimum ({@link countsTowardMinimum}). */
  agentsOnCampaign: number;
}

/** Whether the campaign's carrier (the column's default when unset) declares `cancelsRinging` (PD3, PR2). */
export function campaignCancelsRinging(campaign: Pick<AgencyCampaignRecord, 'telephony_provider'>): boolean {
  return carrierSupportsPredictive(campaign.telephony_provider ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider);
}

/**
 * Whether pacing may hang up the campaign's ringing pooled dials as surplus (PR21, and PR31's fall
 * back to 1:1): its carrier cancels a ringing call ({@link campaignCancelsRinging}) and the
 * campaign does not detect answering machines. Synchronous detection (PR44) holds the carrier's
 * answer callback up to 4 s after a person picks up, so a dial that reads as ringing here may
 * already be answered: a cancel would hang up on that person, counted nowhere (not answered, not
 * abandoned, unseen by the brake and the guardrail). On such a campaign nothing is cancelled: an
 * over-dial answered gets the no-agent action and counts as abandoned, which the brake sees.
 */
export function campaignMaySurplusCancel(
  campaign: Pick<AgencyCampaignRecord, 'telephony_provider' | 'machine_detection'>,
): boolean {
  return campaignCancelsRinging(campaign) && campaign.machine_detection !== true;
}

/** The agent states that count toward a campaign's minimum (PD9): on the campaign, not on a break. */
const ON_CAMPAIGN: ReadonlySet<AgencyAgentState> = new Set<AgencyAgentState>(['available', 'reserved', 'on_call', 'wrapup']);

export function countsTowardMinimum(state: AgencyAgentState | null | undefined): boolean {
  return state !== null && state !== undefined && ON_CAMPAIGN.has(state);
}

/**
 * Why the campaign dials 1:1 now, or null when it may ring first. Pure; the order is
 * `AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS`' (module note).
 */
export function predictiveOneToOneReason(input: PredictiveRuntimeInputs): AgencyPredictiveOneToOneReason | null {
  if (!input.predictiveEnabled) return 'flag_off';
  if (input.mediaWorkers > 0) return 'media_workers';
  if (!campaignCancelsRinging(input.campaign)) return 'carrier_not_capable';
  if (!(input.agentsOnCampaign >= input.campaign.predictive_min_agents)) return 'agents_below_minimum';
  return null;
}
