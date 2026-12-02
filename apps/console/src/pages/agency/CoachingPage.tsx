import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeftRight, MicOff, Users } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import {
  STYLE_MIN_SCORED_CALLS,
  type AgencyCoachingQuery,
  type AgencyCoachingResponse,
} from '@magick-agency/contracts/api/agency/coaching';
import { useTenant } from '../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { COMPARE_SETTLE_MS, useCompareRead, useSettledKey } from '../../hooks/useCompareRead';
import { useHeldCampaigns } from '../../hooks/useHeldCampaigns';
import { useZoneToday } from '../../hooks/useZoneToday';
import { hasPermission } from '../../utils/permissions';
import { pickerCampaignName } from '../../utils/agencyCampaignArchive';
import { defaultRosterCampaign } from '../../utils/agencyAgentRoster';
import { browserZone } from '../../utils/reports/reportWindow';
import { coachingErrors, getCoachingOptions, listCoachingPlans, queryCoaching } from '../../api/coaching';
import { errorCode } from '../../utils/agencyErrors';
import { CapabilityUnavailable } from '../../components/common/CapabilityUnavailable';
import { COMPARE_PATH } from '../../utils/agency/compare/compareFlag';
import { compareStateToParams, keepAgents, pickedAgents, toggleAgent, windowDates, windowError, type CompareWindowPreset } from '../../utils/agency/compare/compareUrl';
import { COACHING_PLANS_PATH, TALKING_STYLE_FLAG, coachingPlanPath } from '../../utils/coaching/coachingFlag';
import {
  EMPTY_COACHING_SLOTS,
  coachingStateFromParams,
  coachingStateToParams,
  longerCoachingWindow,
  swapSlots,
  type CoachingUrlState,
} from '../../utils/coaching/coachingUrl';
import {
  FOOTNOTE,
  INBOUND_NOTE,
  NOT_STARTED_WORDS,
  STATES,
  agentLabel,
  asOfWords,
  cappedWords,
  firstDaysWords,
  instantDay,
  mixDiffersWords,
  olderChecklistWords,
  planButtonWords,
  progressWords,
  windowWords,
} from '../../utils/coaching/copy';
import { CompareAgentChips, cohortAgentName } from '../../components/agency/compare/CompareAgentChips';
import { CompareCard } from '../../components/agency/compare/CompareCard';
import { CompareFilters } from '../../components/agency/compare/CompareFilters';
import { CompareReadError } from '../../components/agency/compare/CompareReadError';
import { CoachingResultPicker } from '../../components/agency/coaching/CoachingResultPicker';
import { CoachingHeadline } from '../../components/agency/coaching/CoachingHeadline';
import { CoachingAlike } from '../../components/agency/coaching/CoachingAlike';
import { CoachingFacetChart } from '../../components/agency/coaching/CoachingFacetChart';
import { CoachingPointers } from '../../components/agency/coaching/CoachingPointers';
import { CoachingPlanSheet } from '../../components/agency/coaching/CoachingPlanSheet';
import compareStyles from '../../components/agency/compare/Compare.module.css';
import styles from '../../components/agency/coaching/Coaching.module.css';

/**
 * Coaching (`docs/talking-style.md` §8.3–§8.5): Reports' tab where a supervisor puts exactly two
 * agents of one campaign side by side on a result they choose, and is told who is weaker when
 * chance and call mix cannot explain it, how each talks on calls, and what to work on. Supervisors
 * only (`agency.supervise`, D1), behind `agency_talking_style_enabled` (TS4); the route's
 * `RequireFlag` already gates it and the flag is read again here so the page fails closed when
 * mounted without its route.
 *
 * Everything the page shows is in its URL (`coachingUrl.ts`). It reuses Compare agents' filters,
 * chips, cards, read hook and read error; every verdict, finding, link and pointer is the server's.
 */
export default function CoachingPage() {
  const { role, tenantId, accountId, activeTenant } = useTenant();
  const enabled = useFeatureFlagEnabled(TALKING_STYLE_FLAG);

  if (role === undefined) return <LoadingSpinner />;
  if (!enabled) return <CapabilityUnavailable />;
  if (!hasPermission(role, 'agency.supervise')) {
    return <EmptyState icon={<Users size={32} />} title={STATES.supervisorsOnly} description={STATES.supervisorsOnlySub} />;
  }
  if (!tenantId || !accountId) return <LoadingSpinner />;
  return <CoachingView tenantId={tenantId} accountId={accountId} company={activeTenant?.name ?? null} />;
}

export interface CoachingViewProps {
  tenantId: string;
  accountId: string;
  /** The organisation's name, for the example lines. */
  company: string | null;
  /** Injectable for tests: the clock "today" is read from. */
  now?: Date;
  /** Injectable for tests: how long the picks must stay still before the query is asked. */
  settleMs?: number;
}

export function CoachingView({ tenantId, accountId, company, now, settleMs = COMPARE_SETTLE_MS }: CoachingViewProps) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => coachingStateFromParams(params), [params]);
  const update = useCallback(
    (patch: Partial<CoachingUrlState>) =>
      setParams((prev) => coachingStateToParams({ ...coachingStateFromParams(prev), ...patch }), { replace: true }),
    [setParams],
  );
  const [zone] = useState(browserZone);
  const today = useZoneToday(zone, now);
  const [planFor, setPlanFor] = useState<number | null>(null);

  // ── Campaigns ──
  const { campaigns, failed: campaignsFailed, campaign, heldArchived } = useHeldCampaigns(tenantId, accountId, state.campaignId);
  useEffect(() => {
    if (state.campaignId || !campaigns || campaigns.length === 0) return;
    const first = defaultRosterCampaign(campaigns);
    if (first) update({ campaignId: first });
  }, [state.campaignId, campaigns, update]);

  // ── The window ──
  const dates = windowDates(state, today);
  const dateError = windowError(dates, today);
  const window = dateError === null ? dates : null;

  // ── Options: the cohort with its coverage, the outcome codes, recording and analysis ──
  const optionsQuery = state.campaignId && window ? { campaign_id: state.campaignId, from: window.from, to: window.to, timezone: zone } : null;
  const optionsKey = optionsQuery ? JSON.stringify(optionsQuery) : null;
  const options = useCompareRead(optionsKey, (signal) => getCoachingOptions(optionsQuery!, tenantId, accountId, signal));
  const readyOpts = options.data && options.dataKey === optionsKey ? options.data : null;
  const optionsPending = optionsKey !== null && options.doneKey !== optionsKey;
  const opts = readyOpts ?? (optionsPending && options.data && options.data.campaign_id === state.campaignId ? options.data : null);
  const optionsFailed = options.status === 'error' && options.doneKey === optionsKey;

  // ── The campaign's active plans, for "Plans (n)" ──
  const plansKey = state.campaignId ? `${tenantId}/${accountId}/${state.campaignId}` : null;
  const plans = useCompareRead(plansKey, (signal) => listCoachingPlans({ campaign_id: state.campaignId!, status: 'active', timezone: zone }, tenantId, accountId, signal));
  const planCount = plans.dataKey === plansKey && plans.data ? plans.data.plans.length : null;

  // ── Agents: the URL's picks that are in this window's cohort ──
  const cohortIds = useMemo(() => new Set((opts?.agents ?? []).map((a) => a.agent_user_id)), [opts]);
  const readyIds = useMemo(() => new Set((readyOpts?.agents ?? []).map((a) => a.agent_user_id)), [readyOpts]);
  const picked = pickedAgents(state.slots);
  const inCohort = readyOpts ? picked.filter((id) => readyIds.has(id)) : [];
  const bothPicked = state.slots.length === 2 && state.slots.every((s) => s !== null && readyIds.has(s));

  // ── The comparison: two agents, a result (D4), the current window's options; once the picks settle ──
  const query: AgencyCoachingQuery | null =
    readyOpts && window && state.result && bothPicked && readyOpts.analysis_on && readyOpts.records_calls
      ? {
          campaign_id: readyOpts.campaign_id,
          agent_ids: [state.slots[0]!, state.slots[1]!],
          result: state.result,
          from: window.from,
          to: window.to,
          timezone: zone,
        }
      : null;
  const queryKey = query ? JSON.stringify(query) : null;
  const askedKey = useSettledKey(queryKey, settleMs, optionsPending);
  const result = useCompareRead(
    askedKey,
    (signal) => queryCoaching(JSON.parse(askedKey!) as AgencyCoachingQuery, tenantId, accountId, signal),
    optionsPending || askedKey !== queryKey,
  );
  const response: AgencyCoachingResponse | null =
    result.data && result.data.campaign_id === state.campaignId && query !== null ? result.data : null;
  const queryFailed = askedKey !== null && result.status === 'error';
  const analysisRefused = queryFailed && errorCode(result.error) === 'coaching_analysis_off';
  // The answer on screen was read for other choices and the next read failed: kept, marked as the last figures that loaded.
  const stale = response !== null && (optionsFailed || queryFailed) && result.dataKey !== queryKey;
  const updating = !stale && (optionsPending || result.status === 'loading' || (queryKey !== null && askedKey !== queryKey));

  const nameOf = useCallback(
    (id: string) => {
      const agent = opts?.agents.find((a) => a.agent_user_id === id);
      return agent ? cohortAgentName(agent) : 'An agent';
    },
    [opts],
  );
  const names: readonly [string, string] | null = response
    ? [agentLabel(response.agents[0], nameOf(response.agents[0].agent_user_id)), agentLabel(response.agents[1], nameOf(response.agents[1].agent_user_id))]
    : null;

  // ── Changes ──
  const setCampaign = (campaignId: string) => update({ campaignId, slots: [...EMPTY_COACHING_SLOTS], result: null });
  const setWindow = (preset: CompareWindowPreset) =>
    update(preset === 'custom' ? { window: preset, from: dates?.from ?? today, to: dates?.to ?? today } : { window: preset, from: null, to: null });
  const longer = window ? longerCoachingWindow(state, today) : null;
  const checkLonger = longer ? () => update(longer) : undefined;
  const compareLink =
    response && state.campaignId
      ? `${COMPARE_PATH}?${compareStateToParams({
          campaignId: state.campaignId,
          window: state.window,
          from: state.from,
          to: state.to,
          slots: [state.slots[0] ?? null, state.slots[1] ?? null, null],
          lens: null,
          metrics: null,
          trend: undefined,
          viewId: null,
        }).toString()}`
      : null;

  const pickHint = (count: number) => (count === 0 ? STATES.pickNone : count === 1 ? STATES.pickSecond : STATES.pickFull);
  const codes = opts?.outcome_codes ?? [];
  const resultChosen = state.result !== null;
  // A result the URL holds that this campaign cannot show (promises on a catalog with none) is said by the server's refusal.
  const noPromises = opts && !opts.records_promises && state.result?.kind === 'builtin' && state.result.key === 'promises_rate';

  const analysisOff = (readyOpts !== null && !readyOpts.analysis_on) || analysisRefused;
  const notRecorded = readyOpts !== null && readyOpts.analysis_on && !readyOpts.records_calls;
  const pickedAgentsRows = (opts?.agents ?? []).filter((a) => picked.includes(a.agent_user_id));
  const cohortScored = (opts?.agents ?? []).reduce((s, a) => s + a.scored, 0);
  const firstDays =
    readyOpts && window && readyOpts.analysis_on && readyOpts.records_calls && pickedAgentsRows.some((a) => a.scored < STYLE_MIN_SCORED_CALLS)
      ? readyOpts.style_started_at === null
        ? 'never'
        : instantDay(readyOpts.style_started_at, zone) >= window.from
          ? 'started'
          : null
      : null;

  const coverageApart = response ? response.agents.some((a) => Object.values(a.facets).some((v) => v.withheld === 'coverage_apart')) : false;
  const weakerIndex = response?.verdict.code === 'clear' ? response.agents.findIndex((a) => a.agent_user_id === response.verdict.weaker_agent_id) : -1;
  const coverage = response?.cohort.coverage;

  return (
    <div className={compareStyles.page}>
      <PageHeader title={STATES.pageTitle} subtitle={STATES.pageSub} />

      <CompareFilters
        campaigns={campaigns}
        campaignId={state.campaignId}
        heldName={heldArchived ? pickerCampaignName(heldArchived) : (opts?.campaign_name ?? 'This campaign')}
        onCampaign={setCampaign}
        when={state.window}
        from={state.from}
        to={state.to}
        today={today}
        onWindow={setWindow}
        onDates={(patch) => update(patch)}
        dateError={dateError}
        shape={null}
        onLens={() => undefined}
        pickerOpen={false}
        pickerId="coaching-no-picker"
        onTogglePicker={() => undefined}
        extra={
          <>
            {opts ? (
              <CoachingResultPicker
                value={state.result}
                recordsPromises={opts.records_promises}
                codes={codes}
                onChange={(ref) => update({ result: ref })}
                prompt={!resultChosen && bothPicked}
              />
            ) : null}
            <span className={styles.filterEnd}>
              <Link className={styles.quietLink} to={COACHING_PLANS_PATH} data-testid="coaching-plans-link">
                {STATES.plansLink(planCount)}
              </Link>
            </span>
          </>
        }
      />

      {campaigns !== null && campaigns.length === 0 ? (
        <EmptyState
          icon={<Users size={32} />}
          title={campaignsFailed ? 'The campaigns couldn’t be loaded' : STATES.noCampaigns}
          description={campaignsFailed ? 'Refresh the page to try again.' : STATES.noCampaignsSub}
        />
      ) : null}

      {optionsFailed ? <CompareReadError error={options.error} onRetry={options.retry} fallback={STATES.optionsFailed} errors={coachingErrors} /> : null}
      {options.status === 'loading' && !opts ? <LoadingSpinner /> : null}

      {analysisOff ? (
        <section className={compareStyles.card} data-testid="coaching-analysis-off">
          <h2 className={compareStyles.cardTitle}>{STATES.analysisOffTitle}</h2>
          <p className={compareStyles.emptyNote}>{STATES.analysisOff}</p>
        </section>
      ) : null}

      {notRecorded ? (
        <section className={compareStyles.card} data-testid="coaching-not-recorded">
          <h2 className={compareStyles.cardTitle}>
            <MicOff size={16} aria-hidden="true" /> {STATES.notRecordedTitle}
          </h2>
          <p className={compareStyles.emptyNote}>{STATES.notRecorded}</p>
          <Link className={compareStyles.action} to={`/agency/campaigns/${encodeURIComponent(readyOpts!.campaign_id)}/settings#recording`}>
            {STATES.openSettings}
          </Link>
        </section>
      ) : null}

      {opts && !analysisOff && !notRecorded ? (
        <CompareCard title={STATES.pickTitle} sub={`${opts.agents.length} took calls on ${opts.campaign_name} in this window`} headClassName={compareStyles.pickHead}>
          <CompareAgentChips
            agents={opts.agents.map((a) => ({ agent_user_id: a.agent_user_id, name: a.name, calls: a.conversations, reportable: a.reportable, active: a.active }))}
            slots={state.slots}
            max={2}
            hint={pickHint}
            onToggle={(id) => update({ slots: toggleAgent(keepAgents(state.slots, cohortIds), id) })}
          />
          {picked.length === 2 ? (
            <div className={styles.pickFoot}>
              <button type="button" className={compareStyles.linkButton} onClick={() => update({ slots: swapSlots(state.slots) })} data-testid="coaching-swap">
                <ArrowLeftRight size={13} aria-hidden="true" /> {STATES.swap}
              </button>
            </div>
          ) : null}
          {readyOpts && picked.length > inCohort.length ? (
            <p className={compareStyles.note} role="status">
              {picked.length - inCohort.length === 1
                ? 'One picked agent didn’t take calls on this campaign in this window, so they are left out.'
                : 'The picked agents didn’t take calls on this campaign in this window, so they are left out.'}
            </p>
          ) : null}
        </CompareCard>
      ) : null}

      {firstDays && !analysisOff ? (
        <section className={compareStyles.card} data-testid="coaching-first-days">
          <p className={compareStyles.emptyNote}>{firstDays === 'never' ? NOT_STARTED_WORDS : firstDaysWords(readyOpts!.style_started_at!, cohortScored, zone)}</p>
          <div className={styles.progressRows}>
            {pickedAgentsRows.map((a) => (
              <div key={a.agent_user_id} className={styles.progressRow}>
                <span>{cohortAgentName(a)}</span>
                <progress className={styles.bar} max={STYLE_MIN_SCORED_CALLS} value={Math.min(a.scored, STYLE_MIN_SCORED_CALLS)} aria-label={`${cohortAgentName(a)}: ${progressWords(a.scored)} analysed calls`} />
                <span>{progressWords(a.scored)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {opts && !analysisOff && !notRecorded && bothPicked && !resultChosen ? (
        <section className={compareStyles.card} data-testid="coaching-choose-result">
          <h2 className={compareStyles.cardTitle}>{STATES.chooseResult}</h2>
          <p className={compareStyles.hint}>{STATES.chooseResultSub}</p>
          <ul className={styles.agentRows}>
            {pickedAgentsRows.map((a) => (
              <li key={a.agent_user_id} className={styles.agentRow}>
                <span className={styles.agentName}>{cohortAgentName(a)}</span>
                <span>{`${a.scored} of ${a.conversations} conversations analysed for talking style`}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {noPromises ? (
        <p className={compareStyles.note} role="status">
          This campaign records no promises. Choose Success or an outcome set.
        </p>
      ) : null}

      {queryFailed && !analysisRefused ? (
        <CompareReadError error={result.error} onRetry={result.retry} fallback={STATES.queryFailed} errors={coachingErrors} />
      ) : null}
      {stale ? (
        <p className={compareStyles.note} role="status" data-testid="coaching-stale">
          {`${STATES.stale}: ${windowWords(response!.from, response!.to)}.`}
        </p>
      ) : null}
      {updating && query !== null && response === null && !queryFailed ? <LoadingSpinner /> : null}
      {updating && response !== null ? (
        <p className={compareStyles.updating} role="status">
          {STATES.updating}
        </p>
      ) : null}

      {response && names && !analysisOff ? (
        <div className={compareStyles.page} aria-busy={updating || undefined} data-testid="coaching-answer">
          <CoachingHeadline response={response} names={names} onLonger={checkLonger} />
          <CoachingAlike
            agents={response.agents}
            names={names}
            coverageApart={coverageApart}
            mixNote={response.verdict.reason === 'mix_differs' ? mixDiffersWords(response.agents, names) : null}
          />
          <CoachingFacetChart response={response} names={names} campaignId={response.campaign_id} />
          {response.verdict.code !== 'too_few' ? (
            <CoachingPointers
              response={response}
              names={names}
              campaignId={response.campaign_id}
              nameOf={nameOf}
              company={company}
              tenantId={tenantId}
              accountId={accountId}
              compareLink={compareLink}
            />
          ) : null}
          <div className={styles.actionBar} data-testid="coaching-action-bar">
            <div className={styles.actionNotes}>
              {coverage ? <span>{asOfWords(response.as_of, response.rubric_version, coverage.scored, coverage.conversations)}</span> : null}
              {coverage && coverage.capped_days > 0 ? <span data-testid="coaching-capped">{cappedWords(coverage.capped_days, coverage.capped)}</span> : null}
              {coverage && coverage.older_version > 0 ? <span data-testid="coaching-older">{olderChecklistWords(coverage.older_version)}</span> : null}
            </div>
            <div className={styles.actionButtons}>
              {weakerIndex >= 0 ? (
                <button type="button" className="btn-primary" onClick={() => setPlanFor(weakerIndex)} data-testid="coaching-start-plan">
                  {planButtonWords(names[weakerIndex === 1 ? 1 : 0])}
                </button>
              ) : response.verdict.code !== 'too_few' ? (
                names.map((n, i) => (
                  <button key={n + i} type="button" className="btn-secondary" onClick={() => setPlanFor(i)} data-testid="coaching-start-plan">
                    {planButtonWords(n)}
                  </button>
                ))
              ) : null}
            </div>
          </div>
          <p className={styles.footnote} data-testid="coaching-footnote">
            {FOOTNOTE} {INBOUND_NOTE}
          </p>
        </div>
      ) : null}

      {planFor !== null && response && names && state.result && window && state.campaignId ? (
        <CoachingPlanSheet
          response={response}
          agentIndex={planFor}
          names={names}
          campaignId={state.campaignId}
          campaignName={opts?.campaign_name ?? campaign?.name ?? null}
          result={state.result}
          from={response.from}
          to={response.to}
          timezone={response.timezone}
          today={today}
          tenantId={tenantId}
          accountId={accountId}
          onClose={() => setPlanFor(null)}
          onSaved={(plan) => {
            setPlanFor(null);
            plans.retry();
            navigate(coachingPlanPath(plan.id));
          }}
        />
      ) : null}
    </div>
  );
}
