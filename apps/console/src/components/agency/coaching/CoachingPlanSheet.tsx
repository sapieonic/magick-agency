import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  STYLE_PLAN_EVIDENCE_MAX,
  STYLE_PLAN_FOCUS_MAX,
  STYLE_PLAN_NOTE_MAX,
  STYLE_PLAN_REVIEW_DEFAULT_DAYS,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  isJudgedStyleFacet,
  type AgencyCoachingPlan,
  type AgencyCoachingPlanAim,
  type AgencyCoachingPlanEvidenceInput,
  type AgencyCoachingResponse,
  type AgencyCoachingResultRef,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { createCoachingPlan, coachingErrors } from '../../../api/coaching';
import { errorBody, errorCode } from '../../../utils/agencyErrors';
import { addDaysToDay } from '../../../utils/agency/insights/range';
import { coachingPlanPath } from '../../../utils/coaching/coachingFlag';
import { STYLE_POINTERS, isPointerFacet } from '../../../utils/coaching/pointers';
import { FACET_COPY, PLAN, answerResultWords, evidenceLineWords, facetValueWords, firstName } from '../../../utils/coaching/copy';
import { CoachingSheet } from './CoachingSheet';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * S4, start a coaching plan (`docs/talking-style.md` §8.7, TS28, D11): a side sheet from the
 * Coaching page for one of the two agents. Focus (up to three, pre-ticked with that agent's
 * pointers, "Also worth a look" unticked), an optional aim per ticked habit, the review date (14
 * days on by default), a note of at most 500 characters and the calls to go through together (the
 * pointers' evidence, ticked). No share section: plans are the supervisor's in this release (D1).
 *
 * The server records the figures at the start and what was on screen from its own read (CP4); the
 * sheet sends only the choices.
 */
export interface CoachingPlanSheetProps {
  response: AgencyCoachingResponse;
  /** Which of the two the plan is for (0 or 1). */
  agentIndex: number;
  names: readonly [string, string];
  campaignId: string;
  campaignName: string | null;
  result: AgencyCoachingResultRef;
  from: string;
  to: string;
  timezone: string;
  /** Today in `timezone`: the earliest review date, and where the default is counted from. */
  today: string;
  tenantId: string;
  accountId: string;
  onClose: () => void;
  onSaved: (plan: AgencyCoachingPlan) => void;
}

interface FocusOption {
  facet: TalkingStyleFacetKey;
  title: string;
  ticked: boolean;
}

/** The habits the sheet offers: the agent's pointers (ticked), their Also worth a look, then any other judged habit they are behind the team on. */
export function planFocusOptions(response: AgencyCoachingResponse, agentId: string): FocusOption[] {
  const title = (f: TalkingStyleFacetKey) => (isPointerFacet(f) ? STYLE_POINTERS[f].title : FACET_COPY[f].name);
  const seen = new Set<TalkingStyleFacetKey>();
  const out: FocusOption[] = [];
  const add = (facet: TalkingStyleFacetKey, ticked: boolean) => {
    if (seen.has(facet) || !isJudgedStyleFacet(facet, response.demoted)) return;
    seen.add(facet);
    out.push({ facet, title: title(facet), ticked });
  };
  for (const p of [...response.pointers].sort((a, b) => a.rank - b.rank)) if (p.agent_user_id === agentId) add(p.facet, out.filter((o) => o.ticked).length < STYLE_PLAN_FOCUS_MAX);
  for (const a of response.also) if (a.agent_user_id === agentId) add(a.facet, false);
  for (const f of response.findings) if (f.agent_user_id === agentId && f.code === 'behind_team') add(f.facet, false);
  if (out.length === 0) for (const f of TALKING_STYLE_FACET_KEYS) add(f, false);
  return out;
}

export function CoachingPlanSheet(props: CoachingPlanSheetProps) {
  const { response, agentIndex, names, campaignId, campaignName, result, from, to, timezone, today, tenantId, accountId, onClose, onSaved } = props;
  const agent = response.agents[agentIndex === 1 ? 1 : 0];
  const other = response.agents[agentIndex === 1 ? 0 : 1];
  const name = names[agentIndex === 1 ? 1 : 0];
  const first = firstName(name);
  const options = planFocusOptions(response, agent.agent_user_id);
  const [focus, setFocus] = useState<TalkingStyleFacetKey[]>(() => options.filter((o) => o.ticked).map((o) => o.facet));
  const [aims, setAims] = useState<Partial<Record<TalkingStyleFacetKey, string>>>({});
  const [reviewOn, setReviewOn] = useState(() => addDaysToDay(today, STYLE_PLAN_REVIEW_DEFAULT_DAYS));
  const [note, setNote] = useState('');
  // The call's kind and dialler attempt are not sent: the server writes both from its own store.
  const evidence: AgencyCoachingPlanEvidenceInput[] = response.pointers
    .filter((p) => p.agent_user_id === agent.agent_user_id)
    .flatMap((p) =>
      p.evidence.map((e) => ({ call_id: e.call_id, facet: p.facet, turn_index: e.moment.turn_index, start_seconds: e.moment.start_seconds, kind: e.moment.kind })),
    )
    .slice(0, STYLE_PLAN_EVIDENCE_MAX);
  const evidenceCalls = response.pointers.flatMap((p) => (p.agent_user_id === agent.agent_user_id ? p.evidence : []));
  const [calls, setCalls] = useState<ReadonlySet<string>>(() => new Set(evidence.map((e) => `${e.call_id}:${e.facet}`)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; planId: string | null } | null>(null);
  const ids = useId();
  const resultWords = answerResultWords(response.result);

  const trimmed = note.trim();
  const over = trimmed.length - STYLE_PLAN_NOTE_MAX;
  const full = focus.length >= STYLE_PLAN_FOCUS_MAX;
  const reviewOk = /^\d{4}-\d{2}-\d{2}$/.test(reviewOn) && reviewOn >= today;
  const aimList: AgencyCoachingPlanAim[] = focus.flatMap((facet) => {
    const raw = aims[facet]?.trim();
    if (!raw) return [];
    const n = Number(raw);
    if (!Number.isFinite(n)) return [];
    return [{ facet, target: TALKING_STYLE_FACETS[facet].unit === 'share' ? n / 100 : n }];
  });
  const aimBad = focus.some((facet) => {
    const raw = aims[facet]?.trim();
    if (!raw) return false;
    const n = Number(raw);
    return !Number.isFinite(n) || n < 0 || (TALKING_STYLE_FACETS[facet].unit === 'share' && n > 100);
  });
  const canSave = focus.length > 0 && focus.length <= STYLE_PLAN_FOCUS_MAX && over <= 0 && reviewOk && !aimBad && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const plan = await createCoachingPlan(
        {
          campaign_id: campaignId,
          agent_user_id: agent.agent_user_id,
          compared_with_agent_id: other.agent_user_id,
          result,
          from,
          to,
          timezone,
          focus_facets: focus,
          aims: aimList,
          review_on: reviewOn,
          note: trimmed || null,
          evidence: evidence.filter((e) => calls.has(`${e.call_id}:${e.facet}`)),
        },
        tenantId,
        accountId,
      );
      onSaved(plan);
    } catch (err) {
      const planId = errorCode(err) === 'coaching_plan_exists' ? ((errorBody(err) as { plan_id?: unknown } | null)?.plan_id ?? null) : null;
      setError({ text: coachingErrors.message(err, 'The plan couldn’t be saved.'), planId: typeof planId === 'string' ? planId : null });
    } finally {
      setBusy(false);
    }
  };

  return (
    <CoachingSheet
      title={PLAN.sheetTitle(name)}
      sub={campaignName ?? undefined}
      onClose={onClose}
      testId="coaching-plan-sheet"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            {PLAN.cancel}
          </button>
          <button type="button" className="btn-primary" disabled={!canSave} onClick={() => void save()} data-testid="coaching-plan-save">
            {busy ? PLAN.saving : PLAN.save}
          </button>
        </>
      }
    >
      {error ? (
        <div className={`${compareStyles.note} ${compareStyles.errorBox}`} role="alert" data-testid="coaching-plan-error">
          <p className={compareStyles.emptyNote}>{error.text}</p>
          {error.planId ? (
            <Link className={compareStyles.action} to={coachingPlanPath(error.planId)}>
              {PLAN.openExisting}
            </Link>
          ) : null}
        </div>
      ) : null}
      <fieldset className={styles.fieldset}>
        <legend>{PLAN.focus}</legend>
        {options.map((o) => {
          const on = focus.includes(o.facet);
          const value = agent.facets[o.facet];
          const team = response.cohort.per_facet[o.facet];
          const aimId = `${ids}-aim-${o.facet}`;
          return (
            <div key={o.facet} className={styles.focusOption} data-testid="coaching-plan-focus">
              <label>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && full}
                  onChange={() => setFocus((prev) => (on ? prev.filter((f) => f !== o.facet) : [...prev, o.facet]))}
                />
                <span>
                  {o.title}
                  <small>{` · now ${facetValueWords(o.facet, value.value)} · team ${facetValueWords(o.facet, team.median)}`}</small>
                </span>
              </label>
              {on ? (
                <div className={styles.aimRow}>
                  <label htmlFor={aimId}>{`${PLAN.aim}: ${PLAN.aimReach}`}</label>
                  <input
                    id={aimId}
                    type="number"
                    min={0}
                    max={TALKING_STYLE_FACETS[o.facet].unit === 'share' ? 100 : undefined}
                    step={1}
                    inputMode="numeric"
                    value={aims[o.facet] ?? ''}
                    onChange={(e) => setAims((prev) => ({ ...prev, [o.facet]: e.target.value }))}
                    aria-describedby={`${aimId}-help`}
                  />
                  <span aria-hidden="true">{TALKING_STYLE_FACETS[o.facet].unit === 'share' ? '%' : 's'}</span>
                </div>
              ) : null}
              {on ? (
                <small id={`${aimId}-help`} className={styles.fieldHelp}>
                  {PLAN.aimHelp(first, facetValueWords(o.facet, team.median))}
                </small>
              ) : null}
            </div>
          );
        })}
        {focus.length === 0 ? <p className={styles.fieldError}>{PLAN.focusNone}</p> : null}
        {full ? <p className={styles.fieldHelp} aria-live="polite">{PLAN.focusMax}</p> : null}
      </fieldset>

      <div className={compareStyles.field}>
        <label className={compareStyles.fieldLabel} htmlFor={`${ids}-review`}>
          {PLAN.reviewOn}
        </label>
        <input id={`${ids}-review`} type="date" value={reviewOn} min={today} onChange={(e) => setReviewOn(e.target.value)} data-testid="coaching-plan-review" />
      </div>

      <div className={compareStyles.field}>
        <label className={compareStyles.fieldLabel} htmlFor={`${ids}-note`}>
          {PLAN.note(first)}
        </label>
        <textarea
          id={`${ids}-note`}
          className={styles.textarea}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          aria-describedby={`${ids}-note-count`}
          aria-invalid={over > 0 || undefined}
          data-testid="coaching-plan-note"
        />
        <small id={`${ids}-note-count`} className={over > 0 ? styles.fieldError : styles.fieldHelp} aria-live="polite" data-testid="coaching-plan-note-count">
          {over > 0 ? PLAN.noteOver(over) : PLAN.noteLeft(STYLE_PLAN_NOTE_MAX - trimmed.length)}
        </small>
      </div>

      {evidence.length > 0 ? (
        <fieldset className={styles.fieldset}>
          <legend>{PLAN.calls}</legend>
          <small className={styles.fieldHelp}>{PLAN.callsHint}</small>
          {evidence.map((e) => {
            const key = `${e.call_id}:${e.facet}`;
            const call = evidenceCalls.find((c) => c.call_id === e.call_id);
            return (
              <label key={key} className={styles.toggle}>
                <input
                  type="checkbox"
                  checked={calls.has(key)}
                  onChange={() =>
                    setCalls((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                />
                {`${FACET_COPY[e.facet].name} · ${call ? evidenceLineWords(call, resultWords) : e.call_id}`}
              </label>
            );
          })}
        </fieldset>
      ) : null}
    </CoachingSheet>
  );
}
