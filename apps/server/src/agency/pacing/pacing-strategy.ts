/**
 * Which pacing strategy a campaign dials by (docs/predictive.md §4, "Pacing strategy").
 *
 * The pacing engine asks the strategy for the campaign's demand (`planTick`) and bounds it as
 * it always has: the claim-shortfall cap (MC5), the dialable contacts, the dial scopes and the
 * account's split (MC1–MC2). The strategies themselves are pure rules in
 * `@magick-agency/domain/predictive/pacing-strategy`.
 *
 * Phase 1: every campaign dials by {@link powerPacing}. There is no campaign setting yet.
 * Phase 2 reads the campaign's dialling mode here (PD1), and answers power for a predictive
 * campaign that cannot dial predictively (PD10: it dials 1:1).
 */
import { powerPacing, type PacingStrategy } from '@magick-agency/domain/predictive/pacing-strategy';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';

/** How the engine finds a campaign's strategy. The engine's default is {@link pacingStrategyFor}. */
export type PacingStrategyLookup = (campaign: AgencyCampaignRecord) => PacingStrategy;

/** The campaign's pacing strategy: {@link powerPacing} for every campaign in phase 1. */
export const pacingStrategyFor: PacingStrategyLookup = (_campaign) => powerPacing;
