// Real Postgres: `TenantDataRetentionRepository` over `tenant_data_retention` (0114, docs/security.md
// SEC100): set inserts then replaces and reports the period before, clear removes and reports it,
// findByTenant joins the setter's email, listAll maps every tenant's own period.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertTenant } from '../fixtures.js';
import { TenantDataRetentionRepository } from '../../../src/repositories/tenant-data-retention.repository.js';

const pool = () => getTestPool();
const repo = () => new TenantDataRetentionRepository(pool());

beforeEach(truncateAll);
afterAll(closeTestPool);

async function insertSuperAdmin(): Promise<{ id: string; email: string }> {
  const { rows } = await pool().query<{ id: string; email: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id, email`,
    [`${randomUUID()}@example.test`],
  );
  return rows[0]!;
}

describe('TenantDataRetentionRepository', () => {
  it('has no row for a tenant on the deployment period', async () => {
    const tenant = await insertTenant();
    expect(await repo().findByTenant(tenant.id)).toBeNull();
    expect(await repo().listAll()).toEqual(new Map());
  });

  it('set inserts, then replaces, reporting the period before each time', async () => {
    const tenant = await insertTenant();
    const admin = await insertSuperAdmin();
    expect(await repo().set(tenant.id, 365, admin.id)).toEqual({ previous: null });
    expect(await repo().set(tenant.id, 90, admin.id)).toEqual({ previous: 365 });
    expect(await repo().findByTenant(tenant.id)).toMatchObject({
      tenant_id: tenant.id, retention_days: 90, updated_by: admin.id, updated_by_email: admin.email,
    });
  });

  it('clear removes the row and reports what it was; clearing again is a no-op', async () => {
    const tenant = await insertTenant();
    await repo().set(tenant.id, 120, null);
    expect(await repo().clear(tenant.id)).toEqual({ previous: 120 });
    expect(await repo().clear(tenant.id)).toEqual({ previous: null });
    expect(await repo().findByTenant(tenant.id)).toBeNull();
  });

  it('listAll maps each tenant to its own period', async () => {
    const a = await insertTenant();
    const b = await insertTenant();
    await insertTenant();
    await repo().set(a.id, 60, null);
    await repo().set(b.id, 400, null);
    expect(await repo().listAll()).toEqual(new Map([[a.id, 60], [b.id, 400]]));
  });

  it('the CHECK refuses a period outside 1 to 3650 days', async () => {
    const tenant = await insertTenant();
    await expect(repo().set(tenant.id, 3651, null)).rejects.toMatchObject({ code: '23514' });
  });
});
