import type { AgencyCoachingAgent } from '@magick-agency/contracts/api/agency/coaching';
import { agentColour } from '../compare/CompareCharts';
import { ALIKE_CLOSE, ALIKE_LABELS, analysedWords, coverageApartWords, pct0 } from '../../../utils/coaching/copy';
import { durationWords } from '../../../utils/format/duration';
import { CompareCard } from '../compare/CompareCard';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * Region E, How alike their calls were (`docs/talking-style.md` §8.3, TS13): four small cells, each
 * with two tiny bars (each agent in their colour). The last cell is amber when the coverage guard
 * held the facets back (TS15, the server's `coverage_apart`), and the caption names whose calls
 * were too few. Every figure is the server's.
 */
export function CoachingAlike({
  agents,
  names,
  coverageApart,
  mixNote = null,
}: {
  agents: readonly AgencyCoachingAgent[];
  names: readonly [string, string];
  coverageApart: boolean;
  /** The verdict's mix check did not hold: its words replace "Close enough to compare." */
  mixNote?: string | null;
}) {
  const analysed = agents.map((a) => (a.coverage.conversations > 0 ? a.coverage.scored / a.coverage.conversations : 0));
  const lowIndex = analysed[0]! <= analysed[1]! ? 0 : 1;
  const longest = Math.max(1, ...agents.map((a) => a.alike.avg_call_seconds ?? 0));
  const cells: Array<{ key: string; label: string; rows: Array<{ share: number | null; text: string }>; warn?: boolean }> = [
    { key: 'first', label: ALIKE_LABELS.first_dial_share, rows: agents.map((a) => ({ share: a.alike.first_dial_share, text: pct0(a.alike.first_dial_share) })) },
    { key: 'hours', label: ALIKE_LABELS.before_2pm_share, rows: agents.map((a) => ({ share: a.alike.before_2pm_share, text: pct0(a.alike.before_2pm_share) })) },
    {
      key: 'length',
      label: ALIKE_LABELS.avg_call_seconds,
      rows: agents.map((a) => ({
        share: a.alike.avg_call_seconds === null ? null : a.alike.avg_call_seconds / longest,
        text: a.alike.avg_call_seconds === null ? '–' : durationWords(a.alike.avg_call_seconds),
      })),
    },
    {
      key: 'analysed',
      label: ALIKE_LABELS.analysed,
      rows: agents.map((a, i) => ({ share: analysed[i]!, text: analysedWords(a.coverage.scored, a.coverage.conversations) })),
      warn: coverageApart,
    },
  ];
  return (
    <CompareCard title="How alike their calls were">
      <div className={styles.alike} data-testid="coaching-alike">
        {cells.map((cell) => (
          <div key={cell.key} className={styles.alikeCell} data-tone={cell.warn ? 'warn' : undefined} data-testid={`coaching-alike-${cell.key}`}>
            <p className={styles.alikeLabel}>{cell.label}</p>
            {cell.rows.map((row, i) => (
              <div key={i} className={styles.miniRow}>
                <span className={compareStyles.dot} style={{ background: agentColour(i) }} aria-hidden="true" />
                <span className={styles.miniTrack} aria-hidden="true">
                  <span className={styles.miniFill} style={{ display: 'block', width: `${Math.round(Math.min(1, Math.max(0, row.share ?? 0)) * 100)}%`, background: agentColour(i) }} />
                </span>
                <span className={cell.warn && i === lowIndex ? styles.warnText : undefined}>
                  <span className="sr-only">{`${names[i === 1 ? 1 : 0]}: `}</span>
                  {row.text}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
      <p className={compareStyles.hint} data-testid="coaching-alike-caption">
        {coverageApart ? coverageApartWords(names[lowIndex === 1 ? 1 : 0]) : (mixNote ?? ALIKE_CLOSE)}
      </p>
    </CompareCard>
  );
}
