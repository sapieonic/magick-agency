import type { Pool, PoolClient } from 'pg';
import { getPool } from '../connection.js';

/** Anything that can run a query: the pool, or a client inside a caller's transaction. */
type Queryable = Pick<PoolClient, 'query'>;

/** A tenant's own retention period (`tenant_data_retention`, 0114). */
export interface TenantDataRetentionRow {
  tenant_id: string;
  retention_days: number;
  updated_by: string | null;
  /** The setter's email, when the super admin still exists. */
  updated_by_email: string | null;
  updated_at: Date;
}

const SELECT_ROW = `r.tenant_id, r.retention_days, r.updated_by, sa.email AS updated_by_email, r.updated_at`;

/**
 * Repository over `tenant_data_retention` (docs/security.md SEC100): a super admin's retention
 * period for one tenant. No row = the deployment's period (`AGENCY_RETENTION_DAYS`, default 180).
 * The retention purge reads every row once per run (`listAll`); the super-admin route reads one and
 * writes through `set` / `clear` on its own transaction, beside the audit row.
 */
export class TenantDataRetentionRepository {
  constructor(private readonly pool: Pick<Pool, 'query'> | null = null) {}

  private db(client?: Queryable): Queryable {
    return client ?? this.pool ?? getPool();
  }

  async findByTenant(tenantId: string, client?: Queryable): Promise<TenantDataRetentionRow | null> {
    const { rows } = await this.db(client).query<TenantDataRetentionRow>(
      `SELECT ${SELECT_ROW} FROM tenant_data_retention r
         LEFT JOIN super_admins sa ON sa.id = r.updated_by
        WHERE r.tenant_id = $1::uuid`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  /** Every tenant's own period: tenant id → days. */
  async listAll(client?: Queryable): Promise<Map<string, number>> {
    const { rows } = await this.db(client).query<{ tenant_id: string; retention_days: number }>(
      'SELECT tenant_id, retention_days FROM tenant_data_retention',
    );
    return new Map(rows.map((r) => [r.tenant_id, r.retention_days]));
  }

  /** Set the tenant's period (insert or replace); returns the row as it was before, or null. */
  async set(tenantId: string, days: number, superAdminId: string | null, client?: Queryable): Promise<{ previous: number | null }> {
    const db = this.db(client);
    const before = await db.query<{ retention_days: number }>(
      'SELECT retention_days FROM tenant_data_retention WHERE tenant_id = $1::uuid FOR UPDATE',
      [tenantId],
    );
    await db.query(
      `INSERT INTO tenant_data_retention (tenant_id, retention_days, updated_by, updated_at)
       VALUES ($1::uuid, $2, $3::uuid, now())
       ON CONFLICT (tenant_id) DO UPDATE
          SET retention_days = EXCLUDED.retention_days, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [tenantId, days, superAdminId],
    );
    return { previous: before.rows[0]?.retention_days ?? null };
  }

  /** Back to the deployment's period; returns the period removed, or null when there was none. */
  async clear(tenantId: string, client?: Queryable): Promise<{ previous: number | null }> {
    const { rows } = await this.db(client).query<{ retention_days: number }>(
      'DELETE FROM tenant_data_retention WHERE tenant_id = $1::uuid RETURNING retention_days',
      [tenantId],
    );
    return { previous: rows[0]?.retention_days ?? null };
  }
}

export const tenantDataRetentionRepository = new TenantDataRetentionRepository();
