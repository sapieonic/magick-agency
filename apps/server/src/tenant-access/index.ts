/**
 * Tenant access (docs/tenant-access.md): the process's one `TenantAccessService`. The primary
 * (or single process) and each media child build it at boot (`bootstrap/platform.ts`,
 * `cluster/media-child-main.ts`); analysis children do not.
 *
 * Other areas read it through the seam `seams/tenant-access-gate.ts` (the voice engine,
 * inbound, analysis) or `peekTenantAccessService()` (the request gate, the session payload: null
 * means allow, as in a unit test that never booted it).
 */
import { TenantAccessService, type TenantAccessServiceDeps } from './tenant-access.service.js';

export { TenantAccessService, setTenantHoldHook } from './tenant-access.service.js';
export type {
  TenantAccessListener,
  TenantAccessServiceDeps,
  TenantHoldHook,
  SetTenantAccessInput,
  SetTenantAccessResult,
} from './tenant-access.service.js';
export * from './types.js';
export * from './views.js';

let service: TenantAccessService | null = null;

/** Build the process's service; a second call answers the first one (idempotent per process). */
export function initTenantAccessService(deps: TenantAccessServiceDeps): TenantAccessService {
  if (!service) service = new TenantAccessService(deps);
  return service;
}

/** The process's service. Throws when it was never built: a wiring error, not a request's. */
export function getTenantAccessService(): TenantAccessService {
  if (!service) throw new Error('Tenant access service not initialised (initTenantAccessService)');
  return service;
}

/** The process's service, or null when none was built (unit tests): callers treat null as active. */
export function peekTenantAccessService(): TenantAccessService | null {
  return service;
}

/** Tests only: stop and forget the service. */
export function resetTenantAccessServiceForTests(): void {
  service?.stop();
  service = null;
}
