import type { MembershipRecord } from '../models/membership.model.js';

/** Which seats a lookup answers with: the paused ones too (docs/mobile-number-sign-in.md MN12), or active only. */
export interface SeatLookupOptions { includePaused?: boolean }

/** A paused seat: `inactive` alone is also what deleting a tenant leaves. */
export const pausedSql = (alias = ''): string => `(${alias}status = 'inactive' AND ${alias}paused_at IS NOT NULL)`;

/** {@link pausedSql} for a row already read. */
export const isPausedSeat = (seat: Pick<MembershipRecord, 'status' | 'paused_at'>): boolean =>
  seat.status === 'inactive' && seat.paused_at != null;

/**
 * What turning a seat back on sets (MN13): a pause clock of its own, and no invitation it hangs on,
 * whose end unanswered would give the number away (MN14).
 */
export const TURN_SEAT_ON_SQL = `status = 'active', paused_at = NULL, resumed_at = now(), phone_invite_id = NULL`;

/** Seats that count for a lookup with {@link SeatLookupOptions}. */
export function seatStatusSql(options: SeatLookupOptions, alias = ''): string {
  return options.includePaused ? `(${alias}status = 'active' OR ${pausedSql(alias)})` : `${alias}status = 'active'`;
}
