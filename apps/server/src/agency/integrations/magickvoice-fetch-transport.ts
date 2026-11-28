/*
 * THE adapter that talks to MagickVoice (docs/integrations.md §3, MV15, MV16). The only file in
 * the server that sends a request to MagickVoice's public v1 API; everything else reaches it
 * through the `IntegrationTransport` port (`integration-transport.ts`).
 *
 * Phase 1: `me(key)` is `GET {baseUrl}/integrations/v1/me` over the global `fetch`, with the key
 * as a bearer token, one try, no retries (the caller decides), aborted after `timeoutMs` (the
 * body read included). Every failure is an `IntegrationTransportError` with a code from the
 * port's closed list:
 *
 *  - a v1 error envelope `{ error: { code, message, request_id } }` with a known code: that code,
 *    retryable for `rate_limited`, `internal_error` and `service_unavailable` (and `Retry-After`
 *    read as seconds);
 *  - an envelope with a code not on the list, or a body that is not an envelope (or a 200 that is
 *    not a `/me` body): `unexpected_response`, retryable when the status is 429 or 5xx;
 *  - no response (DNS, refused, reset): `connection_error`, retryable;
 *  - no answer within `timeoutMs`: `timeout`, retryable.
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

/** API codes a retry may cure. Every other API code is final. */
const RETRYABLE_API_CODES = new Set<MagickVoiceApiErrorCode>(['rate_limited', 'internal_error', 'service_unavailable']);
const API_CODES = new Set<string>(MAGICKVOICE_API_ERROR_CODES);

const envelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    request_id: z.string().nullish(),
  }),
});

const meSchema = z.object({
  integration: z.object({ id: z.string().min(1), name: z.string() }),
  key: z.object({ id: z.string().min(1), prefix: z.string() }),
  scopes: z.array(z.string()),
  account: z.object({ id: z.string().min(1), name: z.string() }),
  tenant: z.object({ id: z.string().min(1), name: z.string() }),
  capabilities: z.record(z.string(), z.boolean()),
});

/** `Retry-After` as whole seconds; an HTTP date or anything else is ignored. */
function retryAfterSeconds(header: string | null): number | null {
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
      retryAfterSeconds: retryAfterSeconds(headers.get('retry-after')),
    });
  }
  return unexpected(status, headers, envelope.success ? envelope.data.error.request_id ?? headerRequestId : headerRequestId);
}

function unexpected(status: number, headers: Headers, requestId: string | null): IntegrationTransportError {
  return new IntegrationTransportError({
    code: 'unexpected_response',
    message: `MagickVoice answered ${status} with a body that is not its v1 API's`,
    status,
    requestId,
    retryable: status >= 500 || status === 429,
    retryAfterSeconds: retryAfterSeconds(headers.get('retry-after')),
  });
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
    try {
      let response: Response;
      let text: string;
      try {
        response = await doFetch(`${baseUrl}/integrations/v1/me`, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          signal: controller.signal,
          redirect: 'error',
        });
        text = await response.text();
      } catch {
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
      if (!parsed.success) throw unexpected(response.status, response.headers, response.headers.get('x-request-id'));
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
