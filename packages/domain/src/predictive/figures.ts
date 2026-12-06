/**
 * ─── A CAMPAIGN'S MEASURED FIGURES ───────────────────────────────────────────
 *
 * A LEAF module: types only (docs/predictive.md §6, stages 1 and 2).
 *
 * What the predictive simulator (`./simulator.ts`) is driven by and what the go/no-go script
 * (PD11) reads out of a campaign's attempts. Each figure is a sample of real calls, not a fitted
 * curve: the simulator draws from the samples, so a long tail in the data is a long tail in the
 * simulation.
 */

export interface CampaignFigures {
  /** Dials the figures were read from (answered or not). */
  readonly dials: number;
  /** Carrier answers over dials, 0..1: the chance a dial is answered. */
  readonly answerProbability: number;
  /** Seconds from the dial to the carrier's answer, one per answered dial. */
  readonly timeToAnswerSec: readonly number[];
  /** Seconds an unanswered dial took to end (rang out, busy, failed), one per unanswered dial. */
  readonly noAnswerSec: readonly number[];
  /**
   * One per bridged call: its talk and its wrap-up, in seconds. The two together are the call's
   * handle time (how long it held its agent); talk alone is what the go/no-go's gain is measured in.
   */
  readonly connected: readonly ConnectedCall[];
  /** Agents who worked the campaign in the period read (distinct reserved agents). */
  readonly agents: number;
  /** Length of the period read, in seconds (first dial to last end). */
  readonly periodSec: number;
  /** Measured agent talk time in the period, in seconds: what a power simulation should come near. */
  readonly talkSec: number;
}

/** A bridged call's two parts, in seconds. */
export interface ConnectedCall {
  readonly talkSec: number;
  readonly wrapupSec: number;
}
