import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The buffered audit writers never drop a batch (SEC104): after their retries the batch is kept,
 * whole, in an ERROR log line and counted on `audit_events_spilled_total{table, critical}`. Both
 * writers: `audit_logs` (`audit/audit-buffer.ts`) and `platform_audit_log`
 * (`audit/platform/audit-buffer.ts`).
 */
const h = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  spilled: vi.fn(),
  platformInsert: vi.fn(),
  dialerInsert: vi.fn(),
}));
vi.mock('@magick-agency/observability', () => ({ createChildLogger: () => h.log }));
vi.mock('@magick-agency/observability/metrics/platform', () => ({ auditEventsSpilledTotal: { inc: h.spilled } }));
vi.mock('@magick-agency/db/repositories/platform/audit.repository', () => ({ auditRepository: { insertBatch: h.platformInsert } }));
vi.mock('@magick-agency/db/repositories/audit.repository', () => ({ auditRepository: { insertBatch: h.dialerInsert } }));

import { AuditBuffer as PlatformBuffer } from '../../../src/audit/platform/audit-buffer.js';
import { AuditBuffer as DialerBuffer } from '../../../src/audit/audit-buffer.js';
import { CRITICAL_PLATFORM_AUDIT_ACTIONS, isCriticalAuditAction } from '../../../src/audit/audit-spill.js';

const ROUTINE = { tenant_id: 't1', actor_type: 'system', action: 'agency_campaign.config_changed', resource_type: 'agency_campaign' } as const;
const CRITICAL = { tenant_id: 't1', actor_type: 'system', action: 'dnc_entry.deleted', resource_type: 'dnc_entry' } as const;

/** Flush until the buffer gives up on its batch (MAX_RETRY_ATTEMPTS + 1 failed flushes). */
async function flushUntilSpilled(buffer: { flush(): Promise<void>; getBufferSize(): number }): Promise<void> {
  for (let i = 0; i < 10 && buffer.getBufferSize() > 0; i++) await buffer.flush();
}

describe('audit buffers spill instead of dropping (SEC104)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('platform_audit_log: the batch is kept whole in an ERROR line and counted, critical labelled', async () => {
    h.platformInsert.mockRejectedValue(new Error('db down'));
    const buffer = new PlatformBuffer();
    buffer.push(ROUTINE as never);
    buffer.push(CRITICAL as never);
    await flushUntilSpilled(buffer);
    expect(buffer.getBufferSize()).toBe(0);
    expect(h.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ table: 'platform_audit_log', spilledCount: 2, critical: true, audit_events: [ROUTINE, CRITICAL] }),
      expect.stringContaining('kept in this log line'),
    );
    expect(h.spilled).toHaveBeenCalledWith({ table: 'platform_audit_log', critical: 'true' }, 2);
    expect(h.log.error).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Dropping'));
  });

  it('audit_logs: the same, critical "false" for routine events', async () => {
    h.dialerInsert.mockRejectedValue(new Error('db down'));
    const buffer = new DialerBuffer();
    const event = { tenantId: 't1', accountId: 'a1', eventType: 'call.ended', eventCategory: 'call', severity: 'info', eventData: {} };
    buffer.push(event as never);
    await flushUntilSpilled(buffer);
    expect(h.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ table: 'audit_logs', spilledCount: 1, critical: false, audit_events: [event] }),
      expect.any(String),
    );
    expect(h.spilled).toHaveBeenCalledWith({ table: 'audit_logs', critical: 'false' }, 1);
  });

  it('a batch written within its retries is neither spilled nor counted', async () => {
    h.platformInsert.mockRejectedValueOnce(new Error('blip')).mockResolvedValue(undefined);
    const buffer = new PlatformBuffer();
    buffer.push(ROUTINE as never);
    await flushUntilSpilled(buffer);
    expect(h.platformInsert).toHaveBeenCalledTimes(2);
    expect(h.spilled).not.toHaveBeenCalled();
  });

  it('names the security-critical actions', () => {
    expect([...CRITICAL_PLATFORM_AUDIT_ACTIONS].sort()).toEqual([
      'agency_call_settings.calling_window_updated',
      'agency_manual_call.dnc_overridden', 'agency_manual_call.hours_overridden',
      'customer_data.erased', 'dnc_entry.created', 'dnc_entry.deleted',
      'user.signed_out_everywhere',
    ]);
    expect(isCriticalAuditAction('agency_campaign.config_changed')).toBe(false);
  });
});
