import { getPool } from '@magick-agency/db';
import { createChildLogger } from '@magick-agency/observability';
import { config } from '../config/index.js';
import { withRetry } from '../utils/retry.js';
import { deleteFile, isStorageConfigured } from '../storage/s3.js';
import { AGENCY_SUPERVISOR_MESSAGE_RETENTION_DAYS } from '@magick-agency/contracts/agency';
import {
  retentionRowsDeletedTotal,
  retentionStepFailuresTotal,
  type RetentionStep,
  type RetentionTable,
} from '@magick-agency/observability/metrics/analysis';
import {
  listTenantIds,
  loadRetentionPeriods,
  perTenantCutoffParams,
  perTenantCutoffSql,
  type RetentionPeriods,
} from './retention-periods.js';
import { turnGivenBackSql } from '../db/repositories/agency/automation-turn-sql.js';
import { purgeTenantRows } from './retention-tenant-rows.js';
import { ABANDONED_UPLOAD_GRACE_DAYS, purgeAbandonedRosterUploads } from './retention-abandoned-uploads.js';

/*
 * Retention purge for call data:
 *  - customer data past each tenant's retention period (docs/security.md §6, SEC100, SEC103):
 *    the period is the tenant's own (`tenant_data_retention`, set by a super admin), else
 *    `AGENCY_RETENTION_DAYS` (default 180 days; this supersedes the 2026-10-09 ruling that an
 *    unset window kept call records for ever). Per tenant, `retention-tenant-rows.ts` deletes the
 *    ended calls (their analysis jobs and readings with them), attempts, soft-phone and inbound
 *    calls, the contacts nothing waits on (a running campaign keeps every contact it may still
 *    dial), the settled DNC outbox rows and the removed DNC entries, in bounded batches; the
 *    Insights rollup is kept (SEC107). A tenant's failure is its own: logged, counted, and the
 *    other tenants still run;
 *  - on the same periods, inbound voicemails (docs/inbound.md §7): the call's recording, kept in
 *    the app's bucket (a carrier-recorded call keeps its recording at the carrier, which the
 *    `agency_calls` row points at), is deleted and the spine row forgets it
 *    (`voicemail_key`, `voicemail_seconds`); the spine row goes on the next run;
 *  - on the same periods, roster uploads: an import finished before the cutoff has its files
 *    (the upload, its rejected and skipped rows) deleted from the bucket, then its row (which
 *    holds a sample of rejected rows); and a roster file no import names (a wizard closed after
 *    the upload, an export a job never named) once it is older than a week, or the tenant's period
 *    when shorter (`retention-abandoned-uploads.ts`, SEC103a);
 *  - audit partitions are NOT purged here: `audit/audit-partition-maintenance.ts`
 *    owns creating and dropping them, so two jobs never drop the same partitions;
 *  - the transcript step nulls `conversation_log` AND `transcript_meta` (the
 *    transcript and its provenance, which carries `source_url`) on
 *    `AGENCY_TRANSCRIPT_RETENTION_DAYS`, leaving `call_analysis` to survive until
 *    the row expires; unset = transcripts are not nulled early;
 *  - recordings a call did not ask for (RC5, Manas 2026-11-15): on every run, whatever the
 *    windows, `recording_url` and `recording_duration_seconds` are cleared on every
 *    `agency_calls` row whose `recording_requested` is false. Since RC1 none is stored, so this
 *    clears the links stored before it (VoiceLink recorded on its own default and we kept the
 *    link) and any a future writer lets through. Its failure is the step's own: it is logged and
 *    reported, and the transcript and voicemail steps still run;
 *  - the Live floor's supervisor messages (LF5): on every run, whatever the windows,
 *    `agency_supervisor_messages` rows sent more than `AGENCY_SUPERVISOR_MESSAGE_RETENTION_DAYS` (90)
 *    ago are deleted, in batches; a fixed policy, not `AGENCY_RETENTION_DAYS`. Its failure is its
 *    own step's, as the recording step's;
 *  - the automation run log (MV39): on every run, `agency_action_runs` rows that finished (sent,
 *    delivered, read, failed, skipped, cancelled) more than {@link actionRunRetentionDays} ago are
 *    deleted, in batches: `AGENCY_ACTION_RUN_RETENTION_DAYS` (default 90), or the tenant's retention
 *    period when that is shorter, since a run's payload carries the customer's number and roster
 *    fields and must not outlive the call it was about. A run still
 *    pending or sending is never touched. Its failure is its own step's, as the messages step's;
 *  - the webhook receiver's de-dup rows (MV114): on every run, `agency_integration_events` rows
 *    received more than {@link INTEGRATION_EVENT_RETENTION_DAYS} (30) days ago are deleted, in
 *    batches; a fixed window far beyond MagickVoice's redelivery. Its failure is its own step's;
 *  - talking style (docs/talking-style.md §10.8, TS26, D14), on each tenant's retention period
 *    and never gated by the flag (TS27): a call's `agency_call_style` row (its "Not right?" answers
 *    cascade) is deleted with its call, by the same cutoff on the same instant (`call_started_at` is
 *    the call's `created_at`), and before the call rows, so no reading outlives its call; and a
 *    coaching plan is deleted the window after it closed, or after its review date when it never
 *    closed. Each is its own step (logged and reported, the other steps still run), and a reading a
 *    failed step left is picked up by the next run whether its call is still there or not;
 *  - it is invoked by a timer in `bootstrap/analysis.ts`.
 * Deletes are batched, in FK-safe order; each table's rows go to `retention_rows_deleted_total`
 * and each failed step to `retention_step_failures_total`; the run posts a Slack summary. No log
 * line or report names a number, a contact or a file.
 */

const log = createChildLogger({ component: 'retention-purge' });

/** Rows deleted per DELETE statement — keeps locks short and WAL spikes bounded. */
const BATCH_SIZE = 5000;

interface PurgeTarget {
  table: string;
  /** Its base parameters ($1…$n). Returns the number of rows that would be deleted. */
  countSql: string;
  /** The same base parameters, then the batch size ($n+1). Deletes one batch. */
  deleteSql: string;
}

/** `RetentionPeriods`' per-row cutoff over `alias.column`: `$2` tenants, `$3` their cutoffs, `$4` the deployment's. */
const tenantCutoff = (alias: string, column: string) => perTenantCutoffSql(alias, column, '$2', '$3', '$4');

/**
 * The base parameters of a target walked across tenants with each row held to its own tenant's
 * cutoff: `$1` the latest cutoff of any tenant (the walk's bound on its time index), then
 * {@link perTenantCutoffParams}. `cap` shortens every period to at most it (days).
 */
function acrossTenants(periods: RetentionPeriods, cap?: number): unknown[] {
  const [ids, cutoffs, fallback] = perTenantCutoffParams(periods, cap);
  const latest = cutoffs.reduce((a, b) => (b > a ? b : a), fallback);
  return [latest, ids, cutoffs, fallback];
}

/**
 * Delete `target`'s rows in batches of {@link BATCH_SIZE} until a batch comes back short, telling
 * `counted` each batch's rows as it commits; in dry-run mode, count them once.
 */
async function purgeTarget(target: PurgeTarget, base: unknown[], dryRun: boolean, counted: (rows: number) => void): Promise<void> {
  const pool = getPool();
  if (dryRun) {
    const result = await pool.query<{ n: number }>(target.countSql, base);
    counted(result.rows[0]?.n ?? 0);
    return;
  }
  let deleted: number;
  do {
    const result = await pool.query(target.deleteSql, [...base, BATCH_SIZE]);
    deleted = result.rowCount ?? 0;
    counted(deleted);
  } while (deleted === BATCH_SIZE);
}

/** Count a step's rows on the metric (never in a dry run). */
function deletedMetric(table: RetentionTable, dryRun: boolean): (rows: number) => void {
  return (rows) => { if (!dryRun && rows > 0) retentionRowsDeletedTotal.inc({ table, source: 'purge' }, rows); };
}

/** A failed step: counted on the metric. */
function stepFailed(step: RetentionStep): void {
  retentionStepFailuresTotal.inc({ step });
}

export interface RetentionPurgeReport {
  dry_run: boolean;
  /** The deployment's retention period: `AGENCY_RETENTION_DAYS`, default 180 (SEC100). */
  retention_days: number;
  /** The deployment's row cutoff, ISO. */
  cutoff: string;
  /** Tenants with their own retention period this run: tenant id → days as applied, never under the floor (SEC100, SEC100a). */
  tenant_periods: Record<string, number>;
  /**
   * Tenants whose saved period is under `RETENTION_MIN_DAYS` (saved before the floor was raised):
   * this run used the floor for them (SEC100a). A super-admin re-saves or clears each.
   */
  tenant_periods_raised: string[];
  /** Tenants whose row walk failed this run (the others still ran; the next run carries on). */
  tenants_failed: number;
  /** The first such failure's message, when there was one. */
  tenant_error?: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  /**
   * Rows deleted per table (rows that would be deleted, in dry-run mode): the per-tenant walk's
   * (`retention-tenant-rows.ts`) and the roster uploads' (`agency_ingest_jobs`).
   */
  tables: Record<string, number>;
  /** Roster upload files deleted from the bucket (that would be, in dry-run mode). */
  roster_files_deleted: number;
  /** Roster upload files that could not be deleted this run: their import rows stay for the next. */
  roster_files_failed: number;
  /**
   * Roster files no import names, past their grace (SEC103a: an upload whose wizard was closed
   * before an import was started, an export a job never named), deleted (that would be, in dry-run mode).
   */
  abandoned_uploads_deleted: number;
  /** Such files the bucket refused this run: the next run retries them. */
  abandoned_uploads_failed: number;
  /** Why the abandoned-uploads step failed this run (the listing, the database), when it did. */
  abandoned_uploads_error?: string;
  /**
   * Agency transcripts nulled by the transcript-window step: `conversation_log` and
   * `transcript_meta` cleared on agency_calls older than
   * AGENCY_TRANSCRIPT_RETENTION_DAYS while the row (and `call_analysis`) survives
   * until the row cutoff.
   */
  agency_transcripts_nulled: number;
  /**
   * Recording links cleared on calls that did not ask for a recording (RC5): every run, any age
   * (that would be, in dry-run mode). On a failed step, the batches committed before it.
   */
  unrequested_recordings_cleared: number;
  /**
   * Why the recording step (RC5) failed this run, when it did. Its own failure, not the run's:
   * the steps after it still ran, and the next run carries on where it stopped.
   */
  unrequested_recordings_error?: string;
  /**
   * Inbound voicemails past their tenant's cutoff: their objects deleted from the bucket and their
   * calls' `voicemail_key` cleared (that would be, in dry-run mode).
   */
  inbound_voicemails_deleted: number;
  /** Inbound voicemails whose object could not be deleted this run: their rows keep the key for the next. */
  inbound_voicemails_failed: number;
  /**
   * Supervisor messages older than 90 days deleted (LF5): every run, whatever the windows (that
   * would be, in dry-run mode). On a failed step, the batches committed before it.
   */
  supervisor_messages_deleted: number;
  /** Why the messages step failed this run, when it did; the other steps still ran. */
  supervisor_messages_error?: string;
  /**
   * Automation runs finished more than `action_run_retention_days` ago deleted (MV39): every run
   * (that would be, in dry-run mode). On a failed step, the batches committed before it.
   */
  action_runs_deleted: number;
  /** The run log's own window this run used: {@link actionRunRetentionDays} (a tenant's shorter period wins for it). */
  action_run_retention_days: number;
  /** Why the run-log step failed this run, when it did; the other steps still ran. */
  action_runs_error?: string;
  /** The webhook receiver's de-dup rows past 30 days deleted (MV114): every run. */
  integration_events_deleted: number;
  /** Why that step failed this run, when it did; the other steps still ran. */
  integration_events_error?: string;
  /** Talking style readings past their tenant's period (TS26); readings deleted with their calls are in `tables`. */
  call_styles_deleted: number;
  /** Why the readings step failed this run, when it did; the other steps still ran. */
  call_styles_error?: string;
  /** Coaching plans past their tenant's period after they closed, or after their review date (D14). */
  coaching_plans_deleted: number;
  /** Why the plans step failed this run, when it did; the other steps still ran. */
  coaching_plans_error?: string;
  error?: string;
}

export interface RetentionPurgeOptions {
  dryRun?: boolean;
  /** Free-text origin tag for logs/Slack (e.g. 'scheduler', 'manual'). */
  requestedBy?: string;
}

let purgeRunning = false;

export function isPurgeRunning(): boolean {
  return purgeRunning;
}

/**
 * Deletes customer data past each tenant's retention period (SEC100, SEC103) and runs the
 * fixed-window steps (recording links, supervisor messages, the run log, the receiver's events,
 * transcripts). Config tables and the DNC list are never touched.
 *
 * Runs batched deletes to avoid long locks. Posts a summary to the Slack
 * webhook (RETENTION_SLACK_WEBHOOK_URL) when configured. Never throws except when a
 * purge is already running — errors are logged, reported to Slack, and returned on
 * the report.
 */
export async function runRetentionPurge(opts: RetentionPurgeOptions = {}): Promise<RetentionPurgeReport> {
  if (purgeRunning) {
    throw new Error('A retention purge is already running');
  }
  purgeRunning = true;

  const dryRun = opts.dryRun ?? false;
  const startedAt = new Date();
  const defaultDays = config.retention.agencyRetentionDays;

  const report: RetentionPurgeReport = {
    dry_run: dryRun,
    retention_days: defaultDays,
    cutoff: new Date(startedAt.getTime() - defaultDays * 24 * 60 * 60 * 1000).toISOString(),
    tenant_periods: {},
    tenant_periods_raised: [],
    tenants_failed: 0,
    started_at: startedAt.toISOString(),
    finished_at: '',
    duration_ms: 0,
    tables: {},
    roster_files_deleted: 0,
    roster_files_failed: 0,
    abandoned_uploads_deleted: 0,
    abandoned_uploads_failed: 0,
    agency_transcripts_nulled: 0,
    unrequested_recordings_cleared: 0,
    inbound_voicemails_deleted: 0,
    inbound_voicemails_failed: 0,
    supervisor_messages_deleted: 0,
    action_runs_deleted: 0,
    integration_events_deleted: 0,
    call_styles_deleted: 0,
    coaching_plans_deleted: 0,
    action_run_retention_days: actionRunRetentionDays(config.retention),
  };

  log.info(
    { retentionDays: report.retention_days, cutoff: report.cutoff, dryRun, requestedBy: opts.requestedBy },
    'Retention purge started',
  );

  try {
    const periods = await loadRetentionPeriods(defaultDays, config.retention.minDays);
    report.cutoff = periods.defaultCutoff.toISOString();
    report.tenant_periods = Object.fromEntries(periods.overrides);
    report.tenant_periods_raised = [...periods.raisedToFloor];
    if (periods.raisedToFloor.length > 0) {
      log.warn({ tenantIds: periods.raisedToFloor, minDays: config.retention.minDays },
        'Tenants whose own retention period is under RETENTION_MIN_DAYS are kept for the floor instead — re-save or clear their period');
    }

    // Talking style readings first, so none outlives its call (TS26). Their own step: a failure
    // is logged and reported, the call rows still go, and the next run takes what is left.
    try {
      await purgeTarget(CALL_STYLE_TARGET, acrossTenants(periods), dryRun, (rows) => {
        report.call_styles_deleted += rows;
        deletedMetric('agency_call_style', dryRun)(rows);
      });
    } catch (err: any) {
      report.call_styles_error = err?.message ?? String(err);
      stepFailed('call_styles');
      log.error({ err, deleted: report.call_styles_deleted },
        'Deleting talking style readings past the retention period failed — the other retention steps still run; the next run carries on');
    }

    // Each tenant's customer rows on its own period (SEC103). A tenant's failure is its own.
    for (const tenantId of await listTenantIds()) {
      try {
        await purgeTenantRows(tenantId, periods.cutoffFor(tenantId), dryRun, (table, rows) => {
          report.tables[table] = (report.tables[table] ?? 0) + rows;
        });
      } catch (err: any) {
        report.tenants_failed += 1;
        report.tenant_error ??= err?.message ?? String(err);
        stepFailed('tenant');
        log.error({ err, tenantId },
          'Deleting a tenant\'s customer data past its retention period failed — the other tenants still run; the next run carries on');
      }
    }
    if (!dryRun) log.info({ tables: report.tables, tenantsFailed: report.tenants_failed }, 'Customer data past the retention period deleted');

    // Coaching plans (D14): the period after they closed, or after the review date when never
    // closed. Their own step, as the readings'.
    try {
      await purgeTarget(COACHING_PLANS_TARGET, acrossTenants(periods), dryRun, (rows) => {
        report.coaching_plans_deleted += rows;
        deletedMetric('agency_coaching_plans', dryRun)(rows);
      });
    } catch (err: any) {
      report.coaching_plans_error = err?.message ?? String(err);
      stepFailed('coaching_plans');
      log.error({ err, deleted: report.coaching_plans_deleted },
        'Deleting coaching plans past the retention period failed — the other retention steps still run; the next run carries on');
    }

    // Recordings a call did not ask for (RC5): every run, any age, before the windows below. Its
    // failure (a statement timeout on a large backlog, say) is caught here, so it never holds
    // back the transcript and voicemail steps; the batches it committed stay cleared.
    try {
      await purgeUnrequestedRecordings(dryRun, report);
    } catch (err: any) {
      report.unrequested_recordings_error = err?.message ?? String(err);
      stepFailed('unrequested_recordings');
      log.error({ err, recordingsCleared: report.unrequested_recordings_cleared },
        'Clearing recording links on calls that did not ask for one failed — the other retention steps still run; the next run carries on');
    }

    // Supervisor messages past 90 days (LF5): every run, whatever the windows. Its failure is its
    // own, as the recording step's: the steps after it still run.
    try {
      await purgeSupervisorMessages(dryRun, report);
    } catch (err: any) {
      report.supervisor_messages_error = err?.message ?? String(err);
      stepFailed('supervisor_messages');
      log.error({ err, messagesDeleted: report.supervisor_messages_deleted },
        'Deleting supervisor messages past their 90 days failed — the other retention steps still run; the next run carries on');
    }

    // The automation run log (MV39): every run; its own window or the tenant's period, whichever
    // is shorter. Its failure is its own.
    try {
      await purgeActionRuns(dryRun, report, periods);
    } catch (err: any) {
      report.action_runs_error = err?.message ?? String(err);
      stepFailed('action_runs');
      log.error({ err, runsDeleted: report.action_runs_deleted },
        'Deleting finished automation runs past their retention failed — the other retention steps still run; the next run carries on');
    }

    // The webhook receiver's de-dup rows (MV114): every run, a fixed window; its failure is its own.
    try {
      await purgeTarget(INTEGRATION_EVENTS_TARGET, [new Date(Date.now() - INTEGRATION_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000)], dryRun,
        (rows) => { report.integration_events_deleted += rows; });
    } catch (err: any) {
      report.integration_events_error = err?.message ?? String(err);
      stepFailed('integration_events');
      log.error({ err, eventsDeleted: report.integration_events_deleted },
        'Deleting MagickVoice event rows past their 30 days failed — the other retention steps still run; the next run carries on');
    }

    // Transcript window: null conversation_log + transcript_meta on agency_calls
    // older than the (shorter) transcript-retention window, leaving call_analysis +
    // the row intact until the tenant's period handles agency_calls.
    const transcriptDays = config.retention.agencyTranscriptRetentionDays;
    if (transcriptDays !== undefined) {
      report.agency_transcripts_nulled = await purgeAgencyTranscripts(dryRun, transcriptDays);
    }

    // Last: the steps that depend on the bucket, so an object store that is down (or not
    // configured) never holds back the database steps above.
    const voicemails = await purgeInboundVoicemails(dryRun, periods);
    report.inbound_voicemails_deleted = voicemails.deleted;
    report.inbound_voicemails_failed = voicemails.failed;
    if (voicemails.failed > 0) stepFailed('voicemails');

    try {
      await purgeRosterFiles(dryRun, periods, report);
    } catch (err: any) {
      stepFailed('roster_files');
      log.error({ err, filesDeleted: report.roster_files_deleted },
        'Deleting roster uploads past the retention period failed — the next run carries on');
    }
    if (report.roster_files_failed > 0) stepFailed('roster_files');

    // After the imports' own files: roster files no import names, past their grace (SEC103a).
    // Its failure is its own, counted on the roster files' step.
    if (!dryRun && !isStorageConfigured()) {
      log.warn('No bucket is configured — roster files no import names are left for a run that can delete them');
    } else {
      try {
        const swept = await purgeAbandonedRosterUploads(periods, dryRun);
        report.abandoned_uploads_deleted = swept.deleted;
        report.abandoned_uploads_failed = swept.failed;
        if (swept.failed > 0) stepFailed('roster_files');
      } catch (err: any) {
        report.abandoned_uploads_error = err?.message ?? String(err);
        stepFailed('roster_files');
        log.error({ err },
          'Deleting roster files no import names failed — the other retention steps still ran; the next run carries on');
      }
    }
  } catch (err: any) {
    report.error = err?.message ?? String(err);
    stepFailed('run');
    log.error({ err, report }, 'Retention purge failed');
  } finally {
    purgeRunning = false;
    report.finished_at = new Date().toISOString();
    report.duration_ms = Date.now() - startedAt.getTime();
  }

  if (!report.error) {
    log.info({ report }, 'Retention purge complete');
  }

  await postSlackSummary(report, opts.requestedBy);
  return report;
}

/**
 * Transcript window: NULL `conversation_log` and `transcript_meta` on agency_calls
 * whose transcript has aged past the transcript-retention window, while leaving
 * `call_analysis` (the durable business value) and the row itself intact until the
 * row purge. `transcript_meta` goes too: it carries `source_url`, the recording
 * location, and is the transcript's provenance. Only touches rows that still carry
 * a transcript, so it's a no-op once cleared. In dry-run mode it counts without
 * writing.
 */
async function purgeAgencyTranscripts(dryRun: boolean, retentionDays: number): Promise<number> {
  const pool = getPool();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const hasTranscript = '(conversation_log IS NOT NULL OR transcript_meta IS NOT NULL)';

  if (dryRun) {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agency_calls
       WHERE created_at < $1 AND ${hasTranscript}`,
      [cutoff],
    );
    return result.rows[0]?.n ?? 0;
  }

  let total = 0;
  let updated: number;
  do {
    const result = await pool.query(
      `UPDATE agency_calls SET conversation_log = NULL, transcript_meta = NULL
       WHERE id IN (
         SELECT id FROM agency_calls
         WHERE created_at < $1 AND ${hasTranscript}
         LIMIT $2)`,
      [cutoff, BATCH_SIZE],
    );
    updated = result.rowCount ?? 0;
    total += updated;
  } while (updated === BATCH_SIZE);
  if (total > 0) {
    log.info({ transcriptsNulled: total }, 'Transcripts nulled (retention window)');
  }
  return total;
}

/**
 * The calls holding a recording link they did not ask for. Spelled exactly as
 * `idx_agency_calls_recording_unrequested`'s predicate (0046), so the planner can prove each read
 * implies it and walk that index, which holds only these rows.
 */
const UNREQUESTED_RECORDING = 'recording_url IS NOT NULL AND NOT recording_requested';

/** Below every id: the recording step's keyset starts here (`gen_random_uuid` never returns it). */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * One batch of the recording step: $1 = batch size, $2 = the last id of the previous batch.
 * Picks with `WITH picked AS MATERIALIZED (… FOR UPDATE SKIP LOCKED)` (packages/db/CLAUDE.md), so
 * the batch is exactly the rows picked, never a re-run of the pick; a row another transaction
 * holds is skipped for the next run. A keyset on id, so no batch walks the index entries the
 * batches before it cleared. `picked` below the batch size means the walk reached the end.
 */
export const CLEAR_UNREQUESTED_RECORDINGS_SQL = `WITH picked AS MATERIALIZED (
         SELECT id FROM agency_calls
          WHERE ${UNREQUESTED_RECORDING} AND id > $2::uuid
          ORDER BY id
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       ), cleared AS (
         UPDATE agency_calls k SET recording_url = NULL, recording_duration_seconds = NULL
           FROM picked WHERE k.id = picked.id
         RETURNING k.id
       )
       SELECT (SELECT count(*) FROM picked)::int AS picked,
              (SELECT count(*) FROM cleared)::int AS cleared,
              (SELECT id FROM picked ORDER BY id DESC LIMIT 1) AS last_id`;

/**
 * Recordings a call did not ask for (RC5, Manas 2026-11-15): clear `recording_url` and
 * `recording_duration_seconds` on every call whose `recording_requested` is false, in batches,
 * adding each batch to `report.unrequested_recordings_cleared` as it commits (so a failure part
 * way still reports what was done). Every read already treats such a link as "not recorded"
 * (RC1); this removes the link itself. Our link only: a carrier that recorded anyway (VoiceLink,
 * on its own account default) still holds the audio. Only rows that still carry a link, so a
 * no-op once cleared; reads `idx_agency_calls_recording_unrequested` (0046), which then holds
 * nothing, so a run with nothing to clear reads next to nothing.
 *
 * Insights: 0012's row trigger on `recording_url` fires for each cleared call and inserts one
 * dirty mark for its attempt's bucket (none for a soft-phone or inbound call, which has no
 * attempt). The recompute counts the same as before (RC1's reads already left the link out, and
 * 0043 had marked those buckets), and the job claims every mark of a bucket at once, so the cost
 * is one small insert per cleared row, once, on the first run after RC1; nothing else needs doing.
 * In dry-run mode it counts.
 */
async function purgeUnrequestedRecordings(dryRun: boolean, report: RetentionPurgeReport): Promise<void> {
  const pool = getPool();
  if (dryRun) {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agency_calls WHERE ${UNREQUESTED_RECORDING}`,
    );
    report.unrequested_recordings_cleared = result.rows[0]?.n ?? 0;
    return;
  }
  let after = NIL_UUID;
  for (;;) {
    const { rows }: { rows: Array<{ picked: number; cleared: number; last_id: string | null }> } =
      await pool.query(CLEAR_UNREQUESTED_RECORDINGS_SQL, [BATCH_SIZE, after]);
    const batch = rows[0];
    report.unrequested_recordings_cleared += batch?.cleared ?? 0;
    if (!batch || batch.picked < BATCH_SIZE || batch.last_id === null) break;
    after = batch.last_id;
  }
  if (report.unrequested_recordings_cleared > 0) {
    log.info({ recordingsCleared: report.unrequested_recordings_cleared }, 'Recording links cleared on calls that did not ask for a recording');
  }
}

/**
 * One batch of the messages step: $1 = cutoff, $2 = batch size. Picks with `MATERIALIZED … FOR
 * UPDATE SKIP LOCKED` (packages/db/CLAUDE.md), so a batch deletes exactly the rows picked, on
 * `idx_agency_supervisor_messages_sent_at` (0052).
 */
export const DELETE_OLD_SUPERVISOR_MESSAGES_SQL = `WITH old_messages AS MATERIALIZED (
         SELECT id FROM agency_supervisor_messages
          WHERE sent_at < $1
          ORDER BY sent_at
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM agency_supervisor_messages m USING old_messages WHERE m.id = old_messages.id`;

/** The messages step's target: its own table and fixed 90-day cutoff, outside the retention periods. */
const SUPERVISOR_MESSAGES_TARGET: PurgeTarget = {
  table: 'agency_supervisor_messages',
  countSql: 'SELECT count(*)::int AS n FROM agency_supervisor_messages WHERE sent_at < $1',
  deleteSql: DELETE_OLD_SUPERVISOR_MESSAGES_SQL,
};

/**
 * The Live floor's supervisor messages (LF5): kept {@link AGENCY_SUPERVISOR_MESSAGE_RETENTION_DAYS}
 * days from when they were sent, then deleted, in batches ({@link purgeTarget}), adding each batch to
 * `report.supervisor_messages_deleted` as it commits. A fixed policy (Manas, LF5), so it runs on
 * every run whatever `AGENCY_RETENTION_DAYS` says. In dry-run mode it counts.
 */
async function purgeSupervisorMessages(dryRun: boolean, report: RetentionPurgeReport): Promise<void> {
  const cutoff = new Date(Date.now() - AGENCY_SUPERVISOR_MESSAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await purgeTarget(SUPERVISOR_MESSAGES_TARGET, [cutoff], dryRun, (rows) => { report.supervisor_messages_deleted += rows; });
  if (dryRun) return;
  if (report.supervisor_messages_deleted > 0) {
    log.info({ messagesDeleted: report.supervisor_messages_deleted }, 'Supervisor messages past their 90 days deleted');
  }
}

/**
 * One batch of the talking style readings step (TS26): {@link acrossTenants}' parameters, then `$5`
 * the batch size. A reading goes with its call: `call_started_at` is the call's `created_at`, so the
 * same tenant cutoff on the same instant takes both (and the per-tenant walk deletes a call's reading
 * in the statement that deletes the call). Picked `MATERIALIZED … FOR UPDATE SKIP LOCKED` as the
 * messages step's, on `idx_agency_call_style_started` (`call_started_at`, 0090), bounded by `$1`, the
 * latest cutoff of any tenant: each batch reads only the rows past a period, never the whole table.
 * The integration suite holds the plan.
 */
export const DELETE_OLD_CALL_STYLES_SQL = `WITH old_styles AS MATERIALIZED (
         SELECT call_id FROM agency_call_style x
          WHERE x.call_started_at < $1 AND ${tenantCutoff('x', 'call_started_at')}
          LIMIT $5
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM agency_call_style s USING old_styles WHERE s.call_id = old_styles.call_id`;

/** The dry run's count of the readings step, on the same index. */
export const CALL_STYLE_COUNT_SQL = `SELECT count(*)::int AS n FROM agency_call_style x
  WHERE x.call_started_at < $1 AND ${tenantCutoff('x', 'call_started_at')}`;

const CALL_STYLE_TARGET: PurgeTarget = {
  table: 'agency_call_style',
  countSql: CALL_STYLE_COUNT_SQL,
  deleteSql: DELETE_OLD_CALL_STYLES_SQL,
};

/** The tenant's cutoff for a plan row `x` ({@link acrossTenants}' `$2`…`$4`). */
const PLAN_CUTOFF = `COALESCE(
           (SELECT o.cutoff FROM unnest($2::uuid[], $3::timestamptz[]) AS o(tenant_id, cutoff) WHERE o.tenant_id = x.tenant_id),
           $4::timestamptz)`;

/**
 * A coaching plan past its retention (D14, TS28): closed before its tenant's cutoff, or never
 * closed and its review date (a local date) before that cutoff's UTC date. `$1` is unused by the
 * predicate but kept so every across-tenants target takes the same parameters.
 */
const PLAN_EXPIRED_SQL = `($1::timestamptz IS NOT NULL AND (x.closed_at < ${PLAN_CUTOFF}
          OR (x.closed_at IS NULL AND x.review_on < (${PLAN_CUTOFF} AT TIME ZONE 'UTC')::date)))`;

/** One batch of the plans step: {@link acrossTenants}' parameters, `$5` batch size. A small table: a few plans per agent. */
export const DELETE_OLD_COACHING_PLANS_SQL = `WITH old_plans AS MATERIALIZED (
         SELECT id FROM agency_coaching_plans x
          WHERE ${PLAN_EXPIRED_SQL}
          LIMIT $5
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM agency_coaching_plans p USING old_plans WHERE p.id = old_plans.id`;

const COACHING_PLANS_TARGET: PurgeTarget = {
  table: 'agency_coaching_plans',
  countSql: `SELECT count(*)::int AS n FROM agency_coaching_plans x WHERE ${PLAN_EXPIRED_SQL}`,
  deleteSql: DELETE_OLD_COACHING_PLANS_SQL,
};

/** The run statuses that are finished: what the run-log step may delete (MV39). */
const FINISHED_RUN_STATUSES_SQL = `('sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled')`;

/**
 * One batch of the run-log step (MV39): {@link acrossTenants}' parameters (each period capped at the
 * run log's own window), `$5` batch size. Finished runs by when they finished, on
 * `idx_agency_action_runs_finished` (0080), bounded by `$1`, picked `MATERIALIZED … FOR UPDATE SKIP
 * LOCKED` as the messages step's.
 *
 * The contact's turn of a rule that runs once per contact outlives the run that took it (MV163,
 * `agency_automation_turns`): the turn of a run that gave it back goes with the run, since a turn
 * whose run is gone reads as used; any other is kept, its time moved on to when the run was sent, so
 * "once in N hours" still counts from the start.
 */
export const DELETE_OLD_ACTION_RUNS_SQL = `WITH old_runs AS MATERIALIZED (
         SELECT id, sent_at, ${turnGivenBackSql('x.')} AS turn_given_back FROM agency_action_runs x
          WHERE x.status IN ${FINISHED_RUN_STATUSES_SQL} AND x.finished_at < $1
            AND ${tenantCutoff('x', 'finished_at')}
          ORDER BY x.finished_at
          LIMIT $5
          FOR UPDATE SKIP LOCKED
       ), turns_back AS (
         DELETE FROM agency_automation_turns t USING old_runs WHERE t.run_id = old_runs.id AND old_runs.turn_given_back
       ), turns_kept AS (
         UPDATE agency_automation_turns t SET used_at = old_runs.sent_at
           FROM old_runs WHERE t.run_id = old_runs.id AND NOT old_runs.turn_given_back AND old_runs.sent_at > t.used_at
       )
       DELETE FROM agency_action_runs r USING old_runs WHERE r.id = old_runs.id`;

const ACTION_RUNS_TARGET: PurgeTarget = {
  table: 'agency_action_runs',
  countSql: `SELECT count(*)::int AS n FROM agency_action_runs x
    WHERE x.status IN ${FINISHED_RUN_STATUSES_SQL} AND x.finished_at < $1 AND ${tenantCutoff('x', 'finished_at')}`,
  deleteSql: DELETE_OLD_ACTION_RUNS_SQL,
};

/**
 * How many days a finished automation run is kept at most (MV39): the run log's own window
 * (`AGENCY_ACTION_RUN_RETENTION_DAYS`, default 90) or the deployment's retention period
 * (`AGENCY_RETENTION_DAYS`), whichever is smaller. A run's payload is the message as sent: the
 * customer's number and roster fields, which are call data and go when the call goes. A tenant
 * whose own period is shorter has its runs go at that period (`purgeActionRuns`).
 */
export function actionRunRetentionDays(retention: { agencyActionRunRetentionDays: number; agencyRetentionDays: number }): number {
  return Math.min(retention.agencyActionRunRetentionDays, retention.agencyRetentionDays);
}

/** The run-log step (MV39): finished runs past their window (the run log's, or the tenant's shorter period) deleted, in batches. */
async function purgeActionRuns(dryRun: boolean, report: RetentionPurgeReport, periods: RetentionPeriods): Promise<void> {
  const days = config.retention.agencyActionRunRetentionDays;
  await purgeTarget(ACTION_RUNS_TARGET, acrossTenants(periods, days), dryRun, (rows) => {
    report.action_runs_deleted += rows;
    deletedMetric('agency_action_runs', dryRun)(rows);
  });
  if (!dryRun && report.action_runs_deleted > 0) {
    log.info({ runsDeleted: report.action_runs_deleted, days: report.action_run_retention_days }, 'Finished automation runs past their retention deleted');
  }
}

/** How long the webhook receiver keeps an event's de-dup row (MV114): far past MagickVoice's redelivery window. */
export const INTEGRATION_EVENT_RETENTION_DAYS = 30;

/** One batch of the receiver's de-dup rows (MV114): $1 cutoff, $2 batch size, oldest first on `idx_agency_integration_events_received`. */
export const DELETE_OLD_INTEGRATION_EVENTS_SQL = `WITH old_events AS MATERIALIZED (
         SELECT link_id, event_id FROM agency_integration_events
          WHERE received_at < $1
          ORDER BY received_at
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM agency_integration_events e USING old_events
        WHERE e.link_id = old_events.link_id AND e.event_id = old_events.event_id`;

const INTEGRATION_EVENTS_TARGET: PurgeTarget = {
  table: 'agency_integration_events',
  countSql: 'SELECT count(*)::int AS n FROM agency_integration_events WHERE received_at < $1',
  deleteSql: DELETE_OLD_INTEGRATION_EVENTS_SQL,
};

/** Voicemails deleted per batch: each is one object delete, so far fewer than a row batch. */
const VOICEMAIL_BATCH_SIZE = 200;

/**
 * Inbound voicemails on each tenant's retention period (docs/inbound.md §7, SEC103): for every call
 * that arrived before its tenant's cutoff and still names a voicemail, the object is deleted from the bucket, THEN the
 * row forgets it (only while it still names that key), so an object is never orphaned by a
 * cleared row. A delete that fails leaves its row naming the object for the next run and is
 * counted in `failed`; the rest go on (a keyset walk, so a failing row is not read again in this
 * run). With no bucket configured nothing can be deleted: the step is skipped with a warning and
 * the rows keep their keys. In dry-run mode it counts.
 */
async function purgeInboundVoicemails(dryRun: boolean, periods: RetentionPeriods): Promise<{ deleted: number; failed: number }> {
  const pool = getPool();
  const [bound, ids, cutoffs, fallback] = acrossTenants(periods);
  if (dryRun) {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agency_inbound_calls x
        WHERE x.voicemail_key IS NOT NULL AND x.arrived_at < $1 AND ${tenantCutoff('x', 'arrived_at')}`,
      [bound, ids, cutoffs, fallback],
    );
    return { deleted: result.rows[0]?.n ?? 0, failed: 0 };
  }
  if (!isStorageConfigured()) {
    log.warn('No audio bucket is configured — inbound voicemails past the window are left for a run that can delete them');
    return { deleted: 0, failed: 0 };
  }
  let deleted = 0;
  let failed = 0;
  let after = null as { arrivedAt: Date; id: string } | null;
  for (;;) {
    const { rows }: { rows: Array<{ id: string; voicemail_key: string; arrived_at: Date }> } = await pool.query(
      `SELECT x.id, x.voicemail_key, x.arrived_at FROM agency_inbound_calls x
        WHERE x.voicemail_key IS NOT NULL AND x.arrived_at < $1 AND ${tenantCutoff('x', 'arrived_at')}
          AND ($6::timestamptz IS NULL OR (x.arrived_at, x.id) > ($6::timestamptz, $7::uuid))
        ORDER BY x.arrived_at, x.id
        LIMIT $5`,
      [bound, ids, cutoffs, fallback, VOICEMAIL_BATCH_SIZE, after?.arrivedAt ?? null, after?.id ?? null],
    );
    for (const row of rows) {
      try {
        await deleteFile(row.voicemail_key);
        const cleared = await pool.query(
          `UPDATE agency_inbound_calls SET voicemail_key = NULL, voicemail_seconds = NULL
            WHERE id = $1 AND voicemail_key = $2`,
          [row.id, row.voicemail_key],
        );
        deleted += cleared.rowCount ?? 0;
        if ((cleared.rowCount ?? 0) > 0) retentionRowsDeletedTotal.inc({ table: 'inbound_voicemails', source: 'purge' });
      } catch (err) {
        failed++;
        log.warn({ err, inboundCallId: row.id }, 'Could not delete an inbound voicemail — the next run retries it');
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < VOICEMAIL_BATCH_SIZE) break;
    after = { arrivedAt: last.arrived_at, id: last.id };
  }
  if (deleted > 0 || failed > 0) log.info({ voicemailsDeleted: deleted, voicemailsFailed: failed }, 'Inbound voicemails deleted (retention window)');
  return { deleted, failed };
}

/** Roster imports whose files are deleted per batch: each is up to three object deletes. */
const ROSTER_BATCH_SIZE = 100;

/**
 * Roster uploads on each tenant's retention period (SEC103): an import that finished (completed,
 * failed or cancelled) before its tenant's cutoff has its files deleted from the bucket (the
 * upload, the rejected rows, the skipped rows), THEN its row (which holds a sample of the rejected
 * rows) is deleted. A file that cannot be deleted keeps its row for the next run and is counted in
 * `roster_files_failed`. With no bucket configured the step is skipped with a warning. Walks
 * `idx_agency_ingest_jobs_tenant` (tenant_id, created_at DESC) per tenant. In dry-run mode it counts.
 */
async function purgeRosterFiles(dryRun: boolean, periods: RetentionPeriods, report: RetentionPurgeReport): Promise<void> {
  const pool = getPool();
  const finishedBefore = `tenant_id = $1::uuid AND status IN ('completed', 'failed', 'cancelled')
          AND created_at < $2::timestamptz AND COALESCE(finished_at, updated_at) < $2::timestamptz`;
  if (!dryRun && !isStorageConfigured()) {
    log.warn('No bucket is configured — roster uploads past the retention period are left for a run that can delete them');
    return;
  }
  for (const tenantId of await listTenantIds()) {
    const cutoff = periods.cutoffFor(tenantId);
    if (dryRun) {
      const { rows: [c] } = await pool.query<{ n: number; files: number }>(
        `SELECT count(*)::int AS n,
                (count(*) + count(rejected_s3_key) + count(skipped_s3_key))::int AS files
           FROM agency_ingest_jobs WHERE ${finishedBefore}`, [tenantId, cutoff]);
      if (c && c.n > 0) report.tables['agency_ingest_jobs'] = (report.tables['agency_ingest_jobs'] ?? 0) + c.n;
      report.roster_files_deleted += c?.files ?? 0;
      continue;
    }
    let after = null as { createdAt: string; id: string } | null;
    for (;;) {
      // `created_at` as text: a JS Date drops the microseconds and the keyset would skip rows.
      const { rows }: { rows: Array<{ id: string; created_at: string; s3_key: string; rejected_s3_key: string | null; skipped_s3_key: string | null }> } =
        await pool.query(
          `SELECT id, created_at::text AS created_at, s3_key, rejected_s3_key, skipped_s3_key FROM agency_ingest_jobs
            WHERE ${finishedBefore}
              AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
            ORDER BY created_at DESC, id DESC
            LIMIT $5`,
          [tenantId, cutoff, after?.createdAt ?? null, after?.id ?? null, ROSTER_BATCH_SIZE],
        );
      for (const job of rows) {
        const keys = [job.s3_key, job.rejected_s3_key, job.skipped_s3_key].filter((k): k is string => !!k);
        try {
          for (const key of keys) await deleteFile(key);
          report.roster_files_deleted += keys.length;
          retentionRowsDeletedTotal.inc({ table: 'agency_ingest_jobs', source: 'purge' });
          const gone = await pool.query('DELETE FROM agency_ingest_jobs WHERE id = $1::uuid', [job.id]);
          if ((gone.rowCount ?? 0) > 0) report.tables['agency_ingest_jobs'] = (report.tables['agency_ingest_jobs'] ?? 0) + 1;
        } catch (err) {
          report.roster_files_failed += 1;
          log.warn({ err, tenantId, ingestJobId: job.id }, 'Could not delete a roster upload past the retention period — the next run retries it');
        }
      }
      const last = rows.at(-1);
      if (!last || rows.length < ROSTER_BATCH_SIZE) break;
      after = { createdAt: last.created_at, id: last.id };
    }
  }
}

/** Posts the run summary to the configured Slack incoming webhook. Best-effort. */
async function postSlackSummary(report: RetentionPurgeReport, requestedBy?: string): Promise<void> {
  const webhookUrl = config.retention.slackWebhookUrl;
  if (!webhookUrl) return;

  const totalRows = Object.values(report.tables).reduce((a, b) => a + b, 0);
  const tableLines = Object.entries(report.tables)
    .map(([table, n]) => `• \`${table}\`: ${n.toLocaleString()}`)
    .join('\n');

  const title = report.error
    ? ':rotating_light: Retention purge FAILED'
    : report.unrequested_recordings_error || report.supervisor_messages_error || report.action_runs_error || report.integration_events_error
      || report.call_styles_error || report.coaching_plans_error || report.tenants_failed > 0
      || report.inbound_voicemails_failed > 0 || report.roster_files_failed > 0
      || report.abandoned_uploads_failed > 0 || report.abandoned_uploads_error
      ? ':warning: Retention purge complete, one step failed'
      : report.dry_run
        ? ':mag: Retention purge — dry run'
        : ':wastebasket: Retention purge complete';

  const text = [
    `*${title}*`,
    `Environment: \`${config.server.env}\` · Retention: ${report.retention_days} days · Cutoff: ${report.cutoff}`,
    Object.keys(report.tenant_periods).length > 0
      ? `Tenants with their own period: ${Object.keys(report.tenant_periods).length.toLocaleString()}`
      : null,
    report.tenant_periods_raised.length > 0
      ? `Tenants whose own period is under RETENTION_MIN_DAYS, kept for the floor instead: ${report.tenant_periods_raised.length.toLocaleString()}`
      : null,
    report.tenants_failed > 0
      ? `tenants whose rows FAILED (the others ran; the next run carries on): ${report.tenants_failed.toLocaleString()} — ${report.tenant_error ?? ''}`
      : null,
    requestedBy ? `Triggered by: ${requestedBy}` : null,
    report.error ? `Error: ${report.error}` : null,
    `Rows ${report.dry_run ? 'matched' : 'deleted'} (${totalRows.toLocaleString()} total):`,
    tableLines,
    `agency transcripts nulled: ${report.agency_transcripts_nulled.toLocaleString()}`,
    `recording links cleared (calls that did not ask for one): ${report.unrequested_recordings_cleared.toLocaleString()}`,
    report.unrequested_recordings_error
      ? `recording links step FAILED (the other steps ran; the next run carries on): ${report.unrequested_recordings_error}`
      : null,
    `supervisor messages past 90 days ${report.dry_run ? 'matched' : 'deleted'}: ${report.supervisor_messages_deleted.toLocaleString()}`,
    report.supervisor_messages_error
      ? `supervisor messages step FAILED (the other steps ran; the next run carries on): ${report.supervisor_messages_error}`
      : null,
    `automation runs past their retention ${report.dry_run ? 'matched' : 'deleted'}: ${report.action_runs_deleted.toLocaleString()}`,
    report.action_runs_error
      ? `automation runs step FAILED (the other steps ran; the next run carries on): ${report.action_runs_error}`
      : null,
    `MagickVoice event rows past 30 days ${report.dry_run ? 'matched' : 'deleted'}: ${report.integration_events_deleted.toLocaleString()}`,
    report.integration_events_error
      ? `MagickVoice event rows step FAILED (the other steps ran; the next run carries on): ${report.integration_events_error}`
      : null,
    `inbound voicemails ${report.dry_run ? 'matched' : 'deleted'}: ${report.inbound_voicemails_deleted.toLocaleString()}`,
    report.inbound_voicemails_failed > 0
      ? `inbound voicemails not deleted (retried next run): ${report.inbound_voicemails_failed.toLocaleString()}`
      : null,
    `roster upload files ${report.dry_run ? 'matched' : 'deleted'}: ${report.roster_files_deleted.toLocaleString()}`,
    report.roster_files_failed > 0
      ? `roster uploads not deleted (retried next run): ${report.roster_files_failed.toLocaleString()}`
      : null,
    `roster files no import names, past ${ABANDONED_UPLOAD_GRACE_DAYS} days, ${report.dry_run ? 'matched' : 'deleted'}: ${report.abandoned_uploads_deleted.toLocaleString()}`,
    report.abandoned_uploads_failed > 0
      ? `roster files no import names not deleted (retried next run): ${report.abandoned_uploads_failed.toLocaleString()}`
      : null,
    report.abandoned_uploads_error
      ? `roster files no import names step FAILED (the other steps ran; the next run carries on): ${report.abandoned_uploads_error}`
      : null,
    `talking style readings ${report.dry_run ? 'matched' : 'deleted'}: ${report.call_styles_deleted.toLocaleString()}`,
    report.call_styles_error
      ? `talking style readings step FAILED (the other steps ran; the next run carries on): ${report.call_styles_error}`
      : null,
    `coaching plans ${report.dry_run ? 'matched' : 'deleted'}: ${report.coaching_plans_deleted.toLocaleString()}`,
    report.coaching_plans_error
      ? `coaching plans step FAILED (the other steps ran; the next run carries on): ${report.coaching_plans_error}`
      : null,
    `Duration: ${(report.duration_ms / 1000).toFixed(1)}s`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  try {
    await withRetry(
      async () => {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          throw new Error(`Slack webhook returned ${res.status}`);
        }
      },
      { maxRetries: 2, baseDelayMs: 1000 },
    );
  } catch (err) {
    log.error({ err }, 'Failed to post retention purge summary to Slack');
  }
}
