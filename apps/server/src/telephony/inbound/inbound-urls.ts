/**
 * The URLs a tenant's inbound Application is given (`docs/inbound.md` §3.1, `docs/twilio.md`
 * §2.10), built in one place for every inbound carrier: the super-admin Enable and Re-point write
 * them to the carrier and store them, and the inbound webhooks verify the carrier's signature
 * against what was stored. (Plivo calls the object an Application; Twilio a TwiML App.)
 *
 *  - answer: `POST {base}/inbound-answer/:credentialId?token=…`
 *  - hangup: `POST {base}/inbound-status/:credentialId?token=…`
 *  - fallback answer: the carrier's off-deployment fallback setting as written (a static file
 *    hosted off this deployment, fetched with GET), else our own `POST {base}/inbound-fallback`.
 *
 * `base` is the carrier's own public base for its callbacks (its webhook base env setting, the
 * one the outbound dial's URLs are built on, `core/bridge/carrier-urls.ts`; the inbound registry,
 * `inbound-carriers.ts`, names it per carrier): only trailing slashes stripped, so host case, a
 * port and a path prefix are kept as written.
 *
 * What is STORED on the credential (`telephony_credentials.inbound_*_url`) is each URL WITHOUT
 * the token query: the token is held only as its hash. What the carrier is GIVEN is the stored
 * URL plus `?token=<token>` ({@link withInboundToken}; the fallback carries none). A signature is
 * verified over the stored URL plus the request's own query ({@link inboundSignedUrl}), never a
 * URL rebuilt from env, because the URL lives in the tenant's carrier account: a change to env
 * since does not move it (a Re-point does).
 */
import { normalizeWebhookBase } from '../../utils/webhook-base.js';

/** The inbound routes under a carrier's webhook namespace (the same names on every carrier). */
export const INBOUND_ROUTES = {
  answer: 'inbound-answer',
  status: 'inbound-status',
  fallback: 'inbound-fallback',
} as const;

/** The query parameter the purpose token travels in (`inbound-token.ts`). */
export const INBOUND_TOKEN_PARAM = 'token';

/** The method the carrier calls a URL with (the Application's answer method and the like). */
export type InboundMethod = 'GET' | 'POST';

/** One Application's URLs as stored (no token) and the method each is fetched with. */
export interface InboundUrls {
  answerUrl: string;
  hangupUrl: string;
  fallbackAnswerUrl: string;
  /** GET for an operator-hosted static file (the carrier's fallback setting), POST for ours. */
  fallbackMethod: InboundMethod;
}

/** `{base}/inbound-answer/:credentialId`, as stored (no token). */
export function inboundAnswerUrl(base: string, credentialId: string): string {
  return `${normalizeWebhookBase(base)}/${INBOUND_ROUTES.answer}/${credentialId}`;
}

/** `{base}/inbound-status/:credentialId`, as stored (no token). */
export function inboundStatusUrl(base: string, credentialId: string): string {
  return `${normalizeWebhookBase(base)}/${INBOUND_ROUTES.status}/${credentialId}`;
}

/** Our own fallback answer route, `{base}/inbound-fallback` (no credential, no token). */
export function inboundFallbackUrl(base: string): string {
  return `${normalizeWebhookBase(base)}/${INBOUND_ROUTES.fallback}`;
}

/**
 * The three URLs for credential `credentialId` from this server's settings for its carrier now.
 * Null when the carrier's webhook base is unset: there is no public base to give the carrier.
 */
export function inboundUrls(
  settings: { webhookBaseUrl: string; inboundFallbackAnswerUrl: string },
  credentialId: string,
): InboundUrls | null {
  const base = settings.webhookBaseUrl;
  if (!base) return null;
  const external = settings.inboundFallbackAnswerUrl;
  return {
    answerUrl: inboundAnswerUrl(base, credentialId),
    hangupUrl: inboundStatusUrl(base, credentialId),
    fallbackAnswerUrl: external || inboundFallbackUrl(base),
    fallbackMethod: external ? 'GET' : 'POST',
  };
}

/** A stored URL as the carrier is given it: with the purpose token appended. */
export function withInboundToken(storedUrl: string, token: string): string {
  return `${storedUrl}${storedUrl.includes('?') ? '&' : '?'}${INBOUND_TOKEN_PARAM}=${encodeURIComponent(token)}`;
}

/**
 * Split a URL the carrier holds into the part we store and its token: the URL without its
 * `token` parameter (the other parameters kept, in order) and the token, or null when it has
 * none. The health check compares the first with the stored URL and checks the second against
 * the stored hash. A fragment is dropped first: it is never sent nor signed (Twilio's connection
 * overrides on its App's status callback, `TWILIO_INBOUND_STATUS_OVERRIDES`), so a URL with or
 * without one is the same URL here. Null for a string that is not an absolute URL.
 */
export function splitInboundToken(withFragment: string): { stored: string; token: string | null } | null {
  const hash = withFragment.indexOf('#');
  const url = hash >= 0 ? withFragment.slice(0, hash) : withFragment;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const q = url.indexOf('?');
  if (q < 0) return { stored: url, token: null };
  const token = parsed.searchParams.get(INBOUND_TOKEN_PARAM);
  const rest = url.slice(q + 1).split('&').filter((pair) => pair !== '' && pair.split('=')[0] !== INBOUND_TOKEN_PARAM);
  return { stored: rest.length > 0 ? `${url.slice(0, q)}?${rest.join('&')}` : url.slice(0, q), token };
}

/**
 * The URL an inbound callback was signed over: the STORED URL plus the request's own query, as
 * it arrived (`requestUrl` is the path and query the route saw; only its `?…` is taken).
 */
export function inboundSignedUrl(storedUrl: string, requestUrl: string): string {
  const q = requestUrl.indexOf('?');
  return q >= 0 ? `${storedUrl}${requestUrl.slice(q)}` : storedUrl;
}
