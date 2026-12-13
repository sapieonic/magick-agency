import type { Pool, PoolClient } from 'pg';
import { getPool } from '../connection.js';
import type {
  TenantAccessImpactCounts,
  TenantAccessRow,
  UpsertTenantAccessInput,
} from '../models/tenant-access.model.js';

/** Anything that can run a query: the pool, or a client inside a caller's transaction. */
type Queryable = Pick<PoolClient, 'query'>;

/**
 * The `agency_calls.status` values of a call still in progress: the CHECK's
 * (`ck_webrtc_status`) non-terminal three, as `agency-call.repository.ts` spells them. The
 * impact preview counts these as "calls in progress".
 */
export const TENANT_ACCESS_LIVE_CALL_STATUSES = ['initiating', 'ringing', 'in_progress'] as const;

/** Every column, plus the setter's email (`super_admins` LEFT JOIN), from a row source aliased `ta`. */
const SELECT_ROW = `ta.tenant_id, ta.level, ta.reason, ta.message, ta.agent_message, ta.internal_note,
       ta.since, ta.set_by, sa.email AS set_by_email, ta.created_at, ta.updated_at`;

/**
 * Repository over `tenant_access` (`0101_tenant_access.sql`, docs/tenant-access.md TA1): one row per tenant
 * whose account is not active. The server's `TenantAccessService` keeps the whole table in memory
 * (`listAll`, every 30 s and at boot) and writes through `lockByTenant` + `upsert` / `delete`
 * inside its own transaction.
 *
 * `updated_at` is set here on every write (there is no trigger): its epoch milliseconds are the
 * view's `version` and the `x-tenant-access` header's `v=`. So each write moves it on by at least
 * a millisecond (`upsert`): two writes in one millisecond would otherwise share a version, and
 * every process would take the second for no change.
 */
export class TenantAccessRepository {
  constructor(private readonly pool: Pick<Pool, 'query'> | null = null) {}

  private db(client?: Queryable): Queryable {
    return client ?? this.pool ?? getPool();
  }

  /** The whole table, for the service's cache. */
  async listAll(client?: Queryable): Promise<TenantAccessRow[]> {
    const { rows } = await this.db(client).query<TenantAccessRow>(
      `SELECT ${SELECT_ROW}
         FROM tenant_access ta
         LEFT JOIN super_admins sa ON sa.id = ta.set_by
        ORDER BY ta.tenant_id`,
    );
    return rows;
  }

  /** One tenant's row, or null (active). */
  async findByTenant(tenantId: string, client?: Queryable): Promise<TenantAccessRow | null> {
    const { rows } = await this.db(client).query<TenantAccessRow>(
      `SELECT ${SELECT_ROW}
         FROM tenant_access ta
         LEFT JOIN super_admins sa ON sa.id = ta.set_by
        WHERE ta.tenant_id = $1`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * One tenant's row locked `FOR UPDATE` in the caller's transaction, or null. Locks only an
   * existing row; two first sets of one tenant are ordered by the upsert's conflict instead.
   */
  async lockByTenant(client: Queryable, tenantId: string): Promise<TenantAccessRow | null> {
    const { rows } = await client.query<TenantAccessRow>(
      `SELECT ${SELECT_ROW}
         FROM tenant_access ta
         LEFT JOIN super_admins sa ON sa.id = ta.set_by
        WHERE ta.tenant_id = $1
          FOR UPDATE OF ta`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * Set the row (TA11): insert, or overwrite every field. `since` is kept when the level is
   * unchanged (only the text changed) and restarts when it changes. `updated_at` is the clock
   * at the write (after the caller's tenant lock, not the transaction's start), and always at
   * least a millisecond past the row's previous value, so the version always changes.
   */
  async upsert(client: Queryable, input: UpsertTenantAccessInput): Promise<TenantAccessRow> {
    const { rows } = await client.query<TenantAccessRow>(
      `WITH ta AS (
         INSERT INTO tenant_access AS t
           (tenant_id, level, reason, message, agent_message, internal_note, set_by, since, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now(), clock_timestamp())
         ON CONFLICT (tenant_id) DO UPDATE SET
           level = EXCLUDED.level,
           reason = EXCLUDED.reason,
           message = EXCLUDED.message,
           agent_message = EXCLUDED.agent_message,
           internal_note = EXCLUDED.internal_note,
           set_by = EXCLUDED.set_by,
           updated_at = GREATEST(clock_timestamp(), t.updated_at + interval '1 millisecond'),
           since = CASE WHEN t.level = EXCLUDED.level THEN t.since ELSE now() END
         RETURNING *
       )
       SELECT ${SELECT_ROW}
         FROM ta
         LEFT JOIN super_admins sa ON sa.id = ta.set_by`,
      [input.tenantId, input.level, input.reason, input.message, input.agentMessage, input.internalNote, input.setBy],
    );
    return rows[0]!;
  }

  /** Remove the row (restore, TA11): the row as it was, or null when there was none. */
  async delete(client: Queryable, tenantId: string): Promise<TenantAccessRow | null> {
    const { rows } = await client.query<TenantAccessRow>(
      `WITH ta AS (DELETE FROM tenant_access WHERE tenant_id = $1 RETURNING *)
       SELECT ${SELECT_ROW}
         FROM ta
         LEFT JOIN super_admins sa ON sa.id = ta.set_by`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * What a hold would touch now (`SuperAdminTenantAccessImpact`), in one statement: the running
   * campaigns (each would be paused, TA7), the calls in progress (they finish, TA6), the agents on
   * a live session not offline (they cannot take new calls), and the numbers linked to inbound on
   * the tenant's carrier credentials (their callers hear the closed message, TA9).
   */
  async impact(tenantId: string, client?: Queryable): Promise<TenantAccessImpactCounts> {
    const { rows } = await this.db(client).query<TenantAccessImpactCounts>(
      `SELECT
         (SELECT count(*)::int FROM agency_campaigns
           WHERE tenant_id = $1 AND status = 'running') AS running_campaigns,
         (SELECT count(*)::int FROM agency_calls
           WHERE tenant_id = $1 AND status = ANY($2::text[])) AS calls_in_progress,
         (SELECT count(*)::int FROM agency_agent_sessions
           WHERE tenant_id = $1 AND left_at IS NULL AND state <> 'offline') AS agents_online,
         (SELECT count(*)::int FROM phone_numbers pn
            JOIN telephony_credentials tc ON tc.id = pn.telephony_credential_id
           WHERE tc.tenant_id = $1 AND pn.inbound_linked_at IS NOT NULL) AS inbound_numbers`,
      [tenantId, [...TENANT_ACCESS_LIVE_CALL_STATUSES]],
    );
    return rows[0]!;
  }
}

export const tenantAccessRepository = new TenantAccessRepository();
