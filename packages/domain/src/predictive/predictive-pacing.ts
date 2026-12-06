/**
 * ─── PREDICTIVE PACING: DIALS FROM THE BRAKE'S RATIO ────────────────────────
 *
 * A LEAF module (docs/predictive.md §4, "Pacing strategy"): imports only its sibling's types and
 * the brake's bounds. Not wired into live dialling until phase 2 (stage 5).
 *
 * Predictive dialling rings first and picks the agent at the answer (stage 4): a ringing call
 * holds no agent. So the campaign's demand is the calls its ratio wants in flight for its free
 * agents, less the calls already in flight:
 *
 *   demand = MAX(0, FLOOR(ratio × MAX(0, idle − waiting)) − ringing)
 *
 * - **Waiting** customers (answered, inside the abandonment grace) are about to take one free
 *   agent each, so those agents are not counted as free for new dials. This is the cautious
 *   choice: the other one (counting a waiting customer as one call in flight, `ratio × idle −
 *   ringing − waiting`) rings more while customers already wait.
 * - **Rounding is down** (FLOOR), so the calls in flight never exceed the ratio; a ratio's
 *   fraction becomes a dial only once there are enough free agents for it (1.5 × 1 agent → 1 call,
 *   1.5 × 2 agents → 3). A tiny epsilon absorbs float error (1.15 × 20 is 22.999… in binary).
 * - At ratio 1 with nothing ringing or waiting it equals `powerPacing`: one dial per free
 *   agent. The ratio is read inside [1, {@link MAX_BRAKE_CEILING}]; a non-finite one reads as 1.
 */
import { MAX_BRAKE_CEILING } from './brake';
import type { PacingInputs, PacingStrategy } from './pacing-strategy';

const FLOAT_EPSILON = 1e-9;

export class PredictivePacing implements PacingStrategy {
  readonly mode = 'predictive' as const;
  /** Calls in flight per free agent, within [1, 3]. */
  readonly ratio: number;

  constructor(ratio: number) {
    this.ratio = Number.isFinite(ratio) ? Math.min(MAX_BRAKE_CEILING, Math.max(1, ratio)) : 1;
    Object.freeze(this);
  }

  demand(inputs: PacingInputs): number {
    const idle = wholeCount(inputs.idleAgents);
    const ringing = wholeCount(inputs.ringing);
    const waiting = wholeCount(inputs.waiting);
    const free = Math.max(0, idle - waiting);
    return Math.max(0, Math.floor(this.ratio * free + FLOAT_EPSILON) - ringing);
  }
}

/** The same reading of a count as `pacing-strategy.ts`: whole, never negative, NaN as 0. */
function wholeCount(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
