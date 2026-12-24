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
  SIM_VALIDATION_MESSAGES,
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
import {
  SIM_AUTOMATION_DETAIL_KEYS,
  SIM_EVENT_NAME,
  SIM_MAX_DATA_BYTES,
  SIM_MAX_VARIABLE_LENGTH,
  SIM_MAX_VARIABLES,
  SIM_RUN_ERROR_CODES,
  SIM_RUN_ERROR_MESSAGES,
  SIM_RUN_FINISHED,
  SIM_VARIABLE_NAME,
  simDeliveryHeaders,
  simPage,
  simRunSteps,
  simSteps,
  type SimAutomation,
  type SimAutomationChange,
  type SimAutomationInput,
  type SimAutomationRun,
  type SimRunStepChange,
  type SimDelivery,
  type SimEvent,
  type SimEventType,
  type SimRunErrorCode,
  type SimRunStatus,
  type SimTamper,
} from './integrations-events.js';
import { FAKE_CAPABILITIES, storedForReplay } from '../../../server/src/agency/integrations/fake-integration-transport.js';
import {
  MAGICKVOICE_KEY_PATTERN as KEY,
  MAGICKVOICE_KEY_PREFIX_LENGTH as PREFIX_LENGTH,
} from '../../../server/src/agency/integrations/integration-transport.js';

export { INTEGRATIONS_API_PREFIX } from './integrations-wire.js';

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
  /** The account's automations on `external.event`; default none. */
  automations?: SimAutomationInput[];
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

/** A `POST /automations/{id}/runs` that got past the key: what it asked for and what it was answered. */
export interface SimRunStart {
  keyPrefix: string;
  automationId: string;
  idempotencyKey: string | null;
  /** The body as parsed (`event_name`, `variables`, `data`), or null when it was not JSON. */
  body: unknown;
  status: number;
  code: string | null;
  /** The run answered (a new one, or a replayed one), else null. */
  runId: string | null;
  replayed: boolean;
}

/** A run as the simulator keeps it: the run, the key it was started under and its event name. */
interface StoredRun {
  run: SimAutomationRun;
  idempotencyKey: string;
  eventName: string;
}

/** The number of an event id the simulator issued (`evt_sim_<n>`). */
const eventSeqOf = (id: string): number => Number(id.slice('evt_sim_'.length));

interface Registered {
  identity: Required<Omit<SimIdentityInput, 'connections' | 'templates' | 'credits' | 'automations'>> & { keyId: string };
  refusal: SimRefusal | null;
  messaging: SimMessaging;
  automations: SimAutomation[];
  /** Run id -> the run and the Idempotency-Key it was started with. */
  runs: Map<string, StoredRun>;
  /** The account's events, oldest first (`GET /events`). */
  events: SimEvent[];
  /** Where MagickVoice posts the account's events, and the secret it signs them with; null: no webhook. */
  webhook: { url: string; secret: string } | null;
}

/** A delivery's bytes and headers, kept for a replay. */
interface SentDelivery {
  url: string;
  rawBody: string;
  headers: Record<string, string>;
  record: SimDelivery;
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

/**
 * Answers MagickVoice does not store under the key, the server fake's rule (`storedForReplay`):
 * 5xx, 402, 409 and 429, "this did not happen" (or, 402, "top up and run it again").
 */
const releasesClaim = (status: number): boolean => !storedForReplay(status);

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

/** An automations or events route: its operation, the id in its path, and the scope it needs. */
type AutomationOp = 'listAutomations' | 'getAutomation' | 'runAutomation' | 'getAutomationRun' | 'listEvents';
function automationRoute(method: string, path: string): { op: AutomationOp; id?: string; scope: string } | null {
  const decode = (raw: string): string | null => { try { return decodeURIComponent(raw); } catch { return null; } };
  if (method === 'GET' && path === '/integrations/v1/automations') return { op: 'listAutomations', scope: 'automations.read' };
  if (method === 'GET' && path === '/integrations/v1/events') return { op: 'listEvents', scope: 'events.read' };
  let m = /^\/integrations\/v1\/automations\/([^/]+)(\/runs)?$/.exec(path);
  if (m) {
    const id = decode(m[1]!);
    if (id === null) return null;
    if (m[2] && method === 'POST') return { op: 'runAutomation', id, scope: 'automations.trigger' };
    if (!m[2] && method === 'GET') return { op: 'getAutomation', id, scope: 'automations.read' };
    return null;
  }
  m = /^\/integrations\/v1\/automation-runs\/([^/]+)$/.exec(path);
  if (m && method === 'GET') {
    const id = decode(m[1]!);
    return id === null ? null : { op: 'getAutomationRun', id, scope: 'automations.read' };
  }
  return null;
}

/**
 * A start's body as MagickVoice checks it, a `400 invalid_request` naming the fields: `event_name`
 * letters, digits and `. _ : -`, 1 to 128; `variables` at most 50, each name `[A-Za-z0-9_]{1,64}`, each
 * value a text of at most 2000; `data` an object of at most 16 KiB as JSON; no other key.
 */
function validateRunBody(body: unknown): { status: number; code: string; message: string; details?: Record<string, unknown> } | null {
  const fields: string[] = [];
  if (typeof body !== 'object' || body === null || Array.isArray(body)) fields.push('(body)');
  else {
    const b = body as Record<string, unknown>;
    if (typeof b['event_name'] !== 'string' || !SIM_EVENT_NAME.test(b['event_name'])) fields.push('event_name');
    const vars = b['variables'];
    if (vars !== undefined) {
      const entries = typeof vars === 'object' && vars !== null && !Array.isArray(vars) ? Object.entries(vars as Record<string, unknown>) : null;
      if (entries === null || entries.length > SIM_MAX_VARIABLES) fields.push('variables');
      else {
        for (const [name, value] of entries) {
          if (!SIM_VARIABLE_NAME.test(name) || typeof value !== 'string' || value.length > SIM_MAX_VARIABLE_LENGTH) fields.push(`variables.${name}`);
        }
      }
    }
    const data = b['data'];
    if (data !== undefined && (typeof data !== 'object' || data === null || Array.isArray(data)
      || Buffer.byteLength(JSON.stringify(data)) > SIM_MAX_DATA_BYTES)) fields.push('data');
    if (Object.keys(b).some((k) => !['event_name', 'variables', 'data'].includes(k))) fields.push('(body)');
  }
  return fields.length === 0 ? null : { status: 400, code: 'invalid_request', message: 'The request is not valid.', details: { fields } };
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
  readonly runStarts: SimRunStart[] = [];
  /** Every POST the simulator made to an integration's webhook, in order. */
  readonly deliveries: SimDelivery[] = [];
  private readonly sentDeliveries = new Map<number, SentDelivery>();
  /** Event id -> the key whose account emitted it. */
  private readonly eventKeys = new Map<string, string>();
  private eventSeq = 0;
  private runSeq = 0;
  private deliverySeq = 0;
  private readonly keys = new Map<string, Registered>();
  /** `<key>\n<Idempotency-Key>` -> the stored answer (oldest first, for the 24 hours). */
  private readonly idempotency = new Map<string, StoredAnswer & { at: number }>();
  private seq = 0;
  /** Ids for templates and messages, unique across every key's account. */
  private ids = 0;
  /** When each automation was made (its order in `GET /automations`), kept off the wire. */
  private automationMade = new WeakMap<SimAutomation, string>();
  private automationsMade = 0;

  reset(): void {
    this.automationMade = new WeakMap();
    this.automationsMade = 0;
    this.requests.length = 0;
    this.sends.length = 0;
    this.runStarts.length = 0;
    this.deliveries.length = 0;
    this.sentDeliveries.clear();
    this.eventKeys.clear();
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
      automations: [],
      runs: new Map(),
      events: [],
      webhook: null,
    });
    for (const a of input.automations ?? []) this.addAutomation(apiKey, a);
  }

  private known(apiKey: string): Registered {
    const known = this.keys.get(apiKey);
    if (!known) throw new Error('e2e sim: that integration key is not registered');
    return known;
  }

  /** An automation on `external.event` in that key's account (`active` unless said). */
  addAutomation(apiKey: string, input: SimAutomationInput): SimAutomation {
    const known = this.known(apiKey);
    if (known.automations.some((a) => a.id === input.id)) throw new Error(`e2e sim: automation ${input.id} is already there`);
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'paused') {
      throw new Error('e2e sim: an automation is active or paused');
    }
    const automation: SimAutomation = {
      id: input.id, name: input.name, status: input.status ?? 'active',
      // MagickVoice answers none as null, never an empty list or object.
      event_names: input.event_names && input.event_names.length > 0 ? [...input.event_names] : null,
      sample_payload: input.sample_payload && Object.keys(input.sample_payload).length > 0 ? structuredClone(input.sample_payload) : null,
      updated_at: input.updated_at ?? '2026-11-01T10:00:00.000Z',
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.inputs === undefined ? {} : { inputs: structuredClone(input.inputs) }),
      ...(input.steps === undefined ? {} : { steps: simSteps(input.steps) }),
      ...(input.ready === undefined ? {} : { ready: input.ready }),
      ...(input.problems === undefined ? {} : { problems: structuredClone(input.problems) }),
    };
    known.automations.push(automation);
    this.automationMade.set(automation, input.created_at ?? new Date(Date.UTC(2026, 10, 1) + this.automationsMade++ * 1000).toISOString());
    return structuredClone(automation);
  }

  /**
   * An automation changed in MagickVoice (its name, status, event names, sample payload or how it stands), its
   * `updated_at` moved on: it keeps its place in `GET /automations`, which is by when it was made.
   */
  editAutomation(apiKey: string, id: string, change: SimAutomationChange): SimAutomation {
    const found = this.known(apiKey).automations.find((a) => a.id === id);
    if (!found) throw new Error(`e2e sim: no automation ${id}`);
    Object.assign(found, change, { updated_at: change.updated_at ?? new Date().toISOString() });
    return structuredClone(found);
  }

  /**
   * Where MagickVoice posts that key's account's events (the integration's webhook URL, as the admin
   * pastes Agency's receiver URL into MagickVoice) and the signing secret it signs them with; null
   * removes it, so events are only recorded (and listed by `GET /events`).
   */
  setWebhook(apiKey: string, webhook: { url: string; secret: string } | null): void {
    if (webhook !== null && (!/^https?:\/\/127\.0\.0\.1:\d+\//.test(webhook.url) || webhook.secret.length === 0)) {
      throw new Error('e2e sim: a webhook is a loopback http URL and a secret');
    }
    this.known(apiKey).webhook = webhook === null ? null : { ...webhook };
  }

  /** MagickVoice's retention: that account's oldest `count` events are no longer kept (or listed). */
  forgetEvents(apiKey: string, count: number): void {
    this.known(apiKey).events.splice(0, count);
  }

  /** Every event recorded, oldest first, whichever account emitted it. */
  events(): SimEvent[] {
    return [...this.keys.values()].flatMap((k) => structuredClone(k.events)).sort((a, b) => Number(a.id.slice(8)) - Number(b.id.slice(8)));
  }

  /** A run by id, whichever account started it. */
  run(id: string): SimAutomationRun | undefined {
    for (const k of this.keys.values()) {
      const r = k.runs.get(id);
      if (r) return structuredClone(r.run);
    }
    return undefined;
  }

  /** Records one event as MagickVoice emits it for `apiKey`'s account. */
  private recordEvent(apiKey: string, type: SimEventType, idempotencyKey: string | null, data: Record<string, unknown>): SimEvent {
    const known = this.known(apiKey);
    this.eventSeq += 1;
    const event: SimEvent = {
      id: `evt_sim_${this.eventSeq}`, type, version: 1, occurred_at: new Date().toISOString(),
      account_id: known.identity.account.id, idempotency_key: idempotencyKey, data: structuredClone(data),
    };
    known.events.push(event);
    this.eventKeys.set(event.id, apiKey);
    return structuredClone(event);
  }

  /**
   * Ends run `id` as MagickVoice would (`succeeded`, `failed` or `cancelled`), from `queued` or
   * `running` only, and records its `automation_run.finished` event. A run that did not succeed
   * always carries an error: a code of MagickVoice's six with MagickVoice's line for it, unless the
   * spec gives its own; unless said, `cancelled` for a cancelled run and `engine_error` for a failed one.
   */
  finishRun(id: string, status: SimRunStatus, error?: { code: string; message?: string }, steps?: readonly SimRunStepChange[]): { run: SimAutomationRun; event: SimEvent } {
    if (!SIM_RUN_FINISHED.includes(status)) throw new Error(`e2e sim: a run finishes succeeded, failed or cancelled, not ${String(status)}`);
    if (error && !(SIM_RUN_ERROR_CODES as string[]).includes(error.code)) {
      throw new Error(`e2e sim: a run's error code is one of ${SIM_RUN_ERROR_CODES.join(', ')}, not ${error.code}`);
    }
    for (const [apiKey, k] of this.keys) {
      const stored = k.runs.get(id);
      if (!stored) continue;
      if (SIM_RUN_FINISHED.includes(stored.run.status)) throw new Error(`e2e sim: run ${id} has already finished`);
      if (steps) this.moveSteps(stored.run, steps);
      const code = (error?.code ?? (status === 'cancelled' ? 'cancelled' : 'engine_error')) as SimRunErrorCode;
      return this.endRun(apiKey, stored, status, status === 'succeeded' ? null : { code, message: error?.message ?? SIM_RUN_ERROR_MESSAGES[code] });
    }
    throw new Error(`e2e sim: no run ${id}`);
  }

  /**
   * How run `id` of a described automation stands (MV169): each change on the step at its `index`, the
   * run `running`, and `waitingUntil` when it is at a wait (null: at none). MagickVoice sends no event for it.
   */
  reportRunSteps(id: string, steps: readonly SimRunStepChange[], waitingUntil: string | null = null): SimAutomationRun {
    for (const k of this.keys.values()) {
      const run = k.runs.get(id)?.run;
      if (!run) continue;
      if (SIM_RUN_FINISHED.includes(run.status)) throw new Error(`e2e sim: run ${id} has already finished`);
      this.moveSteps(run, steps);
      run.status = 'running';
      run.waiting_until = waitingUntil;
      return structuredClone(run);
    }
    throw new Error(`e2e sim: no run ${id}`);
  }

  private moveSteps(run: SimAutomationRun, changes: readonly SimRunStepChange[]): void {
    for (const change of changes) {
      const step = run.steps?.find((s) => s.index === change.index);
      if (!step) throw new Error(`e2e sim: run ${run.id} has no step ${change.index}`);
      Object.assign(step, change);
    }
  }

  /**
   * A run ended, and its `automation_run.finished` recorded: `data` is `{ id, automation_id, status,
   * error, finished_at, event_name }`, `error` null when it succeeded, as MagickVoice sends it. A
   * described automation's also carries `steps` and `waiting_until`; a step not said to have gone some
   * other way was sent when the run succeeded, else skipped.
   */
  private endRun(apiKey: string, stored: StoredRun, status: SimRunStatus, error: SimAutomationRun['error']): { run: SimAutomationRun; event: SimEvent } {
    const at = new Date().toISOString();
    stored.run.status = status;
    stored.run.finished_at = at;
    stored.run.error = error;
    if (stored.run.steps) {
      stored.run.waiting_until = null;
      for (const step of stored.run.steps) {
        if (step.status === 'pending' || step.status === 'waiting') step.status = status === 'succeeded' ? 'sent' : 'skipped';
      }
    }
    const { id, automation_id: automationId } = stored.run;
    const event = this.recordEvent(apiKey, 'automation_run.finished', stored.idempotencyKey, {
      id, automation_id: automationId, status, error, finished_at: at, event_name: stored.eventName,
      ...(stored.run.steps ? { steps: stored.run.steps, waiting_until: null } : {}),
    });
    return { run: structuredClone(stored.run), event };
  }

  /**
   * POSTs event `eventId` to its account's webhook, signed as MagickVoice signs it, or spoiled
   * (`tamper`): `body` changes the body after signing it, `wrong_secret` signs it with another
   * secret. Resolves with the server's answer, once it is in.
   */
  async deliver(eventId: string, tamper?: SimTamper): Promise<SimDelivery> {
    const apiKey = this.eventKeys.get(eventId);
    if (apiKey === undefined) throw new Error(`e2e sim: no event ${eventId}`);
    const known = this.known(apiKey);
    const event = known.events.find((e) => e.id === eventId)!;
    if (!known.webhook) throw new Error('e2e sim: that account has no webhook (setWebhook)');
    const signedBody = JSON.stringify(event);
    this.deliverySeq += 1;
    const deliveryId = `dlv_sim_${this.deliverySeq}`;
    const secret = tamper === 'wrong_secret' ? `${known.webhook.secret}-not-this-one` : known.webhook.secret;
    const headers = simDeliveryHeaders(signedBody, secret, Math.floor(Date.now() / 1000), deliveryId);
    // The body changed after it was signed: still an event, one field more.
    const rawBody = tamper === 'body' ? JSON.stringify({ ...event, data: { ...event.data, tampered: true } }) : signedBody;
    return this.post(known.webhook.url, rawBody, headers, {
      deliveryId, eventId, eventType: event.type, keyPrefix: apiKey.slice(0, PREFIX_LENGTH), kind: tamper ?? 'signed',
    });
  }

  /** POSTs an earlier delivery again, its bytes and headers verbatim (its timestamp and signature included). */
  async replay(seq: number): Promise<SimDelivery> {
    const sent = this.sentDeliveries.get(seq);
    if (!sent) throw new Error(`e2e sim: no delivery ${seq}`);
    const { deliveryId, eventId, eventType, keyPrefix } = sent.record;
    return this.post(sent.url, sent.rawBody, sent.headers, { deliveryId, eventId, eventType, keyPrefix, kind: 'replay' });
  }

  private async post(url: string, rawBody: string, headers: Record<string, string>, what: Omit<SimDelivery, 'seq' | 'status' | 'answer'>): Promise<SimDelivery> {
    let status = 0;
    let answer = '';
    try {
      const res = await fetch(url, { method: 'POST', headers, body: rawBody, signal: AbortSignal.timeout(10_000) });
      status = res.status;
      answer = (await res.text()).slice(0, 1024);
    } catch (err) {
      answer = err instanceof Error ? err.message : String(err);
    }
    const record: SimDelivery = { ...what, seq: this.deliveries.length + 1, status, answer };
    this.deliveries.push(record);
    this.sentDeliveries.set(record.seq, { url, rawBody, headers: { ...headers }, record });
    return structuredClone(record);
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

  /**
   * Moves a message on, as the provider's callbacks would (`SimMessaging.setMessageStatus`), and
   * records MagickVoice's `message.<status>` event: the envelope's `idempotency_key` the key the
   * message was sent with, its `data` the whole v1 Message as `GET /messages/{id}` answers it, plus
   * `message_id` (its id again).
   */
  setMessageStatus(id: string, status: SimMessageStatus, failure?: SimMessageFailureCode): { message: SimMessage; event: SimEvent | null } {
    for (const [apiKey, { messaging }] of this.keys) {
      if (!messaging.getMessage(id)) continue;
      const message = messaging.setMessageStatus(id, status, failure);
      if (status === 'queued') return { message, event: null };
      const sentWith = this.sends.find((s) => s.messageId === id && !s.replayed)?.idempotencyKey ?? null;
      const data = { ...structuredClone(message), message_id: message.id };
      return { message, event: this.recordEvent(apiKey, `message.${status}` as SimEventType, sentWith, data) };
    }
    throw new Error(`e2e sim: no message ${id}`);
  }

  /** Whether that event's account has a webhook to deliver it to. */
  hasWebhookFor(eventId: string): boolean {
    const apiKey = this.eventKeys.get(eventId);
    return apiKey !== undefined && this.known(apiKey).webhook !== null;
  }

  /**
   * The `Idempotency-Key` claim both POSTs share (messages, automation runs): the store's key for
   * this API key and Idempotency-Key, the request's hash, and the answer stored under them: none,
   * the original (a replay), or `reused` (another request under the same key, `409`). It reads the
   * store only; a path that prunes expired answers does so before it, as `POST /messages` does.
   */
  private claimIdempotency(
    bearer: string, idemKey: string, method: string, pathAndQuery: string, body: unknown,
  ): { storeKey: string; hash: string; stored: StoredAnswer | 'reused' | undefined } {
    const storeKey = `${bearer}\n${idemKey}`;
    const hash = requestHash(method, pathAndQuery, body);
    const stored = this.idempotency.get(storeKey);
    return { storeKey, hash, stored: stored && stored.hash !== hash ? 'reused' : stored };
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
    const auto = automationRoute(method, path);
    if (auto) {
      if (!identity.scopes.includes(auto.scope)) {
        return refuse(403, 'permission_denied', `This integration key does not have the "${auto.scope}" scope.`, { required_scope: auto.scope });
      }
      return this.handleAutomations(known, bearer, keyPrefix!, auto, req, answer, refuse);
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
    const { storeKey, hash, stored } = this.claimIdempotency(bearer!, idemKey, method, `${path}${req.search}`, body);
    if (stored === 'reused') {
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

  /**
   * The automations and events routes, past the key and its scope. The automations' reads (`GET
   * /automations`, `/automations/{id}`, `/automation-runs/{id}`) need the account's `automations`
   * capability (`403 capability_disabled`, `details.capability`); the events list does not.
   * `GET /automations`: `{data, next_cursor, has_more}`, newest made first (`created_at`, then `id`,
   * descending; an edit keeps an automation's place), 25 a page unless asked. `POST /automations/{id}/runs`: the body's shape `400` before the `Idempotency-Key` is
   * claimed; then the claim as a send's (missing `400`, a stored answer replayed with
   * `Idempotent-Replayed: true`, another request under it `409`); then an unknown automation `404
   * not_found`, the capability `403`, a paused one `422 validation_failed` with `details.reason`
   * `automation_paused`, each stored; then `202`: a `queued` run, or one already `cancelled` with
   * `event_not_accepted` (its `automation_run.finished` recorded) when the automation lists event
   * names and not this one. `GET /events?after=&limit=`: the account's events oldest first, 100 a
   * page unless asked (a blank `limit` is unset; one not a whole number from 1 to 100 is a `400`); `next_cursor` the last event's id, kept on an empty last page; an `after`
   * the simulator issued is a position, so one whose event is gone still serves the events after it,
   * and only a malformed one is `400 invalid_request`.
   */
  private handleAutomations(
    known: Registered,
    bearer: string,
    keyPrefix: string,
    route: { op: AutomationOp; id?: string },
    req: SimApiRequest,
    answer: (status: number, body: unknown, headers?: Record<string, string>, raw?: string) => void,
    refuse: (status: number, code: string, message: string, details?: Record<string, unknown>) => void,
  ): void {
    const query = Object.fromEntries(new URLSearchParams(req.search));
    const badQuery = (allowed: string[]) => Object.keys(query).some((k) => !allowed.includes(k));
    const automationsOff = () => known.identity.capabilities['automations'] === false;
    const refuseOff = () => refuse(403, 'capability_disabled', 'Automations are not enabled for this account.', { capability: 'automations' });
    if (route.op !== 'listEvents' && route.op !== 'runAutomation' && automationsOff()) return refuseOff();
    switch (route.op) {
      case 'listAutomations': {
        // Newest made first, `(created_at DESC, id DESC)`: an edit between pages keeps its place.
        const made = (a: SimAutomation) => this.automationMade.get(a) ?? '';
        const newestFirst = [...known.automations].sort((a, b) =>
          (made(a) === made(b) ? (a.id < b.id ? 1 : -1) : (made(a) < made(b) ? 1 : -1)));
        // What each does is on its own read only: the list says no more than what it was made for.
        const listed = newestFirst.map((a) => {
          const row = { ...a };
          for (const field of SIM_AUTOMATION_DETAIL_KEYS) delete row[field];
          return row;
        });
        const page = badQuery(['cursor', 'limit']) ? null : simPage(listed, query);
        return page ? answer(200, page) : refuse(400, 'invalid_request', 'The request is not valid.', { fields: ['cursor', 'limit'] });
      }
      case 'getAutomation': {
        const a = known.automations.find((x) => x.id === route.id);
        return a ? answer(200, a) : refuse(404, 'not_found', 'No such automation.');
      }
      case 'getAutomationRun': {
        const r = known.runs.get(route.id!);
        return r ? answer(200, r.run) : refuse(404, 'not_found', 'No such automation run.');
      }
      case 'listEvents': {
        // A blank `limit` is unset, as MagickVoice reads it; anything else must be 1–100.
        const limit = query['limit'] === undefined || query['limit'].trim() === '' ? 100 : Number(query['limit']);
        if (badQuery(['after', 'limit']) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          return refuse(400, 'invalid_request', 'The request is not valid.', { fields: ['after', 'limit'] });
        }
        const after = query['after'];
        // A cursor is a position: the events after it, whether or not its own event is still kept.
        const position = after === undefined ? 0 : /^evt_sim_(\d{1,12})$/.exec(after)?.[1];
        if (position === undefined) {
          return refuse(400, 'invalid_request', 'cursor is not valid; pass back a next_cursor exactly as it was returned', { fields: ['after'] });
        }
        const rest = known.events.filter((e) => eventSeqOf(e.id) > Number(position));
        const data = rest.slice(0, limit);
        return answer(200, {
          data, next_cursor: data.length > 0 ? data[data.length - 1]!.id : (after ?? null), has_more: rest.length > limit,
        });
      }
      case 'runAutomation': break;
    }

    // ── POST /automations/{id}/runs ──
    const automationId = route.id!;
    const rawKey = req.headers['idempotency-key'];
    const idemKey = typeof rawKey === 'string' ? rawKey : null;
    let body: unknown = null;
    let parsed = true;
    try { body = req.body === '' ? undefined : JSON.parse(req.body); } catch { parsed = false; }
    const record = (status: number, outcome: { code?: string | null; runId?: string | null; replayed?: boolean } = {}) => {
      this.runStarts.push({
        keyPrefix, automationId, idempotencyKey: idemKey, body: parsed ? (body ?? null) : null, status,
        code: outcome.code ?? null, runId: outcome.runId ?? null, replayed: outcome.replayed ?? false,
      });
    };
    const refuseRun = (status: number, code: string, message: string, details?: Record<string, unknown>) => {
      record(status, { code });
      refuse(status, code, message, details);
    };
    if (!parsed) return refuseRun(400, 'invalid_request', 'The body is not JSON.');
    const shape = validateRunBody(body);
    if (shape) return refuseRun(shape.status, shape.code, shape.message, shape.details);
    if (idemKey === null) return refuseRun(400, 'invalid_request', 'The Idempotency-Key header is required on every POST.');
    if (!IDEMPOTENCY_KEY.test(idemKey)) return refuseRun(400, 'invalid_request', 'Idempotency-Key must be 1 to 255 printable ASCII characters.');

    // No pruning here, as before: a run's stored answer is kept for the run's life in the simulator.
    const { storeKey, hash, stored } = this.claimIdempotency(bearer, idemKey, req.method, `${req.path}${req.search}`, body);
    if (stored === 'reused') {
      return refuseRun(409, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request.');
    }
    if (stored) {
      const original = JSON.parse(stored.payload) as { id?: unknown; error?: { code?: unknown } };
      record(stored.status, {
        code: typeof original.error?.code === 'string' ? original.error.code : null,
        runId: typeof original.id === 'string' ? original.id : null,
        replayed: true,
      });
      return answer(stored.status, null, { 'idempotent-replayed': 'true' }, stored.payload);
    }
    const requestId = `req_sim_${this.requests.length + 1}`;
    const store = (status: number, payload: unknown) => {
      const text = JSON.stringify(payload);
      this.idempotency.set(storeKey, { hash, status, payload: text, at: Date.now() });
      return text;
    };
    const automation = known.automations.find((a) => a.id === automationId);
    const refusal: [number, string, string, Record<string, unknown>?] | null = !automation
      ? [404, 'not_found', 'No such automation.']
      : automationsOff()
        ? [403, 'capability_disabled', 'Automations are not enabled for this account.', { capability: 'automations' }]
        : automation.status !== 'active'
          ? [422, 'validation_failed', SIM_VALIDATION_MESSAGES.automation_paused, { reason: 'automation_paused' }]
          : null;
    if (refusal) {
      const [status, code, message, details] = refusal;
      record(status, { code });
      return answer(status, null, {}, store(status, { error: { code, message, request_id: requestId, ...(details ? { details } : {}) } }));
    }
    const eventName = (body as { event_name: string }).event_name;
    this.runSeq += 1;
    const run: SimAutomationRun = {
      id: `run_sim_${this.runSeq}`, automation_id: automationId, status: 'queued', error: null,
      created_at: new Date().toISOString(), finished_at: null,
      ...(automation!.steps ? { steps: simRunSteps(automation!.steps), waiting_until: null } : {}),
    };
    const kept: StoredRun = { run, idempotencyKey: idemKey, eventName };
    known.runs.set(run.id, kept);
    // An automation that lists event names, and not this one, records the run and does nothing.
    if (automation!.event_names !== null && !automation!.event_names.includes(eventName)) {
      this.endRun(bearer, kept, 'cancelled', { code: 'event_not_accepted', message: SIM_RUN_ERROR_MESSAGES.event_not_accepted });
    }
    record(202, { runId: run.id });
    answer(202, null, {}, store(202, run));
  }
}
