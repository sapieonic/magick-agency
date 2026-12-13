/**
 * Tenant access (docs/tenant-access.md): the gate set through its seam with only `held` on hold,
 * answering as the service does for a held tenant (no outbound, no inbound, no background work).
 * The caller resets it (`resetTenantAccessGate`) after each case.
 */
import { setTenantAccessGate } from '../../src/seams/tenant-access-gate.js';

export function holdTenants(...held: string[]): void {
  setTenantAccessGate({
    refusesOutbound: (t) => held.includes(t),
    refusesInbound: (t) => held.includes(t),
    allowsBackground: (t) => !held.includes(t),
  });
}
