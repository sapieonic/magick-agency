/**
 * MagickVoice's public v1 API, as far as Agency calls it (docs/integrations.md §3, MV15, MV68–MV76):
 * `GET /me`, the messaging reads (`GET /connections`, `/connections/:id`, `/templates`,
 * `/templates/:id`, `/messages`, `/messages/:id`) and the send (`POST /messages`). Mounted on the
 * simulator under {@link INTEGRATIONS_API_PREFIX}, so the server reaches it through its own setting
 * (`AGENCY_MAGICKVOICE_BASE_URL`) and the real fetch transport, never the in-process fake.
 *
 * It answers as MagickVoice does, in its order:
 *  - the key first, on every path: no `Authorization: Bearer mvk_live_…` or a key nobody
 *    registered, `401 unauthenticated`; a key registered with a refusal, that refusal's v1
 *    envelope and status, with the message MagickVoice sends (a revoked key, a disabled
 *    integration, an account it cannot act in, …);
 *  - `GET /me`: that key's identity, in MagickVoice's shape (its whole governance catalogue as
 *    `capabilities`, dotted keys);
 *  - a messaging route: the key's scope (`messaging.read`, `messaging.send`; else `403
 *    permission_denied`); for a send, then the body's shape (`400 invalid_request` with the
 *    failing fields), neither claiming the `Idempotency-Key`; then the key is claimed (missing or
 *    not 1–255 printable ASCII `400`; a stored answer replayed with `Idempotent-Replayed: true`;
 *    another request under it `409 idempotency_key_reused`); then the connection (404), the
 *    channel's capability (403), `connection_inactive`, the channel, the template and its
 *    variables (each a 422 with `details.reason`), the credits (402) last. Every answer after the
 *    claim but 402, 409, 429 and 5xx is stored under the key and replayed for it. The simulator
 *    answers each request at once, so a key is never still in flight (`409 conflict`);
 *  - any other path: `404 not_found`.
 *
 * Each registered key is its own MagickVoice account: its own connections, templates and
 * messages (`integrations-messaging.ts`), so specs never see each other's. Every answer carries
 * `X-Request-Id`. Each request is recorded with its key's prefix only; each send with the body,
 * the `Idempotency-Key` and the answer (`sends`), never the key.
 */
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import {
  SIM_DEFAULT_CONNECTION,
  SimMessaging,
  rateLimited,
  type SimConnection,
  type SimConnectionInput,
  type SimMessage,
  type SimMessageFailureCode,
  type SimMessageStatus,
  type SimOutcome,
  type SimTemplate,
  type SimTemplateInput,
  validateSendBody,
} from './integrations-messaging.js';
import { FAKE_CAPABILITIES } from '../../../server/src/agency/integrations/fake-integration-transport.js';

export { INTEGRATIONS_API_PREFIX } from './integrations-messaging.js';

// MagickVoice's key format (the contract's MAGICKVOICE_KEY_PATTERN and MAGICKVOICE_KEY_PREFIX_LENGTH),
// stated here: this package reaches the server's sources, not the contract's.
const KEY = /^mvk_live_[0-9a-f]{40}$/;
const PREFIX_LENGTH = 15;

/**
 * The governance catalogue as MagickVoice answers it for a tenant with integrations on: the
 * server's fake transport's, so the two simulations of `/me` answer one catalogue.
 */
export const SIM_CAPABILITIES: Readonly<Record<string, boolean>> = FAKE_CAPABILITIES;

/** The v1 refusals a spec can script, with the status and message MagickVoice sends. */
export const SIM_REFUSALS = {
  revoked: { status: 401, code: 'unauthenticated', message: 'This integration key has been revoked.' },
  disabled: { status: 401, code: 'unauthenticated', message: 'This integration is disabled or has been deleted.' },
  access_changed: { status: 403, code: 'permission_denied', message: 'This integration cannot act in its account right now.' },
  capability_disabled: { status: 403, code: 'capability_disabled', message: 'Integrations are not enabled for this account.' },
  rate_limited: { status: 429, code: 'rate_limited', message: 'Too many requests for this key. Try again later.' },
  unavailable: { status: 503, code: 'service_unavailable', message: 'The service is temporarily unavailable. Try again shortly.' },
} as const;
export type SimRefusal = keyof typeof SIM_REFUSALS;

export interface SimIdentityInput {
  integration?: { id: string; name: string };
  account?: { id: string; name: string };
  tenant?: { id: string; name: string };
  scopes?: string[];
  /** What differs from the whole catalogue ({@link SIM_CAPABILITIES}), e.g. `{ automations: false }`. */
  capabilities?: Record<string, boolean>;
  /** The account's connections; default one active WhatsApp Business number ({@link SIM_DEFAULT_CONNECTION}). */
  connections?: SimConnectionInput[];
  /** The account's templates; default none. */
  templates?: SimTemplateInput[];
  /** Sends left before `402 insufficient_credits`; default unlimited. */
  credits?: number | null;
}

export interface SimIntegrationRequest {
  method: string;
  path: string;
  /** The bearer key's first characters (`mvk_live_` and six hex), or null without one. */
  keyPrefix: string | null;
  status: number;
}

/** A `POST /messages` that got past the key: what it asked for and what it was answered. */
export interface SimSend {
  keyPrefix: string;
  /** The `Idempotency-Key` header as sent, or null without one. */
  idempotencyKey: string | null;
  /** The body as parsed, or null when it was not JSON. */
  body: unknown;
  /** The body's `to`, when it named one. */
  to: string | null;
  status: number;
  /** The error code of a refusal, else null. */
  code: string | null;
  /** A 422's `details.reason`, else null. */
  reason: string | null;
  /** The message answered (a new one, or a replayed one), else null. */
  messageId: string | null;
  replayed: boolean;
}

interface Registered {
  identity: Required<Omit<SimIdentityInput, 'connections' | 'templates' | 'credits'>> & { keyId: string };
  refusal: SimRefusal | null;
  messaging: SimMessaging;
}

/** An answer stored under an `Idempotency-Key`. */
interface StoredAnswer {
  hash: string;
  status: number;
  payload: string;
}

/** The API's rule for an `Idempotency-Key`: 1 to 255 printable ASCII characters. */
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;
/** How long MagickVoice keeps an answer under its key. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Answers MagickVoice does not store under the key: "this did not happen" (or, 402, "top up and run it again"). */
const releasesClaim = (status: number): boolean => status >= 500 || status === 402 || status === 409 || status === 429;

/** JSON with object keys sorted at every depth, as MagickVoice hashes a request body. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

/** "The same request" as MagickVoice decides it: method, path with query, and the body's value. */
function requestHash(method: string, pathAndQuery: string, body: unknown): string {
  return createHash('sha256').update(`${method}\n${pathAndQuery}\n${canonicalJson(body)}`).digest('hex');
}

/** A messaging route: its operation, the id in its path, and the scope it needs. */
type MessagingOp = 'listConnections' | 'getConnection' | 'listTemplates' | 'getTemplate' | 'sendMessage' | 'listMessages' | 'getMessage';
function messagingRoute(method: string, path: string): { op: MessagingOp; id?: string; scope: string } | null {
  const m = /^\/integrations\/v1\/(connections|templates|messages)(?:\/([^/]+))?$/.exec(path);
  if (!m) return null;
  const [, collection, rawId] = m;
  let id: string | undefined;
  if (rawId !== undefined) {
    try { id = decodeURIComponent(rawId); } catch { return null; }
  }
  if (method === 'POST') return collection === 'messages' && id === undefined ? { op: 'sendMessage', scope: 'messaging.send' } : null;
  if (method !== 'GET') return null;
  const ops = {
    connections: ['listConnections', 'getConnection'],
    templates: ['listTemplates', 'getTemplate'],
    messages: ['listMessages', 'getMessage'],
  } as const;
  const [list, get] = ops[collection as keyof typeof ops];
  return id === undefined ? { op: list, scope: 'messaging.read' } : { op: get, id, scope: 'messaging.read' };
}

/** One request as the simulator's HTTP server hands it over. */
export interface SimApiRequest {
  method: string;
  /** Below {@link INTEGRATIONS_API_PREFIX}, without the query. */
  path: string;
  /** The raw query string, `?…` or empty. */
  search: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export class IntegrationsApiSim {
  readonly requests: SimIntegrationRequest[] = [];
  readonly sends: SimSend[] = [];
  private readonly keys = new Map<string, Registered>();
  /** `<key>\n<Idempotency-Key>` -> the stored answer (oldest first, for the 24 hours). */
  private readonly idempotency = new Map<string, StoredAnswer & { at: number }>();
  private seq = 0;
  /** Ids for templates and messages, unique across every key's account. */
  private ids = 0;

  reset(): void {
    this.requests.length = 0;
    this.sends.length = 0;
    this.keys.clear();
    this.idempotency.clear();
  }

  /** What `/me` answers for `apiKey` (an identity, or a refusal), and the account's messaging. */
  register(apiKey: string, input: SimIdentityInput & { refusal?: SimRefusal | null }): void {
    if (!KEY.test(apiKey)) throw new Error('e2e sim: an integration key is mvk_live_ and 40 lowercase hex characters');
    if (input.refusal && !Object.hasOwn(SIM_REFUSALS, input.refusal)) throw new Error(`e2e sim: unknown refusal ${input.refusal}`);
    const messaging = new SimMessaging(() => ++this.ids);
    for (const c of input.connections ?? [SIM_DEFAULT_CONNECTION]) messaging.addConnection(c);
    for (const t of input.templates ?? []) messaging.addTemplate(t);
    messaging.credits = input.credits ?? null;
    this.seq += 1;
    this.keys.set(apiKey, {
      identity: {
        integration: input.integration ?? { id: `int_${this.seq}`, name: 'Agency link' },
        account: input.account ?? { id: `acc_${this.seq}`, name: 'Collections' },
        tenant: input.tenant ?? { id: `ten_${this.seq}`, name: 'Acme' },
        scopes: input.scopes ?? ['messaging.send', 'messaging.read'],
        capabilities: { ...SIM_CAPABILITIES, ...input.capabilities },
        keyId: `key_${this.seq}`,
      },
      refusal: input.refusal ?? null,
      messaging,
    });
  }

  /** A registered key's account, for scripting (throws for a key nobody registered). */
  account(apiKey: string): SimMessaging {
    const known = this.keys.get(apiKey);
    if (!known) throw new Error('e2e sim: that integration key is not registered');
    return known.messaging;
  }

  addConnection(apiKey: string, input: SimConnectionInput): SimConnection {
    return this.account(apiKey).addConnection(input);
  }

  addTemplate(apiKey: string, input: SimTemplateInput): SimTemplate {
    return this.account(apiKey).addTemplate(input);
  }

  /** A message by id, whichever account sent it. */
  message(id: string): SimMessage | undefined {
    for (const { messaging } of this.keys.values()) {
      const m = messaging.getMessage(id);
      if (m) return m;
    }
    return undefined;
  }

  /** Moves a message on, as the provider's callbacks would (`SimMessaging.setMessageStatus`). */
  setMessageStatus(id: string, status: SimMessageStatus, failure?: SimMessageFailureCode): SimMessage {
    for (const { messaging } of this.keys.values()) {
      if (messaging.getMessage(id)) return messaging.setMessageStatus(id, status, failure);
    }
    throw new Error(`e2e sim: no message ${id}`);
  }

  handle(req: SimApiRequest, res: ServerResponse): void {
    const { method, path } = req;
    const requestId = `req_sim_${this.requests.length + 1}`;
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = /^Bearer (\S+)$/.exec(authorization)?.[1] ?? null;
    const keyPrefix = bearer ? bearer.slice(0, PREFIX_LENGTH) : null;
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}, raw?: string) => {
      this.requests.push({ method, path, keyPrefix, status });
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': requestId, ...headers });
      res.end(raw ?? JSON.stringify(body));
    };
    const envelope = (code: string, message: string, details?: Record<string, unknown>) =>
      ({ error: { code, message, request_id: requestId, ...(details ? { details } : {}) } });
    // A 429 says how long to wait, in `Retry-After` and in `details.retry_after_seconds`, as MagickVoice's rate limit does.
    const waitHeaders = (details?: Record<string, unknown>): Record<string, string> =>
      typeof details?.['retry_after_seconds'] === 'number' ? { 'retry-after': String(details['retry_after_seconds']) } : {};
    const refuse = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
      answer(status, envelope(code, message, details), waitHeaders(details));
    const reply = <T>(outcome: SimOutcome<T>, status = 200) =>
      outcome.ok
        ? answer(status, outcome.value, outcome.replayed ? { 'idempotent-replayed': 'true' } : {})
        : refuse(outcome.status, outcome.code, outcome.message, outcome.details);

    // The key first, on every path, as MagickVoice authenticates before routing.
    if (!bearer || !KEY.test(bearer)) {
      return refuse(401, 'unauthenticated', 'Provide a valid integration key as "Authorization: Bearer mvk_live_…".');
    }
    const known = this.keys.get(bearer);
    if (!known) return refuse(401, 'unauthenticated', 'A valid integration key is required.');
    if (known.refusal) {
      if (known.refusal === 'rate_limited') {
        const limited = rateLimited();
        return refuse(limited.status, limited.code, limited.message, limited.details);
      }
      const { status, code, message } = SIM_REFUSALS[known.refusal];
      return refuse(status, code, message);
    }
    const { identity, messaging } = known;
    if (method === 'GET' && path === '/integrations/v1/me') {
      return answer(200, {
        integration: identity.integration,
        key: { id: identity.keyId, prefix: keyPrefix },
        scopes: identity.scopes,
        account: identity.account,
        tenant: identity.tenant,
        capabilities: identity.capabilities,
      });
    }
    const route = messagingRoute(method, path);
    if (!route) return refuse(404, 'not_found', 'No such endpoint.');
    if (!identity.scopes.includes(route.scope)) {
      return refuse(403, 'permission_denied', `This integration key does not have the "${route.scope}" scope.`, { required_scope: route.scope });
    }
    const query = Object.fromEntries(new URLSearchParams(req.search));
    switch (route.op) {
      case 'listConnections': return reply(messaging.listConnections(query));
      case 'getConnection': return reply(messaging.getConnection(route.id!));
      case 'listTemplates': return reply(messaging.listTemplates(query));
      case 'getTemplate': return reply(messaging.getTemplate(route.id!));
      case 'listMessages': return reply(messaging.listMessages(query));
      case 'getMessage': return reply(messaging.retrieveMessage(route.id!));
      case 'sendMessage': break;
    }

    // ── POST /messages ──
    const rawKey = req.headers['idempotency-key'];
    const idemKey = typeof rawKey === 'string' ? rawKey : null;
    let body: unknown = null;
    let parsed = true;
    try { body = req.body === '' ? undefined : JSON.parse(req.body); } catch { parsed = false; }
    const record = (status: number, outcome?: { code?: string | null; reason?: string | null; messageId?: string | null; replayed?: boolean }) => {
      const to = typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>)['to'] === 'string'
        ? (body as Record<string, string>)['to']! : null;
      this.sends.push({
        keyPrefix: keyPrefix!, idempotencyKey: idemKey, body: parsed ? (body ?? null) : null, to, status,
        code: outcome?.code ?? null, reason: outcome?.reason ?? null, messageId: outcome?.messageId ?? null, replayed: outcome?.replayed ?? false,
      });
    };
    const refuseSend = (status: number, code: string, message: string, details?: Record<string, unknown>) => {
      record(status, { code, reason: typeof details?.['reason'] === 'string' ? details['reason'] : null });
      refuse(status, code, message, details);
    };
    // The body's shape before the key: a 400 here is neither claimed nor stored.
    if (!parsed) return refuseSend(400, 'invalid_request', 'The body is not JSON.');
    const shape = validateSendBody(body);
    if (shape) return refuseSend(shape.status, shape.code, shape.message, shape.details);
    if (idemKey === null) return refuseSend(400, 'invalid_request', 'The Idempotency-Key header is required on every POST.');
    if (!IDEMPOTENCY_KEY.test(idemKey)) return refuseSend(400, 'invalid_request', 'Idempotency-Key must be 1 to 255 printable ASCII characters.');

    const now = Date.now();
    for (const [k, v] of this.idempotency) {
      if (now - v.at < IDEMPOTENCY_TTL_MS) break; // oldest first: the rest are newer
      this.idempotency.delete(k);
    }
    const storeKey = `${bearer}\n${idemKey}`;
    const hash = requestHash(method, `${path}${req.search}`, body);
    const stored = this.idempotency.get(storeKey);
    if (stored && stored.hash !== hash) {
      return refuseSend(409, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request.');
    }
    if (stored) {
      const original = JSON.parse(stored.payload) as { id?: unknown; error?: { code?: unknown; details?: { reason?: unknown } } };
      record(stored.status, {
        code: typeof original.error?.code === 'string' ? original.error.code : null,
        reason: typeof original.error?.details?.reason === 'string' ? original.error.details.reason : null,
        messageId: typeof original.id === 'string' ? original.id : null,
        replayed: true,
      });
      return answer(stored.status, null, { 'idempotent-replayed': 'true' }, stored.payload);
    }
    // MagickVoice's messaging service de-duplicates on the key, the Idempotency-Key and the request: never expiring.
    const sendKey = createHash('sha256').update(`${bearer}\n${idemKey}\n${hash}`).digest('hex');
    const outcome = messaging.send(body, identity.capabilities, sendKey);
    const status = outcome.ok ? 201 : outcome.status;
    const payload = JSON.stringify(outcome.ok ? outcome.value : envelope(outcome.code, outcome.message, outcome.details));
    if (!releasesClaim(status)) this.idempotency.set(storeKey, { hash, status, payload, at: now });
    record(status, outcome.ok
      ? { messageId: outcome.value.id, replayed: outcome.replayed ?? false }
      : { code: outcome.code, reason: typeof outcome.details?.['reason'] === 'string' ? outcome.details['reason'] as string : null });
    answer(status, null, outcome.ok ? (outcome.replayed ? { 'idempotent-replayed': 'true' } : {}) : waitHeaders(outcome.details), payload);
  }
}
