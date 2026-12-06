/**
 * ─── A CAMPAIGN'S ROLLING ESTIMATES: ANSWER, RING, HANDLE, AGENTS FREEING ───
 *
 * A LEAF module: no I/O, imports only the figures types (docs/predictive.md §6, stage 1).
 *
 * Stage 1 measures, and nothing acts on it: the server publishes these per running campaign as
 * gauges (`apps/server/src/agency/predictive-estimates-metrics.ts`), and the go/no-go of PD11
 * reads {@link buildCampaignFigures} over a longer period. Everything here is deterministic: the
 * same rows, the same `nowMs`, the same answer.
 *
 * ── The window ───────────────────────────────────────────────────────────────
 *
 * A seconds-to-minutes window ({@link ESTIMATE_WINDOW_SEC}, 10 minutes), not the Insights
 * 15-minute buckets and not the 24 h abandonment window: the forecast wants what the floor is
 * doing now. Two halves, because each figure has its own way of being biased by a window:
 *
 * - **Dials** (answer probability, time to answer) are taken by when they were DIALLED, from
 *   `nowMs − windowSec` to `nowMs − settleSec`. The newest {@link ESTIMATE_SETTLE_SEC} seconds
 *   are left out whole, answered or not. A dial still ringing is not yet a non-answer, and it
 *   cannot simply be dropped either: answers come back in seconds while no-answers ring out for
 *   up to the carrier's ring timeout, so among the newest dials the answered ones have resolved
 *   and the unanswered ones mostly have not, and "answered / resolved" over them reads high.
 *   Leaving out every dial younger than the longest ring (Plivo's 45 s ring timeout plus the
 *   bridge's 30 s margin) means every dial counted has had the time to resolve. A dial older
 *   than that and still unresolved (rare: a carrier that never said) is counted in
 *   `unresolvedDials` and in neither term of the probability.
 * - **Handled calls** (handle time, and the samples the agents-freeing forecast draws from) are
 *   taken by when the agent was FREED (wrap-up ended, or the call ended when there was no
 *   wrap-up) in the last `windowSec`. Taken by dial time instead, every call longer than its age
 *   would be missing, which is most of the long calls; taken by completion, in a steady state the
 *   calls completing in a window are distributed as handle times are. A call still in wrap-up is
 *   not a sample yet (its handle time is not known); the agents-freeing forecast covers the
 *   agents in that state. Calls freed in the window but dialled more than
 *   {@link HANDLE_LOOKBACK_SEC} ago are left out (the SQL's index bound; a call over an hour).
 *
 * ── What a handle time is ──────────────────────────────────────────────────────
 *
 * Talk plus wrap-up, as the house measures each: talk is `ended_at − bridged_at` (the AGENT's
 * leg, not the persisted `talk_seconds`, which runs from the carrier's answer and is non-zero on
 * an abandoned call), wrap-up is `wrapup_ended_at − wrapup_started_at` (never `wrapup_seconds`,
 * which is the window OWED, the campaign's own setting). A call whose wrap-up ended with a
 * resolution that does not measure the work (`forced`, `agent_left`, `campaign_stopped`) is not a
 * sample, as the supervisor's average wrap-up leaves it out; a call with no wrap-up at all (a
 * timerless campaign with no outcome required) is a sample with wrap-up 0. An `orphaned` call is
 * never a sample: the reaper stamps its end at sweep time.
 *
 * ── Null, never 0 ──────────────────────────────────────────────────────────────
 *
 * Every estimate below its minimum sample ({@link MIN_ESTIMATE_SAMPLES}) is `null`, published as
 * an absent series. "No answers yet" and "nobody answers" are different findings.
 */

import type { CampaignFigures, ConnectedCall } from './figures';

/** The rolling window, in seconds: the last 10 minutes. */
export const ESTIMATE_WINDOW_SEC = 600;

/**
 * Dials younger than this are left out of the dial half whole, answered or not, so that every
 * dial counted has had the time to resolve: Plivo's default ring timeout (45 s,
 * `PLIVO_RING_TIMEOUT_SECONDS`) plus the bridge's `RING_DEADLINE_MARGIN_SECONDS` (30 s).
 */
export const ESTIMATE_SETTLE_SEC = 75;

/**
 * How far back by DIAL time a handled call may have been placed and still count when it was
 * freed in the window. Bounds the SQL's index range; a call that held its agent longer than this
 * is not a sample.
 */
export const HANDLE_LOOKBACK_SEC = 3600;

/** Fewest samples behind an estimate; below it the estimate is null (absent), never 0. */
export const MIN_ESTIMATE_SAMPLES = 20;

/** The brake's interval (PD8): "free within" is asked over this many seconds. */
export const FREE_WITHIN_SEC = 15;

/**
 * The wrap-up resolutions that measure how long wrap-up takes. The same three the supervisor's
 * average wrap-up reads (`WRAPUP_MEASURED_RESOLUTIONS_SQL` in the server's SQL fragments).
 */
export const MEASURED_WRAPUP_RESOLUTIONS: readonly string[] = Object.freeze([
  'disposition_submitted', 'auto_return', 'agent_returned',
]);

/** One attempt's timeline, as read from `agency_call_attempts` (epoch ms; null where unset). */
export interface AttemptTiming {
  readonly dialedAtMs: number | null;
  readonly answeredAtMs: number | null;
  readonly bridgedAtMs: number | null;
  /** The carrier leg's end; null while the call is live. */
  readonly endedAtMs: number | null;
  /** `outcome`; only `orphaned` is read (never a handle sample). */
  readonly outcome: string | null;
  readonly wrapupStartedAtMs: number | null;
  readonly wrapupEndedAtMs: number | null;
  /** `wrapup_resolution`; see {@link MEASURED_WRAPUP_RESOLUTIONS}. */
  readonly wrapupResolution: string | null;
  /**
   * Who worked it, for {@link CampaignFigures.agents}: whatever the caller keys an agent by (the
   * go/no-go should pass the agent's user id, as a session is one shift). Null when none.
   */
  readonly agent: string | null;
  /**
   * Whether pacing placed it. Required, so a reader that forgets to select it does not compile
   * (absent was "paced", which would count agents' own dials silently). An agent's own dial (`agent_manual`) and a wrap-up
   * redial (`redial_of_attempt_id`) are not: they are left out of the dial figures (answer
   * probability, time to answer, unanswered dials), which describe what a paced dial brings, and
   * kept in the handle samples, since any call keeps its agent busy.
   */
  readonly paced: boolean;
}

/** What a window holds, before any estimate: counts and the raw samples. */
export interface WindowSamples {
  /** Dials in the dial half that resolved: answered, or ended unanswered. */
  readonly resolvedDials: number;
  /** Of those, the answered. */
  readonly answeredDials: number;
  /** Dials in the dial half not yet resolved (in neither term of the probability). */
  readonly unresolvedDials: number;
  /** Seconds from dial to answer, one per answered dial in the dial half. */
  readonly timeToAnswerSec: readonly number[];
  /** Handle seconds (talk + wrap-up), one per call freed in the window. */
  readonly handleSec: readonly number[];
  /** Wrap-up seconds of the same calls, in the same order (0 for a call with no wrap-up). */
  readonly wrapupSec: readonly number[];
}

/** Options shared by the window readers; each defaults to the constant of the same name. */
export interface WindowOptions {
  readonly windowSec?: number;
  readonly settleSec?: number;
  readonly handleLookbackSec?: number;
}

/** A dial that has resolved: the carrier answered, or the call ended without an answer. */
function resolved(row: AttemptTiming): boolean {
  return row.answeredAtMs !== null || row.endedAtMs !== null;
}

/** Seconds between two instants, never negative (a clock step must not mint a negative sample). */
function secondsBetween(fromMs: number, toMs: number): number {
  return Math.max(0, (toMs - fromMs) / 1000);
}

/** The agent leg's talk of a bridged call that ended and is not orphaned, else null. */
function talkOf(row: AttemptTiming): number | null {
  if (row.bridgedAtMs === null || row.endedAtMs === null || row.outcome === 'orphaned') return null;
  return secondsBetween(row.bridgedAtMs, row.endedAtMs);
}

/**
 * The agent-leg talk and measured wrap-up of a handled call, or null when the row is not a
 * handle sample (not bridged, not ended, orphaned, still in wrap-up, or a wrap-up that does not
 * measure the work). `freedAtMs` is when the agent was freed: the wrap-up's end, or the call's
 * end when there was no wrap-up.
 */
function handled(row: AttemptTiming): { talkSec: number; wrapupSec: number; freedAtMs: number } | null {
  const talkSec = talkOf(row);
  if (talkSec === null) return null;
  if (row.wrapupStartedAtMs === null) return { talkSec, wrapupSec: 0, freedAtMs: row.endedAtMs! };
  if (row.wrapupEndedAtMs === null) return null;
  if (row.wrapupResolution === null || !MEASURED_WRAPUP_RESOLUTIONS.includes(row.wrapupResolution)) return null;
  return {
    talkSec,
    wrapupSec: secondsBetween(row.wrapupStartedAtMs, row.wrapupEndedAtMs),
    freedAtMs: row.wrapupEndedAtMs,
  };
}

/**
 * The window's counts and samples from attempt rows. The reference definition: the server's
 * grouped SQL (`predictive-window.repository.ts`) computes the same thing in one statement, and
 * its integration test holds the two equal on the same rows.
 */
export function windowSamples(
  rows: readonly AttemptTiming[], nowMs: number, opts: WindowOptions = {},
): WindowSamples {
  const windowMs = (opts.windowSec ?? ESTIMATE_WINDOW_SEC) * 1000;
  const settleMs = (opts.settleSec ?? ESTIMATE_SETTLE_SEC) * 1000;
  const lookbackMs = (opts.handleLookbackSec ?? HANDLE_LOOKBACK_SEC) * 1000;
  let resolvedDials = 0;
  let answeredDials = 0;
  let unresolvedDials = 0;
  const timeToAnswerSec: number[] = [];
  const handleSec: number[] = [];
  const wrapupSec: number[] = [];
  for (const row of rows) {
    if (row.dialedAtMs === null) continue;
    // The dial half: paced dials dialled in (now − window, now − settle].
    if (row.paced && row.dialedAtMs > nowMs - windowMs && row.dialedAtMs <= nowMs - settleMs) {
      if (!resolved(row)) {
        unresolvedDials += 1;
      } else {
        resolvedDials += 1;
        if (row.answeredAtMs !== null) {
          answeredDials += 1;
          timeToAnswerSec.push(secondsBetween(row.dialedAtMs, row.answeredAtMs));
        }
      }
    }
    // The handle half: freed in (now − window, now], dialled within the lookback.
    if (row.dialedAtMs > nowMs - lookbackMs) {
      const h = handled(row);
      if (h && h.freedAtMs > nowMs - windowMs && h.freedAtMs <= nowMs) {
        handleSec.push(h.talkSec + h.wrapupSec);
        wrapupSec.push(h.wrapupSec);
      }
    }
  }
  return { resolvedDials, answeredDials, unresolvedDials, timeToAnswerSec, handleSec, wrapupSec };
}

/**
 * The `p` quantile (0..1) of `samples`, nearest-rank: the smallest sample with at least `p` of
 * the samples at or below it. Always one of the samples, so a p50 of whole seconds is a whole
 * second. Null for no samples.
 */
export function quantile(samples: readonly number[], p: number): number | null {
  return samples.length === 0 ? null : quantileOfSorted(Float64Array.from(samples).sort(), p);
}

/** {@link quantile} of samples already sorted ascending (sort once, read several ranks). */
function quantileOfSorted(sorted: ArrayLike<number>, p: number): number {
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1]!;
}

function mean(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  let sum = 0;
  for (const s of samples) sum += s;
  return sum / samples.length;
}

/**
 * An agent the forecast waits on: on a call (`on_call`) or in its wrap-up (`wrapup`), and for
 * how long it has been in that state (from the agent hash's `since`).
 */
export interface BusyAgent {
  readonly phase: 'call' | 'wrapup';
  readonly elapsedSec: number;
}

/**
 * When one busy agent will be free: the empirical distribution of the time left, given how long
 * it has already been busy.
 *
 * An agent on a call `e` seconds draws from the handle samples (talk + wrap-up: the whole of what
 * it still has to do), an agent `e` seconds into its wrap-up from the wrap-up samples (its talk is
 * done; the hash's `since` was restamped when the wrap-up began). Either way the time left is the
 * residual `H − e` over the samples the agent could still be: on a call, those whose TALK is
 * longer than `e` (a call whose talk ended before `e` would be in its wrap-up); in wrap-up, those
 * whose wrap-up is longer than `e`. Each is equally likely.
 *
 * **When no sample exceeds `e`** (the agent has outlasted every call in the window), there is
 * nothing to condition on. The forecast then takes the time left as memoryless with the mean of
 * the samples (an exponential): a long call says little about how much longer it runs. That is
 * deliberately the cautious side: the other easy answer, "any moment now" (0), would have a
 * predictive campaign count on an agent who may be on the phone for another ten minutes, which is
 * how an over-dial becomes an abandoned call.
 */
type Residual =
  | { readonly kind: 'empirical'; readonly left: readonly number[] }
  | { readonly kind: 'memoryless'; readonly meanSec: number };

function residualOf(agent: BusyAgent, handleSec: readonly number[], wrapupSec: readonly number[]): Residual {
  const samples = agent.phase === 'call' ? handleSec : wrapupSec;
  const e = Math.max(0, Number.isFinite(agent.elapsedSec) ? agent.elapsedSec : 0);
  // What being busy for `e` seconds proves: on a call, that the TALK is longer than `e` (a call
  // whose talk ended earlier is in its wrap-up by now, whatever its wrap-up's length); in wrap-up,
  // that the wrap-up is. `handleSec[i]` and `wrapupSec[i]` are the same call (paired by
  // construction), so the talk is their difference. Conditioning on `talk + wrap-up > e` instead
  // would keep calls that could not be this one and read the time left short.
  const left: number[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const proven = agent.phase === 'call' ? handleSec[i]! - (wrapupSec[i] ?? 0) : samples[i]!;
    if (proven > e) left.push(samples[i]! - e);
  }
  if (left.length > 0) return { kind: 'empirical', left };
  // `samples` is non-empty here (the caller checks the minimum on the handle samples, and the
  // wrap-up samples are the same calls), so the mean is defined. It can be 0 (an agent in a
  // wrap-up when every measured call had none): the agent has already outlasted all of them, so
  // "free now" would be the over-dial this fallback exists to avoid. The mean is then at least the
  // time already spent, and never under a second.
  const m = mean(samples) ?? 0;
  return { kind: 'memoryless', meanSec: m > 0 ? m : Math.max(1, e) };
}

/** The expected time left for one agent, in seconds. */
function expectedLeft(r: Residual): number {
  return r.kind === 'empirical' ? mean(r.left)! : r.meanSec;
}

/** The chance one agent is free within `t` seconds. */
function freeWithin(r: Residual, t: number): number {
  if (r.kind === 'empirical') {
    let within = 0;
    for (const x of r.left) if (x <= t) within += 1;
    return within / r.left.length;
  }
  return r.meanSec <= 0 ? 1 : 1 - Math.exp(-t / r.meanSec);
}

/**
 * The expected seconds until the FIRST of the agents is free: `E[min Rᵢ] = ∫₀^∞ Πᵢ P(Rᵢ > t) dt`,
 * the agents taken as independent. Exact: between the empirical agents' breakpoints the product
 * of their survivals is a constant `C`, and the memoryless agents contribute `e^{−λt}` with `λ`
 * the sum of their rates, so each piece integrates in closed form.
 */
function expectedFirstFree(residuals: readonly Residual[]): number {
  let lambda = 0;
  const empirical: Array<readonly number[]> = [];
  for (const r of residuals) {
    if (r.kind === 'empirical') empirical.push(r.left);
    else if (r.meanSec <= 0) return 0; // free at once
    else lambda += 1 / r.meanSec;
  }
  if (empirical.length === 0) return 1 / lambda;
  /** `∫_a^b C·e^{−λt} dt`. */
  const piece = (c: number, a: number, b: number): number =>
    lambda === 0 ? c * (b - a) : (c / lambda) * (Math.exp(-lambda * a) - Math.exp(-lambda * b));
  // One sweep over every residual of every agent, in order (it runs on the main process every
  // 15 s for every running campaign, so never a pass per breakpoint: O(B log B) for B residuals).
  // Each agent's survival on [from, to) is (its residuals above `from`) ÷ (all of them); `c` is
  // their product, kept as each agent's count drops. Every residual is above 0 (`H > e`), so all
  // agents start at 1; once any agent's last residual is passed the product is 0 for good.
  // The sweep ends when the first agent runs out of residuals: at the smallest of the agents'
  // largest residuals. Nothing after it is read, so nothing after it is sorted.
  let cutoff = Number.POSITIVE_INFINITY;
  for (const left of empirical) {
    let largest = 0;
    for (const at of left) if (at > largest) largest = at;
    if (largest < cutoff) cutoff = largest;
  }
  const events: Array<{ at: number; agent: number }> = [];
  empirical.forEach((left, agent) => { for (const at of left) if (at <= cutoff) events.push({ at, agent }); });
  events.sort((x, y) => x.at - y.at);
  const above = empirical.map((left) => left.length);
  let c = 1;
  let total = 0;
  let from = 0;
  for (let i = 0; i < events.length;) {
    const to = events[i]!.at;
    total += piece(c, from, to);
    from = to;
    // Every residual at exactly `to` leaves its agent's survival from here on.
    for (; i < events.length && events[i]!.at === to; i += 1) {
      const a = events[i]!.agent;
      const was = above[a]!;
      above[a] = was - 1;
      if (was === 1) return total; // that agent is certainly free by `to`: the product is 0 after
      c *= (was - 1) / was;
    }
  }
  return total;
}

/** A campaign's estimates over one window. Every `null` is published as an absent series. */
export interface CampaignEstimates {
  readonly resolvedDials: number;
  readonly answeredDials: number;
  readonly unresolvedDials: number;
  /** Answered / resolved dials, 0..1; null below {@link MIN_ESTIMATE_SAMPLES} resolved dials. */
  readonly answerProbability: number | null;
  /** Seconds from dial to answer; null below the minimum answered dials. */
  readonly timeToAnswerP50Sec: number | null;
  readonly timeToAnswerP90Sec: number | null;
  /** Handled calls in the window (the handle samples). */
  readonly handledCalls: number;
  /** Talk + wrap-up seconds; null below the minimum handled calls. */
  readonly handleMeanSec: number | null;
  readonly handleP50Sec: number | null;
  /** Agents on a call or in wrap-up. A real count: 0 is 0. */
  readonly busyAgents: number;
  /**
   * The expected number of busy agents free within {@link FREE_WITHIN_SEC}: 0 with nobody busy,
   * null with busy agents and fewer than the minimum handled calls to forecast them from.
   */
  readonly agentsFreeWithinSec: number | null;
  /** Expected seconds until the first busy agent is free; null with nobody busy or too few samples. */
  readonly nextFreeSec: number | null;
}

/** Options of {@link estimateCampaign}; each defaults to the constant of the same name. */
export interface EstimateOptions {
  readonly minSamples?: number;
  readonly freeWithinSec?: number;
}

/** The estimates from a window's samples and the campaign's busy agents right now. */
export function estimateCampaign(
  samples: WindowSamples, busy: readonly BusyAgent[], opts: EstimateOptions = {},
): CampaignEstimates {
  const min = Math.max(1, opts.minSamples ?? MIN_ESTIMATE_SAMPLES);
  const freeWithinSec = opts.freeWithinSec ?? FREE_WITHIN_SEC;
  const enoughDials = samples.resolvedDials >= min;
  const enoughAnswers = samples.timeToAnswerSec.length >= min;
  const enoughHandled = samples.handleSec.length >= min;

  let agentsFreeWithinSec: number | null = null;
  let nextFreeSec: number | null = null;
  if (busy.length === 0) {
    agentsFreeWithinSec = 0;
  } else if (enoughHandled) {
    const residuals = busy.map((a) => residualOf(a, samples.handleSec, samples.wrapupSec));
    agentsFreeWithinSec = residuals.reduce((sum, r) => sum + freeWithin(r, freeWithinSec), 0);
    nextFreeSec = expectedFirstFree(residuals);
  }

  // Each sample array sorted once, as a typed array (a numeric sort, no comparator).
  const answers = enoughAnswers ? Float64Array.from(samples.timeToAnswerSec).sort() : null;
  return {
    resolvedDials: samples.resolvedDials,
    answeredDials: samples.answeredDials,
    unresolvedDials: samples.unresolvedDials,
    answerProbability: enoughDials ? samples.answeredDials / samples.resolvedDials : null,
    timeToAnswerP50Sec: answers ? quantileOfSorted(answers, 0.5) : null,
    timeToAnswerP90Sec: answers ? quantileOfSorted(answers, 0.9) : null,
    handledCalls: samples.handleSec.length,
    handleMeanSec: enoughHandled ? mean(samples.handleSec) : null,
    handleP50Sec: enoughHandled ? quantile(samples.handleSec, 0.5) : null,
    busyAgents: busy.length,
    agentsFreeWithinSec,
    nextFreeSec,
  };
}

/** The expected time left of one busy agent (its tests read one agent's residual through it). */
export function expectedSecondsLeft(
  agent: BusyAgent, handleSec: readonly number[], wrapupSec: readonly number[],
): number | null {
  const samples = agent.phase === 'call' ? handleSec : wrapupSec;
  if (samples.length === 0) return null;
  return expectedLeft(residualOf(agent, handleSec, wrapupSec));
}

/**
 * A campaign's figures over a whole period (the go/no-go of PD11; the simulator's input),
 * from its attempt rows. Unlike the live window, every resolved dial in the rows counts (the
 * period is closed: the caller reads one that has ended), and a still-unresolved dial is left
 * out. With no resolved dial the figures are empty and `answerProbability` is 0: the go/no-go
 * reads `dials` before anything else.
 *
 * - `connected`: the handled calls (talk + measured wrap-up, see the module header).
 * - `talkSec`: the agent-leg talk of every bridged call that ended and is not `orphaned`,
 *   whatever its wrap-up: what the agents actually spent talking.
 * - `periodSec`: the first dial to the last end (call or wrap-up).
 * - `agents`: distinct {@link AttemptTiming.agent} values.
 */
export function buildCampaignFigures(rows: readonly AttemptTiming[]): CampaignFigures {
  let dials = 0;
  let answered = 0;
  const timeToAnswerSec: number[] = [];
  const noAnswerSec: number[] = [];
  const connected: ConnectedCall[] = [];
  const agents = new Set<string>();
  let firstDialMs = Number.POSITIVE_INFINITY;
  let lastEndMs = Number.NEGATIVE_INFINITY;
  let talkSec = 0;
  for (const row of rows) {
    if (row.dialedAtMs === null || !resolved(row)) continue;
    if (row.paced) dials += 1;
    firstDialMs = Math.min(firstDialMs, row.dialedAtMs);
    for (const end of [row.endedAtMs, row.wrapupEndedAtMs, row.answeredAtMs]) {
      if (end !== null) lastEndMs = Math.max(lastEndMs, end);
    }
    if (row.agent !== null) agents.add(row.agent);
    if (row.paced) {
      if (row.answeredAtMs !== null) {
        answered += 1;
        timeToAnswerSec.push(secondsBetween(row.dialedAtMs, row.answeredAtMs));
      } else {
        noAnswerSec.push(secondsBetween(row.dialedAtMs, row.endedAtMs!));
      }
    }
    talkSec += talkOf(row) ?? 0;
    const h = handled(row);
    if (h) connected.push({ talkSec: h.talkSec, wrapupSec: h.wrapupSec });
  }
  return {
    dials,
    answerProbability: dials > 0 ? answered / dials : 0,
    timeToAnswerSec,
    noAnswerSec,
    connected,
    agents: agents.size,
    periodSec: dials > 0 ? secondsBetween(firstDialMs, Math.max(firstDialMs, lastEndMs)) : 0,
    talkSec,
  };
}
