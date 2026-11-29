/**
 * The messaging state behind the simulator's MagickVoice v1 API (`integrations.ts`): one linked
 * MagickVoice account's connections, templates and messages, with MagickVoice's rules for listing,
 * checking a send body, refusing a send and moving a message's status.
 *
 * Ported from the logic of the SDK's fake (its `testing/messaging.ts`), which mirrors MagickVoice's
 * own route (`POST /integrations/v1/messages`) closely; the shapes are the v1 contract's
 * (`Connection`, `Template`, `Message`), stated here because this package may not depend on the
 * unpublished SDK. The refusals carry MagickVoice's fixed copy, never a value the caller sent.
 */

/**
 * Where the simulator mounts MagickVoice's API: the server's base URL is `<sim>` + this. Here, not
 * in `integrations.ts`, because the Playwright side (`env.ts`, the specs) must not load that file:
 * it imports the server's fake transport for its catalogue, and Playwright's loader cannot follow
 * the server's own `.js` imports (the server is not an ES module package), so the suite would not
 * load. This file imports nothing.
 */
export const INTEGRATIONS_API_PREFIX = '/mv';

export type SimChannel = 'whatsapp' | 'whatsapp_personal';
export type SimMessageStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
export const SIM_MESSAGE_STATUSES: readonly SimMessageStatus[] = ['queued', 'sent', 'delivered', 'read', 'failed'];
export const SIM_MESSAGE_FAILURE_CODES = [
  'outside_service_window',
  'recipient_unavailable',
  'template_invalid',
  'template_paused',
  'rate_limited',
  'connection_unavailable',
  'provider_error',
  'unknown',
] as const;
export type SimMessageFailureCode = (typeof SIM_MESSAGE_FAILURE_CODES)[number];

export interface SimConnection {
  id: string;
  channel: SimChannel;
  name: string;
  status: 'active' | 'inactive';
  phone_number: string | null;
  created_at: string;
  updated_at: string;
}

export interface SimTemplateParameter {
  component: 'header' | 'body' | 'button';
  type: string;
  position: number | null;
  name: string | null;
  example: string | null;
  /** The key a send's `template.variables` fills; null for media and location (`components` only). */
  variable: string | null;
  button_index: number | null;
  button_sub_type: string | null;
}

export interface SimTemplate {
  id: string;
  channel: SimChannel;
  name: string;
  language: string;
  category: string | null;
  status: 'approved' | 'pending' | 'rejected' | 'disabled' | 'draft';
  header_format: string | null;
  requires_media_header: boolean;
  parameters: SimTemplateParameter[];
  created_at: string;
  updated_at: string;
}

export interface SimMessage {
  id: string;
  connection_id: string;
  channel: SimChannel;
  to: string;
  type: 'template' | 'text';
  template: { name: string; language: string } | null;
  status: SimMessageStatus;
  failure: { code: SimMessageFailureCode; message: string } | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
}

export interface SimPage<T> {
  data: T[];
  next_cursor: string | null;
}

/** A v1 refusal: the status, code, message and `details` of the error envelope. */
export interface SimApiRefusal {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}
export type SimOutcome<T> = { ok: true; value: T; replayed?: boolean } | SimApiRefusal;

/** MagickVoice's 422 reasons on a send. */
export type SimValidationReason =
  | 'template_not_found'
  | 'template_not_approved'
  | 'missing_variables'
  | 'unknown_variables'
  | 'components_required'
  | 'template_not_supported'
  | 'text_not_supported'
  | 'connection_inactive'
  | 'rejected_by_provider';

/** MagickVoice's fixed copy for each 422 reason (its `messaging.routes.ts`). */
export const SIM_VALIDATION_MESSAGES: Readonly<Record<SimValidationReason, string>> = {
  template_not_found: 'No approved template with this name and language exists for this account.',
  template_not_approved: 'This template is not approved, so it cannot be sent.',
  missing_variables: 'Some template variables are missing.',
  unknown_variables: 'Some variables are not used by this template.',
  components_required: 'This template has media or location parameters: send it with template.components.',
  template_not_supported: 'This connection sends free text only, not templates.',
  text_not_supported: 'This connection sends approved templates only, not free text.',
  connection_inactive: 'This connection cannot send right now.',
  rejected_by_provider: 'The message was refused by the messaging service.',
};

/** MagickVoice's own words for a delivery failure, by code. */
const FAILURE_MESSAGES: Readonly<Record<SimMessageFailureCode, string>> = {
  outside_service_window: 'The recipient has not messaged this number recently enough.',
  recipient_unavailable: 'The recipient could not be reached.',
  template_invalid: 'The template was not accepted with these values.',
  template_paused: 'The template is paused.',
  rate_limited: 'The message was refused for sending too fast.',
  connection_unavailable: 'The connection was not available.',
  provider_error: 'The messaging service could not send it.',
  unknown: 'The message failed.',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{6,14}$/;
const CHANNELS: readonly string[] = ['whatsapp', 'whatsapp_personal'];
const TEMPLATE_STATUSES: readonly string[] = ['approved', 'pending', 'rejected', 'disabled', 'draft'];
const PARAMETER_TYPES: readonly string[] = ['text', 'image', 'video', 'document', 'location', 'currency', 'date_time'];
const RANK: Record<SimMessageStatus, number> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };
/** The capability each channel needs on top of `messaging` (MagickVoice's `PROVIDER_CAPABILITY`). */
const CHANNEL_CAPABILITY: Record<string, string> = { whatsapp: 'messaging.whatsapp', whatsapp_personal: 'messaging.whatsapp_personal' };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): string | undefined =>
  Object.keys(value).find((k) => !allowed.includes(k));

export function refusal(status: number, code: string, message: string, details?: Record<string, unknown>): SimApiRefusal {
  return { ok: false, status, code, message, ...(details ? { details } : {}) };
}
/** MagickVoice's 400 for a request that fails its schema: the failing field paths, never the values. */
const invalidFields = (fields: string[], message = 'The request is not valid.'): SimApiRefusal =>
  refusal(400, 'invalid_request', message, { fields: [...new Set(fields)] });
/** How long a 429 asks the caller to wait: `Retry-After` and `details.retry_after_seconds`, as MagickVoice's rate limit says. */
export const SIM_RETRY_AFTER_SECONDS = 30;

/** MagickVoice's per-key rate limit: 429 `rate_limited`, with how long to wait. */
export const rateLimited = (): SimApiRefusal =>
  refusal(429, 'rate_limited', 'Too many requests for this key. Try again later.', { retry_after_seconds: SIM_RETRY_AFTER_SECONDS });

/** What a spec can script for one send, answered in place of the next send's own answer. */
export const SIM_SEND_FAILURES = ['rate_limited', 'service_unavailable', 'internal_error', 'rejected_by_provider'] as const;
export type SimSendFailure = (typeof SIM_SEND_FAILURES)[number];

function scriptedFailure(failure: SimSendFailure): SimApiRefusal {
  switch (failure) {
    case 'rate_limited': return rateLimited();
    case 'service_unavailable': return refusal(503, 'service_unavailable', 'The service is temporarily unavailable. Try again shortly.');
    case 'internal_error': return refusal(500, 'internal_error', 'Something went wrong on our side.');
    case 'rejected_by_provider': return unprocessable('rejected_by_provider');
  }
}

const unprocessable = (reason: SimValidationReason, extra: Record<string, unknown> = {}): SimApiRefusal =>
  refusal(422, 'validation_failed', SIM_VALIDATION_MESSAGES[reason], { reason, ...extra });

/** MagickVoice's opaque keyset cursor: base64url JSON `{ v: 1, k: [created_at, id] }`. */
const encodeCursor = (key: [string, string]): string => Buffer.from(JSON.stringify({ v: 1, k: key }), 'utf8').toString('base64url');
function decodeCursor(cursor: string): [string, string] | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!isObject(parsed) || parsed['v'] !== 1 || !Array.isArray(parsed['k']) || parsed['k'].length !== 2) return null;
    const [at, id] = parsed['k'] as unknown[];
    return typeof at === 'string' && typeof id === 'string' ? [at, id] : null;
  } catch {
    return null;
  }
}

/** `limit` as MagickVoice reads it: 1–100, default 25, blank as unset. */
function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return 25;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/** The failing field paths of a raw `template.components`, as MagickVoice's schema reports them. */
function componentFields(components: unknown): string[] {
  const base = 'template.components';
  if (!Array.isArray(components) || components.length > 12) return [base];
  const fields: string[] = [];
  components.forEach((component, i) => {
    const at = `${base}.${i}`;
    if (!isObject(component)) return void fields.push(at);
    if (!['header', 'body', 'button'].includes(component['type'] as string)) fields.push(`${at}.type`);
    if (component['sub_type'] !== undefined && !isString(component['sub_type'], 0, 32)) fields.push(`${at}.sub_type`);
    const index = component['index'];
    if (index !== undefined && !(Number.isInteger(index) && (index as number) >= 0 && (index as number) <= 9)) fields.push(`${at}.index`);
    const params = component['parameters'];
    if (!Array.isArray(params) || params.length > 20) fields.push(`${at}.parameters`);
    else {
      params.forEach((p, j) => {
        const pat = `${at}.parameters.${j}`;
        if (!isObject(p)) return void fields.push(pat);
        if (!PARAMETER_TYPES.includes(p['type'] as string)) fields.push(`${pat}.type`);
        if (p['text'] !== undefined && !isString(p['text'], 0, 1024)) fields.push(`${pat}.text`);
        if (p['parameter_name'] !== undefined && !isString(p['parameter_name'], 0, 255)) fields.push(`${pat}.parameter_name`);
        for (const media of ['image', 'video', 'document', 'currency', 'date_time', 'location']) {
          if (p[media] !== undefined && !isObject(p[media])) fields.push(`${pat}.${media}`);
        }
        if (onlyKeys(p, ['type', 'text', 'parameter_name', 'image', 'video', 'document', 'currency', 'date_time', 'location']) !== undefined) fields.push(pat);
      });
    }
    if (onlyKeys(component, ['type', 'sub_type', 'index', 'parameters']) !== undefined) fields.push(at);
  });
  return fields;
}

/**
 * The request schema's checks on a send body, which MagickVoice makes (after the scope) before the
 * `Idempotency-Key`, so a 400 here is neither claimed nor stored: the shape, E.164, a UUID
 * `connection_id`, exactly one of `template` or `text`, not both `variables` and `components`.
 * Null when it passes.
 */
export function validateSendBody(body: unknown): SimApiRefusal | null {
  if (!isObject(body)) return invalidFields(['(body)']);
  const fields: string[] = [];
  if (typeof body['connection_id'] !== 'string' || !UUID.test(body['connection_id'])) fields.push('connection_id');
  if (typeof body['to'] !== 'string' || !E164.test(body['to'])) fields.push('to');
  const t = body['template'];
  if (t !== undefined) {
    if (!isObject(t)) fields.push('template');
    else {
      if (!isString(t['name'], 1, 255)) fields.push('template.name');
      if (!isString(t['language'], 1, 10)) fields.push('template.language');
      const vars = t['variables'];
      if (vars !== undefined) {
        if (!isObject(vars)) fields.push('template.variables');
        else for (const [k, v] of Object.entries(vars)) if (!isString(v, 0, 1024)) fields.push(`template.variables.${k}`);
      }
      if (t['components'] !== undefined) fields.push(...componentFields(t['components']));
      if (onlyKeys(t, ['name', 'language', 'variables', 'components']) !== undefined) fields.push('template');
    }
  }
  if (body['text'] !== undefined && !isString(body['text'], 1, 4096)) fields.push('text');
  // An unknown field does not stop the cross-field rules below; a bad field does (the schema's order).
  const unknown = onlyKeys(body, ['connection_id', 'to', 'template', 'text']) !== undefined;
  if (unknown) fields.push('(body)');
  if (fields.length > 0 && !(unknown && fields.length === 1)) return invalidFields(fields);
  if ((body['template'] === undefined) === (body['text'] === undefined)) fields.push('template');
  if (isObject(t) && t['variables'] !== undefined && t['components'] !== undefined) fields.push('template.components');
  return fields.length > 0 ? invalidFields(fields) : null;
}

/** MagickVoice's check of `template.variables` against a template's parameters (names only, never values). */
function variablesProblem(parameters: SimTemplateParameter[], variables: Record<string, string>): SimApiRefusal | null {
  if (parameters.some((p) => p.variable === null)) return unprocessable('components_required', { field: 'template.components' });
  const expected = new Set(parameters.map((p) => p.variable as string));
  const missing = [...expected].filter((v) => !Object.hasOwn(variables, v));
  if (missing.length > 0) return unprocessable('missing_variables', { field: 'template.variables', variables: missing });
  const unknown = Object.keys(variables).filter((v) => !expected.has(v)).sort();
  if (unknown.length > 0) return unprocessable('unknown_variables', { field: 'template.variables', variables: unknown });
  return null;
}

/** A UUID-shaped id from a prefix and a number (`c0000000-0000-4000-8000-000000000001`). */
export const simUuid = (prefix: string, n: number): string => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The connection a key starts with unless the spec scripts its own: one active WhatsApp Business number. */
export const SIM_DEFAULT_CONNECTION: Readonly<SimConnection> = Object.freeze({
  id: simUuid('c0000000', 1),
  channel: 'whatsapp',
  name: 'Collections WhatsApp',
  status: 'active',
  phone_number: '+919800000001',
  created_at: '2026-01-01T00:00:01.000Z',
  updated_at: '2026-01-01T00:00:01.000Z',
});

export type SimConnectionInput = Partial<SimConnection> & { id: string };
export type SimTemplateInput = Partial<Omit<SimTemplate, 'parameters'>> & {
  name: string;
  parameters?: Array<Partial<SimTemplateParameter> & { variable: string | null }>;
};

/**
 * One MagickVoice account's messaging: what a key's sends and reads see. Message ids come from
 * `nextId`, shared by every account in the simulator, so an id names one message suite-wide.
 */
export class SimMessaging {
  readonly connections: SimConnection[] = [];
  readonly templates: SimTemplate[] = [];
  readonly messages: SimMessage[] = [];
  /** Sends left before 402 `insufficient_credits`; null is unlimited. */
  credits: number | null = null;
  /** Failures scripted for the next sends, one each, in order (`failNextSend`). */
  private readonly sendFailures: SimSendFailure[] = [];

  /** The next send that gets past the body's shape is answered `failure` instead, once. */
  failNextSend(failure: SimSendFailure): void {
    if (!SIM_SEND_FAILURES.includes(failure)) throw new Error(`e2e sim: unknown send failure ${String(failure)}`);
    this.sendFailures.push(failure);
  }
  /** The messaging service's de-duplication (never expires): send key -> message id. */
  private readonly bindings = new Map<string, string>();
  constructor(private readonly nextId: () => number, private readonly now: () => Date = () => new Date()) {}

  addConnection(input: SimConnectionInput): SimConnection {
    if (!UUID.test(input.id)) throw new Error('e2e sim: a connection id is a UUID, as a send\'s connection_id must be');
    if (this.connections.some((c) => c.id === input.id)) throw new Error(`e2e sim: connection ${input.id} is already there`);
    const at = this.iso();
    const connection: SimConnection = {
      channel: 'whatsapp', name: 'WhatsApp Business', status: 'active', phone_number: null, created_at: at, updated_at: at, ...input,
    };
    this.connections.push(connection);
    return structuredClone(connection);
  }

  addTemplate(input: SimTemplateInput): SimTemplate {
    const at = this.iso();
    const template: SimTemplate = {
      id: simUuid('7e000000', this.nextId()),
      channel: 'whatsapp',
      language: 'en',
      category: 'utility',
      status: 'approved',
      header_format: null,
      requires_media_header: false,
      created_at: at,
      updated_at: at,
      ...input,
      parameters: (input.parameters ?? []).map((p) => ({
        component: 'body', type: p.variable === null ? 'image' : 'text', position: null, name: p.variable, example: null,
        button_index: null, button_sub_type: null, ...p,
      })),
    };
    if (this.templates.some((t) => t.id === template.id)) throw new Error(`e2e sim: template ${template.id} is already there`);
    this.templates.push(template);
    return structuredClone(template);
  }

  getMessage(id: string): SimMessage | undefined {
    const message = this.messages.find((m) => m.id === id);
    return message === undefined ? undefined : structuredClone(message);
  }

  /**
   * Moves a message on, as the provider's callbacks would: `queued` -> `sent` -> `delivered` ->
   * `read` (a step may be skipped; the skipped steps' timestamps are filled in), or `failed` from
   * `queued` or `sent`, with a failure code. Only forward, as MagickVoice's statuses move: any other
   * move throws, so a spec cannot script what MagickVoice never reports.
   */
  setMessageStatus(id: string, status: SimMessageStatus, failure?: SimMessageFailureCode): SimMessage {
    const message = this.messages.find((m) => m.id === id);
    if (!message) throw new Error(`e2e sim: no message ${id}`);
    if (!SIM_MESSAGE_STATUSES.includes(status)) throw new Error(`e2e sim: unknown message status ${String(status)}`);
    const from = message.status;
    const at = this.iso();
    if (status === 'failed') {
      if (from !== 'queued' && from !== 'sent') throw new Error(`e2e sim: a ${from} message cannot become failed`);
      const code = failure ?? 'unknown';
      if (!SIM_MESSAGE_FAILURE_CODES.includes(code)) throw new Error(`e2e sim: unknown failure code ${String(code)}`);
      message.status = 'failed';
      message.failure = { code, message: FAILURE_MESSAGES[code] };
      message.failed_at = at;
    } else {
      if (failure !== undefined) throw new Error('e2e sim: a failure goes only with status failed');
      if (from === 'failed' || RANK[status] <= RANK[from]) throw new Error(`e2e sim: a ${from} message cannot move to ${status}`);
      message.status = status;
      message.sent_at ??= at;
      if (RANK[status] >= RANK.delivered) message.delivered_at ??= at;
      if (status === 'read') message.read_at ??= at;
    }
    message.updated_at = at;
    return structuredClone(message);
  }

  // ── What the API answers ──

  listConnections(query: Record<string, string>): SimOutcome<SimPage<SimConnection>> {
    return this.list(query, { channel: (v) => CHANNELS.includes(v) }, this.connections, (c, f) =>
      f['channel'] === undefined || c.channel === f['channel']);
  }

  getConnection(id: string): SimOutcome<SimConnection> {
    const c = this.connections.find((x) => x.id === id);
    return c ? { ok: true, value: structuredClone(c) } : refusal(404, 'not_found', 'No such connection.');
  }

  listTemplates(query: Record<string, string>): SimOutcome<SimPage<SimTemplate>> {
    return this.list(
      query,
      { language: (v) => isString(v, 1, 10), status: (v) => TEMPLATE_STATUSES.includes(v) },
      this.templates,
      (t, f) => (f['language'] === undefined || t.language === f['language']) && (f['status'] === undefined || t.status === f['status']),
    );
  }

  getTemplate(id: string): SimOutcome<SimTemplate> {
    const t = this.templates.find((x) => x.id === id);
    return t ? { ok: true, value: structuredClone(t) } : refusal(404, 'not_found', 'No such template.');
  }

  listMessages(query: Record<string, string>): SimOutcome<SimPage<SimMessage>> {
    return this.list(
      query,
      {
        connection_id: (v) => UUID.test(v),
        status: (v) => (SIM_MESSAGE_STATUSES as readonly string[]).includes(v),
        to: (v) => E164.test(v),
      },
      this.messages,
      (m, f) => (f['connection_id'] === undefined || m.connection_id === f['connection_id'])
        && (f['status'] === undefined || m.status === f['status'])
        && (f['to'] === undefined || m.to === f['to']),
    );
  }

  retrieveMessage(id: string): SimOutcome<SimMessage> {
    const m = this.messages.find((x) => x.id === id);
    return m ? { ok: true, value: structuredClone(m) } : refusal(404, 'not_found', 'No such message.');
  }

  /**
   * `POST /messages` for a body that passed {@link validateSendBody} and whose key was claimed, in
   * MagickVoice's order: the connection (404), the capabilities `messaging` and the channel's (403
   * `capability_disabled`), then 422 `connection_inactive`, the channel (`text_not_supported` /
   * `template_not_supported`), the template by name and language (`template_not_found`,
   * `template_not_approved`), its variables (`components_required`, `missing_variables`,
   * `unknown_variables`, the keys named, never values), and only then the credits (402).
   * Accepted: a `queued` message. A `sendKey` that already recorded a message answers that message
   * again (`replayed`), as MagickVoice's messaging service does past the 24-hour key store.
   */
  send(body: unknown, capabilities: Record<string, boolean>, sendKey: string): SimOutcome<SimMessage> {
    const shape = validateSendBody(body);
    if (shape !== null) return shape;
    const failure = this.sendFailures.shift();
    if (failure !== undefined) return scriptedFailure(failure);
    const req = body as {
      connection_id: string;
      to: string;
      text?: string;
      template?: { name: string; language: string; variables?: Record<string, string>; components?: unknown[] };
    };
    const connection = this.connections.find((c) => c.id === req.connection_id);
    if (!connection) return refusal(404, 'not_found', 'No such connection.');
    for (const capability of ['messaging', CHANNEL_CAPABILITY[connection.channel] ?? 'messaging']) {
      if (capabilities[capability] === false) {
        return refusal(403, 'capability_disabled', 'This messaging channel is not enabled for this account.', { capability });
      }
    }
    if (connection.status !== 'active') return unprocessable('connection_inactive');
    if (req.text !== undefined && connection.channel === 'whatsapp') return unprocessable('text_not_supported', { field: 'text' });
    if (req.template !== undefined && connection.channel !== 'whatsapp') return unprocessable('template_not_supported', { field: 'template' });
    if (req.template !== undefined) {
      const { name, language } = req.template;
      const template = this.templates.find((t) => t.name === name && t.language === language);
      if (!template) return unprocessable('template_not_found', { field: 'template' });
      if (template.status !== 'approved') return unprocessable('template_not_approved', { field: 'template' });
      if (req.template.components === undefined) {
        const problem = variablesProblem(template.parameters, req.template.variables ?? {});
        if (problem !== null) return problem;
      }
    }
    if (this.credits !== null && this.credits < 1) {
      return refusal(402, 'insufficient_credits', 'There are not enough credits for this request.');
    }
    const boundId = this.bindings.get(sendKey);
    const bound = boundId === undefined ? undefined : this.messages.find((m) => m.id === boundId);
    if (bound !== undefined) return { ok: true, value: structuredClone(bound), replayed: true };
    if (this.credits !== null) this.credits -= 1;
    const at = this.iso();
    const message: SimMessage = {
      id: simUuid('3e000000', this.nextId()),
      connection_id: connection.id,
      channel: connection.channel,
      to: req.to,
      type: req.template === undefined ? 'text' : 'template',
      template: req.template === undefined ? null : { name: req.template.name, language: req.template.language },
      status: 'queued',
      failure: null,
      created_at: at,
      updated_at: at,
      sent_at: null,
      delivered_at: null,
      read_at: null,
      failed_at: null,
    };
    this.messages.push(message);
    this.bindings.set(sendKey, message.id);
    return { ok: true, value: structuredClone(message) };
  }

  /**
   * A list as MagickVoice answers it: the query checked (an unknown parameter is `(body)`, each
   * bad value its own field), then newest first by (`created_at`, `id`), paged by keyset.
   */
  private list<T extends { created_at: string; id: string }>(
    query: Record<string, string>,
    filters: Record<string, (value: string) => boolean>,
    items: T[],
    keep: (item: T, filters: Record<string, string | undefined>) => boolean,
  ): SimOutcome<SimPage<T>> {
    const fields: string[] = [];
    if (query['cursor'] !== undefined && !isString(query['cursor'], 1, 1024)) fields.push('cursor');
    const limit = parseLimit(query['limit']);
    if (limit === null) fields.push('limit');
    for (const [name, ok] of Object.entries(filters)) if (query[name] !== undefined && !ok(query[name]!)) fields.push(name);
    if (onlyKeys(query, ['cursor', 'limit', ...Object.keys(filters)]) !== undefined) fields.push('(body)');
    if (fields.length > 0 || limit === null) return invalidFields(fields);
    let after: [string, string] | null = null;
    if (query['cursor'] !== undefined) {
      after = decodeCursor(query['cursor']);
      if (after === null) return invalidFields(['cursor'], 'cursor is not valid; pass back a next_cursor exactly as it was returned');
    }
    const sorted = items
      .filter((item) => keep(item, query))
      .sort((a, b) => (a.created_at !== b.created_at ? (a.created_at < b.created_at ? 1 : -1) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const start = after === null ? 0 : sorted.findIndex((r) => r.created_at < after[0] || (r.created_at === after[0] && r.id < after[1]));
    const rest = start < 0 ? [] : sorted.slice(start, start + limit + 1);
    const served = rest.slice(0, limit);
    const last = served[served.length - 1];
    const next = rest.length > limit && last !== undefined ? encodeCursor([last.created_at, last.id]) : null;
    return { ok: true, value: { data: structuredClone(served), next_cursor: next } };
  }

  private iso(): string {
    return this.now().toISOString();
  }
}
