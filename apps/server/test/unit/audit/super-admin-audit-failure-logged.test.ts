import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Super-admin audit writes stay fire-and-forget, but a failed write is logged at ERROR
 * with the action, actor and target instead of vanishing into a bare `.catch(() => {})`.
 * Mutation-checked: replacing
 * the helper's `onError` body with nothing reds cases 1 and 2.
 */
const mocks = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  repoLog: vi.fn(),
}));
vi.mock('@magick-agency/observability', () => ({ createChildLogger: () => mocks.log }));
vi.mock('@magick-agency/db/repositories/super-admin-audit.repository', () => ({
  superAdminAuditRepository: { log: mocks.repoLog },
}));

import { recordSuperAdminAudit, SuperAdminAuditWriteError, writeSuperAdminAudit } from '../../../src/audit/super-admin-audit.js';

const ENTRY = {
  admin_id: 'sa-1', admin_email: 'root@example.com',
  action: 'revoke_membership', resource_type: 'membership', resource_id: 'm-1',
  details: { tenant_id: 't-1', user_id: 'u-1' },
};

const EXPECTED_CONTEXT = {
  action: 'revoke_membership',
  actor: { admin_id: 'sa-1', admin_email: 'root@example.com' },
  target: { resource_type: 'membership', resource_id: 'm-1' },
  tenantId: 't-1',
};

describe('recordSuperAdminAudit', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('a rejected write is logged at ERROR with action, actor and target, and never rejects', async () => {
    const err = new Error('insert failed');
    mocks.repoLog.mockRejectedValue(err);
    await expect(recordSuperAdminAudit(ENTRY)).resolves.toBeUndefined();
    expect(mocks.log.error).toHaveBeenCalledWith(expect.objectContaining({ err, ...EXPECTED_CONTEXT }), expect.stringContaining('NOT recorded'));
  });

  it('a synchronous throw (no pool) is logged the same way', async () => {
    mocks.repoLog.mockImplementation(() => { throw new Error('Database pool not initialized'); });
    await expect(recordSuperAdminAudit(ENTRY)).resolves.toBeUndefined();
    expect(mocks.log.error).toHaveBeenCalledWith(expect.objectContaining(EXPECTED_CONTEXT), expect.any(String));
  });

  it('writes the entry unchanged, in the same tick, and logs nothing on success', async () => {
    mocks.repoLog.mockResolvedValue(undefined);
    const pending = recordSuperAdminAudit(ENTRY);
    expect(mocks.repoLog).toHaveBeenCalledWith(ENTRY);
    await pending;
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  it('no route swallows a super-admin audit failure silently any more', () => {
    const dir = resolve(__dirname, '../../../src/api/routes');
    // Recursive: a route family's registration files live in its own folder.
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const source = readFileSync(resolve(dir, file), 'utf8');
      expect(source, file).not.toMatch(/superAdminAuditRepository\.log\([\s\S]*?\}\)\.catch\(\(\) => \{\}\)/);
    }
  });
});

describe('writeSuperAdminAudit (SEC105): awaited, and the request fails when the row cannot be written', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('writes the entry on the pool and resolves', async () => {
    mocks.repoLog.mockResolvedValue(undefined);
    await expect(writeSuperAdminAudit(ENTRY)).resolves.toBeUndefined();
    expect(mocks.repoLog).toHaveBeenCalledTimes(1);
    expect(mocks.repoLog).toHaveBeenCalledWith(ENTRY);
  });

  it('retries a failed pooled write and resolves when a retry lands', async () => {
    mocks.repoLog.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(undefined);
    await expect(writeSuperAdminAudit(ENTRY)).resolves.toBeUndefined();
    expect(mocks.repoLog).toHaveBeenCalledTimes(2);
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  it('after its retries: logs the whole entry at ERROR and throws, so the route answers 500', async () => {
    const err = new Error('database down');
    mocks.repoLog.mockRejectedValue(err);
    const write = writeSuperAdminAudit(ENTRY);
    await expect(write).rejects.toBeInstanceOf(SuperAdminAuditWriteError);
    await expect(write).rejects.toMatchObject({ statusCode: 500, action: 'revoke_membership' });
    expect(mocks.repoLog).toHaveBeenCalledTimes(3);
    expect(mocks.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err, super_admin_audit_entry: ENTRY }),
      expect.stringContaining('request fails'),
    );
  });

  it('with a client: written on the caller\'s transaction, once, and its failure rejects (the caller rolls back)', async () => {
    const client = { query: vi.fn() };
    mocks.repoLog.mockResolvedValueOnce(undefined);
    await writeSuperAdminAudit(ENTRY, { client });
    expect(mocks.repoLog).toHaveBeenCalledWith(ENTRY, client);
    mocks.repoLog.mockRejectedValueOnce(new Error('aborted'));
    await expect(writeSuperAdminAudit(ENTRY, { client })).rejects.toThrow('aborted');
    expect(mocks.repoLog).toHaveBeenCalledTimes(2);
  });

  it('every super-admin route writes through it, never fire-and-forget', () => {
    const dir = resolve(__dirname, '../../../src/api/routes');
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const source = readFileSync(resolve(dir, file), 'utf8');
      expect(source, file).not.toMatch(/recordSuperAdminAudit/);
    }
  });
});
