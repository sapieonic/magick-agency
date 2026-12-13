/**
 * SEAM: voice engine / inbound router / background work → tenant access (decision B11: seams
 * are fixed files; docs/tenant-access.md TA6, TA9, TA10).
 *
 * The bridge, the inbound router and the background workers do not import `tenant-access/`; they
 * ask this gate whether a tenant's account is on hold. `bootstrap/platform.ts` (and the media
 * child's boot) registers the process's `TenantAccessService` with `setTenantAccessGate` before
 * any call can start. Until then the default allows everything, the same behaviour as a tenant
 * with no hold.
 *
 * Every method is a synchronous in-memory read: safe on the bridge's hot path.
 */

export interface TenantAccessGate {
  /** TA6: true when no new outbound call may start for the tenant. */
  refusesOutbound(tenantId: string): boolean;
  /** TA9: true when an inbound call to the tenant is answered with the closed message. */
  refusesInbound(tenantId: string): boolean;
  /** TA10: true when background work (automations, report periods, summaries) may run. */
  allowsBackground(tenantId: string): boolean;
}

const ALLOW_ALL: TenantAccessGate = {
  refusesOutbound: () => false,
  refusesInbound: () => false,
  allowsBackground: () => true,
};

let gate: TenantAccessGate = ALLOW_ALL;

export function setTenantAccessGate(next: TenantAccessGate): void {
  gate = next;
}

export function getTenantAccessGate(): TenantAccessGate {
  return gate;
}

/** Tests only: restore the allow-everything default. */
export function resetTenantAccessGate(): void {
  gate = ALLOW_ALL;
}
