import type { PoolClient } from 'pg';
import { createChildLogger } from '@magick-agency/observability';
import { superAdminAuditRepository } from '@magick-agency/db/repositories/super-admin-audit.repository';

const log = createChildLogger({ component: 'super-admin-audit' });

export type SuperAdminAuditEntry = Parameters<typeof superAdminAuditRepository.log>[0];

/**
 * Write one super-admin audit row, never rejecting: for the few writes that are NOT a super-admin's
 * request (the inbound service's carrier-side clean-ups, which can run in a loop of releases where
 * a failure part way would leave the carrier and the database apart). Every super-admin ROUTE writes
 * through {@link writeSuperAdminAudit} instead (SEC105), which supersedes the fire-and-forget rule
 * below (Manas, 2026-10-09) for them.
 *
 * The write was fire-and-forget so an audit outage never fails the admin action (Manas,
 * 2026-10-09). It is never swallowed silently, though: an empty `catch` would let an action
 * leave no audit row with nothing anywhere saying so. A failure is logged at ERROR with what
 * the row would have said — action, actor, target, tenant — so it is findable and can be
 * reconstructed. Fire-and-forget sites call `void recordSuperAdminAudit(...)`; the
 * concurrency update and its refusal `await` it.
 *
 * The repository method is called synchronously (in the caller's tick), so the in-flight-write
 * drain in tests (`test/helpers/drain-super-admin-audit.ts`) sees it.
 */
export function recordSuperAdminAudit(entry: SuperAdminAuditEntry): Promise<void> {
  const onError = (err: unknown) => {
    const tenantId = entry.details && typeof entry.details['tenant_id'] === 'string' ? entry.details['tenant_id'] : undefined;
    log.error(
      {
        err,
        action: entry.action,
        actor: { admin_id: entry.admin_id, admin_email: entry.admin_email },
        target: { resource_type: entry.resource_type, resource_id: entry.resource_id ?? null },
        ...(tenantId ? { tenantId } : {}),
      },
      'Super-admin audit write failed — the action succeeded but its audit row was NOT recorded',
    );
  };
  try {
    return Promise.resolve(superAdminAuditRepository.log(entry)).then(() => undefined, onError);
  } catch (err) {
    onError(err);
    return Promise.resolve();
  }
}

/**
 * A super-admin audit row that could not be written (SEC105). The request that made the change
 * fails with it (a 500): the super-admin is told something went wrong instead of reading a success
 * that left no trace. The entry itself is in the ERROR log line written just before.
 */
export class SuperAdminAuditWriteError extends Error {
  readonly statusCode = 500;
  constructor(readonly action: string, options?: { cause?: unknown }) {
    super(`The super-admin audit row for ${action} could not be written`, options);
    this.name = 'SuperAdminAuditWriteError';
  }
}

/** Tries of a pooled write before it gives up: a blip (a dropped connection) is retried at once. */
const WRITE_TRIES = 3;

/**
 * Write one super-admin audit row and wait for it (docs/security.md §6, SEC105). Every super-admin
 * action is security-critical, so its row is durable:
 *  - with `client`, the row is written in the caller's transaction and commits or rolls back with
 *    the change (tenant access, the per-tenant retention period: the change and its row are one
 *    transaction);
 *  - without, it is written on the pool after the change, retried up to {@link WRITE_TRIES} times;
 *    if it still fails, the whole entry is logged at ERROR (its durable copy: an operator writes it
 *    back from there) and {@link SuperAdminAuditWriteError} is thrown, so the request answers 500
 *    rather than a success with no row. Chosen per call site: the routes whose change is a carrier
 *    call or several writes outside one transaction (credentials, numbers, flags, tenants, admins)
 *    take this form; the change already made is not undone, and the 500 tells the super-admin to
 *    check before repeating it.
 */
export async function writeSuperAdminAudit(
  entry: SuperAdminAuditEntry,
  opts: { client?: Pick<PoolClient, 'query'> } = {},
): Promise<void> {
  if (opts.client) {
    // In a transaction a failed statement aborts it; a retry could only fail again, and the
    // caller's rollback undoes the change with the row.
    await superAdminAuditRepository.log(entry, opts.client);
    return;
  }
  let lastErr: unknown;
  for (let attempt = 1; attempt <= WRITE_TRIES; attempt++) {
    try {
      await superAdminAuditRepository.log(entry);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  log.error(
    { err: lastErr, super_admin_audit_entry: entry, tries: WRITE_TRIES },
    'Super-admin audit write failed after retries — the request fails; the entry is kept in this log line',
  );
  throw new SuperAdminAuditWriteError(entry.action, { cause: lastErr });
}
