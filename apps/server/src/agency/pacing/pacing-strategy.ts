/**
 * Which pacing strategy a campaign dials by (docs/predictive.md §4, "Pacing strategy").
 *
 * The pacing engine asks the strategy for the campaign's demand (`planTick`) and bounds it as
 * it always has: the claim-shortfall cap (MC5), the dialable contacts, the dial scopes and the
 * account's split (MC1–MC2). The strategies themselves are pure rules in
 * `@magick-agency/domain/predictive/pacing-strategy`.
 *
 * This lookup answers {@link powerPacing} for every campaign: the power path's demand. A predictive
 * campaign that rings first is not asked here: `planTick` builds `PredictivePacing` at the brake's
 * ratio from its ring-first context (`ringFirstContext`, docs/predictive.md §11), and one dialling
 * 1:1 (PD9, PD10) takes the power path and so this lookup.
 */
import { powerPacing, type PacingStrategy } from '@magick-agency/domain/predictive/pacing-strategy';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';

/** How the engine finds a campaign's strategy. The engine's default is {@link pacingStrategyFor}. */
export type PacingStrategyLookup = (campaign: AgencyCampaignRecord) => PacingStrategy;

/** The power path's strategy: {@link powerPacing} for every campaign that takes it. */
export const pacingStrategyFor: PacingStrategyLookup = (_campaign) => powerPacing;
