import { describe, it, expect, vi } from 'vitest';

/**
 * The dialling-policy cache against work in flight (docs/security.md SEC12): a super admin's save
 * drops the tenant's entry (`invalidate`), and nothing that started before it may put the policy
 * it replaced back. Deferred repository promises force each ordering.
 */

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import type { TenantDiallingPolicyRow } from '@magick-agency/db/repositories/tenant-dialling-policy.repository';
import { DiallingPolicyService } from '../../../src/dialling-policy/dialling-policy.service.js';
import type { TenantDiallingPolicy } from '../../../src/dialling-policy/policy.js';

const DEFAULTS: TenantDiallingPolicy = {
  callingCeiling: { start: '08:00', end: '19:00' },
  allowedCallingCodes: ['91'],
  maxAbandonmentCeilingPct: 10,
  dialledCallingCodes: [],
};

function row(allowed: string[], dialled: string[] = []): TenantDiallingPolicyRow {
  return {
    tenant_id: 't1',
    calling_ceiling_start: null,
    calling_ceiling_end: null,
    allowed_calling_codes: allowed,
    max_abandonment_ceiling_pct: null,
    dialled_calling_codes: dialled,
    updated_by: null,
    created_at: new Date(0),
    updated_at: new Date(0),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function service() {
  const findByTenant = vi.fn<(tenantId: string) => Promise<TenantDiallingPolicyRow | null>>();
  const recordDialledCode = vi.fn<(tenantId: string, code: string) => Promise<boolean>>();
  // The clock stands still: every entry stays inside the TTL, so only an invalidation re-reads.
  const s = new DiallingPolicyService({ findByTenant, recordDialledCode }, () => 1_000, () => DEFAULTS);
  return { s, findByTenant, recordDialledCode };
}

describe('a late country write does not undo a policy refresh', () => {
  it('a first call to 44 that returns after a save allowing 61 keeps 61, and adds 44 to it', async () => {
    const { s, findByTenant, recordDialledCode } = service();
    findByTenant.mockResolvedValueOnce(row(['91', '44']));
    expect((await s.forTenant('t1')).allowedCallingCodes).toEqual(['91', '44']);

    const write = deferred<boolean>();
    recordDialledCode.mockReturnValueOnce(write.promise);
    const noting = s.noteDialledCode('t1', '44');

    // The super admin saves 61, and the next read loads it while the write is still out.
    s.invalidate('t1');
    findByTenant.mockResolvedValueOnce(row(['91', '44', '61']));
    expect((await s.forTenant('t1')).allowedCallingCodes).toEqual(['91', '44', '61']);

    write.resolve(true);
    expect(await noting).toBe(true);
    const after = await s.forTenant('t1');
    expect(after.allowedCallingCodes).toEqual(['91', '44', '61']);
    expect(after.dialledCallingCodes).toEqual(['44']);
    expect(findByTenant).toHaveBeenCalledTimes(2);
  });

  it('a write that returns after an invalidation with no read since puts no entry back', async () => {
    const { s, findByTenant, recordDialledCode } = service();
    findByTenant.mockResolvedValueOnce(row(['91', '44']));
    await s.forTenant('t1');
    const write = deferred<boolean>();
    recordDialledCode.mockReturnValueOnce(write.promise);
    const noting = s.noteDialledCode('t1', '44');
    s.invalidate('t1');
    write.resolve(true);
    await noting;

    findByTenant.mockResolvedValueOnce(row(['91', '44', '61'], ['44']));
    expect((await s.forTenant('t1')).allowedCallingCodes).toEqual(['91', '44', '61']);
    expect(findByTenant).toHaveBeenCalledTimes(2);
  });

  it('a known country costs no write once noted', async () => {
    const { s, findByTenant, recordDialledCode } = service();
    findByTenant.mockResolvedValue(row(['91', '44']));
    await s.forTenant('t1');
    recordDialledCode.mockResolvedValue(true);
    expect(await s.noteDialledCode('t1', '44')).toBe(true);
    expect(await s.noteDialledCode('t1', '44')).toBe(false);
    expect(recordDialledCode).toHaveBeenCalledTimes(1);
  });
});

describe('a read in flight across an invalidation is answered, not cached', () => {
  it('the policy read before the save goes to its caller only; the next caller reads the saved one', async () => {
    const { s, findByTenant } = service();
    const read = deferred<TenantDiallingPolicyRow | null>();
    findByTenant.mockReturnValueOnce(read.promise);
    const reading = s.forTenant('t1');

    s.invalidate('t1');
    read.resolve(row(['91', '44']));
    expect((await reading).allowedCallingCodes).toEqual(['91', '44']);

    findByTenant.mockResolvedValueOnce(row(['91', '44', '61']));
    expect((await s.forTenant('t1')).allowedCallingCodes).toEqual(['91', '44', '61']);
    expect(findByTenant).toHaveBeenCalledTimes(2);
  });

  it('with no invalidation a read is cached for the TTL', async () => {
    const { s, findByTenant } = service();
    findByTenant.mockResolvedValue(row(['91', '44']));
    await s.forTenant('t1');
    await s.forTenant('t1');
    expect(findByTenant).toHaveBeenCalledTimes(1);
  });
});
