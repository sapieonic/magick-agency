/**
 * ─── TALKING STYLE — WHICH HABITS GO WITH THE RESULT ────────────────────────
 *
 * A LEAF module: pure functions over the read's counts, importing only the contract and
 * `agent-compare`. No I/O. docs/talking-style.md §6 (TS12, TS14): over the campaign's scored
 * dialler and soft-phone calls in the window (every agent), do calls that show a habit end in the
 * result more often than calls that do not? Association only, and the page says so.
 *
 * Per judged facet ({@link styleLink}):
 *
 * | Step | Rule |
 * |---|---|
 * | Arms | The caller counts them: yes/no facets, calls with against without; `talk_share`, inside the band against above it; `longest_stretch`, under the team median against over 1.5 × it; `objections_answered`, every objection answered against one or more left, among calls with an objection |
 * | Size | Each arm has at least `STYLE_LINK_MIN_ARM` (100) calls, else `not_enough` |
 * | Call length | Within each talk-length band (30–90 s, 90 s–4 min, over 4 min; `STYLE_LINK_TALK_BAND_EDGES`) the arms' difference and its interval come from `rateDifferenceInterval`; the bands are combined by the campaign's mix (each band's share of the calls), the difference as the weighted sum and each end's distance from it in quadrature (with one band this IS `rateDifferenceInterval`). A band with an empty arm is left out and the weights re-normalised |
 * | Interval | The combined interval's lower end lies above zero and the difference is at least `STYLE_LINK_MIN_DIFFERENCE` (3 points) |
 * | Most agents | Among agents with at least `STYLE_LINK_AGENT_MIN_ARM` (30) calls in each arm, at least two in three (`STYLE_LINK_AGENT_AGREEMENT`) convert more with the habit than without. No such agent: `not_enough`. This stops a facet that only separates strong agents from the rest from being called linked |
 * | Result | `linked`, `not_linked` or `not_enough` |
 *
 * An outcome-adjacent facet (TS14) gets the same arithmetic, but its status is always `adjacent`.
 *
 * {@link styleTalkShareBand} is the band of §6.2: the middle half of talk share on the campaign's
 * converting scored calls, widened to at least `STYLE_TALK_SHARE_BAND_MIN_WIDTH` (10 points).
 */
import {
  STYLE_LINK_AGENT_AGREEMENT,
  STYLE_LINK_AGENT_MIN_ARM,
  STYLE_LINK_MIN_ARM,
  STYLE_LINK_MIN_DIFFERENCE,
  STYLE_TALK_SHARE_BAND_MIN_WIDTH,
  TALKING_STYLE_FACETS,
  type AgencyStyleLink,
  type AgencyStyleRate,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { GAP_EPSILON } from '../agent-compare/findings';
import { cohortPercentiles } from '../agent-compare/percentiles';
import { rateDifferenceInterval } from '../agent-compare/wilson';
import type { StyleCount } from './standardise';

/** One talk-length band's two arms: calls with the habit and calls without, and their conversions. */
export interface StyleLinkBand {
  with: StyleCount;
  without: StyleCount;
}

/** One agent's two arms over every band, for the "most agents" rule. */
export interface StyleLinkAgentArms {
  agent_user_id: string;
  with: StyleCount;
  without: StyleCount;
}

export interface StyleLinkInput {
  facet: TalkingStyleFacetKey;
  /** The campaign's arms per talk-length band (any number of bands; empty ones are fine). */
  bands: readonly StyleLinkBand[];
  /** Every agent's arms (the campaign's scored calls by agent). */
  agents: readonly StyleLinkAgentArms[];
}

function rate(c: StyleCount): AgencyStyleRate {
  return { numerator: c.numerator, denominator: c.denominator, rate: c.denominator > 0 ? c.numerator / c.denominator : null };
}

const sum = (cs: readonly StyleCount[]): StyleCount => cs.reduce(
  (t, c) => ({ numerator: t.numerator + c.numerator, denominator: t.denominator + c.denominator }),
  { numerator: 0, denominator: 0 },
);

/** The banded difference (with minus without) and its interval (module note); null when no band has both arms. */
export function bandedRateDifference(bands: readonly StyleLinkBand[]): { difference: number; interval: [number, number] } | null {
  const usable = bands
    .map((b) => ({ b, r: rateDifferenceInterval(b.with.numerator, b.with.denominator, b.without.numerator, b.without.denominator) }))
    .filter((x): x is { b: StyleLinkBand; r: NonNullable<typeof x.r> } => x.r !== null);
  const total = usable.reduce((n, { b }) => n + b.with.denominator + b.without.denominator, 0);
  if (usable.length === 0 || total <= 0) return null;
  let difference = 0;
  let below = 0;
  let above = 0;
  for (const { b, r } of usable) {
    const w = (b.with.denominator + b.without.denominator) / total;
    difference += w * r.difference;
    below += (w * (r.difference - r.interval[0])) ** 2;
    above += (w * (r.interval[1] - r.difference)) ** 2;
  }
  return { difference, interval: [difference - Math.sqrt(below), difference + Math.sqrt(above)] };
}

/** One facet's link to the result over the campaign (§6.1). */
export function styleLink(input: StyleLinkInput): AgencyStyleLink {
  const withArm = sum(input.bands.map((b) => b.with));
  const withoutArm = sum(input.bands.map((b) => b.without));
  const banded = bandedRateDifference(input.bands);
  const arithmetic = {
    with: rate(withArm),
    without: rate(withoutArm),
    difference: banded?.difference ?? null,
    interval: banded?.interval ?? null,
  };
  if (TALKING_STYLE_FACETS[input.facet].adjacent) return { status: 'adjacent', ...arithmetic };
  if (withArm.denominator < STYLE_LINK_MIN_ARM || withoutArm.denominator < STYLE_LINK_MIN_ARM || banded === null) {
    return { status: 'not_enough', ...arithmetic };
  }

  const qualifying = input.agents.filter((a) => a.with.denominator >= STYLE_LINK_AGENT_MIN_ARM && a.without.denominator >= STYLE_LINK_AGENT_MIN_ARM);
  if (qualifying.length === 0) return { status: 'not_enough', ...arithmetic };
  const agreeing = qualifying.filter((a) => a.with.numerator / a.with.denominator > a.without.numerator / a.without.denominator).length;
  const mostAgents = agreeing + GAP_EPSILON >= STYLE_LINK_AGENT_AGREEMENT * qualifying.length;

  const linked = banded.interval[0] > 0 && banded.difference + GAP_EPSILON >= STYLE_LINK_MIN_DIFFERENCE && mostAgents;
  return { status: linked ? 'linked' : 'not_linked', ...arithmetic };
}

/**
 * The talk-share band (§6.2): p25 to p75 (`percentile_cont`) of `talk_share` over the campaign's
 * CONVERTING scored calls, widened about its middle to at least `STYLE_TALK_SHARE_BAND_MIN_WIDTH`
 * and kept inside [0, 1]. Null when there is no such call.
 */
export function styleTalkShareBand(convertingShares: readonly number[]): { low: number; high: number } | null {
  const { p25, p75 } = cohortPercentiles(convertingShares);
  return styleTalkShareBandOf(p25, p75);
}

/**
 * {@link styleTalkShareBand} from the two percentiles already taken (the server's read takes them in
 * SQL with `percentile_cont`, the same method as `cohortPercentiles`, so the converting calls' shares
 * never travel): widened about the middle to at least `STYLE_TALK_SHARE_BAND_MIN_WIDTH`, inside
 * [0, 1]. Null when either is null (no converting call).
 */
export function styleTalkShareBandOf(p25: number | null, p75: number | null): { low: number; high: number } | null {
  if (p25 === null || p75 === null) return null;
  if (p75 - p25 + GAP_EPSILON >= STYLE_TALK_SHARE_BAND_MIN_WIDTH) return { low: p25, high: p75 };
  const half = STYLE_TALK_SHARE_BAND_MIN_WIDTH / 2;
  const middle = Math.min(1 - half, Math.max(half, (p25 + p75) / 2));
  return { low: middle - half, high: middle + half };
}
