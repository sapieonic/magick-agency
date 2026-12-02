import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquareText } from 'lucide-react';
import {
  TALKING_STYLE_MODEL_FACET_KEYS,
  type AgencyCallStyle,
  type AgencyStyleMoment,
  type TalkingStyleModelFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { TALKING_STYLE_FLAG } from '../../../utils/coaching/coachingFlag';
import { talkSplit } from '../../../utils/coaching/coachingCharts';
import {
  CHECK_LINES,
  NOT_READ_WORDS,
  NO_DIFFICULTY,
  NO_READING_WORDS,
  OPENING_PARTS,
  PANEL_TITLE,
  TIMING_UNCLEAR_WORDS,
  TRANSCRIPT_GONE_WORDS,
  atWords,
  callResultWords,
  longestStretchWords,
  momentTagWords,
  moodWords,
  objectionsWords,
  paceWords,
  panelReadWords,
  pausesWords,
  questionsWords,
  talkSplitWords,
} from '../../../utils/coaching/copy';
import type { CallMediaControls, CallTalkingStyle } from '../../calls/CallDetailView';
import type { TranscriptTurnMark } from '../../calls/CallDetailSections';
import { useChartWidth } from '../useChartWidth';
import { StyleFeedback } from './StyleFeedback';
// The agent colour tokens (`--cmp-agent-N`, `--cmp-team`) live with Compare's styles.
import '../compare/Compare.module.css';
import callStyles from '../../../pages/calls/CallDetailPage.module.css';
import styles from './Coaching.module.css';

/**
 * S3, the call page's Talking style panel (`docs/talking-style.md` §8.6), for the attempt and
 * soft-phone call pages (never inbound, D7): when the call was read and on which checklist; the
 * agent's and the customer's shares of talk; the longest stretch, the pace and the long pauses;
 * the checklist with ✓, ✕ or – and "at 0:06" links that seek the player and show the turn; the
 * customer's mood; **Right** and **Not right?** on each cited line (TS24); the call's result. Cited
 * turns carry a coloured edge and a Done or Missed tag in the transcript; a tag selects its line.
 *
 * Shown only when the call detail carries `style` (the flag on and the reader a supervisor); null
 * there is a call with no reading. Every mark is the server's reading; nothing is worked out here.
 */

export interface UseCallTalkingStyleOptions {
  /** The detail's `style`: absent hides the panel; null is a call with no reading. */
  style: AgencyCallStyle | null | undefined;
  /** "No promise", the attempt's outcome label, for "This call: …". */
  outcome: string | null;
  /** `?moment=`, when the page was opened at a cited line. */
  moment: number | null;
  tenantId: string | undefined;
  accountId: string | undefined;
}

/** `?moment=<turn_index>` off a search string: a whole number, or null. */
export function momentParam(search: string): number | null {
  const value = new URLSearchParams(search).get('moment');
  if (value === null || !/^\d{1,5}$/.test(value)) return null;
  return Number(value);
}

/** The panel and the transcript's marks for a call page, or undefined when the panel is not shown. */
export function useCallTalkingStyle({ style, outcome, moment, tenantId, accountId }: UseCallTalkingStyleOptions): CallTalkingStyle | undefined {
  // The detail carries `style` only with the flag on; the client flag is read too, so a stale
  // answer read before the flag went off shows no panel either (TS27).
  const enabled = useFeatureFlagEnabled(TALKING_STYLE_FLAG);
  const [selected, setSelected] = useState<TalkingStyleModelFacetKey | null>(null);
  const marks = useMemo(() => {
    const out = new Map<number, TranscriptTurnMark[]>();
    if (!style || style.status !== 'scored') return out;
    for (const m of style.moments) {
      const list = out.get(m.turn_index) ?? [];
      list.push({ key: `${m.facet}-${m.kind}`, kind: m.kind, label: momentTagWords(m.facet, m.kind), onSelect: () => setSelected(m.facet) });
      out.set(m.turn_index, list);
    }
    return out;
  }, [style]);
  if (style === undefined || !enabled) return undefined;
  return {
    marks,
    focusTurn: moment,
    renderPanel: (controls) => (
      <CallStylePanel
        style={style}
        outcome={outcome}
        controls={controls}
        selected={selected}
        onSelect={setSelected}
        tenantId={tenantId}
        accountId={accountId}
      />
    ),
  };
}

type Mark = 'yes' | 'no' | 'na';

function markOf(value: boolean | null): Mark {
  return value === true ? 'yes' : value === false ? 'no' : 'na';
}

const MARK_GLYPH: Readonly<Record<Mark, string>> = { yes: '✓', no: '✕', na: '–' };
const MARK_SPOKEN: Readonly<Record<Mark, string>> = { yes: 'done', no: 'missed', na: 'not applicable' };

export interface CallStylePanelProps {
  style: AgencyCallStyle | null;
  outcome: string | null;
  controls: CallMediaControls;
  selected: TalkingStyleModelFacetKey | null;
  onSelect: (facet: TalkingStyleModelFacetKey | null) => void;
  tenantId: string | undefined;
  accountId: string | undefined;
}

export function CallStylePanel({ style, outcome, controls, selected, onSelect, tenantId, accountId }: CallStylePanelProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const [ref, width] = useChartWidth(320);
  useEffect(() => {
    if (!selected) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-facet="${selected}"]`);
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const header = (
    <h3 className={callStyles.cardTitle}>
      <MessageSquareText size={16} className={callStyles.cardTitleIcon} />
      {PANEL_TITLE}
    </h3>
  );

  if (style === null) {
    return (
      <div className={callStyles.card} data-testid="call-style-panel">
        {header}
        <p className={styles.panelHead}>{NOT_READ_WORDS}</p>
      </div>
    );
  }
  if (style.status !== 'scored' || !style.checklist || !style.measured) {
    return (
      <div className={callStyles.card} data-testid="call-style-panel" data-status={style.status}>
        {header}
        <p className={styles.panelHead} data-testid="call-style-none">
          {style.status === 'scored' ? NOT_READ_WORDS : NO_READING_WORDS[style.status]}
        </p>
      </div>
    );
  }

  const { measured, checklist } = style;
  const momentsOf = (facet: TalkingStyleModelFacetKey): AgencyStyleMoment[] => style.moments.filter((m) => m.facet === facet);
  const go = (m: AgencyStyleMoment) => {
    if (m.start_seconds !== null) controls.seek(m.start_seconds);
    if (style.transcript_kept) controls.showTurn(m.turn_index);
    onSelect(m.facet);
  };
  const split = measured.talk_share !== null ? talkSplit(measured.talk_share, Math.max(120, width)) : null;
  const words = measured.talk_share !== null ? talkSplitWords(measured.talk_share) : null;

  const timeLinks = (facet: TalkingStyleModelFacetKey) =>
    momentsOf(facet).map((m) => {
      const at = atWords(m.start_seconds) ?? `line ${m.turn_index + 1}`;
      return (
        <button key={`${m.turn_index}-${m.kind}`} type="button" className={styles.timeLink} onClick={() => go(m)} data-testid="call-style-time">
          {at}
        </button>
      );
    });

  const feedbackFor = (facet: TalkingStyleModelFacetKey) => {
    const moment = momentsOf(facet)[0];
    if (!moment || !tenantId || !accountId) return null;
    const given = style.my_feedback.find((f) => f.facet === facet && f.turn_index === moment.turn_index)?.verdict ?? null;
    return (
      <StyleFeedback
        callId={style.call_id}
        facet={facet}
        turnIndex={moment.turn_index}
        tenantId={tenantId}
        accountId={accountId}
        given={given}
        label={CHECK_LINES[facet]}
      />
    );
  };

  const line = (facet: TalkingStyleModelFacetKey, mark: Mark, text: string, extra?: string | null) => (
    <li key={facet} className={styles.checkLine} data-facet={facet} data-selected={selected === facet || undefined} data-testid="call-style-line">
      <span className={styles.checkMark} data-mark={mark} aria-hidden="true">
        {MARK_GLYPH[mark]}
      </span>
      <span>
        <span className="sr-only">{`${MARK_SPOKEN[mark]}: `}</span>
        {text}
        {extra ? ` ${extra}` : ''}
      </span>
      {timeLinks(facet)}
      {feedbackFor(facet)}
    </li>
  );

  const openingParts = (Object.keys(OPENING_PARTS) as Array<keyof typeof OPENING_PARTS>).map((key) => {
    const mark = markOf(checklist[key]);
    return (
      <span key={key}>
        <span className={styles.checkMark} data-mark={mark} aria-hidden="true">
          {MARK_GLYPH[mark]}
        </span>
        <span className="sr-only">{`${MARK_SPOKEN[mark]}: `}</span>
        {OPENING_PARTS[key]}
      </span>
    );
  });

  const lines = TALKING_STYLE_MODEL_FACET_KEYS.map((facet) => {
    switch (facet) {
      case 'opening_complete':
        return (
          <li key={facet} className={styles.checkLine} data-facet={facet} data-selected={selected === facet || undefined} data-testid="call-style-line">
            <span className={styles.openingParts}>{openingParts}</span>
            <span className={styles.grey}>in the first 30 seconds</span>
            {timeLinks(facet)}
            {feedbackFor(facet)}
          </li>
        );
      case 'open_question_early':
        return line(facet, markOf(checklist.open_question_early), CHECK_LINES[facet], questionsWords(checklist.open_questions, checklist.closed_questions));
      case 'empathy_shown':
        return checklist.hardship === true
          ? line(facet, markOf(checklist.empathy_shown), CHECK_LINES[facet])
          : line(facet, 'na', CHECK_LINES[facet], NO_DIFFICULTY);
      case 'objections_answered': {
        const raised = checklist.objections_raised ?? 0;
        const mark: Mark = raised === 0 ? 'na' : (checklist.objections_answered ?? 0) >= raised ? 'yes' : 'no';
        return line(facet, mark, objectionsWords(checklist.objections_raised, checklist.objections_answered));
      }
      case 'language_match':
        return line(facet, markOf(checklist.language_match), CHECK_LINES[facet], style.detected_language ? `(${style.detected_language})` : null);
      default:
        return line(facet, markOf(checklist[facet]), CHECK_LINES[facet]);
    }
  });

  const mood = moodWords(style.mood_shift);
  const result = callResultWords(outcome);

  return (
    <div className={callStyles.card} data-testid="call-style-panel" data-status="scored">
      {header}
      <p className={styles.panelHead} data-testid="call-style-read">
        {panelReadWords(style)}
      </p>
      {!style.transcript_kept ? (
        <p className={styles.grey} data-testid="call-style-transcript-gone">
          {TRANSCRIPT_GONE_WORDS}
        </p>
      ) : null}
      {split && words ? (
        <div className={styles.split} ref={ref}>
          <svg width={Math.max(120, width)} height={14} role="img" aria-label={`${words.agent} · ${words.customer} of talk`} data-testid="call-style-split">
            <rect x={0} y={0} width={split.agent} height={14} rx={3} fill="var(--cmp-agent-1)" />
            <rect x={split.agent + split.gap} y={0} width={split.customer} height={14} rx={3} fill="var(--cmp-team)" />
          </svg>
          <div className={styles.splitLegend}>
            <span>{`${words.agent}`}</span>
            <span>{`${words.customer} of talk`}</span>
          </div>
        </div>
      ) : null}
      {measured.timing_ok ? (
        <ul className={styles.measured} data-testid="call-style-measured">
          {measured.longest_stretch_seconds !== null ? (
            <li>
              {measured.longest_stretch_at !== null ? (
                <button type="button" className={styles.timeLink} onClick={() => controls.seek(measured.longest_stretch_at!)}>
                  {longestStretchWords(measured.longest_stretch_seconds, measured.longest_stretch_at)}
                </button>
              ) : (
                longestStretchWords(measured.longest_stretch_seconds, null)
              )}
            </li>
          ) : null}
          {measured.pace_wpm !== null ? <li>{paceWords(measured.pace_wpm)}</li> : null}
          {measured.long_pauses !== null ? <li>{pausesWords(measured.long_pauses)}</li> : null}
        </ul>
      ) : (
        <p className={styles.grey}>{TIMING_UNCLEAR_WORDS}</p>
      )}
      <ul className={styles.checklist} ref={listRef} aria-label="Checklist">
        {lines}
      </ul>
      {mood ? <p className={styles.panelHead}>{mood}</p> : null}
      {result ? (
        <p className={styles.panelHead} data-testid="call-style-result">
          {result}
        </p>
      ) : null}
    </div>
  );
}
