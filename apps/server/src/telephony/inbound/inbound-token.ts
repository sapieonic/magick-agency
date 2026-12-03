/**
 * The inbound webhooks' purpose token (`docs/inbound.md` §3.1): one per credential with inbound
 * enabled, carried as `?token=` on the answer and hangup URLs handed to the tenant's inbound
 * Application on its carrier account (Plivo's Application, Twilio's TwiML App). It binds a request
 * to the credential's inbound purpose before the carrier's signature is checked (PL9's two checks:
 * the token in the URL AND the signature). The same for every inbound carrier.
 *
 * Unlike the per-call tokens (`core/bridge/ws-tokens.ts`, Redis, the call's life), this one lives
 * as long as the Application's URLs do, so it is stored durably, and only as its hash
 * (`telephony_credentials.inbound_token_hash`): the membership invite rule, a database dump holds
 * nothing replayable. The raw token exists only in the URLs given to the carrier; it is never
 * logged, audited or returned by an API. Verification hashes the presented token and compares
 * hashes in SQL (`TelephonyCredentialRepository.inboundTokenMatches`).
 */
import { createHash, randomBytes } from 'node:crypto';

/**
 * How long a token a Re-point replaced is still accepted: calls answered before the Re-point
 * post their hangup with it, and a call can last hours. The credential secret's rotation grace.
 */
export const INBOUND_TOKEN_REPOINT_GRACE_SECONDS = 24 * 60 * 60;

/** 32 random bytes, base64url (43 characters): URL-safe with no escaping, 256 bits. */
const TOKEN_BYTES = 32;

/** sha256(token) as lower-case hex: the only form stored (`ck_telephony_credentials_inbound` holds it to 64 hex). */
export function hashInboundToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * The purpose token a callback's query carries, or undefined when it carries none or not ONE
 * string: Fastify parses a repeated key (`?token=a&token=b`) as an array, which is refused as a
 * missing token (before any read), never hashed (an array would throw and read as a fault).
 */
export function inboundQueryToken(query: unknown): string | undefined {
  if (!query || typeof query !== 'object') return undefined;
  const token = (query as Record<string, unknown>)['token'];
  return typeof token === 'string' ? token : undefined;
}

/** A fresh token and its hash: the token goes into the Application's URLs, the hash into the credential row. */
export function mintInboundToken(): { token: string; tokenHash: string } {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashInboundToken(token) };
}
