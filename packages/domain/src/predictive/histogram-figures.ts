/**
 * ─── CAMPAIGN FIGURES FROM BUCKETED HISTOGRAMS ───────────────────────────────
 *
 * A LEAF module (types from `./figures.ts` only; no I/O). The go/no-go (PD11, docs/predictive.md
 * "Phase 1 results") reads a campaign's figures from its attempts when it can reach the database,
 * and from the dialler's Prometheus histograms when it cannot: those keep cumulative bucket counts,
 * not single calls. This turns them into the sample arrays of {@link CampaignFigures}.
 *
 * **How a bucket becomes samples.** A bucket `(lo, hi]` holding `n` calls gives `n` samples spread
 * evenly inside it, at `lo + (hi − lo)·(i + ½)/n`: deterministic, no random draw, the bucket's mass
 * where the histogram put it. The open `+Inf` bucket has no upper bound; its calls are placed at
 * {@link HistogramInput.infAt} times the last finite bound (default 1.5×), a stated guess that only
 * matters for the few calls past the top bucket.
 *
 * **Talk is not a histogram of its own.** The dialler observes, per connected attempt, the seconds
 * from the dial to the attempt's settle (ring + talk) and, separately, the dial-to-answer seconds
 * of answered calls. Single calls cannot be paired from two histograms, so talk is taken as the
 * connected hold minus the MEDIAN time to answer, never below 1 s: a call's ring time varies less
 * than its talk, and the median keeps the total talk exact for the median call. Wrap-ups are paired
 * with talks by a fixed stride through the wrap-up samples, so long talks are not all given long
 * wrap-ups (which sorting both would do).
 */
import type { CampaignFigures, ConnectedCall } from './figures';

/** One cumulative histogram: `le[i]` the bucket's upper bound (`'+Inf'` last), `count[i]` calls at or below it. */
export interface CumulativeHistogram {
  readonly le: readonly (number | '+Inf')[];
  readonly count: readonly number[];
}

export interface HistogramInput {
  /** Dial → settle seconds of attempts that connected (ring + talk). */
  readonly connectedHold: CumulativeHistogram;
  /** Dial → settle seconds of attempts that were not answered (no answer, busy, failed). */
  readonly unansweredHold: readonly CumulativeHistogram[];
  /** Dial → carrier answer seconds of answered attempts. */
  readonly answerLatency: CumulativeHistogram;
  /** Wrap-up seconds. */
  readonly wrapup: CumulativeHistogram;
  /** Every dial in the period, whatever its outcome (the answer probability's denominator). */
  readonly dials: number;
  /** Agents assumed on the campaign at once. */
  readonly agents: number;
  /** Length of the period, in seconds. */
  readonly periodSec: number;
  /** Where the `+Inf` bucket's calls sit, as a multiple of the last finite bound. Default 1.5. */
  readonly infAt?: number;
}

/** The samples a cumulative histogram stands for, ascending. Throws on a malformed histogram. */
export function histogramSamples(h: CumulativeHistogram, infAt = 1.5): number[] {
  if (h.le.length !== h.count.length || h.le.length === 0) throw new Error('histogram: le and count must be the same non-empty length');
  const out: number[] = [];
  let lo = 0;
  let below = 0;
  let lastFinite = 0;
  for (let i = 0; i < h.le.length; i += 1) {
    const bound = h.le[i]!;
    const cum = h.count[i]!;
    if (!Number.isFinite(cum) || cum < below) throw new Error(`histogram: counts must be cumulative (bucket ${i})`);
    // Rounded on the cumulative counts, not per bucket, so fractional counts (an `increase()` over
    // a range) give as many samples as their total, never more.
    const n = Math.round(cum) - Math.round(below);
    if (bound === '+Inf' && lastFinite === 0 && n > 0) {
      throw new Error('histogram: calls in +Inf with no finite bound to place them by');
    }
    const hi = bound === '+Inf' ? Math.max(lo, lastFinite * infAt) : bound;
    if (bound !== '+Inf') {
      if (bound < lo) throw new Error(`histogram: bounds must ascend (bucket ${i})`);
      lastFinite = bound;
    }
    for (let k = 0; k < n; k += 1) out.push(bound === '+Inf' ? hi : lo + ((hi - lo) * (k + 0.5)) / n);
    below = cum;
    lo = hi;
  }
  return out;
}

/** The median of ascending samples, 0 for none. */
function median(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A stride through `n` items that visits each once (coprime with `n`), near `n·0.618`. */
function coprimeStride(n: number): number {
  if (n <= 2) return 1;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  let s = Math.max(1, Math.round(n * 0.618));
  while (gcd(s, n) !== 1) s += 1;
  return s;
}

/** {@link CampaignFigures} from the dialler's histograms (see the module note for every assumption). */
export function figuresFromHistograms(input: HistogramInput): CampaignFigures {
  const infAt = input.infAt ?? 1.5;
  const timeToAnswerSec = histogramSamples(input.answerLatency, infAt);
  const ringMedian = median(timeToAnswerSec);
  const holds = histogramSamples(input.connectedHold, infAt);
  const wraps = histogramSamples(input.wrapup, infAt);
  const stride = coprimeStride(wraps.length);
  const connected: ConnectedCall[] = holds.map((hold, i) => ({
    talkSec: Math.max(1, hold - ringMedian),
    wrapupSec: wraps.length === 0 ? 0 : wraps[(i * stride) % wraps.length]!,
  }));
  const noAnswerSec = input.unansweredHold.flatMap((h) => histogramSamples(h, infAt)).sort((a, b) => a - b);
  const answered = timeToAnswerSec.length;
  return {
    dials: input.dials,
    answerProbability: input.dials > 0 ? Math.min(1, answered / input.dials) : 0,
    timeToAnswerSec,
    noAnswerSec,
    connected,
    agents: input.agents,
    periodSec: input.periodSec,
    talkSec: connected.reduce((sum, c) => sum + c.talkSec, 0),
  };
}
