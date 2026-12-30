/**
 * ─── THE PREDICTIVE CONDITIONS CHECK (docs/predictive.md §3, stage 3) ────────────────────────
 *
 * What a campaign must hold to be predictive, beyond its own settings' bounds (those are
 * `validatePredictiveSettings` in `campaign-config.ts`, a 400 naming the field). Pure: the route
 * reads the one thing that needs I/O (the `agency_predictive_enabled` flag, only when
 * {@link makesPredictive} says it is needed) and hands everything in. The carrier's capabilities
 * are the catalogue's declarations (`carrierSupportsPredictive`, `carrierDetectsMachines`), never
 * a provider's name (PD3 as amended by PR2).
 *
 * Run by the internal handler on a campaign create, a PATCH and a retry create, after the shape
 * checks, the assignment-mode lock, the carrier account and the clip's ownership (each of those
 * answers first), and before the write. The refusal codes are the contract's
 * (`AgencyPredictiveRefusalCode`); each is a 409 but `predictive_needs_clip`, a 400.
 *
 * ── When it applies ──────────────────────────────────────────────────────────────────────────
 * Whenever the campaign as it will be is predictive, and on any change of the mode. A power
 * campaign that stays power is never judged here (its target, minimum and action are stored and
 * not read), so every request that touches no predictive campaign behaves exactly as before.
 * Each check fires only on what the request changes, so a predictive campaign is never refused
 * for a condition that changed under it (PD10: the flag turned off later, a carrier that stops
 * declaring `cancelsRinging`; it keeps its mode and dials 1:1):
 *
 *  1. `predictive_not_enabled` (409): the request MAKES the campaign predictive (a create in
 *     predictive, a change of mode to predictive, a retry override to predictive) and the flag is
 *     off for its tenant and account (PD1). Only making it predictive needs the flag: a PATCH of
 *     anything else on a campaign that already is one is not refused when the flag was turned off
 *     later (PD10), and a retry of one inherits the mode as it is (PD12). First, because a mode the
 *     account cannot have at all is the answer before any "pause it first".
 *  2. `dialling_mode_locked` (409): the mode changes (either way) while the campaign is neither a
 *     draft nor paused, the statuses `assignment_mode` changes in (CA10, `crud.ts`). Sending the
 *     stored mode again is not a change.
 *  3. PD4, both directions, never by changing either setting: predictive asked while the
 *     resulting `assignment_mode` is not `pool` → `predictive_needs_shared_list`; a non-`pool`
 *     `assignment_mode` asked on a campaign that stays predictive → `shared_list_needed_by_predictive`.
 *     A request that sets both predictive and `pool` is fine; one that switches the mode to power
 *     and assigns contacts together is fine too (the result is power).
 *  4. `predictive_carrier_not_capable` (409): on making it predictive, or on a change of carrier
 *     of a predictive campaign, the resulting carrier does not declare `cancelsRinging`.
 *  5. `predictive_needs_clip` (400): the no-agent action needs a clip (`NO_AGENT_ACTION_SPECS`:
 *     `static_audio` does, PR5) and the campaign has no `abandon_announcement_id`, on making it
 *     predictive, on a change of action, or on clearing the clip of a predictive campaign.
 *  6. `machine_detection_not_supported` (409): `machine_detection` on, on a carrier that does not
 *     declare `machineDetection` (PD6; Plivo and Twilio do since stage 8, VoiceLink does not), when the request sets it or changes
 *     the carrier. Judged on power campaigns too: the option is the carrier's, not the mode's.
 *
 * The first that applies is the answer, in that order, so a request is answered the same way
 * every time.
 */
import {
  AGENCY_CONTACT_ASSIGNMENT_DEFAULTS,
  AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS,
  type AgencyCampaignStatus,
  type AgencyPredictiveRefusalCode,
} from '@magick-agency/contracts/agency';
import { isNoAgentActionKind, noAgentActionSpec } from '@magick-agency/domain/predictive/no-agent-action';
import { carrierDetectsMachines, carrierNames, carrierOptsOutOfPredictive, carrierSupportsPredictive } from '../../telephony/carrier-catalog.js';

/** The fields the conditions read, as the campaign has them. */
export interface PredictiveCampaignView {
  dialling_mode: string;
  assignment_mode: string;
  telephony_provider: string | null;
  abandon_announcement_id: string | null;
  no_agent_action: string;
  machine_detection: boolean;
}

/** The stored campaign a PATCH or a retry applies to: its view and status. */
export type PredictiveCampaignStored = PredictiveCampaignView & { status: AgencyCampaignStatus };

/** The statuses in which the dialling mode may change (§3): those of `assignment_mode` (CA10). */
const DIALLING_MODE_EDITABLE: ReadonlySet<AgencyCampaignStatus> = new Set(['draft', 'paused']);

/** A refusal: its status, code, message (for a supervisor) and the fields it is about. */
export interface PredictiveRefusal {
  status: 400 | 409;
  code: AgencyPredictiveRefusalCode;
  message: string;
  details: Record<string, unknown>;
}

/**
 * The campaign fields the conditions read: a PATCH naming any of them is judged again under the
 * campaign row's lock (`writeCampaignPatch`, PR33).
 */
export const PREDICTIVE_CONDITION_FIELDS = [
  'dialling_mode', 'assignment_mode', 'telephony_provider', 'abandon_announcement_id', 'no_agent_action', 'machine_detection',
] as const satisfies readonly (keyof PredictiveCampaignView)[];

/**
 * The view of a campaign as it will be after `body`: each field from the body when it names it
 * (already shape-checked by the validators), else from `stored`, else (a create) the column
 * defaults. `provider` is the create's effective carrier (the route's default applied), ignored
 * when `stored` is given.
 */
export function predictiveViewAfter(
  stored: PredictiveCampaignView | null,
  body: Readonly<Record<string, unknown>>,
  provider: string | null = null,
): PredictiveCampaignView {
  const base: PredictiveCampaignView = stored ?? {
    dialling_mode: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.dialling_mode,
    assignment_mode: AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.assignment_mode,
    telephony_provider: provider,
    abandon_announcement_id: null,
    no_agent_action: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.no_agent_action,
    machine_detection: AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.machine_detection,
  };
  const out = { ...base } as Record<string, unknown>;
  for (const field of PREDICTIVE_CONDITION_FIELDS) {
    if (body[field] !== undefined) out[field] = body[field];
  }
  // `null` in the body clears the clip (`abandon_announcement_id: null`); the others are NOT NULL
  // and a `null` has already been refused by the validators.
  return {
    ...(out as unknown as PredictiveCampaignView),
    abandon_announcement_id: (out['abandon_announcement_id'] as string | null | undefined) ?? null,
  };
}

/**
 * Whether the request makes the campaign predictive: a create in predictive, or a change from
 * power to predictive (a PATCH, a retry override). The one case that needs the flag (check 1).
 */
export function makesPredictive(stored: PredictiveCampaignView | null, after: PredictiveCampaignView): boolean {
  return after.dialling_mode === 'predictive' && stored?.dialling_mode !== 'predictive';
}


/**
 * The first condition `body` breaks (the module note's order), or null. `stored` is the campaign
 * before the request (null on a create; a retry passes its parent with the status `draft`, since
 * the child is a new draft); `after` is {@link predictiveViewAfter}'s; `flagEnabled` is
 * `agency_predictive_enabled` for the campaign's tenant and account, read only when
 * {@link makesPredictive} (pass anything otherwise: it is not read).
 */
export function predictiveConditionsRefusal(input: {
  stored: PredictiveCampaignStored | null;
  body: Readonly<Record<string, unknown>>;
  after: PredictiveCampaignView;
  flagEnabled: boolean;
}): PredictiveRefusal | null {
  const { stored, body, after, flagEnabled } = input;
  const names = (field: string): boolean => body[field] !== undefined;
  // The carrier counts as changed only when the body names a different one: re-sending the stored
  // carrier (a switch between two accounts of one carrier) is not a change (PR25).
  const carrierChanges = names('telephony_provider')
    && (stored === null || body['telephony_provider'] !== stored.telephony_provider);
  const predictive = after.dialling_mode === 'predictive';
  const making = makesPredictive(stored, after);
  const modeChanges = stored !== null && after.dialling_mode !== stored.dialling_mode;

  // 1. The flag, only to make a campaign predictive (PD1, PD10).
  if (making && !flagEnabled) {
    return {
      status: 409, code: 'predictive_not_enabled',
      message: 'Predictive dialling is not turned on for this account.',
      details: { dialling_mode: after.dialling_mode },
    };
  }
  // 2. The mode changes only while a draft or paused (§3).
  if (stored !== null && modeChanges && !DIALLING_MODE_EDITABLE.has(stored.status)) {
    return {
      status: 409, code: 'dialling_mode_locked',
      message: stored.status === 'running'
        ? 'The dialling mode can be changed only while the campaign is a draft or paused; it is running. Pause it first.'
        : `The dialling mode can be changed only while the campaign is a draft or paused; it is ${stored.status}.`,
      details: { dialling_mode: after.dialling_mode, status: stored.status },
    };
  }
  if (predictive) {
    // 3. PD4, both directions.
    if (after.assignment_mode !== 'pool' && (making || names('assignment_mode'))) {
      return making
        ? {
          status: 409, code: 'predictive_needs_shared_list',
          message: 'Predictive needs a shared list: any free agent may take any customer. Use a shared list, or keep Power.',
          details: { dialling_mode: after.dialling_mode, assignment_mode: after.assignment_mode },
        }
        : {
          status: 409, code: 'shared_list_needed_by_predictive',
          message: 'This campaign dials predictively, which needs a shared list: any free agent may take any customer. Switch it to Power to assign contacts to agents.',
          details: { dialling_mode: after.dialling_mode, assignment_mode: after.assignment_mode },
        };
    }
    // 4. The carrier must cancel a ringing call (PD3 as amended by PR2).
    if ((making || carrierChanges) && !carrierSupportsPredictive(after.telephony_provider)) {
      return {
        status: 409, code: 'predictive_carrier_not_capable',
        message: carrierOptsOutOfPredictive(after.telephony_provider)
          ? 'Predictive is not available on this campaign\'s carrier.'
          : 'Predictive needs a carrier that can cancel a call while it rings. This campaign\'s carrier cannot.',
        details: { dialling_mode: after.dialling_mode, telephony_provider: after.telephony_provider },
      };
    }
    // 5. What the no-agent action needs (PD2, PR5): `static_audio`, a clip.
    const needsClip = isNoAgentActionKind(after.no_agent_action) && noAgentActionSpec(after.no_agent_action).needs.includes('clip');
    if (needsClip && after.abandon_announcement_id === null
      && (making || names('no_agent_action') || Object.hasOwn(body, 'abandon_announcement_id'))) {
      return {
        status: 400, code: 'predictive_needs_clip',
        message: 'Predictive needs a recorded message to play when a customer answers and no agent is free. Choose one.',
        details: { abandon_announcement_id: 'Choose the message to play when no agent is free.', no_agent_action: after.no_agent_action },
      };
    }
  }
  // 6. Answering-machine detection, where the carrier declares it (PD6), whatever the mode.
  if (after.machine_detection === true && (stored === null || names('machine_detection') || carrierChanges)
    && !carrierDetectsMachines(after.telephony_provider)) {
    return {
      status: 409, code: 'machine_detection_not_supported',
      message: 'Answering-machine detection is not available on this campaign\'s carrier.',
      details: { machine_detection: true, telephony_provider: after.telephony_provider },
    };
  }
  return null;
}

/**
 * CT4: what of the conditions a template's sections can be judged on, as `{ field: message }`
 * (the template routes' `campaign_template_section_invalid` details). `body` is the sections as a
 * campaign body (`sectionsAsCampaignBody`: a set section's absent fields at their built-in
 * values, an unset section absent):
 *
 *  - PD4 between this section (predictive) and `assignment`, when the template sets both: a non-`pool`
 *    assignment mode is refused, keyed by `dialling_mode`. With `assignment` unset the mode comes
 *    from the chain at New campaign, and the create's check judges it there.
 *  - The carrier, when the template sets `numbers` (account templates, CT15): one that does not
 *    declare `cancelsRinging` is refused, keyed by `telephony_provider`.
 *  - `machine_detection` (whatever the mode), keyed by `machine_detection`: on the template's own
 *    carrier when it sets `numbers`, else refused while no carrier declares `machineDetection`.
 *
 * Not judged on a template: the flag (a template is offered as Power where the account cannot use
 * predictive, CT5's `section_flag_off`), the clip (no section holds `abandon_announcement_id`; the
 * create checks it), and the mode's status lock (a template has no status).
 */
export function predictiveTemplateIssues(body: Readonly<Record<string, unknown>>): Record<string, string> {
  const details: Record<string, string> = {};
  const provider = typeof body['telephony_provider'] === 'string' ? body['telephony_provider'] : null;
  const numbersSet = body['telephony_provider'] !== undefined;
  if (body['dialling_mode'] === 'predictive') {
    const assignment = body['assignment_mode'];
    if (assignment !== undefined && assignment !== 'pool') {
      details['dialling_mode'] = 'Predictive needs a shared list: any free agent may take any customer. Set contact assignment to a shared list, or keep Power.';
    }
    if (numbersSet && !carrierSupportsPredictive(provider)) {
      details['telephony_provider'] = carrierOptsOutOfPredictive(provider)
        ? 'Predictive is not available on this carrier.'
        : 'Predictive needs a carrier that can cancel a call while it rings. This carrier cannot.';
    }
  }
  // Judged on the template's own carrier when it holds one (`numbers`); otherwise on every carrier
  // there is: while none declared it (every carrier until stage 8), a template asking for it could
  // only make every campaign created from it refused (final review). Plivo and Twilio declare it
  // now, so such a template is accepted and the create judges the campaign's own carrier.
  if (body['machine_detection'] === true
    && (numbersSet ? !carrierDetectsMachines(provider) : !carrierNames().some((c) => carrierDetectsMachines(c)))) {
    details['machine_detection'] = numbersSet
      ? 'Answering-machine detection is not available on this carrier.'
      : 'Answering-machine detection is not available on any carrier yet.';
  }
  return details;
}
