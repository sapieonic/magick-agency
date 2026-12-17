import { Link } from 'react-router-dom';
import { ATTEMPT_OUTCOME_LABELS } from '@magick-agency/contracts/api/agency/agency-spine';
import { LabelWithHint } from '@magick-agency/web-ui/components/HelpTooltip';
import type { AgencyAttemptOutcome } from '../../../../types/agency';
import type {
  AgencyInsightsActivity,
  AgencyInsightsOutcomeRow,
  AgencyInsightsOverrideRow,
  AgencyInsightsSettings,
} from '../../../../types/agency-insights';
import { formatCount } from '../../../../utils/format/number';
import { durationWords } from '../../../../utils/format/duration';
import {
  averageHandleSeconds,
  callsConnectRate,
  firstDials,
  insightsRate,
  successRate,
  rateText,
  rateValue,
} from '../../../../utils/agency/insights/rates';
import { attemptsLink } from '../../../../utils/agency/insights/links';
import { callbacksListCovers, campaignCallbacksHref, campaignCallbacksTab } from '../../../../utils/agency/accountCallbacks';
import { insightsCsvFilename } from '../../../../utils/agency/insights/csv';
import {
  CONNECTED_TILE_HINT,
  CONNECTED_WITH_REDIALS_HINT,
  CONNECTED_WITH_REDIALS_LABEL,
  callbacksGapNote,
  connectRateLine,
  keptOnTimeSub,
  notDialledSub,
  OVERDUE_NOW_LEAD,
  overdueNowSub,
} from '../../../../utils/agency/insights/copy';
import {
  CountLink,
  CsvButton,
  InsightsTable,
  Kpi,
  Panel,
  rateFigure,
  ReconciliationChips,
  tableCsv,
  type InsightsColumn,
} from './InsightsParts';
import { callsByTypeFor, CallsByTypeTable, OutcomesByTypeTable } from './CallsByType';
import styles from './Insights.module.css';
import { StatGrid } from '../../../../components/common/StatGrid';
import { PanelGrid } from '../../../../components/common/PanelGrid';

/** What every range section is handed: whose, which range, and how to name people. */
export interface RangeSectionContext {
  campaignId: string;
  campaignName: string;
  /** `[from, to)` for the attempts drill-downs; empty for the lifetime. */
  range: { from?: string; to?: string };
  /** "Lifetime", "Today", ... */
  rangeLabel: string;
  agentName: (userId: string | null) => string;
  /**
   * The soft phone's flag for the account (`agency_softphone_enabled`). Soft-phone figures show
   * while it is on, or when the range holds tagged soft-phone calls whatever it says (SR5).
   */
  softphoneEnabled?: boolean;
  /**
   * Inbound's flag for the account (`agency_inbound_enabled`). Inbound figures show while it is
   * on, or when the range holds an inbound call filed under the campaign (SR5's rule).
   */
  inboundEnabled?: boolean;
  /**
   * The campaign dials predictively now (its live stats carry a `predictive` block): the Agents
   * tab's no-agent row is the team's ring-first dials, named "Rung for the team" (CP19).
   */
  predictive?: boolean;
  /**
   * The campaign's status as the page shows it. The Callbacks tab links to the account's Callbacks
   * list only while the campaign is active (`callbacksListCovers`): that list holds no other
   * campaign's callbacks. Left out, nothing links there.
   */
  campaignStatus?: string;
  /**
   * The callbacks overdue and due later today as of now, from the polled allocation (the tab
   * badge's and the Overview tile's read), so "Overdue now" moves with them and with the list it
   * opens. Null or left out while that read is not in: the range read's copy stands in, which is
   * the same figure as of when the range was read.
   */
  callbacksNow?: { open_overdue: number; open_due_today: number } | null;
}

/** Outcome order on the page: the connected first, then by how often they happen in a dialler. */
const OUTCOME_ORDER: AgencyAttemptOutcome[] = [
  'connected',
  'no_answer',
  'busy',
  'unreachable',
  'canceled',
  'failed',
  'invalid',
  'abandoned',
  'agent_disconnected',
  'orphaned',
  'machine',
];

export interface OutcomeLine {
  outcome: AgencyAttemptOutcome | null;
  label: string;
  /** Extra words beside the label. Only the connected row, which is not the tile's count. */
  hint?: string;
  count: number;
}

/** Placed dials by outcome, with the still-live remainder last. Sums to `calls.dials`. */
export function outcomeLines(activity: AgencyInsightsActivity): OutcomeLine[] {
  const by = activity.calls.by_outcome;
  const lines: OutcomeLine[] = OUTCOME_ORDER.map((outcome) => ({
    outcome,
    // "Connected" on its own is the tile above, which leaves wrap-up redials out.
    label: outcome === 'connected' ? CONNECTED_WITH_REDIALS_LABEL : ATTEMPT_OUTCOME_LABELS[outcome],
    hint: outcome === 'connected' ? CONNECTED_WITH_REDIALS_HINT : undefined,
    count: by[outcome] ?? 0,
  }));
  lines.push({ outcome: null, label: 'Still live or not yet recorded', count: by.null_outcome ?? 0 });
  return lines;
}

// ── Calls and outcomes ──────────────────────────────────────────────────────

export function CallsSection({ ctx, activity }: { ctx: RangeSectionContext; activity: AgencyInsightsActivity }) {
  const { campaignId, range } = ctx;
  const { calls } = activity;
  const connect = rateFigure(callsConnectRate(calls));
  const success = rateFigure(successRate(calls.successes, calls.conversations));
  const handle = averageHandleSeconds(calls);
  const lines = outcomeLines(activity);
  // The soft phone's and inbound's calls BESIDE the dialler's figures, never in them and in no
  // shared rate (SR1, SR5, CL7): one table, only when a second type shows.
  const byType = callsByTypeFor(calls, ctx);

  const outcomeColumns: InsightsColumn<OutcomeLine>[] = [
    {
      key: 'label',
      header: 'Outcome',
      render: (l) => (l.hint ? <LabelWithHint label={l.label} hint={l.hint} size={13} /> : l.label),
      csv: (l) => l.outcome ?? 'null_outcome',
    },
    {
      key: 'count',
      header: 'Dials',
      numeric: true,
      render: (l) => (l.outcome ? <CountLink to={attemptsLink(campaignId, { ...range, outcome: l.outcome })} value={l.count} label={`dials: ${l.label}`} /> : formatCount(l.count)),
      csv: (l) => l.count,
    },
    { key: 'share', header: 'Share of dials', numeric: true, render: (l) => rateText(insightsRate(l.count, calls.dials)), csv: (l) => rateValue(insightsRate(l.count, calls.dials)) },
  ];

  const dispositionColumns: InsightsColumn<AgencyInsightsOutcomeRow>[] = [
    {
      key: 'label',
      header: 'Disposition',
      render: (row) => (
        <>
          {row.code === null ? 'Closed with no outcome' : (row.label ?? row.code)}
          {row.is_success ? <span className={styles.success}> · Success</span> : null}
        </>
      ),
      csv: (row) => row.label ?? row.code ?? 'no outcome',
    },
    { key: 'code', header: 'Code', render: (row) => row.code ?? '—', csv: (row) => row.code },
    { key: 'success', header: 'Success', render: (row) => (row.is_success ? 'Yes' : 'No'), csv: (row) => row.is_success },
    {
      key: 'count',
      header: 'Calls',
      numeric: true,
      render: (row) => (row.code ? <CountLink to={attemptsLink(campaignId, { ...range, disposition: row.code })} value={row.count} label={`calls written up as ${row.label ?? row.code}`} /> : formatCount(row.count)),
      csv: (row) => row.count,
    },
    {
      key: 'share',
      header: 'Share of conversations',
      numeric: true,
      render: (row) => rateText(insightsRate(row.count, calls.conversations)),
      csv: (row) => rateValue(insightsRate(row.count, calls.conversations)),
    },
  ];
  const dispositions = activity.outcomes.slice().sort((a, b) => b.count - a.count);
  const resolutions = Object.entries(activity.no_outcome.by_resolution).filter(([, n]) => n > 0);

  return (
    <Panel
      id="calls"
      title="Calls and outcomes"
      sub={`${ctx.rangeLabel} · ${formatCount(calls.dials)} dials`}
      actions={
        <>
          <CsvButton label="Outcomes CSV" filename={insightsCsvFilename(ctx.campaignName, 'outcomes', campaignId)} build={() => tableCsv(outcomeColumns, lines)} />
          <CsvButton label="Dispositions CSV" filename={insightsCsvFilename(ctx.campaignName, 'dispositions', campaignId)} build={() => tableCsv(dispositionColumns, dispositions)} />
        </>
      }
    >
      <StatGrid>
        <Kpi
          label="Dials"
          value={<CountLink to={attemptsLink(campaignId, range)} value={calls.dials} label="dials" />}
          sub="Wrap-up redials included"
          testId="kpi-dials"
        />
        <Kpi
          label="Connected"
          hint={CONNECTED_TILE_HINT}
          value={<CountLink to={attemptsLink(campaignId, { ...range, outcome: 'connected', redial: false })} value={calls.connected} label="connected calls" />}
          sub={connectRateLine(connect.value, calls.human_connects, firstDials(calls), byType !== null)}
          testId="kpi-connected"
        />
        <Kpi
          label="Successes"
          value={formatCount(calls.successes)}
          sub={`Success rate ${success.value} of ${formatCount(calls.conversations)} conversations`}
          testId="kpi-successes"
        />
        <Kpi
          label="Wrap-up redials"
          value={<CountLink to={attemptsLink(campaignId, { ...range, redial: true })} value={calls.redials.placed} label="wrap-up redials" />}
          sub={`${formatCount(calls.redials.connected)} connected · ${formatCount(calls.redials.chains_at_limit)} hit the limit · ${formatCount(calls.redials.refused_at_limit)} refused at the limit`}
          testId="kpi-redials"
        />
        <Kpi
          label="Agent retries"
          value={formatCount(calls.agent_retries.reopened_dials + calls.agent_retries.manual_dials)}
          sub={
            <>
              <CountLink to={attemptsLink(campaignId, { ...range, agent_reopened: true })} value={calls.agent_retries.reopened_dials} label="dials after a reopen" />
              {` reopened (${formatCount(calls.agent_retries.reopened_connected)} connected) · `}
              <CountLink to={attemptsLink(campaignId, { ...range, agent_manual: true })} value={calls.agent_retries.manual_dials} label="dials by hand" />
              {` by hand (${formatCount(calls.agent_retries.manual_connected)} connected)`}
            </>
          }
          testId="kpi-agent-retries"
        />
        <Kpi
          label="Average handle time"
          value={handle.handle === null ? '—' : durationWords(handle.handle)}
          withheld={handle.handle === null}
          sub={`Talk ${handle.talk === null ? '—' : durationWords(handle.talk)} · wrap-up ${handle.wrapup === null ? '—' : durationWords(handle.wrapup)}`}
          testId="kpi-aht"
        />
      </StatGrid>

      {/* Every call type side by side, and All calls: only when a second type shows (SR5's rule for each). */}
      {byType ? <CallsByTypeTable table={byType} campaignId={campaignId} rangeLabel={ctx.rangeLabel} /> : null}
      {byType && activity.outcomes_by_type ? <OutcomesByTypeTable rows={activity.outcomes_by_type} table={byType} /> : null}

      {/* Side by side once each keeps a readable width: on a wide screen one table across the panel set a row's label and its figure a screen apart. */}
      <PanelGrid min={560}>
        <div className={styles.subSection}>
          <h4 className={styles.subTitle}>By outcome</h4>
          <InsightsTable caption="Placed dials by outcome" columns={outcomeColumns} rows={lines} rowKey={(l) => l.outcome ?? 'null'} testId="outcomes-table" />
        </div>

        <div className={styles.subSection}>
          <h4 className={styles.subTitle}>Conversations by disposition</h4>
          {dispositions.length === 0 ? (
            <p className={styles.muted}>No conversations in this range.</p>
          ) : (
            <InsightsTable caption="Conversations by disposition, successes marked" columns={dispositionColumns} rows={dispositions} rowKey={(row) => row.code ?? 'none'} testId="dispositions-table" />
          )}
        </div>
      </PanelGrid>

      {activity.no_outcome.total > 0 ? (
        <p className={styles.muted} data-testid="no-outcome">
          {`${formatCount(activity.no_outcome.total)} connected calls closed without an outcome`}
          {resolutions.length ? ` (${resolutions.map(([k, n]) => `${k.replace(/_/g, ' ')} ${formatCount(n)}`).join(', ')})` : ''}.
        </p>
      ) : null}
      {activity.dnc_marked.total > 0 ? (
        <p className={styles.muted} data-testid="dnc-marked">
          {`${formatCount(activity.dnc_marked.total)} numbers marked Do Not Call: `}
          {activity.dnc_marked.by_agent.map((row) => `${ctx.agentName(row.user_id)} ${formatCount(row.count)}`).join(', ')}
        </p>
      ) : null}

      <ReconciliationChips checks={activity.reconciliation} />
    </Panel>
  );
}

// ── Callbacks ───────────────────────────────────────────────────────────────

export function CallbacksSection({ ctx, activity }: { ctx: RangeSectionContext; activity: AgencyInsightsActivity }) {
  const cb = activity.callbacks;
  const resolved = cb.kept_on_time + cb.kept_late + cb.missed;
  const onTime = rateFigure(insightsRate(cb.kept_on_time, resolved));
  // As of now: the polled allocation when it is in, else the range read's copy of it.
  const now = ctx.callbacksNow ?? { open_overdue: cb.open_overdue, open_due_today: cb.open_due_today };
  const gapNote = callbacksGapNote({ pending_due: cb.pending_due, open_overdue: now.open_overdue });
  // The account's Callbacks list, on this campaign: only for an active campaign, the list's set.
  const listed = callbacksListCovers(ctx.campaignStatus);
  type Owner = AgencyInsightsActivity['callbacks']['by_owner'][number];
  const columns: InsightsColumn<Owner>[] = [
    { key: 'owner', header: 'Owner', render: (row) => (row.agent_user_id === null ? 'Unassigned' : ctx.agentName(row.agent_user_id)), csv: (row) => (row.agent_user_id === null ? 'Unassigned' : ctx.agentName(row.agent_user_id)) },
    {
      key: 'open',
      header: 'Not dialled yet',
      numeric: true,
      // Not a link: these are the callbacks BOOKED for a time in this range that are still open,
      // due ones included, and no contacts filter selects that set (a link would open a list
      // whose total is a different number).
      render: (row) => formatCount(row.open),
      csv: (row) => row.open,
    },
    { key: 'overdue', header: 'Past booked time', numeric: true, render: (row) => formatCount(row.overdue), csv: (row) => row.overdue },
  ];
  return (
    <Panel
      id="callbacks"
      title="Callbacks"
      sub={`${ctx.rangeLabel} · on time means dialled within 15 minutes of the booked time`}
      actions={
        <>
          {listed ? (
            <Link
              to={campaignCallbacksHref(ctx.campaignId, campaignCallbacksTab(now))}
              className={`btn-secondary ${styles.toolButton}`}
              data-testid="callbacks-see-list"
            >
              See the callbacks
            </Link>
          ) : null}
          <CsvButton filename={insightsCsvFilename(ctx.campaignName, 'callbacks', ctx.campaignId)} build={() => tableCsv(columns, cb.by_owner)} />
        </>
      }
    >
      <StatGrid>
        <Kpi label="Booked" value={formatCount(cb.booked)} sub="In this range" testId="kpi-callbacks-booked" />
        <Kpi label="Kept on time" value={formatCount(cb.kept_on_time)} sub={keptOnTimeSub(cb, onTime.withheld ? null : onTime.value)} testId="kpi-callbacks-on-time" />
        <Kpi label="Late" value={formatCount(cb.kept_late)} testId="kpi-callbacks-late" />
        <Kpi label="Missed" value={formatCount(cb.missed)} sub="Never dialled, or the contact closed first" testId="kpi-callbacks-missed-range" />
        {/* The range's open callbacks, by booked time (`callbacksGapNote` for the two definitions). */}
        <Kpi
          label="Not dialled yet"
          value={formatCount(cb.pending_future + cb.pending_due)}
          sub={notDialledSub(cb)}
          testId="kpi-callbacks-pending"
        />
        {/*
          As of now, whatever the range: the number the tab badge and the Overview tile show, from
          the same polled read. It led with the callbacks due later today under "Open now", which
          read as all the open callbacks. While the campaign is running, stopping or paused, the
          figure opens the account's Callbacks list on this campaign's Overdue tab and the line's
          "due later today" its Due later today tab: the same sets as of their read (LF22, the
          allocation's `callbacks_overdue` and `callbacks_due_today`). Otherwise neither links, as
          that list holds those campaigns only.
        */}
        <Kpi
          label="Overdue now"
          value={
            listed ? (
              <CountLink
                to={campaignCallbacksHref(ctx.campaignId)}
                value={now.open_overdue}
                label={`${now.open_overdue === 1 ? 'overdue callback' : 'overdue callbacks'}: open the list`}
              />
            ) : (
              formatCount(now.open_overdue)
            )
          }
          sub={
            listed ? (
              <>
                {OVERDUE_NOW_LEAD} ·{' '}
                <CountLink
                  to={campaignCallbacksHref(ctx.campaignId, 'today')}
                  value={now.open_due_today}
                  label={`${now.open_due_today === 1 ? 'callback' : 'callbacks'} due later today: open the list`}
                />{' '}
                more due later today
              </>
            ) : (
              overdueNowSub(now)
            )
          }
          testId="kpi-callbacks-open"
        />
      </StatGrid>
      {gapNote ? <p className={styles.muted} data-testid="callbacks-gap-note">{gapNote}</p> : null}
      {cb.by_owner.length > 0 ? (
        <InsightsTable caption="Callbacks booked for this range and not dialled yet, by owner" columns={columns} rows={cb.by_owner} rowKey={(row) => row.agent_user_id ?? 'pool'} sortable testId="callbacks-table" />
      ) : (
        <p className={styles.muted}>No callback booked for this range is waiting to be dialled.</p>
      )}
    </Panel>
  );
}

// ── Overrides ───────────────────────────────────────────────────────────────

export function OverridesSection({
  ctx,
  activity,
  settings,
}: {
  ctx: RangeSectionContext;
  activity: AgencyInsightsActivity;
  settings: AgencyInsightsSettings;
}) {
  const labels = new Map(settings.override_outcomes.map((o) => [o.code, o.label]));
  // `total` is the outcome's own line; an agent line's `agent` is null for dials with no agent session.
  type Line = { code: string; total: boolean; agent: string | null; granted: number; used: number };
  const lines: Line[] = activity.overrides.flatMap((row: AgencyInsightsOverrideRow) => [
    { code: row.code, total: true, agent: null, granted: row.granted, used: row.used },
    ...row.by_agent.map((a) => ({ code: row.code, total: false, agent: a.agent_user_id, granted: a.granted, used: a.used })),
  ]);
  const who = (l: Line) => (l.total ? 'All agents' : l.agent === null ? 'No agent' : ctx.agentName(l.agent));
  const columns: InsightsColumn<Line>[] = [
    { key: 'code', header: 'Outcome', render: (l) => (l.total ? labels.get(l.code) ?? l.code : ''), csv: (l) => l.code },
    { key: 'agent', header: 'Agent', render: who, csv: who },
    { key: 'granted', header: 'Granted', numeric: true, render: (l) => formatCount(l.granted), csv: (l) => l.granted },
    // Not linked: `used` is by the GRANTING outcome (the contact's earlier disposition), which no
    // attempts filter selects. Every dial that spent an override opens from the Agents table's
    // Overrides column and the allocation's Overrides used (`override_applied=1`).
    { key: 'used', header: 'Used', numeric: true, render: (l) => formatCount(l.used), csv: (l) => l.used },
  ];
  return (
    <Panel
      id="overrides"
      title="Overrides"
      sub={`${ctx.rangeLabel} · outcomes that let an agent go past the retry rules`}
      actions={lines.length ? <CsvButton filename={insightsCsvFilename(ctx.campaignName, 'overrides', ctx.campaignId)} build={() => tableCsv(columns, lines)} /> : undefined}
    >
      {lines.length === 0 ? (
        <p className={styles.muted}>
          {settings.override_outcomes.length === 0 ? 'No outcome on this campaign allows an override.' : 'No overrides were granted in this range.'}
        </p>
      ) : (
        <InsightsTable caption="Overrides granted and used, by outcome and agent" columns={columns} rows={lines} rowKey={(l) => `${l.code}-${l.total ? 'all' : l.agent ?? 'none'}`} testId="overrides-table" />
      )}
    </Panel>
  );
}
