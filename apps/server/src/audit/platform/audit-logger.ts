import type { PoolClient } from 'pg';
import { auditRepository } from '@magick-agency/db/repositories/platform/audit.repository';
import { AuditBuffer } from './audit-buffer.js';
import { isCriticalAuditAction } from '../audit-spill.js';
import type { CreateAuditLogInput as DbCreateAuditLogInput } from '@magick-agency/db/models/platform/audit.model';
import { createChildLogger } from '@magick-agency/observability';
import type { PlatformAuditAction, PlatformAuditResourceType } from './catalog.js';

/*
 * Writes `platform_audit_log`, one of the two audit tables (decision B7).
 *  - exported as `platformAuditLogger`. Deliberately NO `auditLogger` alias:
 *    that name is the `audit_logs` writer (`../audit-logger.ts`), and two
 *    same-named loggers writing two tables is how a row lands in the wrong
 *    table;
 *  - `PlatformCreateAuditLogInput` binds the db model's `CreateAuditLogInput`
 *    to this catalog. The db package cannot import the server, so the binding
 *    lives here. The effect at a call site: an action or resource type outside
 *    the catalog, or an actor half-stated, is a compile error on `log({...})`.
 */

/** The db model's `CreateAuditLogInput`, bound to the catalog in `./catalog.ts`. */
export type PlatformCreateAuditLogInput = DbCreateAuditLogInput<PlatformAuditAction, PlatformAuditResourceType>;
type CreateAuditLogInput = PlatformCreateAuditLogInput;

const log = createChildLogger({ component: 'audit-logger' });

class AuditLogger {
  private buffer: AuditBuffer;

  constructor() {
    this.buffer = new AuditBuffer();
  }

  start(): void {
    this.buffer.start();
    log.info('Audit logger started');
  }

  /**
   * Buffered: written within half a second, never waited on. For the security-critical actions
   * (SEC104, `CRITICAL_PLATFORM_AUDIT_ACTIONS`) use {@link logInTransaction}; one that still comes
   * here is written by the buffer like any other and, if the database keeps refusing it, kept in
   * the log rather than dropped. It is logged at WARN so the call site is found.
   */
  log(event: CreateAuditLogInput): void {
    if (isCriticalAuditAction(event.action)) {
      log.warn({ action: event.action }, 'A security-critical audit action was buffered instead of written in its transaction');
    }
    this.buffer.push(event);
  }

  /**
   * Write `event` now, on `client` (the caller's transaction), and resolve once the INSERT has run
   * (SEC104). The row commits or rolls back with the change it records: a change whose audit row
   * cannot be written does not happen, and a change that rolls back leaves no row saying it did.
   */
  async logInTransaction(client: Pick<PoolClient, 'query'>, event: CreateAuditLogInput): Promise<void> {
    await auditRepository.insertBatch([event], client);
  }

  /**
   * Write everything buffered now and resolve once it is written, leaving the periodic flush
   * running: a reader that must see its rows (a test reading the table back) without stopping the
   * logger, as {@link shutdown} would.
   */
  async flush(): Promise<void> {
    await this.buffer.drain();
  }

  async shutdown(): Promise<void> {
    log.info('Shutting down audit logger, flushing buffer...');
    await this.buffer.forceFlush();
    log.info('Audit logger shut down');
  }

  getBufferSize(): number {
    return this.buffer.getBufferSize();
  }
}

export const platformAuditLogger = new AuditLogger();
