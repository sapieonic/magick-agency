/**
 * A tenant's dialling policy, resolved (docs/security.md §1.2): the calling ceiling (SEC10), the
 * countries calls may go to (SEC14) and the highest abandonment ceiling (SEC17). The stored row
 * (`tenant_dialling_policy`, a super admin's) holds only what differs from the platform; each
 * unset column is the platform's default (`config.dialling`, and SEC-D's 10%).
 */
import {
  AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT,
} from '@magick-agency/contracts/agency';
import type { TenantDiallingPolicyRow } from '@magick-agency/db/repositories/tenant-dialling-policy.repository';
import { config } from '../config/index.js';
import type { CallingCeiling } from '../agency/calling-hours.js';
import type { AllowedCallingCodes } from './destinations.js';
import { defaultPhoneCountryCode } from '../utils/phone-normalizer.js';

export interface TenantDiallingPolicy {
  /** SEC10: no call outside these hours of the customer's day, every day. Nothing widens it. */
  callingCeiling: CallingCeiling;
  /** SEC14: the country calling codes calls may go to; `*` only from a non-production default. */
  allowedCallingCodes: AllowedCallingCodes;
  /** SEC17: the most a campaign's abandonment ceiling may be set to, and runs at. */
  maxAbandonmentCeilingPct: number;
  /** SEC16: the non-home codes already called; the first call to another is audited. */
  dialledCallingCodes: readonly string[];
}

/** The platform's defaults (`config.dialling`, SEC12), with no tenant row. */
export function platformDiallingPolicy(): TenantDiallingPolicy {
  return {
    callingCeiling: { ...config.dialling.ceiling },
    allowedCallingCodes: config.dialling.callingCodes === '*' ? '*' : [...config.dialling.callingCodes],
    maxAbandonmentCeilingPct: AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT,
    dialledCallingCodes: [],
  };
}

/** `HH:MM:SS` (Postgres' TIME as text) → `HH:MM`, or `24:00`. */
function hhmm(time: string): string {
  return time.slice(0, 5);
}

/** A stored row over the defaults: each unset column is the default's. */
export function resolveDiallingPolicy(
  row: TenantDiallingPolicyRow | null,
  defaults: TenantDiallingPolicy = platformDiallingPolicy(),
): TenantDiallingPolicy {
  if (!row) return defaults;
  return {
    callingCeiling: row.calling_ceiling_start && row.calling_ceiling_end
      ? { start: hhmm(row.calling_ceiling_start), end: hhmm(row.calling_ceiling_end) }
      : defaults.callingCeiling,
    allowedCallingCodes: row.allowed_calling_codes && row.allowed_calling_codes.length > 0
      ? [...row.allowed_calling_codes]
      : defaults.allowedCallingCodes,
    maxAbandonmentCeilingPct: typeof row.max_abandonment_ceiling_pct === 'number'
      && Number.isFinite(row.max_abandonment_ceiling_pct)
      ? row.max_abandonment_ceiling_pct
      : defaults.maxAbandonmentCeilingPct,
    dialledCallingCodes: [...row.dialled_calling_codes],
  };
}

/** The platform's home country calling code (`DEFAULT_PHONE_COUNTRY_CODE`, else 91): calls to it are never "foreign". */
export function homeCallingCode(): string {
  return defaultPhoneCountryCode();
}

// SEC18's clip is pure, in its own leaf so the pacing modules import it without the config.
export { effectiveAbandonmentLimits } from './abandonment.js';
