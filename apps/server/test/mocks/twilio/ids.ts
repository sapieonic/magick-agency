/** Twilio's resource ids and time format, as the mock Twilio carrier makes them. */
import { randomBytes } from 'node:crypto';

/** A 34-character Twilio SID: the two-letter prefix (`CA`, `RE`, `MZ`, `PN`, `AP`, `AC`, `TK`) and 32 lower-case hex digits. */
export function twilioSid(prefix: 'AC' | 'CA' | 'RE' | 'MZ' | 'PN' | 'AP' | 'TK'): string {
  return `${prefix}${randomBytes(16).toString('hex')}`;
}

export const SID_PATTERN = {
  AC: /^AC[0-9a-f]{32}$/,
  CA: /^CA[0-9a-f]{32}$/,
  RE: /^RE[0-9a-f]{32}$/,
  MZ: /^MZ[0-9a-f]{32}$/,
  PN: /^PN[0-9a-f]{32}$/,
  AP: /^AP[0-9a-f]{32}$/,
  TK: /^TK[0-9a-f]{32}$/,
} as const;

/** RFC 2822 in UTC, as Twilio writes `date_created`, `start_time` and a callback's `Timestamp`. */
export function rfc2822(ms: number = Date.now()): string {
  return new Date(ms).toUTCString().replace(/GMT$/, '+0000');
}

export const TWILIO_API_VERSION = '2010-04-01';
