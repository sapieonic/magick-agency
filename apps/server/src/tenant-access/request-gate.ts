/**
 * Tenant access, gate 1 (docs/tenant-access.md TA3–TA5, TA14): the request gate.
 *
 * Called once per tenant-scoped request, as the last step of `tenantContextMiddleware` (after
 * `request.tenantId` and the membership are set; a root hook cannot be used, since in Fastify 5
 * parent hooks run before the tenant is known). Every request it sees gets the
 * `x-tenant-access` header; a tenant on hold has every non-GET refused 423 unless its route is
 * on the allow-list (`write-allow-list.ts`, default-deny).
 *
 * The internal handler instance (`callCore`) never runs the middleware, so a request is gated
 * exactly once. Super-admin routes never run it.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import {
  TENANT_ACCESS_HEADER,
  TENANT_ACCESS_REFUSAL_MESSAGE,
  type TenantAccessLevel,
  type TenantAccessRefusalBody,
} from '@magick-agency/contracts/api/platform/tenant-access';
import { canonicalUuid } from '../utils/uuid.js';
import { peekTenantAccessService } from './index.js';
import { formatTenantAccessHeader } from './views.js';
import { TENANT_WRITE_ALLOW_LIST } from './write-allow-list.js';

const log = createChildLogger({ component: 'tenant-access-gate' });

export type TenantRequestDecision = 'allow' | 'refuse';

/** The methods that only read (TA3: every GET); HEAD and OPTIONS ride with GET. */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The gate's decision, a pure function of the level, the method and the route key. Exhaustive
 * over the levels, so a new level (`notice`, `locked`) is a compile error here until its rule
 * is decided (docs/tenant-access.md §6).
 */
export function evaluateTenantRequest(level: TenantAccessLevel, method: string, routeKey: string): TenantRequestDecision {
  switch (level) {
    case 'active':
      return 'allow';
    case 'read_only':
      if (READ_METHODS.has(method.toUpperCase())) return 'allow';
      return TENANT_WRITE_ALLOW_LIST.has(routeKey) ? 'allow' : 'refuse';
  }
}

/** `'<METHOD> <registered url pattern>'`: the allow-list's key for this request. */
export function routeKeyOf(request: FastifyRequest): string {
  return `${request.method} ${request.routeOptions.url ?? request.url}`;
}

/** The 423 body (TA5). Never the super-admin's message. */
export const TENANT_ACCESS_REFUSAL_BODY: TenantAccessRefusalBody = Object.freeze({
  error: 'Locked',
  code: 'tenant_read_only',
  message: TENANT_ACCESS_REFUSAL_MESSAGE,
});

/** Answer `reply` with the 423 refusal (the gate, and the invite claim's own check, TA17). */
export function sendTenantAccessRefusal(reply: FastifyReply): FastifyReply {
  return reply.code(423).send({ ...TENANT_ACCESS_REFUSAL_BODY });
}

/**
 * Header the reply, and refuse it when the tenant's level does not allow this route. Answers
 * whether the request may go on; on false the 423 is already sent. No service in this process
 * (a unit test that never built it): allow, with no header.
 */
export async function applyTenantAccessGate(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const svc = peekTenantAccessService();
  const raw = request.tenantId;
  if (!svc || !raw) return true;
  const routeKey = routeKeyOf(request);
  // Keyed on the canonical spelling, the one the cache holds (Postgres's own output): the
  // middleware already refuses any other, and a raw string keyed as-is would miss a held tenant's
  // entry and read it as active. One that is not a uuid at all never resolved a tenant: no write.
  const tenantId = canonicalUuid(raw);
  if (tenantId === null) {
    if (READ_METHODS.has(request.method.toUpperCase())) return true;
    log.warn({ routeKey }, 'Refused a write: the tenant id is not a uuid');
    sendTenantAccessRefusal(reply);
    return false;
  }
  const state = svc.get(tenantId);
  reply.header(TENANT_ACCESS_HEADER, formatTenantAccessHeader(state));
  if (evaluateTenantRequest(state?.level ?? 'active', request.method, routeKey) === 'allow') return true;
  log.info({ tenantId, routeKey }, 'Refused a write: the account is on hold');
  sendTenantAccessRefusal(reply);
  return false;
}
