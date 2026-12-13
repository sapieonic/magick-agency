/**
 * Tenant access (docs/tenant-access.md): the in-memory shape of one `tenant_access` row, its IPC
 * form, and who changed it.
 */
import {
  TENANT_ACCESS_LEVELS,
  TENANT_ACCESS_REASONS,
  type StoredTenantAccessLevel,
  type TenantAccessReason,
} from '@magick-agency/contracts/api/platform/tenant-access';
import type { TenantAccessRow } from '@magick-agency/db/models/tenant-access.model';

/** One tenant on hold, as the service caches it. An active tenant has no state. */
export interface TenantAccessState {
  tenantId: string;
  level: StoredTenantAccessLevel;
  reason: TenantAccessReason;
  message: string;
  /** Null: agents see `TENANT_ACCESS_STANDARD_AGENT_MESSAGE`. */
  agentMessage: string | null;
  /** Super-admins only (TA13). */
  internalNote: string | null;
  since: Date;
  setBy: string | null;
  setByEmail: string | null;
  /** Its epoch milliseconds are the view's `version` and the header's `v=`. */
  updatedAt: Date;
}

/** {@link TenantAccessState} with its dates as ISO strings: the `tenant_access.changed` IPC body's `state`. */
export interface TenantAccessWire {
  tenantId: string;
  level: StoredTenantAccessLevel;
  reason: TenantAccessReason;
  message: string;
  agentMessage: string | null;
  internalNote: string | null;
  since: string;
  setBy: string | null;
  setByEmail: string | null;
  updatedAt: string;
}

/** The super-admin acting, for the audit rows. */
export interface TenantAccessActor {
  superAdminId: string;
  email: string;
  ip: string | null;
  userAgent: string | null;
}

/** The tenant does not exist (or is deleted). The routes answer 404. */
export class TenantNotFoundError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} not found`);
    this.name = 'TenantNotFoundError';
  }
}

/** The version a state carries: the epoch milliseconds of its `updatedAt`. */
export function versionOf(s: TenantAccessState): number {
  return s.updatedAt.getTime();
}

export function stateFromRow(row: TenantAccessRow): TenantAccessState {
  return {
    tenantId: row.tenant_id,
    level: row.level,
    reason: row.reason,
    message: row.message,
    agentMessage: row.agent_message,
    internalNote: row.internal_note,
    since: row.since,
    setBy: row.set_by,
    setByEmail: row.set_by_email,
    updatedAt: row.updated_at,
  };
}

export function stateToWire(s: TenantAccessState): TenantAccessWire {
  return {
    tenantId: s.tenantId,
    level: s.level,
    reason: s.reason,
    message: s.message,
    agentMessage: s.agentMessage,
    internalNote: s.internalNote,
    since: s.since.toISOString(),
    setBy: s.setBy,
    setByEmail: s.setByEmail,
    updatedAt: s.updatedAt.toISOString(),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNullableStr = (v: unknown): v is string | null => v === null || typeof v === 'string';

function dateOf(v: unknown, field: string): Date {
  if (!isStr(v)) throw new TypeError(`tenant access wire: ${field} is not a string`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new TypeError(`tenant access wire: ${field} is not a date`);
  return d;
}

/** Read a {@link TenantAccessWire}. Throws a `TypeError` naming the field on any bad shape. */
export function stateFromWire(w: unknown): TenantAccessState {
  if (!isRecord(w)) throw new TypeError('tenant access wire: not an object');
  const { tenantId, level, reason, message, agentMessage, internalNote, setBy, setByEmail } = w;
  if (!isStr(tenantId) || tenantId === '') throw new TypeError('tenant access wire: tenantId');
  if (!isStr(level) || level === 'active' || !(TENANT_ACCESS_LEVELS as readonly string[]).includes(level)) {
    throw new TypeError('tenant access wire: level');
  }
  if (!isStr(reason) || !(TENANT_ACCESS_REASONS as readonly string[]).includes(reason)) throw new TypeError('tenant access wire: reason');
  if (!isStr(message)) throw new TypeError('tenant access wire: message');
  if (!isNullableStr(agentMessage)) throw new TypeError('tenant access wire: agentMessage');
  if (!isNullableStr(internalNote)) throw new TypeError('tenant access wire: internalNote');
  if (!isNullableStr(setBy)) throw new TypeError('tenant access wire: setBy');
  if (!isNullableStr(setByEmail)) throw new TypeError('tenant access wire: setByEmail');
  return {
    tenantId,
    level: level as StoredTenantAccessLevel,
    reason: reason as TenantAccessReason,
    message,
    agentMessage,
    internalNote,
    since: dateOf(w['since'], 'since'),
    setBy,
    setByEmail,
    updatedAt: dateOf(w['updatedAt'], 'updatedAt'),
  };
}
