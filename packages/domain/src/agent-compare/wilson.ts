/**
 * ─── COMPARE AGENTS — THE LIKELY RANGE OF A RATE ────────────────────────────
 *
 * A LEAF module: pure functions, importing only a contract constant. No I/O.
 *
 * Every rate on the Compare page carries the 95% Wilson score interval around it, and a finding
 * names an agent only when that whole interval lies on the worse side of the rest of the cohort
 * (CP11, docs/compare-agents.md §6). Wilson rather than the normal ("p ± 1.96·√(p(1−p)/n)")
 * interval because the agents this page is about are the ones with few calls or extreme rates,
 * exactly where the normal interval misbehaves: at 0 of 25 it collapses to [0, 0] and claims
 * certainty, and near 0 or 1 it runs outside [0, 1]. Wilson stays inside [0, 1] and is wide where
 * the evidence is thin, so "chance cannot explain it" means what it says.
 */
import { COMPARE_INTERVAL_Z } from '@magick-agency/contracts/api/agency/compare';

/**
 * The Wilson score interval `[low, high]` for `successes` of `trials`, as fractions in [0, 1].
 *
 * Null when there is nothing to measure: `trials` is not a positive finite number, or `successes`
 * is negative, non-finite or more than `trials` (a broken read, which must not be dressed as a
 * range). `z` defaults to {@link COMPARE_INTERVAL_Z} (two-sided 95%).
 *
 *   centre = (p + z²/2n) / (1 + z²/n)
 *   half   = z · √(p(1−p)/n + z²/4n²) / (1 + z²/n)
 */
export function wilsonInterval(successes: number, trials: number, z: number = COMPARE_INTERVAL_Z): [number, number] | null {
  if (!Number.isFinite(trials) || trials <= 0) return null;
  if (!Number.isFinite(successes) || successes < 0 || successes > trials) return null;
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator;
  // Clamped only against floating-point overshoot: mathematically both ends are already in [0, 1].
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/**
 * The difference of two rates, `kA/nA − kB/nB`, with its 95% interval built from the two rates'
 * Wilson intervals (Newcombe's hybrid score method; docs/talking-style.md §5.2, TS2):
 *
 *   lower = d − √((pA − lA)² + (uB − pB)²)
 *   upper = d + √((uA − pA)² + (pB − lB)²)
 *
 * where `[lA, uA]` and `[lB, uB]` are {@link wilsonInterval}s. The lower end takes A's distance
 * DOWN to its low end and B's distance UP to its high end (the two ways the true difference can be
 * smaller), and the upper end the reverse; it inherits Wilson's good behaviour on thin or extreme
 * rates. The one new statistic talking style adds to Compare's (TS2).
 *
 * Worked examples (§5.3): 212 of 884 against 131 of 842 → 0.084, likely 0.047 to 0.121; 19 of 96
 * against 14 of 88 → 0.039, likely −0.074 to 0.149.
 *
 * Null when either rate has nothing to measure ({@link wilsonInterval} is null for it). Swapping A
 * and B negates the difference and mirrors the interval.
 */
export function rateDifferenceInterval(
  kA: number,
  nA: number,
  kB: number,
  nB: number,
  z: number = COMPARE_INTERVAL_Z,
): { difference: number; interval: [number, number] } | null {
  const a = wilsonInterval(kA, nA, z);
  const b = wilsonInterval(kB, nB, z);
  if (a === null || b === null) return null;
  const pA = kA / nA;
  const pB = kB / nB;
  const d = pA - pB;
  const lower = d - Math.sqrt((pA - a[0]) ** 2 + (b[1] - pB) ** 2);
  const upper = d + Math.sqrt((a[1] - pA) ** 2 + (pB - b[0]) ** 2);
  return { difference: d, interval: [lower, upper] };
}
