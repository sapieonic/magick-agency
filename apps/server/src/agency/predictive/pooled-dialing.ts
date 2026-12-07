/**
 * ─── RING FIRST, PICK THE AGENT AT THE ANSWER: THE INTERFACE (docs/predictive.md §6, stages 4, 5) ─
 *
 * The contract between the two halves of predictive dialling, declared before either is built so
 * they can be built side by side:
 *
 * - **The dialler** (`agency-dialer.ts`, stage 4) implements {@link PooledDialer}: it places a dial
 *   with no agent reserved (a *pooled* dial), builds an agent-neutral panel at the dial, and at the
 *   carrier's answer reserves the longest-waiting `available` agent of the campaign atomically
 *   (one Lua script, one round trip), writes `reserved_agent_id` at the join and binds the agent's
 *   socket; with no agent free it runs the campaign's no-agent action and the attempt ends
 *   abandoned with `no_agent_available` (PD7); a bind that fails runs it too, but the attempt ends
 *   with the bind's own reason (`station_lost`, `bind_failed`; PR17).
 * - **Pacing** (`pacing-engine.ts`, stage 5) decides how many pooled dials to place (the brake's
 *   ratio, PR14), dispatches them through {@link PooledDialer.dialPooled}, reads what is ringing,
 *   cancels surplus ringing calls when the allowance drops, and registers the
 *   {@link PooledCandidateSource} the dialler asks at the answer.
 *
 * Single process only (PD5): a pooled dial is placed only while the server runs without media
 * workers, so the carrier call and every candidate agent's station are in this process.
 */
import type { DialCommand, DialOptions } from '../dial-dispatcher.js';
import type { PreDialClearance } from '../pre-dial-gates.js';
import type { PooledPickHold } from '../agent-state-machine.js';

/**
 * A dial with no agent reserved. A {@link DialCommand} without its agent: the session, its owning
 * replica and the agent's user id are not known until the answer, so the panel built at the dial
 * is agent-neutral (no `booked_by_me`; the caller ID is never an owner's dedicated number).
 */
export type PooledDialCommand = Omit<DialCommand, 'sessionId' | 'ownerReplica' | 'agentUserId' | 'redial'> & {
  readonly pooled: true;
};

/** A pooled dial that has been through the pre-dial gates (the same brand as a reserved dial's). */
export type ClearedPooledDialCommand = PooledDialCommand & { clearance: PreDialClearance };

/**
 * What the dialler may pick from at a pooled dial's answer: the sessions, longest-waiting first
 * being the Lua script's own rule (Redis `since`, ties on session id, as `planTick` and inbound
 * order), and the inbound hold-back (IQ2) the script applies on their state at the answer
 * (`hold`: pass over the `n` longest-idle `available` ones that can take inbound calls; absent:
 * none). The preferred sessions of a waiting caller are already out of `sessionIds`.
 */
export interface PooledCandidates {
  readonly sessionIds: readonly string[];
  readonly hold?: PooledPickHold;
}

/**
 * Pacing's {@link PooledCandidates} for a campaign: its sessions whose stations this process holds,
 * and the hold-back for waiting inbound callers (`pacing/inbound-hold-back.ts`,
 * `pooledPickCandidates`). Synchronous: it runs inside the answer's grace and must not add a
 * round trip.
 */
export type PooledCandidateSource = (campaignId: string) => PooledCandidates;

/** What pacing needs of the dialler for predictive campaigns. Implemented by `AgencyDialer`. */
export interface PooledDialer {
  /**
   * Place a pooled dial. Resolves once the carrier has taken (or refused) the dial, as
   * `executeDial` does; never rejects for a refusal it has settled itself.
   */
  dialPooled(cmd: ClearedPooledDialCommand, opts?: DialOptions): Promise<void>;
  /** The campaign's pooled dials still ringing (not answered, not ended), those being placed included. */
  ringingPooled(campaignId: string): number;
  /**
   * Of `ringingPooled`, the dials placed: those `cancelRingingPooled` may hang up now. A dial still
   * being placed counts as ringing for pacing's sum but cannot be hung up until it is placed.
   */
  cancellablePooled(campaignId: string): number;
  /**
   * Hang up up to `n` of the campaign's ringing pooled dials, the most recently placed first
   * (the least likely to be answered soon). Only for a campaign whose carrier declares
   * `cancelsRinging`; the caller checks. A cancelled dial ends `canceled`, never charged to the
   * customer (the contact goes back at once). Resolves to how many hangups were sent.
   */
  cancelRingingPooled(campaignId: string, n: number): Promise<number>;
  /**
   * Answers on the campaign that found no agent free since the last call (the brake's "waiting
   * customers", PD8), and resets the count.
   */
  takeNoAgentAnswers(campaignId: string): number;
  /** Register (or clear with null) the source of candidates for the answer's pick. */
  registerPooledCandidates(source: PooledCandidateSource | null): void;
}
