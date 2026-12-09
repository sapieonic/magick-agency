import { useState } from 'react';
import type { AgencyInsightsActivity, AgencyInsightsAgentActivityRow } from '../../../../types/agency-insights';
import { formatCount, pct } from '../../../../utils/format/number';
import { durationWords } from '../../../../utils/format/duration';
import {
  average,
  agentConnectRate,
  occupancy,
  rateText,
  rateValue,
  successRate,
} from '../../../../utils/agency/insights/rates';
import { attemptsLink, type InsightsAttemptsFilter } from '../../../../utils/agency/insights/links';
import { insightsCsvFilename } from '../../../../utils/agency/insights/csv';
import { CountLink, CsvButton, InsightsTable, Panel, tableCsv, type InsightsColumn } from './InsightsParts';
import type { RangeSectionContext } from './ActivitySections';
import styles from './Insights.module.css';
import {
  CALLS_TAKEN_HINT,
  CALLS_TAKEN_LABEL,
  callsTaken,
  connectRateFewOwnDials,
  connectRateRungForTeam,
  FEW_OWN_DIALS_SHORT,
  FEW_OWN_DIALS_WORDS,
  RUNG_FOR_TEAM_ROW_HINT,
  RUNG_FOR_TEAM_SHORT,
  RUNG_FOR_TEAM_WORDS,
} from '../../../../utils/agency/callsTaken';

type Row = AgencyInsightsAgentActivityRow;

function breakSeconds(row: Row): number {
  return Object.values(row.state_seconds.break_by_reason).reduce((sum, n) => sum + n, 0);
}

function breakTitle(row: Row): string | undefined {
  const parts = Object.entries(row.state_seconds.break_by_reason)
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => `${reason.replace(/_/g, ' ')} ${durationWords(n)}`);
  return parts.length ? parts.join(', ') : undefined;
}

/**
 * The "no agent" row (dials no agent took: on a predictive campaign, the rings nobody answered or
 * nobody was free for) is named, never linked.
 */
export const NO_AGENT_LABEL = 'No agent (dials with no agent session)';

/**
 * The same row on a predictive campaign: its dials are the team's ring-first dials nobody took,
 * not missing sessions, so it is named as the team's (CP19), with what it holds as its hint.
 */
export const NO_AGENT_LABEL_PREDICTIVE = RUNG_FOR_TEAM_SHORT;

/**
 * An agent row's connect rate as text (IN15, CP19): "—" with "Rung for the team" for an agent
 * whose calls were predictive calls they took and who has no rate to quote.
 */
export function agentConnectRateCell(row: Row): { text: string; why?: string; note?: string } {
  // The "no agent" row's dials reached nobody of ours (rings no agent took): no connect rate of
  // an agent's to quote, as the campaign report prints it.
  if (row.agent_user_id === null) return { text: '—' };
  const rate = agentConnectRate(row);
  if (connectRateRungForTeam(rate.kind === 'value', row, row.dials)) {
    return { text: '—', note: RUNG_FOR_TEAM_SHORT, why: RUNG_FOR_TEAM_WORDS };
  }
  // A few dials of their own beside calls taken: too few of THEIR dials, not rung for the team.
  if (connectRateFewOwnDials(rate.kind === 'value', row, row.dials)) {
    return { text: '—', note: FEW_OWN_DIALS_SHORT, why: FEW_OWN_DIALS_WORDS };
  }
  return { text: rateText(rate) };
}

function agentLabel(row: Row, ctx: RangeSectionContext): string {
  if (row.agent_user_id === null) return ctx.predictive ? NO_AGENT_LABEL_PREDICTIVE : NO_AGENT_LABEL;
  return row.agent_name ?? ctx.agentName(row.agent_user_id);
}

function handleSeconds(row: Row): number | null {
  const talk = average(row.talk_seconds, row.connected);
  if (talk === null) return null;
  return talk + (average(row.wrapup_seconds, row.wrapup_measured) ?? 0);
}

/**
 * The leaderboard order: most successes, then the better connect rate, then
 * the most calls (dials placed for the agent and predictive calls they took,
 * IN15). A rate that is withheld ranks below any measured one.
 */
export function leaderboard(rows: Row[]): Row[] {
  return rows.slice().sort((a, b) =>
    b.successes - a.successes
    || (rateValue(agentConnectRate(b)) ?? -1) - (rateValue(agentConnectRate(a)) ?? -1)
    || (b.dials + callsTaken(b)) - (a.dials + callsTaken(a)),
  );
}

export function AgentsSection({ ctx, activity }: { ctx: RangeSectionContext; activity: AgencyInsightsActivity }) {
  const [ranked, setRanked] = useState(false);
  const rows = ranked ? leaderboard(activity.agents) : activity.agents;
  const rank = new Map(leaderboard(activity.agents).map((row, index) => [row.agent_user_id, index + 1]));
  const { campaignId, range } = ctx;
  const anyTaken = activity.agents.some((row) => callsTaken(row) > 0);
  /** An agent's count, linked to their dials; the no-agent row has no list to open (no filter selects it). */
  const agentCount = (row: Row, filter: InsightsAttemptsFilter, value: number, label: string) => (row.agent_user_id === null
    ? formatCount(value)
    : <CountLink to={attemptsLink(campaignId, { ...filter, agent_user_id: row.agent_user_id })} value={value} label={label} />);

  const columns: InsightsColumn<Row>[] = [
    {
      key: 'agent',
      header: 'Agent',
      render: (row) => (
        <>
          {ranked ? <span className={styles.muted}>{`${rank.get(row.agent_user_id)}. `}</span> : null}
          {/* Plain text: this table is on the Agents tab, so a link to that tab would only drop the range (IN13). */}
          {row.agent_user_id === null && ctx.predictive
            ? <span title={RUNG_FOR_TEAM_ROW_HINT} data-testid="agents-no-agent-rung">{agentLabel(row, ctx)}</span>
            : agentLabel(row, ctx)}
        </>
      ),
      csv: (row) => agentLabel(row, ctx),
    },
    { key: 'online', header: 'Online', numeric: true, render: (r) => durationWords(r.online_seconds), csv: (r) => r.online_seconds },
    { key: 'available', header: 'Available', numeric: true, render: (r) => durationWords(r.state_seconds.available), csv: (r) => r.state_seconds.available },
    { key: 'on_call', header: 'On a call', numeric: true, render: (r) => durationWords(r.state_seconds.on_call), csv: (r) => r.state_seconds.on_call },
    { key: 'wrapup', header: 'Wrap-up', numeric: true, render: (r) => durationWords(r.state_seconds.wrapup), csv: (r) => r.state_seconds.wrapup },
    {
      key: 'break',
      header: 'Break',
      numeric: true,
      render: (r) => <span title={breakTitle(r)}>{durationWords(breakSeconds(r))}</span>,
      csv: (r) => breakSeconds(r),
    },
    {
      key: 'occupancy',
      header: 'Occupancy',
      numeric: true,
      render: (r) => {
        const value = occupancy(r);
        return value === null ? '—' : pct(value);
      },
      csv: (r) => occupancy(r),
    },
    {
      key: 'dials',
      header: 'Dials',
      numeric: true,
      render: (r) => agentCount(r, { ...range }, r.dials, 'dials'),
      csv: (r) => r.dials,
    },
    // CP19, IN15: predictive calls put through to the agent, apart from their dials; only on a
    // campaign where some were taken, so a power campaign's table keeps its columns.
    ...(anyTaken ? [{
      key: 'calls_taken',
      header: CALLS_TAKEN_LABEL,
      numeric: true,
      render: (r: Row) => <span title={CALLS_TAKEN_HINT}>{formatCount(callsTaken(r))}</span>,
      csv: (r: Row) => callsTaken(r),
    }] : []),
    {
      key: 'connected',
      header: 'Connected',
      numeric: true,
      render: (r) => agentCount(r, { ...range, outcome: 'connected', redial: false }, r.connected, 'connected calls'),
      csv: (r) => r.connected,
    },
    {
      key: 'connect_rate',
      header: 'Connect rate',
      numeric: true,
      render: (r) => {
        const cell = agentConnectRateCell(r);
        return cell.note ? (
          <span title={cell.why} data-testid="connect-rate-rung">
            {cell.text}
            <br />
            <span className={styles.muted}>{cell.note}</span>
          </span>
        ) : cell.text;
      },
      csv: (r) => rateValue(agentConnectRate(r)),
    },
    { key: 'successes', header: 'Successes', numeric: true, render: (r) => formatCount(r.successes), csv: (r) => r.successes },
    {
      key: 'success_rate',
      header: 'Success rate',
      numeric: true,
      render: (r) => rateText(successRate(r.successes, r.conversations)),
      csv: (r) => rateValue(successRate(r.successes, r.conversations)),
    },
    {
      key: 'aht',
      header: 'Avg handle',
      numeric: true,
      render: (r) => {
        const value = handleSeconds(r);
        return value === null ? '—' : durationWords(value);
      },
      csv: (r) => handleSeconds(r),
    },
    {
      key: 'redials',
      header: 'Redials',
      numeric: true,
      render: (r) => agentCount(r, { ...range, redial: true }, r.redials, 'redials'),
      csv: (r) => r.redials,
    },
    { key: 'retries', header: 'Retries', numeric: true, render: (r) => formatCount(r.retries), csv: (r) => r.retries },
    {
      key: 'overrides',
      header: 'Overrides',
      numeric: true,
      render: (r) => agentCount(r, { ...range, override_applied: true }, r.overrides, 'dials that used an override'),
      csv: (r) => r.overrides,
    },
  ];

  return (
    <Panel
      id="agents"
      title="Agents"
      sub={`${ctx.rangeLabel} · time in each state, occupancy and results`}
      actions={
        <>
          <label className={styles.toggle}>
            <input type="checkbox" checked={ranked} onChange={(e) => setRanked(e.target.checked)} />
            Leaderboard
          </label>
          <CsvButton filename={insightsCsvFilename(ctx.campaignName, 'agents', campaignId)} build={() => tableCsv(columns, rows)} />
        </>
      }
    >
      {activity.agents.length === 0 ? (
        <p className={styles.muted}>No agent worked this campaign in this range.</p>
      ) : (
        <InsightsTable
          // Remounted on the toggle, so a column sort chosen before does not
          // reorder the leaderboard.
          key={ranked ? 'ranked' : 'plain'}
          caption={ranked ? 'Agents ranked by successes' : 'Agents on this campaign'}
          columns={columns}
          rows={rows}
          rowKey={(r) => r.agent_user_id ?? 'no-agent'}
          sortable={!ranked}
          testId="agents-table"
        />
      )}
      {anyTaken ? (
        <p className={styles.muted} data-testid="calls-taken-note">
          Calls taken are predictive calls put through to an agent when a customer answered. They were rung for the whole team, so they are not that agent’s dials or in their connect rate.
        </p>
      ) : null}
      {activity.never_joined.length > 0 ? (
        <p className={styles.muted} data-testid="never-joined">
          {`Staffed but never joined in this range: ${activity.never_joined.map((id) => ctx.agentName(id)).join(', ')}`}
        </p>
      ) : null}
    </Panel>
  );
}
