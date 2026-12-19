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
 *    tenant's row once (`recordDialledCode`, which answers true to exactly one caller) and keeps
 *    the set in the cached entry, so a known country costs no write.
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

  constructor(
    private readonly repo: Pick<TenantDiallingPolicyRepository, 'findByTenant' | 'recordDialledCode'> = tenantDiallingPolicyRepository,
    private readonly now: () => number = Date.now,
    private readonly defaults: () => TenantDiallingPolicy = platformDiallingPolicy,
  ) {}

  async forTenant(tenantId: string): Promise<TenantDiallingPolicy> {
    const cached = this.cache.get(tenantId);
    if (cached && this.now() - cached.readAt < DIALLING_POLICY_TTL_MS) return cached.policy;
    try {
      const row = await this.repo.findByTenant(tenantId);
      const policy = resolveDiallingPolicy(row, this.defaults());
      this.cache.set(tenantId, { policy, readAt: this.now() });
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
      if (cached) {
        this.cache.set(tenantId, {
          ...cached,
          policy: { ...cached.policy, dialledCallingCodes: [...cached.policy.dialledCallingCodes, callingCode] },
        });
      }
      return added;
    } catch (err) {
      log.warn({ err, tenantId, callingCode }, 'Could not record a tenant\'s dialled country — its first-call audit may be missed');
      return false;
    }
  }

  /** Drop a tenant's entry: the super-admin route, after it writes the row. */
  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }
}

let service: DiallingPolicyService | null = null;

/** The process's service, made on first use (the seam is registered with it at boot). */
export function getDiallingPolicyService(): DiallingPolicyService {
  service ??= new DiallingPolicyService();
  return service;
}
