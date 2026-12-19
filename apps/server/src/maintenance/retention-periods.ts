import { getPool } from '@magick-agency/db';
import { tenantDataRetentionRepository } from '@magick-agency/db/repositories/tenant-data-retention.repository';

/*
 * Retention periods (docs/security.md §6, SEC100): how long a tenant's customer data is kept. The
 * deployment's period is `AGENCY_RETENTION_DAYS` (default 180); a super admin may give one tenant
 * its own (`tenant_data_retention`), which wins for that tenant.
 *
 * A step that walks one tenant's rows uses {@link RetentionPeriods.cutoffFor}. A step that walks a
 * table across tenants on a time index (the readings, the plans, the run log, the voicemails) bounds
 * the walk by {@link RetentionPeriods.latestCutoff} and holds each row to its own tenant's cutoff
 * with {@link perTenantCutoffSql}, whose three parameters are {@link perTenantCutoffParams}.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Set in each purge or erasure transaction, so the attempts' Insights trigger keeps the rollup (0126, SEC107). */
export const RETENTION_PURGE_SETTING_SQL = `SET LOCAL magick.retention_purge = 'on'`;

export interface RetentionPeriods {
  /** The deployment's period, in days. */
  defaultDays: number;
  /** Rows older than this are past the deployment's period. */
  defaultCutoff: Date;
  /** Tenants with their own period: tenant id → days. */
  overrides: ReadonlyMap<string, number>;
  /** The most recent cutoff of any tenant: no row newer than it is past any period. */
  latestCutoff: Date;
  daysFor(tenantId: string): number;
  cutoffFor(tenantId: string): Date;
}

export function retentionPeriods(defaultDays: number, overrides: ReadonlyMap<string, number>, now = Date.now()): RetentionPeriods {
  const cutoffOf = (days: number) => new Date(now - days * DAY_MS);
  const shortest = Math.min(defaultDays, ...overrides.values());
  return {
    defaultDays,
    defaultCutoff: cutoffOf(defaultDays),
    overrides,
    latestCutoff: cutoffOf(shortest),
    daysFor: (tenantId) => overrides.get(tenantId) ?? defaultDays,
    cutoffFor: (tenantId) => cutoffOf(overrides.get(tenantId) ?? defaultDays),
  };
}

/** The deployment's period and every tenant's own, read once per run. */
export async function loadRetentionPeriods(defaultDays: number): Promise<RetentionPeriods> {
  return retentionPeriods(defaultDays, await tenantDataRetentionRepository.listAll());
}

/** Every tenant, deleted ones included (their data is purged too). */
export async function listTenantIds(): Promise<string[]> {
  const { rows } = await getPool().query<{ id: string }>('SELECT id FROM tenants ORDER BY id');
  return rows.map((r) => r.id);
}

/**
 * `alias.column` is older than its own tenant's cutoff: the tenant's own when it has one (the
 * arrays `$ids`, `$cutoffs`), else the deployment's (`$fallback`).
 */
export function perTenantCutoffSql(alias: string, column: string, ids: string, cutoffs: string, fallback: string): string {
  return `${alias}.${column} < COALESCE(
           (SELECT o.cutoff FROM unnest(${ids}::uuid[], ${cutoffs}::timestamptz[]) AS o(tenant_id, cutoff)
             WHERE o.tenant_id = ${alias}.tenant_id),
           ${fallback}::timestamptz)`;
}

/**
 * The values for {@link perTenantCutoffSql}'s three parameters: the tenants with their own period,
 * their cutoffs, the deployment's cutoff. `cap` (days) shortens every period to at most it, for a
 * table kept no longer than its own window (the run log, MV39).
 */
export function perTenantCutoffParams(periods: RetentionPeriods, cap?: number, now = Date.now()): [string[], Date[], Date] {
  const capped = (days: number) => (cap === undefined ? days : Math.min(days, cap));
  const ids = [...periods.overrides.keys()];
  const cutoffs = ids.map((id) => new Date(now - capped(periods.daysFor(id)) * DAY_MS));
  return [ids, cutoffs, new Date(now - capped(periods.defaultDays) * DAY_MS)];
}
