import { getPool } from '@magick-agency/db';
import { createChildLogger } from '@magick-agency/observability';
import { deleteFile, listObjectPages } from '../storage/s3.js';
import { INGEST_KEY_PREFIX, ingestKeyTenant } from '../agency/agency-ingest-keys.js';
import type { RetentionPeriods } from './retention-periods.js';

/*
 * Roster files no import names (docs/security.md SEC103a). `POST /ingest/upload` stores the file
 * and hands back its key; a separate request then creates the import (`agency_ingest_jobs`). A
 * wizard closed on the mapping screen, or an analysis that failed, leaves a file no row names, so
 * the roster purge (which walks import rows) never reaches it. Nor does anything else: the bucket's
 * lifecycle rules expire only incomplete multipart uploads, old versions and reports. The same goes
 * for an export an import wrote but never named (a job that stopped part way) and for the files of
 * imports whose rows went with their account.
 *
 * So the purge lists `agency-ingest/` and deletes every object in the shape the upload route and
 * the ingest mint (`agency-ingest/{tenant}/{id}/{name}`) that is older than its grace and that no
 * import row names as its upload, rejected rows or skipped rows. The grace is
 * {@link ABANDONED_UPLOAD_GRACE_DAYS}, or the tenant's retention period when that is shorter: far
 * longer than a wizard is ever open (the key lives only in the page's memory, so a reload loses it),
 * never longer than the data may be kept. A file an import names is the roster purge's, on the
 * tenant's period. An object in any other shape is left alone.
 *
 * One page of the listing (up to 1,000 keys) is one read of the import rows of the tenants on it,
 * on `idx_agency_ingest_jobs_tenant`. A file the bucket refuses is counted in `failed` and retried
 * by the next run. This module's own log lines name no key: a key carries the operator's file name.
 */

const log = createChildLogger({ component: 'retention-purge' });

/** How long an upload no import names is kept: far past any wizard session (SEC103a). */
export const ABANDONED_UPLOAD_GRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Of the candidate keys (`$1`, their tenants `$2`), those no import row of their tenant names. */
export const UNCLAIMED_INGEST_KEYS_SQL = `SELECT c.key FROM unnest($1::text[], $2::uuid[]) AS c(key, tenant_id)
  WHERE NOT EXISTS (SELECT 1 FROM agency_ingest_jobs j WHERE j.tenant_id = c.tenant_id AND j.s3_key = c.key)
    AND NOT EXISTS (SELECT 1 FROM agency_ingest_jobs j WHERE j.tenant_id = c.tenant_id AND j.rejected_s3_key = c.key)
    AND NOT EXISTS (SELECT 1 FROM agency_ingest_jobs j WHERE j.tenant_id = c.tenant_id AND j.skipped_s3_key = c.key)`;

/** The grace of a tenant's files: {@link ABANDONED_UPLOAD_GRACE_DAYS}, or its period when shorter. */
export function abandonedUploadGraceDays(periods: RetentionPeriods, tenantId: string): number {
  return Math.min(ABANDONED_UPLOAD_GRACE_DAYS, periods.daysFor(tenantId));
}

/**
 * Delete (count, in dry-run mode) the roster files no import names, past their grace. The caller
 * checks the bucket is configured. A listing or database failure throws (the caller's step fails);
 * a file the bucket refuses is counted in `failed` and the rest go on.
 */
export async function purgeAbandonedRosterUploads(
  periods: RetentionPeriods,
  dryRun: boolean,
  now = Date.now(),
): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;
  for await (const page of listObjectPages(INGEST_KEY_PREFIX)) {
    const keys: string[] = [];
    const tenants: string[] = [];
    for (const object of page) {
      const tenantId = ingestKeyTenant(object.key);
      if (tenantId === null) continue;
      if (object.lastModified.getTime() >= now - abandonedUploadGraceDays(periods, tenantId) * DAY_MS) continue;
      keys.push(object.key);
      tenants.push(tenantId);
    }
    if (keys.length === 0) continue;
    const { rows } = await getPool().query<{ key: string }>(UNCLAIMED_INGEST_KEYS_SQL, [keys, tenants]);
    if (dryRun) {
      deleted += rows.length;
      continue;
    }
    for (const { key } of rows) {
      try {
        await deleteFile(key);
        deleted += 1;
      } catch (err) {
        failed += 1;
        log.warn({ err }, 'Could not delete a roster file no import names — the next run retries it');
      }
    }
  }
  if (!dryRun && (deleted > 0 || failed > 0)) {
    log.info({ filesDeleted: deleted, filesFailed: failed }, 'Roster files no import names deleted (past their grace)');
  }
  return { deleted, failed };
}
