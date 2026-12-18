/**
 * A number as its digits, the way the carriers dial it (VoiceLink and Plivo both strip all but
 * the digits, `voicelink.adapter.ts`, `plivoNumber`; Twilio strips spaces, dashes, brackets and
 * dots and sends `+` and the digits, `twilioNumber`) and the inbound code matches it (0030):
 * every caller-ID judgement matches a stored number to the inventory by its digits, so a
 * formatting variant of a number ("919876543210", "+91 98765 43210") is judged as the number
 * it dials (AN15). `phone_numbers` is small (the inventory), and the dial reads through
 * `campaign-dialability.ts`'s cache.
 */
export const digitsSql = (expr: string): string => `regexp_replace(${expr}, '[^0-9]', '', 'g')`;

/**
 * `stored` and `given` name the same number: their digits are equal and `given` has some (an
 * empty or digit-less entry matches nothing). The join every digit match (AN15) uses.
 */
export const digitsMatchSql = (stored: string, given: string): string =>
  `${digitsSql(stored)} = ${digitsSql(given)} AND ${digitsSql(given)} <> ''`;
