/*
 * THE adapter that talks to MagickVoice (docs/integrations.md §3, MV15, MV16, MV171). The only file
 * in the server that sends a request to MagickVoice's public v1 API, through its SDK
 * `@magick-comms/sdk`; everything else reaches it through the `IntegrationTransport` port
 * (`integration-transport.ts`).
 *
 * The SDK builds the request (`{baseUrl}/integrations/v1/…`, the key as a bearer token, the caller's
 * `Idempotency-Key`), bounds it by the call's budget (the body read included), follows no redirect,
 * reads the v1 error envelope and `Retry-After`, and checks a signed delivery. This file keeps what
 * is Agency's own (MV171), each pinned by its unit test:
 *
 *  - one try: `maxRetries: 0`. The automation worker owns retries (MV37), and a `Retry-After` is the
 *    whole window to wait, not a hint to retry inside one call;
 *  - a cap on every body ({@link MAX_BODY_BYTES} by default): {@link cappedFetch} is the SDK's
 *    `fetch`, and reads the body as a stream and stops at the cap;
 *  - a 2xx body is read by the operation's own schema here, from the text that arrived, open as the
 *    spec's responses are (unknown fields ignored) and lenient on a null left out (MV96), whatever
 *    the SDK makes of it; one that is not the operation's body is `unexpected_response`, final, but
 *    on a send or a start: MagickVoice accepted it and the answer was lost here, so it is asked again
 *    under the same `Idempotency-Key` and replayed;
 *  - the port's closed list of codes: a code the v1 API's table does not have is
 *    `unexpected_response`, retryable iff the status is 429 or 5xx, as the SDK marks it;
 *  - `requestSent: false` when the connection was never made (the error's cause, `neverSent`, MV97),
 *    so nothing was sent;
 *  - a `422 validation_failed` envelope's `details.reason`, when it is one of the closed list
 *    (`INTEGRATION_VALIDATION_REASONS`, MV68), is the error's `validationReason`, and its
 *    `details.variables` (template keys, never values) its `variables`;
 *  - one page at a time: a list call reads the page asked for and never the next (the SDK would walk
 *    them all if it were iterated).
 *
 * The key is never logged and never put in an error message: the SDK cuts it out of an error body's
 * raw text before reading it, and an SDK error's `cause` (which can echo the request) is never kept.
 *
 * {@link verifyWebhook} is the SDK's `webhooks.verify` with the port's reasons, and
 * {@link parseIntegrationEvent} is the one reader of an event's envelope (a delivery's body and an
 * events page alike), so every MagickVoice wire shape stays in this file.
 */
import {
  APIConnectionError,
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  MagickVoice,
  MagickVoiceError,
  WebhookSignatureError,
  isRetryableStatus,
  parseRetryAfter,
  webhooks,
} from '@magick-comms/sdk';
import { z } from 'zod';
import {
  MAGICKVOICE_API_ERROR_CODES,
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
  /** `https://appi.magickvoice.com`, no trailing slash needed. */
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
 * message under 2 KiB, an automation run under 10 KiB; a page of
 * connections or templates is asked for at a size that fits (the routes' `limit`). Three
 * answers have their own cap (MV147, MV171): {@link EVENTS_PAGE_MAX_BODY_BYTES},
 * {@link AUTOMATIONS_PAGE_MAX_BODY_BYTES}, {@link AUTOMATION_MAX_BODY_BYTES}.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * MV147: a page of `GET /events`. MagickVoice's events are about 740 to 900 bytes each (a message's
 * data is the v1 Message, which holds no text body), and an automation run's finished event also lists
 * its steps (MV169): at most 20 sends, each about 330 bytes with its sender's and template's names, so
 * about 7.5 KB. The sweep asks for 100 a page (MagickVoice's default too): 750 KB at the very worst, so
 * 1 MiB. A page over the cap would hold a link's cursor for good, so it is sized on the worst.
 */
export const EVENTS_PAGE_MAX_BODY_BYTES = 1024 * 1024;

/**
 * MV147: a page of `GET /automations`. One automation is at most about 25 KB: its `sample_payload`
 * up to 16 KiB, up to 50 `event_names` of up to 128 characters, its name, with JSON's quoting. The
 * catalogue asks for 20 a page (`CATALOG_PAGE_SIZE`): about 500 KB at the worst, so 1 MiB leaves
 * about twice that.
 */
export const AUTOMATIONS_PAGE_MAX_BODY_BYTES = 1024 * 1024;

/** MV171: one automation: its sample and names as above (about 25 KB), and its steps with their senders, templates and names (MV166). */
export const AUTOMATION_MAX_BODY_BYTES = 256 * 1024;

const API_CODES = new Set<string>(MAGICKVOICE_API_ERROR_CODES);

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

/** The most steps, details, problems or names read of one automation; more reads as not described. */
const MAX_STEPS = 200;
const stepIndex = z.number().int().min(0).max(10_000);
/** `Automation` (MV105, MV166). */
const automationSchema = z.object({
  id, name: text(MAX_NAME_LENGTH), status: text(32),
  event_names: nullish(z.array(text(128)).max(50)),
  sample_payload: nullish(z.record(z.string(), z.unknown())),
  updated_at: iso,
  source: text(64).nullish().catch(null),
  // What it does (MV166): on the one-automation read, from a MagickVoice that describes it. One that
  // does not read is null, "it did not say", so a word added there never hides the automation.
  inputs: z.array(z.object({ name: text(256), label: text(512), steps: z.array(stepIndex).max(MAX_STEPS) })).max(MAX_STEPS).nullish().catch(null),
  steps: z.array(z.object({
    index: stepIndex, step_id: textOrNull(128), kind: text(32), depth: z.number().int().min(0).max(100), label: textOrNull(MAX_NAME_LENGTH),
    arm: nullish(z.object({ id: text(128), label: textOrNull(MAX_NAME_LENGTH) })),
    conditional: z.boolean().catch(false), channel: textOrNull(64),
    connection: nullish(z.object({ id: text(128), name: text(MAX_NAME_LENGTH), address: textOrNull(512), status: text(32) })),
    template: nullish(z.object({ name: text(512), status: text(32) })),
    wait_seconds: nullish(z.number().min(0)), reads: z.array(text(256)).max(MAX_STEPS).catch([]),
  })).max(MAX_STEPS).nullish().catch(null),
  ready: z.boolean().nullish().catch(null),
  problems: z.array(z.object({ step: stepIndex, code: text(64), blank: textOrNull(256) })).max(MAX_STEPS).nullish().catch(null),
});
/**
 * A run's progress (MV169), as it is read: absent from an older MagickVoice, and never a reason to
 * refuse a body. A list that does not read as one is null, "it did not say", and so is a time.
 */
const progressSchema = {
  steps: z.array(z.object({
    index: stepIndex, step_id: textOrNull(128), kind: text(32), channel: textOrNull(64), status: text(32), error_code: textOrNull(64),
    blank: textOrNull(256), connection_name: textOrNull(MAX_NAME_LENGTH), template_name: textOrNull(512),
  })).max(MAX_STEPS).nullish().catch(null),
  waiting_until: z.string().datetime({ offset: true }).nullish().catch(null),
};
/** `AutomationRun`. */
const automationRunSchema = z.object({
  id, automation_id: id, status: text(32),
  error: nullish(z.object({ code: text(64), message: text(2048) })),
  created_at: iso, finished_at: isoOrNull,
  ...progressSchema,
});
const automationsPageSchema = z.object({
  data: z.array(automationSchema).max(100), next_cursor: nullish(z.string().max(2048)), has_more: hasMore,
});

const VALIDATION_REASONS = new Set<string>(INTEGRATION_VALIDATION_REASONS);
/** A template key as `details.variables` names one: kept only in this shape, at most 20 (never a value). */
const VARIABLE_KEY = /^[A-Za-z0-9_.]{1,64}$/;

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

/** What one call's answer was, kept beside the SDK: it gives an error no headers and a success no body. */
interface Seen {
  status: number | null;
  headers: Headers | null;
  /** The body as text, whole; null when none was read. */
  body: string | null;
  tooLarge: boolean;
}

/** Statuses a `Response` may have no body for. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * The SDK's `fetch` for one call: the body is read here, as a stream, and refused past `maxBytes`,
 * inside the SDK's own time budget (it aborts `init.signal`). A redirect's body is never read.
 */
function cappedFetch(doFetch: typeof fetch, maxBytes: number, seen: Seen): typeof fetch {
  return async (input, init) => {
    const response = await doFetch(input, init);
    const { status, headers } = response;
    seen.status = status;
    seen.headers = headers;
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      await response.body?.cancel().catch(() => {});
      return new Response(null, { status: status === 0 ? 302 : status, headers });
    }
    try {
      seen.body = await readCapped(response, maxBytes);
    } catch (err) {
      seen.tooLarge = err instanceof BodyTooLarge;
      throw err;
    }
    return new Response(NO_BODY.has(status) ? null : seen.body, { status, headers });
  };
}

/**
 * One operation: how the SDK is asked for it, and what its 2xx body is, for an error's words. The
 * SDK's own reading of a 2xx body is not used, only awaited: {@link Seen}`.body` is read instead.
 */
interface Call {
  run: (client: MagickVoice) => PromiseLike<unknown>;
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
  /** The port's error for what the SDK threw, when it was no 2xx answer. */
  function failureOf(err: unknown, seen: Seen, maxBytes: number, budgetMs: number, unreadableOkRetryable: boolean): IntegrationTransportError {
    const { status } = seen;
    if (seen.tooLarge && status !== null) {
      const ok = status >= 200 && status < 300;
      return unexpected(status, seen.headers?.get('x-request-id') ?? null, `a body over ${maxBytes} bytes`,
        ok ? unreadableOkRetryable : isRetryableStatus(status), ok ? null : parseRetryAfter(seen.headers?.get('retry-after')));
    }
    if (err instanceof APIConnectionError) {
      if (err.code === 'timeout') {
        return new IntegrationTransportError({ code: 'timeout', message: `MagickVoice did not answer within ${budgetMs} ms`, retryable: true });
      }
      // The cause is read, never kept: a fetch error can echo the request, and the request holds the
      // key. A body read cut short after an answer began, or a reset: the request may have been taken.
      return new IntegrationTransportError({
        code: 'connection_error', message: 'Could not connect to MagickVoice', retryable: true,
        requestSent: status === null && neverSent(err.cause) ? false : null,
      });
    }
    if (!(err instanceof MagickVoiceError) || err.status === null) {
      // The SDK refused to make the request (a key, an id or a setting that is not one).
      return new IntegrationTransportError({
        code: 'invalid_request', message: 'The request to MagickVoice could not be made', retryable: false, requestSent: false,
      });
    }
    if (err.status >= 300 && err.status < 400) return unexpected(err.status, err.requestId, 'a redirect', false, null);
    if (!API_CODES.has(err.code)) {
      return unexpected(err.status, err.requestId,
        err.code === 'unexpected_response' ? 'a body that is not its v1 API\'s error envelope' : 'an error code its v1 API does not list',
        err.retryable, err.retryAfter);
    }
    const code = err.code as MagickVoiceApiErrorCode;
    return new IntegrationTransportError({
      code,
      message: err.message,
      status: err.status,
      requestId: err.requestId,
      // As the SDK marks the code (MV16), which the contract's MAGICKVOICE_ERROR_TABLE restates.
      retryable: err.retryable,
      retryAfterSeconds: err.retryAfter,
      ...validationDetails(code, err.details),
    });
  }

  /**
   * One try of `call` through a client of its own (it holds one key and one call's cap): a 2xx is the
   * operation's body or `unexpected_response`, anything else {@link failureOf}.
   */
  async function request<T>(apiKey: string, call: Call, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<Answer<T>> {
    const maxBytes = call.maxBodyBytes ?? MAX_BODY_BYTES;
    const budgetMs = call.timeoutMs ?? options.timeoutMs;
    const seen: Seen = { status: null, headers: null, body: null, tooLarge: false };
    const answered = () => seen.body !== null && seen.status !== null && seen.status >= 200 && seen.status < 300;
    try {
      await call.run(new MagickVoice(apiKey, {
        baseUrl: options.baseUrl, timeoutMs: budgetMs, maxRetries: 0, fetch: cappedFetch(options.fetch ?? fetch, maxBytes, seen),
      }));
    } catch (err) {
      // A 2xx body the SDK does not take is still read below, by this file's own schema.
      if (!answered()) throw failureOf(err, seen, maxBytes, budgetMs, call.unreadableOkRetryable === true);
    }
    const requestId = seen.headers?.get('x-request-id') ?? null;
    const parsed = schema.safeParse(parseJson(seen.body ?? ''));
    if (!parsed.success) throw unexpected(seen.status!, requestId, `a body that is not ${call.what}`, call.unreadableOkRetryable === true, null);
    return { data: parsed.data, requestId, replayed: seen.headers?.get('idempotent-replayed')?.trim().toLowerCase() === 'true' };
  }

  /** A list's query without the keys that say nothing: an empty one is not sent. */
  const query = (q: object) => Object.fromEntries(Object.entries(q).filter(([, value]) => value !== undefined && value !== ''));
  const one = <T>(answer: Answer<T>): IntegrationResponse<T> => ({ data: answer.data, requestId: answer.requestId });
  const page = <T>(answer: Answer<{ data: T[]; next_cursor: string | null }>): IntegrationPage<T> =>
    ({ data: answer.data.data, next_cursor: answer.data.next_cursor, requestId: answer.requestId });
  const sendTimeoutMs = options.sendTimeoutMs ?? options.timeoutMs;

  return {
    async me(apiKey) {
      return (await request(apiKey, { run: (mv) => mv.me(), what: 'a /me body' }, meSchema)).data;
    },
    async listConnections(apiKey, q = {}) {
      return page(await request(apiKey, {
        run: (mv) => mv.connections.list(query({ channel: q.channel, cursor: q.cursor, limit: q.limit })), what: 'a page of connections',
      }, pageOf(connectionSchema))) as IntegrationPage<IntegrationConnection>;
    },
    async getConnection(apiKey, connectionId) {
      return one(await request(apiKey, { run: (mv) => mv.connections.get(connectionId), what: 'a connection' }, connectionSchema));
    },
    async listTemplates(apiKey, q = {}) {
      return page(await request(apiKey, {
        run: (mv) => mv.templates.list(query({ language: q.language, status: q.status, cursor: q.cursor, limit: q.limit })),
        what: 'a page of templates',
      }, pageOf(templateSchema))) as IntegrationPage<IntegrationTemplate>;
    },
    async getTemplate(apiKey, templateId) {
      return one(await request(apiKey, { run: (mv) => mv.templates.get(templateId), what: 'a template' }, templateSchema));
    },
    async sendMessage(apiKey, req: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult> {
      const variables = Object.keys(req.template.variables).length > 0 ? { variables: req.template.variables } : {};
      const answer = await request(apiKey, {
        run: (mv) => mv.messages.send(
          { connection_id: req.connectionId, to: req.to, template: { name: req.template.name, language: req.template.language, ...variables } },
          { idempotencyKey: req.idempotencyKey },
        ),
        what: 'a message', unreadableOkRetryable: true, timeoutMs: sendTimeoutMs,
      }, messageSchema);
      return { data: answer.data as IntegrationMessage, requestId: answer.requestId, replayed: answer.replayed };
    },
    async getMessage(apiKey, messageId) {
      return one(await request(apiKey, { run: (mv) => mv.messages.get(messageId), what: 'a message' }, messageSchema)) as IntegrationResponse<IntegrationMessage>;
    },
    async listAutomations(apiKey, q = {}): Promise<IntegrationAutomationsPage> {
      const answer = await request(apiKey, {
        run: (mv) => mv.automations.list(query({ cursor: q.cursor, limit: q.limit })), what: 'a page of automations',
        maxBodyBytes: AUTOMATIONS_PAGE_MAX_BODY_BYTES,
      }, automationsPageSchema);
      return {
        data: answer.data.data as IntegrationAutomation[], next_cursor: answer.data.next_cursor, has_more: answer.data.has_more,
        requestId: answer.requestId,
      };
    },
    async getAutomation(apiKey, automationId) {
      return one(await request(apiKey, {
        run: (mv) => mv.automations.get(automationId), what: 'an automation', maxBodyBytes: AUTOMATION_MAX_BODY_BYTES,
      }, automationSchema)) as IntegrationResponse<IntegrationAutomation>;
    },
    async runAutomation(apiKey, req: IntegrationRunAutomationRequest): Promise<IntegrationRunAutomationResult> {
      const answer = await request(apiKey, {
        run: (mv) => mv.automations.run(
          req.automationId,
          { event_name: req.eventName, variables: req.variables, data: req.data },
          { idempotencyKey: req.idempotencyKey },
        ),
        what: 'an automation run', unreadableOkRetryable: true, timeoutMs: sendTimeoutMs,
      }, automationRunSchema);
      return { data: answer.data as IntegrationAutomationRun, requestId: answer.requestId, replayed: answer.replayed };
    },
    async getAutomationRun(apiKey, runId) {
      return one(await request(apiKey, {
        run: (mv) => mv.automationRuns.get(runId), what: 'an automation run',
      }, automationRunSchema)) as IntegrationResponse<IntegrationAutomationRun>;
    },
    async listEvents(apiKey, q = {}): Promise<IntegrationEventsPage> {
      const answer = await request(apiKey, {
        run: (mv) => mv.events.list(query({ after: q.after, limit: q.limit })), what: 'a page of events',
        maxBodyBytes: EVENTS_PAGE_MAX_BODY_BYTES,
      }, eventsPageSchema);
      return { ...answer.data, requestId: answer.requestId };
    },
  };
}

// ── Signed deliveries (`webhooks.verify`, MV107) ─────────────────────────────────────────────────

/** The headers a MagickVoice delivery carries (lower case, as Node reads them). */
export { WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from '@magick-comms/sdk';
/** How far a delivery's timestamp may be from now, either way: the SDK's default `toleranceSec`. */
export const WEBHOOK_TOLERANCE_SEC = DEFAULT_WEBHOOK_TOLERANCE_SEC;
/** The largest body read as an event: a delivery is one event, well under this. */
export const MAX_EVENT_BODY_BYTES = 64 * 1024;

/** A delivery's headers: Node's (lower-case keys) or a `Headers`. */
export type WebhookHeaders = Readonly<Record<string, string | string[] | undefined>> | Headers;

/**
 * The event a signed delivery carries, or an {@link IntegrationWebhookSignatureError} with a closed
 * reason (MV107). The SDK's `webhooks.verify` checks it, in order: both headers present once each
 * (`missing_headers`); the signature header `t=<ts>,v1=<hex>`, several `v1=` allowed (a secret being
 * rotated signs with both), its `t` the timestamp header's (`malformed`); the timestamp within
 * `toleranceSec` of now, either way (`expired`); HMAC-SHA256 over `<ts>.<rawBody>`, the exact bytes
 * received (`mismatch`). Only then is the body read, by {@link parseIntegrationEvent}
 * (`invalid_payload`): the SDK's own look at the envelope comes after the signature and is stricter
 * than this file's (it refuses a null left out), so its `invalid_payload` is not the last word.
 */
export function verifyWebhook(
  rawBody: string | Buffer,
  headers: WebhookHeaders,
  secret: string,
  options: { toleranceSec?: number; nowMs?: number } = {},
): IntegrationEvent {
  try {
    webhooks.verify(rawBody, headers, secret, {
      toleranceSec: options.toleranceSec ?? WEBHOOK_TOLERANCE_SEC,
      ...(options.nowMs === undefined ? {} : { now: new Date(options.nowMs) }),
    });
  } catch (err) {
    if (!(err instanceof WebhookSignatureError)) throw err;
    if (err.code !== 'invalid_payload') throw new IntegrationWebhookSignatureError(err.code as IntegrationWebhookSignatureError['reason']);
  }
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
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
  ...progressSchema,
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
