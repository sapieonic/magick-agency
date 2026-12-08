/**
 * Predictive dialling (`docs/predictive.md`): a campaign's dialling mode, its predictive settings
 * (§5), their bounds and defaults, the refusals of the conditions check (stage 3) and the reasons a
 * predictive campaign dials 1:1 (PD9, PD10). Part of the dialer contract; `../agency.ts` is the
 * barrel. Plain `as const` declarations so `tooling/contracts-literals.mjs` can read them.
 *
 * The columns are 0096's (`agency_campaigns`); their CHECKs hold the same bounds.
 */

import type { AllListed } from '../primitives';

/** Power (the default, one call per free agent) or predictive (rings first; PD1). */
export const AGENCY_DIALLING_MODES = ['power', 'predictive'] as const;
export type AgencyDiallingMode = (typeof AGENCY_DIALLING_MODES)[number];

/**
 * What a customer who answers with no agent free gets (PD2). `static_audio` (the campaign's
 * abandon clip, `abandon_announcement_id`) alone today; `ai_agent` (through MagickVoice) and
 * `reserve_phone` are planned kinds, not built. `packages/domain/src/predictive/no-agent-action.ts`
 * declares what each kind needs and whether its outcome is abandoned (PD7).
 */
export const AGENCY_NO_AGENT_ACTIONS = ['static_audio'] as const;
export type AgencyNoAgentAction = (typeof AGENCY_NO_AGENT_ACTIONS)[number];

/** Most calls in flight per free agent, the brake's ceiling (§5). */
export const AGENCY_PREDICTIVE_CEILING_MIN = 1;
export const AGENCY_PREDICTIVE_CEILING_MAX = 3;
export const AGENCY_PREDICTIVE_CEILING_DEFAULT = 2;
/**
 * The abandoned rate the brake aims for, in percent (§5). Greater than 0 and below the campaign's
 * own pause limit (`abandonment_ceiling_pct`), so the brake acts before the guardrail pauses.
 */
export const AGENCY_PREDICTIVE_TARGET_PCT_DEFAULT = 2;
/** Fewest agents on the campaign and not on a break for predictive dialling (PD9), whole. */
export const AGENCY_PREDICTIVE_MIN_AGENTS_MIN = 1;
export const AGENCY_PREDICTIVE_MIN_AGENTS_MAX = 1000;
export const AGENCY_PREDICTIVE_MIN_AGENTS_DEFAULT = 10;

/** The campaign fields predictive dialling adds (§5), with their column defaults. */
export const AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS = {
  dialling_mode: 'power',
  predictive_ceiling: AGENCY_PREDICTIVE_CEILING_DEFAULT,
  predictive_target_abandoned_pct: AGENCY_PREDICTIVE_TARGET_PCT_DEFAULT,
  predictive_min_agents: AGENCY_PREDICTIVE_MIN_AGENTS_DEFAULT,
  no_agent_action: 'static_audio',
  machine_detection: false,
} as const satisfies {
  dialling_mode: AgencyDiallingMode;
  predictive_ceiling: number;
  predictive_target_abandoned_pct: number;
  predictive_min_agents: number;
  no_agent_action: AgencyNoAgentAction;
  machine_detection: boolean;
};

/**
 * The conditions check's refusals (stage 3), on a campaign create or PATCH that would make or keep
 * a campaign predictive, or change its assignment mode. Each is a 409 but
 * `predictive_needs_clip`, a 400 (the body lacks a field it needs).
 */
export type AgencyPredictiveRefusalCode =
  /** `agency_predictive_enabled` is off for the campaign's tenant and account (PD1). */
  | 'predictive_not_enabled'
  /** Predictive asked while the campaign's contacts are assigned to agents (`strict`, `preferred`; PD4). */
  | 'predictive_needs_shared_list'
  /** An assignment mode other than `pool` asked on a predictive campaign (PD4, the other direction). */
  | 'shared_list_needed_by_predictive'
  /** The campaign's carrier does not declare `cancelsRinging` (PD3 as amended by PR2). */
  | 'predictive_carrier_not_capable'
  /** No static-audio clip (`abandon_announcement_id`) for the `static_audio` action (PD2, PR5). */
  | 'predictive_needs_clip'
  /** The mode changed while the campaign is neither a draft nor paused (§3). */
  | 'dialling_mode_locked'
  /** Answering-machine detection asked where the carrier does not declare it (PD6). */
  | 'machine_detection_not_supported';

export const AGENCY_PREDICTIVE_REFUSAL_CODES = [
  'predictive_not_enabled',
  'predictive_needs_shared_list',
  'shared_list_needed_by_predictive',
  'predictive_carrier_not_capable',
  'predictive_needs_clip',
  'dialling_mode_locked',
  'machine_detection_not_supported',
] as const satisfies readonly AgencyPredictiveRefusalCode[];

const _allPredictiveRefusalsListed: AllListed<
  AgencyPredictiveRefusalCode,
  typeof AGENCY_PREDICTIVE_REFUSAL_CODES
> = true;
void _allPredictiveRefusalsListed;

/**
 * Why a predictive campaign is dialling 1:1 right now (PD9, PD10). It keeps its mode and is never
 * paused or refused for any of them; the health read names the first that applies, in this order.
 */
export const AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS = [
  /** `agency_predictive_enabled` turned off after the campaign started (PD10). */
  'flag_off',
  /** The server runs media workers (`MEDIA_WORKERS > 0`, PD5, PD10). */
  'media_workers',
  /** The campaign's carrier no longer declares `cancelsRinging` (PD10). */
  'carrier_not_capable',
  /** Fewer agents on the campaign and not on a break than its minimum (PD9). */
  'agents_below_minimum',
] as const;
export type AgencyPredictiveOneToOneReason = (typeof AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS)[number];

/**
 * Why the brake itself holds a ringing-first campaign back (PD8), as opposed to a 1:1 path for a
 * reason outside the brake (PD9, PD10): the leader's brake state, read per request.
 */
export const AGENCY_PREDICTIVE_HOLD_REASONS = [
  /** Today's abandoned rate is over the campaign's target: held at 1:1 until it is back under. */
  'day_over_target',
  /** The last minute check halved the ratio: more than half of the last minute's answers abandoned. */
  'burst',
] as const;
export type AgencyPredictiveHoldReason = (typeof AGENCY_PREDICTIVE_HOLD_REASONS)[number];
