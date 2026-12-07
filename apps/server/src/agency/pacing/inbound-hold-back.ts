/**
 * ─── PACING LEAVES ROOM FOR WAITING INBOUND CALLERS (docs/inbound.md §5.2, IQ2; P2) ─────────
 *
 * The inbound connector publishes `inbound_waiting` (`invalidation-bus.ts`) for an account while
 * callers wait for its agents: `n` callers, the sessions they are sticky to, and the campaigns
 * the hold applies to (the routes' agent pools; null: every campaign of the account). The pacing
 * engine keeps the latest per account ({@link InboundHold}) and, on every tick of a campaign the
 * hold applies to, takes agents OUT OF ITS CANDIDATES before it reserves anyone:
 *
 *  1. the preferred sessions (a caller sticky to that agent waits for them: pacing must not put
 *     them on an outbound call first);
 *  2. then the `n` longest-idle candidates left (the ones the connector's search would offer the
 *     callers to: it orders the team longest idle first, as pacing does).
 *
 * Only a station that can take inbound calls is held back, by either rule (IQ46: every console,
 * and a phone that declared `caps=inbound`; the registry's `canTakeInbound`). A phone that cannot
 * is never offered a caller, so holding it back would idle it for nothing: it is kept, preferred
 * or not, does not count toward `n`, and pacing dials it while the agent held back in its place is
 * one the caller can actually be put through to.
 *
 * It subtracts from the idle side, never from `limit − occupied`, which already counts the
 * waiting calls through the account's live total (IB5's third arm), IQ2. The hold is per campaign,
 * so with several campaigns on the account it may hold back up to `n` agents on each: an
 * over-hold, accepted and bounded by `n` (IQ2), and only while callers wait.
 *
 * It is a hint, never an authority: the reservation CAS decides (an inbound offer and a pacing
 * reservation both CAS from `available`; one wins). So the hold lapses at `expiresAt` unless
 * republished (the connector republishes every 2 s while callers wait, and once with `n = 0`).
 *
 * **At a pooled call's answer** (ring first, docs/predictive.md §11) the same rule is applied on
 * the agents' state at the answer, not on any tick's: {@link pooledPickCandidates} leaves the
 * preferred sessions out here (whatever their state: one not `available` would not be picked
 * anyway), and hands the `n` with each candidate's capability to the pick's script
 * (`RESERVE_POOLED_SCRIPT`), which passes over the `n` longest-idle holdable agents among those
 * `available` as it reads them, then picks. Pinned equal to {@link holdBackForInbound} by
 * `agency-agent-pooled-reserve.test.ts`.
 */
import type { PooledCandidates } from '../predictive/pooled-dialing.js';

/** The latest `inbound_waiting` an engine heard for one account. */
export interface InboundHold {
  n: number;
  preferredSessionIds: ReadonlySet<string>;
  /** The campaigns it applies to; null: every campaign of the account. */
  poolCampaignIds: ReadonlySet<string> | null;
  /** Epoch ms: ignored from then on (the bus's backstop). */
  expiresAt: number;
}

/** Whether `hold` applies to `campaignId` at `now`. */
export function inboundHoldApplies(hold: InboundHold | undefined, campaignId: string, now: number): hold is InboundHold {
  if (!hold || now >= hold.expiresAt) return false;
  if (hold.n <= 0 && hold.preferredSessionIds.size === 0) return false;
  return hold.poolCampaignIds === null || hold.poolCampaignIds.has(campaignId);
}

/**
 * Held for a waiting caller by name, whatever the order: a preferred (sticky) session whose station
 * can take inbound calls. The first half of the rule; the second passes over the `n` longest-idle
 * holdable sessions of the rest ({@link holdBackForInbound} here, the pick's script at an answer).
 */
function heldAsPreferred(sessionId: string, hold: InboundHold, canTakeInbound: (sessionId: string) => boolean): boolean {
  return hold.preferredSessionIds.has(sessionId) && canTakeInbound(sessionId);
}

/**
 * The candidates pacing may still reserve (see the header). `candidates` must already be in the
 * engine's order (longest idle first), which is kept. `canTakeInbound` answers for a candidate's
 * station: one that cannot take inbound calls is never held back. Pure: with no hold that
 * applies, the input itself is returned (no copy, on every tick); else a new array.
 */
export function holdBackForInbound<T extends { sessionId: string }>(
  candidates: readonly T[],
  hold: InboundHold | undefined,
  campaignId: string,
  now: number,
  canTakeInbound: (sessionId: string) => boolean,
): readonly T[] {
  if (!inboundHoldApplies(hold, campaignId, now)) return candidates;
  // One pass in the engine's order: the preferred sessions out, then the first `n` of the rest,
  // counting only the stations that can take a caller.
  let toHold = Math.max(0, hold.n);
  return candidates.filter((c) => {
    if (!canTakeInbound(c.sessionId)) return true;
    if (heldAsPreferred(c.sessionId, hold, canTakeInbound)) return false;
    if (toHold === 0) return true;
    toHold--;
    return false;
  });
}

/**
 * The candidates and hold-back of a pooled call's pick (see the header): `local` are the
 * campaign's sessions this process holds, in any order. With no hold that applies, `local` itself
 * and no hold (the answer's cheap path, unchanged); else the preferred sessions that can take
 * inbound calls left out, and, when `n` is above 0 and any candidate can take inbound calls, the
 * hold for the script. Pure.
 */
export function pooledPickCandidates(
  local: readonly string[],
  hold: InboundHold | undefined,
  campaignId: string,
  now: number,
  canTakeInbound: (sessionId: string) => boolean,
): PooledCandidates {
  if (local.length === 0 || !inboundHoldApplies(hold, campaignId, now)) return { sessionIds: local };
  const sessionIds = hold.preferredSessionIds.size === 0
    ? local
    : local.filter((id) => !heldAsPreferred(id, hold, canTakeInbound));
  if (hold.n <= 0 || sessionIds.length === 0) return { sessionIds };
  const holdable = sessionIds.map(canTakeInbound);
  if (!holdable.includes(true)) return { sessionIds };
  return { sessionIds, hold: { n: hold.n, holdable } };
}
