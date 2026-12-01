/*
 * THE adapter that talks to MagickVoice (docs/integrations.md §3, MV15, MV16). The only file in
 * the server that sends a request to MagickVoice's public v1 API; everything else reaches it
 * through the `IntegrationTransport` port (`integration-transport.ts`).
 *
 * Every operation of the port (`me`, `listConnections`, `getConnection`, `listTemplates`,
 * `getTemplate`, `sendMessage`, `getMessage`: `{baseUrl}/integrations/v1/…`, the v1 API's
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
 *    (`INTEGRATION_VALIDATION_REASONS`, MV68), is the error's `validationReason`, and its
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
 *
 * ── Phase 3 (SDK 0.3, MV105–MV107) ───────────────────────────────────────────
 * `listAutomations`, `getAutomation`, `runAutomation` (the caller's `Idempotency-Key`, a replay
 * read as `sendMessage`'s), `getAutomationRun` and `listEvents` go through the same routine and
 * error rules. {@link verifyWebhook} mirrors the SDK's `webhooks.verify(rawBody, headers, secret,
 * { toleranceSec: 300 })` exactly, and {@link parseIntegrationEvent} is the one reader of an
 * event's envelope (a delivery's body and an events page alike), so every MagickVoice wire shape
 * stays in this file and the SDK swap changes it alone.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  MAGICKVOICE_API_ERROR_CODES,
  MAGICKVOICE_ERROR_TABLE,
  INTEGRATION_VALIDATION_REASONS,
  INTEGRATION_AUTOMATION_RUN_FINISHED,
  INTEGRATION_MESSAGE_EVENT_TYPES,
  IntegrationTransportError,
  IntegrationWebhookSignatureError,
  type IntegrationAutomation,
  type IntegrationAutomationRun,
  type IntegrationAutomationsPage,
  type IntegrationEvent,
  type IntegrationEventsPage,
  type IntegrationRunAutomationRequest,
  type IntegrationRunAutomationResult,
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
  type IntegrationValidationReason,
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
 * The most of a response body the adapter reads by default: a `/me` body is well under 4 KiB, a
 * message under 2 KiB, one automation under 20 KiB (its `sample_payload` at most 16 KiB); a page of
 * connections or templates is asked for at a size that fits (the routes' `limit`). Two pages have
 * their own cap (MV147): {@link EVENTS_PAGE_MAX_BODY_BYTES}, {@link AUTOMATIONS_PAGE_MAX_BODY_BYTES}.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * MV147: a page of `GET /events`. MagickVoice's events are about 740 to 900 bytes each (a message's
 * data is the v1 Message, which holds no text body; an automation run's a fixed line), and the
 * sweep asks for 100 a page (MagickVoice's default too), about 90 KB: 512 KiB leaves more than five
 * times that.
 */
export const EVENTS_PAGE_MAX_BODY_BYTES = 512 * 1024;

/**
 * MV147: a page of `GET /automations`. One automation is at most about 25 KB: its `sample_payload`
 * up to 16 KiB, up to 50 `event_names` of up to 128 characters, its name, with JSON's quoting. The
 * catalogue asks for 20 a page (`CATALOG_PAGE_SIZE`): about 500 KB at the worst, so 1 MiB leaves
 * about twice that.
 */
export const AUTOMATIONS_PAGE_MAX_BODY_BYTES = 1024 * 1024;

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
/**
 * A page's `has_more` (MV158): MagickVoice's v1 sends it on every automations and events page, as a
 * boolean. One that is absent (or null) is left absent, never read as false: the reader then goes on
 * by the page's `next_cursor`, so a page that leaves it out never ends a read early.
 */
const hasMore = z.boolean().nullish().transform((v): boolean | undefined => v ?? undefined);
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

/** `Automation` (MV105). */
const automationSchema = z.object({
  id, name: text(MAX_NAME_LENGTH), status: text(32),
  event_names: nullish(z.array(text(128)).max(50)),
  sample_payload: nullish(z.record(z.string(), z.unknown())),
  updated_at: iso,
});
/** `AutomationRun`. */
const automationRunSchema = z.object({
  id, automation_id: id, status: text(32),
  error: nullish(z.object({ code: text(64), message: text(2048) })),
  created_at: iso, finished_at: isoOrNull,
});
const automationsPageSchema = z.object({
  data: z.array(automationSchema).max(100), next_cursor: nullish(z.string().max(2048)), has_more: hasMore,
});

const VALIDATION_REASONS = new Set<string>(INTEGRATION_VALIDATION_REASONS);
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
function validationDetails(code: string, details: Record<string, unknown> | null): { validationReason: IntegrationValidationReason | null; variables: string[] | null } {
  if (code !== 'validation_failed' || details === null) return { validationReason: null, variables: null };
  const reason = typeof details.reason === 'string' && VALIDATION_REASONS.has(details.reason) ? details.reason as IntegrationValidationReason : null;
  const variables = Array.isArray(details.variables)
    ? details.variables.filter((v): v is string => typeof v === 'string' && VARIABLE_KEY.test(v)).slice(0, 20)
    : null;
  return { validationReason: reason, variables: variables && variables.length > 0 ? variables : null };
}

class BodyTooLarge extends Error {}

/** The body as text, read as a stream and refused past `maxBytes` ({@link MAX_BODY_BYTES} unless the call says). */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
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
  /** The most of the body read, when not {@link MAX_BODY_BYTES} (a page of events or automations, MV147). */
  maxBodyBytes?: number;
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
   * call (the body read included) bounded by `timeoutMs`, the body cut at the call's cap ({@link MAX_BODY_BYTES} by default);
   * a non-2xx is the SDK's error, a 2xx the operation's body or `unexpected_response`.
   */
  async function request<T>(apiKey: string, call: Call, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<Answer<T>> {
    const controller = new AbortController();
    const budgetMs = call.timeoutMs ?? options.timeoutMs;
    const maxBytes = call.maxBodyBytes ?? MAX_BODY_BYTES;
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
        raw = await readCapped(response, maxBytes);
      } catch (err) {
        if (err instanceof IntegrationTransportError) throw err;
        if (err instanceof BodyTooLarge && response) {
          throw unexpected(response.status, response.headers.get('x-request-id'), `a body over ${maxBytes} bytes`,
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
    async getMessage(apiKey, messageId) {
      return one(await request(apiKey, { method: 'GET', path: `/messages/${seg(messageId)}`, what: 'a message' }, messageSchema)) as IntegrationResponse<IntegrationMessage>;
    },
    async listAutomations(apiKey, query = {}): Promise<IntegrationAutomationsPage> {
      const answer = await request(apiKey, {
        method: 'GET', path: '/automations', what: 'a page of automations', query: { cursor: query.cursor, limit: query.limit },
        maxBodyBytes: AUTOMATIONS_PAGE_MAX_BODY_BYTES,
      }, automationsPageSchema);
      return {
        data: answer.data.data as IntegrationAutomation[], next_cursor: answer.data.next_cursor, has_more: answer.data.has_more,
        requestId: answer.requestId,
      };
    },
    async getAutomation(apiKey, automationId) {
      return one(await request(apiKey, {
        method: 'GET', path: `/automations/${seg(automationId)}`, what: 'an automation',
      }, automationSchema)) as IntegrationResponse<IntegrationAutomation>;
    },
    async runAutomation(apiKey, req: IntegrationRunAutomationRequest): Promise<IntegrationRunAutomationResult> {
      const answer = await request(apiKey, {
        method: 'POST', path: `/automations/${seg(req.automationId)}/runs`, what: 'an automation run',
        idempotencyKey: req.idempotencyKey, unreadableOkRetryable: true,
        timeoutMs: options.sendTimeoutMs ?? options.timeoutMs,
        body: { event_name: req.eventName, variables: req.variables, data: req.data },
      }, automationRunSchema);
      return { data: answer.data as IntegrationAutomationRun, requestId: answer.requestId, replayed: answer.replayed };
    },
    async getAutomationRun(apiKey, runId) {
      return one(await request(apiKey, {
        method: 'GET', path: `/automation-runs/${seg(runId)}`, what: 'an automation run',
      }, automationRunSchema)) as IntegrationResponse<IntegrationAutomationRun>;
    },
    async listEvents(apiKey, query = {}): Promise<IntegrationEventsPage> {
      const answer = await request(apiKey, {
        method: 'GET', path: '/events', what: 'a page of events', query: { after: query.after, limit: query.limit },
        maxBodyBytes: EVENTS_PAGE_MAX_BODY_BYTES,
      }, eventsPageSchema);
      return { ...answer.data, requestId: answer.requestId };
    },
  };
}

// ── Signed deliveries (`webhooks.verify`, MV107) ─────────────────────────────────────────────────

/** The headers a MagickVoice delivery carries (lower case, as Node reads them). */
export const WEBHOOK_TIMESTAMP_HEADER = 'x-magick-timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'x-magick-signature';
/** How far a delivery's timestamp may be from now, either way: the SDK's default `toleranceSec`. */
export const WEBHOOK_TOLERANCE_SEC = 300;
/** At most this many `v1=` entries are compared: more is malformed (a rotation needs two). */
const MAX_SIGNATURES = 8;
/** The largest body read as an event: a delivery is one event, well under this. */
export const MAX_EVENT_BODY_BYTES = 64 * 1024;

const TIMESTAMP = /^\d{1,12}$/;
const HEX_SIGNATURE = /^[0-9a-f]{64}$/;

/** A delivery's headers: Node's (lower-case keys) or a `Headers`. */
export type WebhookHeaders = Readonly<Record<string, string | string[] | undefined>> | Headers;

function headerOf(headers: WebhookHeaders, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const record = headers as Readonly<Record<string, string | string[] | undefined>>;
  let value = record[name];
  if (value === undefined) {
    const key = Object.keys(record).find((k) => k.toLowerCase() === name);
    value = key === undefined ? undefined : record[key];
  }
  // A header sent twice is not one delivery's: read as absent (missing_headers).
  if (Array.isArray(value)) return value.length === 1 ? value[0]! : null;
  return value ?? null;
}

/** `t=<ts>,v1=<hex>[,v1=<hex>…]`: the timestamp and every `v1` signature, or null when malformed. Other schemes are ignored. */
function parseSignatureHeader(value: string): { t: string; v1: string[] } | null {
  let t: string | null = null;
  const v1: string[] = [];
  for (const part of value.split(',')) {
    const item = part.trim();
    const eq = item.indexOf('=');
    if (eq <= 0) return null;
    const key = item.slice(0, eq);
    const val = item.slice(eq + 1);
    if (key === 't') {
      if (t !== null || !TIMESTAMP.test(val)) return null;
      t = val;
    } else if (key === 'v1') {
      if (!HEX_SIGNATURE.test(val)) return null;
      v1.push(val);
    }
  }
  if (t === null || v1.length === 0 || v1.length > MAX_SIGNATURES) return null;
  return { t, v1 };
}

/**
 * The SDK's `webhooks.verify(rawBody, headers, secret, { toleranceSec })`, mirrored (MV107): the
 * event a signed delivery carries, or an {@link IntegrationWebhookSignatureError} with a closed
 * reason. In order:
 *  1. `X-Magick-Timestamp` and `X-Magick-Signature` present, once each (`missing_headers`);
 *  2. the signature header `t=<ts>,v1=<hex>`, several `v1=` allowed (a secret being rotated on
 *     MagickVoice's side signs with both), and its `t` equal to the timestamp header (`malformed`);
 *  3. the timestamp within `toleranceSec` of now, either way (`expired`: too old or too far ahead);
 *  4. HMAC-SHA256 with `secret` over `<ts>.<rawBody>`, the exact bytes received, compared with
 *     `timingSafeEqual` on equal-length buffers against each `v1` (`mismatch`);
 *  5. the body parsed and shape-checked as an event ({@link parseIntegrationEvent}; `invalid_payload`).
 * The signature is checked before the body is parsed: nothing an unsigned body says is read.
 */
export function verifyWebhook(
  rawBody: string | Buffer,
  headers: WebhookHeaders,
  secret: string,
  options: { toleranceSec?: number; nowMs?: number } = {},
): IntegrationEvent {
  const timestamp = headerOf(headers, WEBHOOK_TIMESTAMP_HEADER);
  const signature = headerOf(headers, WEBHOOK_SIGNATURE_HEADER);
  if (timestamp === null || signature === null || timestamp === '' || signature === '') {
    throw new IntegrationWebhookSignatureError('missing_headers');
  }
  const parsed = parseSignatureHeader(signature);
  if (parsed === null || !TIMESTAMP.test(timestamp) || parsed.t !== timestamp) throw new IntegrationWebhookSignatureError('malformed');
  const tolerance = options.toleranceSec ?? WEBHOOK_TOLERANCE_SEC;
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - Number(timestamp)) > tolerance) throw new IntegrationWebhookSignatureError('expired');
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  let matched = false;
  for (const candidate of parsed.v1) {
    const given = Buffer.from(candidate, 'hex');
    // Every entry is compared (no early exit), each on equal lengths (32 bytes, the header's shape).
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  if (!matched) throw new IntegrationWebhookSignatureError('mismatch');
  if (body.length > MAX_EVENT_BODY_BYTES) throw new IntegrationWebhookSignatureError('invalid_payload');
  const event = parseIntegrationEvent(parseJson(body.toString('utf8')));
  if (event === null) throw new IntegrationWebhookSignatureError('invalid_payload');
  return event;
}

const envelopeSchema = z.object({
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(64),
  version: z.number().int().min(1),
  occurred_at: iso,
  account_id: id,
  // MV151: an Idempotency-Key is 1 to 255 printable ASCII characters at MagickVoice, and the
  // envelope carries the one a message was sent with or a run started with, whichever integration's.
  idempotency_key: nullish(z.string().max(255)),
  data: z.unknown(),
});
/**
 * A `message.*` event's data. The message's id is read from `data.message_id` (this build's
 * assumption of the field's name, MV107); `data.id` only when `message_id` is absent (it costs nothing). `data.to` (the
 * customer's number) is dropped here, so it never reaches a log or a row.
 */
const messageEventDataSchema = z.object({
  message_id: id.optional(),
  id: id.optional(),
  failure: nullish(z.object({ code: text(64) })),
}).refine((d) => d.message_id !== undefined || d.id !== undefined, 'a message event names its message');
const automationRunEventDataSchema = z.object({
  id,
  automation_id: id,
  status: z.enum(['succeeded', 'failed', 'cancelled']),
  error: nullish(z.object({ code: text(64), message: text(2048) })),
  finished_at: isoOrNull,
});
const MESSAGE_EVENT_TYPES: ReadonlySet<string> = new Set(INTEGRATION_MESSAGE_EVENT_TYPES);

/**
 * An event's envelope `{ id, type, version: 1, occurred_at, account_id, idempotency_key, data }`
 * as Agency reads it, or null when it is not one. A known type at version 1 must have its data's
 * shape; a type or version this build does not know is `kind: 'other'` with no data, so an event
 * MagickVoice adds later is accepted and ignored rather than refused (and redelivered for ever).
 */
export function parseIntegrationEvent(value: unknown): IntegrationEvent | null {
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return null;
  const e = envelope.data;
  const base = { id: e.id, occurred_at: e.occurred_at, account_id: e.account_id, idempotency_key: e.idempotency_key };
  if (e.version === 1 && MESSAGE_EVENT_TYPES.has(e.type)) {
    const data = messageEventDataSchema.safeParse(e.data);
    if (!data.success) return null;
    return {
      ...base, kind: 'message', type: e.type as (typeof INTEGRATION_MESSAGE_EVENT_TYPES)[number], version: 1,
      data: { message_id: (data.data.message_id ?? data.data.id)!, failure: data.data.failure },
    };
  }
  if (e.version === 1 && e.type === INTEGRATION_AUTOMATION_RUN_FINISHED) {
    const data = automationRunEventDataSchema.safeParse(e.data);
    if (!data.success) return null;
    return { ...base, kind: 'automation_run', type: INTEGRATION_AUTOMATION_RUN_FINISHED, version: 1, data: data.data };
  }
  return { ...base, kind: 'other', type: e.type, version: e.version, data: null };
}

/** An unreadable entry's `id`, when it has one that reads as an event id; never anything else of it. */
function unreadableIdOf(raw: unknown): string | null {
  const id = typeof raw === 'object' && raw !== null ? (raw as { id?: unknown }).id : undefined;
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 ? id : null;
}

/**
 * `GET /events`'s page. Each entry is read on its own (MV121 amended): one that is not an event (a shape
 * this build cannot read) is listed in `unreadable` by its id and never fails the page, so one bad
 * entry can never hold a link's cursor for ever. A page that is not a page is `unexpected_response`.
 */
const eventsPageSchema = z.object({
  data: z.array(z.unknown()).max(100),
  next_cursor: nullish(z.string().max(2048)),
  has_more: hasMore,
}).transform((page) => {
  const events: IntegrationEvent[] = [];
  const unreadable: Array<{ id: string | null }> = [];
  for (const raw of page.data) {
    const event = parseIntegrationEvent(raw);
    if (event === null) unreadable.push({ id: unreadableIdOf(raw) });
    else events.push(event);
  }
  return { data: events, unreadable, next_cursor: page.next_cursor, has_more: page.has_more };
});
