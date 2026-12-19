import type { Pool, PoolClient } from 'pg';
import { getPool } from '../connection.js';

/** Anything that can run a query: the pool, or a client inside a caller's transaction. */
type Queryable = Pick<PoolClient, 'query'>;

/**
 * One `tenant_dialling_policy` row (`0107_tenant_dialling_policy.sql`, docs/security.md §1.2).
 * Every policy column is nullable: NULL is the platform's default, which the server resolves.
 */
export interface TenantDiallingPolicyRow {
  tenant_id: string;
  /** `HH:MM:SS` as Postgres renders a TIME; both or neither. */
  calling_ceiling_start: string | null;
  calling_ceiling_end: string | null;
  allowed_calling_codes: string[] | null;
  max_abandonment_ceiling_pct: number | null;
  dialled_calling_codes: string[];
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * A super admin's change. A key that is absent is left as it is; `null` puts the column back to
 * the platform's default. The ceiling's two ends travel together.
 */
export interface TenantDiallingPolicyPatch {
  calling_ceiling?: { start: string; end: string } | null;
  allowed_calling_codes?: string[] | null;
  max_abandonment_ceiling_pct?: number | null;
}

/** Every column of a row source aliased `p`, the TIMEs as text. */
const SELECT_ROW = `p.tenant_id, p.calling_ceiling_start::text AS calling_ceiling_start,
       p.calling_ceiling_end::text AS calling_ceiling_end, p.allowed_calling_codes,
       p.max_abandonment_ceiling_pct, p.dialled_calling_codes, p.updated_by, p.created_at, p.updated_at`;

/**
 * Repository over `tenant_dialling_policy`: one optional row per tenant. Read by the server's
 * dialling-policy reader (cached, `apps/server/src/dialling-policy/`) and the abandonment
 * guardrail's window read; written by the super-admin route ({@link upsert}) and the dial path's
 * first call to a new country ({@link recordDialledCode}).
 */
export class TenantDiallingPolicyRepository {
  constructor(private readonly pool: Pick<Pool, 'query'> | null = null) {}

  private db(client?: Queryable): Queryable {
    return client ?? this.pool ?? getPool();
  }

  /** One tenant's row, or null (every default). */
  async findByTenant(tenantId: string, client?: Queryable): Promise<TenantDiallingPolicyRow | null> {
    const { rows } = await this.db(client).query<TenantDiallingPolicyRow>(
      `SELECT ${SELECT_ROW} FROM tenant_dialling_policy p WHERE p.tenant_id = $1::uuid`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * Apply a super admin's change, creating the row on the first one. Only the keys the patch
   * names are written. Answers the row as stored.
   */
  async upsert(
    tenantId: string,
    patch: TenantDiallingPolicyPatch,
    updatedBy: string | null,
    client?: Queryable,
  ): Promise<TenantDiallingPolicyRow> {
    const setCeiling = patch.calling_ceiling !== undefined;
    const setCodes = patch.allowed_calling_codes !== undefined;
    const setMax = patch.max_abandonment_ceiling_pct !== undefined;
    const { rows } = await this.db(client).query<TenantDiallingPolicyRow>(
      `INSERT INTO tenant_dialling_policy AS p
              (tenant_id, calling_ceiling_start, calling_ceiling_end, allowed_calling_codes,
               max_abandonment_ceiling_pct, updated_by)
       VALUES ($1::uuid, $3::time, $4::time, $6::text[], $8::double precision, $9::uuid)
       ON CONFLICT (tenant_id) DO UPDATE SET
         calling_ceiling_start = CASE WHEN $2::boolean THEN EXCLUDED.calling_ceiling_start ELSE p.calling_ceiling_start END,
         calling_ceiling_end = CASE WHEN $2::boolean THEN EXCLUDED.calling_ceiling_end ELSE p.calling_ceiling_end END,
         allowed_calling_codes = CASE WHEN $5::boolean THEN EXCLUDED.allowed_calling_codes ELSE p.allowed_calling_codes END,
         max_abandonment_ceiling_pct = CASE WHEN $7::boolean THEN EXCLUDED.max_abandonment_ceiling_pct
                                            ELSE p.max_abandonment_ceiling_pct END,
         updated_by = EXCLUDED.updated_by
       RETURNING ${SELECT_ROW}`,
      [
        tenantId,
        setCeiling,
        setCeiling ? patch.calling_ceiling?.start ?? null : null,
        setCeiling ? patch.calling_ceiling?.end ?? null : null,
        setCodes,
        setCodes ? patch.allowed_calling_codes ?? null : null,
        setMax,
        setMax ? patch.max_abandonment_ceiling_pct ?? null : null,
        updatedBy,
      ],
    );
    return rows[0]!;
  }

  /**
   * Remember that the tenant placed a call to `code` (SEC16). True only for the call that added
   * it, so the first call to a new country is audited once however many processes race: the
   * row is created with every policy column NULL (the defaults) when the tenant has none.
   */
  async recordDialledCode(tenantId: string, code: string, client?: Queryable): Promise<boolean> {
    const { rows } = await this.db(client).query<{ added: boolean }>(
      `WITH up AS (
         INSERT INTO tenant_dialling_policy AS p (tenant_id, dialled_calling_codes)
         VALUES ($1::uuid, ARRAY[$2::text])
         ON CONFLICT (tenant_id) DO UPDATE
           SET dialled_calling_codes = p.dialled_calling_codes || ARRAY[$2::text]
           WHERE NOT ($2::text = ANY(p.dialled_calling_codes))
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM up) AS added`,
      [tenantId, code],
    );
    return rows[0]?.added === true;
  }
}

export const tenantDiallingPolicyRepository = new TenantDiallingPolicyRepository();
