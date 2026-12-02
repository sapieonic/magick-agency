import { useId, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Users } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import {
  STYLE_PLAN_FOCUS_MAX,
  STYLE_PLAN_REVIEW_DEFAULT_DAYS,
  TALKING_STYLE_FACET_KEYS,
  isJudgedStyleFacet,
  type AgencyCoachingPlanDetail,
  type AgencyUpdateCoachingPlanRequest,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { useTenant } from '../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { useCompareRead } from '../../hooks/useCompareRead';
import { useHeldCampaigns } from '../../hooks/useHeldCampaigns';
import { useZoneToday } from '../../hooks/useZoneToday';
import { hasPermission } from '../../utils/permissions';
import { browserZone } from '../../utils/reports/reportWindow';
import { addDaysToDay } from '../../utils/agency/insights/range';
import { coachingErrors, getCoachingPlan, updateCoachingPlan } from '../../api/coaching';
import { usePageCrumbs } from '../../components/layout/PageCrumbs';
import { CapabilityUnavailable } from '../../components/common/CapabilityUnavailable';
import { CompareReadError } from '../../components/agency/compare/CompareReadError';
import { CompareCard } from '../../components/agency/compare/CompareCard';
import { PlanFacetProgress } from '../../components/agency/coaching/CoachingPlanProgress';
import { styleCallPath } from '../../components/agency/coaching/CoachingPointers';
import { COACHING_PLANS_PATH, TALKING_STYLE_FLAG } from '../../utils/coaching/coachingFlag';
import {
  FACET_COPY,
  PLAN,
  PLAN_STATUS_WORDS,
  STATES,
  atWords,
  dayWords,
  planHeaderWords,
  planResultLine,
  planResultRangeWords,
  resultWords,
  whenWords,
} from '../../utils/coaching/copy';
import compareStyles from '../../components/agency/compare/Compare.module.css';
import styles from '../../components/agency/coaching/Coaching.module.css';

/**
 * S5, one plan and its progress (`docs/talking-style.md` §8.8): who and what, one small chart per
 * focus habit by week, the result as context only ("Promises move for many reasons. Judge the plan
 * on the habits."), the calls to go through together, the calls since it started with the focus
 * habits' ✓ and ✕, and the review when it is due. A closed plan keeps its charts.
 */
export default function CoachingPlanPage() {
  const { role, tenantId, accountId } = useTenant();
  const enabled = useFeatureFlagEnabled(TALKING_STYLE_FLAG);
  const { planId } = useParams<{ planId: string }>();
  if (role === undefined) return <LoadingSpinner />;
  if (!enabled) return <CapabilityUnavailable />;
  if (!hasPermission(role, 'agency.supervise')) {
    return <EmptyState icon={<Users size={32} />} title={STATES.supervisorsOnly} description={STATES.supervisorsOnlySub} />;
  }
  if (!tenantId || !accountId || !planId) return <LoadingSpinner />;
  return <CoachingPlanView tenantId={tenantId} accountId={accountId} planId={planId} />;
}

export function CoachingPlanView({ tenantId, accountId, planId, now }: { tenantId: string; accountId: string; planId: string; now?: Date }) {
  const read = useCompareRead(`${tenantId}/${accountId}/${planId}`, (signal) => getCoachingPlan(planId, tenantId, accountId, signal));
  const detail = read.data && read.dataKey === `${tenantId}/${accountId}/${planId}` ? read.data : null;
  const { campaignNamed } = useHeldCampaigns(tenantId, accountId, detail?.plan.campaign_id ?? null);
  const [zone] = useState(browserZone);
  const today = useZoneToday(zone, now);
  const name = detail?.plan.agent_name ?? 'An agent';
  usePageCrumbs(detail ? [{ label: 'Plans', to: COACHING_PLANS_PATH }, { label: name }] : [{ label: 'Plans', to: COACHING_PLANS_PATH }]);

  if (read.status === 'error' && !detail) {
    return <CompareReadError error={read.error} onRetry={read.retry} fallback="The plan couldn’t be loaded." errors={coachingErrors} />;
  }
  if (!detail) return <LoadingSpinner />;
  const { plan, progress, recent_calls: recent } = detail;
  const campaign = campaignNamed(plan.campaign_id);
  const result = resultWords(plan.baseline.result);
  const weeks = progress.weeks;
  const lastWeek = [...weeks].reverse().find((w) => w.offset > 0 && w.conversion.value !== null) ?? null;
  const isPromises = plan.baseline.result.kind === 'builtin' && plan.baseline.result.key === 'promises_rate';
  const due = plan.status === 'active' && plan.review_on <= today;

  return (
    <div className={compareStyles.page}>
      <PageHeader
        title={name}
        subtitle={[campaign?.name ?? null, planHeaderWords(plan.created_at, plan.created_by.name, plan.review_on, zone)].filter(Boolean).join(' · ')}
        actions={<span className={styles.statusChip} data-tone={due ? 'due' : undefined}>{due ? 'Review due' : PLAN_STATUS_WORDS[plan.status]}</span>}
      />
      {plan.note ? (
        <blockquote className={compareStyles.note} data-testid="coaching-plan-note-shown">
          {plan.note}
        </blockquote>
      ) : null}
      {plan.status !== 'active' ? <p className={compareStyles.hint}>{PLAN.frozen}</p> : null}

      <div className={styles.progressGrid}>
        {plan.focus_facets.map((facet) => (
          <PlanFacetProgress key={facet} plan={plan} facet={facet} weeks={weeks} />
        ))}
      </div>

      <CompareCard title={result.plural.charAt(0).toUpperCase() + result.plural.slice(1)}>
        <p className={compareStyles.emptyNote} data-testid="coaching-plan-result">
          {planResultLine(weeks.map((w) => ({ offset: w.offset, value: w.conversion.value })))}
          {lastWeek ? ` · ${planResultRangeWords(lastWeek.conversion.interval) ?? ''}` : ''}
        </p>
        <p className={compareStyles.hint}>{isPromises ? PLAN.promisesCaption : PLAN.resultsCaption}</p>
      </CompareCard>

      {plan.evidence.length > 0 ? (
        <CompareCard title={PLAN.goThrough}>
          <ul className={styles.also}>
            {plan.evidence.map((e) => {
              const words = [FACET_COPY[e.facet].name, e.kind === 'missed' ? 'missed' : 'done', atWords(e.start_seconds)].filter(Boolean).join(' · ');
              // A dialler call's page is keyed by its attempt, a soft-phone call's by its manual call. A
              // call kept on a plan saved before that id was recorded has none: said, not linked.
              const path = styleCallPath(e, plan.campaign_id, e.turn_index);
              return (
                <li key={`${e.call_id}-${e.facet}`}>
                  {path ? <Link to={path}>{words}</Link> : words}
                </li>
              );
            })}
          </ul>
        </CompareCard>
      ) : null}

      <CompareCard title={PLAN.recentCalls}>
        {recent.length === 0 ? <p className={compareStyles.hint}>{PLAN.noRecentCalls}</p> : null}
        {recent.length > 0 ? (
          <div className={compareStyles.tableWrap}>
            <table className={styles.planTable} data-testid="coaching-plan-calls">
              <thead>
                <tr>
                  <th scope="col">Call</th>
                  <th scope="col">Outcome</th>
                  {plan.focus_facets.map((f) => (
                    <th key={f} scope="col">
                      {FACET_COPY[f].name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {recent.map((c) => {
                  const path = styleCallPath(c, plan.campaign_id);
                  return (
                    <tr key={c.call_id}>
                      <th scope="row">
                        {path ? <Link to={path}>{whenWords(c.started_at)}</Link> : whenWords(c.started_at)}
                      </th>
                      <td>{c.outcome_label ?? (c.converted ? result.single : result.missed)}</td>
                      {plan.focus_facets.map((f) => {
                        const v = c.facets[f];
                        return (
                          <td key={f}>
                            <span aria-hidden="true">{v === true ? '✓' : v === false ? '✕' : '–'}</span>
                            <span className="sr-only">{v === true ? 'done' : v === false ? 'missed' : 'not applicable'}</span>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </CompareCard>

      {plan.status === 'active' ? (
        <PlanReview detail={detail} today={today} tenantId={tenantId} accountId={accountId} due={due} onSaved={read.retry} />
      ) : null}
    </div>
  );
}

type Decision = 'keep_going' | 'complete' | 'change_focus';

/** The review (§8.8): keep going for 2 more weeks, mark as completed, or change focus; a note; Save review. And Cancel the plan. */
function PlanReview({
  detail,
  today,
  tenantId,
  accountId,
  due,
  onSaved,
}: {
  detail: AgencyCoachingPlanDetail;
  today: string;
  tenantId: string;
  accountId: string;
  due: boolean;
  onSaved: () => void;
}) {
  const { plan } = detail;
  const [decision, setDecision] = useState<Decision>('keep_going');
  const [note, setNote] = useState('');
  const [focus, setFocus] = useState<TalkingStyleFacetKey[]>(plan.focus_facets);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const nextReview = addDaysToDay(today, STYLE_PLAN_REVIEW_DEFAULT_DAYS);
  const judged = TALKING_STYLE_FACET_KEYS.filter((f) => isJudgedStyleFacet(f));

  const send = async (patch: AgencyUpdateCoachingPlanRequest) => {
    setBusy(true);
    setError(null);
    try {
      await updateCoachingPlan(plan.id, patch, tenantId, accountId);
      onSaved();
    } catch (err) {
      setError(coachingErrors.message(err, 'The review couldn’t be saved.'));
    } finally {
      setBusy(false);
    }
  };
  const reviewNote = note.trim() || null;
  const submit = () => {
    if (decision === 'keep_going') return send({ action: 'review', decision, review_on: nextReview, review_note: reviewNote });
    if (decision === 'complete') return send({ action: 'review', decision, review_note: reviewNote });
    // The form has no aim inputs: the aims of the habits kept in focus go with them (the server keeps
    // them too when none are sent); a habit taken off takes its aim with it.
    const aims = plan.aims.filter((a) => focus.includes(a.facet));
    return send({ action: 'review', decision, focus_facets: focus, aims, review_on: nextReview, review_note: reviewNote });
  };
  const canSave = !busy && (decision !== 'change_focus' || (focus.length > 0 && focus.length <= STYLE_PLAN_FOCUS_MAX));

  return (
    <CompareCard title={PLAN.review} sub={due ? `Due ${dayWords(plan.review_on)}` : `On ${dayWords(plan.review_on)}`}>
      {error ? (
        <p className={styles.fieldError} role="alert">
          {error}
        </p>
      ) : null}
      <form
        className={styles.fieldset}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) void submit();
        }}
        data-testid="coaching-plan-review"
      >
        <div className={styles.radios} role="radiogroup" aria-label={PLAN.review}>
          {(
            [
              ['keep_going', PLAN.keepGoing],
              ['complete', PLAN.complete],
              ['change_focus', PLAN.changeFocus],
            ] as const
          ).map(([value, label]) => (
            <label key={value}>
              <input type="radio" name={`${ids}-decision`} checked={decision === value} onChange={() => setDecision(value)} />
              {label}
            </label>
          ))}
        </div>
        {decision === 'change_focus' ? (
          <fieldset className={styles.fieldset}>
            <legend>{PLAN.focus}</legend>
            {judged.map((f) => {
              const on = focus.includes(f);
              return (
                <label key={f} className={styles.toggle}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!on && focus.length >= STYLE_PLAN_FOCUS_MAX}
                    onChange={() => setFocus((prev) => (on ? prev.filter((x) => x !== f) : [...prev, f]))}
                  />
                  {FACET_COPY[f].name}
                </label>
              );
            })}
          </fieldset>
        ) : null}
        <div className={compareStyles.field}>
          <label className={compareStyles.fieldLabel} htmlFor={`${ids}-note`}>
            {PLAN.reviewNote}
          </label>
          <textarea id={`${ids}-note`} className={styles.textarea} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <div className={styles.pickFoot}>
          <button type="submit" className="btn-primary" disabled={!canSave}>
            {PLAN.saveReview}
          </button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void send({ action: 'cancel', review_note: reviewNote })}>
            {PLAN.cancelPlan}
          </button>
        </div>
      </form>
    </CompareCard>
  );
}
