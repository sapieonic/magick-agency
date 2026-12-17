import { getPool } from '../connection.js';
import { buildUpdateSet } from '../utils/sql-update.js';
import { honourRecordingRequest } from '../utils/recording-request.js';
import { AGENCY_FLAGS } from '@magick-agency/contracts/flags';
import type { FlagDefinition } from '@magick-agency/contracts/flags';
import type {
  WebRtcCallRecord,
  CreateWebRtcCallInput,
  UpdateWebRtcCallInput,
} from '../models/agency-call.model.js';

/*
 * Notes on this repository:
 *  - every statement targets `agency_calls` (the baseline's rename of `webrtc_calls`);
 *  - `sip_connection_id` (SIP) is gone, as the baseline dropped the column;
 *    `telephony_credential_id` (BYOC, 0002) is written once at INSERT and never
 *    updated (a call keeps the credential it dialled on), and only while that
 *    credential is `active` (see `create`); `provider_request_id` is settable at
 *    INSERT and updatable;
 *  - the default `provider` is `'voicelink'` (VoBiz is deleted; the baseline's
 *    column default is `'voicelink'` too);
 *  - `WebRtcCallScope` is `'agency'` only, and `analysisFlagFor` returns
 *    `agency_call_analysis`. `scopeClause` keeps a fallback branch, so untyped code
 *    that omits the scope fails closed to its complement, campaign-less non-manual rows
 *    (see the scope unit test);
 *  - the flag definition comes from `@magick-agency/contracts/flags`, which the
 *    server's registry (`apps/server/src/feature-flags/registry.ts`) also reuses,
 *    because this package cannot import the server;
 *  - exported as `agencyCallRepository`, with `webrtcCallRepository` aliasing it
 *    for call sites that use the older name.
 */

/*
 * ─── What the required `scope` parameter does and does NOT audit ─────────────
 *
 * `findByIdScoped` and `listByTenant` take a required `scope`, and the compile
 * errors from adding it were the audit checklist for the read path.
 * Anyone relying on that checklist should
 * know its edge: **it enumerates callers of these two methods, and nothing else.**
 * A reader that writes `FROM webrtc_calls` itself is invisible to it, because
 * there is no call site for the type checker to fail.
 *
 * As of this writing two modules outside this file read the table directly, and
 * both are deliberate:
 *
 * - `maintenance/retention-purge.ts` — carries its own `campaign_id` predicate on
 *   every statement. It is scoped; it just does not go through here.
 * - `db/repositories/dialer-analysis-job.repository.ts` — the analysis worker's
 *   job-keyed reads and `analysis_status` writes. Unscoped on purpose: a job
 *   already names exactly one call, so there is no population to scope.
 *
 * The rule that separates them: **scope the reads that answer a question about
 * agency calls; do not scope the ones that are about every row** (retention, the
 * analysis job queue). If you add a reader of the table anywhere, decide which of
 * those it is — the type checker will not ask you.
 */

/** Columns the generic `update()` may write — allow-list guards against unexpected keys. */
const WEBRTC_UPDATABLE_COLUMNS: ReadonlySet<string> = new Set([
  'provider_call_id', 'provider_request_id', 'status', 'outcome', 'error_code', 'error_message',
  'carrier_hangup_cause', 'carrier_sip_code',
  'recording_url', 'recording_duration_seconds',
  'answered_at', 'ended_at', 'duration_seconds', 'talk_time_seconds',
  // Mutable analysis columns (the runner writes these). analysis_profile_id /
  // analysis_consent / analysis_consent_at are immutable after insert — omitted.
  'analysis_status', 'call_analysis', 'conversation_log', 'transcript_meta',
]);

/** Analysis blobs that must be JSON.stringify'd before binding. */
const WEBRTC_JSON_COLUMNS: ReadonlySet<string> = new Set([
  'call_analysis', 'conversation_log', 'transcript_meta',
]);

/**
 * The call analysis's overall sentiment label as a scalar, out of a `call_analysis` JSONB column
 * expression (`column`, e.g. `call_analysis` or `c.call_analysis`): the nested
 * `common.overall_sentiment.label` shape, else the legacy-flat `overall_sentiment.label`. One
 * spelling for the call list's Sentiment column and the agent review's quality block.
 */
export function callSentimentLabelSql(column: string): string {
  return `COALESCE(
    ${column}->'common'->'overall_sentiment'->>'label',
    ${column}->'overall_sentiment'->>'label'
  )`;
}

/** A returned row as every reader sees it (RC1, `utils/recording-request.ts`). */
function honoured(row: WebRtcCallRecord | undefined): WebRtcCallRecord | null {
  return row ? honourRecordingRequest(row) : null;
}

/**
 * `campaign_id` is projected deliberately. It is the scope discriminator and the list could not label — or even
 * recognise — a foreign row without it.
 *
 * All webrtc_calls columns except the heavy analysis JSONB blobs
 * (call_analysis, conversation_log, transcript_meta) — the same split
 * CALL_LIST_COLUMNS makes. `analysis_status` and `analysis_profile_id` are
 * included so the list can render/filter analysis without pulling the blobs.
 *
 * `analysis_sentiment_label` is a SCALAR projected out of the `call_analysis`
 * JSONB (without selecting the whole blob) so the list's Sentiment column has a
 * value — the blob itself is deliberately excluded here. COALESCE handles both
 * the nested `common.overall_sentiment.label` shape and the legacy-flat
 * `overall_sentiment.label` shape, matching batch-analytics.
 */
const WEBRTC_LIST_COLUMNS = `
  id, tenant_id, account_id, caller_id, destination_phone,
  provider, provider_call_id, status, outcome, error_code, error_message,
  carrier_hangup_cause, carrier_sip_code,
  initiated_by, metadata,
  recording_requested, recording_url, recording_duration_seconds,
  campaign_id, origin, manual_call_id, inbound_call_id,
  answered_at, ended_at, duration_seconds, talk_time_seconds,
  analysis_profile_id, analysis_language, analysis_status,
  analysis_consent, analysis_consent_at,
  ${callSentimentLabelSql('call_analysis')} AS analysis_sentiment_label,
  created_at, updated_at
`;

/**
 * Which calls a read is asking for. `'agency'` is the only scope.
 *
 * This is the scope boundary a read states.
 *
 * **The enum's meaning is ownership, not the shape of the predicate.**
 * `'agency'` resolves to "a campaign leg, a soft-phone leg or an inbound leg": a manual dial
 * (docs/softphone.md, SP5) and a customer's inbound call (docs/inbound.md) are agency-owned
 * with `campaign_id` NULL and `origin` `manual` / `inbound`. Callers must not encode the
 * predicate; it changes here, in one place, as it did for the soft phone and for inbound.
 */
export type WebRtcCallScope = 'agency';

/**
 * SQL for a scope. The one place the enum's storage mapping is written down.
 *
 * Parenthesised because every caller ANDs it onto tenant/account predicates. The
 * fallback (reachable only from untyped code) is the exact complement of the agency
 * predicate, so a row is in exactly one of the two populations; `origin` is NOT NULL.
 */
function scopeClause(scope: WebRtcCallScope): string {
  return scope === 'agency'
    ? "(campaign_id IS NOT NULL OR origin IN ('manual', 'inbound'))"
    : "(campaign_id IS NULL AND origin NOT IN ('manual', 'inbound'))";
}

/**
 * The feature flag that owns post-call analysis for a scope.
 *
 * Beside `scopeClause` deliberately: both answer "what does this scope mean, in
 * terms of X", and the two mappings drift the moment they live in different
 * files. There is one enum, so there is one place that translates it.
 *
 * Why the mapping is needed at all: post-call analysis is gated by the scope's
 * own switch. `agency_call_analysis` is the agency switch
 * (`feature-flags/registry.ts` carries the argument, including why its default
 * stays false).
 *
 * The three consumers are the end-of-call gate (`webrtc-bridge-manager.ts`) and
 * the request-time preflight (`analysis/profile-preflight.ts`, reached from the
 * agency campaign writes). They must agree: a preflight that accepts a profile
 * the flag will not analyse against is a silent no-op at end of call, and the
 * reverse is a 403 on a feature the tenant is paying for.
 *
 * Not used by `call-analysis-profiles.routes.ts`, and that is not an oversight —
 * a profile row belongs to no call, so that surface reads `agency_call_analysis`
 * directly. Its header says so.
 */
export function analysisFlagFor(scope: WebRtcCallScope): FlagDefinition<boolean> {
  // Every call is an agency call, and `agency_call_analysis` is the only
  // analysis flag in the registry.
  return AGENCY_FLAGS.agency_call_analysis;
}

/**
 * Thrown by {@link WebRtcCallRepository.create} when the call names a tenant carrier
 * credential that is not `active` (disabled, invalid, revoked, or gone) at the instant
 * of the insert. No row was written. The bridge treats it as a leg that was never
 * placed: nothing reached the carrier, and the call never falls back to the service's
 * own account (B20). Carries ids only.
 */
export class TelephonyCredentialNotActiveError extends Error {
  readonly code = 'telephony_credential_not_active';
  constructor(readonly credentialId: string) {
    super(`Telephony credential ${credentialId} is not active; the call was not recorded`);
    this.name = 'TelephonyCredentialNotActiveError';
  }
}

export class WebRtcCallRepository {
  /**
   * Insert a call leg.
   *
   * ── A pinned credential is re-checked IN the insert ─────────────────────────
   *
   * With a non-null `telephony_credential_id` the row is written only if that
   * credential is `active` at that instant, in this one statement: the `EXISTS` takes
   * a SHARE lock on the credential row, so a disable, verify verdict, revoke or shred
   * running now either commits first (the lock waits for it, the row is re-read, the
   * check fails and nothing is inserted) or waits for this insert to commit (and then
   * finds a live call pinned to the credential, which `call_control` keeps serving).
   * A check in a separate statement before the insert could not close that window:
   * a revoke landing between the two would leave a new call on a revoked credential.
   * Refused: {@link TelephonyCredentialNotActiveError}, nothing written.
   *
   * `INSERT … SELECT` rather than `VALUES` so the row can be conditional; every
   * placeholder therefore carries its column's type (a bare `$n` in a SELECT list gets
   * none from the target column).
   */
  async create(input: CreateWebRtcCallInput): Promise<WebRtcCallRecord> {
    const pool = getPool();
    const credentialId = input.telephony_credential_id ?? null;
    const result = await pool.query<WebRtcCallRecord>(
      `INSERT INTO agency_calls
        (tenant_id, account_id, caller_id, destination_phone, provider,
         initiated_by, metadata, recording_requested,
         analysis_profile_id, analysis_language, analysis_consent, analysis_consent_at,
         campaign_id, agency_attempt_id, telephony_credential_id,
         origin, manual_call_id, provider_request_id)
       SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar,
              $6::varchar, $7::jsonb, $8::boolean,
              $9::uuid, $10::varchar, $11::boolean, $12::timestamptz,
              $13::uuid, $14::uuid, $15::uuid,
              $16::varchar, $17::uuid, $18::varchar
        WHERE $15::uuid IS NULL
           OR EXISTS (SELECT 1 FROM telephony_credentials c
                       WHERE c.id = $15::uuid AND c.status = 'active'
                         FOR SHARE)
       RETURNING *`,
      [
        input.tenant_id,
        input.account_id,
        input.caller_id,
        input.destination_phone,
        input.provider || 'voicelink',
        input.initiated_by ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.recording_requested ?? false,
        input.analysis_profile_id ?? null,
        input.analysis_language ?? null,
        input.analysis_consent ?? null,
        input.analysis_consent_at ?? null,
        input.campaign_id ?? null,
        input.agency_attempt_id ?? null,
        credentialId,
        // Both named in the column list above: an optional input field missing from it
        // would typecheck and be dropped. A manual leg with a campaign or attempt id,
        // or a manual_call_id without `origin: 'manual'`, is refused by
        // ck_agency_calls_manual_correlation rather than coerced here.
        input.origin ?? 'campaign',
        input.manual_call_id ?? null,
        input.provider_request_id ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new TelephonyCredentialNotActiveError(credentialId!);
    return honourRecordingRequest(row);
  }

  async findById(id: string): Promise<WebRtcCallRecord | null> {
    const pool = getPool();
    const result = await pool.query<WebRtcCallRecord>(
      'SELECT * FROM agency_calls WHERE id = $1',
      [id],
    );
    return honoured(result.rows[0]);
  }

  /**
   * Tenant+account-scoped lookup (returns null for another tenant/account → 404).
   *
   * Also refuses rows outside the scope (`campaign_id IS NULL` rows for
   * `'agency'`).
   *
   * `scope` is required and has no default on purpose. A default would type-check
   * every call site immediately and silently leave them unaudited; the compile
   * error is the point.
   *
   * The unscoped `findById` is unaffected and stays that way. Its callers are the
   * bridge (`webrtc-bridge-manager.ts`, the late-terminal and analysis-gate
   * paths), the analysis runner, and — the one worth naming in review —
   * `webrtc-recordings.routes.ts`, an UNAUTHENTICATED signed-token playback
   * route. That route is externally reachable, so it is not merely "internal":
   * what makes it safe is that the signed token is the authorization and every
   * route that mints one is scope-gated. Its own header comment carries the
   * argument and the list of minters.
   */
  async findByIdScoped(
    id: string,
    tenantId: string,
    accountId: string,
    scope: WebRtcCallScope,
  ): Promise<WebRtcCallRecord | null> {
    const pool = getPool();
    const result = await pool.query<WebRtcCallRecord>(
      `SELECT * FROM agency_calls
       WHERE id = $1 AND tenant_id = $2 AND account_id = $3
         AND ${scopeClause(scope)}`,
      [id, tenantId, accountId],
    );
    return honoured(result.rows[0]);
  }

  /**
   * The call history for a scope. `scope` is required — it sits ahead of the
   * paging arguments precisely so it cannot be given a default.
   *
   * The scope is applied to the count query as well as the data query. Filtering
   * one and not the other is worse than filtering neither: the page shows the
   * right rows under a total that counts out-of-scope calls, and the pager
   * runs off the end into empty pages — which looks like data loss rather than a
   * missing predicate.
   */
  async listByTenant(
    tenantId: string,
    accountId: string,
    scope: WebRtcCallScope,
    limit = 20,
    offset = 0,
    opts?: { status?: string; phone?: string; analysis_status?: string },
  ): Promise<{ rows: WebRtcCallRecord[]; total: number }> {
    const pool = getPool();
    const values: unknown[] = [tenantId, accountId];
    let filterClause = '';
    if (opts?.status) {
      values.push(opts.status);
      filterClause += ` AND status = $${values.length}`;
    }
    if (opts?.phone) {
      values.push(opts.phone);
      filterClause += ` AND destination_phone = $${values.length}`;
    }
    if (opts?.analysis_status) {
      values.push(opts.analysis_status);
      filterClause += ` AND analysis_status = $${values.length}`;
    }

    const scopeSql = scopeClause(scope);

    const countResult = await pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM agency_calls
       WHERE tenant_id = $1 AND account_id = $2 AND ${scopeSql}${filterClause}`,
      values,
    );
    const total = parseInt(countResult.rows[0]?.count ?? '0', 10);

    const dataValues = [...values, limit, offset];
    const dataResult = await pool.query<WebRtcCallRecord>(
      `SELECT ${WEBRTC_LIST_COLUMNS} FROM agency_calls
       WHERE tenant_id = $1 AND account_id = $2 AND ${scopeSql}${filterClause}
       ORDER BY created_at DESC, id DESC LIMIT $${dataValues.length - 1} OFFSET $${dataValues.length}`,
      dataValues,
    );

    return { rows: dataResult.rows.map((r) => honourRecordingRequest(r)), total };
  }

  /**
   * A partial update. A non-null `recording_url` (or its duration) lands only on a row that
   * asked for a recording (RC1): on any other row the column keeps what it holds, in the same
   * statement, so no writer can store a recording the call did not ask for. Nulling always applies.
   */
  async update(id: string, input: UpdateWebRtcCallInput): Promise<WebRtcCallRecord | null> {
    const { clauses, values } = buildUpdateSet(input, WEBRTC_UPDATABLE_COLUMNS, WEBRTC_JSON_COLUMNS);
    if (clauses.length === 0) return this.findById(id);

    const guarded = clauses.map((clause) => {
      const m = /^(recording_url|recording_duration_seconds) = (\$\d+)$/.exec(clause);
      if (!m) return clause;
      const column = m[1]!;
      const param = `${m[2]!}::${column === 'recording_url' ? 'text' : 'int'}`;
      return `${column} = CASE WHEN recording_requested OR ${param} IS NULL THEN ${param} ELSE ${column} END`;
    });
    values.push(id);
    const pool = getPool();
    const result = await pool.query<WebRtcCallRecord>(
      `UPDATE agency_calls SET ${guarded.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values,
    );
    return honoured(result.rows[0]);
  }

  /**
   * Fail these calls if they are still live: the media worker that held them exited
   * (`docs/scaling.md` §6.1), so nothing will ever finalise them. Terminal rows are left
   * alone, so a call that ended meanwhile keeps its own outcome.
   */
  async failActiveByIds(ids: readonly string[], reason: 'worker_exited'): Promise<WebRtcCallRecord[]> {
    if (ids.length === 0) return [];
    const result = await getPool().query<WebRtcCallRecord>(
      `UPDATE agency_calls SET
         status = 'failed',
         outcome = 'stuck_active_call',
         error_code = 'STUCK_ACTIVE_CALL',
         error_message = $2,
         ended_at = now(),
         duration_seconds = COALESCE(duration_seconds, EXTRACT(EPOCH FROM (now() - created_at))::int),
         talk_time_seconds = COALESCE(talk_time_seconds, 0)
       WHERE id = ANY($1::uuid[]) AND status IN ('initiating','ringing','in_progress')
       RETURNING *`,
      [[...ids], `stuck active call: ${reason}`],
    );
    return result.rows.map((r) => honourRecordingRequest(r));
  }

  /**
   * Fail stuck WebRTC rows: any active call older than `olderThan` is a row that
   * never settled. Atomically marks it `failed` (error_code='STUCK_ACTIVE_CALL')
   * and returns the updated rows so the caller can dispatch the credit-releasing
   * settlement exactly once. `excludeIds` are the calls this replica is actively
   * bridging in memory; the age threshold guards live long calls on other replicas.
   * Uses `FOR UPDATE SKIP LOCKED` so concurrent sweeps do not double-claim a row.
   *
   * The pick is a MATERIALIZED CTE, run once, so the sweep fails at most `limit`
   * rows. As `WHERE id IN (SELECT … LIMIT $3 FOR UPDATE SKIP LOCKED)` it could be
   * planned as a nested-loop semi join that re-runs the locking subquery for every
   * outer row, each re-run skipping the rows already updated, and fail every stuck
   * row at once (`test/integration/repositories/claim-limit.test.ts`).
   */
  async failStaleActive(olderThan: Date, excludeIds: string[] = [], limit = 1000): Promise<WebRtcCallRecord[]> {
    const pool = getPool();
    const exclude = excludeIds.length > 0 ? excludeIds : null;
    const result = await pool.query<WebRtcCallRecord>(
      `WITH picked AS MATERIALIZED (
         SELECT id FROM agency_calls
         WHERE status IN ('initiating','ringing','in_progress')
           AND created_at < $1
           AND ($2::uuid[] IS NULL OR NOT (id = ANY($2::uuid[])))
         ORDER BY created_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE agency_calls c SET
         status = 'failed',
         outcome = 'stuck_active_call',
         error_code = 'STUCK_ACTIVE_CALL',
         error_message = 'stuck active call: WebRTC call exceeded the self-heal sweep window without reaching a terminal state',
         ended_at = now(),
         duration_seconds = COALESCE(duration_seconds, EXTRACT(EPOCH FROM (now() - created_at))::int),
         talk_time_seconds = COALESCE(talk_time_seconds, 0)
       FROM picked
       WHERE c.id = picked.id
       RETURNING c.*`,
      [olderThan, exclude, limit],
    );
    return result.rows.map((r) => honourRecordingRequest(r));
  }
}

export const agencyCallRepository = new WebRtcCallRepository();
/** The original export name, kept as an alias. */
export const webrtcCallRepository = agencyCallRepository;
