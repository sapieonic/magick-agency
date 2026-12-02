import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, Info } from 'lucide-react';
import {
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_GROUPS,
  TALKING_STYLE_FACET_KEYS,
  type AgencyCoachingResponse,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { COMPARE_MIN_RATED_COHORT } from '@magick-agency/contracts/api/agency/compare';
import { useChartWidth } from '../useChartWidth';
import { agentColour } from '../compare/CompareCharts';
import { DOT_RADIUS, facetScaleMax, trackGeometry } from '../../../utils/coaching/coachingCharts';
import {
  FACET_CHART_TITLE,
  FACET_COPY,
  GROUP_LABELS,
  LEGEND_BAND,
  LEGEND_MEDIAN,
  SHOW_DIFFERENCES,
  answerResultWords,
  behindOtherGapInterval,
  facetChipWords,
  facetCountsWords,
  facetFigureWords,
  facetGapWords,
  facetValueWords,
  linkWords,
  withheldWords,
} from '../../../utils/coaching/copy';
import { CompareCard } from '../compare/CompareCard';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * Region F, How they talk (`docs/talking-style.md` §8.3): one row per facet, grouped. Each row: the
 * facet's name with an ⓘ, a track (0 to 100% for a share, else a clean scale) with the team's
 * middle half as a band and its median as a tick, the two agents' dots in their colours with thin
 * whiskers for a share's likely range, the two figures, the chip the findings say, and a chevron
 * that opens the definition, the counts, the gap and the link sentence. "Show only where they
 * differ" keeps the rows with a finding that names someone.
 *
 * Drawn to scale (`coachingCharts.ts`), never coloured by the team. The band is left out when the
 * campaign has too few rated agents (§8.5).
 */
export interface CoachingFacetChartProps {
  response: AgencyCoachingResponse;
  names: readonly [string, string];
  /** The campaign, for "See calls". */
  campaignId: string;
}

/** Findings that name someone: what "Show only where they differ" keeps. */
const NAMING = new Set(['behind_team', 'behind_other', 'ahead']);

export function CoachingFacetChart({ response, names, campaignId }: CoachingFacetChartProps) {
  const [onlyDiffer, setOnlyDiffer] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<TalkingStyleFacetKey>>(() => new Set());
  const toggleId = useId();
  const nameById = new Map(response.agents.map((a, i) => [a.agent_user_id, names[i === 1 ? 1 : 0]] as const));
  const differs = (facet: TalkingStyleFacetKey) => response.findings.some((f) => f.facet === facet && NAMING.has(f.code));
  const facets = TALKING_STYLE_FACET_KEYS.filter((f) => !onlyDiffer || differs(f));
  const groups = TALKING_STYLE_FACET_GROUPS.map((group) => ({ group, facets: facets.filter((f) => TALKING_STYLE_FACETS[f].group === group) })).filter(
    (g) => g.facets.length > 0,
  );
  const toggle = (facet: TalkingStyleFacetKey) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(facet)) next.delete(facet);
      else next.add(facet);
      return next;
    });

  return (
    <CompareCard title={FACET_CHART_TITLE}>
      <div className={styles.facetHead}>
        <ul className={compareStyles.legend} aria-label="Legend">
          {names.map((n, i) => (
            <li key={n + i}>
              <span className={compareStyles.dot} style={{ background: agentColour(i) }} aria-hidden="true" />
              {n}
            </li>
          ))}
          <li>
            <span className={`${compareStyles.swatch} ${compareStyles.swatchBand}`} aria-hidden="true" />
            {LEGEND_BAND}
          </li>
          <li>
            <span className={`${compareStyles.swatch} ${compareStyles.swatchLine}`} aria-hidden="true" />
            {LEGEND_MEDIAN}
          </li>
        </ul>
        <label className={styles.toggle} htmlFor={toggleId}>
          <input id={toggleId} type="checkbox" checked={onlyDiffer} onChange={(e) => setOnlyDiffer(e.target.checked)} data-testid="coaching-only-differ" />
          {SHOW_DIFFERENCES}
        </label>
      </div>
      {groups.length === 0 ? <p className={compareStyles.hint}>Nothing here names either agent.</p> : null}
      <div className={styles.facetGroups}>
        {groups.map(({ group, facets: rows }) => (
          <div key={group}>
            <h3 className={styles.groupTitle}>{GROUP_LABELS[group]}</h3>
            <ul className={styles.facetList}>
              {rows.map((facet) => (
                <FacetRow
                  key={facet}
                  facet={facet}
                  response={response}
                  names={names}
                  nameById={nameById}
                  expanded={open.has(facet)}
                  onToggle={() => toggle(facet)}
                  campaignId={campaignId}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </CompareCard>
  );
}

function FacetRow({
  facet,
  response,
  names,
  nameById,
  expanded,
  onToggle,
  campaignId,
}: {
  facet: TalkingStyleFacetKey;
  response: AgencyCoachingResponse;
  names: readonly [string, string];
  nameById: ReadonlyMap<string, string>;
  expanded: boolean;
  onToggle: () => void;
  campaignId: string;
}) {
  const [ref, width] = useChartWidth(220);
  const moreId = useId();
  const copy = FACET_COPY[facet];
  const def = TALKING_STYLE_FACETS[facet];
  const shownOnly = def.kind === 'shown' || response.demoted.includes(facet);
  const values = response.agents.map((a) => a.facets[facet]);
  const cohort = response.cohort.per_facet[facet];
  const withBand = cohort.agents_rated >= COMPARE_MIN_RATED_COHORT;
  const max = facetScaleMax(facet, [...values.map((v) => v.value), ...values.map((v) => v.interval?.[1] ?? null), cohort.p75, cohort.median]);
  const g = trackGeometry({
    width,
    max,
    band: withBand ? { p25: cohort.p25, median: cohort.median, p75: cohort.p75 } : null,
    dots: values.map((v) => ({ value: v.reportable ? v.value : null, interval: v.reportable ? v.interval : null })),
  });
  const findings = response.findings.filter((f) => f.facet === facet);
  const chip = facetChipWords(facet, response.findings, nameById, shownOnly, values);
  const behind = findings.some((f) => f.code === 'behind_team');
  const summary = `${copy.name}: ${values
    .map((v, i) => `${names[i === 1 ? 1 : 0]} ${v.reportable ? facetFigureWords(facet, v) : (withheldWords(v) ?? 'no figure')}`)
    .join(', ')}${withBand && cohort.median !== null ? `; team median ${facetValueWords(facet, cohort.median)}` : ''}.`;

  // The expanded row: the counts, the gap between the two (its range only when the server sent one),
  // the link sentence.
  const counts = facetCountsWords(
    facet,
    values.map((v, i) => ({ name: names[i === 1 ? 1 : 0], value: v })),
  );
  const bothFigures = values.every((v) => v.reportable && v.value !== null) && def.unit === 'share';
  const otherFinding = findings.find((f) => f.code === 'behind_other');
  // The finding's interval is of the behind agent's share minus the other's: turned round to the gap's.
  const gap = bothFigures ? facetGapWords(Math.abs(values[0]!.value! - values[1]!.value!), behindOtherGapInterval(otherFinding?.interval ?? null)) : null;
  const link = shownOnly ? null : linkWords(facet, response.links[facet], answerResultWords(response.result));

  return (
    <li className={styles.facetRow} data-testid="coaching-facet-row" data-facet={facet}>
      <div className={styles.facetLine}>
        <span className={styles.facetName}>
          {copy.name}
          <button type="button" className={styles.info} title={copy.definition} aria-label={`What this counts: ${copy.definition}`} onClick={onToggle}>
            <Info size={13} aria-hidden="true" />
          </button>
        </span>
        <div ref={ref} className={styles.track}>
          <svg width={g.width} height={g.height} viewBox={`0 0 ${g.width} ${g.height}`} role="img" aria-label={summary} data-testid="coaching-track">
            <line className={styles.trackLine} x1={g.x0} x2={g.x1} y1={g.height / 2} y2={g.height / 2} />
            {g.band ? <rect className={compareStyles.band} x={g.band.x} y={4} width={g.band.width} height={g.height - 8} rx={3} data-testid="coaching-band" /> : null}
            {g.median ? <line className={compareStyles.medianLine} x1={g.median.x} x2={g.median.x} y1={3} y2={g.height - 3} data-testid="coaching-median" /> : null}
            {g.dots.map((d, i) =>
              d ? (
                <g key={i} data-testid="coaching-dot" data-slot={i}>
                  {d.whisker ? (
                    <g className={compareStyles.whisker}>
                      <line x1={d.whisker.x1} x2={d.whisker.x2} y1={d.cy} y2={d.cy} />
                    </g>
                  ) : null}
                  <circle cx={d.cx} cy={d.cy} r={DOT_RADIUS} fill={agentColour(i)} stroke="var(--bg-secondary)" strokeWidth={1.5} />
                </g>
              ) : null,
            )}
          </svg>
        </div>
        <div className={styles.facetValues}>
          {values.map((v, i) => (
            <span key={i}>
              <span className={compareStyles.dot} style={{ background: agentColour(i) }} aria-hidden="true" />
              <span className="sr-only">{`${names[i === 1 ? 1 : 0]}: `}</span>
              {v.reportable || shownOnly ? facetFigureWords(facet, v) : <span className={compareStyles.muted}>{facetFigureWords(facet, v)}</span>}
            </span>
          ))}
        </div>
        <span className={styles.facetChip} data-tone={behind ? 'behind' : undefined} data-testid="coaching-facet-chip">
          {chip}
        </span>
        <button type="button" className={styles.expand} aria-expanded={expanded} aria-controls={moreId} aria-label={`More about ${copy.name}`} onClick={onToggle}>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </div>
      {expanded ? (
        <div className={styles.facetMore} id={moreId} data-testid="coaching-facet-more">
          <p>{copy.definition}</p>
          {counts ? <p>{`${counts}${gap ? ` ${gap}` : ''}`}</p> : null}
          {link ? <p>{link}</p> : null}
          {def.kind === 'judged' ? (
            <div className={styles.seeCalls}>
              {response.agents.map((a, i) => (
                <Link
                  key={a.agent_user_id}
                  className={compareStyles.action}
                  to={`/agency/campaigns/${encodeURIComponent(campaignId)}/attempts?agent_user_id=${encodeURIComponent(a.agent_user_id)}`}
                >
                  {`See ${names[i === 1 ? 1 : 0]}’s calls`}
                </Link>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
