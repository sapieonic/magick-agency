import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { retentionRowsDeletedTotal, type RetentionTable } from '@magick-agency/observability/metrics/analysis';
import { insightsCarryCtes } from '../db/repositories/agency/insights-rollup-sql.js';
import { RETENTION_PURGE_SETTING_SQL } from './retention-periods.js';

/*
 * One tenant's customer rows past its retention period (docs/security.md §6, SEC103): the calls
 * (their analysis jobs and readings with them), the dialler attempts, the soft-phone and inbound
 * calls, the contacts (the roster), the settled DNC outbox rows and the removed DNC entries.
 *
 * What "past the period" is measured from, so a live campaign is never broken:
 *  - a call, an attempt, a soft-phone call: its `created_at`, and only once it has ended (a call
 *    ringing or in progress within the last day, a job still transcribing, an attempt not ended, a
 *    soft-phone call not yet settled is never touched);
 *  - an inbound call: its `arrived_at`, once ended, settled if it was answered, and once its
 *    voicemail has gone (the voicemail step deletes the object first; the row follows next run);
 *  - a contact: its last change (`updated_at`, which every dial, outcome and edit moves on), and
 *    only when nothing waits on it: it is completed, exhausted or suppressed, or its campaign has
 *    been completed or stopped and untouched for the period; never while it has a live attempt or
 *    an unsettled soft-phone call, nor while an inbound call matched to it is live or owes its
 *    outcome (SEC103b). So a running campaign keeps every contact it may still dial;
 *  - a settled DNC outbox row: when it settled (`updated_at`); a removed DNC entry: when it was
 *    removed (`deleted_at`).
 * The DNC list itself (`dnc_entries`) is never purged: it is what keeps a number from being called.
 *
 * Every walk is on an index led by the tenant (and the account, or the campaign), in batches of a
 * bounded size, each its own transaction with `magick.retention_purge` on (SEC107: the deletes mark
 * no Insights bucket, and an attempt's counts are carried into `agency_insights_carried_*`, 0120), the rows
 * picked `MATERIALIZED … FOR UPDATE SKIP LOCKED` (packages/db/CLAUDE.md). A batch that picks fewer
 * rows than its size ends the walk, so a large first backlog is many short transactions, never one
 * long one. Counts per table go to `counted`; nothing here logs a number or a name.
 */

/** Rows per batch. Contacts take their attempts with them, so theirs is smaller. */
export const ROW_BATCH_SIZE = 5000;
export const CONTACT_BATCH_SIZE = 1000;

export type Counted = (table: RetentionTable, rows: number) => void;

const LIVE_CALL_STATUSES = `('initiating', 'ringing', 'in_progress')`;
const RUNNING_JOB_STATUSES = `('transcribing', 'analyzing')`;
const TERMINAL_CONTACT_STATES = `('completed', 'exhausted', 'suppressed')`;
const FINISHED_CAMPAIGN_STATUSES = new Set(['completed', 'stopped']);

/** A table walked per tenant and account on its `(tenant_id, account_id, <time>)` index. */
interface AccountTable {
  table: 'agency_calls' | 'agency_call_attempts' | 'agency_manual_calls' | 'agency_inbound_calls';
  time: string;
  /** The rows that may go, besides age. Also the account index's partial predicate where it has one. */
  settled: string;
  /** The partial index's predicate, for the account scan (`true` when the index is not partial). */
  indexPredicate: string;
  /** Rows with no account exist (inbound calls to a number not routed to an account). */
  nullableAccount: boolean;
}

export const ACCOUNT_TABLES: readonly AccountTable[] = [
  {
    // idx_agency_attempts_account_created (tenant_id, account_id, created_at DESC, id DESC).
    // Before the calls: an attempt's Insights counts are carried as it goes (SEC107), and its
    // `recorded` and `carrier_error` are read from its call row (no FK between them).
    table: 'agency_call_attempts',
    time: 'created_at',
    settled: `x.state = 'ended'`,
    indexPredicate: 'true',
    nullableAccount: false,
  },
  {
    // idx_agency_calls_tenant (tenant_id, account_id, created_at DESC)
    table: 'agency_calls',
    time: 'created_at',
    // A call still ringing or in progress is never touched; one stuck in such a status for more
    // than a day (its carrier never called back) is not live, and goes with the rest.
    settled: `(x.status NOT IN ${LIVE_CALL_STATUSES} OR x.created_at < now() - interval '1 day')
      AND NOT EXISTS (SELECT 1 FROM dialer_analysis_jobs j WHERE j.call_id = x.id AND j.status IN ${RUNNING_JOB_STATUSES})`,
    indexPredicate: 'true',
    nullableAccount: false,
  },
  {
    // idx_agency_manual_calls_account (tenant_id, account_id, created_at DESC, id DESC)
    table: 'agency_manual_calls',
    time: 'created_at',
    settled: `x.state = 'ended' AND x.settled_at IS NOT NULL`,
    indexPredicate: 'true',
    nullableAccount: false,
  },
  {
    // idx_agency_inbound_calls_account_arrived (tenant_id, account_id, arrived_at) WHERE state = 'ended'
    table: 'agency_inbound_calls',
    time: 'arrived_at',
    settled: `x.state = 'ended' AND x.voicemail_key IS NULL AND (x.bridged_at IS NULL OR x.settled_at IS NOT NULL)`,
    indexPredicate: `state = 'ended'`,
    nullableAccount: true,
  },
];

/**
 * The accounts a tenant has rows of in `spec`'s table: a loose index scan of its
 * `(tenant_id, account_id, …)` index, one probe per account, so a deleted account's rows are reached
 * too. NULL (no account) is added for a table that has such rows.
 */
export function accountScanSql(spec: AccountTable): string {
  return `WITH RECURSIVE a(account_id) AS (
         (SELECT account_id FROM ${spec.table}
           WHERE tenant_id = $1::uuid AND ${spec.indexPredicate} AND account_id IS NOT NULL
           ORDER BY account_id LIMIT 1)
         UNION ALL
         SELECT (SELECT t.account_id FROM ${spec.table} t
                  WHERE t.tenant_id = $1::uuid AND ${spec.indexPredicate} AND t.account_id > a.account_id
                  ORDER BY t.account_id LIMIT 1)
           FROM a WHERE a.account_id IS NOT NULL
       )
       SELECT account_id FROM a WHERE account_id IS NOT NULL`;
}

/** `x`'s account predicate: `$2` an account, or no account (`$2` then unused, so not passed). */
function accountPredicate(account: string | null): string {
  return account === null ? 'x.account_id IS NULL' : 'x.account_id = $2::uuid';
}

/** The parameters, numbered as {@link accountPredicate} expects. Cutoff and limit follow at `$n`. */
function accountParams(tenantId: string, account: string | null, ...rest: unknown[]): { params: unknown[]; next: number } {
  const params: unknown[] = account === null ? [tenantId] : [tenantId, account];
  return { params: [...params, ...rest], next: params.length + 1 };
}

/**
 * One batch of `spec`'s rows for one tenant and account: `picked`, and for the calls their
 * readings and analysis jobs deleted in the same statement (a reading never outlives its call,
 * TS26; a job is part of its call's record).
 */
export function accountBatchSql(spec: AccountTable, account: string | null): string {
  const n = account === null ? 2 : 3;
  const picked = `WITH picked AS MATERIALIZED (
         SELECT x.id FROM ${spec.table} x
          WHERE x.tenant_id = $1::uuid AND ${accountPredicate(account)}
            AND x.${spec.time} < $${n}::timestamptz AND ${spec.settled}
          ORDER BY x.${spec.time}
          LIMIT $${n + 1}
          FOR UPDATE OF x SKIP LOCKED
       )`;
  if (spec.table === 'agency_calls') {
    return `${picked}, styles AS (
         DELETE FROM agency_call_style s USING picked WHERE s.call_id = picked.id RETURNING 1
       ), jobs AS (
         DELETE FROM dialer_analysis_jobs j USING picked WHERE j.call_id = picked.id RETURNING 1
       ), gone AS (
         DELETE FROM agency_calls c USING picked WHERE c.id = picked.id RETURNING 1
       )
       SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM gone)::int AS deleted,
              (SELECT count(*) FROM jobs)::int AS jobs, (SELECT count(*) FROM styles)::int AS styles`;
  }
  // An attempt's Insights counts are carried before it goes (SEC107, 0120), in the same statement.
  const carry = spec.table === 'agency_call_attempts' ? `, ${insightsCarryCtes('picked')}` : '';
  return `${picked}${carry}, gone AS (
         DELETE FROM ${spec.table} d USING picked WHERE d.id = picked.id RETURNING 1
       )
       SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM gone)::int AS deleted`;
}

/** The dry run's count for one tenant and account: the rows a run would delete (and, for calls, their jobs). */
function accountCountSql(spec: AccountTable, account: string | null): string {
  const n = account === null ? 2 : 3;
  const where = `x.tenant_id = $1::uuid AND ${accountPredicate(account)} AND x.${spec.time} < $${n}::timestamptz AND ${spec.settled}`;
  if (spec.table === 'agency_calls') {
    return `SELECT count(*)::int AS deleted,
                   (SELECT count(*) FROM dialer_analysis_jobs j JOIN agency_calls x ON x.id = j.call_id WHERE ${where})::int AS jobs
              FROM agency_calls x WHERE ${where}`;
  }
  return `SELECT count(*)::int AS deleted FROM ${spec.table} x WHERE ${where}`;
}

interface BatchRow { picked: number; deleted: number; jobs?: number; styles?: number }

/** Run `sql` once in a transaction with the purge's setting on (SEC107); its single result row. */
async function inPurgeTransaction<T extends object>(sql: string, params: unknown[]): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(RETENTION_PURGE_SETTING_SQL);
    const { rows } = await client.query<T & Record<string, unknown>>(sql, params);
    return rows[0] as T;
  }, { pool: getPool() });
}

function record(counted: Counted, dryRun: boolean, table: RetentionTable, rows: number): void {
  if (rows <= 0) return;
  counted(table, rows);
  if (!dryRun) retentionRowsDeletedTotal.inc({ table, source: 'purge' }, rows);
}

async function purgeAccountTable(spec: AccountTable, tenantId: string, cutoff: Date, dryRun: boolean, counted: Counted): Promise<void> {
  const { rows } = await getPool().query<{ account_id: string }>(accountScanSql(spec), [tenantId]);
  const accounts: Array<string | null> = rows.map((r) => r.account_id);
  if (spec.nullableAccount) accounts.push(null);
  for (const account of accounts) {
    if (dryRun) {
      const { params } = accountParams(tenantId, account, cutoff);
      const { rows: [c] } = await getPool().query<{ deleted: number; jobs?: number }>(accountCountSql(spec, account), params);
      record(counted, true, spec.table, c?.deleted ?? 0);
      if (c?.jobs !== undefined) record(counted, true, 'dialer_analysis_jobs', c.jobs);
      continue;
    }
    const { params } = accountParams(tenantId, account, cutoff, ROW_BATCH_SIZE);
    for (;;) {
      const batch = await inPurgeTransaction<BatchRow>(accountBatchSql(spec, account), params);
      record(counted, false, spec.table, batch?.deleted ?? 0);
      if (batch?.jobs) record(counted, false, 'dialer_analysis_jobs', batch.jobs);
      if (batch?.styles) record(counted, false, 'agency_call_style', batch.styles);
      if (!batch || batch.picked < ROW_BATCH_SIZE) break;
    }
  }
}

/**
 * The contacts of one campaign that may go (see the module note): `$1` campaign, `$2` cutoff, `$3`
 * whether the campaign is finished (completed or stopped, untouched for the period).
 *
 * An inbound call that matched a contact (`matched_contact_id`) holds it while the call is live or
 * its outcome is still owed (bridged, not settled), SEC103b: matching moves neither the contact's
 * state nor its `updated_at`, and the outcome (`settleFromInbound`, a callback booked, the lapse)
 * needs the contact to land on. The inbound arm reads the live calls (`idx_agency_inbound_calls_open`,
 * `state <> 'ended'`) and the owed ones (`idx_agency_inbound_calls_unsettled_lapse`): both partial,
 * the size of the floor.
 */
const CONTACT_PURGEABLE = `k.campaign_id = $1::uuid AND k.created_at < $2::timestamptz AND k.updated_at < $2::timestamptz
            AND k.state NOT IN ('in_flight', 'connected')
            AND ($3::boolean OR k.state IN ${TERMINAL_CONTACT_STATES})
            AND NOT EXISTS (SELECT 1 FROM agency_call_attempts a WHERE a.contact_id = k.id AND a.state <> 'ended')
            AND NOT EXISTS (SELECT 1 FROM agency_manual_calls m WHERE m.contact_id = k.id AND m.settled_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM agency_inbound_calls i
                             WHERE i.matched_campaign_id = $1::uuid AND i.matched_contact_id = k.id
                               AND (i.state <> 'ended' OR (i.bridged_at IS NOT NULL AND i.settled_at IS NULL)))`;

/**
 * One batch of a campaign's contacts, newest-created first on `idx_agency_contacts_reporting`
 * (campaign_id, created_at DESC, id DESC), after the keyset `($4, $5)`: a contact that must stay
 * (one a live campaign may still dial) is passed once per run, not once per batch. Its attempts and
 * assignment events go with it (ON DELETE CASCADE).
 */
export const DELETE_CONTACTS_BATCH_SQL = `WITH picked AS MATERIALIZED (
         SELECT k.id, k.created_at FROM agency_contacts k
          WHERE ${CONTACT_PURGEABLE}
            AND (k.created_at, k.id) < ($4::timestamptz, $5::uuid)
          ORDER BY k.created_at DESC, k.id DESC
          LIMIT $6
          FOR UPDATE OF k SKIP LOCKED
       ), doomed AS (
         -- The attempts the delete cascades to: their Insights counts are carried first (SEC107).
         SELECT a.id FROM agency_call_attempts a WHERE a.contact_id IN (SELECT id FROM picked)
       ), ${insightsCarryCtes('doomed')}, gone AS (
         DELETE FROM agency_contacts d USING picked WHERE d.id = picked.id RETURNING 1
       )
       SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM gone)::int AS deleted,
              -- As text: a JS Date drops the microseconds, and the keyset would then skip the rows
              -- that share the last one's instant.
              (SELECT created_at::text FROM picked ORDER BY created_at, id LIMIT 1) AS last_created_at,
              (SELECT id FROM picked ORDER BY created_at, id LIMIT 1) AS last_id`;

const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

async function purgeContacts(tenantId: string, cutoff: Date, dryRun: boolean, counted: Counted): Promise<void> {
  const { rows: campaigns } = await getPool().query<{ id: string; status: string; updated_at: Date }>(
    'SELECT id, status, updated_at FROM agency_campaigns WHERE tenant_id = $1::uuid ORDER BY id',
    [tenantId],
  );
  for (const campaign of campaigns) {
    const finished = FINISHED_CAMPAIGN_STATUSES.has(campaign.status) && campaign.updated_at < cutoff;
    if (dryRun) {
      const { rows: [c] } = await getPool().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agency_contacts k WHERE ${CONTACT_PURGEABLE}`, [campaign.id, cutoff, finished]);
      record(counted, true, 'agency_contacts', c?.n ?? 0);
      continue;
    }
    let after: { createdAt: Date | string; id: string } = { createdAt: cutoff, id: MAX_UUID };
    for (;;) {
      const batch = await inPurgeTransaction<BatchRow & { last_created_at: string | null; last_id: string | null }>(
        DELETE_CONTACTS_BATCH_SQL, [campaign.id, cutoff, finished, after.createdAt, after.id, CONTACT_BATCH_SIZE]);
      record(counted, false, 'agency_contacts', batch?.deleted ?? 0);
      if (!batch || batch.picked < CONTACT_BATCH_SIZE || !batch.last_created_at || !batch.last_id) break;
      after = { createdAt: batch.last_created_at, id: batch.last_id };
    }
  }
}

/** A tenant-led table purged in batches: `$1` tenant, `$2` cutoff, `$3` batch size. */
interface TenantTable {
  table: RetentionTable;
  deleteSql: string;
  countSql: string;
}

export const TENANT_TABLES: readonly TenantTable[] = [
  {
    // idx_agency_dnc_outbox_settled (tenant_id, updated_at) WHERE status IN ('landed', 'abandoned'), 0114
    table: 'agency_dnc_outbox',
    deleteSql: `WITH picked AS MATERIALIZED (
         SELECT id FROM agency_dnc_outbox
          WHERE tenant_id = $1::uuid AND status IN ('landed', 'abandoned') AND updated_at < $2::timestamptz
          ORDER BY updated_at LIMIT $3 FOR UPDATE SKIP LOCKED
       ), gone AS (DELETE FROM agency_dnc_outbox o USING picked WHERE o.id = picked.id RETURNING 1)
       SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM gone)::int AS deleted`,
    countSql: `SELECT count(*)::int AS deleted FROM agency_dnc_outbox
                WHERE tenant_id = $1::uuid AND status IN ('landed', 'abandoned') AND updated_at < $2::timestamptz`,
  },
  {
    // idx_dnc_entry_removals_deleted (tenant_id, deleted_at), 0113: a removed entry kept for the period (SEC106)
    table: 'dnc_entry_removals',
    deleteSql: `WITH picked AS MATERIALIZED (
         SELECT id FROM dnc_entry_removals
          WHERE tenant_id = $1::uuid AND deleted_at < $2::timestamptz
          ORDER BY deleted_at LIMIT $3 FOR UPDATE SKIP LOCKED
       ), gone AS (DELETE FROM dnc_entry_removals r USING picked WHERE r.id = picked.id RETURNING 1)
       SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM gone)::int AS deleted`,
    countSql: `SELECT count(*)::int AS deleted FROM dnc_entry_removals WHERE tenant_id = $1::uuid AND deleted_at < $2::timestamptz`,
  },
];

async function purgeTenantTable(spec: TenantTable, tenantId: string, cutoff: Date, dryRun: boolean, counted: Counted): Promise<void> {
  if (dryRun) {
    const { rows: [c] } = await getPool().query<{ deleted: number }>(spec.countSql, [tenantId, cutoff]);
    record(counted, true, spec.table, c?.deleted ?? 0);
    return;
  }
  for (;;) {
    const batch = await inPurgeTransaction<BatchRow>(spec.deleteSql, [tenantId, cutoff, ROW_BATCH_SIZE]);
    record(counted, false, spec.table, batch?.deleted ?? 0);
    if (!batch || batch.picked < ROW_BATCH_SIZE) break;
  }
}

/**
 * Every customer row of one tenant past `cutoff`, in FK-safe order: attempts (their Insights counts
 * carried first, SEC107), calls (with their jobs and readings), soft-phone calls, inbound calls,
 * then contacts (any attempts left go with them, carried the same way), then the outbox rows and
 * the removed DNC entries. A throw stops this tenant's walk; the
 * caller records it and goes on to the next tenant (the batches committed stay committed).
 */
export async function purgeTenantRows(tenantId: string, cutoff: Date, dryRun: boolean, counted: Counted): Promise<void> {
  for (const spec of ACCOUNT_TABLES) await purgeAccountTable(spec, tenantId, cutoff, dryRun, counted);
  await purgeContacts(tenantId, cutoff, dryRun, counted);
  for (const spec of TENANT_TABLES) await purgeTenantTable(spec, tenantId, cutoff, dryRun, counted);
}
