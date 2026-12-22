/** Which seats a lookup answers with: the paused ones too (docs/mobile-number-sign-in.md MN12), or active only. */
export interface SeatLookupOptions { includePaused?: boolean }

/** A paused seat: `inactive` alone is also what deleting a tenant leaves. */
export const pausedSql = (alias = ''): string => `(${alias}status = 'inactive' AND ${alias}paused_at IS NOT NULL)`;

/** Seats that count for a lookup with {@link SeatLookupOptions}. */
export function seatStatusSql(options: SeatLookupOptions, alias = ''): string {
  return options.includePaused ? `(${alias}status = 'active' OR ${pausedSql(alias)})` : `${alias}status = 'active'`;
}
