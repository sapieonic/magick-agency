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
import { AGENCY_ABANDONMENT_CEILING_MIN_PCT, AGENCY_PLATFORM_CALLING_CEILING } from '@magick-agency/contracts/agency';
import { createChildLogger } from '@magick-agency/observability';
import { diallingAbandonmentMaxUnreadTotal } from '@magick-agency/observability/metrics/platform';
import { platformDiallingPolicy, type TenantDiallingPolicy } from '../dialling-policy/policy.js';

const log = createChildLogger({ component: 'dialling-policy' });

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

/** Who asks {@link maxAbandonmentPctFailClosed}: the metric's `site` label. */
export type AbandonmentMaximumSite = 'guardrail' | 'pacing_brake' | 'template_fill_in';

/** How often the warning is logged per tenant and site while the read keeps failing. */
const UNREAD_MAX_LOG_MS = 60_000;
const unreadMaxLogged = new Map<string, number>();

/**
 * SEC18: the tenant's highest pause limit for a reading that must not fail (the guardrail, the
 * predictive brake, New campaign's fill-in). Fails closed: the reader already answers the last
 * policy read for the tenant when a read fails (however old); only when nothing was ever cached
 * does this answer the lowest supported limit, {@link AGENCY_ABANDONMENT_CEILING_MIN_PCT} (0.5%),
 * never the platform's 10%, which is higher than a maximum a super admin may have set. Counted on
 * `dialling_abandonment_max_unread_total{site}` every time, logged once a minute per tenant and
 * site. Never throws.
 */
export async function maxAbandonmentPctFailClosed(tenantId: string, site: AbandonmentMaximumSite): Promise<number> {
  try {
    return (await reader.forTenant(tenantId)).maxAbandonmentCeilingPct;
  } catch (err) {
    diallingAbandonmentMaxUnreadTotal.inc({ site });
    const key = `${tenantId}:${site}`;
    const now = Date.now();
    const last = unreadMaxLogged.get(key);
    if (last === undefined || now - last >= UNREAD_MAX_LOG_MS) {
      unreadMaxLogged.set(key, now);
      log.warn(
        { err, tenantId, site, heldToPct: AGENCY_ABANDONMENT_CEILING_MIN_PCT },
        'Could not read the tenant\'s highest pause limit and none is cached — holding its campaigns to the lowest limit',
      );
    }
    return AGENCY_ABANDONMENT_CEILING_MIN_PCT;
  }
}

/** Tests only: restore the platform-defaults reader. */
export function resetDiallingPolicyReader(): void {
  reader = PLATFORM_DEFAULTS;
  unreadMaxLogged.clear();
}

/**
 * The bridge's question (`placeOutboundLeg`): may this leg go, to this number, now? The voice
 * engine imports it from here, not from `dialling-policy/` (B11). See `leg-admission.ts`.
 */
export { admitOutboundLeg, type LegAdmission, type LegAdmissionInput } from '../dialling-policy/leg-admission.js';
