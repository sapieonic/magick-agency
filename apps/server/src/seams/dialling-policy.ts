/**
 * SEAM: the dial paths (agency) and the bridge's outbound leg (voice) → the tenant's dialling
 * policy (platform; docs/security.md §1.2, SEC10–SEC19; decision B11: seams are fixed files).
 *
 * The pacing engine, the soft phone, the agent's own dials, the wrap-up redial, roster ingest and
 * `placeOutboundLeg` do not import `dialling-policy/`'s service; they ask this reader for a
 * tenant's policy. `bootstrap/platform.ts` (and the media child's boot) registers the process's
 * `DiallingPolicyService` with {@link setDiallingPolicyReader} before any call can start.
 *
 * Until then the default answers the PLATFORM's policy for every tenant (`config.dialling`: in
 * production 8 AM–7 PM and the home country only, SEC12, SEC14), never "allow everything": an
 * unwired process is held to the platform's ceiling and countries, not to nothing. It never
 * reads the database, so a unit test of a dial path sees the defaults without a pool.
 */
import { AGENCY_PLATFORM_CALLING_CEILING } from '@magick-agency/contracts/agency';
import { platformDiallingPolicy, type TenantDiallingPolicy } from '../dialling-policy/policy.js';

export interface DiallingPolicyReader {
  /**
   * The tenant's policy, resolved over the platform's defaults. Rejects only when it cannot be
   * read and nothing is cached for the tenant: the caller then places no call (fail closed).
   */
  forTenant(tenantId: string): Promise<TenantDiallingPolicy>;
  /**
   * SEC16: a call to `callingCode` is being placed for the tenant. Resolves true when it is the
   * tenant's first to that non-home code (the caller audits it); false otherwise, and false on a
   * failed write (logged; never refuses the call).
   */
  noteDialledCode(tenantId: string, callingCode: string): Promise<boolean>;
}

const PLATFORM_DEFAULTS: DiallingPolicyReader = {
  // Async, so a config that cannot be read rejects rather than throwing at the call.
  forTenant: async () => platformDiallingPolicy(),
  noteDialledCode: () => Promise.resolve(false),
};

let reader: DiallingPolicyReader = PLATFORM_DEFAULTS;

export function setDiallingPolicyReader(next: DiallingPolicyReader): void {
  reader = next;
}

export function getDiallingPolicyReader(): DiallingPolicyReader {
  return reader;
}

/**
 * The tenant's calling ceiling for a reading that schedules or shows a time and never dials
 * (a callback's dial time, a queue's state, the stats strip): 8 AM–7 PM (SEC-B's own ceiling,
 * not the configured default, which is a read too) when the policy cannot be read, so such a
 * reading degrades rather than fails. A dial path never uses this: it reads
 * {@link DiallingPolicyReader.forTenant} and fails closed (SEC12).
 */
export async function callingCeilingForDisplay(tenantId: string): Promise<TenantDiallingPolicy['callingCeiling']> {
  try {
    return (await reader.forTenant(tenantId)).callingCeiling;
  } catch {
    return { ...AGENCY_PLATFORM_CALLING_CEILING };
  }
}

/** Tests only: restore the platform-defaults reader. */
export function resetDiallingPolicyReader(): void {
  reader = PLATFORM_DEFAULTS;
}

/**
 * The bridge's question (`placeOutboundLeg`): may this leg go, to this number, now? The voice
 * engine imports it from here, not from `dialling-policy/` (B11). See `leg-admission.ts`.
 */
export { admitOutboundLeg, type LegAdmission, type LegAdmissionInput } from '../dialling-policy/leg-admission.js';
