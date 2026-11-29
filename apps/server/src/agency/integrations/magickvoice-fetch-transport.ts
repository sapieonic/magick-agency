/*
 * THE adapter that talks to MagickVoice (docs/integrations.md §3, MV15, MV16). The only file in
 * the server that sends a request to MagickVoice's public v1 API; everything else reaches it
 * through the `IntegrationTransport` port (`integration-transport.ts`).
 *
 * Every operation of the port (`me`, `listConnections`, `getConnection`, `listTemplates`,
 * `getTemplate`, `sendMessage`, `retrieveMessage`: `{baseUrl}/integrations/v1/…`, the v1 API's
 * paths) goes through one request routine ({@link request}) over the global `fetch`, with the key
 * as a bearer token, one try, no retries (the caller decides), aborted after `timeoutMs` (the
 * body read included), the body read as a stream and cut at {@link MAX_BODY_BYTES}. `sendMessage`
 * sends the caller's `Idempotency-Key` (the run's `run_<id>`, MV32) and reads
 * `Idempotent-Replayed: true` as a replay. Every failure
 * is an `IntegrationTransportError` with a code from the port's closed list, raised as
 * `@magickvoice/sdk` raises it, rule by rule (`docs/integrations.md` MV16; pinned by this file's
 * unit test):
 *
 *  - the key is cut out of an error body's raw text before it is parsed, so a server message or
 *    detail that echoes it never reaches an error's message (nor a run's `detail`);
 *  - a v1 error envelope is `{ error: { code, message, request_id?, details? } }` with `code` a
 *    non-empty string and `message` a string, whatever their length; a `request_id` that is not a
 *    string is ignored; anything else is not an envelope;
 *  - an envelope with a known code: that code, retryable for `conflict` (the same idempotent
 *    request is still in flight, MV38), `rate_limited`, `internal_error` and
 *    `service_unavailable` (`MAGICKVOICE_ERROR_TABLE`);
 *  - an envelope whose code is not on the list: `unexpected_response`, retryable iff the status
 *    is 429 or 5xx. (The SDK keeps the raw code on its `APIError` and classes it by status; the
 *    port's closed list has no room for a raw code, so the swap maps that case to
 *    `unexpected_response` with the same `retryable`. The one deliberate difference.)
 *  - a `422 validation_failed` envelope's `details.reason`, when it is one of the closed list
 *    (`MAGICKVOICE_VALIDATION_REASONS`, MV68), is the error's `validationReason`, and its
 *    `details.variables` (template keys, never values) its `variables`;
 *  - a body that is not an envelope, a 2xx that is not the operation's body, or a body over the cap:
 *    `unexpected_response`, retryable iff the status is 429 or 5xx; a 2xx never, but on a send
 *    (MV96: MagickVoice accepted it, the answer was lost here; asked again under the same
 *    `Idempotency-Key`, it is replayed). A nullable field left out of a body reads as null;
 *  - a redirect (any 3xx; redirects are never followed): `unexpected_response`, not retryable;
 *  - no response (DNS, refused, reset): `connection_error`, retryable; `requestSent: false` when
 *    the connection was never made (the error's cause, `neverSent`, MV97), so nothing was sent;
 *  - no answer within `timeoutMs`: `timeout`, retryable.
 *
 * The request id is the `X-Request-Id` header, else the envelope's `request_id`. `Retry-After`
 * is read on every non-2xx answer that is not a redirect, by the SDK's rules
 * ({@link parseRetryAfter}): delta seconds (decimals accepted) or a strict HTTP date; anything
 * else is null.
 *
 * The request id of a success is its `X-Request-Id` header. A success body is read by the
 * operation's schema, open as the spec's responses are (unknown fields ignored, never refused).
 *
 * `@magickvoice/sdk` 0.2 has the same surface; it is not yet published (no npm org or token), so
 * this file mirrors it, and the swap stays a one-file follow-up (§9): the SDK's error classes carry
 * the same codes and `details`, so `createMagickVoiceFetchTransport` keeps its signature and no
 * caller changes.
 * The client is built with `maxRetries: 0`: the automation worker owns retries (MV37), and a
 * `Retry-After` from MagickVoice is the whole window to wait, not a hint to retry inside one call.
 *
 * The key is never logged and never put in an error message: errors carry MagickVoice's message
 * (the key cut out), its request id and the status.
 */
import { z } from 'zod';
import {
  MAGICKVOICE_API_ERROR_CODES,
  MAGICKVOICE_ERROR_TABLE,
  MAGICKVOICE_VALIDATION_REASONS,
  IntegrationTransportError,
  type IntegrationConnection,
  type IntegrationIdentity,
  type IntegrationMessage,
  type IntegrationPage,
  type IntegrationResponse,
  type IntegrationSendMessageRequest,
  type IntegrationSendMessageResult,
  type IntegrationTemplate,
  type IntegrationTransport,
  type MagickVoiceApiErrorCode,
  type MagickVoiceValidationReason,
} from './integration-transport.js';

export interface MagickVoiceFetchTransportOptions {
  /** `https://api.magickvoice.com`, no trailing slash needed. */
  baseUrl: string;
  /** The whole call, body read included: every read (`me`, the lists, a message's status). */
  timeoutMs: number;
  /** A send's whole call (`sendMessage`); `timeoutMs` when absent. */
  sendTimeoutMs?: number;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * The most of a response body the adapter reads: a `/me` body is well under 4 KiB, a message under
 * 2 KiB; a list page is asked for at a size that fits (the routes' `limit`).
 */
export const MAX_BODY_BYTES = 64 * 1024;

const API_CODES = new Set<string>(MAGICKVOICE_API_ERROR_CODES);

/** What the key is replaced with in an error body, as the SDK writes it. */
const REDACTED = '[redacted]';

/**
 * A name MagickVoice sends (integration, account, tenant) is refused only past this; it is cut
 * for storage and display by the link service (`displayName`, `integration-link-service.ts`).
 */
export const MAX_NAME_LENGTH = 1000;

const id = z.string().min(1).max(128);
const name = z.string().max(MAX_NAME_LENGTH);
const meSchema = z.object({
  integration: z.object({ id, name }),
  key: z.object({ id, prefix: z.string().max(64) }),
  scopes: z.array(z.string().max(128)).max(32),
  account: z.object({ id, name }),
  tenant: z.object({ id, name }),
  capabilities: z.record(z.string().max(128), z.boolean()).refine((c) => Object.keys(c).length <= 200, 'too many capabilities'),
});

/**
 * A field the spec gives as nullable: absent reads as null (MV96). MagickVoice may leave a null out
 * of a body; a 2xx it sent must never fail to parse over a key it chose not to write.
 */
const nullish = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform((v): z.output<T> | null => v ?? null);
const iso = z.string().max(64);
const isoOrNull = nullish(iso);
const text = (max: number) => z.string().max(max);
const textOrNull = (max: number) => nullish(z.string().max(max));

/** `Connection` (open: unknown fields are dropped, never refused). */
const connectionSchema = z.object({
  id, channel: text(64), name: text(MAX_NAME_LENGTH), status: text(32), phone_number: textOrNull(64),
  created_at: iso, updated_at: iso,
});
const parameterSchema = z.object({
  component: text(32), type: text(32), position: nullish(z.number().int()), name: textOrNull(512),
  example: textOrNull(2048), variable: textOrNull(256), button_index: nullish(z.number().int()), button_sub_type: textOrNull(64),
});
/** `Template`. */
const templateSchema = z.object({
  id, channel: text(64), name: text(512), language: text(16), category: textOrNull(64), status: text(32),
  header_format: textOrNull(32), requires_media_header: z.boolean(), parameters: z.array(parameterSchema).max(100),
  created_at: iso, updated_at: iso,
});
/** `Message`. */
const messageSchema = z.object({
  id, connection_id: text(128), channel: text(64), to: text(32), type: text(32),
  template: nullish(z.object({ name: text(512), language: text(16) })),
  status: text(32),
  failure: nullish(z.object({ code: text(64), message: text(2048) })),
  created_at: iso, updated_at: iso, sent_at: isoOrNull, delivered_at: isoOrNull, read_at: isoOrNull, failed_at: isoOrNull,
});
const pageOf = <T extends z.ZodTypeAny>(item: T) => z.object({ data: z.array(item).max(100), next_cursor: nullish(z.string().max(2048)) });

const VALIDATION_REASONS = new Set<string>(MAGICKVOICE_VALIDATION_REASONS);
/** A template key as `details.variables` names one: kept only in this shape, at most 20 (never a value). */
const VARIABLE_KEY = /^[A-Za-z0-9_.]{1,64}$/;

const statusRetryable = (status: number): boolean => status >= 500 || status === 429;

const DAY = '(Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const LONG_DAY = '(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(${MONTHS.join('|')})`;
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})';
/** IMF-fixdate: `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE = new RegExp(`^${DAY}, (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`);
/** Obsolete RFC 850: `Sunday, 06-Nov-94 08:49:37 GMT`. */
const RFC_850 = new RegExp(`^${LONG_DAY}, (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`);
/** Obsolete asctime: `Sun Nov  6 08:49:37 1994`. */
const ASCTIME = new RegExp(`^${DAY} ${MONTH} ( \\d|\\d{2}) ${TIME} (\\d{4})$`);
const SECONDS = /^\d+(\.\d+)?$/;

/**
 * `Retry-After` in seconds, by the SDK's rules (MV16): delta seconds, decimals
 * accepted, or a strict HTTP date (IMF-fixdate, or the obsolete RFC 850 and asctime forms), a date
 * in the past giving 0. Anything else (`-1`, `+5`, `3,4`, `foo 1`, `31 Feb`) is null.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds : null;
  }
  const at = parseHttpDate(trimmed, now);
  if (at === null) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/** Milliseconds since the epoch for a strict HTTP date, or null (the SDK's `parseHttpDate`). */
function parseHttpDate(value: string, now: number): number | null {
  let parts: { day: string; month: string; year: number; time: [string, string, string] } | null = null;
  let m: RegExpExecArray | null;
  if ((m = IMF_FIXDATE.exec(value))) {
    parts = { day: m[2]!, month: m[3]!, year: Number(m[4]), time: [m[5]!, m[6]!, m[7]!] };
  } else if ((m = RFC_850.exec(value))) {
    // Two-digit year: the latest year ending in those digits that is at most 50 years ahead.
    const thisYear = new Date(now).getUTCFullYear();
    let year = 2000 + Number(m[4]);
    while (year > thisYear + 50) year -= 100;
    parts = { day: m[2]!, month: m[3]!, year, time: [m[5]!, m[6]!, m[7]!] };
  } else if ((m = ASCTIME.exec(value))) {
    parts = { day: m[3]!.trim(), month: m[2]!, year: Number(m[7]), time: [m[4]!, m[5]!, m[6]!] };
  }
  if (parts === null) return null;
  const monthIndex = MONTHS.indexOf(parts.month);
  const day = Number(parts.day);
  const [h, mi, sec] = parts.time.map(Number) as [number, number, number];
  if (h > 23 || mi > 59 || sec > 60) return null;
  const at = Date.UTC(parts.year, monthIndex, day, h, mi, Math.min(sec, 59));
  const check = new Date(at);
  // Rejects 31 Feb and the like: the parts must survive the round trip.
  if (check.getUTCDate() !== day || check.getUTCMonth() !== monthIndex) return null;
  return at;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ParsedEnvelope {
  code: string;
  message: string;
  request_id: string | null;
  details: Record<string, unknown> | null;
}

/** The v1 error envelope, as the SDK reads it (its `parseEnvelope`, `details` kept when an object), or null. */
function parseEnvelope(text: string): ParsedEnvelope | null {
  const parsed = parseJson(text);
  if (!isObject(parsed) || !isObject(parsed.error)) return null;
  const { code, message, request_id, details } = parsed.error;
  if (typeof code !== 'string' || code === '' || typeof message !== 'string') return null;
  return { code, message, request_id: typeof request_id === 'string' ? request_id : null, details: isObject(details) ? details : null };
}

/** A `422 validation_failed`'s `details.reason` (MV68) when it is one of the closed list, and the keys it names. */
function validationDetails(code: string, details: Record<string, unknown> | null): { validationReason: MagickVoiceValidationReason | null; variables: string[] | null } {
  if (code !== 'validation_failed' || details === null) return { validationReason: null, variables: null };
  const reason = typeof details.reason === 'string' && VALIDATION_REASONS.has(details.reason) ? details.reason as MagickVoiceValidationReason : null;
  const variables = Array.isArray(details.variables)
    ? details.variables.filter((v): v is string => typeof v === 'string' && VARIABLE_KEY.test(v)).slice(0, 20)
    : null;
  return { validationReason: reason, variables: variables && variables.length > 0 ? variables : null };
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

function unexpected(
  status: number,
  requestId: string | null,
  why: string,
  retryable: boolean,
  retryAfterSeconds: number | null,
): IntegrationTransportError {
  return new IntegrationTransportError({
    code: 'unexpected_response',
    message: `MagickVoice answered ${status} with ${why}`,
    status,
    requestId,
    retryable,
    retryAfterSeconds,
  });
}

/**
 * The error for a non-2xx answer that is not a redirect, as the SDK's `errorFromResponse` builds
 * it: the key cut from the raw text first, the header's request id before the envelope's.
 */
function errorFromResponse(status: number, text: string, headers: Headers, apiKey: string): IntegrationTransportError {
  const envelope = parseEnvelope(text.split(apiKey).join(REDACTED));
  const requestId = headers.get('x-request-id') ?? envelope?.request_id ?? null;
  const retryAfterSeconds = parseRetryAfter(headers.get('retry-after'));
  if (envelope === null) {
    return unexpected(status, requestId, 'a body that is not its v1 API\'s error envelope', statusRetryable(status), retryAfterSeconds);
  }
  if (!API_CODES.has(envelope.code)) {
    return unexpected(status, requestId, 'an error code its v1 API does not list', statusRetryable(status), retryAfterSeconds);
  }
  const code = envelope.code as MagickVoiceApiErrorCode;
  return new IntegrationTransportError({
    code,
    message: envelope.message,
    status,
    requestId,
    // As the SDK marks the code (MV16): the contract's MAGICKVOICE_ERROR_TABLE.
    retryable: MAGICKVOICE_ERROR_TABLE[code].retryable,
    retryAfterSeconds,
    ...validationDetails(code, envelope.details),
  });
}

/** One call: the method, the path under `/integrations/v1`, the query, a JSON body and an idempotency key. */
interface Call {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  /** What the operation's 2xx body is, for the error's words. */
  what: string;
  /**
   * A 2xx whose body cannot be read is retryable (MV96): a send MagickVoice accepted, whose answer
   * was lost here, is asked again under the same `Idempotency-Key`, and MagickVoice replays it.
   */
  unreadableOkRetryable?: boolean;
  /** This call's budget, when not the reads' `timeoutMs` (a send's). */
  timeoutMs?: number;
}

/**
 * The `code` of a connect-phase failure, when the request never left (MV97): the host not
 * resolved, the connection refused or unreachable, the TLS handshake refused. Undici puts it on
 * the `TypeError`'s `cause` (or the cause's cause).
 */
const NOT_SENT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_INVALID_ARG',
  'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
]);

/** Whether a fetch error says the request was never sent (a connect-phase failure, {@link NOT_SENT_CODES}). */
export function neverSent(err: unknown): boolean {
  let cause: unknown = err;
  for (let depth = 0; depth < 4 && cause !== null && typeof cause === 'object'; depth += 1) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_SENT_CODES.has(code)) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/** A 2xx answer: its parsed body (the operation's schema), its request id and whether it was a replay. */
interface Answer<T> {
  data: T;
  requestId: string | null;
  replayed: boolean;
}

export function createMagickVoiceFetchTransport(options: MagickVoiceFetchTransportOptions): IntegrationTransport {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;

  function urlOf(call: Call): string {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined && value !== '') params.set(name, String(value));
    }
    const qs = params.toString();
    return `${baseUrl}/integrations/v1${call.path}${qs ? `?${qs}` : ''}`;
  }

  /**
   * One try of `call` (module note): the key as a bearer token, no redirect followed, the whole
   * call (the body read included) bounded by `timeoutMs`, the body cut at {@link MAX_BODY_BYTES};
   * a non-2xx is the SDK's error, a 2xx the operation's body or `unexpected_response`.
   */
  async function request<T>(apiKey: string, call: Call, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<Answer<T>> {
    const controller = new AbortController();
    const budgetMs = call.timeoutMs ?? options.timeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
    let response: Response | null = null;
    try {
      let raw: string;
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
        if (call.body !== undefined) headers['content-type'] = 'application/json';
        if (call.idempotencyKey !== undefined) headers['idempotency-key'] = call.idempotencyKey;
        response = await doFetch(urlOf(call), {
          method: call.method,
          headers,
          ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
          signal: controller.signal,
          // Never followed: the key must not be sent on to another host.
          redirect: 'manual',
        });
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => {});
          throw unexpected(response.status, response.headers.get('x-request-id'), 'a redirect', false, null);
        }
        raw = await readCapped(response);
      } catch (err) {
        if (err instanceof IntegrationTransportError) throw err;
        if (err instanceof BodyTooLarge && response) {
          throw unexpected(response.status, response.headers.get('x-request-id'), `a body over ${MAX_BODY_BYTES} bytes`,
            response.ok ? call.unreadableOkRetryable === true : statusRetryable(response.status),
            response.ok ? null : parseRetryAfter(response.headers.get('retry-after')));
        }
        // Deliberately not the cause: a fetch error can echo the request, and the request holds the key.
        if (timedOut) {
          throw new IntegrationTransportError({
            code: 'timeout',
            message: `MagickVoice did not answer within ${budgetMs} ms`,
            retryable: true,
          });
        }
        // A body read cut short after an answer began, or a reset: the request may have been taken.
        throw new IntegrationTransportError({
          code: 'connection_error', message: 'Could not connect to MagickVoice', retryable: true,
          requestSent: response === null && neverSent(err) ? false : null,
        });
      }
      const requestId = response.headers.get('x-request-id');
      if (!response.ok) throw errorFromResponse(response.status, raw, response.headers, apiKey);
      const parsed = schema.safeParse(parseJson(raw));
      if (!parsed.success) throw unexpected(response.status, requestId, `a body that is not ${call.what}`, call.unreadableOkRetryable === true, null);
      return { data: parsed.data, requestId, replayed: response.headers.get('idempotent-replayed')?.trim().toLowerCase() === 'true' };
    } finally {
      clearTimeout(timer);
    }
  }

  const one = <T>(answer: Answer<T>): IntegrationResponse<T> => ({ data: answer.data, requestId: answer.requestId });
  const page = <T>(answer: Answer<{ data: T[]; next_cursor: string | null }>): IntegrationPage<T> =>
    ({ data: answer.data.data, next_cursor: answer.data.next_cursor, requestId: answer.requestId });
  /** An id in a path: one segment, whatever it holds. */
  const seg = (value: string) => encodeURIComponent(value);

  return {
    async me(apiKey) {
      return (await request(apiKey, { method: 'GET', path: '/me', what: 'a /me body' }, meSchema)).data;
    },
    async listConnections(apiKey, query = {}) {
      return page(await request(apiKey, {
        method: 'GET', path: '/connections', what: 'a page of connections',
        query: { channel: query.channel, cursor: query.cursor, limit: query.limit },
      }, pageOf(connectionSchema))) as IntegrationPage<IntegrationConnection>;
    },
    async getConnection(apiKey, connectionId) {
      return one(await request(apiKey, { method: 'GET', path: `/connections/${seg(connectionId)}`, what: 'a connection' }, connectionSchema));
    },
    async listTemplates(apiKey, query = {}) {
      return page(await request(apiKey, {
        method: 'GET', path: '/templates', what: 'a page of templates',
        query: { language: query.language, status: query.status, cursor: query.cursor, limit: query.limit },
      }, pageOf(templateSchema))) as IntegrationPage<IntegrationTemplate>;
    },
    async getTemplate(apiKey, templateId) {
      return one(await request(apiKey, { method: 'GET', path: `/templates/${seg(templateId)}`, what: 'a template' }, templateSchema));
    },
    async sendMessage(apiKey, req: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult> {
      const variables = Object.keys(req.template.variables).length > 0 ? { variables: req.template.variables } : {};
      const answer = await request(apiKey, {
        method: 'POST', path: '/messages', what: 'a message', idempotencyKey: req.idempotencyKey, unreadableOkRetryable: true,
        timeoutMs: options.sendTimeoutMs ?? options.timeoutMs,
        body: { connection_id: req.connectionId, to: req.to, template: { name: req.template.name, language: req.template.language, ...variables } },
      }, messageSchema);
      return { data: answer.data as IntegrationMessage, requestId: answer.requestId, replayed: answer.replayed };
    },
    async retrieveMessage(apiKey, messageId) {
      return one(await request(apiKey, { method: 'GET', path: `/messages/${seg(messageId)}`, what: 'a message' }, messageSchema)) as IntegrationResponse<IntegrationMessage>;
    },
  };
}
