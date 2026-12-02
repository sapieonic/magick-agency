import { TALKING_STYLE_FACETS, type TalkingStyleFacetKey } from '@magick-agency/contracts/api/agency/coaching';
import { brokenLinePath } from '../agency/compare/compareCharts';

/**
 * Coaching's chart geometry (`docs/talking-style.md` §8.3, §8.8): pure functions from figures and a
 * measured width to SVG coordinates, so every mark is drawn to scale and unit-tested without a
 * browser. One SVG unit is one CSS pixel (`useChartWidth`). The components only draw what these
 * return. Compare's mark rules hold: the team is a recessive band and a line, never a colour of its
 * own; an agent's colour follows them (`--cmp-agent-N`).
 */

const round = (n: number) => Math.round(n * 10) / 10;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

// ─── Scales ──────────────────────────────────────────────────────────────────

/** A clean top for a rate axis: the next 10 points past `top` (×1.1), at least 10%, at most 100%. */
export function rateAxisMax(top: number): number {
  if (!Number.isFinite(top) || top <= 0) return 0.1;
  const tenths = Math.ceil((top * 1.1) / 0.1 - 1e-9);
  return Math.min(1, Math.max(0.1, tenths / 10));
}

/** A clean top for seconds, words a minute or a count: 1, 2, 2.5 or 5 times a power of ten past `top` × 1.12. */
export function niceAxisMax(top: number): number {
  if (!Number.isFinite(top) || top <= 0) return 1;
  const want = top * 1.12;
  const power = 10 ** Math.floor(Math.log10(want));
  for (const rung of [1, 2, 2.5, 5, 10]) {
    if (rung * power >= want) return rung * power;
  }
  return 10 * power;
}

/** The top of a facet's track: shares run 0 to 100%; every other unit to a clean value past the largest figure drawn. */
export function facetScaleMax(facet: TalkingStyleFacetKey, figures: ReadonlyArray<number | null | undefined>): number {
  if (TALKING_STYLE_FACETS[facet].unit === 'share') return 1;
  const top = Math.max(0, ...figures.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)));
  return niceAxisMax(top);
}

// ─── The headline (Region D) ────────────────────────────────────────────────

export const HEADLINE_ROW = 30;
export const HEADLINE_BAR = 14;
const HEADLINE_TOP = 6;
const HEADLINE_AXIS = 20;

export interface HeadlineRowInput {
  value: number | null;
  reportable: boolean;
  interval: [number, number] | null;
}

export interface HeadlineGeometry {
  width: number;
  height: number;
  left: number;
  right: number;
  max: number;
  ticks: Array<{ value: number; x: number }>;
  rows: Array<{ y: number; mid: number; barWidth: number | null; whisker: { x1: number; x2: number } | null }>;
  /** The rest of the team's rate as a dashed line; null when unknown. */
  teamX: number | null;
}

/**
 * Two rows with a bar each on one shared axis from 0 (§8.3: "a shared 0–40% axis"), a whisker for
 * the likely range and a dashed line for the team. The axis's top is a clean 10 points past the
 * largest of the bars' ends, the whiskers' ends and the team's rate, so all of them fit.
 */
export function headlineGeometry(input: { width: number; rows: readonly HeadlineRowInput[]; team: number | null }): HeadlineGeometry {
  const width = Math.max(200, Math.round(input.width));
  const left = 0;
  const right = width - 8;
  const tops: number[] = [];
  for (const row of input.rows) {
    if (!row.reportable || row.value === null) continue;
    tops.push(row.value);
    if (row.interval) tops.push(row.interval[1]);
  }
  if (input.team !== null) tops.push(input.team);
  const max = rateAxisMax(Math.max(0, ...tops));
  const x = (v: number) => round(left + (right - left) * clamp01(v / max));
  const ticks = Array.from({ length: Math.round(max * 10) + 1 }, (_, i) => ({ value: i / 10, x: x(i / 10) }));
  const rows = input.rows.map((row, i) => {
    const y = HEADLINE_TOP + i * HEADLINE_ROW;
    const mid = y + HEADLINE_BAR / 2;
    if (!row.reportable || row.value === null) return { y, mid, barWidth: null, whisker: null };
    return {
      y,
      mid,
      barWidth: Math.max(2, x(row.value) - left),
      whisker: row.interval ? { x1: x(row.interval[0]), x2: x(row.interval[1]) } : null,
    };
  });
  return {
    width,
    height: HEADLINE_TOP + input.rows.length * HEADLINE_ROW + HEADLINE_AXIS,
    left,
    right,
    max,
    ticks,
    rows,
    teamX: input.team === null ? null : x(input.team),
  };
}

// ─── A facet's track (Region F) ─────────────────────────────────────────────

export const TRACK_HEIGHT = 30;
/** The two agents' dots sit this far either side of the track's middle, so equal figures never hide one another. */
export const DOT_OFFSET = 5;
export const DOT_RADIUS = 5;

export interface TrackInput {
  width: number;
  /** The scale's top ({@link facetScaleMax}). */
  max: number;
  band: { p25: number | null; median: number | null; p75: number | null } | null;
  /** In slot order; a null value draws no dot. */
  dots: ReadonlyArray<{ value: number | null; interval: [number, number] | null }>;
}

export interface TrackGeometry {
  width: number;
  height: number;
  /** The track's ends (a little inside the SVG so a dot at 0 or 100% is whole). */
  x0: number;
  x1: number;
  band: { x: number; width: number } | null;
  median: { x: number } | null;
  dots: Array<{ cx: number; cy: number; whisker: { x1: number; x2: number } | null } | null>;
}

export function trackGeometry(input: TrackInput): TrackGeometry {
  const width = Math.max(120, Math.round(input.width));
  const x0 = DOT_RADIUS + 1;
  const x1 = width - DOT_RADIUS - 1;
  const max = input.max > 0 ? input.max : 1;
  const x = (v: number) => round(x0 + (x1 - x0) * clamp01(v / max));
  const mid = TRACK_HEIGHT / 2;
  const b = input.band;
  const band = b && b.p25 !== null && b.p75 !== null && x(b.p75) - x(b.p25) >= 1 ? { x: x(b.p25), width: round(x(b.p75) - x(b.p25)) } : null;
  const median = b && b.median !== null ? { x: x(b.median) } : null;
  const offsets = input.dots.length === 2 ? [-DOT_OFFSET, DOT_OFFSET] : input.dots.map(() => 0);
  const dots = input.dots.map((d, i) =>
    d.value === null || !Number.isFinite(d.value)
      ? null
      : {
          cx: x(d.value),
          cy: mid + (offsets[i] ?? 0),
          whisker: d.interval ? { x1: x(d.interval[0]), x2: x(d.interval[1]) } : null,
        },
  );
  return { width, height: TRACK_HEIGHT, x0, x1, band, median, dots };
}

// ─── A plan's weekly progress (S5) ──────────────────────────────────────────

export interface ProgressWeekInput {
  offset: number;
  value: number | null;
  interval: [number, number] | null;
  /** Under the week's floor: drawn hollow (§8.8). */
  hollow: boolean;
}

export interface ProgressGeometry {
  width: number;
  height: number;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
  max: number;
  ticks: Array<{ value: number; y: number }>;
  xs: number[];
  points: Array<{ x: number; y: number; hollow: boolean; whisker: { y1: number; y2: number } | null } | null>;
  path: string;
  band: { y: number; height: number } | null;
  aimY: number | null;
  /** Where the start week sits, for its marker. */
  startX: number | null;
}

const PROGRESS_LEFT = 38;
const PROGRESS_RIGHT = 12;
const PROGRESS_TOP = 10;
const PROGRESS_BOTTOM = 24;

/**
 * One small line chart per focus facet: weeks along x, the figure up y (a share 0 to 100%, else a
 * clean scale past the largest figure, the band and the aim), a whisker per point, the team's
 * middle half as a band and the aim as a dotted line. A week under its floor is a hollow point,
 * kept on the line.
 */
export function progressGeometry(input: {
  width: number;
  height: number;
  share: boolean;
  weeks: readonly ProgressWeekInput[];
  band: { low: number; high: number } | null;
  aim: number | null;
}): ProgressGeometry {
  const width = Math.max(220, Math.round(input.width));
  const height = input.height;
  const plotLeft = PROGRESS_LEFT;
  const plotRight = width - PROGRESS_RIGHT;
  const plotTop = PROGRESS_TOP;
  const plotBottom = height - PROGRESS_BOTTOM;
  const figures: number[] = [];
  for (const w of input.weeks) {
    if (w.value !== null) figures.push(w.value);
    if (w.interval) figures.push(w.interval[1]);
  }
  if (input.band) figures.push(input.band.high);
  if (input.aim !== null) figures.push(input.aim);
  const max = input.share ? 1 : niceAxisMax(Math.max(0, ...figures));
  const y = (v: number) => round(plotBottom - (plotBottom - plotTop) * clamp01(v / max));
  const n = input.weeks.length;
  const x = (i: number) => round(n <= 1 ? (plotLeft + plotRight) / 2 : plotLeft + ((plotRight - plotLeft) * i) / (n - 1));
  const xs = input.weeks.map((_, i) => x(i));
  const points = input.weeks.map((w, i) =>
    w.value === null
      ? null
      : { x: x(i), y: y(w.value), hollow: w.hollow, whisker: w.interval ? { y1: y(w.interval[1]), y2: y(w.interval[0]) } : null },
  );
  const line = brokenLinePath(
    input.weeks.map((w) => w.value),
    x,
    y,
  );
  const ticks = [0, 0.5, 1].map((k) => ({ value: max * k, y: y(max * k) }));
  const band = input.band ? { y: y(input.band.high), height: round(y(input.band.low) - y(input.band.high)) } : null;
  const startIndex = input.weeks.findIndex((w) => w.offset === 0);
  return {
    width,
    height,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    max,
    ticks,
    xs,
    points,
    path: line.path,
    band,
    aimY: input.aim === null ? null : y(input.aim),
    startX: startIndex >= 0 ? xs[startIndex]! : null,
  };
}

// ─── The call page's talk split (S3) ────────────────────────────────────────

/** The agent's and the customer's parts of a 100% bar `width` wide, with a 2px gap between them. */
export function talkSplit(share: number, width: number): { agent: number; customer: number; gap: number } {
  const s = clamp01(share);
  const gap = s > 0 && s < 1 ? 2 : 0;
  const agent = round((width - gap) * s);
  return { agent, customer: round(width - gap - agent), gap };
}
