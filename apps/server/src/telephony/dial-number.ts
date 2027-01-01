/**
 * A phone number as a dial may name it: `+` and the digits of a full international number, or null.
 * Separators are dropped; anything else (a `sip:` or `client:` target, a multi-dial delimiter,
 * letters, a leading zero) is null, so a dial can never reach anything but the one phone number it
 * names. No country code is guessed.
 */
export function dialNumber(raw: string): string | null {
  const cleaned = (raw ?? '').trim().replace(/[\s\-().]/g, '');
  const digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
}
