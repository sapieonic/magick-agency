/**
 * ─── TALKING STYLE — WEIGHTING TWO AGENTS TO ONE CALL MIX ───────────────────
 *
 * A LEAF module: pure functions, importing only contract constants. No I/O. docs/talking-style.md
 * §5.2 step 4 (TS10, TS13): is a gap in the result between two agents really their call mix? Each
 * agent's conversations are split into bands (first dial, 2nd–3rd attempt, 4th or later, soft
 * phone); a band where EITHER agent has fewer than `STYLE_MIX_BAND_MIN` (10) conversations is
 * merged into its neighbour; then each agent's rate is recomputed with the bands weighted to the
 * two agents' COMBINED mix, and the difference gets a 95% interval by the normal approximation
 * over the bands.
 *
 * ── Merging ─────────────────────────────────────────────────────────────────
 * Bands stay in `STYLE_MIX_BANDS` order. Repeatedly, the FIRST group under the floor is merged into
 * the next group, or into the previous one when it is the last, until every group clears the floor
 * or one group is left. A lone group under the floor is kept (the check then compares the agents'
 * rates over all their calls, which is the raw gap).
 */
import {
  COMPARE_INTERVAL_Z,
} from '@magick-agency/contracts/api/agency/compare';
import {
  STYLE_MIX_BANDS,
  STYLE_MIX_BAND_MIN,
  type StyleMixBand,
} from '@magick-agency/contracts/api/agency/coaching';

/** Conversions (`numerator`) of conversations (`denominator`). */
export interface StyleCount {
  numerator: number;
  denominator: number;
}

/** One agent's conversations by call-mix band; a missing band is zero. */
export type StyleMixCounts = Readonly<Partial<Record<StyleMixBand, StyleCount>>>;

/** A merged group of bands with each agent's counts in it. */
export interface StyleMixGroup {
  bands: StyleMixBand[];
  a: StyleCount;
  b: StyleCount;
}

const ZERO: StyleCount = { numerator: 0, denominator: 0 };

const add = (x: StyleCount, y: StyleCount): StyleCount => ({ numerator: x.numerator + y.numerator, denominator: x.denominator + y.denominator });

/** The bands merged under the floor (module note), in band order. */
export function mergeMixBands(a: StyleMixCounts, b: StyleMixCounts, floor: number = STYLE_MIX_BAND_MIN): StyleMixGroup[] {
  const groups: StyleMixGroup[] = STYLE_MIX_BANDS.map((band) => ({ bands: [band], a: a[band] ?? ZERO, b: b[band] ?? ZERO }));
  for (;;) {
    if (groups.length <= 1) return groups;
    const i = groups.findIndex((g) => Math.min(g.a.denominator, g.b.denominator) < floor);
    if (i < 0) return groups;
    const j = i + 1 < groups.length ? i + 1 : i - 1;
    const [first, second] = i < j ? [groups[i] as StyleMixGroup, groups[j] as StyleMixGroup] : [groups[j] as StyleMixGroup, groups[i] as StyleMixGroup];
    const merged: StyleMixGroup = { bands: [...first.bands, ...second.bands], a: add(first.a, second.a), b: add(first.b, second.b) };
    groups.splice(Math.min(i, j), 2, merged);
  }
}

/**
 * Agent A's rate minus agent B's with both weighted to their combined mix over the merged bands:
 * `Σ w·pA − Σ w·pB` with `w` each group's share of both agents' conversations, and the interval
 * `± z·√(Σ w²·pA(1−pA)/nA + Σ w²·pB(1−pB)/nB)`. Null when a group has no conversation for one of
 * the agents (a rate there is undefined), or there are none at all.
 */
export function standardisedDifference(
  a: StyleMixCounts,
  b: StyleMixCounts,
  z: number = COMPARE_INTERVAL_Z,
): { difference: number; interval: [number, number]; groups: StyleMixGroup[] } | null {
  const groups = mergeMixBands(a, b);
  const total = groups.reduce((n, g) => n + g.a.denominator + g.b.denominator, 0);
  if (total <= 0) return null;
  let rateA = 0;
  let rateB = 0;
  let variance = 0;
  for (const g of groups) {
    const n = g.a.denominator + g.b.denominator;
    if (n === 0) continue;
    if (g.a.denominator <= 0 || g.b.denominator <= 0) return null;
    const w = n / total;
    const pA = g.a.numerator / g.a.denominator;
    const pB = g.b.numerator / g.b.denominator;
    rateA += w * pA;
    rateB += w * pB;
    variance += w * w * ((pA * (1 - pA)) / g.a.denominator + (pB * (1 - pB)) / g.b.denominator);
  }
  const difference = rateA - rateB;
  const half = z * Math.sqrt(variance);
  return { difference, interval: [difference - half, difference + half], groups };
}
