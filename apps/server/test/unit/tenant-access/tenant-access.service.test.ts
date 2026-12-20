import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The tenant access service (docs/tenant-access.md TA7, TA11, TA12, TA15): the cache, its reload and
 * change events, and the write order `set()` pins — the transaction (row, platform audit row and,
 * SEC105, the super-admin audit row), `apply` (every gate reads "on hold"), and only then the hold hook.
 * The repository and the two audit writers are fakes; the SQL is covered by the integration
 * suites.
 */
const h = vi.hoisted(() => ({
  calls: [] as string[],
  tenantExists: true,
  insertBatch: vi.fn(),
  superAdminAudit: vi.fn(),
}));

vi.mock('@magick-agency/db/utils/transaction', () => ({
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => {
    h.calls.push('begin');
    const client = {
      query: async (sql: string) => {
        if (/FROM tenants/.test(sql)) return { rows: h.tenantExists ? [{ id: T1 }] : [] };
        return { rows: [] };
      },
    };
    const out = await fn(client);
    h.calls.push('commit');
    return out;
  },
}));
vi.mock('@magick-agency/db/repositories/platform/audit.repository', () => ({
  auditRepository: { insertBatch: (...args: unknown[]) => { h.calls.push('platform_audit'); return h.insertBatch(...args); } },
}));
vi.mock('../../../src/audit/super-admin-audit.js', () => ({
  // SEC105: written in the change's transaction, so it must be handed the transaction's client.
  writeSuperAdminAudit: (entry: unknown, opts?: { client?: unknown }) => {
    h.calls.push(opts?.client ? 'super_admin_audit' : 'super_admin_audit_outside_transaction');
    h.superAdminAudit(entry);
    return Promise.resolve();
  },
}));

import type { TenantAccessRow } from '@magick-agency/db/models/tenant-access.model';
import { TenantAccessService, setTenantHoldHook } from '../../../src/tenant-access/tenant-access.service.js';
import { TenantNotFoundError, type TenantAccessActor, type TenantAccessState } from '../../../src/tenant-access/types.js';

/** A tenant id as Postgres writes it (canonical: lower-case, hyphenated). */
const T1 = 'a1b2c3d4-0000-4000-8000-0000000000a1';
const ACTOR: TenantAccessActor = { superAdminId: 'sa-1', email: 'ops@example.com', ip: '10.0.0.1', userAgent: 'test' };

function row(patch: Partial<TenantAccessRow> = {}): TenantAccessRow {
  return {
    tenant_id: T1, level: 'read_only', reason: 'payment_due', message: 'Payment is overdue.', agent_message: null,
    internal_note: 'Finance ticket 12', since: new Date('2026-12-01T04:30:00Z'), set_by: 'sa-1', set_by_email: 'ops@example.com',
    created_at: new Date('2026-12-01T04:30:00Z'), updated_at: new Date('2026-12-01T04:30:00Z'),
    ...patch,
  };
}

function setup(initial: TenantAccessRow[] = []) {
  let table = [...initial];
  const repo = {
    listAll: vi.fn(async () => table),
    lockByTenant: vi.fn(async (_c: unknown, t: string) => table.find((r) => r.tenant_id === t) ?? null),
    upsert: vi.fn(async (_c: unknown, input: { tenantId: string; message: string; internalNote: string | null }) => {
      h.calls.push('upsert');
      const before = table.find((r) => r.tenant_id === input.tenantId);
      const next = row({
        tenant_id: input.tenantId, message: input.message, internal_note: input.internalNote,
        since: before?.since ?? new Date('2026-12-03T00:00:00Z'), updated_at: new Date(Date.parse('2026-12-03T00:00:00Z') + table.length + h.calls.length),
      });
      table = [...table.filter((r) => r.tenant_id !== input.tenantId), next];
      return next;
    }),
    delete: vi.fn(async (_c: unknown, t: string) => {
      h.calls.push('delete');
      const before = table.find((r) => r.tenant_id === t) ?? null;
      table = table.filter((r) => r.tenant_id !== t);
      return before;
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const svc = new TenantAccessService({ repo, pool: { connect: vi.fn() } as never, logger, refreshMs: 1_000 });
  return { svc, repo, logger, setTable: (rows: TenantAccessRow[]) => { table = rows; } };
}

const BODY = { level: 'read_only' as const, reason: 'payment_due' as const, message: 'Payment is overdue.', agent_message: null, internal_note: 'Finance ticket 12' };

beforeEach(() => {
  h.calls = [];
  h.tenantExists = true;
  h.insertBatch.mockReset();
  h.superAdminAudit.mockReset();
});
afterEach(() => {
  setTenantHoldHook(null);
  vi.useRealTimers();
});

describe('the cache', () => {
  it('an unknown tenant is active: every gate allows', () => {
    const { svc } = setup();
    expect(svc.get(T1)).toBeNull();
    expect(svc.level(T1)).toBe('active');
    expect([svc.blocksWrites(T1), svc.refusesOutbound(T1), svc.refusesInbound(T1), svc.allowsBackground(T1)]).toEqual([false, false, false, true]);
  });

  it('a held tenant refuses writes, outbound and inbound, and background work', async () => {
    const { svc } = setup([row()]);
    await svc.load();
    expect(svc.level(T1)).toBe('read_only');
    expect([svc.blocksWrites(T1), svc.refusesOutbound(T1), svc.refusesInbound(T1), svc.allowsBackground(T1)]).toEqual([true, true, true, false]);
  });

  it('the first load emits nothing; a later load emits each changed version, and nothing for an unchanged one', async () => {
    const { svc, setTable } = setup([row()]);
    const seen: Array<[string, string | null]> = [];
    svc.onChange((t, s) => seen.push([t, s?.message ?? null]));
    await svc.load();
    expect(seen).toEqual([]);
    await svc.load();
    expect(seen).toEqual([]);
    setTable([row({ tenant_id: 't2', message: 'Trial ended.' })]);
    await svc.load();
    expect(seen.sort()).toEqual([[T1, null], ['t2', 'Trial ended.']]);
  });

  it('a load that read the table before an apply leaves the applied tenant alone', async () => {
    const { svc, repo } = setup([]);
    await svc.load();
    let release!: () => void;
    repo.listAll.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
    const pending = svc.load();
    // The primary's broadcast lands while the read is in flight.
    svc.apply(T1, { ...stateOf(row()), tenantId: T1 });
    release();
    await pending;
    expect(svc.level(T1)).toBe('read_only');
  });

  it('a load after an apply reads the table again for that tenant: the most recent apply is not skipped forever', async () => {
    const { svc, setTable } = setup([]);
    await svc.load();
    // The broadcast put the tenant on hold; the row is then gone (a restore this process missed).
    svc.apply(T1, { ...stateOf(row()), tenantId: T1 });
    expect(svc.level(T1)).toBe('read_only');
    setTable([]);
    await svc.load();
    expect(svc.level(T1)).toBe('active');
  });

  it('apply emits only when the version changes; a throwing listener is logged and the others still run', () => {
    const { svc, logger } = setup();
    const seen: string[] = [];
    svc.onChange(() => { throw new Error('boom'); });
    const off = svc.onChange((t) => seen.push(t));
    const s = stateOf(row());
    svc.apply(T1, s);
    svc.apply(T1, { ...s });
    expect(seen).toEqual([T1]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    svc.apply(T1, null);
    svc.apply(T1, null);
    expect(seen).toEqual([T1, T1]);
    off();
    svc.apply(T1, s);
    expect(seen).toEqual([T1, T1]);
  });

  it('a failed reload keeps the cache and logs at warn; stop ends the reloads', async () => {
    vi.useFakeTimers();
    const { svc, repo, logger } = setup([row()]);
    await svc.load();
    repo.listAll.mockRejectedValueOnce(new Error('connection refused'));
    svc.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(svc.level(T1)).toBe('read_only');
    const calls = repo.listAll.mock.calls.length;
    svc.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(repo.listAll.mock.calls.length).toBe(calls);
  });

  it('the boot load throws when the table cannot be read (fail closed)', async () => {
    const { svc, repo } = setup();
    repo.listAll.mockRejectedValueOnce(new Error('relation "tenant_access" does not exist'));
    await expect(svc.load()).rejects.toThrow('tenant_access');
  });
});

describe('set (TA7, TA11, TA12)', () => {
  it('pins the order: transaction with the platform audit row, super-admin audit, apply, then the hold hook — which already reads on hold', async () => {
    const { svc } = setup();
    let gateAtHook: boolean | null = null;
    setTenantHoldHook(async (t) => { h.calls.push('hook'); gateAtHook = svc.refusesOutbound(t); return ['c1', 'c2']; });
    svc.onChange(() => h.calls.push('change'));
    const result = await svc.set({ tenantId: T1, ...BODY }, ACTOR);
    expect(h.calls).toEqual(['begin', 'upsert', 'platform_audit', 'super_admin_audit', 'commit', 'change', 'hook']);
    expect(gateAtHook).toBe(true);
    expect(result.campaignsPaused).toEqual(['c1', 'c2']);
    expect(result.previous).toBeNull();
    expect(svc.level(T1)).toBe('read_only');
  });

  it('the platform audit row is the system actor, filed under the tenant, without the internal note or who; the super-admin row has both', async () => {
    const { svc } = setup();
    await svc.set({ tenantId: T1, ...BODY }, ACTOR);
    const [events, client] = h.insertBatch.mock.calls[0]!;
    expect(client).toBeDefined();
    expect(events).toEqual([expect.objectContaining({
      tenant_id: T1, actor_type: 'system', action: 'tenant.access_changed', resource_type: 'tenant', resource_id: T1,
      details: expect.objectContaining({ level: 'read_only', previous_level: 'active', reason: 'payment_due', message: 'Payment is overdue.', agent_message: null }),
    })]);
    expect(JSON.stringify(events)).not.toContain('Finance ticket');
    expect(JSON.stringify(events)).not.toContain('ops@example.com');
    expect(h.superAdminAudit).toHaveBeenCalledWith(expect.objectContaining({
      admin_id: 'sa-1', admin_email: 'ops@example.com', action: 'tenant_access_set', resource_type: 'tenant', resource_id: T1,
      details: expect.objectContaining({ before: null, after: expect.objectContaining({ internal_note: 'Finance ticket 12' }) }),
    }));
  });

  it('changing the text of a hold calls no hook; a failing hook is logged and answers no campaigns', async () => {
    const { svc } = setup([row()]);
    await svc.load();
    const hook = vi.fn(async () => ['c1']);
    setTenantHoldHook(hook);
    const changed = await svc.set({ tenantId: T1, ...BODY, message: 'Pay by Friday.' }, ACTOR);
    expect(hook).not.toHaveBeenCalled();
    expect(changed.previous?.message).toBe('Payment is overdue.');
    expect(changed.campaignsPaused).toEqual([]);

    const { svc: other, logger } = setup();
    setTenantHoldHook(async () => { throw new Error('pause failed'); });
    const held = await other.set({ tenantId: T1, ...BODY }, ACTOR);
    expect(held.campaignsPaused).toEqual([]);
    expect(other.level(T1)).toBe('read_only');
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T1, err: 'pause failed' }), expect.any(String));
  });

  it('keys the cache on the canonical id whatever spelling it was given; a non-uuid is no tenant', async () => {
    const { svc, repo } = setup();
    const seen: string[] = [];
    svc.onChange((tenantId) => seen.push(tenantId));
    await svc.set({ tenantId: T1.toUpperCase(), ...BODY }, ACTOR);
    expect(svc.level(T1)).toBe('read_only');
    expect(seen).toEqual([T1]);
    await svc.restore(`{${T1.toUpperCase()}}`, null, ACTOR);
    expect(svc.level(T1)).toBe('active');
    expect(seen).toEqual([T1, T1]);
    repo.upsert.mockClear();
    await expect(svc.set({ tenantId: 'not-a-uuid', ...BODY }, ACTOR)).rejects.toBeInstanceOf(TenantNotFoundError);
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('an unknown tenant throws TenantNotFoundError and changes nothing', async () => {
    const { svc, repo } = setup();
    h.tenantExists = false;
    await expect(svc.set({ tenantId: T1, ...BODY }, ACTOR)).rejects.toBeInstanceOf(TenantNotFoundError);
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(h.superAdminAudit).not.toHaveBeenCalled();
    expect(svc.level(T1)).toBe('active');
  });
});

describe('restore (TA7, TA11)', () => {
  it('deletes the row with its platform audit row, then the super-admin row, then applies active; resumes nothing', async () => {
    const { svc } = setup([row()]);
    await svc.load();
    const seen: Array<TenantAccessState | null> = [];
    svc.onChange((_t, s) => seen.push(s));
    const out = await svc.restore(T1, 'Paid in full', ACTOR);
    expect(h.calls).toEqual(['begin', 'delete', 'platform_audit', 'super_admin_audit', 'commit']);
    expect(out.previous?.level).toBe('read_only');
    expect(seen).toEqual([null]);
    expect(svc.level(T1)).toBe('active');
    expect(h.insertBatch.mock.calls[0]![0]).toEqual([expect.objectContaining({
      details: expect.objectContaining({ level: 'active', previous_level: 'read_only', reason: null, message: null }),
    })]);
    expect(h.superAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant_access_restored', details: expect.objectContaining({ internal_note: 'Paid in full' }) }));
  });

  it('restoring an active tenant writes no audit row of either kind and still answers', async () => {
    const { svc } = setup();
    const out = await svc.restore(T1, 'Nothing to restore', ACTOR);
    expect(out.previous).toBeNull();
    expect(svc.level(T1)).toBe('active');
    expect(h.insertBatch).not.toHaveBeenCalled();
    expect(h.superAdminAudit).not.toHaveBeenCalled();
  });

  it('an unknown tenant throws TenantNotFoundError', async () => {
    const { svc } = setup();
    h.tenantExists = false;
    await expect(svc.restore(T1, null, ACTOR)).rejects.toBeInstanceOf(TenantNotFoundError);
  });
});

function stateOf(r: TenantAccessRow): TenantAccessState {
  return {
    tenantId: r.tenant_id, level: r.level, reason: r.reason, message: r.message, agentMessage: r.agent_message,
    internalNote: r.internal_note, since: r.since, setBy: r.set_by, setByEmail: r.set_by_email, updatedAt: r.updated_at,
  };
}
