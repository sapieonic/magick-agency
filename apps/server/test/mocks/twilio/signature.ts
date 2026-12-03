/**
 * Twilio's webhook signature, as the mock carrier SIGNS its callbacks: written from Twilio's
 * public description of the algorithm (docs/twilio.md §2.7, "Webhooks security" on Twilio's
 * site), deliberately not from `src/telephony/twilio/twilio-signature.ts`, so an end-to-end
 * test that passes is not the server agreeing with itself.
 *
 *   1. the full URL Twilio was given, query string included, as written;
 *   2. every POST parameter, sorted by name, each name followed by its value with nothing
 *      between (a repeated name: each of its values, sorted, as Twilio's helpers do);
 *   3. base64(HMAC-SHA1(auth_token, 1 + 2)), sent as `X-Twilio-Signature`.
 *
 * Two of Twilio's documented URL rules are applied to step 1: on a voice callback over HTTPS
 * an explicit port is dropped before signing, and any user:password in the URL is dropped.
 * Nothing else is normalised: the scheme, host case, path and query are signed as written.
 */
import { createHmac } from 'node:crypto';

export const TWILIO_SIGNATURE_HEADER = 'X-Twilio-Signature';

export type TwilioParams = Record<string, string | readonly string[]>;

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The URL as Twilio signs it: an https URL loses an explicit port and any credentials. Done on
 * the string, not with `URL`, which would lower-case the host and re-encode the path.
 */
export function twilioSigningUrl(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(url);
  if (!m) return url;
  const scheme = m[1]!;
  let authority = m[2]!;
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  if (/^https:/i.test(scheme)) authority = authority.replace(/:\d+$/, '');
  return `${scheme}${authority}${m[3]!}`;
}

/** The exact string Twilio feeds to HMAC-SHA1. */
export function twilioSignedString(url: string, params: TwilioParams): string {
  let out = twilioSigningUrl(url);
  for (const name of Object.keys(params).sort(byCodeUnits)) {
    const value = params[name]!;
    const values = typeof value === 'string' ? [value] : [...value].sort(byCodeUnits);
    for (const v of values) out += `${name}${v}`;
  }
  return out;
}

/** `X-Twilio-Signature` for a POST of `params` to `url`, keyed by the account's Auth Token. */
export function signTwilioRequest(authToken: string, url: string, params: TwilioParams): string {
  return createHmac('sha1', authToken).update(twilioSignedString(url, params), 'utf8').digest('base64');
}
