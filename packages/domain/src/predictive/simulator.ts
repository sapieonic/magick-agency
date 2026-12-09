/**
 * ─── A SEEDED SIMULATOR OF ONE CAMPAIGN, POWER AGAINST PREDICTIVE ───────────
 *
 * A LEAF module: imports only its siblings and the abandonment grace's default; no I/O, no clock,
 * no `Math.random` (docs/predictive.md §6, stage 2; PD11). The go/no-go script runs it on the
 * measured figures of real campaigns ({@link compare}).
 *
 * A discrete-event simulation of one campaign with an unlimited list: `agents` agents, all on the
 * campaign and none on a break, for `durationSec` simulated seconds. Times are whole ms.
 *
 * - **Dials.** Dial number k is answered with the figures' `answerProbability`; an answered dial
 *   answers after a draw from `timeToAnswerSec`, an unanswered one ends after a draw from
 *   `noAnswerSec`; an answered call that reaches an agent talks and wraps up for one draw from
 *   `connected`. Every draw is from the samples (no fitted curve). Dial k's draws come from a
 *   stream of their own, three numbers per dial, so dial k has the same outcome in both modes
 *   (common random numbers: the comparison measures the modes, not the luck).
 * - **Pacing** runs every `tickMs` (default 1 s, the pacing engine's safety tick). It asks the
 *   mode's strategy for its demand and bounds it with `loneCampaignDials` by `lineLimit`
 *   (default: none) against the calls ringing, waiting or talking.
 * - **power**: one dial per free agent, the agent reserved at the dial and held while it rings;
 *   an answer joins at once, so power never abandons (the media set-up that abandons a power call
 *   in life is not modelled).
 * - **predictive**: ring first. A ringing call holds no agent; at the answer the longest-waiting
 *   free agent takes the customer. With none free, what happens is `answerWaitMs`:
 *   - **0, the default, the live system (PR17):** the customer is abandoned at once (they get the
 *     no-agent action, PD7) and counted; nobody is queued.
 *   - **above 0 (a what-if):** the customer waits, and one not joined within the wait is
 *     abandoned; an agent who comes free takes the longest-waiting customer first. The wait is at
 *     most the grace (AG1, default 3 s): the most the earlier simulator allowed.
 *   The brake (`./brake.ts`) adjusts every 15 s on the time-weighted means of free agents and
 *   waiting customers since the last adjustment, the waiting count plus the customers abandoned
 *   at once since then (the live brake's reading, PR17: an answer that found nobody is a customer
 *   who waited), and checks every minute with the run's counts as "today".
 *
 * Bounded: `durationSec` at most {@link MAX_SIMULATION_SEC}, `agents` at most
 * {@link MAX_SIMULATION_AGENTS}, and at most `maxEvents` events (the run stops early and says
 * `truncated`). A non-finite setting reads as its default, as `brakeSettings` reads the brake's
 * (a NaN tick or duration would otherwise never end the run, and break the event queue's order);
 * `agents`, which has none, reads as 0.
 */
import { DEFAULT_ABANDONMENT_GRACE_MS } from '../abandonment-predicate';
import {
  adjustBrake,
  brakeRatio,
  brakeSettings,
  checkBrake,
  initialBrakeState,
  type BrakeSettings,
  type BrakeState,
} from './brake';
import type { CampaignFigures } from './figures';
import { loneCampaignDials, powerPacing, type DiallingMode } from './pacing-strategy';
import { PredictivePacing } from './predictive-pacing';
import { seededRandom } from './seeded-random';

export const MAX_SIMULATION_SEC = 8 * 3600;
export const MAX_SIMULATION_AGENTS = 500;
export const DEFAULT_SIMULATION_SEC = 3600;
export const DEFAULT_SIMULATION_TICK_MS = 1000;
export const DEFAULT_MAX_EVENTS = 2_000_000;
const CHECK_INTERVAL_MS = 60_000;

export interface SimulationSettings {
  /** Agents on the campaign for the whole run (PD9 reads this as agents not on a break). */
  readonly agents: number;
  /** Simulated seconds (default one hour, at most eight). */
  readonly durationSec?: number;
  /** The abandonment grace, ms (default 3000, AG1): the most an answered customer may wait. */
  readonly graceMs?: number;
  /**
   * How long an answered customer with no free agent may wait for one to free up, ms, at most
   * `graceMs`. Default 0: the live system picks at the answer and runs the no-agent action at once
   * when nobody is free (PR17). A wait is a what-if the live system does not give.
   */
  readonly answerWaitMs?: number;
  /** The pacing tick, ms (default 1000, the engine's safety tick). */
  readonly tickMs?: number;
  /** The brake's settings; defaults (§5) for what is left out. Predictive only. */
  readonly brake?: Partial<BrakeSettings>;
  /** The account's concurrent-call limit, alone on its account (default: no limit). */
  readonly lineLimit?: number;
  /** Events processed before the run stops early (default 2,000,000). */
  readonly maxEvents?: number;
}

export interface RatioTrace {
  readonly min: number;
  readonly max: number;
  /** Mean of the ratio pacing used, over every tick. */
  readonly mean: number;
  /** The ratio after each minute check: one point per simulated minute. */
  readonly series: readonly { readonly atSec: number; readonly ratio: number }[];
}

export interface SimulationResult {
  readonly mode: DiallingMode;
  readonly seed: number;
  /** Simulated seconds actually run (less than asked only when `truncated`). */
  readonly durationSec: number;
  readonly agents: number;
  readonly dials: number;
  /** Carrier answers. */
  readonly answered: number;
  /** Answered calls that reached an agent. */
  readonly connected: number;
  /** Answered calls no agent took (at once, or within `answerWaitMs`). Always 0 in power. */
  readonly abandoned: number;
  /** abandoned ÷ answered, 0..1 (0 with nothing answered). */
  readonly abandonedRate: number;
  /** Agent talk, seconds, cut at the end of the run. */
  readonly talkSec: number;
  readonly wrapupSec: number;
  /** Seconds agents spent neither talking nor wrapping up (free, or holding a ringing dial in power). */
  readonly agentWaitSec: number;
  /** talkSec ÷ (agents × durationSec). */
  readonly talkShare: number;
  readonly ratio: RatioTrace;
  readonly events: number;
  readonly truncated: boolean;
}

type Event =
  | { readonly kind: 'tick' }
  | { readonly kind: 'adjust' }
  | { readonly kind: 'check' }
  | { readonly kind: 'answer'; readonly call: number }
  | { readonly kind: 'no_answer'; readonly call: number }
  | { readonly kind: 'wait_end'; readonly call: number }
  | { readonly kind: 'talk_end'; readonly agent: number }
  | { readonly kind: 'wrapup_end'; readonly agent: number };

interface Scheduled {
  readonly atMs: number;
  readonly seq: number;
  readonly event: Event;
}

/** A binary min-heap on (time, insertion order): ties run in the order they were scheduled. */
class EventQueue {
  private readonly heap: Scheduled[] = [];
  private seq = 0;

  get size(): number {
    return this.heap.length;
  }

  push(atMs: number, event: Event): void {
    const heap = this.heap;
    heap.push({ atMs, seq: this.seq++, event });
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i]!, heap[parent]!)) break;
      [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
      i = parent;
    }
  }

  pop(): Scheduled | undefined {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop();
    if (top === undefined || last === undefined || heap.length === 0) return top;
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && before(heap[l]!, heap[m]!)) m = l;
      if (r < heap.length && before(heap[r]!, heap[m]!)) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m]!, heap[i]!];
      i = m;
    }
    return top;
  }
}

function before(a: Scheduled, b: Scheduled): boolean {
  return a.atMs < b.atMs || (a.atMs === b.atMs && a.seq < b.seq);
}

/** Sample arrays checked once: a draw from an empty one is a caller error, not a 0. */
function checkFigures(figures: CampaignFigures): void {
  const p = figures.answerProbability;
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError(`answerProbability must be within 0..1, got ${p}`);
  if (p > 0 && figures.timeToAnswerSec.length === 0) throw new RangeError('timeToAnswerSec is empty but dials answer');
  if (p > 0 && figures.connected.length === 0) throw new RangeError('connected is empty but dials answer');
  if (p < 1 && figures.noAnswerSec.length === 0) throw new RangeError('noAnswerSec is empty but dials go unanswered');
}

function pick<T>(samples: readonly T[], u: number): T {
  return samples[Math.min(samples.length - 1, Math.floor(u * samples.length))]!;
}

/** `v` when it is a finite number, else `fallback` (left out, NaN or ±Infinity). */
function finiteOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) ? v : fallback;
}

/** Seconds to whole ms, never negative. */
function ms(sec: number): number {
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
}

interface DialOutcome {
  readonly answered: boolean;
  /** ms from the dial to the answer or to the end. */
  readonly afterMs: number;
  readonly talkMs: number;
  readonly wrapupMs: number;
}

type AgentState = 'free' | 'reserved' | 'talking' | 'wrapup';

/** One run of one mode. Deterministic: the same figures, settings, mode and seed give the same result. */
export function simulate(
  figures: CampaignFigures,
  settings: SimulationSettings,
  mode: DiallingMode,
  seed: number,
): SimulationResult {
  checkFigures(figures);
  // A non-finite setting reads as its default (no limit for `lineLimit`, 0 for `agents`).
  const agents = Math.max(0, Math.min(MAX_SIMULATION_AGENTS, Math.floor(finiteOr(settings.agents, 0))));
  const durationMs =
    Math.min(MAX_SIMULATION_SEC, Math.max(0, finiteOr(settings.durationSec, DEFAULT_SIMULATION_SEC))) * 1000;
  const graceMs = Math.max(0, finiteOr(settings.graceMs, DEFAULT_ABANDONMENT_GRACE_MS));
  const answerWaitMs = Math.min(graceMs, Math.max(0, finiteOr(settings.answerWaitMs, 0)));
  const tickMs = Math.max(1, finiteOr(settings.tickMs, DEFAULT_SIMULATION_TICK_MS));
  const maxEvents = Math.max(1, finiteOr(settings.maxEvents, DEFAULT_MAX_EVENTS));
  const lineLimit = finiteOr(settings.lineLimit, Number.POSITIVE_INFINITY);
  const brakeConfig = brakeSettings(settings.brake);

  // Dial k's outcome: three draws from the outcome stream, the same k in both modes.
  const outcomeRandom = seededRandom(seed);
  const outcomes: DialOutcome[] = [];
  const outcomeOf = (k: number): DialOutcome => {
    while (outcomes.length <= k) {
      const u1 = outcomeRandom();
      const u2 = outcomeRandom();
      const u3 = outcomeRandom();
      const answered = u1 < figures.answerProbability;
      const handle = answered ? pick(figures.connected, u3) : undefined;
      outcomes.push({
        answered,
        afterMs: ms(answered ? pick(figures.timeToAnswerSec, u2) : pick(figures.noAnswerSec, u2)),
        talkMs: ms(handle?.talkSec ?? 0),
        wrapupMs: ms(handle?.wrapupSec ?? 0),
      });
    }
    return outcomes[k]!;
  };

  const queue = new EventQueue();
  const agentState: AgentState[] = Array.from({ length: agents }, () => 'free');
  const talkStartedAt: number[] = Array.from({ length: agents }, () => 0);
  const wrapupStartedAt: number[] = Array.from({ length: agents }, () => 0);
  /** The wrap-up the agent's current call will take, set when its talk starts. */
  const wrapupFor: number[] = Array.from({ length: agents }, () => 0);
  /** Free agents, longest-waiting first (predictive picks from the front). */
  const freeAgents: number[] = Array.from({ length: agents }, (_, i) => i);
  /** For each call: the agent it holds (power) or -1. */
  const callAgent: number[] = [];
  /** Answered customers waiting for an agent, oldest first (predictive). */
  const waitingCalls: number[] = [];

  let ringing = 0;
  let talking = 0;
  let dials = 0;
  let answered = 0;
  let connected = 0;
  let abandoned = 0;
  let talkMs = 0;
  let wrapupMs = 0;
  let minuteAnswered = 0;
  let minuteAbandoned = 0;

  let brake: BrakeState = initialBrakeState();
  let freeIntegral = 0;
  let waitingIntegral = 0;
  let lastIntegralAt = 0;
  let lastAdjustAt = 0;
  /** Customers abandoned at once (no wait) since the last adjustment: the live brake's "waited". */
  let abandonedAtOnce = 0;
  const integrate = (now: number): void => {
    const dt = now - lastIntegralAt;
    if (dt > 0) {
      freeIntegral += freeAgents.length * dt;
      waitingIntegral += waitingCalls.length * dt;
      lastIntegralAt = now;
    }
  };

  let ratioMin = Number.POSITIVE_INFINITY;
  let ratioMax = Number.NEGATIVE_INFINITY;
  let ratioSum = 0;
  let ticks = 0;
  const series: { atSec: number; ratio: number }[] = [];
  const currentRatio = (): number => (mode === 'power' ? 1 : brakeRatio(brake, agents, brakeConfig));

  const startTalk = (agent: number, call: number, now: number): void => {
    const outcome = outcomeOf(call);
    agentState[agent] = 'talking';
    talkStartedAt[agent] = now;
    talking++;
    connected++;
    queue.push(now + outcome.talkMs, { kind: 'talk_end', agent });
    wrapupFor[agent] = outcome.wrapupMs;
  };

  const agentComesFree = (agent: number, now: number): void => {
    if (mode === 'predictive' && waitingCalls.length > 0) {
      const call = waitingCalls.shift()!;
      startTalk(agent, call, now);
      return;
    }
    agentState[agent] = 'free';
    freeAgents.push(agent);
  };

  queue.push(0, { kind: 'tick' });
  if (mode === 'predictive') {
    queue.push(brakeConfig.adjustIntervalMs, { kind: 'adjust' });
    queue.push(CHECK_INTERVAL_MS, { kind: 'check' });
  }

  let events = 0;
  let truncated = false;
  let endMs = durationMs;
  for (;;) {
    const next = queue.pop();
    if (next === undefined || next.atMs >= durationMs) break;
    if (events >= maxEvents) {
      truncated = true;
      endMs = next.atMs;
      break;
    }
    events++;
    const now = next.atMs;
    const event = next.event;
    integrate(now);

    switch (event.kind) {
      case 'tick': {
        const ratio = currentRatio();
        ratioMin = Math.min(ratioMin, ratio);
        ratioMax = Math.max(ratioMax, ratio);
        ratioSum += ratio;
        ticks++;
        const strategy = mode === 'power' ? powerPacing : new PredictivePacing(ratio);
        const want = loneCampaignDials(
          strategy,
          { limit: lineLimit, occupied: ringing + waitingCalls.length + talking },
          { idleAgents: freeAgents.length, ringing, waiting: waitingCalls.length },
        );
        for (let i = 0; i < want; i++) {
          const call = dials++;
          let agent = -1;
          if (mode === 'power') {
            agent = freeAgents.shift()!;
            agentState[agent] = 'reserved';
          }
          callAgent[call] = agent;
          ringing++;
          const outcome = outcomeOf(call);
          queue.push(now + outcome.afterMs, outcome.answered ? { kind: 'answer', call } : { kind: 'no_answer', call });
        }
        queue.push(now + tickMs, { kind: 'tick' });
        break;
      }
      case 'no_answer': {
        ringing--;
        const agent = callAgent[event.call]!;
        if (agent >= 0) agentComesFree(agent, now);
        break;
      }
      case 'answer': {
        ringing--;
        answered++;
        minuteAnswered++;
        const reserved = callAgent[event.call]!;
        if (reserved >= 0) {
          startTalk(reserved, event.call, now);
        } else if (freeAgents.length > 0) {
          const agent = freeAgents.shift()!;
          startTalk(agent, event.call, now);
        } else if (answerWaitMs > 0) {
          waitingCalls.push(event.call);
          queue.push(now + answerWaitMs, { kind: 'wait_end', call: event.call });
        } else {
          // Nobody free: the no-agent action at once (PR17).
          abandoned++;
          minuteAbandoned++;
          abandonedAtOnce++;
        }
        break;
      }
      case 'wait_end': {
        const i = waitingCalls.indexOf(event.call);
        if (i >= 0) {
          waitingCalls.splice(i, 1);
          abandoned++;
          minuteAbandoned++;
        }
        break;
      }
      case 'talk_end': {
        const agent = event.agent;
        talking--;
        talkMs += now - talkStartedAt[agent]!;
        agentState[agent] = 'wrapup';
        wrapupStartedAt[agent] = now;
        queue.push(now + wrapupFor[agent]!, { kind: 'wrapup_end', agent });
        break;
      }
      case 'wrapup_end': {
        const agent = event.agent;
        wrapupMs += now - wrapupStartedAt[agent]!;
        agentComesFree(agent, now);
        break;
      }
      case 'adjust': {
        const interval = now - lastAdjustAt;
        brake = adjustBrake(
          brake,
          {
            atMs: now,
            freeAgents: interval > 0 ? freeIntegral / interval : freeAgents.length,
            waiting: (interval > 0 ? waitingIntegral / interval : waitingCalls.length) + abandonedAtOnce,
            agents,
          },
          brakeConfig,
        );
        freeIntegral = 0;
        waitingIntegral = 0;
        abandonedAtOnce = 0;
        lastAdjustAt = now;
        queue.push(now + brakeConfig.adjustIntervalMs, { kind: 'adjust' });
        break;
      }
      case 'check': {
        brake = checkBrake(
          brake,
          { answered, abandoned },
          { answered: minuteAnswered, abandoned: minuteAbandoned },
          brakeConfig,
        );
        minuteAnswered = 0;
        minuteAbandoned = 0;
        series.push({ atSec: now / 1000, ratio: brakeRatio(brake, agents, brakeConfig) });
        queue.push(now + CHECK_INTERVAL_MS, { kind: 'check' });
        break;
      }
    }
  }
  if (mode === 'power') series.push({ atSec: endMs / 1000, ratio: 1 });

  // Talk and wrap-up still running at the end count up to the end.
  for (let a = 0; a < agents; a++) {
    if (agentState[a] === 'talking') talkMs += endMs - talkStartedAt[a]!;
    if (agentState[a] === 'wrapup') wrapupMs += endMs - wrapupStartedAt[a]!;
  }
  const agentMs = agents * endMs;
  const talkSec = talkMs / 1000;
  const wrapupSec = wrapupMs / 1000;
  return Object.freeze({
    mode,
    seed,
    durationSec: endMs / 1000,
    agents,
    dials,
    answered,
    connected,
    abandoned,
    abandonedRate: answered > 0 ? abandoned / answered : 0,
    talkSec,
    wrapupSec,
    agentWaitSec: Math.max(0, agentMs / 1000 - talkSec - wrapupSec),
    talkShare: agentMs > 0 ? talkMs / agentMs : 0,
    ratio: Object.freeze({
      min: ticks > 0 ? ratioMin : 1,
      max: ticks > 0 ? ratioMax : 1,
      mean: ticks > 0 ? ratioSum / ticks : 1,
      series: Object.freeze(series),
    }),
    events,
    truncated,
  });
}

export interface ModeComparison {
  readonly power: SimulationResult;
  readonly predictive: SimulationResult;
  /**
   * predictive talk share ÷ power talk share − 1 (0 when neither talked; Infinity when only
   * predictive did). Shares (talk ÷ agent-seconds run), so a run the event cap cut short is
   * compared on the time it did run.
   */
  readonly talkGain: number;
}

/**
 * Both modes over the same figures, settings and seed (dial k has the same outcome in both): the
 * go/no-go's question (PD11), how much more talk predictive gives and at what abandoned rate.
 * `agents` defaults to the figures' own.
 */
export function compare(
  figures: CampaignFigures,
  settings: Partial<SimulationSettings>,
  seed: number,
): ModeComparison {
  const full: SimulationSettings = { ...settings, agents: settings.agents ?? figures.agents };
  const power = simulate(figures, full, 'power', seed);
  const predictive = simulate(figures, full, 'predictive', seed);
  const talkGain =
    power.talkShare > 0
      ? predictive.talkShare / power.talkShare - 1
      : predictive.talkShare > 0
        ? Number.POSITIVE_INFINITY
        : 0;
  return Object.freeze({ power, predictive, talkGain });
}
