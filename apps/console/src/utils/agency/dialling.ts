import {
  AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS,
  AGENCY_PREDICTIVE_CEILING_MAX,
  AGENCY_PREDICTIVE_CEILING_MIN,
  AGENCY_PREDICTIVE_MIN_AGENTS_MAX,
  AGENCY_PREDICTIVE_MIN_AGENTS_MIN,
  type AgencyAssignmentMode,
  type AgencyCampaignStatus,
  type AgencyDiallingMode,
  type AgencyNoAgentAction,
  type AgencyPredictiveRefusalCode,
} from '@magick-agency/contracts/agency';
import type { ClientExposedAgencyFlagKey } from '@magick-agency/contracts/flags';
import type { AgencyCampaign, AgencyCarrier } from '../../types/agency-campaign';
import { errorCode } from '../agencyErrors';
import { formatCount } from '../format/number';
import { PREDICTIVE_CARRIER_ACTION, predictiveReasonSentence } from './predictive';

/*
  How a campaign dials (docs/predictive.md §3, §5; docs/campaign-setup.md CS27–): Power or
  Predictive, and the predictive settings that fold under the Predictive card. Pure: the cards'
  copy, why Predictive cannot be chosen, the shared-list conflict (PD4) both ways, the team-size
  fact (PD9), the settings' bounds (the server's `validatePredictiveSettings`, the same numbers),
  what a save sends, and what each of the server's refusals says. The step
  (`pages/campaigns/agency/setup/DiallingModeBlock.tsx`) renders them.
*/

/** The flag that offers the choice at all (PD1). Off: the cards are not shown and nothing predictive is sent. */
export const PREDICTIVE_FLAG: ClientExposedAgencyFlagKey = 'agency_predictive_enabled';

/** The dialling settings as the form holds them. Numbers are `NaN` while their box is empty. */
export interface DiallingConfigState {
  mode: AgencyDiallingMode;
  /** Most calls per free agent, 1.0–3.0 (`predictive_ceiling`). */
  ceiling: number;
  /** Target abandoned rate in percent, above 0 and under the pause limit (`predictive_target_abandoned_pct`). */
  targetPct: number;
  /** Fewest agents for predictive, whole 1–1,000 (`predictive_min_agents`, PD9). */
  minAgents: number;
  noAgentAction: AgencyNoAgentAction;
  machineDetection: boolean;
}

export const DEFAULT_DIALLING_CONFIG: Readonly<DiallingConfigState> = Object.freeze({
  mode: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.dialling_mode,
  ceiling: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_ceiling,
  targetPct: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_target_abandoned_pct,
  minAgents: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_min_agents,
  noAgentAction: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.no_agent_action,
  machineDetection: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.machine_detection,
});

/** The dialling settings off a campaign (or a template's filled-in config), each `??` its column default. */
export function diallingFromCampaign(campaign: Partial<AgencyCampaign>): DiallingConfigState {
  const d = DEFAULT_DIALLING_CONFIG;
  return {
    mode: campaign.dialling_mode ?? d.mode,
    ceiling: campaign.predictive_ceiling ?? d.ceiling,
    targetPct: campaign.predictive_target_abandoned_pct ?? d.targetPct,
    minAgents: campaign.predictive_min_agents ?? d.minAgents,
    noAgentAction: campaign.no_agent_action ?? d.noAgentAction,
    machineDetection: campaign.machine_detection ?? d.machineDetection,
  };
}

/**
 * Which dialling settings a save sends, as `AssignmentPayloadScope` does for assignment:
 *  - `all`: the mode and the five settings;
 *  - `settings_only`: the five settings, not the mode (the campaign is neither a draft nor paused,
 *    so the mode cannot change: the cards are read-only);
 *  - `power_only`: `agency_predictive_enabled` is off on a campaign stored as predictive, whose
 *    mode may change: `dialling_mode: 'power'` once Power is chosen, with the answering-machine
 *    check off (CS40), nothing else (CS45). The server
 *    checks the flag only to make a campaign predictive, so a switch back to Power is allowed;
 *    nothing here can send Predictive;
 *  - `none`: `agency_predictive_enabled` is off: nothing predictive is sent, so the campaign keeps
 *    what it stores (PD10: a predictive campaign keeps its mode and dials 1:1).
 */
export type DiallingPayloadScope = 'all' | 'settings_only' | 'power_only' | 'none';

/**
 * The dialling fields of a save. The three predictive numbers are shown (and checked) only under
 * Predictive, so on a power campaign they are sent only when they are within the server's bounds
 * (a template's values ride along); a box nobody can see never gets a save refused. The
 * answering-machine check always, so turning it off on a power campaign is sent (it runs on any
 * campaign's paced dials).
 */
export function diallingPayload(state: DiallingConfigState, scope: DiallingPayloadScope): Partial<AgencyCampaign> {
  if (scope === 'none') return {};
  // The answering-machine check goes with it (CS40): a power campaign never runs it unseen.
  if (scope === 'power_only') return state.mode === 'power' ? { dialling_mode: 'power', machine_detection: false } : {};
  return {
    ...(scope === 'all' ? { dialling_mode: state.mode } : {}),
    ...(state.mode === 'predictive' || Object.keys(diallingFindings({ ...state, mode: 'predictive' }, Number.NaN)).length === 0
      ? {
        predictive_ceiling: state.ceiling,
        predictive_target_abandoned_pct: state.targetPct,
        predictive_min_agents: state.minAgents,
      }
      : {}),
    no_agent_action: state.noAgentAction,
    machine_detection: state.machineDetection,
  };
}

/**
 * Power, from any state: the answering-machine check goes off with it, since it is offered with
 * Predictive only (PR52, a question for Manas) and the server would run it on a power campaign's
 * paced dials. The screen says so (`MACHINE_CHECK_OFF_LINE`); it is never turned off silently.
 */
export function toPower(state: DiallingConfigState): DiallingConfigState {
  // With the flag off too (`power_only`, CS45): a campaign switched back to Power never keeps the
  // check running unseen, and the screen says it was turned off.
  return { ...state, mode: 'power', machineDetection: false };
}

/** Said under How to dial when choosing Power turned the answering-machine check off. */
export const MACHINE_CHECK_OFF_LINE = 'The answering-machine check was turned off: it is offered with Predictive only.';

/** The answering-machine switch's hint, with its cost (PR44). */
export const MACHINE_CHECK_HINT =
  'A call answered by a machine is ended and tried again later. It is never put through to an agent. Customers may hear a few seconds of silence after they answer while it checks.';

/**
 * Whether the answering-machine switch is on screen: under Predictive where the carrier declares
 * it, and wherever it is on, whatever the mode (a switch that is on is never hidden). On a power
 * campaign it can only be turned off.
 */
export function machineSwitchShown(state: DiallingConfigState, offered: boolean): boolean {
  return state.machineDetection || (state.mode === 'predictive' && offered);
}

/** The statuses in which the mode may change (§3, the server's `dialling_mode_locked`). */
export function diallingModeLocked(status: AgencyCampaignStatus | string | null | undefined): boolean {
  return status !== undefined && status !== null && status !== 'draft' && status !== 'paused';
}

/** The one line beside read-only cards: why the mode cannot change now. */
export function diallingModeLockedLine(status: AgencyCampaignStatus | string | null | undefined): string {
  return status === 'running' || status === 'stopping'
    ? 'Pause the campaign to change how it dials.'
    : 'How a campaign dials can change only while it is a draft or paused.';
}

/* ── The cards ─────────────────────────────────────────────────────────── */

/** The cards, in order, with §3's one sentence each. */
export const DIALLING_MODE_CARDS: readonly { value: AgencyDiallingMode; title: string; description: string }[] = [
  { value: 'power', title: 'Power', description: 'One call for each free agent. Every customer who answers reaches an agent.' },
  {
    value: 'predictive',
    title: 'Predictive',
    description: 'Rings more customers than free agents so agents wait less. A few customers may answer when nobody is free.',
  },
];

/**
 * `flag_off`: `agency_predictive_enabled` is off on a campaign stored as predictive (CS45): How to
 * dial is shown only so it can be switched to Power.
 */
export type PredictiveUnavailableReason = 'carrier' | 'media_workers' | 'flag_off';

/**
 * Why Predictive cannot be chosen, in one line each (§3): the same sentences as the campaign's
 * health says after "Dialling 1:1: " (`PREDICTIVE_REASON_CLAUSE`). Never names a vendor.
 */
export const PREDICTIVE_UNAVAILABLE_COPY: Record<PredictiveUnavailableReason, string> = {
  carrier: predictiveReasonSentence('carrier_not_capable'),
  media_workers: predictiveReasonSentence('media_workers'),
  flag_off: predictiveReasonSentence('flag_off'),
};

/** What a supervisor can do about the carrier, said after its reason on the disabled Predictive card (one place, CS43). */
export { PREDICTIVE_CARRIER_ACTION };

/** The disabled Predictive card's line: the reason, and for the carrier what to do about it (CS46). */
export function predictiveCardReason(reason: PredictiveUnavailableReason): string {
  return reason === 'carrier'
    ? `${PREDICTIVE_UNAVAILABLE_COPY.carrier} ${PREDICTIVE_CARRIER_ACTION}`
    : PREDICTIVE_UNAVAILABLE_COPY[reason];
}

/**
 * The line under the cards on a predictive campaign that cannot dial predictively now (PD10).
 * `carrierChanged`: the carrier account was chosen in this edit (always so in New campaign): the
 * server refuses that save (409 `predictive_carrier_not_capable`), so the line says the save will be
 * refused and what to do, not that the campaign dials 1:1. A stored campaign on its own carrier, and
 * media workers, dial 1:1.
 */
export function predictiveUnavailableLine(reason: PredictiveUnavailableReason, carrierChanged: boolean): string {
  if (reason === 'carrier' && carrierChanged) {
    return `${PREDICTIVE_UNAVAILABLE_COPY.carrier} A save with Predictive will be refused: choose Power, or another carrier account on Name & number.`;
  }
  if (reason === 'flag_off') {
    return `${PREDICTIVE_UNAVAILABLE_COPY.flag_off} Until that changes, this campaign dials 1:1. You can switch it to Power.`;
  }
  return `${PREDICTIVE_UNAVAILABLE_COPY[reason]} Until that changes, this campaign dials 1:1.`;
}

/**
 * The retry dialog's line for a predictive parent (CS37, amended by CS45): a retry inherits the
 * mode (PD12), and the mode changes while the retry is a draft or paused. With the flag off it
 * dials 1:1 (PD10) and can still be switched to Power there.
 */
export function retryPredictiveLine(parentName: string, flagOn: boolean): string {
  return flagOn
    ? `The retry dials predictively, as ${parentName} does. You can change that in its settings while it is a draft or paused.`
    : `The retry is predictive, as ${parentName} is. ${PREDICTIVE_UNAVAILABLE_COPY.flag_off.replace(/\.$/, '')}, so it dials 1:1. You can switch it to Power in its settings while it is a draft or paused.`;
}

/**
 * Where the campaign's message (its abandon clip) is chosen (CS39): first under Predictive while
 * the campaign is predictive and the flag shows How to dial; otherwise in Advanced beside the
 * abandonment limit, for every campaign, the flag on or off, since it also plays on a power
 * campaign's abandoned calls.
 */
export type AbandonClipPlacement = 'predictive' | 'advanced';

export function abandonClipPlacement(input: { predictiveEnabled: boolean; mode: AgencyDiallingMode }): AbandonClipPlacement {
  return input.predictiveEnabled && input.mode === 'predictive' ? 'predictive' : 'advanced';
}

/**
 * Why Predictive cannot be chosen now, or null. `carrier` is the campaign's carrier account as
 * `/carriers` lists it (`undefined` while the list is not read, or it does not list it: nothing is
 * called incapable on a guess). The carrier is said first, since a supervisor can act on it (another
 * carrier account on Name & number); media workers (PD5) hold for every campaign on this service.
 */
export function predictiveUnavailable(input: {
  carrier: Pick<AgencyCarrier, 'supports_predictive'> | null | undefined;
  mediaWorkers: boolean;
}): PredictiveUnavailableReason | null {
  if (input.carrier && input.carrier.supports_predictive === false) return 'carrier';
  if (input.mediaWorkers) return 'media_workers';
  return null;
}

/** Whether the answering-machine switch is offered: only where the carrier declares it (PD6). */
export function machineDetectionOffered(carrier: Pick<AgencyCarrier, 'supports_machine_detection'> | null | undefined): boolean {
  return carrier?.supports_machine_detection === true;
}

/** False only where the carrier says its calls are never recorded (GS11): unknown is not called incapable. */
export function carrierRecordsCalls(carrier: Pick<AgencyCarrier, 'supports_recording'> | null | undefined): boolean {
  return carrier?.supports_recording !== false;
}

/* ── The shared list (PD4), both ways ──────────────────────────────────── */

/** Contacts assigned to agents: the modes predictive cannot be combined with. */
export function assignsToAgents(mode: AgencyAssignmentMode): boolean {
  return mode !== 'pool';
}

/** A choice that waits for the supervisor's pick: neither setting changes until then (PD4). */
export type DiallingConflict =
  /** Predictive chosen while contacts are assigned to agents. */
  | { kind: 'needs_shared_list' }
  /** A non-shared assignment chosen on a predictive campaign. */
  | { kind: 'shared_list_needed'; mode: AgencyAssignmentMode };

export const DIALLING_CONFLICT_COPY = {
  needs_shared_list: {
    text: 'Predictive needs a shared list: any free agent may take any customer.',
    accept: 'Use a shared list',
    decline: 'Keep Power',
  },
  shared_list_needed: {
    text: 'Predictive needs a shared list. To assign customers to agents, switch to Power first.',
    accept: 'Switch to Power',
    decline: 'Keep the shared list',
  },
} as const;

/* ── Team size (PD9) ───────────────────────────────────────────────────── */

/** The fact under the cards with fewer agents ticked than the minimum, or null. */
export function teamSizeNote(ticked: number, minAgents: number): string | null {
  if (!Number.isInteger(minAgents) || minAgents < 1 || ticked >= minAgents) return null;
  return `With fewer than ${formatCount(minAgents)} agents working (on a break doesn’t count), this campaign will dial 1:1 until more join.`;
}

/* ── The settings' bounds (the server's, `validatePredictiveSettings`) ─── */

export const CLIP_FINDING = 'Choose the message to play when no agent is free.';

/**
 * The dialling settings' findings, keyed by body path as the server keys its `details`. Only on a
 * predictive campaign: the numbers are shown and sent only under Predictive (`diallingPayload`), so
 * a hidden box never holds Save. The target under the pause limit and the clip likewise (PR26, PR5). `clip`: whether the campaign has
 * a message to play (`null` when it cannot be told: no finding).
 */
export function diallingFindings(
  state: DiallingConfigState,
  pauseLimitPct: number,
  clip: boolean | null = null,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (state.mode !== 'predictive') return out;
  const finite = Number.isFinite;
  if (!(finite(state.ceiling) && state.ceiling >= AGENCY_PREDICTIVE_CEILING_MIN && state.ceiling <= AGENCY_PREDICTIVE_CEILING_MAX)) {
    out['predictive_ceiling'] = `Enter a number from ${AGENCY_PREDICTIVE_CEILING_MIN.toFixed(1)} to ${AGENCY_PREDICTIVE_CEILING_MAX.toFixed(1)}.`;
  }
  if (!(finite(state.targetPct) && state.targetPct > 0 && state.targetPct <= 100)) {
    out['predictive_target_abandoned_pct'] = 'Enter a rate above 0%.';
  } else if (finite(pauseLimitPct) && state.targetPct >= pauseLimitPct) {
    out['predictive_target_abandoned_pct'] = `Keep it below the pause limit (${pauseLimitPct}%), so the brake acts before the campaign is paused.`;
  }
  if (!(Number.isInteger(state.minAgents) && state.minAgents >= AGENCY_PREDICTIVE_MIN_AGENTS_MIN
    && state.minAgents <= AGENCY_PREDICTIVE_MIN_AGENTS_MAX)) {
    out['predictive_min_agents'] = `Enter a whole number from ${AGENCY_PREDICTIVE_MIN_AGENTS_MIN} to ${AGENCY_PREDICTIVE_MIN_AGENTS_MAX.toLocaleString('en-IN')}.`;
  }
  if (state.noAgentAction === 'static_audio' && clip === false) {
    out['abandon_announcement_id'] = CLIP_FINDING;
  }
  return out;
}

/** The fields the predictive fold shows a finding on, so a finding on one opens it. */
export const PREDICTIVE_FOLD_FIELDS = [
  'predictive_ceiling',
  'predictive_target_abandoned_pct',
  'predictive_min_agents',
  'no_agent_action',
  'abandon_announcement_id',
  'machine_detection',
] as const;

/* ── The server's refusals ─────────────────────────────────────────────── */

/**
 * Each conditions refusal (`AgencyPredictiveRefusalCode`) said on the field that holds it, so the
 * step holding it comes forward and the sentence sits beside the control. `status`: the campaign's,
 * for the mode lock's line.
 */
export function predictiveRefusalFields(
  err: unknown,
  status?: AgencyCampaignStatus | string | null,
): Record<string, string> | null {
  const code = errorCode(err) as AgencyPredictiveRefusalCode | null;
  switch (code) {
    case 'predictive_not_enabled':
      return { dialling_mode: 'Predictive dialling is not turned on for this account. Choose Power.' };
    case 'dialling_mode_locked':
      return { dialling_mode: diallingModeLockedLine(status ?? 'running') };
    case 'predictive_needs_shared_list':
      return { dialling_mode: `${DIALLING_CONFLICT_COPY.needs_shared_list.text} Use a shared list, or keep Power.` };
    case 'shared_list_needed_by_predictive':
      return { assignment_mode: DIALLING_CONFLICT_COPY.shared_list_needed.text };
    case 'predictive_carrier_not_capable':
      return { dialling_mode: `${PREDICTIVE_UNAVAILABLE_COPY.carrier} Choose Power, or another carrier account on Name & number.` };
    case 'predictive_needs_clip':
      return { abandon_announcement_id: CLIP_FINDING };
    case 'machine_detection_not_supported':
      return { machine_detection: 'This campaign’s carrier account cannot check for answering machines. Turn the check off.' };
    default:
      return null;
  }
}
