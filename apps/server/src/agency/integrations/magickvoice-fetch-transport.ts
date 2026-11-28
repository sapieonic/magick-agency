/*
 * THE adapter that talks to MagickVoice (docs/integrations.md §3, MV15, MV16). The only file in
 * the server that sends a request to MagickVoice's public v1 API; everything else reaches it
 * through the `IntegrationTransport` port (`integration-transport.ts`).
 *
 * Phase 1: `me(key)` is `GET {baseUrl}/integrations/v1/me` over the global `fetch`, with the key
 * as a bearer token, one try, no retries (the caller decides), aborted after `timeoutMs` (the
 * body read included), the body read as a stream and cut at {@link MAX_BODY_BYTES}. Every failure
 * is an `IntegrationTransportError` with a code from the port's closed list, as the SDK raises it:
 *
 *  - a v1 error envelope `{ error: { code, message, request_id } }` with a known code: that code,
 *    retryable for `rate_limited`, `internal_error` and `service_unavailable`;
 *  - an envelope whose code is not on the list: `unexpected_response`, retryable iff the status
 *    is 429 or 5xx. (The SDK keeps the raw code on its `APIError` and classes it by status; the
 *    port's closed list has no room for a raw code, so the swap maps that case to
 *    `unexpected_response` with the same `retryable`.)
 *  - a body that is not an envelope, a 200 that is not a `/me` body, or a body over the cap:
 *    `unexpected_response`, retryable iff the status is 429 or 5xx;
 *  - a redirect (any 3xx; redirects are never followed): `unexpected_response`, not retryable;
 *  - no response (DNS, refused, reset): `connection_error`, retryable;
 *  - no answer within `timeoutMs`: `timeout`, retryable.
 *
 * `Retry-After` (whole seconds) is read on 429 and 503 only, the two statuses that send it.
 *
 * `send` is not built in phase 1: it throws `invalid_request` (not retryable), and phase 1 sends
 * only through the fake (`fake-integration-transport.ts`).
 *
 * Phase 2 swaps in `@magickvoice/sdk` by changing only this file: the SDK's error classes carry
 * the same codes, so `createMagickVoiceFetchTransport` keeps its signature and no caller changes.
 *
 * The key is never logged and never put in an error message: errors carry MagickVoice's message,
 * its request id and the status.
 */
import { z } from 'zod';
import {
  MAGICKVOICE_API_ERROR_CODES,
  IntegrationTransportError,
  type IntegrationIdentity,
  type IntegrationSendRequest,
  type IntegrationSendResult,
  type IntegrationTransport,
  type MagickVoiceApiErrorCode,
} from './integration-transport.js';

export interface MagickVoiceFetchTransportOptions {
  /** `https://api.magickvoice.com`, no trailing slash needed. */
  baseUrl: string;
  /** The whole call, body read included. */
  timeoutMs: number;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** The most of a response body the adapter reads: a `/me` body is well under 4 KiB. */
export const MAX_BODY_BYTES = 64 * 1024;

/** API codes a retry may cure. Every other API code is final. */
const RETRYABLE_API_CODES = new Set<MagickVoiceApiErrorCode>(['rate_limited', 'internal_error', 'service_unavailable']);
const API_CODES = new Set<string>(MAGICKVOICE_API_ERROR_CODES);

const envelopeSchema = z.object({
  error: z.object({
    code: z.string().max(128),
    message: z.string().max(2000),
    request_id: z.string().max(200).nullish(),
  }),
});

const id = z.string().min(1).max(128);
const name = z.string().max(200);
const meSchema = z.object({
  integration: z.object({ id, name }),
  key: z.object({ id, prefix: z.string().max(64) }),
  scopes: z.array(z.string().max(128)).max(32),
  account: z.object({ id, name }),
  tenant: z.object({ id, name }),
  capabilities: z.record(z.string().max(128), z.boolean()).refine((c) => Object.keys(c).length <= 200, 'too many capabilities'),
});

const statusRetryable = (status: number): boolean => status >= 500 || status === 429;

/** `Retry-After` as whole seconds, on 429 and 503 only; an HTTP date or anything else is ignored. */
function retryAfterSeconds(status: number, header: string | null): number | null {
  if (status !== 429 && status !== 503) return null;
  if (header === null || !/^\d+$/.test(header.trim())) return null;
  return Number(header.trim());
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

class BodyTooLarge extends Error {}

/** The body as text, read as a stream and refused past {@link MAX_BODY_BYTES}. */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function unexpected(status: number, headers: Headers, requestId: string | null, why: string, retryable = statusRetryable(status)): IntegrationTransportError {
  return new IntegrationTransportError({
    code: 'unexpected_response',
    message: `MagickVoice answered ${status} with ${why}`,
    status,
    requestId,
    retryable,
    retryAfterSeconds: retryAfterSeconds(status, headers.get('retry-after')),
  });
}

/** The error for a response that is not a success. */
function errorFromResponse(status: number, body: unknown, headers: Headers): IntegrationTransportError {
  const headerRequestId = headers.get('x-request-id');
  const envelope = envelopeSchema.safeParse(body);
  if (envelope.success && API_CODES.has(envelope.data.error.code)) {
    const code = envelope.data.error.code as MagickVoiceApiErrorCode;
    return new IntegrationTransportError({
      code,
      message: envelope.data.error.message,
      status,
      requestId: envelope.data.error.request_id ?? headerRequestId,
      retryable: RETRYABLE_API_CODES.has(code),
      retryAfterSeconds: retryAfterSeconds(status, headers.get('retry-after')),
    });
  }
  return envelope.success
    ? unexpected(status, headers, envelope.data.error.request_id ?? headerRequestId, 'an error code its v1 API does not list')
    : unexpected(status, headers, headerRequestId, 'a body that is not its v1 API\'s');
}

export function createMagickVoiceFetchTransport(options: MagickVoiceFetchTransportOptions): IntegrationTransport {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;

  async function me(apiKey: string): Promise<IntegrationIdentity> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    let response: Response | null = null;
    try {
      let text: string;
      try {
        response = await doFetch(`${baseUrl}/integrations/v1/me`, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          signal: controller.signal,
          // Never followed: the key must not be sent on to another host.
          redirect: 'manual',
        });
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => {});
          throw unexpected(response.status, response.headers, response.headers.get('x-request-id'), 'a redirect', false);
        }
        text = await readCapped(response);
      } catch (err) {
        if (err instanceof IntegrationTransportError) throw err;
        if (err instanceof BodyTooLarge && response) {
          throw unexpected(response.status, response.headers, response.headers.get('x-request-id'), `a body over ${MAX_BODY_BYTES} bytes`,
            response.ok ? false : statusRetryable(response.status));
        }
        // Deliberately not the cause: a fetch error can echo the request, and the request holds the key.
        if (timedOut) {
          throw new IntegrationTransportError({
            code: 'timeout',
            message: `MagickVoice did not answer within ${options.timeoutMs} ms`,
            retryable: true,
          });
        }
        throw new IntegrationTransportError({ code: 'connection_error', message: 'Could not connect to MagickVoice', retryable: true });
      }
      const body = parseJson(text);
      if (!response.ok) throw errorFromResponse(response.status, body, response.headers);
      const parsed = meSchema.safeParse(body);
      if (!parsed.success) throw unexpected(response.status, response.headers, response.headers.get('x-request-id'), 'a body that is not a /me body');
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(_apiKey: string, _request: IntegrationSendRequest): Promise<IntegrationSendResult> {
    throw new IntegrationTransportError({
      code: 'invalid_request',
      message: 'Sending to MagickVoice is not built yet: phase 1 sends only through the fake transport',
      retryable: false,
    });
  }

  return { me, send };
}
