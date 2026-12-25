/**
 * Reading a campaign's automation run log (`agency_action_runs`, 0080; `docs/integrations.md` §7,
 * "Routes and wire", MV56–MV63). The writes are `action-run.repository.ts`'s; this file only
 * reads, for `GET /proxy/agency/campaigns/:id/automation-runs`.
 *
 * ── One keyset, newest first ─────────────────────────────────────────────────
 * `(created_at DESC, id DESC)`, the call log's order and cursor (`keysetCondition`,
 * `toKeysetPage`, the cursor's microsecond timestamp). A campaign's runs walk
 * `idx_agency_action_runs_campaign (campaign_id, created_at)` backwards; one call's runs
 * (`attemptId`) walk `idx_agency_action_runs_attempt_created` (0081, MV61). The page is cut
 * first (`page` CTE, MATERIALIZED) and only its rows are joined to their call and contact.
 *
 * ── The Status filter reads the result (MV184) ───────────────────────────────
 * The filter compares the value a run is listed under (`automationListedAsSql`), which the badge names
 * too, on the campaign's rows as the page walks them: the stored `status` is not enough.
 *
 * ── What is never read (MV59) ──────────────────────────────────────────────
 * `payload` and `rule` are never selected whole: the payload's variables are the customer's
 * roster fields and number, and the rule's conditions and variable map name roster columns. The
 * SELECT picks the action's names out of them by key (template, language, connection, automation)
 * and the rule's `name`; `idempotency_key` is not selected. So a new key in either JSON cannot
 * reach the wire by being forgotten.
 *
 * Tenant and account are in the WHERE of every read, beside the campaign.
 */
import { getPool } from '@magick-agency/db';
import { keysetAtSql, type AgencyKeysetPosition } from '@magick-agency/domain/keyset-cursor';
import type { StoredRunStep } from '../../../agency/integrations/automation-run-line.js';
import type { CustomerNameDisplay } from '@magick-agency/domain/customer-name';
import type {
  AgencyActionRunStatus,
  AgencyAutomationActionKind,
  AgencyAutomationCallType,
  AgencyAutomationTriggerKind,
  AgencyKeysetPage,
} from '@magick-agency/contracts/agency';
import type { AgencyAutomationRunResult, AgencyAutomationRunStatusFilter } from '@magick-agency/contracts/api/agency/automation-runs';
import { automationListedAsSql, automationResultSql } from './automation-steps-sql.js';
import { keysetCondition, params, toKeysetPage } from './query-builders.js';
import { contactNameContextSql } from './sql-fragments.js';

/** The run log's filters, parsed at the edge (`parseAutomationRunsQuery`). */
export interface ActionRunLogFilters {
  statuses?: AgencyAutomationRunStatusFilter[];
  ruleId?: string;
  /** Inclusive bounds on `created_at`, the call log's convention. */
  from?: Date;
  to?: Date;
  /** One call's runs (MV61). */
  attemptId?: string;
}

export interface ActionRunLogInput {
  tenantId: string;
  accountId: string;
  campaignId: string;
  filters: ActionRunLogFilters;
  after?: AgencyKeysetPosition;
  limit: number;
}

/** One run as the log reads it: no payload, no rule, no idempotency key. */
export interface ActionRunLogRow {
  id: string;
  rule_id: string;
  rule_name: string | null;
  trigger: AgencyAutomationTriggerKind;
  call_type: AgencyAutomationCallType;
  action_kind: AgencyAutomationActionKind;
  status: AgencyActionRunStatus;
  reason: string | null;
  detail: string | null;
  tries: number;
  next_attempt_at: Date;
  sent_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  external_id: string | null;
  attempt_id: string | null;
  transition_at: Date | null;
  template_name: string | null;
  language: string | null;
  connection_id: string | null;
  automation_id: string | null;
  /** The automation's name, from the run's copy of the rule (MV174). */
  automation_name: string | null;
  /** A rendered `campaign.paused` run's pause reason, picked from its `data` by key (MV144). */
  pause_reason: string | null;
  /** What a started automation last reported, and the zones its times are written in (MV169, MV170). */
  steps: StoredRunStep[] | null;
  /** What it came to for the customer (MV184). */
  automation_result: AgencyAutomationRunResult | null;
  waiting_until: Date | null;
  contact_timezone: string | null;
  campaign_timezone: string | null;
  /** The call's roster contact, when the call and the contact are still there. */
  contact_id: string | null;
  phone_e164: string | null;
  /** The contact's name columns (`contactNameContextSql`); `matchName` reads them with `name_display`. */
  contact_context: Record<string, unknown> | null;
  name_display: CustomerNameDisplay | null;
}

/** The read's projection from the page's alias `r` (never `payload` or `rule` whole: module note). */
const RUN_LOG_COLUMNS = `r.id::text AS id, r.rule_id, NULLIF(btrim(r.rule->>'name'), '') AS rule_name,
  r.trigger, r.call_type, r.action_kind, r.status, r.reason, r.detail, r.tries, r.next_attempt_at,
  r.sent_at, r.finished_at, r.created_at, r.external_id, r.attempt_id::text AS attempt_id, r.transition_at,
  CASE WHEN r.action_kind = 'whatsapp_template'
       THEN COALESCE(r.payload->>'templateName', r.rule#>>'{action,template_name}') END AS template_name,
  CASE WHEN r.action_kind = 'whatsapp_template'
       THEN COALESCE(r.payload->>'language', r.rule#>>'{action,language}') END AS language,
  CASE WHEN r.action_kind = 'whatsapp_template'
       THEN COALESCE(r.payload->>'connectionId', r.rule#>>'{action,connection_id}') END AS connection_id,
  CASE WHEN r.action_kind = 'run_automation'
       THEN COALESCE(r.payload->>'automationId', r.rule#>>'{action,automation_id}') END AS automation_id,
  CASE WHEN r.action_kind = 'run_automation' THEN r.rule#>>'{action,automation_name}' END AS automation_name,
  r.steps, r.waiting_until, ${automationResultSql('r.')} AS automation_result,
  CASE WHEN r.trigger = 'campaign.paused' THEN r.payload#>>'{data,pause_reason}' END AS pause_reason`;

/**
 * The read's statement and its values (module note): exported so the plan test EXPLAINs exactly
 * what the route runs.
 */
export function actionRunLogStatement(input: ActionRunLogInput): { text: string; values: unknown[] } {
  const bind = params();
  const where = [
    `r.campaign_id = ${bind.add(input.campaignId)}::uuid`,
    `r.tenant_id = ${bind.add(input.tenantId)}::uuid`,
    `r.account_id = ${bind.add(input.accountId)}::uuid`,
  ];
  const f = input.filters;
  if (f.attemptId) where.push(`r.attempt_id = ${bind.add(f.attemptId)}::uuid`);
  if (f.statuses && f.statuses.length > 0) where.push(`${automationListedAsSql('r.')} = ANY(${bind.add(f.statuses)}::text[])`);
  if (f.ruleId) where.push(`r.rule_id = ${bind.add(f.ruleId)}`);
  if (f.from) where.push(`r.created_at >= ${bind.add(f.from)}::timestamptz`);
  if (f.to) where.push(`r.created_at <= ${bind.add(f.to)}::timestamptz`);
  if (input.after) where.push(keysetCondition(input.after, 'r', bind));
  const limit = bind.add(input.limit + 1);
  // One call's runs are read off 0081's index in its order (`attempt_id` fixed, so the sort is the
  // index's); a campaign's off 0080's campaign index, backwards.
  const text = `WITH page AS MATERIALIZED (
       SELECT r.id, r.campaign_id, r.tenant_id, r.attempt_id, r.created_at, ${keysetAtSql('r.created_at')} AS cursor_at
         FROM agency_action_runs r
        WHERE ${where.join(' AND ')}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${limit}
     )
     SELECT ${RUN_LOG_COLUMNS}, p.cursor_at,
            ct.id::text AS contact_id, ct.phone_e164, ct.timezone AS contact_timezone, cam.default_timezone AS campaign_timezone,
            ${contactNameContextSql('ct', 'cam')} AS contact_context, cam.context_display AS name_display
       FROM page p
       JOIN agency_action_runs r ON r.id = p.id
       JOIN agency_campaigns cam ON cam.id = p.campaign_id
       LEFT JOIN agency_call_attempts a
              ON a.id = p.attempt_id AND a.campaign_id = p.campaign_id AND a.tenant_id = p.tenant_id
       LEFT JOIN agency_contacts ct ON ct.id = a.contact_id
      ORDER BY p.created_at DESC, p.id DESC`;
  return { text, values: bind.values };
}

export class ActionRunLogRepository {
  /** One page of a campaign's runs, newest first (module note). */
  async listForCampaign(input: ActionRunLogInput): Promise<AgencyKeysetPage<ActionRunLogRow>> {
    const { text, values } = actionRunLogStatement(input);
    const { rows } = await getPool().query<ActionRunLogRow & { cursor_at: string }>(text, values);
    return toKeysetPage(rows, input.limit, ({ cursor_at: _cursor, ...row }) => {
      void _cursor;
      return row;
    });
  }
}

export const actionRunLogRepository = new ActionRunLogRepository();
