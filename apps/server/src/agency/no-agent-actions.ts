import { createChildLogger } from '@magick-agency/observability';
import { DEFAULT_NO_AGENT_ACTION_KIND, type NoAgentActionKind } from '@magick-agency/domain/predictive/no-agent-action';
import type { WebRtcBridgeManager } from '../core/webrtc-bridge-manager.js';
import type { AgencyCampaignRecord } from '../db/models/agency.model.js';
import { resolveAbandonClip } from './abandon-clip.js';

const log = createChildLogger({ component: 'agency-no-agent-action' });

/**
 * ─── NO-AGENT ACTIONS: WHAT RUNS WHEN A CUSTOMER ANSWERS WITH NO AGENT ──────
 *
 * The I/O half of PD2's extension point (docs/predictive.md §4, "No-agent action"). The kinds,
 * what each needs and whether its outcome is abandoned are declared in
 * `packages/domain/src/predictive/no-agent-action.ts`; this file holds what each kind does on a
 * live call, one runner per kind, looked up by {@link noAgentActionFor}.
 *
 * The dialler has already decided the call is abandoned (`AgencyDialer.abandonAnsweredCall`
 * marks it and logs it) before it runs the action. **An action never writes the attempt row.**
 * Whatever it does ends in the bridge's `ended` event, and the dialler's lifecycle handler
 * settles the attempt from that, so there is exactly one place an attempt is settled.
 *
 * **An action never throws.** It runs while a real customer is on the line; the honest outcomes
 * are what the action does or a clean hangup, never an open, silent line.
 */

/** The bridge members the actions use, and only those: a narrow view of what the dialler holds. */
export type NoAgentActionBridge = Pick<WebRtcBridgeManager, 'playClipToCarrierThenHangUp' | 'forceEndWithOutcome'>;

/** What an action is given for one answered call with no agent. */
export interface NoAgentActionContext {
  /** The attempt's id, the bridge call's correlation id. */
  readonly attemptId: string;
  /** The campaign the call was placed for: the authority on whose clip it may play. */
  readonly campaign: Pick<AgencyCampaignRecord, 'tenant_id' | 'account_id' | 'abandon_announcement_id'>;
  readonly bridge: NoAgentActionBridge;
}

/**
 * One kind's runner: what it does. What the kind needs and whether it is abandoned are the
 * domain's (`noAgentActionSpec`), declared once there, not copied here.
 */
export interface NoAgentActionRunner {
  /** Do the action for an answered call with no agent. Ends the call by the bridge; never throws. */
  run(ctx: NoAgentActionContext): Promise<void>;
}

/**
 * `static_audio`: the campaign's uploaded clip to the customer, then a hangup, which is what an
 * abandoned call has always done (`abandon-clip.ts` resolves the clip).
 */
export const staticAudioAction: NoAgentActionRunner = Object.freeze({
  async run({ attemptId, campaign, bridge }: NoAgentActionContext): Promise<void> {
    // Scoped against the CAMPAIGN's own tenancy, not the dial command's. They are
    // the same by construction, but the campaign row is what holds the reference,
    // so it is the authority on whose announcement the reference is allowed to be.
    const clip = await resolveAbandonClip(campaign.abandon_announcement_id, {
      tenantId: campaign.tenant_id,
      accountId: campaign.account_id,
    });
    if (clip.hash) {
      const played = await bridge.playClipToCarrierThenHangUp(attemptId, {
        clipHash: clip.hash,
        outcome: 'abandoned',
      });
      if (played) return;
      log.warn({ attemptId }, 'Abandon clip could not be played — hanging up bare');
    }

    // No clip, or it could not reach the carrier. Hang up anyway: an open line
    // with nobody on it is worse than a short one, and the attempt is still
    // recorded `abandoned` by the lifecycle handler either way.
    await bridge.forceEndWithOutcome(attemptId, 'abandoned');
  },
});

const RUNNERS: Readonly<Record<NoAgentActionKind, NoAgentActionRunner>> = Object.freeze({
  static_audio: staticAudioAction,
});

/** The runner of one kind. */
export function noAgentActionFor(kind: NoAgentActionKind): NoAgentActionRunner {
  return RUNNERS[kind];
}

/**
 * The no-agent action this campaign has chosen: its `no_agent_action` (0096, PD2), read here and
 * nowhere else. A kind this build has no runner for (a later kind such as `ai_agent` or
 * `reserve_phone`, written by a newer build; or a record without the column) runs the default,
 * `static_audio`: the customer always gets an action, never an open line. Power and predictive
 * campaigns share it: whichever path finds no agent at the answer runs the same action.
 */
export function noAgentActionKindOf(
  campaign: Pick<AgencyCampaignRecord, 'id'> & Partial<Pick<AgencyCampaignRecord, 'no_agent_action'>>,
): NoAgentActionKind {
  const chosen = campaign.no_agent_action;
  return chosen !== undefined && Object.hasOwn(RUNNERS, chosen)
    ? chosen as NoAgentActionKind
    : DEFAULT_NO_AGENT_ACTION_KIND;
}
