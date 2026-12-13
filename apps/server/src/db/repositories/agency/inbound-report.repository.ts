/**
 * `AgencyInboundReportRepository`: the inbound summary's reads (docs/inbound.md §11, "The inbound
 * summary"): one account's inbound calls over a date range, as totals and per agent, from the
 * spine (`agency_inbound_calls`). Two statements, each over
 * `idx_agency_inbound_calls_account_arrived (tenant_id, account_id, arrived_at) WHERE state =
 * 'ended'` (0028; `RANGE_SQL` repeats the predicate literally, so the planner proves the index
 * applies): the range is a bounded scan of the account's ended calls, never the tenant's.
 *
 * ── What is counted ────────────────────────────────────────────────────────────
 * Calls that have ENDED and arrived in `[from, to)`; a call still live is counted once it ends.
 * The tenant default's calls (no account) are nobody's account and are not here.
 *  - **Answered closed**: the closed message (`closed`, or a voicemail taken out of hours: its
 *    Missed reason is `closed`), counted by why (`closed_cause`, 0030): **after hours** (`hours`:
 *    out of the route's hours, or a holiday), **switched off** (the kill switch), **no route** (the
 *    number reaches none), an **inactive credential**, which the handler counts as not served
 *    with `failed` and `rejected`, and the **account on hold** (0101, docs/tenant-access.md TA9).
 *    A closed call with no cause recorded is after hours with a route, no route without one (0030
 *    backfills the calls before it). Nobody could have answered any of them, so they are outside
 *    the rates.
 *  - **Refused**: `rejected` (turned away at the answer). Outside the rates too.
 *  - **Open-hours calls**: everything else. The denominator of the answer rate, the abandon rate
 *    and the sticky hit rate: every caller who rang while the line was open, whether they waited,
 *    were turned away as busy, or hung up.
 *  - **Nobody free to answer** (`overflow`) and **every line busy** (`overflow_no_capacity`),
 *    apart, in the Missed list's words.
 *  - **Time to answer**: from arrival to being put through (`bridged_at - arrived_at`), what the
 *    caller lived through, greeting included; the average and the 90th percentile over answered
 *    calls.
 *  - **Sticky hit rate**: open-hours calls answered by their sticky agent ÷ open-hours calls that
 *    had one (§4.1).
 *  - **Per agent**: the calls each agent answered and their talk time (`talk_seconds`).
 *
 * Every id is bound as a parameter and cast once; callers validate ids at the edge (`22P02`).
 */
import { getPool } from '@magick-agency/db';
import type { AgencyInboundClosedCause } from '@magick-agency/contracts/agency';
import { inboundClosedSql, inboundOpenHoursSql } from './sql-fragments.js';

/** Answered with the closed message, whatever the cause (the call's outcome, or its voicemail's reason). */
const CLOSED_SQL = inboundClosedSql('c');
/** Why a closed call was closed (0030); one with no cause recorded is out of hours with a route, no route without one. */
const CLOSED_CAUSE_SQL = `COALESCE(c.closed_cause, CASE WHEN c.route_id IS NULL THEN 'no_route' ELSE 'hours' END)`;
/** Closed for `cause`. */
const closedFor = (cause: AgencyInboundClosedCause) => `(${CLOSED_SQL} AND ${CLOSED_CAUSE_SQL} = '${cause}')`;
/** A caller who rang while the line was open and was not refused at the answer (shared with a campaign's inbound figures). */
const OPEN_HOURS_SQL = inboundOpenHoursSql('c');
/** The range, over `idx_agency_inbound_calls_account_arrived`. */
const RANGE_SQL = `c.tenant_id = $1::uuid AND c.account_id = $2::uuid
          AND c.arrived_at >= $3::timestamptz AND c.arrived_at < $4::timestamptz AND c.state = 'ended'`;

export interface InboundSummaryTotalsRow {
  calls: number;
  open_hours: number;
  after_hours: number;
  switched_off: number;
  no_route: number;
  credential_inactive: number;
  account_on_hold: number;
  answered: number;
  abandoned: number;
  nobody_free: number;
  lines_busy: number;
  voicemails: number;
  refused: number;
  failed: number;
  avg_answer_seconds: number | null;
  p90_answer_seconds: number | null;
  sticky_calls: number;
  sticky_answered: number;
  missed: number;
  missed_handled: number;
}

export interface InboundSummaryAgentRow {
  user_id: string;
  answered: number;
  talk_seconds: number;
}

/** How many agents the per-agent read returns (busiest first). */
export const INBOUND_SUMMARY_AGENTS_MAX = 200;

export class AgencyInboundReportRepository {
  /** The account's totals over `[from, to)`. */
  async summaryTotals(input: { tenantId: string; accountId: string; from: Date; to: Date }): Promise<InboundSummaryTotalsRow> {
    const { rows } = await getPool().query<InboundSummaryTotalsRow>(
      `SELECT COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE ${OPEN_HOURS_SQL})::int AS open_hours,
              COUNT(*) FILTER (WHERE ${closedFor('hours')})::int AS after_hours,
              COUNT(*) FILTER (WHERE ${closedFor('switched_off')})::int AS switched_off,
              COUNT(*) FILTER (WHERE ${closedFor('no_route')})::int AS no_route,
              COUNT(*) FILTER (WHERE ${closedFor('credential_inactive')})::int AS credential_inactive,
              COUNT(*) FILTER (WHERE ${closedFor('account_on_hold')})::int AS account_on_hold,
              COUNT(*) FILTER (WHERE c.outcome = 'answered')::int AS answered,
              COUNT(*) FILTER (WHERE c.outcome = 'abandoned_in_queue')::int AS abandoned,
              COUNT(*) FILTER (WHERE c.outcome = 'overflow')::int AS nobody_free,
              COUNT(*) FILTER (WHERE c.outcome = 'overflow_no_capacity')::int AS lines_busy,
              COUNT(*) FILTER (WHERE c.outcome = 'voicemail')::int AS voicemails,
              COUNT(*) FILTER (WHERE c.outcome = 'rejected')::int AS refused,
              COUNT(*) FILTER (WHERE c.outcome = 'failed')::int AS failed,
              (AVG(EXTRACT(EPOCH FROM c.bridged_at - c.arrived_at)) FILTER (WHERE c.outcome = 'answered'))::float8 AS avg_answer_seconds,
              (PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM c.bridged_at - c.arrived_at))
                 FILTER (WHERE c.outcome = 'answered'))::float8 AS p90_answer_seconds,
              COUNT(*) FILTER (WHERE ${OPEN_HOURS_SQL} AND c.sticky_user_id IS NOT NULL)::int AS sticky_calls,
              COUNT(*) FILTER (WHERE ${OPEN_HOURS_SQL} AND c.sticky_user_id IS NOT NULL
                                 AND c.answered_by_user_id = c.sticky_user_id)::int AS sticky_answered,
              COUNT(*) FILTER (WHERE c.follow_up_status IS NOT NULL)::int AS missed,
              COUNT(*) FILTER (WHERE c.follow_up_status = 'handled')::int AS missed_handled
         FROM agency_inbound_calls c
        WHERE ${RANGE_SQL}`,
      [input.tenantId, input.accountId, input.from, input.to],
    );
    return rows[0]!;
  }

  /** The calls each agent answered over `[from, to)` and their talk time, busiest first. */
  async summaryAgents(input: { tenantId: string; accountId: string; from: Date; to: Date }): Promise<InboundSummaryAgentRow[]> {
    const { rows } = await getPool().query<InboundSummaryAgentRow>(
      `SELECT c.answered_by_user_id AS user_id,
              COUNT(*)::int AS answered,
              COALESCE(SUM(c.talk_seconds), 0)::int AS talk_seconds
         FROM agency_inbound_calls c
        WHERE ${RANGE_SQL} AND c.outcome = 'answered'
        GROUP BY c.answered_by_user_id
        ORDER BY answered DESC, talk_seconds DESC, c.answered_by_user_id
        LIMIT ${INBOUND_SUMMARY_AGENTS_MAX}`,
      [input.tenantId, input.accountId, input.from, input.to],
    );
    return rows;
  }
}

export const agencyInboundReportRepository = new AgencyInboundReportRepository();
