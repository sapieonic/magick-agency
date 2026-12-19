/**
 * What the dial paths report about where a call goes and when (docs/security.md SEC16): a log
 * line, a metric and, for destinations, a `platform_audit_log` row. Nothing here carries the
 * number: the country calling code is all that is kept of it. None of it throws: reporting a
 * refusal must never turn into a failure of the path that refused.
 */
import { createChildLogger } from '@magick-agency/observability';
import {
  diallingCeilingRefusalsTotal,
  diallingDestinationRefusalsTotal,
  diallingFirstForeignDestinationTotal,
} from '@magick-agency/observability/metrics/platform';
import { platformAuditLogger } from '../audit/platform/audit-logger.js';
import { SYSTEM_AUDIT_ACTOR, type AuditActorFields } from '../audit/platform/audit-actor.js';
import type { DestinationRefusalReason } from './destinations.js';

const log = createChildLogger({ component: 'dialling-policy' });

/** Where a refusal was decided: the soft phone's pre-dial, the roster import, the dial paths' gates, or the bridge. */
export type DiallingPath = 'softphone' | 'roster_ingest' | 'pre_dial' | 'bridge';

interface Where {
  tenantId: string;
  accountId: string | null;
  path: DiallingPath;
  /** The person dialling, when there is one (the soft phone). */
  userId?: string | null;
}

/**
 * Who the audit row names: the person dialling when there is one (the soft phone's agent), else
 * the system: a refusal by the pacing tick, the bridge's guard or a detached roster import, with
 * no request in flight and nobody who acted.
 */
function actorOf(where: { userId?: string | null }): AuditActorFields {
  return where.userId ? { actor_type: 'human', user_id: where.userId } : SYSTEM_AUDIT_ACTOR;
}

function safely(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    log.error({ err }, `Could not report ${what}`);
  }
}

/** A call refused for its destination: log, metric and audit row. */
export function reportDestinationRefused(
  where: Where,
  refusal: { reason: DestinationRefusalReason; callingCode: string | null },
): void {
  const code = refusal.callingCode ?? 'unknown';
  const actor = actorOf(where);
  safely('a destination refusal', () => {
    log.warn(
      { tenantId: where.tenantId, accountId: where.accountId, path: where.path, reason: refusal.reason, callingCode: code },
      'Call refused for its destination',
    );
    diallingDestinationRefusalsTotal.inc({ path: where.path, reason: refusal.reason, calling_code: code });
    platformAuditLogger.log({
      tenant_id: where.tenantId,
      ...(where.accountId ? { account_id: where.accountId } : {}),
      ...actor,
      action: 'dialling.destination_refused',
      resource_type: 'tenant',
      resource_id: where.tenantId,
      details: {
        calling_code: refusal.callingCode,
        reason: refusal.reason,
        path: where.path,
      },
    });
  });
}

/**
 * Many rows refused at one roster import, counted once per (reason, code) rather than one audit
 * row per row: a file of 10,000 foreign numbers is one event for the trail.
 */
export function reportIngestDestinationRefusals(
  where: Omit<Where, 'path'>,
  counts: ReadonlyMap<string, { reason: DestinationRefusalReason; callingCode: string | null; rows: number }>,
): void {
  const actor = actorOf(where);
  for (const { reason, callingCode, rows } of counts.values()) {
    const code = callingCode ?? 'unknown';
    safely('roster destination refusals', () => {
      log.warn(
        { tenantId: where.tenantId, accountId: where.accountId, reason, callingCode: code, rows },
        'Roster rows refused for their destination',
      );
      diallingDestinationRefusalsTotal.inc({ path: 'roster_ingest', reason, calling_code: code }, rows);
      platformAuditLogger.log({
        tenant_id: where.tenantId,
        ...(where.accountId ? { account_id: where.accountId } : {}),
        ...actor,
        action: 'dialling.destination_refused',
        resource_type: 'tenant',
        resource_id: where.tenantId,
        details: {
          calling_code: callingCode,
          reason,
          path: 'roster_ingest',
          rows,
        },
      });
    });
  }
}

/** The tenant's first call to a new non-home country: log, metric and audit row. */
export function reportFirstForeignDestination(where: Where, callingCode: string): void {
  const actor = actorOf(where);
  safely('a first foreign destination', () => {
    log.warn(
      { tenantId: where.tenantId, accountId: where.accountId, path: where.path, callingCode },
      'First call to a new country for this tenant',
    );
    diallingFirstForeignDestinationTotal.inc({ calling_code: callingCode });
    platformAuditLogger.log({
      tenant_id: where.tenantId,
      ...(where.accountId ? { account_id: where.accountId } : {}),
      ...actor,
      action: 'dialling.first_foreign_destination',
      resource_type: 'tenant',
      resource_id: where.tenantId,
      details: { calling_code: callingCode, path: where.path },
    });
  });
}

/** A leg the bridge refused for the calling ceiling (SEC12's backstop): log and metric. */
export function reportCeilingRefused(where: Where & { timezone: string }): void {
  safely('a calling-ceiling refusal', () => {
    log.warn(
      { tenantId: where.tenantId, accountId: where.accountId, path: where.path, timezone: where.timezone },
      'Call refused: outside the calling ceiling in the customer\'s local time',
    );
    diallingCeilingRefusalsTotal.inc({ path: where.path });
  });
}
