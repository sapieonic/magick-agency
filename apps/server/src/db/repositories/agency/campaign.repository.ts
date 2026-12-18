/**
 * `AgencyCampaignRepository`: campaign rows, their lifecycle and the reads that
 * hang off one campaign. The retry and dashboard bodies live in
 * `campaign-retry.ts` and `campaign-stats.ts`; the methods here delegate.
 */
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import type { PoolClient } from 'pg';
import { UUID_RE } from '../../../utils/uuid.js';
import { AGENCY_CAMPAIGN_ARCHIVABLE_STATUSES } from '@magick-agency/contracts/api/agency/agency-campaign';
import {
  AGENCY_CAMPAIGN_TERMINAL_STATUSES,
  type AgencyCampaignDependent,
  type AgencyCampaignRecord,
  type CarrierAccountPauseReason,
} from '../../models/agency.model.js';
import {
  AGENCY_CAMPAIGN_COLUMN_DEFAULTS,
  AGENCY_CONTACT_ASSIGNMENT_DEFAULTS,
  AGENCY_CALL_TONES_DEFAULT,
  AGENCY_PHONE_DISPLAY_DEFAULT,
  AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS,
  type AgencyAgentVisibility,
} from '@magick-agency/contracts/agency';
import type { AgencyCampaignTemplateSource } from '@magick-agency/contracts/api/agency/campaign-templates';
import type {
  AgencyAssignmentMode,
  AgencyPhoneDisplay,
  AgencyCallbackFallback,
  AgencyCampaignActor,
  AgencyCampaignLineage,
  AgencyDiallingMode,
  AgencyNoAgentAction,
  AgencyOnUnstaff,
} from '@magick-agency/contracts/agency';
import { DEFAULT_ABANDONMENT_CEILING_PCT } from '../../../agency/campaign-thresholds.js';
import { DEFAULT_ABANDONMENT_GRACE_MS } from '@magick-agency/domain/abandonment-predicate';
import { CAMPAIGN_INSERT_COLUMNS_SQL } from './sql-fragments.js';
import { iso } from './projections.js';
import { createRetryCampaign, previewRetry } from './campaign-retry.js';
import { campaignHealthInputs, campaignStats, campaignStatsSeries, floorSignatures } from './campaign-stats.js';
import { publishPacingInvalidation } from '../../../agency/pacing/invalidation-bus.js';
import { trackActionRunCancelled } from '@magick-agency/observability/metrics/agency';
import { safeEmit } from '../../../utils/safe-emit.js';
import { cancelWaitingRunsForCampaign } from './action-run-cancel-sql.js';

/**
 * Every write to a campaign row goes out as `campaign_changed`, so a pacing leader's
 * cached row is dropped and the campaign ticks in full on the next round
 * (`pacing/invalidation-bus.ts`). After the autocommitted UPDATE, so the woken tick
 * reads the new row. Only when a row was written: a guard that matched nothing
 * changed nothing.
 */
/** The campaign row's rules as the hook's gate reads them, before the change's transaction (MV130). */
export interface CampaignTransitionGateRow {
  tenant_id: string;
  account_id: string | null;
  automation_rules: unknown;
}

/**
 * The campaign triggers' hook (docs/integrations.md MV130), registered at boot by
 * `bootstrap/agency.ts` (`agency/integrations/transition-hook.ts`'s): this repository asks it at
 * every status change and holds none of its rules. Unset (a test that does not register it): no
 * hook, and every change is the statement it always was.
 */
export interface CampaignTransitionHook {
  /** Whether reaching `to` fires a campaign trigger at all (`paused`, `stopped`, `completed`). */
  fires(to: string): boolean;
  /**
   * Before the change's transaction: whether the hook runs for this change. `campaign` is the row's
   * rules as read, `readFailed` the read's error when it failed (fail open). No rule that may fire:
   * false, with no flag read. Never throws by contract; a throw is caught as a failure.
   */
  gate(id: string, to: string, campaign: CampaignTransitionGateRow | undefined, readFailed: unknown): Promise<boolean>;
  /** Inside the transaction, after the change landed and after the Stop's cancel: the runs, behind a savepoint. */
  enqueue(client: Pick<PoolClient, 'query'>, row: AgencyCampaignRecord, to: string): Promise<unknown>;
  /** A gate that threw: logged and counted on its site; the change goes ahead without its runs. */
  failed(err: unknown, id: string, to: string): void;
}

let campaignTransitionHook: CampaignTransitionHook | null = null;

/** Register (or, with null, clear) the campaign triggers' hook ({@link CampaignTransitionHook}). */
export function setCampaignTransitionHook(hook: CampaignTransitionHook | null): void {
  campaignTransitionHook = hook;
}

function announceCampaignChanged(row: AgencyCampaignRecord | null | undefined): void {
  if (row) publishPacingInvalidation({ type: 'campaign_changed', campaignId: row.id });
}

/**
 * The columns {@link AgencyCampaignRepository.update} may write. Deliberately not
 * `status` — lifecycle is `transitionStatus` only.
 */
const CAMPAIGN_PATCHABLE_COLUMNS: ReadonlySet<string> = new Set([
  'name', 'caller_ids', 'telephony_provider',
  // The tenant carrier credential (0002). Patchable with the provider, and `null`
  // legitimately moves the campaign back to the service's own account. The PATCH route
  // judges the pair (`carrierRejected`); the composite FK refuses a mismatched one.
  'telephony_credential_id',
  'calling_window_start', 'calling_window_end', 'calling_days', 'default_timezone',
  'wrapup_seconds', 'wrapup_auto_return', 'retry_policy', 'disposition_catalog',
  'break_reasons',
  // Automatic outcomes for unanswered calls (0022). An operator setting, patchable at any
  // status; the dialer reads it from the campaign row it settles with.
  'outcome_dispositions',
  // Automation rules (0079, MV33): an operator setting, patchable at any status, replaced whole.
  // Phase 2's enqueue reads it from the campaign row when a call ends or the campaign transitions.
  'automation_rules',
  // Wrap-up redial (0008). An operator setting like `wrapup_auto_return`, so it is
  // patchable at any status; a session reads it at join (the bootstrap).
  'allow_wrapup_redial',
  // Inbound calls (0024, docs/inbound.md §4.1): an operator setting, patchable at any status;
  // the answer webhook reads it from the campaign row when it identifies a caller.
  'inbound_sticky_enabled',
  // Contact assignment and agent-led retry (0009). Operator settings, patchable at any
  // status like `allow_wrapup_redial` — except `assignment_mode`, whose status rule
  // (draft or paused only) is the PATCH route's, not this allow-list's.
  'assignment_mode', 'on_unstaff', 'callback_owner_grace_minutes', 'callback_fallback',
  'allow_agent_retry', 'agent_retry_rounds', 'agent_retry_cooldown_minutes',
  'context_display', 'record_calls', 'analysis_profile_id',
  // The abandonment ceiling is an operator setting, so it is
  // patchable on a live campaign. NOT nullable — the column is NOT NULL with
  // a DEFAULT, so "unset it" means "put it back to the default", which the
  // caller expresses by sending the default rather than by sending null.
  'abandonment_ceiling_pct',
  // The abandonment grace (0075, AG2), patchable at any status like the ceiling and NOT nullable
  // the same way. A change reaches new attempts only: each is stamped with it as it is created.
  'abandonment_grace_ms',
  // The abandon announcement. Patchable, and `null` legitimately clears it back to
  // "hang up without an apology" — so this key must survive `v === undefined`
  // filtering in `update()`, which it does, and must not be defaulted anywhere.
  'abandon_announcement_id',
  // Agent station (0056, BE-2): each agent's daily target, patchable at any status. `null`
  // clears it (no target), so it must survive the `v === undefined` filter, which it does.
  'daily_target_calls',
  // Agent station (BE-8, 0056): the script, an operator setting patchable at any status; a
  // session reads it at join (the bootstrap). JSONB, so it is in the list below too.
  'agent_script',
  // Agent station (AS9, 0056): how the station shows the customer's number; an operator setting
  // patchable at any status, read by a session at join (the bootstrap).
  'phone_display',
  // Agent station (AS24, 0103): whether the campaign's call tones play; an operator setting
  // patchable at any status, read by a session at join (the bootstrap).
  'call_tones',
  // What agents can see (AV, 0104): an operator setting patchable at any status, replaced whole,
  // read when an agent's frame or read is built (`src/agency/visibility/policy.ts`).
  'agent_visibility',
  // Predictive dialling (0096, docs/predictive.md §5): operator settings. `dialling_mode` changes
  // only while draft or paused, and the conditions a predictive campaign needs are checked, by the
  // PATCH route (`predictive/conditions.ts`), not this allow-list; the others are patchable at any
  // status, read by pacing from the campaign row each tick. None is nullable.
  'dialling_mode', 'predictive_ceiling', 'predictive_target_abandoned_pct', 'predictive_min_agents',
  'no_agent_action', 'machine_detection',
]);

/**
 * The patchable columns that are JSONB, which `update()` binds as `JSON.stringify`
 * text cast `::jsonb`.
 *
 * Every JSONB column in {@link CAMPAIGN_PATCHABLE_COLUMNS} must be here. A JS array
 * bound raw is serialised by node-pg as a Postgres ARRAY literal, which a jsonb
 * column refuses (`22P02`); `break_reasons` was missing, so every PATCH carrying a
 * non-empty list 500'd and an empty one (`{}`, a jsonb object) failed
 * `ck_agency_campaign_break_reasons`. Pinned on a real database by
 * `agency-campaign-update.test.ts`.
 */
const CAMPAIGN_JSONB_COLUMNS: ReadonlySet<string> = new Set([
  'retry_policy', 'disposition_catalog', 'context_display', 'break_reasons', 'outcome_dispositions',
  'agent_script', 'automation_rules', 'agent_visibility',
]);

/** The UPDATE for a patch (its patchable columns only), or null when it names none. */
function campaignUpdateStatement(id: string, patch: Record<string, unknown>): { text: string; values: unknown[] } | null {
  const sets: string[] = [];
  const values: unknown[] = [id];
  for (const [k, v] of Object.entries(patch)) {
    if (!CAMPAIGN_PATCHABLE_COLUMNS.has(k) || v === undefined) continue;
    const json = CAMPAIGN_JSONB_COLUMNS.has(k);
    values.push(json ? JSON.stringify(v) : v);
    sets.push(`${k} = $${values.length}${json ? '::jsonb' : ''}`);
  }
  if (sets.length === 0) return null;
  return { text: `UPDATE agency_campaigns SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, values };
}

/**
 * The hold's pause condition (docs/tenant-access.md TA7): the campaign's tenant still has its
 * hold row (`0101_tenant_access.sql`; no row means active). Read in the pause's own statement, so
 * the pause and the hold agree: a pause decided from a gate read that a restore has since
 * overtaken writes nothing.
 */
const HELD_TENANT_CONDITION = `
          AND EXISTS (SELECT 1 FROM tenant_access ta
                       WHERE ta.tenant_id = agency_campaigns.tenant_id AND ta.level = 'read_only')`;

export class AgencyCampaignRepository {
  /**
   * Agent station AS9: the stored `phone_display` of each of `ids` in the tenant and account (the
   * agent's own My calls marks each row with its campaign's). One read on the primary key; an id
   * not in the scope is absent.
   */
  async phoneDisplays(tenantId: string, accountId: string, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const { rows } = await getPool().query<{ id: string; phone_display: string }>(
      `SELECT id, phone_display FROM agency_campaigns
        WHERE id = ANY($3::uuid[]) AND tenant_id = $1::uuid AND account_id = $2::uuid`,
      [tenantId, accountId, [...ids]],
    );
    return new Map(rows.map((r) => [r.id, r.phone_display]));
  }

  /**
   * AV14: the stored `phone_display` of each campaign of the account the agent has worked (a
   * station session on it, which every attempt of theirs is reserved through), whatever its
   * status: the campaigns `my-attempts` can list. Distinct values; the caller judges each by the
   * policy (`masksNumbersFor`, an unknown value masking).
   */
  async agentCampaignPhoneDisplays(tenantId: string, accountId: string, userId: string): Promise<string[]> {
    const { rows } = await getPool().query<{ phone_display: string }>(
      `SELECT DISTINCT g.phone_display FROM agency_campaigns g
        WHERE g.tenant_id = $1::uuid AND g.account_id = $2::uuid
          AND EXISTS (SELECT 1 FROM agency_agent_sessions s
                       WHERE s.campaign_id = g.id AND s.agent_user_id = $3::uuid)`,
      [tenantId, accountId, userId],
    );
    return rows.map((r) => r.phone_display);
  }

  /**
   * Whether campaign `id` is the tenant's AND the account's, whatever its status (archived
   * included): one probe on the primary key, no row read. `id` is a UUID (validated at the edge).
   */
  async existsInAccount(tenantId: string, accountId: string, id: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      'SELECT 1 FROM agency_campaigns WHERE id = $1::uuid AND tenant_id = $2::uuid AND account_id = $3::uuid',
      [id, tenantId, accountId],
    );
    return (rowCount ?? 0) > 0;
  }

  async findById(id: string): Promise<AgencyCampaignRecord | null> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      'SELECT * FROM agency_campaigns WHERE id = $1',
      [id],
    );
    return rows[0] ?? null;
  }

  async create(input: {
    tenant_id: string; account_id: string; name: string; caller_ids: string[];
    telephony_provider?: string;
    /** The tenant carrier credential it dials on; null/omitted = the service's own account. */
    telephony_credential_id?: string | null;
    calling_window_start?: string; calling_window_end?: string;
    calling_days?: number[]; default_timezone?: string;
    wrapup_seconds?: number; wrapup_auto_return?: boolean; allow_wrapup_redial?: boolean;
    retry_policy?: unknown; disposition_catalog?: unknown; context_display?: unknown;
    break_reasons?: unknown;
    record_calls?: boolean; analysis_profile_id?: string | null; created_by?: string | null;
    abandon_announcement_id?: string | null;
    abandonment_ceiling_pct?: number;
    /** The abandonment grace in ms (0075). Omitted ⇒ `DEFAULT_ABANDONMENT_GRACE_MS`, the column DEFAULT. */
    abandonment_grace_ms?: number;
    assignment_mode?: AgencyAssignmentMode; on_unstaff?: AgencyOnUnstaff;
    callback_owner_grace_minutes?: number; callback_fallback?: AgencyCallbackFallback;
    allow_agent_retry?: boolean; agent_retry_rounds?: number; agent_retry_cooldown_minutes?: number;
    outcome_dispositions?: unknown;
    /** Omitted ⇒ `true`, the column DEFAULT (0024). */
    inbound_sticky_enabled?: boolean;
    /** Agent station (0056, BE-2). Omitted or null ⇒ NULL, no target. */
    daily_target_calls?: number | null;
    /** Agent station (0056, AS9). Omitted ⇒ `'full'`, the column DEFAULT. */
    phone_display?: AgencyPhoneDisplay;
    /** Agent station (0103, AS24). Omitted ⇒ `true`, the column DEFAULT (`AGENCY_CALL_TONES_DEFAULT`). */
    call_tones?: boolean;
    /** What agents can see (0104, AV), already checked. Omitted ⇒ `{}`, the column DEFAULT (every key its default). */
    agent_visibility?: AgencyAgentVisibility;
    /** Agent station (0056, BE-8), already normalised (`normalizeAgentScript`). Omitted ⇒ `{}`, no script. */
    agent_script?: unknown;
    /** Campaign templates (0067, CT9): the template it was made from. Omitted or null ⇒ NULL, made without one. */
    template_source?: AgencyCampaignTemplateSource | null;
    /** Automation rules (0079, MV33), already validated. Omitted ⇒ `[]`, none. */
    automation_rules?: unknown;
    /**
     * Predictive dialling (0096, docs/predictive.md §5), already validated and its conditions
     * checked. Each omitted ⇒ its column DEFAULT (`AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS`): power.
     */
    dialling_mode?: AgencyDiallingMode;
    predictive_ceiling?: number;
    predictive_target_abandoned_pct?: number;
    predictive_min_agents?: number;
    no_agent_action?: AgencyNoAgentAction;
    machine_detection?: boolean;
  }, opts: { client?: PoolClient } = {}): Promise<AgencyCampaignRecord> {
    // ── Every placeholder carries its column's type ──────────────────────────────
    //
    // A `$n` inside `COALESCE(...)` gets no type from the target column: COALESCE
    // resolves its own result type from its arguments alone, and an untyped
    // placeholder beside an untyped quoted literal makes both `text`, which Postgres
    // will not assign to a TIME or SMALLINT[] column. That 42804 made campaign
    // creation fail outright in 1.73.1 on `calling_window_start`. So every setting's
    // placeholder is cast to its column's type, COALESCEd or not, which is the safe
    // spelling whatever surrounds it. `update()` is unaffected: it writes
    // `col = $n`, so the column supplies the type.
    //
    // ── The defaults are the contract's, applied here in JS ─────────────────────
    // An omitted setting is bound as its column DEFAULT from the contract's one
    // declaration (`AGENCY_CAMPAIGN_COLUMN_DEFAULTS`, `AGENCY_CONTACT_ASSIGNMENT_DEFAULTS`,
    // `AGENCY_PHONE_DISPLAY_DEFAULT`, `DEFAULT_ABANDONMENT_CEILING_PCT`), never restated
    // as a SQL literal: campaign templates' built-in settings read the same constants,
    // and `campaign-template-repository.test.ts` pins each one to the column DEFAULT.
    // Each placeholder still carries its column's type. Only the JSONB columns'
    // empty values (`'{}'`, `'[]'`) stay COALESCEd in SQL: they are "nothing", not a choice.
    // With `client`, on the caller's transaction ({@link createLocked}).
    const { rows } = await (opts.client ?? getPool()).query<AgencyCampaignRecord>(
      `INSERT INTO agency_campaigns
         (${CAMPAIGN_INSERT_COLUMNS_SQL}, daily_target_calls, phone_display, agent_script, template_source,
          automation_rules, call_tones, agent_visibility)
       VALUES ($1,$2,$3,$4,$5::varchar,
               $6::time,$7::time,$8::smallint[],$9::varchar,
               $10::integer,$11::boolean,COALESCE($12,'{}')::jsonb,COALESCE($13,'[]')::jsonb,
               COALESCE($14,'{}')::jsonb,COALESCE($15,'[]')::jsonb,$16::boolean,$17,$18,
               $19, $20, $21::boolean,
               $22::varchar,$23::varchar,$24::integer,
               $25::varchar,$26::boolean,$27::smallint,
               $28::integer,$29::uuid,COALESCE($30::jsonb,'{}'::jsonb),$31::boolean,$32::integer,
               $33::varchar,$34::double precision,$35::double precision,$36::integer,
               $37::varchar,$38::boolean,
               $39::integer,$40::varchar,COALESCE($41::jsonb,'{}'::jsonb),$42::jsonb,
               COALESCE($43::jsonb,'[]'::jsonb),$44::boolean,COALESCE($45::jsonb,'{}'::jsonb))
       RETURNING *`,
      [
        input.tenant_id, input.account_id, input.name, input.caller_ids,
        input.telephony_provider ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider,
        input.calling_window_start ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_window_start,
        input.calling_window_end ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_window_end,
        input.calling_days ?? [...AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_days],
        input.default_timezone ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.default_timezone,
        input.wrapup_seconds ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.wrapup_seconds,
        input.wrapup_auto_return ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.wrapup_auto_return,
        input.retry_policy ? JSON.stringify(input.retry_policy) : null,
        input.disposition_catalog ? JSON.stringify(input.disposition_catalog) : null,
        input.context_display ? JSON.stringify(input.context_display) : null,
        input.break_reasons ? JSON.stringify(input.break_reasons) : null,
        input.record_calls ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.record_calls,
        input.analysis_profile_id ?? null, input.created_by ?? null,
        input.abandon_announcement_id ?? null,
        // NOT a SQL COALESCE to a literal, unlike its neighbours above: the
        // column's DEFAULT and this fallback are the SAME constant, so the
        // default is applied from the one exported value rather than restated as
        // a third copy in SQL. `?? `, not `||`, so an explicit 0 would still
        // reach the CHECK and be refused rather than silently become 3.
        input.abandonment_ceiling_pct ?? DEFAULT_ABANDONMENT_CEILING_PCT,
        // The column's DEFAULT (`false`, 0008).
        input.allow_wrapup_redial ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.allow_wrapup_redial,
        // The 0009 column DEFAULTs (`AGENCY_CONTACT_ASSIGNMENT_DEFAULTS`).
        input.assignment_mode ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.assignment_mode,
        input.on_unstaff ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.on_unstaff,
        input.callback_owner_grace_minutes ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.callback_owner_grace_minutes,
        input.callback_fallback ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.callback_fallback,
        input.allow_agent_retry ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.allow_agent_retry,
        input.agent_retry_rounds ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.agent_retry_rounds,
        input.agent_retry_cooldown_minutes ?? AGENCY_CONTACT_ASSIGNMENT_DEFAULTS.agent_retry_cooldown_minutes,
        // The tenant carrier credential it dials on (0002); NULL = the service's own account.
        input.telephony_credential_id ?? null,
        // Automatic outcomes (0022). Omitted ⇒ `{}`, the column DEFAULT: nothing mapped.
        input.outcome_dispositions ? JSON.stringify(input.outcome_dispositions) : null,
        // Inbound sticky routing (0024). Omitted ⇒ `true`, the column DEFAULT.
        input.inbound_sticky_enabled ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.inbound_sticky_enabled,
        // The abandonment grace (0075). Omitted ⇒ the column DEFAULT, from the one constant.
        input.abandonment_grace_ms ?? DEFAULT_ABANDONMENT_GRACE_MS,
        // Predictive dialling (0096). Omitted ⇒ the column DEFAULTs, from the contract's one
        // declaration: power, 2.0 per free agent, 2%, 10 agents, the static audio, no detection.
        input.dialling_mode ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.dialling_mode,
        input.predictive_ceiling ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_ceiling,
        input.predictive_target_abandoned_pct ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_target_abandoned_pct,
        input.predictive_min_agents ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.predictive_min_agents,
        input.no_agent_action ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.no_agent_action,
        input.machine_detection ?? AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS.machine_detection,
        // The agent station's settings (0056): outside the shared column list, so the retry
        // create's positions do not move (it copies the parent's itself). The target NULL (none),
        // the number display `'full'` and the script `{}` (none) when omitted: the column DEFAULTs.
        input.daily_target_calls ?? null,
        input.phone_display ?? AGENCY_PHONE_DISPLAY_DEFAULT,
        input.agent_script !== undefined ? JSON.stringify(input.agent_script) : null,
        // Campaign templates (0067, CT9): the record of the template it was made from, or NULL.
        input.template_source ? JSON.stringify(input.template_source) : null,
        // Automation rules (0079, MV33): outside the shared column list like the station's settings.
        // Omitted ⇒ `[]`, the column DEFAULT: no rules.
        input.automation_rules !== undefined ? JSON.stringify(input.automation_rules) : null,
        // Agent station (0103, AS24): outside the shared column list like the station's other
        // settings. Omitted ⇒ `true`, the column DEFAULT, from the contract's one constant.
        input.call_tones ?? AGENCY_CALL_TONES_DEFAULT,
        // What agents can see (0104, AV): outside the shared column list like the station's other
        // settings. Omitted ⇒ `{}`, the column DEFAULT: every key its default.
        input.agent_visibility !== undefined ? JSON.stringify(input.agent_visibility) : null,
      ],
    );
    return rows[0]!;
  }

  /**
   * {@link create} in one transaction that first asks `refuse(client)`: a non-null answer is
   * returned as `{ refused }` and nothing is written; otherwise the INSERT runs on that client
   * (`{ row }`). For a check that must hold at the write against rows `refuse` locks: the
   * service account's pinned caller IDs (CR9, `servicePinnedRefusalLocked`), which a number's
   * move onto a tenant's account either committed before, and is seen, or waits for.
   */
  async createLocked<R>(
    input: Parameters<AgencyCampaignRepository['create']>[0],
    refuse: (client: PoolClient) => Promise<R | null>,
  ): Promise<{ row: AgencyCampaignRecord } | { refused: R }> {
    return withTransaction(async (client): Promise<{ row: AgencyCampaignRecord } | { refused: R }> => {
      const refused = await refuse(client);
      if (refused !== null) return { refused };
      return { row: await this.create(input, { client }) };
    }, { pool: getPool() });
  }

  /** What a retry selector would seed, without seeding it; see {@link previewRetry}. */
  async retryPreview(...args: Parameters<typeof previewRetry>): ReturnType<typeof previewRetry> {
    return previewRetry(...args);
  }

  /** Create a retry campaign and seed its roster, all or nothing; see {@link createRetryCampaign}. */
  async retryFromCampaign(
    input: Parameters<typeof createRetryCampaign>[1],
  ): ReturnType<typeof createRetryCampaign> {
    return createRetryCampaign(this, input);
  }

  /**
   * The campaign a spent retry idempotency key already created, if any.
   *
   * Scoped to tenant AND account, matching the index's scope.
   * Both halves matter and for different reasons: a key from another tenant is a
   * different intent that happens to collide, and a key from a sibling ACCOUNT is
   * a different customer's desk — answering it with this row would hand that
   * account's caller IDs, name and selector to a caller who may not read them,
   * and would refuse them a retry of their own. The caller passes the PARENT's
   * tenant and account, and the parent reached this call through `requireOwned`,
   * so those are the authenticated caller's own scope rather than a hint.
   */
  async findByRetryIdempotencyKey(
    tenantId: string,
    accountId: string,
    key: string,
  ): Promise<AgencyCampaignRecord | null> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      `SELECT * FROM agency_campaigns
        WHERE tenant_id = $1 AND account_id = $2 AND retry_idempotency_key = $3`,
      [tenantId, accountId, key],
    );
    return rows[0] ?? null;
  }

  /**
   * Every pass of one campaign — `GET /agency-campaigns/:id/lineage`.
   *
   * ── `COALESCE(root_campaign_id, id)`, on BOTH sides ───────────────────────
   *
   * `root_campaign_id` is deliberately left NULL on a generation-0
   * campaign (stamping it would need a trigger on `agency_campaigns` or a backfill
   * that restamps `updated_at` on every row, and unlike the contacts case this
   * read is not on the dial hot path). So the chain head is
   * `COALESCE(root_campaign_id, id)` — for the campaign the caller named AND for
   * every candidate row — and spelling it only on one side silently returns a
   * chain of one for every parent.
   *
   * ── A campaign in no chain answers with ITSELF, not a 404 ─────────────────
   *
   * `COALESCE(root, id) = own id` matches the row itself, so the ordinary case
   * falls out of the same query with no branch. The supervisor's header renders
   * this strip unconditionally; a 404 would make the console branch on a
   * distinction the payload already carries in its length.
   *
   * Tenant- and account-scoped like every other campaign read, and the scoping is
   * what bounds the scan: there is no index on `root_campaign_id` (an account holds campaigns in the hundreds and an expression
   * comparison would not use one anyway).
   */
  async campaignLineage(
    tenantId: string,
    accountId: string,
    campaignId: string,
  ): Promise<AgencyCampaignLineage | null> {
    const { rows } = await getPool().query<{
      id: string;
      name: string;
      status: AgencyCampaignRecord['status'];
      retry_generation: number;
      parent_campaign_id: string | null;
      contacts_total: number;
      created_at: Date;
      started_at: Date | null;
      ended_at: Date | null;
      root_campaign_id: string;
    }>(
      `WITH anchor AS (
         SELECT COALESCE(root_campaign_id, id) AS root
           FROM agency_campaigns
          WHERE id = $1 AND tenant_id = $2 AND account_id = $3
       )
       SELECT c.id, c.name, c.status, c.retry_generation, c.parent_campaign_id,
              c.contacts_total, c.created_at, c.started_at, c.ended_at,
              a.root AS root_campaign_id
         FROM agency_campaigns c, anchor a
        WHERE COALESCE(c.root_campaign_id, c.id) = a.root
          AND c.tenant_id = $2 AND c.account_id = $3
        ORDER BY c.retry_generation, c.created_at`,
      [campaignId, tenantId, accountId],
    );

    // Empty means the anchor matched nothing — the campaign was deleted between
    // the route's ownership check and this read. It cannot mean "a campaign with
    // no chain", because such a campaign is its own chain of one.
    const root = rows[0]?.root_campaign_id;
    if (!root) return null;

    return {
      root_campaign_id: root,
      campaigns: rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        retry_generation: row.retry_generation,
        parent_campaign_id: row.parent_campaign_id,
        contacts_total: row.contacts_total,
        created_at: iso(row.created_at) ?? '',
        started_at: iso(row.started_at),
        ended_at: iso(row.ended_at),
      })),
    };
  }

  /**
   * One page of the account's campaigns, newest first, with the matching total.
   *
   * `statuses` narrows both the page and the total. The console uses it to read
   * every started-and-not-finished campaign however old it is, while the rest of
   * the history stays a page at a time. Omitted (or empty) is every status.
   *
   * `archived` narrows both as well (AR3): `false` (the default) is the campaigns that are not
   * archived, the Campaigns page and every picker; `true` is only the archived ones, newest
   * archived first, the Archived campaigns screen.
   */
  async list(
    tenantId: string,
    accountId: string,
    limit: number,
    offset: number,
    statuses?: readonly string[],
    archived = false,
  ): Promise<{ rows: AgencyCampaignRecord[]; total: number }> {
    const pool = getPool();
    const only = statuses && statuses.length > 0 ? [...statuses] : null;
    // Spelled out rather than built from `archived`: the two predicates are fixed text, never input.
    const archivedClause = archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL';
    const order = archived ? 'archived_at DESC, id DESC' : 'created_at DESC, id DESC';
    const [list, count] = await Promise.all([
      pool.query<AgencyCampaignRecord>(
        `SELECT * FROM agency_campaigns WHERE tenant_id = $1 AND account_id = $2
          AND ($5::text[] IS NULL OR status = ANY($5::text[]))
          AND ${archivedClause}
          ORDER BY ${order} LIMIT $3 OFFSET $4`,
        [tenantId, accountId, limit, offset, only],
      ),
      pool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM agency_campaigns WHERE tenant_id = $1 AND account_id = $2
          AND ($3::text[] IS NULL OR status = ANY($3::text[]))
          AND ${archivedClause}`,
        [tenantId, accountId, only],
      ),
    ]);
    return { rows: list.rows, total: Number(count.rows[0]?.n ?? 0) };
  }

  /**
   * Archive a draft or stopped campaign (AR2): stamp `archived_at` and who did it. One
   * conditional UPDATE, so it cannot race Start: `transitionStatus` requires `archived_at IS NULL`
   * and this requires the status, and whichever commits second re-reads the row and matches
   * nothing. `null` when the row is not archivable as it stands now (moved, already archived, or
   * gone); the route re-reads it to say which.
   */
  async archive(
    id: string,
    actor: AgencyCampaignActor | null,
  ): Promise<AgencyCampaignRecord | null> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      `UPDATE agency_campaigns
          SET archived_at = now(), archived_by_user_id = $2, archived_by_name = $3, updated_at = now()
        WHERE id = $1 AND archived_at IS NULL AND status = ANY($4::text[])
      RETURNING *`,
      [id, actor?.user_id ?? null, actor?.name ?? null, [...AGENCY_CAMPAIGN_ARCHIVABLE_STATUSES]],
    );
    announceCampaignChanged(rows[0]);
    return rows[0] ?? null;
  }

  /**
   * Restore an archived campaign (AR4): clear `archived_at` and who archived it. Its status was
   * never changed, so it returns to the Campaigns page as the draft or stopped campaign it was.
   * `null` when it is not archived (or gone).
   */
  async unarchive(id: string): Promise<AgencyCampaignRecord | null> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      `UPDATE agency_campaigns
          SET archived_at = NULL, archived_by_user_id = NULL, archived_by_name = NULL, updated_at = now()
        WHERE id = $1 AND archived_at IS NOT NULL
      RETURNING *`,
      [id],
    );
    announceCampaignChanged(rows[0]);
    return rows[0] ?? null;
  }

  /**
   * Home's campaigns (decision B28a, `GET /proxy/agency/home`): the account's campaigns in
   * `statuses`, ordered by their place in that list and then newest first (the Campaigns page's
   * order: an active campaign has no `ended_at`, so its tie-break is the list's own newest
   * first), the first `cap` of them; how many there were before the cap; and whether the account
   * has any campaign at all, in any status. Three reads in parallel, each bounded.
   */
  async listForHome(
    tenantId: string,
    accountId: string,
    statuses: readonly string[],
    cap: number,
  ): Promise<{ rows: AgencyCampaignRecord[]; activeTotal: number; anyCampaign: boolean }> {
    const pool = getPool();
    const only = [...statuses];
    const [list, counts] = await Promise.all([
      pool.query<AgencyCampaignRecord>(
        `SELECT * FROM agency_campaigns WHERE tenant_id = $1 AND account_id = $2
          AND status = ANY($3::text[])
          ORDER BY array_position($3::text[], status::text), created_at DESC, id DESC LIMIT $4`,
        [tenantId, accountId, only, cap],
      ),
      pool.query<{ active: string; any: boolean }>(
        `SELECT (SELECT COUNT(*) FROM agency_campaigns WHERE tenant_id = $1 AND account_id = $2
                   AND status = ANY($3::text[]))::text AS active,
                EXISTS (SELECT 1 FROM agency_campaigns WHERE tenant_id = $1 AND account_id = $2) AS any`,
        [tenantId, accountId, only],
      ),
    ]);
    const row = counts.rows[0];
    return { rows: list.rows, activeTotal: Number(row?.active ?? 0), anyCampaign: row?.any === true };
  }

  /**
   * The campaigns a soft-phone call may be logged to (docs/softphone.md §6, bootstrap):
   * the account's campaigns in `statuses`, and — with `staffedUserId` — only those the
   * user is actively staffed on, newest first, at most `limit`. The staffing filter is
   * IN the statement, before the cap, so an agent's campaigns are never cut by the
   * account's newer ones (`uq_agency_campaign_agent_active_campaign` serves the probe).
   */
  async listSoftphoneTaggable(
    tenantId: string,
    accountId: string,
    opts: { statuses: readonly string[]; staffedUserId: string | null; limit: number },
  ): Promise<AgencyCampaignRecord[]> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      `SELECT c.* FROM agency_campaigns c
        WHERE c.tenant_id = $1::uuid AND c.account_id = $2::uuid
          AND c.status = ANY($3::text[])
          AND ($4::uuid IS NULL OR EXISTS (
                SELECT 1 FROM agency_campaign_agents a
                 WHERE a.tenant_id = $1::uuid AND a.user_id = $4::uuid
                   AND a.campaign_id = c.id AND a.unassigned_at IS NULL))
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $5`,
      [tenantId, accountId, [...opts.statuses], opts.staffedUserId, opts.limit],
    );
    return rows;
  }

  /**
   * Patch mutable configuration. Deliberately cannot write `status` — lifecycle is
   * {@link transitionStatus} only, so a config edit can never race the pacing
   * leader's `running → completed` / `stopping → stopped` transitions.
   */
  async update(id: string, patch: Record<string, unknown>): Promise<AgencyCampaignRecord | null> {
    const statement = campaignUpdateStatement(id, patch);
    if (!statement) return this.findById(id);
    const { rows } = await getPool().query<AgencyCampaignRecord>(statement.text, statement.values);
    announceCampaignChanged(rows[0]);
    return rows[0] ?? null;
  }

  /**
   * {@link update} in one transaction that first locks the campaign row `FOR UPDATE` and asks
   * `refuse(row as locked, client)`: a non-null answer is returned as `{ refused }` and nothing
   * is written; otherwise the same UPDATE runs on that client (`{ row }`, null when the row is
   * gone). For a check that must hold at the write against rows whose writers lock this
   * campaign `FOR SHARE`: the campaign PATCH's dedicated caller ID guard (DN6), which a
   * concurrent dedication PUT (`AgencyAgentCallerIdRepository.set`) either waits for or sees.
   *
   * `recordAfter` (campaign templates, CT9): asked with the row as written, still under the lock;
   * a non-null answer is stored as its `template_source` in the same transaction, so a settings
   * PATCH and the record of where its sections came from commit together or not at all. The record
   * write moves `updated_at` as every settings write does (the same instant within the
   * transaction). Announced after the commit, as {@link update}.
   */
  async updateLocked<R>(
    id: string,
    patch: Record<string, unknown>,
    refuse: (row: AgencyCampaignRecord, client: PoolClient) => Promise<R | null>,
    recordAfter?: (row: AgencyCampaignRecord) => Promise<AgencyCampaignTemplateSource | null>,
  ): Promise<{ row: AgencyCampaignRecord | null } | { refused: R }> {
    const outcome = await withTransaction(async (client): Promise<{ row: AgencyCampaignRecord | null } | { refused: R }> => {
      const locked = await client.query<AgencyCampaignRecord>(
        'SELECT * FROM agency_campaigns WHERE id = $1 FOR UPDATE', [id]);
      const row = locked.rows[0];
      if (!row) return { row: null };
      const refused = await refuse(row, client);
      if (refused !== null) return { refused };
      const statement = campaignUpdateStatement(id, patch);
      const written = statement ? (await client.query<AgencyCampaignRecord>(statement.text, statement.values)).rows[0] ?? null : row;
      if (!written || !recordAfter) return { row: written };
      const record = await recordAfter(written);
      if (record === null) return { row: written };
      const { rows } = await client.query<AgencyCampaignRecord>(
        'UPDATE agency_campaigns SET template_source = $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *',
        [id, JSON.stringify(record)],
      );
      return { row: rows[0] ?? null };
    }, { pool: getPool() });
    if ('row' in outcome) announceCampaignChanged(outcome.row);
    return outcome;
  }

  /** Supervisor dashboard payload; see {@link campaignStats}. */
  async stats(...args: Parameters<typeof campaignStats>): ReturnType<typeof campaignStats> {
    return campaignStats(...args);
  }

  /** What makes each campaign's floor change (Home's still memo); see {@link floorSignatures}. */
  async floorSignatures(...args: Parameters<typeof floorSignatures>): ReturnType<typeof floorSignatures> {
    return floorSignatures(...args);
  }

  /** The campaign's trend line; see {@link campaignStatsSeries}. */
  async statsSeries(...args: Parameters<typeof campaignStatsSeries>): ReturnType<typeof campaignStatsSeries> {
    return campaignStatsSeries(...args);
  }

  /** Campaigns the pacing supervisor should be leading. */
  async findActive(): Promise<AgencyCampaignRecord[]> {
    const { rows } = await getPool().query<AgencyCampaignRecord>(
      "SELECT * FROM agency_campaigns WHERE status IN ('running','stopping') ORDER BY started_at",
    );
    return rows;
  }

  /**
   * How many of the account's campaigns are `running` (decisions MC6, MC7): the
   * divisor of a campaign's equal share of the account's line limit, served on its
   * stats as `concurrency.running_campaigns`.
   *
   * `running` only. A `stopping` or `paused` campaign dials nothing new, so it holds no
   * share of the slots pacing hands out (its live calls are still in the account's live
   * count). Served by `idx_agency_campaigns_tenant` (`tenant_id, account_id, created_at`);
   * an account has few campaigns, so the status filter on those rows is cheap.
   */
  async countRunningForAccount(tenantId: string, accountId: string): Promise<number> {
    const { rows } = await getPool().query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
         FROM agency_campaigns
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND status = 'running'`,
      [tenantId, accountId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Move a campaign to a new status. Returns the updated row, or null when the
   * `from` guard did not match — which is how the pacing leader's exclusive claim
   * on `running → completed` / `stopping → stopped` is enforced (exactly one
   * writer, no race with the supervisor's controls).
   *
   * ── The lifecycle stamps are DERIVED FROM `to`, not passed in ─
   *
   * `started_at` and `ended_at`/`completed_at` are not a `patch` the caller
   * assembles. Were the routes to pass `{ started_at: new Date() }` on `/resume`
   * as well as `/start` with `COALESCE($n, started_at)` — new value FIRST — every
   * resume would overwrite the original: a campaign that began at 09:00, paused
   * for lunch and resumed at 14:05 would report 14:05, and any elapsed-time
   * reading of it would be short by the morning.
   *
   * Both are computed here from the TARGET STATUS. That is not tidying: it
   * moves the invariant from "what four call sites remember to pass" to a property
   * of the single statement that moves a status, so a fifth transition route
   * cannot reintroduce the bug by forgetting a parameter — there is no parameter
   * to forget.
   *
   *   * `started_at` — FIRST-WRITE-WINS (`COALESCE(started_at, now())`), and only
   *     on the way INTO `running`. A resume finds a value and keeps it.
   *   * `ended_at` — first-write-wins on the way into a terminal status. Terminal
   *     is absorbing (no `from` list anywhere names `completed`/`stopped`), so the
   *     COALESCE is belt-and-braces rather than load-bearing; it costs nothing and
   *     it means a future re-open cannot silently restamp an end that happened.
   *   * `stopping_at` — first-write-wins on the way into `stopping` (0051), the
   *     instant Stop was pressed; kept on `stopped`. Home's board reads it (B28b)
   *     rather than the Stop's audit row, which the route writes afterwards
   *     without waiting.
   *   * `completed_at` — the LEGACY spelling of `ended_at`, written from the SAME
   *     `CASE` so the two cannot drift. It is retained because it is already
   *     on the wire, and its name is wrong for a `stopped` campaign.
   *
   * `now()` rather than a JS `Date`: it is the statement timestamp, so these
   * stamps and `updated_at` are the same instant by construction instead of two
   * clocks that agree approximately.
   *
   * ── `last_transition_by_*` is written UNCONDITIONALLY ───────────────────────
   *
   * Same rule as the pause metadata below, and for the same reason: the columns
   * answer "who caused the CURRENT status", so every transition has an opinion
   * about them and "leave whatever was there" is wrong for all of them. An
   * absent `patch.last_transition_by` therefore writes NULL — which is what makes
   * `running → completed` CLEAR the supervisor who started the campaign, rather
   * than leaving them attributed to a completion the list's exhaustion caused.
   *
   * The ONE exception is `stopping → stopped`, which INHERITS the actor already on
   * the row: `stopped` is reachable only from `stopping`, and `stopping` only from
   * an operator pressing Stop, so the cause of a stopped campaign is that
   * operator. The inline comment on the CASE has the full argument.
   */
  async transitionStatus(
    id: string,
    from: readonly string[],
    to: string,
    patch: { last_transition_by?: AgencyCampaignActor | null } = {},
  ): Promise<AgencyCampaignRecord | null> {
    // Pause metadata is written UNCONDITIONALLY, never COALESCE'd, because every
    // transition has an opinion about it and "leave whatever was there" is wrong
    // for all of them. A resume that preserved `pause_reason`
    // would leave a running campaign claiming to be paused for a breach, and the
    // health strip's top-priority diagnosis reads exactly that field. Moving to
    // `paused` is a supervisor action by construction — the guardrail's own
    // pause goes through `pauseForAbandonment`, not here — so this is the one
    // place `'supervisor'` is written, and every other target clears the lot.
    const pausing = to === 'paused';
    return this.moveStatus(id, to, (db) => this.transitionStatusOn(db, id, from, to, pausing, patch));
  }

  /**
   * Every status change's one shape (`transitionStatus`, `pauseForAbandonment`,
   * `pauseForCarrierAccount`): `write` is the change's one conditional UPDATE, and two things ride
   * on its transaction, each only when the change landed (a refused change does neither):
   *
   *  - **Stop cancels the campaign's waiting call runs** (docs/integrations.md MV48): on the way into
   *    `stopping` and again into `stopped` (calls that ended while it drained may have enqueued
   *    more). Pausing does not cancel (a paused campaign resumes, and its customers' messages with
   *    it). A campaign trigger's run is never cancelled by it (MV134).
   *  - **The campaign triggers** (MV130–MV133): reaching `paused`, `stopped` or `completed` enqueues
   *    the runs of the campaign's rules on that trigger, after the cancel, under a savepoint, keyed
   *    on the instant the row just written holds (`transition-hook.ts`). Gated before the
   *    transaction: one read of the campaign's rules, and the flag only when one of them may fire
   *    (no rule: no flag read and no transaction it would not have had). `stopping` fires nothing
   *    (MV133): `campaign.stopped` fires once, when the leader writes `stopped`.
   *
   * With neither, the change is the one statement on the pool it always was.
   */
  private async moveStatus(
    id: string,
    to: string,
    write: (db: Pick<PoolClient, 'query'>) => Promise<AgencyCampaignRecord[]>,
  ): Promise<AgencyCampaignRecord | null> {
    const cancels = to === 'stopping' || to === 'stopped';
    const hook = await this.transitionHook(id, to);
    let cancelledRuns = 0;
    const rows = cancels || hook
      ? await withTransaction(async (client) => {
        const moved = await write(client);
        if (moved[0]) {
          if (cancels) cancelledRuns = await cancelWaitingRunsForCampaign(client, id);
          if (hook) await hook.enqueue(client, moved[0]);
        }
        return moved;
      }, { pool: getPool() })
      : await write(getPool());
    if (cancelledRuns > 0) safeEmit('agency-campaign-repository', () => trackActionRunCancelled('campaign_stopped', cancelledRuns));
    announceCampaignChanged(rows[0]);
    return rows[0] ?? null;
  }

  /**
   * The campaign-trigger hook for a change to `to` (MV130), or null when there is none to run: no
   * hook registered, `to` fires no trigger, or the hook's gate says no (no enabled rule on the
   * trigger, with no flag read; or `agency_automations_enabled` off for the account, read before
   * the transaction, failing open, MV47). One read of the campaign's rules, only when `to` fires a
   * trigger; a read that fails is handed to the gate, which fails open. A gate that throws never
   * refuses the change: the hook logs and counts it, and the change goes ahead without its runs.
   */
  private async transitionHook(
    id: string,
    to: string,
  ): Promise<{ enqueue(client: Pick<PoolClient, 'query'>, row: AgencyCampaignRecord): Promise<unknown> } | null> {
    const hook = campaignTransitionHook;
    if (!hook || !hook.fires(to)) return null;
    let campaign: CampaignTransitionGateRow | undefined;
    let readFailed: unknown;
    try {
      ({ rows: [campaign] } = await getPool().query<CampaignTransitionGateRow>(
        `SELECT tenant_id::text AS tenant_id, account_id::text AS account_id, automation_rules
           FROM agency_campaigns WHERE id = $1`,
        [id],
      ));
    } catch (err) {
      readFailed = err;
    }
    try {
      if (!(await hook.gate(id, to, campaign, readFailed))) return null;
    } catch (err) {
      hook.failed(err, id, to);
      return null;
    }
    return { enqueue: (client, row) => hook.enqueue(client, row, to) };
  }

  /** {@link transitionStatus}'s one statement, on `db`. */
  private async transitionStatusOn(
    db: Pick<PoolClient, 'query'>,
    id: string,
    from: readonly string[],
    to: string,
    pausing: boolean,
    patch: { last_transition_by?: AgencyCampaignActor | null },
  ): Promise<AgencyCampaignRecord[]> {
    const { rows } = await db.query<AgencyCampaignRecord>(
      `UPDATE agency_campaigns
          -- The cast on the assignment is LOAD-BEARING, not decoration.
          -- $3 is used twice over: as the value assigned to status (VARCHAR(20) in
          -- the baseline schema, so Postgres deduces character varying) and in the five untyped
          -- literal comparisons below, which deduce text. Without the cast the two
          -- deductions collide and the statement does not PARSE --
          -- 42P08 inconsistent types deduced for parameter $3, raised before any row
          -- is touched, i.e. every lifecycle route 500s and maybeFinalize throws on
          -- every tick. Casting the COMPARISONS to ::text instead does NOT work: it
          -- pins the parameter to text and the assignment becomes the conflicting side.
          SET status = $3::varchar,
              started_at = CASE WHEN $3 = 'running'
                                THEN COALESCE(started_at, now())
                                ELSE started_at END,
              ended_at = CASE WHEN $3 IN ('completed','stopped')
                              THEN COALESCE(ended_at, now())
                              ELSE ended_at END,
              -- The legacy spelling, from the SAME condition rather than a second
              -- one — two CASEs is how the pair comes to disagree on a status
              -- someone adds to one list and not the other.
              completed_at = CASE WHEN $3 IN ('completed','stopped')
                                  THEN COALESCE(completed_at, now())
                                  ELSE completed_at END,
              -- When Stop was pressed (0051; Home's status_changed.at, B28b).
              -- First-write-wins like started_at: a second Stop, were one
              -- accepted, cannot move it, and stopping -> stopped keeps it.
              stopping_at = CASE WHEN $3 = 'stopping'
                                 THEN COALESCE(stopping_at, now())
                                 ELSE stopping_at END,
              -- Written UNCONDITIONALLY -- except for the ONE transition whose
              -- cause is on the row already.
              --
              -- stopping -> stopped is performed by the pacing leader, so it has
              -- no HTTP actor and the unconditional write would store NULL. But
              -- stopped is reachable ONLY from stopping, and stopping is
              -- reachable only from an operator pressing Stop -- so the cause of a
              -- stopped campaign IS whoever set it stopping, and that actor is
              -- sitting in these very columns. Clearing it would lose the single
              -- most useful attribution on this payload ("who stopped this
              -- campaign") to a bookkeeping transition, and it would report the
              -- stop as automatic, which is exactly what NULL is documented to
              -- deny.
              --
              -- running -> completed is the opposite case and correctly clears:
              -- nobody completed the campaign, the list ran out.
              --
              -- Expressed here rather than by having the leader read the row and
              -- re-pass the actor, for the same reason the timestamps above are
              -- derived from $3: the whole lifecycle-stamp policy stays in the
              -- one statement that moves a status, so no call site can get it
              -- wrong by omission. An actor passed FOR stopped is therefore
              -- ignored; there is no caller that can supply one.
              last_transition_by_user_id = CASE WHEN $3 = 'stopped'
                                                THEN last_transition_by_user_id
                                                ELSE $4 END,
              last_transition_by_name = CASE WHEN $3 = 'stopped'
                                             THEN last_transition_by_name
                                             ELSE $5 END,
              pause_reason = $6,
              paused_at = $7,
              pause_abandonment_rate_pct = NULL,
              updated_at = now()
        -- An archived campaign moves nowhere until it is restored (AR2): only a draft or stopped
        -- campaign is archived, and of those only a draft has a transition (Start).
        WHERE id = $1 AND status = ANY($2::varchar[]) AND archived_at IS NULL
      RETURNING *`,
      [
        id, from, to,
        patch.last_transition_by?.user_id ?? null,
        patch.last_transition_by?.name ?? null,
        pausing ? 'supervisor' : null,
        pausing ? new Date() : null,
      ],
    );
    return rows;
  }

  /** The SQL half of the dashboard's health strip; see {@link campaignHealthInputs}. */
  async healthInputs(...args: Parameters<typeof campaignHealthInputs>): ReturnType<typeof campaignHealthInputs> {
    return campaignHealthInputs(...args);
  }

  /**
   * Pause a campaign because its rolling rate crossed its ceiling.
   *
   * **A conditional claim, not a read-then-write.** The abandonment refresh is a
   * per-replica `setInterval`, so every replica evaluates the same breach in the
   * same window and would otherwise each pause it, each write an audit row and
   * each raise an alert for one event. `status = 'running'` in the WHERE makes
   * exactly one of them win; the losers get zero rows and stay silent. Same idiom
   * as `transitionStatus` and `claimTerminal`.
   *
   * It also means a campaign a supervisor paused a millisecond earlier is not
   * re-paused with a different reason, and a `stopping`/`completed` campaign is
   * never dragged back to `paused`.
   *
   * `measuredPct` is stored rather than re-read later — see the column comment.
   */
  async pauseForAbandonment(
    campaignId: string,
    measuredPct: number,
  ): Promise<AgencyCampaignRecord | null> {
    // The campaign.paused trigger rides on it (MV130, `moveStatus`), its reason the row's.
    return this.moveStatus(campaignId, 'paused', async (db) => (await db.query<AgencyCampaignRecord>(
      `UPDATE agency_campaigns
          SET status = 'paused',
              pause_reason = 'abandonment_ceiling',
              paused_at = now(),
              pause_abandonment_rate_pct = $2,
              -- CLEARED, not left alone. This is the one
              -- transition with no human behind it at all, so
              -- last_transition_by must read null — "we do not know who", the
              -- documented meaning. Preserving whatever was there would leave the
              -- supervisor who STARTED the campaign attributed to a pause the
              -- guardrail imposed on them, which is worse than an absent actor:
              -- it is a confident wrong answer on the row a console renders
              -- beside "paused: abandonment ceiling breached". Same reason
              -- transitionStatus writes the pair unconditionally.
              last_transition_by_user_id = NULL,
              last_transition_by_name = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'running'
      RETURNING *`,
      [campaignId, measuredPct],
    )).rows);
  }

  /**
   * Pause a RUNNING campaign because its carrier account cannot dial: the carrier refused
   * the campaign's credential on a dial (HTTP 401, `carrier_auth`), the credential is
   * no longer active (`carrier_account_unavailable`), or the carrier refused its dials
   * several times in a row (`carrier_refusing_calls`, PL11). Every further dial on that
   * credential would likely be refused too. Like the abandonment guardrail's pause, it
   * has no human behind it, so the transition actor is cleared, and it never resumes on
   * its own: a supervisor resumes once the account is fixed (resume refuses a
   * credential that is not `active`). `pause_abandonment_rate_pct` is cleared: it is the
   * evidence of an abandonment pause only.
   *
   * Zero rows (null) when the campaign is not running: already paused (by this or anything
   * else), stopping or terminal. The caller then writes no audit row.
   */
  async pauseForCarrierAccount(campaignId: string, reason: CarrierAccountPauseReason): Promise<AgencyCampaignRecord | null> {
    return this.pauseRunningUnattended(campaignId, reason);
  }

  /**
   * Pause a RUNNING campaign because its tenant's account was put on hold (docs/tenant-access.md
   * TA7, `account-hold-pause.ts`). Written like {@link pauseForCarrierAccount}: no human behind
   * it, so the transition actor is cleared, and it never resumes on its own (restore resumes
   * nothing; a supervisor resumes once access is back). Zero rows (null) when the campaign is
   * not running: already paused, `stopping` (it drains as normal) or terminal, and when its
   * tenant's hold is no longer in `tenant_access`: the hold is checked in the same statement, so
   * a restore that has committed is never overwritten by a pause decided before it (and a
   * supervisor's resume after that restore is not paused again).
   */
  async pauseForAccountHold(campaignId: string): Promise<AgencyCampaignRecord | null> {
    // The automation gate reads the tenant as on hold by now (TA10), so no rule runs.
    return this.pauseRunningUnattended(campaignId, 'account_on_hold', HELD_TENANT_CONDITION);
  }

  /**
   * The UPDATE behind {@link pauseForCarrierAccount} and {@link pauseForAccountHold}: only `reason`
   * differs, and the hold's pause adds {@link HELD_TENANT_CONDITION} to the WHERE.
   */
  private async pauseRunningUnattended(
    campaignId: string,
    reason: CarrierAccountPauseReason | 'account_on_hold',
    extraCondition = '',
  ): Promise<AgencyCampaignRecord | null> {
    // The campaign.paused trigger rides on it (MV130, `moveStatus`), its reason the row's.
    return this.moveStatus(campaignId, 'paused', async (db) => (await db.query<AgencyCampaignRecord>(
      `UPDATE agency_campaigns
          SET status = 'paused',
              pause_reason = $2::varchar,
              paused_at = now(),
              pause_abandonment_rate_pct = NULL,
              last_transition_by_user_id = NULL,
              last_transition_by_name = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'running'${extraCondition}
      RETURNING *`,
      [campaignId, reason],
    )).rows);
  }

  /** The ids of a tenant's RUNNING campaigns, every account (TA7: what a hold pauses). */
  async listRunningIdsForTenant(tenantId: string): Promise<string[]> {
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM agency_campaigns WHERE tenant_id = $1::uuid AND status = 'running' ORDER BY created_at, id`,
      [tenantId],
    );
    return rows.map((r) => r.id);
  }

  /**
   * A campaign is complete when nothing is outstanding — no pending contact, none
   * in flight, none connected-but-undispositioned. Note this is genuinely
   * different from "list exhausted": `next_attempt_at` can be hours out, so the
   * supervisor dashboard shows *contacts remaining* and *retries pending*
   * separately.
   */
  async countOutstanding(campaignId: string): Promise<number> {
    const { rows } = await getPool().query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM agency_contacts
        WHERE campaign_id = $1 AND state IN ('pending','in_flight','connected')`,
      [campaignId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * The roster gate's two numbers, in one round trip (`total`, and how much of it
   * is still dialable).
   *
   * **Both are needed, because they are different operator problems.** A campaign
   * with `total = 0` was never populated and the fix is to upload a roster; a
   * campaign with `total > 0` and `dialable = 0` has been run to the end and the fix
   * is a fresh list. Reporting only "no contacts" for both sends the second operator
   * looking for an upload that already succeeded.
   *
   * `dialable` matches {@link countOutstanding}'s predicate rather than
   * `claimDialable`'s: a contact whose `next_attempt_at` is hours out is scheduled
   * work, not exhausted work, and refusing to start a campaign that is entirely in
   * retry backoff would be wrong.
   */
  async rosterCounts(campaignId: string): Promise<{ total: number; dialable: number }> {
    const { rows } = await getPool().query<{ total: string; dialable: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE state IN ('pending','in_flight','connected'))::text AS dialable
         FROM agency_contacts WHERE campaign_id = $1`,
      [campaignId],
    );
    return { total: Number(rows[0]?.total ?? 0), dialable: Number(rows[0]?.dialable ?? 0) };
  }

  /**
   * Campaigns that would break if this analysis profile stopped being usable —
   * the read half of the reference check that lets a live campaign veto removing
   * the profile it depends on.
   *
   * `agency_campaigns.analysis_profile_id` is **live configuration**: the pacing
   * engine passes it into `createBridgedCall` on every dial, which stamps it onto
   * that leg, and the end-of-call gate then resolves it with the UNSCOPED
   * `callAnalysisProfileRepository.findById`. So a profile deactivated under a
   * live campaign does not fail loudly — it keeps being resolved, and the
   * campaign goes on analysing against a definition its operator believes is
   * retired. That is the failure this predicate exists to refuse, and it is why
   * the check cannot live on the read side instead: by the time that gate runs,
   * "gone" and "retired but still resolvable" look nothing alike.
   *
   * Contrast `agency_calls.analysis_profile_id`, which carries no dependency worth
   * guarding. Note the reason carefully, because the column's own comment in the
   * baseline gets it wrong: that column IS re-read at run time —
   * `bridge-analysis-hooks.ts` resolves a profile from it at end of call. What makes it safe is that it is read exactly once, minutes after
   * intake, through the UNSCOPED `findById`, which ignores `is_active` — so a
   * concurrent retire cannot break it. The call snapshots the pre-edit version,
   * which is precisely what provenance wants.
   *
   * So the load-bearing fact is `findById`'s indifference to `is_active`, not
   * "never re-read". Anyone tightening `findById` to `is_active = true` — an
   * obvious-looking hardening — breaks BOTH referrers at once, and would be
   * reassured by the wrong version of this sentence.
   *
   * Scoped to the profile's own tenant/account on purpose. Both writers of the
   * column preflight ownership (`preflightAnalysisProfile`), so a cross-tenant
   * reference should not exist — and if one ever did, naming another tenant's
   * campaign in a refusal body would be a worse bug than the one being reported.
   *
   * **No foreign key, and this is not a stand-in for one.** The link is un-FK'd on
   * purpose — `analysis_profile_id` is declared `UUID` with no
   * `REFERENCES`, the posture taken for this whole
   * subsystem — so the check is advisory by construction: a campaign committed
   * between this read and the caller's write is invisible to it. A lock has been
   * proposed for it more than once in review, so the reasons not to take one are
   * recorded here rather than re-argued each time.
   *
   * *The cost.* Closing the window means every writer of
   * `agency_campaigns.analysis_profile_id` — the campaign POST and PATCH in
   * `agency-campaigns.routes.ts` today, and every future one — taking a row lock on
   * `call_analysis_profiles` inside its own write. That is the coupling the
   * un-FK'd link exists to avoid, bought back by hand and in the harder-to-see
   * direction: a campaign write blocking on a lock held by a profile edit.
   *
   * *The size.* The window is the gap from this read to the mutation committing —
   * one round trip for the `retire`/`edit` path, two when the caller also takes the
   * inheritance count (`agencyDependencyRejected` reads both before answering).
   *
   * *What losing it actually costs, per dependency class, because the two differ
   * and an earlier version of this paragraph flattened them:*
   *
   * - **A campaign that NAMES the profile** keeps measuring exactly what it was
   *   measuring. The pacing engine stamps `analysis_profile_id` onto each leg and
   *   the end-of-call gate resolves it with the UNSCOPED `findById`, which ignores
   *   `is_active`, so the retired row still resolves in full. Nothing is corrupted
   *   and nothing is silently emptied; the guard's value here is telling the
   *   operator, not preventing a loss.
   * - **A campaign created inside the window that names NOTHING** inherits the
   *   account default that is being retired, and there is now no active default to
   *   inherit: `findDefault` filters on `is_active`, so its snapshot collapses to
   *   `{ custom_dimensions: [] }` (see
   *   {@link countLiveCampaignsInheritingAccountDefault}). That is a real
   *   degradation, and it is not what the sentence above claims. What makes it
   *   still not worth a lock is that **no lock can buy the invariant**: creating an
   *   inheriting campaign in an account with no active default is permitted, and
   *   produces the identical empty snapshot with no race involved at all. The guard
   *   protects campaigns that already exist from having the rug pulled; it never
   *   promised every future campaign a resolvable definition, and serialising these
   *   two writes would not deliver one.
   *
   * So: advisory, and losing the race lands on the behaviour that shipped before
   * this guard existed rather than on corruption. If the inheriting hole is ever
   * worth closing, the instrument is an invariant on the campaign write ("an
   * inheriting campaign requires an active account default"), not a lock on a
   * profile row from an agency route.
   *
   * **Unbounded on purpose, and bounded where it escapes.** There is no `LIMIT`
   * here because both things the caller builds from these rows have to be complete
   * to be true: the count it reports, and the status breakdown it groups. A `LIMIT`
   * would make "40 agency campaigns (1 running, 39 draft)" read "20 agency
   * campaigns (1 running, 19 draft)" — a refusal that understates itself, which is
   * worse than a long list. The list that leaves the process IS capped, at the
   * route, with the true total beside it (`DEPENDENT_SAMPLE_LIMIT` in
   * `call-analysis-profiles.routes.ts`). What remains unbounded is one
   * `{uuid, status}` row per live campaign, held briefly, on a refusal path that
   * runs only when someone edits or retires a profile. If an account ever makes
   * that hurt, the fix is to aggregate the census in SQL — `COUNT(*)` plus a
   * `GROUP BY status` plus a capped id list — not to `LIMIT` this query and let the
   * count lie.
   */
  async findLiveDependentsOnAnalysisProfile(
    profileId: string,
    tenantId: string,
    accountId: string,
  ): Promise<AgencyCampaignDependent[]> {
    const { rows } = await getPool().query<AgencyCampaignDependent & { is_archived: boolean }>(
      `SELECT id, status, archived_at IS NOT NULL AS is_archived
         FROM agency_campaigns
        WHERE analysis_profile_id = $1
          AND tenant_id = $2
          AND account_id = $3
          AND NOT (status = ANY($4))
        ORDER BY created_at ASC`,
      [profileId, tenantId, accountId, [...AGENCY_CAMPAIGN_TERMINAL_STATUSES]],
    );
    // An archived draft still depends on the profile (a restore revives it); it is marked so
    // the refusal can say where it is (AR1–AR7). Absent on every other row, as before.
    return rows.map(({ is_archived, ...row }) => (is_archived ? { ...row, archived: true as const } : row));
  }

  /**
   * Live campaigns that name NO profile, and therefore depend on whichever one is
   * the account default.
   *
   * ── Why this is a second, separate question ────────────────────────────────
   * `analysis_profile_id` on a campaign is OPT-IN — it has no
   * default, so `NULL` is the ordinary case. And the end-of-call gate resolves
   * `explicit id → account default → none` (`webrtc-bridge-manager.ts`). So a
   * campaign with a NULL reference is not a campaign with no dependency; it is a
   * campaign depending on the account default, which the predicate above cannot
   * see because there is no id in the row to match on.
   *
   * That hole was the worse half of the two. In the matched case the retired row
   * still resolves through the unscoped `findById`, so the campaign carries on
   * measuring the same things; here, retiring the default leaves `findDefault`
   * (active + `is_default`) with nothing to return and the snapshot collapses to
   * `{ custom_dimensions: [] }` — analysis continuing with no context and no
   * dimensions, silently. The guard was refusing the benign path and permitting
   * the destructive one.
   *
   * ── Loss is refused; CHANGE is not ────────────────────────────────────────
   * The rule here is deliberately weaker than the one above, and the difference is
   * what the campaign actually asked for. A campaign naming a version named THAT
   * version, so replacing it silently changes what it measures and is refused. A
   * campaign naming nothing asked for "whatever the account default is" — so a new
   * default, or an edit to the current one, is inside what it requested and is
   * allowed. Only an operation that leaves the account with NO active default is
   * refused, because that is the one outcome the campaign cannot have meant.
   *
   * Concretely: `DELETE` of the default is refused, and a `PUT` that sets
   * `is_default: false` on it is refused. A `PUT` that carries the flag forward is
   * not — the successor is active and default, so the inheritance still resolves.
   * Nor is `POST` with `is_default: true`, which demotes the old default while
   * leaving it active: that is the documented way to change defaults, and refusing
   * it would make a first agency campaign permanently freeze the account's default.
   *
   * A COUNT rather than rows: the caller needs to know that inheritors exist and
   * how many, and unlike the matched case there is no per-row remedy to point at.
   *
   * ── This count is where the advisory window actually bites ────────────────
   * Read the race note on {@link findLiveDependentsOnAnalysisProfile} with this
   * method in mind: a campaign naming a profile survives a lost race intact, but
   * one created inside the window naming NOTHING lands on an account with no
   * active default and analyses against `{ custom_dimensions: [] }`. Recorded here
   * too because a reader arriving at the destructive half should not have to find
   * the note on the benign one — and because the reason it is still not a lock is
   * specific to THIS class: the same empty snapshot is reachable with no race at
   * all, by creating an inheriting campaign in an account that has no default.
   */
  async countLiveCampaignsInheritingAccountDefault(
    tenantId: string,
    accountId: string,
  ): Promise<number> {
    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM agency_campaigns
        WHERE analysis_profile_id IS NULL
          AND tenant_id = $1
          AND account_id = $2
          AND NOT (status = ANY($3))`,
      [tenantId, accountId, [...AGENCY_CAMPAIGN_TERMINAL_STATUSES]],
    );
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * The name and status of every campaign in `ids` that this tenant AND account own:
   * `requireOwned`'s rule (`agency-campaigns.routes.ts`) applied to a set, in one
   * statement. An id that is unknown, owned by another account or tenant, or not
   * uuid-shaped is simply absent from the answer (never a `22P02`).
   *
   * Read through the internal `GET /agency-campaigns/summaries`, which the staffing
   * plugin's `my-*` routes use to label an agent's assignments in one round trip.
   */
  async findOwnedSummaries(
    ids: readonly string[],
    tenantId: string,
    accountId: string,
  ): Promise<Array<Pick<AgencyCampaignRecord, 'id' | 'name' | 'status'>>> {
    const candidates = [...new Set(ids)].filter((id) => UUID_RE.test(id));
    if (candidates.length === 0 || !UUID_RE.test(tenantId) || !UUID_RE.test(accountId)) return [];
    const { rows } = await getPool().query<Pick<AgencyCampaignRecord, 'id' | 'name' | 'status'>>(
      `SELECT id, name, status
         FROM agency_campaigns
        WHERE id = ANY($1::uuid[])
          AND tenant_id = $2::uuid
          AND account_id = $3::uuid`,
      [candidates, tenantId, accountId],
    );
    return rows;
  }
}

export const agencyCampaignRepository = new AgencyCampaignRepository();
