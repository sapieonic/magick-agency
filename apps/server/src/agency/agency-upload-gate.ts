/**
 * How many customer-file uploads may be in flight at once (docs/security.md SEC88): at most
 * {@link UPLOADS_IN_FLIGHT_PER_TENANT} for one tenant and {@link UPLOADS_IN_FLIGHT_SERVER} on the
 * server. A CSV streams to S3 with about 16 MiB in memory (`uploadStream`'s two 8 MiB parts),
 * and a workbook is held whole only while no other workbook is (the route's own check), so
 * these caps bound what uploads can hold at once; without them, many large uploads at once
 * could take the process's memory. A slot is taken before the body is read and given back
 * when the request ends, whatever the answer.
 *
 * In memory: the server is one process (single replica), and every upload's slot is given
 * back by the request that took it.
 */

/** Uploads one tenant may have in flight at once. */
export const UPLOADS_IN_FLIGHT_PER_TENANT = 2;

/** Uploads the server takes at once, across tenants. */
export const UPLOADS_IN_FLIGHT_SERVER = 6;

/** Why a slot was refused: this tenant's uploads, or the server's. */
export type UploadSlotRefusal = 'tenant_busy' | 'server_busy';

export class UploadGate {
  private readonly byTenant = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly perTenant = UPLOADS_IN_FLIGHT_PER_TENANT,
    private readonly server = UPLOADS_IN_FLIGHT_SERVER,
  ) {}

  /**
   * Take a slot for `tenantId`: a release function (call it once, when the request ends;
   * a second call does nothing), or why there is none. The tenant's cap is checked first,
   * so a tenant with its own uploads running is told that, not that the server is busy.
   */
  acquire(tenantId: string): (() => void) | UploadSlotRefusal {
    const held = this.byTenant.get(tenantId) ?? 0;
    if (held >= this.perTenant) return 'tenant_busy';
    if (this.total >= this.server) return 'server_busy';
    this.byTenant.set(tenantId, held + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const now = (this.byTenant.get(tenantId) ?? 1) - 1;
      if (now > 0) this.byTenant.set(tenantId, now);
      else this.byTenant.delete(tenantId);
    };
  }

  /** Uploads in flight (for tests). */
  get inFlight(): number {
    return this.total;
  }

  /** Tenants with an upload in flight (for tests: the map does not grow without bound). */
  get tenants(): number {
    return this.byTenant.size;
  }
}
