/**
 * The process's reader of tenants' dialling policies (docs/security.md SEC12), registered on the
 * seam (`seams/dialling-policy.ts`) at boot.
 *
 *  - **Cached per tenant for {@link DIALLING_POLICY_TTL_MS}**: every dial asks (the pacing tick
 *    once per campaign per tick, the bridge once per leg), and the row changes only when a super
 *    admin saves it. The process serving the super-admin API drops its entry at once
 *    ({@link DiallingPolicyService.invalidate}); every other process (media workers) sees the
 *    change within the TTL.
 *  - **Fails closed**: a read that fails answers the last policy read for the tenant, however old
 *    (a policy a super admin set is still the policy), else rejects, and the caller places no
 *    call. Never the platform's default in its place: a tenant a super admin narrowed would be
 *    widened by a database blip.
 *  - **The first call to a new country** (SEC16): {@link noteDialledCode} writes the code to the
 *    tenant's row once (`recordDialledCode`, which answers true to exactly one caller) and adds it
 *    to the entry cached when the write returns, so a known country costs no write.
 *  - **An invalidation is never undone by work already in flight** (SEC12): each tenant has a
 *    generation that {@link DiallingPolicyService.invalidate} bumps. A read that started before
 *    the bump answers its caller but is not cached; a country write that returns after it adds its
 *    code to whatever entry is cached then, and puts back none that was dropped. Without this, a
 *    super admin's save could be overwritten in the cache by the policy it replaced, for up to the
 *    TTL (a country just allowed refused, a ceiling just narrowed still dialled).
 */
import { createChildLogger } from '@magick-agency/observability';
import {
  tenantDiallingPolicyRepository,
  type TenantDiallingPolicyRepository,
} from '@magick-agency/db/repositories/tenant-dialling-policy.repository';
import type { DiallingPolicyReader } from '../seams/dialling-policy.js';
import { homeCallingCode, platformDiallingPolicy, resolveDiallingPolicy, type TenantDiallingPolicy } from './policy.js';

const log = createChildLogger({ component: 'dialling-policy' });

/** How long a tenant's policy is used before it is read again. */
export const DIALLING_POLICY_TTL_MS = 30_000;

interface Entry {
  policy: TenantDiallingPolicy;
  readAt: number;
}

export class DiallingPolicyService implements DiallingPolicyReader {
  private readonly cache = new Map<string, Entry>();
  /** Bumped by {@link invalidate}: a read that started under an older one is not cached. */
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly repo: Pick<TenantDiallingPolicyRepository, 'findByTenant' | 'recordDialledCode'> = tenantDiallingPolicyRepository,
    private readonly now: () => number = Date.now,
    private readonly defaults: () => TenantDiallingPolicy = platformDiallingPolicy,
  ) {}

  async forTenant(tenantId: string): Promise<TenantDiallingPolicy> {
    const cached = this.cache.get(tenantId);
    if (cached && this.now() - cached.readAt < DIALLING_POLICY_TTL_MS) return cached.policy;
    const generation = this.generationOf(tenantId);
    try {
      const row = await this.repo.findByTenant(tenantId);
      const policy = resolveDiallingPolicy(row, this.defaults());
      // Invalidated while it read: the row may be the one just replaced. Answer it, keep nothing.
      if (this.generationOf(tenantId) === generation) this.cache.set(tenantId, { policy, readAt: this.now() });
      return policy;
    } catch (err) {
      if (cached) {
        log.warn({ err, tenantId }, 'Dialling policy read failed — using the last one read for the tenant');
        return cached.policy;
      }
      throw err;
    }
  }

  async noteDialledCode(tenantId: string, callingCode: string): Promise<boolean> {
    if (callingCode === homeCallingCode()) return false;
    const cached = this.cache.get(tenantId);
    if (cached?.policy.dialledCallingCodes.includes(callingCode)) return false;
    try {
      const added = await this.repo.recordDialledCode(tenantId, callingCode);
      // The entry cached NOW, not the one read before the write: a policy refreshed during the
      // await is kept, and one invalidated is not put back.
      const current = this.cache.get(tenantId);
      if (current && !current.policy.dialledCallingCodes.includes(callingCode)) {
        this.cache.set(tenantId, {
          ...current,
          policy: { ...current.policy, dialledCallingCodes: [...current.policy.dialledCallingCodes, callingCode] },
        });
      }
      return added;
    } catch (err) {
      log.warn({ err, tenantId, callingCode }, 'Could not record a tenant\'s dialled country — its first-call audit may be missed');
      return false;
    }
  }

  /**
   * Drop a tenant's entry: the super-admin route, after it writes the row. A read or a country
   * write already in flight for the tenant cannot bring the dropped policy back (module note).
   */
  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
    this.generations.set(tenantId, this.generationOf(tenantId) + 1);
  }

  private generationOf(tenantId: string): number {
    return this.generations.get(tenantId) ?? 0;
  }
}

let service: DiallingPolicyService | null = null;

/** The process's service, made on first use (the seam is registered with it at boot). */
export function getDiallingPolicyService(): DiallingPolicyService {
  service ??= new DiallingPolicyService();
  return service;
}
