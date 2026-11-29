/*
 * The fake MagickVoice transport (docs/integrations.md §3, MV15): tests and the e2e stack use it
 * in place of `magickvoice-fetch-transport.ts` (`AGENCY_MAGICKVOICE_TRANSPORT=fake`). It makes no
 * network call. It is scriptable and it records what it was asked:
 *
 *  - `me(key)`: the identity set for that key (`setIdentity`), else the default identity (one
 *    integration, "Agency link" on the "Collections" account, whatever the key), unless the key
 *    was told to fail (`failKey`), the next call was (`failNext`), or unknown keys are refused
 *    (`refuseUnknownKeys`, `unauthenticated`).
 *  - `listConnections` / `getConnection`, `listTemplates` / `getTemplate`: what was scripted for
 *    the key (`setConnections`, `setTemplates`), else the default (`setDefaultConnections`,
 *    `setDefaultTemplates`; none until set), filtered as the API filters (`channel`; `language`,
 *    `status`) and paged by `limit` with an opaque cursor. An unknown id is `not_found`.
 *  - `sendMessage(key, request)`: a message `fake_<n>`, `queued` (or the status set by
 *    `acceptAs`), unless told to fail, in MagickVoice's order (MV76): the key claimed, then the
 *    checks, the credits last. **Idempotency as MagickVoice keeps it:** every answer below 500 but
 *    402, 409 and 429 is stored for its key and replayed for the same request (a message with
 *    `replayed: true`, its status as it stands; a stored refusal thrown again), and the same key
 *    with another request is `409 idempotency_key_reused`. The checks, where scripted: an unknown
 *    connection `404 not_found`, the channel off (`disableMessaging`) `403 capability_disabled`,
 *    an inactive connection `422 connection_inactive`, a personal number `template_not_supported`;
 *    an unknown template `template_not_found`, one not approved `template_not_approved`, a media
 *    parameter `components_required`, a missing then an unknown variable (the keys named), each a
 *    `422 validation_failed` with `details.reason`; out of credits (`setOutOfCredits`) `402
 *    insufficient_credits`, not stored.
 *  - `retrieveMessage(key, id)`: the message as it stands, to any key of the account that sent it
 *    (its identity's account); `moveMessage(id, status, failure?)` moves it, forward only (`queued →
 *    sent → delivered → read`, or `failed`), as MagickVoice's does. An unknown id, or another
 *    account's message, is `not_found`.
 *  - Failures: `failKey` (every call with a key), `failNext` (the next call, or the next call of
 *    one method), queued in order.
 *
 * Every call is kept in `calls`, the key as its prefix only, so a test can assert what reached
 * MagickVoice and in what order without the full key ever being written anywhere. Both records are
 * bounded (the latest `maxRecordedCalls` calls, the latest `maxIdempotencyKeys` keys), as the SDK's
 * fake bounds its own, so a long-lived process that runs the fake does not grow without end.
 */
import { MAGICKVOICE_KEY_PREFIX_LENGTH } from '@magick-agency/contracts/api/agency/integrations';
import {
  MAGICKVOICE_ERROR_TABLE,
  IntegrationTransportError,
  type IntegrationConnection,
  type IntegrationIdentity,
  type IntegrationMessage,
  type IntegrationPage,
  type IntegrationPageQuery,
  type IntegrationResponse,
  type IntegrationSendMessageRequest,
  type IntegrationSendMessageResult,
  type IntegrationTemplate,
  type IntegrationTemplateParameter,
  type IntegrationTransport,
  type MagickVoiceErrorCode,
  type IntegrationMessageStatus,
  type IntegrationValidationReason,
} from './integration-transport.js';

/** The port's operations, as the fake records them. */
export type FakeTransportMethod =
  | 'me' | 'listConnections' | 'getConnection' | 'listTemplates' | 'getTemplate' | 'sendMessage' | 'retrieveMessage';

export interface FakeTransportCall {
  method: FakeTransportMethod;
  keyPrefix: string;
  /** `sendMessage`'s request, as sent. */
  request?: IntegrationSendMessageRequest;
  /** A list's query, or the id a `get…` / `retrieveMessage` asked for. */
  query?: Record<string, unknown>;
  id?: string;
}

/**
 * The capabilities MagickVoice's `/me` answers: its whole catalogue of features, by dotted key
 * (`docs/integrations.md` MV17), as a newly made tenant with integrations switched on has them.
 */
export const FAKE_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  calls: true,
  'calls.analytics': true,
  'calls.recording': true,
  'calls.dialer': false,
  'calls.dialer.analytics': false,
  sip: false,
  messaging: true,
  'messaging.whatsapp': true,
  'messaging.telegram': true,
  'messaging.email': true,
  'messaging.whatsapp_personal': false,
  'messaging.whatsapp_personal_groups': false,
  ivr: true,
  campaigns: true,
  scheduling: true,
  automations: true,
  'automations.branching': false,
  knowledge_bases: false,
  escalation: false,
  integrations: true,
});

/** A default identity, the one the fake answers for a key it was told nothing about. */
export function fakeIdentity(overrides: Partial<IntegrationIdentity> = {}, apiKey = 'mvk_live_000000'): IntegrationIdentity {
  return {
    integration: { id: 'int_fake_1', name: 'Agency link' },
    key: { id: 'key_fake_1', prefix: apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH) },
    scopes: ['messaging.send', 'messaging.read'],
    account: { id: 'acc_fake_1', name: 'Collections' },
    tenant: { id: 'ten_fake_1', name: 'Acme' },
    capabilities: { ...FAKE_CAPABILITIES },
    ...overrides,
  };
}

/** A connection as `GET /connections` lists one: an active WhatsApp Business number by default. */
export function fakeConnection(overrides: Partial<IntegrationConnection> = {}): IntegrationConnection {
  return {
    id: '7b1c2d3e-0000-4000-8000-000000000001', channel: 'whatsapp', name: 'Collections WhatsApp', status: 'active',
    phone_number: '+919800000099', created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

/** A body text parameter `{{n}}` (`variable` `"n"`), as a template lists it. */
export function fakeBodyParameter(position: number, example: string | null = null): IntegrationTemplateParameter {
  return { component: 'body', type: 'text', position, name: null, example, variable: String(position), button_index: null, button_sub_type: null };
}

/** An approved English template with one body parameter `{{1}}` by default. */
export function fakeTemplate(overrides: Partial<IntegrationTemplate> = {}): IntegrationTemplate {
  return {
    id: 'tpl_fake_1', channel: 'whatsapp', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved',
    header_format: null, requires_media_header: false, parameters: [fakeBodyParameter(1, 'Ravi')],
    created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

/** The `Retry-After` the fake's `rate_limited` carries, as MagickVoice's 429 always carries one. */
export const FAKE_RETRY_AFTER_S = 30;

/** An `IntegrationTransportError` as the fetch adapter would raise it for `code`. */
export function fakeTransportError(code: MagickVoiceErrorCode, extra: {
  status?: number | null;
  retryAfterSeconds?: number | null;
  validationReason?: IntegrationValidationReason | null;
  variables?: string[] | null;
} = {}): IntegrationTransportError {
  const status = extra.status !== undefined ? extra.status : fakeStatus(code);
  return new IntegrationTransportError({
    code,
    message: `fake ${code}`,
    status,
    requestId: status === null ? null : 'req_fake',
    // As the fetch adapter and the SDK mark them (the contract's table); `unexpected_response` by its status.
    retryable: code === 'unexpected_response'
      ? status !== null && (status >= 500 || status === 429)
      : MAGICKVOICE_ERROR_TABLE[code].retryable,
    // MagickVoice's 429 always carries `Retry-After` (MV76): the fake's says 30 s unless told otherwise.
    retryAfterSeconds: extra.retryAfterSeconds !== undefined ? extra.retryAfterSeconds : code === 'rate_limited' ? FAKE_RETRY_AFTER_S : null,
    validationReason: extra.validationReason ?? null,
    variables: extra.variables ?? null,
  });
}

/** A `422 validation_failed` with `details.reason` (MV68), as the fetch adapter raises it. */
export function fakeValidationError(reason: IntegrationValidationReason, variables: string[] | null = null): IntegrationTransportError {
  return fakeTransportError('validation_failed', { validationReason: reason, variables });
}

/** The contract's statuses; `unexpected_response`, which has none of its own, as a gateway's 502. */
const fakeStatus = (code: MagickVoiceErrorCode): number | null =>
  code === 'unexpected_response' ? 502 : MAGICKVOICE_ERROR_TABLE[code].status;

export interface FakeIntegrationTransportOptions {
  /** `calls` keeps the latest this many. Default 1000. */
  maxRecordedCalls?: number;
  /** The replay store (and the messages) keeps the latest this many idempotency keys. Default 1000. */
  maxIdempotencyKeys?: number;
}

/** The order a message's status moves in; `failed` is reached from `queued` or `sent` only. */
export const MESSAGE_STATUS_RANK: Readonly<Record<IntegrationMessageStatus, number>> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/**
 * Whether MagickVoice moves a message from `from` to `to`: forward only (`queued → sent → delivered
 * → read`, a step may be skipped), or `failed` from `queued` or `sent`; nothing leaves `read` or `failed`.
 * The e2e simulator moves its messages by this rule too.
 */
export function movesForward(from: IntegrationMessageStatus, to: IntegrationMessageStatus): boolean {
  if (from === 'read' || from === 'failed') return false;
  return to === 'failed' ? MESSAGE_STATUS_RANK[from] <= MESSAGE_STATUS_RANK.sent : MESSAGE_STATUS_RANK[to] > MESSAGE_STATUS_RANK[from];
}

/** What MagickVoice's 422 names when a send's `template.variables` do not fit the template's parameters. */
export interface TemplateVariablesProblem {
  reason: Extract<IntegrationValidationReason, 'components_required' | 'missing_variables' | 'unknown_variables'>;
  /** The keys named (missing, or unknown and sorted), never values; null for `components_required`. */
  variables: string[] | null;
}

/**
 * MagickVoice's check of `template.variables` against a template's parameters, in its order: a
 * media or location parameter needs `components`, then the missing keys, then the unknown ones.
 * Null when they fit. The e2e simulator checks its sends by this rule too.
 */
export function templateVariablesProblem(
  parameters: readonly Pick<IntegrationTemplateParameter, 'variable'>[],
  variables: Readonly<Record<string, string>>,
): TemplateVariablesProblem | null {
  if (parameters.some((p) => p.variable === null)) return { reason: 'components_required', variables: null };
  const wanted = new Set(parameters.map((p) => p.variable!));
  const missing = [...wanted].filter((k) => !Object.hasOwn(variables, k));
  if (missing.length > 0) return { reason: 'missing_variables', variables: missing };
  const unknown = Object.keys(variables).filter((k) => !wanted.has(k)).sort();
  if (unknown.length > 0) return { reason: 'unknown_variables', variables: unknown };
  return null;
}

/**
 * One claimed idempotency key's stored answer (MV76): the message made, or the refusal stored
 * (every answer below 500 but 402, 409 and 429, as MagickVoice stores it), replayed for the same
 * request under the same key.
 */
interface StoredMessage {
  apiKey: string;
  /** The request's own bytes, as the replay compares them. */
  fingerprint: string;
  message: IntegrationMessage | null;
  error: IntegrationTransportError | null;
}

/** Whether MagickVoice stores an answer of `status` for its key: below 500, but not 402, 409 or 429. */
export function storedForReplay(status: number | null): boolean {
  return status !== null && status < 500 && status !== 402 && status !== 409 && status !== 429;
}

export class FakeIntegrationTransport implements IntegrationTransport {
  /** The calls received, in order (the latest `maxRecordedCalls`). */
  readonly calls: FakeTransportCall[] = [];
  private readonly maxRecordedCalls: number;
  private readonly maxIdempotencyKeys: number;
  private sentCount = 0;
  private readonly identities = new Map<string, IntegrationIdentity>();
  private readonly keyErrors = new Map<string, IntegrationTransportError>();
  private readonly queued: Array<{ error: IntegrationTransportError; method: FakeTransportMethod | null }> = [];
  /** Idempotency key → the message it made. */
  private readonly byKey = new Map<string, StoredMessage>();
  /** Message id → the idempotency key that made it. */
  private readonly byId = new Map<string, string>();
  private readonly connections = new Map<string, IntegrationConnection[]>();
  private readonly templates = new Map<string, IntegrationTemplate[]>();
  private defaultConnections: IntegrationConnection[] = [];
  private defaultTemplates: IntegrationTemplate[] = [];
  private acceptStatus: IntegrationMessageStatus = 'queued';
  private defaultIdentity: IntegrationIdentity = fakeIdentity();
  private refuseUnknown = false;
  /** Keys whose account has its messaging channel switched off (`403 capability_disabled`). */
  private readonly channelOff = new Set<string>();
  /** Keys whose account is out of credits (`402 insufficient_credits`, never stored). */
  private readonly noCredits = new Set<string>();

  /** This key's account has WhatsApp messaging switched off (on: `false`). */
  disableMessaging(apiKey: string, off = true): void {
    if (off) this.channelOff.add(apiKey);
    else this.channelOff.delete(apiKey);
  }

  /** This key's account is out of credits (a top-up: `false`). The refusal is not stored for its key. */
  setOutOfCredits(apiKey: string, out = true): void {
    if (out) this.noCredits.add(apiKey);
    else this.noCredits.delete(apiKey);
  }

  constructor(options: FakeIntegrationTransportOptions = {}) {
    this.maxRecordedCalls = options.maxRecordedCalls ?? 1000;
    this.maxIdempotencyKeys = options.maxIdempotencyKeys ?? 1000;
  }

  /** What `me` answers for this key (until `failKey` or `clearKey`). */
  setIdentity(apiKey: string, identity: Partial<IntegrationIdentity> = {}): IntegrationIdentity {
    const full = fakeIdentity(identity, apiKey);
    this.identities.set(apiKey, full);
    this.keyErrors.delete(apiKey);
    return full;
  }

  /** What `me` answers for a key it was told nothing about. */
  setDefaultIdentity(identity: Partial<IntegrationIdentity>): void {
    this.defaultIdentity = fakeIdentity(identity);
  }

  /** The connections this key's account has. */
  setConnections(apiKey: string, connections: IntegrationConnection[]): void {
    this.connections.set(apiKey, structuredClone(connections));
  }

  /** The connections of a key with none set. */
  setDefaultConnections(connections: IntegrationConnection[]): void {
    this.defaultConnections = structuredClone(connections);
  }

  /** The templates this key's account has; `sendMessage` then checks a message against them. */
  setTemplates(apiKey: string, templates: IntegrationTemplate[]): void {
    this.templates.set(apiKey, structuredClone(templates));
  }

  /** The templates of a key with none set. */
  setDefaultTemplates(templates: IntegrationTemplate[]): void {
    this.defaultTemplates = structuredClone(templates);
  }

  /** The status a new message is accepted with (MagickVoice answers `queued`). */
  acceptAs(status: IntegrationMessageStatus): void {
    this.acceptStatus = status;
  }

  /** Every call with this key fails with `error` (a code, or the error itself). */
  failKey(apiKey: string, error: MagickVoiceErrorCode | IntegrationTransportError): void {
    this.keyErrors.set(apiKey, typeof error === 'string' ? fakeTransportError(error) : error);
  }

  clearKey(apiKey: string): void {
    this.keyErrors.delete(apiKey);
    this.identities.delete(apiKey);
  }

  /** The next call (of `method`, when given), whatever its key, fails with `error`. Queued in order. */
  failNext(error: MagickVoiceErrorCode | IntegrationTransportError, method: FakeTransportMethod | null = null): void {
    this.queued.push({ error: typeof error === 'string' ? fakeTransportError(error) : error, method });
  }

  /** A key with no identity set is refused `unauthenticated` (off: answered with the default). */
  refuseUnknownKeys(on = true): void {
    this.refuseUnknown = on;
  }

  /**
   * Move message `id` to `status`, as MagickVoice's provider callbacks would: forward only, so a
   * move back (or out of `read` or `failed`) is ignored. `failed` takes its failure.
   */
  moveMessage(id: string, status: IntegrationMessageStatus, failure: { code: string; message: string } | null = null): IntegrationMessage | null {
    const key = this.byId.get(id);
    const stored = key === undefined ? undefined : this.byKey.get(key);
    if (!stored?.message) return null;
    const m = stored.message;
    if (!movesForward(m.status as IntegrationMessageStatus, status)) return structuredClone(m);
    const at = new Date().toISOString();
    m.status = status;
    m.updated_at = at;
    if (status === 'sent' || (status !== 'failed' && m.sent_at === null)) m.sent_at ??= at;
    if (status === 'delivered' || status === 'read') m.delivered_at ??= at;
    if (status === 'read') m.read_at = at;
    if (status === 'failed') {
      m.failed_at = at;
      m.failure = failure ?? { code: 'unknown', message: 'fake failure' };
    }
    return structuredClone(m);
  }

  /** The messages sent, oldest first (the latest `maxIdempotencyKeys`). */
  messages(): IntegrationMessage[] {
    return [...this.byKey.values()].flatMap((e) => (e.message ? [structuredClone(e.message)] : []));
  }

  reset(): void {
    this.calls.length = 0;
    this.identities.clear();
    this.keyErrors.clear();
    this.queued.length = 0;
    this.byKey.clear();
    this.byId.clear();
    this.connections.clear();
    this.templates.clear();
    this.defaultConnections = [];
    this.defaultTemplates = [];
    this.acceptStatus = 'queued';
    this.sentCount = 0;
    this.defaultIdentity = fakeIdentity();
    this.refuseUnknown = false;
    this.channelOff.clear();
    this.noCredits.clear();
  }

  async me(apiKey: string): Promise<IntegrationIdentity> {
    this.record({ method: 'me', keyPrefix: prefixOf(apiKey) });
    this.throwIfScripted(apiKey, 'me');
    const known = this.identities.get(apiKey);
    if (known) return structuredClone(known);
    if (this.refuseUnknown) throw fakeTransportError('unauthenticated');
    return { ...structuredClone(this.defaultIdentity), key: { id: this.defaultIdentity.key.id, prefix: prefixOf(apiKey) } };
  }

  async listConnections(apiKey: string, query: IntegrationPageQuery & { channel?: string } = {}): Promise<IntegrationPage<IntegrationConnection>> {
    this.record({ method: 'listConnections', keyPrefix: prefixOf(apiKey), query: { ...query } });
    this.throwIfScripted(apiKey, 'listConnections');
    const all = this.connectionsOf(apiKey).filter((c) => query.channel === undefined || c.channel === query.channel);
    return paged(all, query);
  }

  async getConnection(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationConnection>> {
    this.record({ method: 'getConnection', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'getConnection');
    const found = this.connectionsOf(apiKey).find((c) => c.id === id);
    if (!found) throw fakeTransportError('not_found');
    return { data: structuredClone(found), requestId: 'req_fake' };
  }

  async listTemplates(apiKey: string, query: IntegrationPageQuery & { language?: string; status?: string } = {}): Promise<IntegrationPage<IntegrationTemplate>> {
    this.record({ method: 'listTemplates', keyPrefix: prefixOf(apiKey), query: { ...query } });
    this.throwIfScripted(apiKey, 'listTemplates');
    const all = this.templatesOf(apiKey)
      .filter((t) => (query.language === undefined || t.language === query.language) && (query.status === undefined || t.status === query.status));
    return paged(all, query);
  }

  async getTemplate(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationTemplate>> {
    this.record({ method: 'getTemplate', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'getTemplate');
    const found = this.templatesOf(apiKey).find((t) => t.id === id);
    if (!found) throw fakeTransportError('not_found');
    return { data: structuredClone(found), requestId: 'req_fake' };
  }

  /**
   * `POST /messages` in MagickVoice's order (MV76; its route as built): the scripted failures first
   * (what comes before the claim, never stored); then the Idempotency-Key is claimed: a stored
   * answer for it replays (the message, or the stored refusal) for the same request, and another
   * request under it is `409 idempotency_key_reused`. Then the checks: the connection `404`, the
   * channel switched off `403 capability_disabled`, `422 connection_inactive`, a personal number
   * `template_not_supported`, the template, its variables (missing before unknown), each stored
   * for the key; last the credits, `402 insufficient_credits`, NOT stored, so the same key sends
   * once the account is topped up.
   */
  async sendMessage(apiKey: string, request: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult> {
    this.record({ method: 'sendMessage', keyPrefix: prefixOf(apiKey), request: structuredClone(request) });
    this.throwIfScripted(apiKey, 'sendMessage');
    const fingerprint = JSON.stringify([request.connectionId, request.to, request.template.name, request.template.language,
      Object.entries(request.template.variables).sort(([x], [y]) => (x < y ? -1 : 1))]);
    const stored = this.byKey.get(request.idempotencyKey);
    if (stored && stored.apiKey === apiKey) {
      if (stored.fingerprint !== fingerprint) throw fakeTransportError('idempotency_key_reused');
      if (stored.error) throw stored.error;
      return { data: structuredClone(stored.message!), requestId: 'req_fake_original', replayed: true };
    }
    try {
      this.checkMessage(apiKey, request);
    } catch (err) {
      if (err instanceof IntegrationTransportError && storedForReplay(err.status)) {
        this.store(request.idempotencyKey, { apiKey, fingerprint, message: null, error: err });
      }
      throw err;
    }
    if (this.noCredits.has(apiKey)) throw fakeTransportError('insufficient_credits');
    this.sentCount += 1;
    const at = new Date().toISOString();
    const message: IntegrationMessage = {
      id: `fake_${this.sentCount}`, connection_id: request.connectionId, channel: 'whatsapp', to: request.to, type: 'template',
      template: { name: request.template.name, language: request.template.language },
      status: 'queued', failure: null, created_at: at, updated_at: at, sent_at: null, delivered_at: null, read_at: null, failed_at: null,
    };
    this.store(request.idempotencyKey, { apiKey, fingerprint, message, error: null });
    this.byId.set(message.id, request.idempotencyKey);
    if (this.acceptStatus !== 'queued') this.moveMessage(message.id, this.acceptStatus);
    return { data: structuredClone(this.byKey.get(request.idempotencyKey)!.message!), requestId: `req_fake_${this.sentCount}`, replayed: false };
  }

  async retrieveMessage(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationMessage>> {
    this.record({ method: 'retrieveMessage', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'retrieveMessage');
    const key = this.byId.get(id);
    const stored = key === undefined ? undefined : this.byKey.get(key);
    // Any key of the message's MagickVoice account reads it, as MagickVoice answers (a key replaced on
    // the same integration still follows its messages); another account's key does not.
    if (!stored?.message || this.accountOf(stored.apiKey) !== this.accountOf(apiKey)) throw fakeTransportError('not_found');
    return { data: structuredClone(stored.message), requestId: 'req_fake' };
  }

  /** The MagickVoice account a key acts on: its identity's, else the default identity's. */
  private accountOf(apiKey: string): string {
    return (this.identities.get(apiKey) ?? this.defaultIdentity).account.id;
  }

  /** Keep `entry` for its key, the oldest key forgotten past `maxIdempotencyKeys` (a Map keeps insertion order). */
  private store(idempotencyKey: string, entry: StoredMessage): void {
    this.byKey.set(idempotencyKey, entry);
    if (this.byKey.size > this.maxIdempotencyKeys) {
      const oldest = this.byKey.keys().next().value!;
      const gone = this.byKey.get(oldest)!.message;
      if (gone) this.byId.delete(gone.id);
      this.byKey.delete(oldest);
    }
  }

  private connectionsOf(apiKey: string): IntegrationConnection[] {
    return this.connections.get(apiKey) ?? this.defaultConnections;
  }

  private templatesOf(apiKey: string): IntegrationTemplate[] {
    return this.templates.get(apiKey) ?? this.defaultTemplates;
  }

  /**
   * The API's checks of a message after the claim, in its order (module note): the connection and
   * the channel where connections were scripted, the template and its variables where templates were.
   */
  private checkMessage(apiKey: string, request: IntegrationSendMessageRequest): void {
    const connections = this.connectionsOf(apiKey);
    if (connections.length > 0) {
      const connection = connections.find((c) => c.id === request.connectionId);
      if (!connection) throw fakeTransportError('not_found');
      if (this.channelOff.has(apiKey)) throw fakeTransportError('capability_disabled');
      if (connection.status !== 'active') throw fakeValidationError('connection_inactive');
      if (connection.channel === 'whatsapp_personal') throw fakeValidationError('template_not_supported');
    } else if (this.channelOff.has(apiKey)) {
      throw fakeTransportError('capability_disabled');
    }
    const templates = this.templates.get(apiKey) ?? (this.defaultTemplates.length > 0 ? this.defaultTemplates : null);
    if (templates === null) return;
    const template = templates.find((t) => t.name === request.template.name && t.language === request.template.language);
    if (!template) throw fakeValidationError('template_not_found');
    if (template.status !== 'approved') throw fakeValidationError('template_not_approved');
    const problem = templateVariablesProblem(template.parameters, request.template.variables);
    if (problem) throw fakeValidationError(problem.reason, problem.variables);
  }

  private record(call: FakeTransportCall): void {
    this.calls.push(call);
    if (this.calls.length > this.maxRecordedCalls) this.calls.splice(0, this.calls.length - this.maxRecordedCalls);
  }

  private throwIfScripted(apiKey: string, method: FakeTransportMethod): void {
    const index = this.queued.findIndex((q) => q.method === null || q.method === method);
    if (index >= 0) {
      const [next] = this.queued.splice(index, 1);
      throw next!.error;
    }
    const keyError = this.keyErrors.get(apiKey);
    if (keyError) throw keyError;
  }
}

const prefixOf = (apiKey: string) => apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH);

/** A page of `all` by `limit` (default 25, as the API's) and an opaque cursor (the offset). */
function paged<T>(all: T[], query: IntegrationPageQuery): IntegrationPage<T> {
  const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
  const offset = query.cursor !== undefined && /^c\d+$/.test(query.cursor) ? Number(query.cursor.slice(1)) : 0;
  const data = all.slice(offset, offset + limit);
  const next = offset + limit < all.length ? `c${offset + limit}` : null;
  return { data: structuredClone(data), next_cursor: next, requestId: 'req_fake' };
}
