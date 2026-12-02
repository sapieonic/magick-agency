import { useState } from 'react';
import type { AgencyCoachingResponse } from '@magick-agency/contracts/api/agency/coaching';
import { useChartWidth } from '../useChartWidth';
import { agentColour } from '../compare/CompareCharts';
import { HEADLINE_BAR, headlineGeometry } from '../../../utils/coaching/coachingCharts';
import {
  STATES,
  VERDICT_CHIP,
  agentResultWords,
  answerResultWords,
  gapRangeWords,
  headlineWords,
  pct1,
  pointsWords,
  smallCohortWords,
  verdictNotes,
  whySteps,
} from '../../../utils/coaching/copy';
import { COMPARE_MIN_RATED_COHORT } from '@magick-agency/contracts/api/agency/compare';
import { barPath } from '../../../utils/agency/compare/compareCharts';
import { CoachingSheet } from './CoachingSheet';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * Region D (`docs/talking-style.md` §8.3, §8.4): who is weaker on the chosen result, if anyone, in
 * the server's verdict (§5.2), worded by the console. Two rows on one shared axis with a whisker
 * for each likely range and a dashed line for the team; the gap, its range and a chip; the notes
 * (the mix check, the standing against the team, different hours); and Why this?, a side sheet with
 * the four steps and these numbers. Nothing here decides anything: every claim is the verdict's.
 */
export interface CoachingHeadlineProps {
  response: AgencyCoachingResponse;
  /** The two agents' names, in the answer's order (slot 1, slot 2). */
  names: readonly [string, string];
  /** "Check a longer window", when the window can grow. */
  onLonger?: () => void;
}

export function CoachingHeadline({ response, names, onLonger }: CoachingHeadlineProps) {
  const [why, setWhy] = useState(false);
  const [ref, width] = useChartWidth(560);
  const { verdict, agents, cohort } = response;
  const result = answerResultWords(response.result);
  const smallCohort = verdict.code === 'too_few' && cohort.result.agents_rated < COMPARE_MIN_RATED_COHORT;
  const team = smallCohort ? null : cohort.result.pooled;
  const g = headlineGeometry({
    width,
    rows: agents.map((a) => ({ value: a.conversion.value, reportable: a.conversion.reportable, interval: a.conversion.interval })),
    team,
  });
  const step = g.width / Math.max(1, g.ticks.length - 1) < 44 ? 2 : 1;
  const summary = `${headlineWords(response, names)}. ${agents
    .map((a, i) => `${names[i === 1 ? 1 : 0]} ${a.conversion.reportable ? pct1(a.conversion.value) : 'too few conversations'}`)
    .join(', ')}${team !== null ? `; the team ${pct1(team)}` : ''}.`;
  const range = gapRangeWords(verdict.interval);
  const notes = verdictNotes(response, names);
  const showLonger = onLonger && (verdict.code === 'not_clear' || verdict.code === 'too_few');

  return (
    <section className={compareStyles.card} aria-labelledby="coaching-headline" data-testid="coaching-headline" data-verdict={verdict.code}>
      <div className={styles.headline}>
        <div>
          <h2 className={styles.headlineTitle} id="coaching-headline">
            {headlineWords(response, names)}
          </h2>
          {smallCohort ? (
            <p className={compareStyles.hint} data-testid="coaching-small-cohort">
              {smallCohortWords(cohort.result.agents_rated)}
            </p>
          ) : null}
          <ul className={styles.agentRows}>
            {agents.map((a, i) => (
              <li key={a.agent_user_id} className={styles.agentRow} data-testid="coaching-agent-row">
                <span className={styles.agentName}>
                  <span className={compareStyles.dot} style={{ background: agentColour(i) }} aria-hidden="true" />
                  {names[i === 1 ? 1 : 0]}
                </span>
                {a.conversion.reportable && a.conversion.value !== null ? <strong>{pct1(a.conversion.value)}</strong> : null}
                <span>{agentResultWords(a, response.result)}</span>
              </li>
            ))}
          </ul>
          <div ref={ref} className={compareStyles.chart}>
            <svg width={g.width} height={g.height} viewBox={`0 0 ${g.width} ${g.height}`} role="img" aria-label={summary} data-testid="coaching-headline-chart">
              {g.ticks.map((t, i) =>
                i % step === 0 ? (
                  <g key={t.value}>
                    <line className={styles.tick} x1={t.x} x2={t.x} y1={g.height - 18} y2={g.height - 14} />
                    <text className={compareStyles.axis} x={t.x} y={g.height - 3} textAnchor={i === 0 ? 'start' : i === g.ticks.length - 1 ? 'end' : 'middle'}>
                      {`${Math.round(t.value * 100)}%`}
                    </text>
                  </g>
                ) : null,
              )}
              {g.rows.map((row, i) => (
                <g key={agents[i]!.agent_user_id} data-testid="coaching-headline-row">
                  {row.barWidth !== null ? <path d={barPath(g.left, row.y, row.barWidth, HEADLINE_BAR)} fill={agentColour(i)} /> : null}
                  {row.whisker ? (
                    <g className={compareStyles.whisker} data-testid="coaching-headline-whisker">
                      <line x1={row.whisker.x1} x2={row.whisker.x2} y1={row.mid} y2={row.mid} />
                      <line x1={row.whisker.x1} x2={row.whisker.x1} y1={row.mid - 4} y2={row.mid + 4} />
                      <line x1={row.whisker.x2} x2={row.whisker.x2} y1={row.mid - 4} y2={row.mid + 4} />
                    </g>
                  ) : null}
                </g>
              ))}
              {g.teamX !== null ? (
                <g data-testid="coaching-headline-team">
                  <line className={styles.dashedTeam} x1={g.teamX} x2={g.teamX} y1={2} y2={g.height - 20} />
                  <title>{`The team: ${pct1(team)}`}</title>
                </g>
              ) : null}
            </svg>
          </div>
          {g.teamX !== null ? <p className={compareStyles.hint}>{`Dashed line: the team, ${pct1(team)}`}</p> : null}
        </div>
        <div className={styles.stat} data-testid="coaching-stat">
          {verdict.gap !== null ? <p className={styles.statGap}>{`Gap ${pointsWords(verdict.gap)}`}</p> : null}
          {range ? <p className={styles.statRange}>{range}</p> : null}
          <span className={styles.verdictChip} data-code={verdict.code} data-testid="coaching-verdict-chip">
            {VERDICT_CHIP[verdict.code]}
          </span>
          {notes.length > 0 ? (
            <ul className={styles.statNotes}>
              {notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
          <div className={styles.pickFoot}>
            <button type="button" className={compareStyles.linkButton} onClick={() => setWhy(true)} data-testid="coaching-why">
              {STATES.whyThis}
            </button>
            {showLonger ? (
              <button type="button" className={compareStyles.linkButton} onClick={onLonger} data-testid="coaching-longer">
                {STATES.checkLonger}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {why ? (
        <CoachingSheet title={STATES.whyTitle} sub={`On ${result.plural}`} onClose={() => setWhy(false)} testId="coaching-why-sheet">
          <ol className={styles.steps}>
            {whySteps(response, names).map((s, i) => (
              <li key={s.title} className={styles.step}>
                <span className={styles.mark} data-held={s.held === null ? 'none' : String(s.held)} aria-hidden="true">
                  {s.held === null ? '–' : s.held ? '✓' : '✕'}
                </span>
                <div>
                  <strong>{`${i + 1}. ${s.title}`}</strong>
                  <span className="sr-only">{s.held === null ? ' (not reached)' : s.held ? ' (holds)' : ' (does not hold)'}</span>
                  <p>{s.text}</p>
                </div>
              </li>
            ))}
          </ol>
        </CoachingSheet>
      ) : null}
    </section>
  );
}
