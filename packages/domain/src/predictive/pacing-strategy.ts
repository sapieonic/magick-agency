/**
 * ─── PACING STRATEGY: HOW MANY DIALS A CAMPAIGN ASKS FOR ────────────────────
 *
 * A LEAF module: no imports, no I/O (docs/predictive.md §4, "Pacing strategy").
 *
 * The pacing engine asks the campaign's strategy for its **demand**: how many new dials it wants
 * this tick. The engine then bounds that demand by the account's headroom, split between the
 * account's campaigns by the round (MC1–MC2, `apps/server/src/agency/pacing/round.ts`), and by the
 * carrier scopes (PL14, CR13). The strategy never sees the account: it says what the campaign
 * would like, the round says what it may have. So a campaign alone on its account dials
 *
 *   MAX(0, MIN(limit − occupied, demand))
 *
 * ({@link loneCampaignDials}), which for {@link powerPacing} is exactly the power law the engine
 * has always applied, `MAX(0, MIN(limit − occupied, idle))`.
 *
 * Two strategies (PD1): `power` (every campaign that does not ring first, a predictive one dialling
 * 1:1 included, PD9/PD10) and `predictive` (`./predictive-pacing.ts`, a ring-first campaign's).
 */

/** A campaign's dialling mode (PD1). `power` unless it is set to `predictive`. */
export type DiallingMode = 'power' | 'predictive';

/** What a strategy reads on one tick. Every count is a whole number, never negative. */
export interface PacingInputs {
  /**
   * Agents on this campaign in `available` that this tick may reserve: after the inbound
   * hold-back (IQ2) and, for an owner-assigned campaign, only those with work due (CA3). The
   * power law's `idle`.
   */
  readonly idleAgents: number;
  /** This campaign's dials placed and still ringing (not answered). Power ignores it. */
  readonly ringing?: number;
  /** This campaign's answered customers waiting for an agent. Power ignores it. */
  readonly waiting?: number;
}

/** One way of choosing how many dials a campaign asks for. Pure: the same inputs, the same answer. */
export interface PacingStrategy {
  readonly mode: DiallingMode;
  /** New dials this campaign asks for this tick, before the account's split. Whole, never negative. */
  demand(inputs: PacingInputs): number;
}

/** A count read as a whole number, never negative (NaN reads as 0). Shared by every strategy. */
export function wholeCount(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Today's rule: one dial for each free agent, every one reserved before the dial (the founding
 * invariant, PD1). Ringing and waiting calls do not change it: each already holds its agent.
 */
export const powerPacing: PacingStrategy = Object.freeze({
  mode: 'power' as const,
  demand: (inputs: PacingInputs): number => wholeCount(inputs.idleAgents),
});

/**
 * The per-tick law for a campaign alone on its account this round: its demand bounded by the
 * account's headroom. `limit` is the account's `max_concurrent_calls`, `occupied` every live
 * call on the account (attempts, the soft phone's live calls, the pending-dial ledger).
 */
export function loneCampaignDials(
  strategy: PacingStrategy,
  account: { readonly limit: number; readonly occupied: number },
  inputs: PacingInputs,
): number {
  return Math.max(0, Math.min(account.limit - account.occupied, strategy.demand(inputs)));
}
