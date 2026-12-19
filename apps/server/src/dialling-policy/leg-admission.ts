/**
 * The bottom guard on where and when an outbound leg may go (docs/security.md SEC12, SEC16): asked
 * by `placeOutboundLeg` for EVERY outbound leg, whichever dial path placed it (the pacing tick,
 * the pooled predictive dialler, the agent's own dial, the wrap-up redial, the soft phone), before
 * any slot, row or carrier request. The paths' own checks refuse first, with their own words (the
 * pre-dial gates defer or suppress, the soft phone answers a refusal, the roster import rejects the
 * row); this is the one place every leg passes, so a path that forgets, or one added later, is held
 * all the same.
 *
 *  1. The destination (SEC14, SEC15): the built-in block, then the tenant's allowed countries.
 *  2. The calling ceiling (SEC10), in the customer's zone as the caller knows it (the contact's
 *     zone, else the campaign's, else the account's), else the platform's home zone. Only the
 *     ceiling: a campaign's or an account's window is the paths' business (it may be overridden
 *     by a supervisor, SEC13); the ceiling never is.
 *  3. A call to a new non-home country is noted (SEC16) once it is admitted; the note never
 *     refuses and is not awaited by the leg.
 */
import { isUsableTimezone } from '@magick-agency/domain/zone-clock';
import { callingWindowState } from '../agency/calling-hours.js';
import { getDiallingPolicyReader } from '../seams/dialling-policy.js';
import { checkDestination, type DestinationRefusalReason } from './destinations.js';
import { reportCeilingRefused, reportDestinationRefused, reportFirstForeignDestination } from './events.js';

/** The zone a leg's ceiling is read in when its caller names none: the platform's home (India's). */
export const PLATFORM_HOME_TIMEZONE = 'Asia/Kolkata';

export type LegAdmission =
  | { ok: true }
  | { ok: false; code: 'destination_not_allowed'; reason: DestinationRefusalReason; callingCode: string | null }
  | { ok: false; code: 'outside_calling_ceiling'; timezone: string };

export interface LegAdmissionInput {
  tenantId: string;
  accountId: string;
  destinationE164: string;
  /** The customer's zone as the dial path resolved it; absent or unusable: {@link PLATFORM_HOME_TIMEZONE}. */
  customerTimezone?: string | null;
  now?: Date;
}

/** True when `timezone` is inside `ceiling` at `now` (every day; the ceiling alone). */
export function insideCallingCeiling(ceiling: { start: string; end: string }, timezone: string, now: Date): boolean {
  return callingWindowState({ start: '00:00', end: '24:00', days: [1, 2, 3, 4, 5, 6, 7], timezone, ceiling }, now) === 'open';
}

/**
 * May this leg be placed? Rejects only when the tenant's policy cannot be read and none is
 * cached (fail closed: the bridge places nothing).
 */
export async function admitOutboundLeg(input: LegAdmissionInput): Promise<LegAdmission> {
  const reader = getDiallingPolicyReader();
  const policy = await reader.forTenant(input.tenantId);
  const where = { tenantId: input.tenantId, accountId: input.accountId, path: 'bridge' as const };

  const destination = checkDestination(input.destinationE164, policy.allowedCallingCodes);
  if (!destination.ok) {
    reportDestinationRefused(where, destination);
    return { ok: false, code: 'destination_not_allowed', reason: destination.reason, callingCode: destination.callingCode };
  }

  const timezone = isUsableTimezone(input.customerTimezone) ? input.customerTimezone!.trim() : PLATFORM_HOME_TIMEZONE;
  if (!insideCallingCeiling(policy.callingCeiling, timezone, input.now ?? new Date())) {
    reportCeilingRefused({ ...where, timezone });
    return { ok: false, code: 'outside_calling_ceiling', timezone };
  }

  const callingCode = destination.callingCode;
  void reader.noteDialledCode(input.tenantId, callingCode).then((first) => {
    if (first) reportFirstForeignDestination(where, callingCode);
  }, () => undefined);
  return { ok: true };
}
