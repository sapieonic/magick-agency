/*
 * The tenant access row (`tenant_access`, `0101_tenant_access.sql`, docs/tenant-access.md TA1, TA2): one row
 * per tenant whose account is not active; no row means active. Read and written by
 * `TenantAccessRepository`; the server's `tenant-access/` module is its only user.
 */
import type { StoredTenantAccessLevel, TenantAccessReason } from '@magick-agency/contracts/api/platform/tenant-access';

export interface TenantAccessRow {
  tenant_id: string;
  level: StoredTenantAccessLevel;
  reason: TenantAccessReason;
  message: string;
  /** NULL: agents see the standard line. */
  agent_message: string | null;
  /** Super-admins only; never served to a tenant user. */
  internal_note: string | null;
  since: Date;
  set_by: string | null;
  /** The super-admin's email, joined from `super_admins` on every read and write; NULL when `set_by` is. */
  set_by_email: string | null;
  created_at: Date;
  updated_at: Date;
}

/** What a set writes. Text arrives trimmed (the route trims; the CHECKs measure it trimmed). */
export interface UpsertTenantAccessInput {
  tenantId: string;
  level: StoredTenantAccessLevel;
  reason: TenantAccessReason;
  message: string;
  agentMessage: string | null;
  internalNote: string | null;
  setBy: string;
}

/** What a hold would touch now, for the super-admin's preview (`SuperAdminTenantAccessImpact`). */
export interface TenantAccessImpactCounts {
  running_campaigns: number;
  calls_in_progress: number;
  agents_online: number;
  inbound_numbers: number;
}
