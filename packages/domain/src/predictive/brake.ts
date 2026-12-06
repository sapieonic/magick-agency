/**
 * ─── THE BRAKE: HOW MANY CALLS A PREDICTIVE CAMPAIGN RINGS PER FREE AGENT ────
 *
 * A LEAF module (its one import, the abandonment rate, is a leaf too): no I/O, no clock (docs/predictive.md PD8, PD9, §5). The caller owns
 * time: every function takes the moment or the counts it needs and returns a new state, so the
 * same calls give the same ratio, in the server (phase 2) and in the simulator (`./simulator.ts`).
 *
 * The **ratio** is calls in flight per free agent (`./predictive-pacing.ts` turns it into dials).
 * It is always within [1, ceiling]. Three rules move it:
 *
 * 1. **Every 15 s, {@link adjustBrake}** (PD8): free agents against answered customers waiting,
 *    each averaged over the last minute (the samples this state keeps). Any customer waited in
 *    the minute → down by {@link BrakeSettings.stepDown}; nobody waited and at least
 *    {@link BrakeSettings.upMinFreeAgents} agent was free on average → up by
 *    {@link BrakeSettings.stepUp}; otherwise (nobody waited, nobody free) it holds. Never above
 *    the ceiling, never below 1. A customer who waits at all is the sign of over-dialling, since
 *    ring-first joins a free agent at once: an earlier draft moved down only when waiting
 *    customers outnumbered free agents, and in the simulator that almost never fired (the grace
 *    is 3 s, so the minute's mean of waiting customers stays tiny) and left the day's rate rule to
 *    do all the braking in a 1:1 sawtooth; with no minute check at all it let 20% through where
 *    this rule alone holds about 6% (`simulator.test.ts`, the 70% answer campaign).
 * 2. **Every minute, {@link checkBrake}** (PD8): abandoned today over answered today above the
 *    target → straight to 1:1, held there until the day's rate is back at or under the target
 *    (then rule 1 climbs again from 1). More than half of the last minute's answers abandoned,
 *    with at least 20 answers → the ratio is halved at once.
 * 3. **Too few agents (PD9)**: fewer than the minimum on the campaign and not on a break → 1:1.
 *    {@link adjustBrake} sets the ratio to 1 and {@link brakeRatio} (what pacing reads on every
 *    tick, between adjustments) answers 1, so a drop in agents takes effect at the next tick.
 *
 * ── "Nothing is enforced before 50 answered calls in the day" (PD8) ── read LITERALLY here:
 * neither abandonment rule of `checkBrake` (the day's rate, the burst) acts while fewer than
 * {@link BrakeSettings.enforceFromAnswered} calls were answered today; the 15 s rule still moves
 * the ratio inside [1, ceiling], and PD9 still applies. A day that starts again (answered back
 * under 50) also releases a 1:1 hold. THE OTHER READING, to put to Manas: "enforced" means the
 * whole brake, so a predictive campaign dials 1:1 (as power) until 50 calls were answered today,
 * and only then may the ratio rise. That one is safer on a small day and slower to gain; switching
 * to it is small: `checkBrake` holds 1:1 under the gate as it does on a breach.
 *
 * ── Step sizes (defaults, pending Manas) ── up 0.1 and down 0.2 per 15 s: climbing from 1:1 to
 * the 2.0 default ceiling takes 10 steps (2.5 minutes) of agents waiting with nobody waiting;
 * coming back down is twice as fast, because a customer waiting costs more than an agent waiting.
 * The ratio is kept to two decimals so repeated steps never drift (1.1 + 0.1 + ... stays exact).
 *
 * ── Recovery ── a held 1:1 ends at the first minute check whose day rate is at or under the
 * target (no margin below it). At 1:1 nothing is abandoned, so the day's rate falls as answers
 * accumulate, and the climb back is the 15 s rule's, 0.1 at a time, which is its own damping.
 */
import { abandonmentRatePct } from '../abandonment-predicate';

/** What the brake reads from the campaign's settings (§5) and its own tuning. */
export interface BrakeSettings {
  /** Most calls per free agent, the ceiling the ratio never goes above (§5: 2.0, 1.0–3.0). */
  readonly ceiling: number;
  /** Target abandoned rate, in percent (§5: 2). Kept below the 24-hour pause limit (3%). */
  readonly targetAbandonedPct: number;
  /** Fewest agents on the campaign and not on a break for predictive dialling (PD9: 10). */
  readonly minimumAgents: number;
  /** How often {@link adjustBrake} runs, in ms (PD8: 15 s). The caller's cadence; kept for it. */
  readonly adjustIntervalMs: number;
  /** How far back the 15 s comparison averages, in ms (PD8: the last minute). */
  readonly smoothingWindowMs: number;
  /** Answered calls today before either abandonment rule acts (PD8: 50). */
  readonly enforceFromAnswered: number;
  /** Fewest answers in the last minute for the burst rule (PD8: 20). */
  readonly burstMinAnswered: number;
  /** Ratio added on an "agents wait, nobody waiting" adjustment. */
  readonly stepUp: number;
  /** Ratio taken off on a "customers wait" adjustment. */
  readonly stepDown: number;
  /** Free agents, on average over the window, before the ratio may move up. */
  readonly upMinFreeAgents: number;
}

/** The lowest and highest ceilings a campaign may set (§5). */
export const MIN_BRAKE_CEILING = 1;
export const MAX_BRAKE_CEILING = 3;

/** The smallest step the brake moves by: the ratio is kept to two decimals. */
export const MIN_BRAKE_STEP = 0.01;

export const DEFAULT_BRAKE_SETTINGS: BrakeSettings = Object.freeze({
  ceiling: 2,
  targetAbandonedPct: 2,
  minimumAgents: 10,
  adjustIntervalMs: 15_000,
  smoothingWindowMs: 60_000,
  enforceFromAnswered: 50,
  burstMinAnswered: 20,
  stepUp: 0.1,
  stepDown: 0.2,
  upMinFreeAgents: 1,
});

/**
 * Settings with the defaults filled in and every value made safe: the ceiling clamped to
 * [1, 3], counts whole and never negative, steps and windows positive. A non-finite value reads
 * as its default.
 */
export function brakeSettings(partial: Partial<BrakeSettings> = {}): BrakeSettings {
  const d = DEFAULT_BRAKE_SETTINGS;
  const num = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) ? v : fallback;
  return Object.freeze({
    ceiling: clamp(num(partial.ceiling, d.ceiling), MIN_BRAKE_CEILING, MAX_BRAKE_CEILING),
    targetAbandonedPct: Math.max(0, num(partial.targetAbandonedPct, d.targetAbandonedPct)),
    minimumAgents: Math.max(0, Math.floor(num(partial.minimumAgents, d.minimumAgents))),
    adjustIntervalMs: positive(num(partial.adjustIntervalMs, d.adjustIntervalMs), d.adjustIntervalMs),
    smoothingWindowMs: positive(num(partial.smoothingWindowMs, d.smoothingWindowMs), d.smoothingWindowMs),
    enforceFromAnswered: Math.max(0, Math.floor(num(partial.enforceFromAnswered, d.enforceFromAnswered))),
    burstMinAnswered: Math.max(1, Math.floor(num(partial.burstMinAnswered, d.burstMinAnswered))),
    // At least 0.01: the ratio is kept to two decimals, so a smaller step would round to no move.
    stepUp: Math.max(MIN_BRAKE_STEP, positive(num(partial.stepUp, d.stepUp), d.stepUp)),
    stepDown: Math.max(MIN_BRAKE_STEP, positive(num(partial.stepDown, d.stepDown), d.stepDown)),
    upMinFreeAgents: Math.max(0, num(partial.upMinFreeAgents, d.upMinFreeAgents)),
  });
}

/** One 15 s observation, kept for the last minute's average. */
export interface BrakeSample {
  readonly atMs: number;
  readonly freeAgents: number;
  readonly waiting: number;
}

/** Why the ratio is what it is after the last call: for traces and, later, the health strip (PD10). */
export type BrakeReason =
  | 'start'
  | 'up'
  | 'down'
  | 'hold'
  | 'at_ceiling'
  | 'agents_below_minimum'
  | 'held_day_rate'
  | 'day_rate_over_target'
  | 'day_rate_recovered'
  | 'burst_halved'
  | 'not_enforced_yet'
  | 'checked'
  | 'counts_unreadable';

export interface BrakeState {
  /** Calls in flight per free agent, within [1, ceiling], two decimals. */
  readonly ratio: number;
  /** Held at 1:1 by the day's rate until it recovers (PD8). */
  readonly heldAtOne: boolean;
  /** The 15 s observations inside the smoothing window, oldest first. */
  readonly samples: readonly BrakeSample[];
  readonly reason: BrakeReason;
}

/** A campaign starts predictive dialling at 1:1, as power does, and climbs from there. */
export function initialBrakeState(): BrakeState {
  return Object.freeze({ ratio: 1, heldAtOne: false, samples: Object.freeze([]), reason: 'start' as const });
}

/**
 * What the 15 s adjustment reads. `freeAgents` and `waiting` may be the counts at that moment or
 * their time-weighted averages since the last adjustment (the simulator passes averages); the
 * brake averages whatever it is given over the smoothing window.
 */
export interface BrakeObservation {
  readonly atMs: number;
  /** Agents on the campaign in `available`, free to take an answered customer. */
  readonly freeAgents: number;
  /** Answered customers waiting for an agent (inside the abandonment grace). */
  readonly waiting: number;
  /** Agents on the campaign and not on a break (PD9). */
  readonly agents: number;
}

/** The 15 s rule (PD8) and PD9. Pure: returns the next state. */
export function adjustBrake(state: BrakeState, observation: BrakeObservation, settings: BrakeSettings): BrakeState {
  const sample: BrakeSample = Object.freeze({
    atMs: observation.atMs,
    freeAgents: nonNegative(observation.freeAgents),
    waiting: nonNegative(observation.waiting),
  });
  const from = observation.atMs - settings.smoothingWindowMs;
  const samples = Object.freeze([...state.samples.filter((s) => s.atMs > from && s.atMs <= observation.atMs), sample]);

  if (nonNegative(observation.agents) < settings.minimumAgents) {
    return next(state, 1, samples, 'agents_below_minimum');
  }
  if (state.heldAtOne) return next(state, 1, samples, 'held_day_rate');

  const meanFree = mean(samples.map((s) => s.freeAgents));
  const meanWaiting = mean(samples.map((s) => s.waiting));
  const current = clampRatio(state.ratio, settings);
  if (meanWaiting > 0) {
    // Any customer waited in the minute: over-dialling (module note, rule 1).
    return next(state, clampRatio(current - settings.stepDown, settings), samples, 'down');
  }
  // Nobody waited (the branch above): agents free on average → up.
  if (meanFree >= settings.upMinFreeAgents) {
    const up = clampRatio(current + settings.stepUp, settings);
    return next(state, up, samples, up === current ? 'at_ceiling' : 'up');
  }
  return next(state, current, samples, 'hold');
}

/** Answered and abandoned calls over a period (the day, or the last minute). */
export interface AbandonCounts {
  readonly answered: number;
  readonly abandoned: number;
}

/** The minute rules (PD8): the day's rate and the burst, both behind the 50-answer gate. */
export function checkBrake(
  state: BrakeState,
  today: AbandonCounts,
  lastMinute: AbandonCounts,
  settings: BrakeSettings,
): BrakeState {
  // Counts that could not be read (a failed query reaching here as NaN, or a negative) change
  // nothing: reading them as 0 would fall under the 50-answer gate and release a 1:1 hold.
  if (![today.answered, today.abandoned, lastMinute.answered, lastMinute.abandoned].every(isCount)) {
    return next(state, state.ratio, state.samples, 'counts_unreadable');
  }
  if (today.answered < settings.enforceFromAnswered) {
    // Literal reading of "nothing is enforced before 50 answered calls in the day" (module note).
    return next(state, clampRatio(state.ratio, settings), state.samples, 'not_enforced_yet', false);
  }
  // The day's rate by the compliance number's own definition (null, nothing answered: under).
  const dayPct = abandonmentRatePct(today);
  if (dayPct !== null && dayPct > settings.targetAbandonedPct) {
    return next(state, 1, state.samples, state.heldAtOne ? 'held_day_rate' : 'day_rate_over_target', true);
  }
  if (lastMinute.answered >= settings.burstMinAnswered && lastMinute.abandoned * 2 > lastMinute.answered) {
    return next(state, clampRatio(state.ratio / 2, settings), state.samples, 'burst_halved', false);
  }
  return next(
    state, clampRatio(state.ratio, settings), state.samples, state.heldAtOne ? 'day_rate_recovered' : 'checked', false,
  );
}

/**
 * The ratio pacing uses on a tick (`new PredictivePacing(brakeRatio(...))`): 1 while held or with
 * fewer agents than the minimum (PD9), else the state's ratio inside [1, ceiling].
 */
export function brakeRatio(state: BrakeState, agents: number, settings: BrakeSettings): number {
  if (state.heldAtOne || nonNegative(agents) < settings.minimumAgents) return 1;
  return clampRatio(state.ratio, settings);
}

function next(
  state: BrakeState,
  ratio: number,
  samples: readonly BrakeSample[],
  reason: BrakeReason,
  heldAtOne: boolean = state.heldAtOne,
): BrakeState {
  return Object.freeze({ ratio, heldAtOne, samples, reason });
}

function clampRatio(ratio: number, settings: BrakeSettings): number {
  const safe = Number.isFinite(ratio) ? ratio : 1;
  // Rounded before the clamp, so a ceiling with more decimals than two is never overshot.
  return clamp(Math.round(safe * 100) / 100, 1, settings.ceiling);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function positive(n: number, fallback: number): number {
  return n > 0 ? n : fallback;
}

/** A count that can be read: finite and not negative. */
function isCount(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

function nonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}
