import {
  TALKING_STYLE_FACETS,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanWeek,
  type StyleProgressCode,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { useChartWidth } from '../useChartWidth';
import { agentColour } from '../compare/CompareCharts';
import { progressGeometry } from '../../../utils/coaching/coachingCharts';
import { FACET_COPY, PLAN, aimWords, facetValueWords, pct0, progressChipWords, weekLabel } from '../../../utils/coaching/copy';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * S5's progress (`docs/talking-style.md` §8.8): one small line chart per focus facet, weeks along
 * the bottom (W-2, W-1, Start, W1, W2…), the agent's figure with a whisker per point, the team's
 * middle half at the start as a band, the aim as a dotted line, and a hollow point for a week
 * under its floor ("Too few calls this week"). Each week after the start carries the server's
 * progress chip. Drawn to scale (`progressGeometry`).
 */
const CHIP_TONE: Readonly<Record<StyleProgressCode, string | undefined>> = {
  clear_improvement: 'good',
  moving_up: undefined,
  not_moving: undefined,
  too_few: undefined,
};

export function PlanFacetProgress({ plan, facet, weeks }: { plan: AgencyCoachingPlan; facet: TalkingStyleFacetKey; weeks: readonly AgencyCoachingPlanWeek[] }) {
  const [ref, width] = useChartWidth(300);
  const share = TALKING_STYLE_FACETS[facet].unit === 'share';
  const base = plan.baseline.facets[facet];
  const aim = plan.aims.find((a) => a.facet === facet)?.target ?? null;
  const band = base && base.team_p25 !== null && base.team_p75 !== null ? { low: base.team_p25, high: base.team_p75 } : null;
  const input = weeks.map((w) => {
    const v = w.facets[facet];
    return { offset: w.offset, value: v?.value ?? null, interval: v?.interval ?? null, hollow: !v || v.progress === 'too_few' || !v.reportable };
  });
  const g = progressGeometry({ width, height: 150, share, weeks: input, band, aim });
  const colour = agentColour(0);
  const summary = `${FACET_COPY[facet].name} by week: ${weeks
    .map((w) => `${weekLabel(w.offset)} ${facetValueWords(facet, w.facets[facet]?.value ?? null)}`)
    .join(', ')}${aim !== null ? `; ${aimWords(facet, aim).toLowerCase()}` : ''}.`;
  const chips = weeks.filter((w) => w.offset > 0 && w.facets[facet]?.progress);
  return (
    <div className={styles.progressCard} data-testid="coaching-progress" data-facet={facet}>
      <h3>{FACET_COPY[facet].name}</h3>
      <div ref={ref} className={compareStyles.chart}>
        <svg width={g.width} height={g.height} viewBox={`0 0 ${g.width} ${g.height}`} role="img" aria-label={summary}>
          {g.ticks.map((t) => (
            <g key={t.value}>
              <line className={compareStyles.grid} x1={g.plotLeft} x2={g.plotRight} y1={t.y} y2={t.y} />
              <text className={compareStyles.axis} x={g.plotLeft - 6} y={t.y + 4} textAnchor="end">
                {share ? pct0(t.value) : facetValueWords(facet, t.value)}
              </text>
            </g>
          ))}
          {g.band ? <rect className={compareStyles.band} x={g.plotLeft} y={g.band.y} width={g.plotRight - g.plotLeft} height={Math.max(1, g.band.height)} data-testid="coaching-progress-band" /> : null}
          {g.aimY !== null ? <line className={styles.aimLine} x1={g.plotLeft} x2={g.plotRight} y1={g.aimY} y2={g.aimY} data-testid="coaching-progress-aim" /> : null}
          {g.startX !== null ? <line className={compareStyles.medianLine} x1={g.startX} x2={g.startX} y1={g.plotTop} y2={g.plotBottom} strokeDasharray="2 3" /> : null}
          <path d={g.path} stroke={colour} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" />
          {g.points.map((p, i) =>
            p ? (
              <g key={weeks[i]!.start} data-testid="coaching-progress-point" data-hollow={p.hollow || undefined}>
                {p.whisker ? <line className={compareStyles.whisker} x1={p.x} x2={p.x} y1={p.whisker.y1} y2={p.whisker.y2} /> : null}
                <circle cx={p.x} cy={p.y} r={4} className={p.hollow ? styles.hollow : undefined} fill={p.hollow ? undefined : colour} stroke={colour} strokeWidth={2}>
                  <title>{`${weekLabel(weeks[i]!.offset)}: ${facetValueWords(facet, input[i]!.value)}${p.hollow ? ` · ${PLAN.tooFewWeek}` : ''}`}</title>
                </circle>
              </g>
            ) : null,
          )}
          {weeks.map((w, i) => (
            <text key={w.start} className={compareStyles.axis} x={g.xs[i]} y={g.height - 6} textAnchor="middle">
              {weekLabel(w.offset)}
            </text>
          ))}
        </svg>
      </div>
      <div className={styles.chips}>
        {aim !== null ? <span className={styles.statusChip}>{aimWords(facet, aim)}</span> : null}
        {facet === 'talk_share' && band ? <span className={styles.statusChip}>{`Band ${pct0(band.low)} to ${pct0(band.high)}`}</span> : null}
        {chips.map((w) => {
          const code = w.facets[facet]!.progress!;
          return (
            <span key={w.start} className={styles.statusChip} data-tone={CHIP_TONE[code]} data-testid="coaching-progress-chip">
              {`${weekLabel(w.offset)}: ${progressChipWords(facet, code)}`}
            </span>
          );
        })}
      </div>
    </div>
  );
}
