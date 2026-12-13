/**
 * Tenant access (docs/tenant-access.md TA13, TA14): what each audience is shown, the header, and
 * the session's `access` map. Pure functions.
 */
import {
  TENANT_ACCESS_STANDARD_AGENT_MESSAGE,
  type TenantAccessAudience,
  type TenantAccessView,
} from '@magick-agency/contracts/api/platform/tenant-access';
import type { SuperAdminTenantAccess } from '@magick-agency/contracts/api/platform/super-admin';
import { versionOf, type TenantAccessState } from './types.js';

/**
 * What each audience is shown of the hold's text (TA13): an agent the agent message or the
 * standard line, never the reason; every other role the super-admin's message and the reason.
 * Neither the internal note. A `Record` over the audiences, so a new one is a compile error here.
 */
const SHOWN: Readonly<Record<TenantAccessAudience, (s: TenantAccessState) => Pick<TenantAccessView, 'message' | 'reason'>>> = {
  agent: (s) => ({ message: s.agentMessage ?? TENANT_ACCESS_STANDARD_AGENT_MESSAGE, reason: null }),
  staff: (s) => ({ message: s.message, reason: s.reason }),
};

export function viewFor(s: TenantAccessState, audience: TenantAccessAudience): TenantAccessView {
  return { level: s.level, since: s.since.toISOString(), ...SHOWN[audience](s), audience, version: versionOf(s) };
}

/** What an agent sees (TA13): the station and the socket's frame. */
export function agentView(s: TenantAccessState): TenantAccessView {
  return viewFor(s, 'agent');
}

/** The fields of a membership the audience is read from. */
export interface AudienceMembership {
  tenant_id: string;
  role: string;
  /** Absent on a row the caller already filtered to active ones. */
  status?: string;
}

/**
 * `staff` when any active membership of the user in this tenant has a role other than `agent`
 * (TA13); `agent` otherwise, a user with no membership there included.
 */
export function audienceFor(memberships: readonly AudienceMembership[], tenantId: string): TenantAccessAudience {
  const staff = memberships.some((m) => m.tenant_id === tenantId && (m.status ?? 'active') === 'active' && m.role !== 'agent');
  return staff ? 'staff' : 'agent';
}

/**
 * The `x-tenant-access` header (TA14): `active`, or `read_only; v=<version>`. Exhaustive over the
 * stored levels, so a new level is a compile error here until its header is decided.
 */
export function formatTenantAccessHeader(s: TenantAccessState | null): string {
  if (s === null) return 'active';
  switch (s.level) {
    case 'read_only': return `read_only; v=${versionOf(s)}`;
  }
}

/** What `accessMapFor` reads of the service: the cached state of a tenant. */
export interface TenantAccessReader {
  get(tenantId: string): TenantAccessState | null;
}

/**
 * The session's `access` (TA14): a view for every tenant of the memberships whose account is on
 * hold, keyed by tenant id, each in the user's audience there. `{}` when all are active, or when
 * no service is running (`reader` null: tests, an unwired process).
 */
export function accessMapFor(
  memberships: readonly AudienceMembership[],
  reader: TenantAccessReader | null,
): Record<string, TenantAccessView> {
  const out: Record<string, TenantAccessView> = {};
  if (!reader) return out;
  for (const m of memberships) {
    if ((m.status ?? 'active') !== 'active' || out[m.tenant_id]) continue;
    const state = reader.get(m.tenant_id);
    if (state) out[m.tenant_id] = viewFor(state, audienceFor(memberships, m.tenant_id));
  }
  return out;
}

/** The super-admin's whole view of a tenant's access (`SuperAdminTenantAccess`), internal note included. */
export function superAdminAccessOf(tenantId: string, s: TenantAccessState | null): SuperAdminTenantAccess {
  if (!s) {
    return {
      tenant_id: tenantId, level: 'active', reason: null, message: null, agent_message: null,
      internal_note: null, since: null, set_by: null, updated_at: null,
    };
  }
  return {
    tenant_id: tenantId,
    level: s.level,
    reason: s.reason,
    message: s.message,
    agent_message: s.agentMessage,
    internal_note: s.internalNote,
    since: s.since.toISOString(),
    set_by: s.setBy && s.setByEmail ? { id: s.setBy, email: s.setByEmail } : null,
    updated_at: s.updatedAt.toISOString(),
  };
}
