/**
 * The campaign's automation run log as the console reads it (`docs/integrations.md` §7, "Routes and
 * wire", MV56–MV63): the query of `GET /proxy/agency/campaigns/:id/automation-runs` and the row
 * it serves. Pure: no fastify, no db.
 *
 *  - {@link parseAutomationRunsQuery}: `status` (one or more), `rule_id`, `from`, `to`,
 *    `attempt_id`, each checked; a bad value is a 400 with its param named, never an empty list.
 *  - {@link toAutomationRunRow}: the read's row → the wire's, built field by field (never spread),
 *    so a column added to the read cannot reach the console by being forgotten here (MV59).
 */
import {
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_PAUSE_REASONS,
  type AgencyAutomationPauseReason,
} from '@magick-agency/contracts/agency';
import {
  AGENCY_ACTION_RUN_DETAIL_MAX,
  AGENCY_ACTION_RUN_DETAIL_REASONS,
  AGENCY_AUTOMATION_RUN_STATUS_FILTERS,
  type AgencyAutomationRunStatusFilter,
  type AgencyAutomationRunRow,
} from '@magick-agency/contracts/api/agency/automation-runs';
import type { ActionRunLogFilters, ActionRunLogRow } from '../../db/repositories/agency.repository.js';
import { multiParam, parseFilterDate, singleParam, validateEnum, type FilterIssue } from '../spine-filters.js';
import { matchName } from '../inbound/match-name.js';
import { UUID_RE } from '../../utils/uuid.js';
import { automationZone } from '@magick-agency/domain/automation-values';
import { plainName } from './automation-channel-words.js';
import { automationRunLine, openWait, type RunLineFacts } from './automation-run-line.js';
import { AUTOMATION_RULE_ID_RE } from './automation-rules-schema.js';


/** The run log's filters (`cursor` and `limit` are the route's). */
export function parseAutomationRunsQuery(
  query: Record<string, unknown>,
): { ok: true; filters: ActionRunLogFilters } | { ok: false; issues: FilterIssue[] } {
  const issues: FilterIssue[] = [];
  const statuses = validateEnum<AgencyAutomationRunStatusFilter>('status', multiParam(query['status']), AGENCY_AUTOMATION_RUN_STATUS_FILTERS, issues);
  const ruleId = singleParam(query['rule_id']);
  // A rule id as the rules allow one (MV20), the rules' own pattern.
  if (ruleId !== undefined && !AUTOMATION_RULE_ID_RE.test(ruleId)) {
    issues.push({ param: 'rule_id', message: `must be a rule id (lowercase letters, digits, _ and -, at most ${AGENCY_AUTOMATION_LIMITS.rule_id_chars})` });
  }
  const attemptId = singleParam(query['attempt_id']);
  if (attemptId !== undefined && !UUID_RE.test(attemptId)) {
    issues.push({ param: 'attempt_id', message: 'must be a call id' });
  }
  const from = parseFilterDate('from', query['from'], issues);
  const to = parseFilterDate('to', query['to'], issues);
  if (from && to && from > to) issues.push({ param: 'from', message: '`from` must not be later than `to`' });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    filters: {
      ...(statuses ? { statuses: [...new Set(statuses)] } : {}),
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(attemptId !== undefined ? { attemptId: attemptId.toLowerCase() } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    },
  };
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const DETAIL_REASONS: ReadonlySet<string> = new Set(AGENCY_ACTION_RUN_DETAIL_REASONS);

/**
 * The `detail` the wire may carry (MV59, MV62): the server's own fixed line, for a reason on the
 * contract's allow-list only, cut to {@link AGENCY_ACTION_RUN_DETAIL_MAX}. Never for `internal_error`,
 * `unexpected_error` or a transport code, whose detail is a thrown error's message (a pg or Node
 * error, MagickVoice's text), nor for a reason this build does not know.
 */
export function wireRunDetail(reason: string | null, detail: string | null): string | null {
  if (!reason || !detail || !DETAIL_REASONS.has(reason)) return null;
  const line = detail.trim();
  return line ? line.slice(0, AGENCY_ACTION_RUN_DETAIL_MAX) : null;
}

/**
 * One run of the read → the wire's row. The contact is named by the station card's rule
 * (`matchName`, AS19 S1) and its number is sent as the campaign Call log sends it to the same
 * reader, in full (MV60): this route is floored at `agency.supervise`, as the Call log is.
 */
/** A pause reason the contract lists, else null: a code off the closed list never reaches the wire (MV144). */
function pauseReasonOf(value: string | null): AgencyAutomationPauseReason | null {
  return value !== null && (AGENCY_AUTOMATION_PAUSE_REASONS as readonly string[]).includes(value)
    ? (value as AgencyAutomationPauseReason)
    : null;
}

/** The automation a run started and what it did (MV169, MV170). Its steps themselves are never on the wire. */
function automationOf(row: ActionRunLogRow, now: Date): NonNullable<AgencyAutomationRunRow['automation']> {
  const facts: RunLineFacts = {
    status: row.status, reason: row.reason, detail: wireRunDetail(row.reason, row.detail),
    steps: row.steps, waitingUntil: row.waiting_until,
    timezone: automationZone(row.contact_timezone, row.campaign_timezone), aboutCall: row.attempt_id !== null,
  };
  return {
    automation_id: row.automation_id, automation_name: plainName(row.automation_name), result: row.automation_result,
    line: automationRunLine(facts, now), waiting_until: iso(openWait(facts, now)),
  };
}

export function toAutomationRunRow(row: ActionRunLogRow, now: Date = new Date()): AgencyAutomationRunRow {
  return {
    id: row.id,
    rule_id: row.rule_id,
    rule_name: row.rule_name,
    trigger: row.trigger,
    action_kind: row.action_kind,
    call_type: row.call_type,
    status: row.status,
    reason: row.reason,
    detail: wireRunDetail(row.reason, row.detail),
    tries: row.tries,
    next_attempt_at: row.next_attempt_at.toISOString(),
    sent_at: iso(row.sent_at),
    finished_at: iso(row.finished_at),
    created_at: row.created_at.toISOString(),
    external_id: row.external_id,
    attempt_id: row.attempt_id,
    transition_at: iso(row.transition_at),
    pause_reason: pauseReasonOf(row.pause_reason),
    contact: row.contact_id && row.phone_e164
      ? { contact_id: row.contact_id, name: matchName(row.contact_context, row.name_display) ?? null, phone_e164: row.phone_e164 }
      : null,
    whatsapp: row.action_kind === 'whatsapp_template'
      ? { template_name: row.template_name, language: row.language, connection_id: row.connection_id }
      : null,
    automation: row.action_kind === 'run_automation' ? automationOf(row, now) : null,
  };
}
