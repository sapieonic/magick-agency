/**
 * "Erase this number" (docs/security.md §6, SEC111–SEC117): a customer's data deleted on their
 * request, in the accounts the caller may erase in. The routes are the console's
 * (`POST /proxy/agency/customers/erase`, account admin and above) and the super-admin's
 * (`POST /super-admin/tenants/:id/erasures`); the wire is `packages/contracts/src/api/agency/customer-erasure.ts`.
 *
 * ── One transaction ────────────────────────────────────────────────────────────
 * Every row goes in one transaction, with its audit row (the caller's `audit`, SEC104) and, when
 * asked for, the Do Not Call entry that keeps the number from being called again: an erasure is
 * whole or not at all.
 * The Insights rollup keeps the counts of the attempts it deletes (SEC107): they are carried into
 * `agency_insights_carried_*` first (0120), which every rebuild of their buckets adds, and the
 * transaction sets `magick.retention_purge`, so the deletes mark no bucket (0114). What it deletes:
 *  - the roster rows with the number (their attempts, outcomes, notes and promises, and their
 *    assignment history, go with them);
 *  - the soft-phone calls dialled to the number or logged to one of those rows;
 *  - the inbound calls from the number;
 *  - every call record of those calls, and every call record to the number (`idx_agency_calls_destination`,
 *    0117: a record nothing names, left by a process that stopped between writing it and stamping
 *    its attempt): first marked `analysis_status = 'deleted'`, which 0093's trigger answers by
 *    deleting the talking style reading (its "Not right?" answers cascade) and taking the call out
 *    of every coaching plan's evidence; then deleted (their analysis jobs cascade);
 *  - the automation runs of those attempts, and the WhatsApp runs addressed to the number;
 *  - the settled DNC messages to MagickVoice that carried the number; a pending one stays, to land
 *    the block there;
 *  - the removed DNC entries (`dnc_entry_removals`) with the number (SEC108);
 *  - the rows holding the number in a roster import's review sample (`rejected_sample`): those
 *    whose phone cell the import read as the number (`eraseFromReviewSamples`). The uploaded files
 *    are not rewritten: they go with their import at the retention period (SEC116).
 * Then, unless the caller chose not to block the number (`addToDnc: false`, SEC113: the list is not
 * touched, nothing written and nothing held), the number is put on the Do Not Call list,
 * `source: 'erasure'` (SEC113): once, every campaign, for an erasure across the organisation; else
 * on each account erased in, unless an entry an erasure keeps already blocks it there. An ordinary
 * entry already there at that scope is kept as it is (its source, reason and author) and held
 * (`erasure_held_at`, 0119); a wider ordinary one gets the erasure's own entry beside it. Either way
 * nothing left blocking the number can be removed (SEC9a).
 *
 * ── Live calls block it ────────────────────────────────────────────────────────
 * The rows are read `FOR UPDATE` first. A roster row in flight or connected, an attempt not ended or
 * still in wrap-up, a soft-phone call not ended or not settled, an inbound call not ended or
 * answered and not settled, or an automation run being sent: {@link ErasureInProgressError} (the
 * route's 409), and nothing is erased. Deleting them under the agent would break the call.
 *
 * ── After the commit ───────────────────────────────────────────────────────────
 * The stored voicemails of the inbound calls deleted are removed from the bucket, every version the
 * bucket keeps of each (SEC117). A file that cannot
 * be (the bucket down, a permission missing) is counted in `files_not_deleted`, logged with its key
 * (an id, never the number) and the metric `retention_step_failures_total{step="erasure_files"}`,
 * which alerts: the rows are gone, so an operator deletes it by hand.
 *
 * Nothing here logs the number. Idempotent: a second erasure finds nothing and answers zeros.
 */
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { createChildLogger } from '@magick-agency/observability';
import {
  retentionRowsDeletedTotal,
  retentionStepFailuresTotal,
  type RetentionTable,
} from '@magick-agency/observability/metrics/analysis';
import type { CustomerErasureCounts, CustomerErasureResponse } from '@magick-agency/contracts/api/agency/customer-erasure';
import { dncRepository } from '../dnc/dnc.repository.js';
import { INSIGHTS_CARRY_SQL } from '../db/repositories/agency/insights-rollup-sql.js';
import { RETENTION_PURGE_SETTING_SQL } from '../maintenance/retention-periods.js';
import { normalizePhoneToE164 } from '../utils/phone-normalizer.js';
import { deleteAllVersions, isStorageConfigured } from '../storage/s3.js';

const log = createChildLogger({ component: 'customer-erasure' });

/** Where an erasure reaches. */
export interface ErasureScope {
  tenantId: string;
  /**
   * The accounts erased in. For a tenant-wide erasure, every account of the tenant, deleted ones
   * included ({@link tenantErasureScope}): the WhatsApp runs and the per-account entries read it.
   */
  accountIds: readonly string[];
  /**
   * The whole organisation: rows with no account (an inbound call refused before it had one) and
   * rows of every account, the DNC entry written once for every campaign.
   */
  tenantWide: boolean;
}

/** The whole organisation's reach: every account it has had. */
export async function tenantErasureScope(tenantId: string): Promise<ErasureScope> {
  const { rows } = await getPool().query<{ id: string }>('SELECT id FROM accounts WHERE tenant_id = $1::uuid ORDER BY id', [tenantId]);
  return { tenantId, accountIds: rows.map((r) => r.id), tenantWide: true };
}

/** Who asked, and what they chose. */
export interface ErasureRequest {
  /** A console user, or null for a super-admin (no user of the tenant). */
  userId: string | null;
  /** Also block the number for good (SEC113). Left out means yes: only an explicit `false` leaves it callable. */
  addToDnc?: boolean;
}

/** A call with the number is live: nothing was erased. */
export class ErasureInProgressError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('A call with this number is in progress or being wrapped up');
    this.name = 'ErasureInProgressError';
  }
}

/** What the transaction did, before the stored files. */
export interface ErasureOutcome {
  counts: CustomerErasureCounts;
  dnc: CustomerErasureResponse['dnc'];
}

/** The reason written on the DNC entry an erasure adds. */
export const ERASURE_DNC_REASON = 'The customer asked for their data to be erased';

const EMPTY_COUNTS = (): CustomerErasureCounts => ({
  contacts: 0, attempts: 0, softphone_calls: 0, inbound_calls: 0, call_records: 0, call_readings: 0,
  voicemails: 0, automation_runs: 0, dnc_messages: 0, dnc_removals: 0, import_samples: 0,
});

/**
 * A row in the erasure's reach: `$3` tenant-wide (every row of the tenant: no account, a deleted
 * account's), else `$2` the accounts.
 */
const inScope = (alias: string): string =>
  `($3::boolean OR ${alias}.account_id = ANY($2::uuid[]))`;

/** The roster rows with the number, locked. `idx_agency_contacts_customer_history` / `idx_agency_contacts_phone`. */
const CONTACTS_SQL = `SELECT k.id, k.state FROM agency_contacts k
   WHERE k.tenant_id = $1::uuid AND k.phone_e164 = $4 AND ${inScope('k')}
   ORDER BY k.id FOR UPDATE`;

/** Their attempts, locked (`uq_agency_attempt_number` leads with the contact). */
const ATTEMPTS_SQL = `SELECT a.id, a.webrtc_call_id, a.state,
         (a.wrapup_started_at IS NOT NULL AND a.wrapup_ended_at IS NULL) AS in_wrapup
    FROM agency_call_attempts a WHERE a.contact_id = ANY($1::uuid[])
   ORDER BY a.id FOR UPDATE`;

/** The soft-phone calls to the number or logged to its roster rows (`idx_agency_manual_calls_destination`, `_contact_history`). */
const MANUAL_SQL = `SELECT m.id, m.webrtc_call_id, m.state, m.settled_at FROM agency_manual_calls m
   WHERE m.tenant_id = $1::uuid AND ${inScope('m')}
     AND (m.destination_e164 = $4 OR m.contact_id = ANY($5::uuid[]))
   ORDER BY m.id FOR UPDATE`;

/** The inbound calls from the number (`idx_agency_inbound_calls_from`; rows with no account by tenant). */
const INBOUND_SQL = `SELECT i.id, i.webrtc_call_id, i.state, i.bridged_at, i.settled_at, i.voicemail_key
    FROM agency_inbound_calls i
   WHERE i.tenant_id = $1::uuid AND ${inScope('i')} AND i.from_e164 = $4
   ORDER BY i.id FOR UPDATE`;

/** The automation runs of the attempts, or WhatsApp runs to the number (`idx_agency_action_runs_attempt_created`, `_contact_cap`). */
const RUNS_SQL = `SELECT r.id, r.status FROM agency_action_runs r
   WHERE (r.attempt_id = ANY($5::uuid[]))
      OR (r.tenant_id = $1::uuid AND ${inScope('r')}
          AND r.action_kind = 'whatsapp_template' AND r.payload->>'to' = $4)
   ORDER BY r.id FOR UPDATE`;

/**
 * The call records: those the attempts, soft-phone and inbound calls name (by primary key, and the
 * soft-phone back-reference), and every record to the number (`idx_agency_calls_destination`).
 */
export const ERASURE_CALLS_SQL = `SELECT c.id FROM agency_calls c
   WHERE c.tenant_id = $1::uuid
     AND (c.id = ANY($5::uuid[]) OR c.manual_call_id = ANY($6::uuid[])
          OR (c.destination_phone = $4 AND ${inScope('c')}))
   ORDER BY c.id FOR UPDATE`;

/** The campaigns of the accounts erased in: a DNC message or removal on a campaign belongs to its account. */
const SCOPE_CAMPAIGNS = `SELECT g.id FROM agency_campaigns g WHERE g.tenant_id = $1::uuid AND g.account_id = ANY($2::uuid[])`;

async function ids(client: PoolClient, sql: string, params: unknown[]): Promise<Array<Record<string, unknown> & { id: string }>> {
  return (await client.query<Record<string, unknown> & { id: string }>(sql, params)).rows;
}

async function deleted(client: PoolClient, sql: string, params: unknown[]): Promise<number> {
  return (await client.query(sql, params)).rowCount ?? 0;
}

/**
 * The transaction: lock, check nothing is live, delete, block the number if asked, audit. `audit`
 * writes the erasure's audit row on `client` with what was done (SEC104); a throw rolls everything back.
 */
export async function eraseCustomerRows(
  scope: ErasureScope,
  phone: string,
  request: ErasureRequest,
  audit: (client: PoolClient, outcome: ErasureOutcome) => Promise<void>,
): Promise<ErasureOutcome & { voicemailKeys: string[] }> {
  return withTransaction(async (client) => {
    await client.query(RETENTION_PURGE_SETTING_SQL);
    const base = [scope.tenantId, scope.accountIds as string[], scope.tenantWide, phone];

    const contacts = await ids(client, CONTACTS_SQL, base);
    const contactIds = contacts.map((c) => c.id);
    const attempts = contactIds.length ? await ids(client, ATTEMPTS_SQL, [contactIds]) : [];
    const attemptIds = attempts.map((a) => a.id);
    const manual = await ids(client, MANUAL_SQL, [...base, contactIds]);
    const inbound = await ids(client, INBOUND_SQL, base);
    const runs = await ids(client, RUNS_SQL, [...base, attemptIds]);

    const live = contacts.some((c) => c['state'] === 'in_flight' || c['state'] === 'connected')
      || attempts.some((a) => a['state'] !== 'ended' || a['in_wrapup'] === true)
      || manual.some((m) => m['state'] !== 'ended' || m['settled_at'] === null)
      || inbound.some((i) => i['state'] !== 'ended' || (i['bridged_at'] !== null && i['settled_at'] === null))
      || runs.some((r) => r['status'] === 'sending');
    if (live) throw new ErasureInProgressError();

    const named = [...attempts, ...manual, ...inbound]
      .map((r) => r['webrtc_call_id'])
      .filter((v): v is string => typeof v === 'string');
    const calls = await ids(client, ERASURE_CALLS_SQL, [...base, named, manual.map((m) => m.id)]);
    const callIds = calls.map((c) => c.id);

    const counts = EMPTY_COUNTS();
    // The Insights rollup keeps the attempts' counts (SEC107): carried before anything they are
    // read through (their call rows, their contacts' zones) goes, and kept through every rebuild.
    if (attemptIds.length) await client.query(INSIGHTS_CARRY_SQL, [attemptIds]);
    if (callIds.length) {
      counts.call_readings = (await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = ANY($1::uuid[])', [callIds])).rows[0]?.n ?? 0;
      // 0093's trigger: the reading (and its answers) go, and the call leaves every plan's evidence.
      await client.query(
        `UPDATE agency_calls SET analysis_status = 'deleted'
          WHERE id = ANY($1::uuid[]) AND analysis_status IS DISTINCT FROM 'deleted'`, [callIds]);
      await client.query('DELETE FROM agency_call_style WHERE call_id = ANY($1::uuid[])', [callIds]);
      counts.call_records = await deleted(client, 'DELETE FROM agency_calls WHERE id = ANY($1::uuid[])', [callIds]);
    }
    if (runs.length) {
      counts.automation_runs = await deleted(client, 'DELETE FROM agency_action_runs WHERE id = ANY($1::uuid[])', [runs.map((r) => r.id)]);
    }
    if (attemptIds.length) {
      counts.attempts = await deleted(client, 'DELETE FROM agency_call_attempts WHERE id = ANY($1::uuid[])', [attemptIds]);
    }
    if (manual.length) {
      counts.softphone_calls = await deleted(client, 'DELETE FROM agency_manual_calls WHERE id = ANY($1::uuid[])', [manual.map((m) => m.id)]);
    }
    const voicemailKeys = inbound.map((i) => i['voicemail_key']).filter((k): k is string => typeof k === 'string' && k.length > 0);
    if (inbound.length) {
      counts.inbound_calls = await deleted(client, 'DELETE FROM agency_inbound_calls WHERE id = ANY($1::uuid[])', [inbound.map((i) => i.id)]);
    }
    if (contactIds.length) {
      counts.contacts = await deleted(client, 'DELETE FROM agency_contacts WHERE id = ANY($1::uuid[])', [contactIds]);
    }

    // The DNC messages to MagickVoice that have settled, and the removed DNC entries: a campaign's
    // belongs to its campaign's account, one with neither to the whole organisation.
    const reach = `($3::boolean OR x.campaign_id IN (${SCOPE_CAMPAIGNS}))`;
    counts.dnc_messages = await deleted(client,
      `DELETE FROM agency_dnc_outbox x
        WHERE x.tenant_id = $1::uuid AND x.phone_e164 = $4 AND x.status IN ('landed', 'abandoned')
          AND ${reach}`,
      base);
    counts.dnc_removals = await deleted(client,
      `DELETE FROM dnc_entry_removals x
        WHERE x.tenant_id = $1::uuid AND x.phone_e164 = $4
          AND (x.account_id = ANY($2::uuid[]) OR ${reach})`,
      base);

    counts.import_samples = await eraseFromReviewSamples(client, base, phone);

    const dnc = request.addToDnc === false ? 'not_added' : await blockNumber(client, scope, phone, request.userId);
    const outcome: ErasureOutcome = { counts, dnc };
    await audit(client, outcome);
    return { ...outcome, voicemailKeys };
  }, { pool: getPool() });
}

/**
 * A roster import's or check's review sample (its first rejected rows, as uploaded,
 * `IngestRowSample`): the rows whose phone cell IS the number are taken out, read as the import
 * read it, through `normalizePhoneToE164` with the job's own country code. Never a row whose cell
 * only shares digits with it: another country's number with the same national digits, or digits
 * from other fields, stays. A job is the account's it was run in: a check run before its campaign
 * existed names no campaign, only the account (`ingest.ts`), so the account is read first and the
 * campaign's is the fallback.
 *
 * The jobs are found in SQL by a superset: a cell the normaliser reads as the number holds its
 * last ten digits (all of them, if fewer) in a row once everything but digits is taken out. They
 * are locked, then filtered here. Returns how many jobs changed.
 */
async function eraseFromReviewSamples(client: PoolClient, base: unknown[], phone: string): Promise<number> {
  const [tenantId, accountIds, tenantWide] = base;
  const { rows } = await client.query<{ id: string; default_country_code: string | null; rejected_sample: unknown }>(
    `SELECT x.id, x.default_country_code, x.rejected_sample FROM agency_ingest_jobs x
      WHERE x.tenant_id = $1::uuid
        AND ($3::boolean OR x.account_id = ANY($2::uuid[]) OR x.campaign_id IN (${SCOPE_CAMPAIGNS}))
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(x.rejected_sample) e
                     WHERE regexp_replace(e->>'raw_value', '[^0-9]', '', 'g') LIKE '%' || $4 || '%')
      ORDER BY x.id FOR UPDATE`,
    [tenantId, accountIds, tenantWide, phone.replace(/[^0-9]/g, '').slice(-10)]);
  let changed = 0;
  for (const job of rows) {
    const sample = Array.isArray(job.rejected_sample) ? job.rejected_sample as Array<Record<string, unknown>> : [];
    const options = job.default_country_code ? { defaultCountryCode: job.default_country_code } : {};
    const kept = sample.filter((row) => !(typeof row['raw_value'] === 'string'
      && normalizePhoneToE164(row['raw_value'], options) === phone));
    if (kept.length === sample.length) continue;
    await client.query('UPDATE agency_ingest_jobs SET rejected_sample = $2::jsonb WHERE id = $1::uuid', [job.id, JSON.stringify(kept)]);
    changed += 1;
  }
  return changed;
}

/**
 * Keep the number off every campaign erased in (SEC113): written once tenant-wide, else per account.
 * Where an entry is already there, it is kept as it is and held so it cannot be removed (SEC9a,
 * `dncRepository.blockForErasure`).
 */
async function blockNumber(client: PoolClient, scope: ErasureScope, phone: string, addedBy: string | null): Promise<'added' | 'already_listed'> {
  const block = (accountId: string | null) => dncRepository.blockForErasure(
    { tenantId: scope.tenantId, accountId, phone, reason: ERASURE_DNC_REASON, addedBy }, client);
  if (scope.tenantWide) return block(null);
  let added = false;
  for (const accountId of scope.accountIds) {
    added = (await block(accountId)) === 'added' || added;
  }
  return added ? 'added' : 'already_listed';
}

/** The metric's table for each count. */
const COUNT_TABLES: ReadonlyArray<[keyof CustomerErasureCounts, RetentionTable]> = [
  ['contacts', 'agency_contacts'], ['attempts', 'agency_call_attempts'], ['softphone_calls', 'agency_manual_calls'],
  ['inbound_calls', 'agency_inbound_calls'], ['call_records', 'agency_calls'], ['call_readings', 'agency_call_style'],
  ['voicemails', 'inbound_voicemails'], ['automation_runs', 'agency_action_runs'], ['dnc_messages', 'agency_dnc_outbox'],
  ['dnc_removals', 'dnc_entry_removals'], ['import_samples', 'agency_ingest_jobs'],
];

/**
 * Remove the stored voicemails of the calls erased, after the commit: every version the bucket
 * keeps, not just the current one, so no copy waits out the 30-day noncurrent expiry (SEC117).
 */
async function deleteVoicemails(keys: readonly string[], tenantId: string): Promise<{ deleted: number; failed: number }> {
  let deletedCount = 0;
  let failed = 0;
  for (const key of keys) {
    try {
      if (!isStorageConfigured()) throw new Error('Object storage is not configured');
      await deleteAllVersions(key);
      deletedCount += 1;
    } catch (err) {
      failed += 1;
      retentionStepFailuresTotal.inc({ step: 'erasure_files' });
      log.error({ err, tenantId, key },
        'An erased inbound call\'s voicemail could not be deleted from storage — its row is gone; delete the object by hand');
    }
  }
  return { deleted: deletedCount, failed };
}

/**
 * Erase `phone` (E.164) in `scope`: {@link eraseCustomerRows}, then the stored files. Throws
 * {@link ErasureInProgressError} when a call with the number is live.
 */
export async function eraseCustomerNumber(
  scope: ErasureScope,
  phone: string,
  request: ErasureRequest,
  audit: (client: PoolClient, outcome: ErasureOutcome) => Promise<void>,
): Promise<CustomerErasureResponse> {
  const { counts, dnc, voicemailKeys } = await eraseCustomerRows(scope, phone, request, audit);
  const files = await deleteVoicemails(voicemailKeys, scope.tenantId);
  counts.voicemails = files.deleted;
  for (const [field, table] of COUNT_TABLES) {
    if (counts[field] > 0) retentionRowsDeletedTotal.inc({ table, source: 'erasure' }, counts[field]);
  }
  log.info({ tenantId: scope.tenantId, accounts: scope.accountIds.length, tenantWide: scope.tenantWide, counts, dnc, filesNotDeleted: files.failed },
    'Customer data erased on request');
  return { erased: counts, dnc, files_not_deleted: files.failed };
}
