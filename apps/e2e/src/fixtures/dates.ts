/** Calendar days in the time zone the seeded campaigns and accounts use. */
export const ZONE = 'Asia/Kolkata';

/** `YYYY-MM-DD` in {@link ZONE}, `days` from today. */
export function day(days = 0): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date(Date.now() + days * 86_400_000));
}
