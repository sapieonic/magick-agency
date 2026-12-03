// Twilio's callback signature (docs/twilio.md §2.7, TW9): every callback carries
// `X-Twilio-Signature`, base64(HMAC-SHA1(auth_token, url + params)), where `url` is the full URL
// Twilio was given, query included, and `params` is every POST parameter sorted by name, each
// name followed by its value with nothing between.
//
// The URL: Twilio signs a voice callback over https with any explicit port and any
// `user:password@` dropped (the mock carrier's author checked this). The URL we check against is
// rebuilt from env (`carrierCallbackUrl`), never from the request. Twilio's own validators accept
// the URL with the port dropped and with the default port added; this does the same, so a base
// written either way verifies. Nothing else is normalised: scheme, host case, path and query are
// signed as written.
//
// The compare is constant-time, against every token given (the current one and those still in
// the rotation grace), with no early exit.
import { createHmac, timingSafeEqual } from 'node:crypto';

/** The header, lower-case (Fastify lower-cases incoming headers). Equal to `TWILIO_SIGNATURE_HEADERS` in `cluster/ipc-protocol.ts`. */
export const TWILIO_SIGNATURE_HEADER = 'x-twilio-signature';

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The string Twilio feeds to HMAC-SHA1 for a POST of `params` to `url` (`url` used as given). */
export function twilioSignedString(url: string, params: Record<string, string>): string {
  let out = url;
  for (const name of Object.keys(params).sort(byCodeUnit)) out += `${name}${params[name] ?? ''}`;
  return out;
}

/** base64(HMAC-SHA1(authToken, url + sorted params)), over `url` exactly as given. */
export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  return createHmac('sha1', authToken).update(twilioSignedString(url, params), 'utf8').digest('base64');
}

/**
 * The forms of `url` Twilio may have signed: as written, with any user info and (for https) any
 * explicit port dropped, and with the default port added. Done on the string, not with `URL`,
 * which would lower-case the host and re-encode the path. Null when `url` is not absolute.
 */
export function twilioSigningUrls(url: string): string[] | null {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/.exec(url);
  if (!m) return null;
  const scheme = m[1]!;
  let authority = m[2]!;
  const rest = m[3]!;
  if (authority === '') return null;
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  const https = /^https:/i.test(scheme);
  const portless = authority.replace(/:\d*$/, '');
  const forms = new Set<string>([url, `${scheme}${authority}${rest}`]);
  if (https) {
    forms.add(`${scheme}${portless}${rest}`);
    forms.add(`${scheme}${portless}:443${rest}`);
  }
  return [...forms];
}

/** Constant-time string comparison (length is not secret: every signature is 28 chars). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** A header value by name, ignoring case. */
function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

/**
 * Whether a callback's `X-Twilio-Signature` matches any of `authTokens` (the current token, then
 * those still inside the rotation grace) over one of the URL's signing forms
 * ({@link twilioSigningUrls}). A missing header, no usable token, or a URL that is not absolute is
 * a mismatch. Only POST is signed this way here: Twilio's callbacks to us are all POSTs.
 */
export function verifyTwilioSignature(
  authTokens: readonly string[],
  req: { method: 'GET' | 'POST'; url: string; params: Record<string, string>; headers: Record<string, string | undefined> },
): boolean {
  if (req.method !== 'POST') return false;
  const offered = headerValue(req.headers, TWILIO_SIGNATURE_HEADER)?.trim();
  if (!offered) return false;
  const urls = twilioSigningUrls(req.url);
  if (!urls) return false;
  let matched = false;
  for (const token of authTokens) {
    if (!token) continue;
    for (const url of urls) {
      // No early exit: every candidate is compared, whichever matches.
      if (safeEqual(offered, computeTwilioSignature(token, url, req.params))) matched = true;
    }
  }
  return matched;
}
