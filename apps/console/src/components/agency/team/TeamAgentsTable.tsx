import { useCallback, useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import { Check, MessageSquareText, TriangleAlert, Users } from 'lucide-react';
import { COMPARE_PAGE_MAX_AGENTS } from '@magick-agency/contracts/api/agency/compare';
import type { AgencyTeamAgentRow, AgencyTeamPerformance } from '@magick-agency/contracts/api/agency/team-performance';
import { formatCount } from '../../../utils/format/number';
import { initialsFor } from '../../../utils/initials';
import {
  CHOOSE_FLOOR,
  CHOOSE_ONE_CAMPAIGN_NOTE,
  CHOOSE_ONE_CAMPAIGN_TO_COMPARE_NOTE,
  breakMinutes,
  clockOrDash,
  compareDisabledReason,
  findingBadge,
  mainFloor,
  mixedNote,
  percent,
  pickLabel,
  picksLine,
  rateLabel,
  withheldWords,
  type TeamBadge,
} from '../../../utils/agency/team/teamCopy';
import { rated, sortTeamRows } from '../../../utils/agency/team/teamSort';
import { agentDisplayName } from '../../../utils/agencyAgentFloor';
import { inlineScale, inlineShare } from '../../../utils/agency/team/teamCharts';
import type { TeamSort } from '../../../utils/agency/team/teamUrl';
import styles from './Team.module.css';

/**
 * The agents (`docs/team-performance.md` §2 item 4): one row per cohort agent, sorted in the
 * browser (TP16) by the pills above it (toggle buttons, `aria-pressed`), each row's figures with
 * the team median's tick on its bar, and Worth a look from the answer's findings (TP15; only with
 * one campaign, TP7). With Compare agents on, up to three rows are picked ("Pick {name} to
 * compare", the count said politely to a screen reader) and Compare picked opens them (TP18).
 *
 * One semantic table at every width. On a wide screen it scrolls inside its card with the Agent
 * column held; below about 640px each row is laid out as a card (CSS only): the pick box, rank and
 * name, its badges, then the figures, each under its column's name (`data-label`).
 */
export interface TeamAgentsTableProps {
  data: AgencyTeamPerformance;
  label: string;
  /** "today", "last 7 days": the heading's period. */
  period: string;
  sort: TeamSort;
  onSort: (sort: TeamSort) => void;
  /** Compare agents is on: the pick boxes and Compare picked are offered. */
  canCompare: boolean;
  /**
   * The answer is for the filters on screen. While a new question loads, or after it failed, the
   * rows on screen are another question's: the pick boxes and Compare picked are disabled, so a
   * pick never opens Compare on the new filters with the old filters' agents.
   */
  canPickNow: boolean;
  picks: readonly string[];
  onTogglePick: (agentId: string) => void;
  onComparePicked: () => void;
  /**
   * Talking style coaching is on (`docs/talking-style.md` §8.2): the pick boxes are offered too,
   * and "Compare talking style" opens Coaching with exactly two rows ticked.
   */
  canCoach?: boolean;
  onCoachPicked?: () => void;
}

/** Coaching compares exactly two (TS1, D6). */
const COACH_PICKS = 2;

export function TeamAgentsTable(props: TeamAgentsTableProps) {
  const { data, label, period, sort, onSort, canCompare, canPickNow, picks, onTogglePick, onComparePicked, canCoach = false, onCoachPicked } = props;
  const titleId = useId();
  const sortId = useId();
  const reasonId = useId();
  const rows = useMemo(() => sortTeamRows(data.agents, sort), [data.agents, sort]);
  const floor = mainFloor(data.main_outcome.kind);
  const { callsScale, rateScale, widths } = useMemo(
    () => ({
      callsScale: inlineScale(data.agents.map((r) => r.calls_handled), data.medians.calls_handled),
      rateScale: inlineScale(data.agents.map(rated), data.medians.main_rate),
      widths: figureWidths(data.agents),
    }),
    [data.agents, data.medians],
  );
  const [wrapRef, overflows] = useOverflowsSideways();
  // Compare takes up to three; with only Coaching on, two is the most a pick can be for.
  const full = picks.length >= (canCompare ? COMPARE_PAGE_MAX_AGENTS : COACH_PICKS);
  // Agents are picked only within one campaign (TP18, CP8): with All campaigns there are no boxes.
  const canPick = (canCompare || canCoach) && data.comparable;
  const reason = canCompare ? compareDisabledReason(data.comparable, picks.length) : null;
  const coachReady = canCoach && data.comparable && picks.length === COACH_PICKS && canPickNow;
  const badges = useMemo(() => {
    const byAgent = new Map<string, TeamBadge[]>();
    if (!data.comparable) return byAgent;
    for (const f of data.findings) {
      const badge = findingBadge(f, label);
      if (badge) byAgent.set(f.agent_user_id, [...(byAgent.get(f.agent_user_id) ?? []), badge]);
    }
    return byAgent;
  }, [data.comparable, data.findings, label]);
  const sorts: Array<{ id: TeamSort; label: string }> = [
    { id: 'rate', label: rateLabel(label) },
    { id: 'calls', label: 'Calls handled' },
    { id: 'shortest', label: 'Shortest calls' },
  ];

  return (
    <section className={styles.card} aria-labelledby={titleId} data-testid="team-agents">
      <div className={styles.agentsHead}>
        <div className={styles.cardHead}>
          <Users size={16} aria-hidden="true" className={styles.cardIcon} />
          <h2 className={styles.cardTitle} id={titleId}>
            {`Agents · ${period}`}
          </h2>
        </div>
        <div className={styles.sortRow}>
          <span className={styles.sortLabel} id={sortId}>
            Sort by
          </span>
          <div className={styles.pills} role="group" aria-labelledby={sortId}>
            {sorts.map((s) => (
              <button
                key={s.id}
                type="button"
                className={styles.pill}
                aria-pressed={sort === s.id}
                onClick={() => onSort(s.id)}
                data-testid={`team-sort-${s.id}`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
        {canCompare || canCoach ? (
          <div className={styles.pickBar}>
            {canPick && canCompare ? (
              <p className={styles.picksLine} role="status" aria-live="polite" data-testid="team-picks">
                {picksLine(picks.length)}
              </p>
            ) : null}
            {canCompare ? (
              <button
                type="button"
                className={`btn-primary ${styles.compareButton}`}
                disabled={reason !== null || !canPickNow}
                aria-describedby={reason ? reasonId : undefined}
                onClick={onComparePicked}
                data-testid="team-compare-picked"
              >
                <Users size={15} aria-hidden="true" />
                Compare picked
              </button>
            ) : null}
            {canCoach ? (
              <button
                type="button"
                className={`btn-secondary ${styles.compareButton}`}
                disabled={!coachReady}
                title={coachReady ? undefined : 'Tick exactly two agents of one campaign to compare how they talk.'}
                onClick={onCoachPicked}
                data-testid="team-coach-picked"
              >
                <MessageSquareText size={15} aria-hidden="true" />
                Compare talking style
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {/* With All campaigns one note says both what is missing and why Compare picked is off. */}
      {!data.comparable ? (
        <p className={styles.note} id={reasonId} data-testid="team-choose-one">
          {canCompare || canCoach ? CHOOSE_ONE_CAMPAIGN_TO_COMPARE_NOTE : CHOOSE_ONE_CAMPAIGN_NOTE}
        </p>
      ) : canCompare && reason ? (
        <p className={styles.hint} id={reasonId} data-testid="team-compare-reason">
          {reason}
        </p>
      ) : null}
      {/* A mixed scope (TP8): the rate's column and its tile count calls that could add nothing to it. */}
      {data.main_outcome.mixed ? (
        <p className={styles.hint} data-testid="team-mixed">
          {mixedNote(label)}
        </p>
      ) : null}

      {/* Its own name: the section around it already carries the heading's. A tab stop only while it
          scrolls sideways, so a keyboard can scroll it; a phone's cards never do, and get none. */}
      <div ref={wrapRef} className={styles.tableWrap} tabIndex={overflows ? 0 : undefined} role="region" aria-label="Agents table">
        {/* The roles restate the table's own: below 640px the rows are laid out as cards (CSS), and a
            browser drops a table's semantics once its parts are no longer displayed as one. */}
        <table className={styles.table} role="table" style={widths}>
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader" className={styles.agentCol}>
                Agent
              </th>
              <th scope="col" role="columnheader">Calls handled</th>
              <th scope="col" role="columnheader">{label}</th>
              <th scope="col" role="columnheader">Avg call</th>
              <th scope="col" role="columnheader">Choose outcome</th>
              <th scope="col" role="columnheader">Break</th>
              <th scope="col" role="columnheader">Worth a look</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {rows.map((row, i) => {
              const picked = picks.includes(row.agent_user_id);
              const rowBadges = badges.get(row.agent_user_id) ?? [];
              const name = agentDisplayName(row);
              return (
                <tr key={row.agent_user_id} role="row" data-picked={picked || undefined} data-testid="team-row">
                  <th scope="row" role="rowheader" className={styles.agentCol}>
                    <span className={styles.agentCell}>
                      {canPick ? (
                        <input
                          type="checkbox"
                          className={styles.pickBox}
                          checked={picked}
                          disabled={!canPickNow || (!picked && full)}
                          aria-label={pickLabel(name)}
                          onChange={() => onTogglePick(row.agent_user_id)}
                        />
                      ) : null}
                      <span className={styles.rank}>{i + 1}</span>
                      <span className={styles.avatar} aria-hidden="true">
                        {initialsFor(name)}
                      </span>
                      <span className={styles.agentName} title={name}>
                        {name}
                        {row.departed ? <span className={styles.left}> (left)</span> : null}
                      </span>
                    </span>
                  </th>
                  <td role="cell" data-label="Calls handled">
                    <span className={styles.figure}>
                      <span className={`${styles.num} ${styles.callsNum}`}>{formatCount(row.calls_handled)}</span>
                      <InlineBar share={inlineShare(row.calls_handled, callsScale)} median={inlineShare(data.medians.calls_handled, callsScale)} />
                    </span>
                  </td>
                  <td role="cell" data-label={label}>
                    <MainCell row={row} floor={floor} scale={rateScale} median={inlineShare(data.medians.main_rate, rateScale)} />
                  </td>
                  <td role="cell" className={styles.num} data-label="Avg call">
                    {clockOrDash(row.avg_call_seconds)}
                  </td>
                  <td role="cell" className={styles.num} data-label="Choose outcome">
                    {row.choose.value === null ? (
                      '—'
                    ) : row.choose.reportable ? (
                      clockOrDash(row.choose.value)
                    ) : (
                      <>
                        <span className={styles.muted}>{clockOrDash(row.choose.value)}</span>
                        <span className={styles.cellSub}>{withheldWords(row.choose, CHOOSE_FLOOR)}</span>
                      </>
                    )}
                  </td>
                  <td role="cell" className={styles.num} data-label="Break">
                    {breakMinutes(row.break_seconds)}
                  </td>
                  <td role="cell" className={styles.worth} data-empty={rowBadges.length === 0 || undefined}>
                    <WorthALook badges={rowBadges} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className={styles.foot}>
        {/* No bars on a phone, so no tick to explain there. */}
        <span className={styles.tickNote}>Tick on a bar: the team median. </span>
        Rates under {formatCount(floor)} calls are said in words, not drawn.
      </p>
    </section>
  );
}

/**
 * Whether the node scrolls sideways: it scrolls (`overflow-x` neither `visible` nor `clip`) and is
 * wider inside than it shows (`scrollWidth > clientWidth`). Measured when it mounts and when it or
 * its content changes size (`ResizeObserver`; the phone layout coming or going resizes both), or,
 * without one, when the window is resized.
 */
function useOverflowsSideways(): [(node: HTMLDivElement | null) => void, boolean] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  const ref = useCallback((el: HTMLDivElement | null) => setNode(el), []);
  useEffect(() => {
    if (!node) return undefined;
    // A box that does not scroll (a phone's cards: `overflow-x: visible`) is never a stop, even
    // where a picked card's bleed reaches past it.
    const check = () => {
      const scrolls = !['visible', 'clip'].includes(getComputedStyle(node).overflowX);
      setOverflows(scrolls && node.scrollWidth > node.clientWidth + 1);
    };
    check();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', check);
      return () => window.removeEventListener('resize', check);
    }
    const observer = new ResizeObserver(check);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [node]);
  return [ref, overflows];
}

/**
 * The widths of the figures before the bars, each its column's longest (in `ch`, tabular digits),
 * as CSS variables on the table: every row's count and rate then fill boxes of one width, so the
 * bars (and the median tick on each) start at the same x in every row, with no room wasted when
 * the counts are short. A tabular digit runs a little wider than `ch` (the plain "0"), hence the
 * quarter of slack; a rate's `%` is wider still, so it counts as 2.
 */
function figureWidths(rows: readonly AgencyTeamAgentRow[]): CSSProperties {
  const longest = (texts: string[]) => texts.reduce((n, t) => Math.max(n, t.length), 0);
  const rates = rows.map(rated).filter((v) => v !== null).map((v) => percent(v).slice(0, -1));
  return {
    '--team-calls-ch': `${longest(rows.map((r) => formatCount(r.calls_handled))) + 0.25}ch`,
    '--team-main-ch': `${longest(rows.map((r) => formatCount(r.main.numerator))) + 0.25}ch`,
    '--team-rate-ch': `${longest(rates) + 2.25}ch`,
  } as CSSProperties;
}

/** The main outcome: its count and rate, with a bar; under the floor, words and no bar. */
function MainCell({ row, floor, scale, median }: { row: AgencyTeamAgentRow; floor: number; scale: number; median: number | null }) {
  const value = rated(row);
  return (
    <span className={styles.figure}>
      <span className={`${styles.num} ${styles.mainNum}`}>{formatCount(row.main.numerator)}</span>
      {value === null ? (
        <span className={styles.withheld}>{withheldWords(row.main, floor)}</span>
      ) : (
        <>
          <span className={styles.rate}>{percent(value)}</span>
          <InlineBar share={inlineShare(value, scale)} median={median} />
        </>
      )}
    </span>
  );
}

/** A bar with the team median's tick, for the eye only: the number beside it is the figure. */
function InlineBar({ share, median }: { share: number | null; median: number | null }) {
  if (share === null) return null;
  return (
    <span className={styles.inlineBar} aria-hidden="true">
      <span className={styles.inlineFill} style={{ width: `${share}%` }} />
      {median !== null ? <span className={styles.medianTick} style={{ left: `${median}%` }} /> : null}
    </span>
  );
}

/** A row's badges; `badges` is empty unless the answer is comparable (the one place that rule is applied, above). */
function WorthALook({ badges }: { badges: readonly TeamBadge[] }) {
  if (badges.length === 0) return <span className={styles.muted}>—</span>;
  return (
    <span className={styles.badges}>
      {badges.map((b) => (
        <span key={b.label} className={styles.badge} data-tone={b.tone} data-testid="team-badge">
          {b.tone === 'best' ? <Check size={13} aria-hidden="true" /> : <TriangleAlert size={13} aria-hidden="true" />}
          {b.label}
        </span>
      ))}
    </span>
  );
}
