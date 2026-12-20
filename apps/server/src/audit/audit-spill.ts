import { createChildLogger } from '@magick-agency/observability';
import { auditEventsSpilledTotal, type AuditSpillTable } from '@magick-agency/observability/metrics/platform';

const log = createChildLogger({ component: 'audit-spill' });

/**
 * The platform audit actions that are security-critical (docs/security.md §6, SEC104): who blocked
 * or unblocked a number, who called one through a block or outside calling hours, who changed the
 * hours an account's calls with no campaign may be placed in (SEC19c), and who erased a customer's
 * data. Each is written in the SAME database transaction as the change it records
 * (`platformAuditLogger.logInTransaction`), so the change and its row commit or roll back together;
 * none should ever reach the buffered writer. If one does (a call site that has not moved yet), the
 * buffer still never drops it: see {@link spillAuditEvents}, whose metric labels such a batch
 * `critical="true"`.
 *
 * Super-admin actions are the other critical set; they are written to `super_admin_audit_log`,
 * awaited, by `writeSuperAdminAudit` (SEC105), never through a buffer.
 */
export const CRITICAL_PLATFORM_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  'dnc_entry.created',
  'dnc_entry.deleted',
  'agency_manual_call.dnc_overridden',
  'agency_manual_call.hours_overridden',
  'customer_data.erased',
  'agency_call_settings.calling_window_updated',
  // An admin signing a person out of every device (SEC34): written with the revocation.
  'user.signed_out_everywhere',
]);

/** Whether `action` is one of {@link CRITICAL_PLATFORM_AUDIT_ACTIONS}. */
export function isCriticalAuditAction(action: string): boolean {
  return CRITICAL_PLATFORM_AUDIT_ACTIONS.has(action);
}

/** The action of a buffered event, whichever of the two tables' shapes it has. */
function actionOf(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as { action?: unknown; eventType?: unknown };
  if (typeof e.action === 'string') return e.action;
  if (typeof e.eventType === 'string') return e.eventType;
  return null;
}

/**
 * A batch the buffered writer could not write after its retries (SEC104). Before, it was dropped
 * with a count; now each event is kept, whole, in one ERROR log line per batch (`audit_events`),
 * and `audit_events_spilled_total{table, critical}` advances, which the
 * `agy-audit-events-spilled` alert reads. The log line is the durable copy: logs leave the process
 * through the OTel SDK into the log store, which keeps them longer than the incident lasts, and an
 * operator replays the events from it (docs/operations.md, "Audit events kept in the log").
 *
 * Why the log and not a second table or a file: the buffer gives up when the database is failing,
 * so a second table fails with it, and the server's disk is not durable (a redeploy replaces the
 * container). The events carry ids and the details their actions record, never a phone number
 * (the catalog's rule; `audit_logs` events are PII-masked before they are buffered).
 */
export function spillAuditEvents(table: AuditSpillTable, events: readonly unknown[], err: unknown): void {
  if (events.length === 0) return;
  const critical = events.some((e) => {
    const action = actionOf(e);
    return action !== null && isCriticalAuditAction(action);
  });
  auditEventsSpilledTotal.inc({ table, critical: critical ? 'true' : 'false' }, events.length);
  log.error(
    { err, table, spilledCount: events.length, critical, audit_events: events },
    'Audit events could not be written to the database — kept in this log line',
  );
}
