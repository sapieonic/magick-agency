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
 *  - `getMessage(key, id)`: the message as it stands, to any key of the account that sent it
 *    (its identity's account); `moveMessage(id, status, failure?)` moves it, forward only (`queued →
 *    sent → delivered → read`, or `failed`), as MagickVoice's does. An unknown id, or another
 *    account's message, is `not_found`.
 *  - Failures: `failKey` (every call with a key), `failNext` (the next call, or the next call of
 *    one method), queued in order.
 *  - Phase 3 (MV105): `listAutomations` / `getAutomation` answer what was scripted
 *    (`setAutomations`, `setDefaultAutomations`), the list in the order given, which stands for
 *    MagickVoice's: newest made first (MV152 amended); `editAutomation` changes one in place, so it
 *    keeps its place between pages as MagickVoice's does; `runAutomation(key, request)` starts a run
 *    `fake_run_<n>` (`queued`) with MagickVoice's idempotency, as `sendMessage`'s: the same request
 *    under a key replays the original run (`replayed: true`), another request under it is `409
 *    idempotency_key_reused`; an automation not scripted is `404 not_found` where automations were
 *    scripted, one not `active` a `422 validation_failed` with `details.reason` `automation_paused`
 *    (MV148); one that lists event names and not the start's, a run ended `cancelled`
 *    `event_not_accepted` at once (MV149). `finishRun(id, status, error?)` ends a run, forward only,
 *    an error on every run that did not succeed (unless said, `cancelled` when cancelled, `engine_error`
 *    when failed); `getAutomationRun` reads it.
 *  - What an automation does and how a run went (MV166, MV169): an automation scripted with
 *    `source`, `inputs`, `steps`, `ready` and `problems` ({@link fakeDescribedAutomation} is one of
 *    each) answers them on `getAutomation`, and `source` alone on the list. A run of one with `steps`
 *    carries its send and webhook steps, `pending` until `reportSteps(id, changes, waitingUntil)`
 *    moves them; `finishRun` then ends what is left: `sent` when it succeeded, else `skipped`. An
 *    automation scripted without them (the default) answers as an older MagickVoice, and
 *    `answerAsOlder()` leaves them out of every answer and event, whatever was scripted.
 *  - Events: every move of a message (`moveMessage`, and an `acceptAs` past `queued`) and every
 *    `finishRun` records MagickVoice's event (`message.*`, `automation_run.finished`) with the
 *    account's id and the send's idempotency key, kept for the integration of the key that sent it;
 *    `listEvents` pages the key's integration's own (MV155) after a cursor (an event's
 *    id), 100 a page unless asked, a cursor whose event aged out (`expireEvents`, MagickVoice's
 *    retention) serving the events after it as MagickVoice does (MV152), a refusal scripted with `failNext`;
 *    `events()` lists them. {@link signedDelivery} signs one as MagickVoice's webhook would, for
 *    tests and the e2e simulator.
 *
 * Every call is kept in `calls`, the key as its prefix only, so a test can assert what reached
 * MagickVoice and in what order without the full key ever being written anywhere. Both records are
 * bounded (the latest `maxRecordedCalls` calls, the latest `maxIdempotencyKeys` keys), as the SDK's
 * fake bounds its own, so a long-lived process that runs the fake does not grow without end.
 */
import { createHmac } from 'node:crypto';
import { MAGICKVOICE_KEY_PREFIX_LENGTH } from '@magick-agency/contracts/api/agency/integrations';
import {
  MAGICKVOICE_ERROR_TABLE,
  IntegrationTransportError,
  type IntegrationAutomation,
  type IntegrationAutomationRun,
  type IntegrationAutomationRunStep,
  type IntegrationAutomationStep,
  type IntegrationAutomationsPage,
  type IntegrationEvent,
  type IntegrationEventsPage,
  type IntegrationRunAutomationRequest,
  type IntegrationRunAutomationResult,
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
  | 'me' | 'listConnections' | 'getConnection' | 'listTemplates' | 'getTemplate' | 'sendMessage' | 'getMessage'
  | 'listAutomations' | 'getAutomation' | 'runAutomation' | 'getAutomationRun' | 'listEvents';

export interface FakeTransportCall {
  method: FakeTransportMethod;
  keyPrefix: string;
  /** `sendMessage`'s request, as sent. */
  request?: IntegrationSendMessageRequest;
  /** `runAutomation`'s request, as sent. */
  automationRequest?: IntegrationRunAutomationRequest;
  /** A list's query, or the id a `get…` / `getMessage` asked for. */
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

/** An active automation on `external.event` by default. */
export function fakeAutomation(overrides: Partial<IntegrationAutomation> = {}): IntegrationAutomation {
  return {
    id: 'auto_fake_1', name: 'Follow up payers', status: 'active', event_names: null, sample_payload: null,
    updated_at: '2026-11-01T10:00:00.000Z', ...overrides,
  };
}

/** A step of a described automation: a WhatsApp send from a working personal number by default. */
export function fakeAutomationStep(index: number, overrides: Partial<IntegrationAutomationStep> = {}): IntegrationAutomationStep {
  const kind = overrides.kind ?? 'send';
  const send = kind === 'send';
  return {
    index, step_id: `step_${index}`, kind, depth: 0, label: null, arm: null, conditional: false,
    channel: send ? 'whatsapp_personal' : null,
    connection: send ? { id: 'conn_fake_1', name: 'Sales phone', address: '+919000000099', status: 'active' } : null,
    template: null, wait_seconds: kind === 'wait' ? 172_800 : null, reads: [],
    ...overrides,
  };
}

/**
 * An automation made for "after a Magick Agency call" as MagickVoice describes one (MV166): a
 * WhatsApp to the customer's number, a two-day wait, then an email that needs a policy number.
 */
export function fakeDescribedAutomation(overrides: Partial<IntegrationAutomation> = {}): IntegrationAutomation {
  return fakeAutomation({
    id: 'auto_fake_described', name: 'After a call', source: 'agency_call',
    sample_payload: { variables: { customer_number: '+919000000001', customer_email: 'asha@example.com', policy_number: '' } },
    inputs: [
      { name: 'customer_number', label: "Customer's number", steps: [0] },
      { name: 'customer_email', label: "Customer's email", steps: [2] },
      { name: 'policy_number', label: 'policy_number', steps: [2] },
    ],
    steps: [
      fakeAutomationStep(0, { reads: ['customer_number'] }),
      fakeAutomationStep(1, { kind: 'wait' }),
      fakeAutomationStep(2, {
        channel: 'email', connection: { id: 'conn_fake_2', name: 'Acme mail', address: 'hello@example.com', status: 'active' },
        template: { name: 'Policy details', status: 'approved' }, reads: ['customer_email', 'policy_number'],
      }),
    ],
    ready: true, problems: [],
    ...overrides,
  });
}

/** A signed delivery of `body`: its raw bytes and the headers MagickVoice sends with it. */
export interface FakeSignedDelivery {
  rawBody: string;
  headers: Record<string, string>;
}

/**
 * `event` (or any body) signed as MagickVoice signs a webhook delivery (MV107): `X-Magick-Timestamp`
 * (unix seconds), `X-Magick-Signature: t=<ts>,v1=<hex HMAC-SHA256 of "<ts>.<rawBody>">` (one `v1`
 * per secret given, as a rotation signs with both), `X-Magick-Delivery-Id`. Written here on its own,
 * not with the verifier's code, so a fault in either shows against the other. For tests and the e2e
 * simulator.
 */
export function signedDelivery(
  event: unknown,
  secret: string | readonly string[],
  options: { timestampSec?: number; deliveryId?: string; rawBody?: string } = {},
): FakeSignedDelivery {
  const rawBody = options.rawBody ?? JSON.stringify(event);
  const ts = String(options.timestampSec ?? Math.floor(Date.now() / 1000));
  const secrets = typeof secret === 'string' ? [secret] : secret;
  const v1 = secrets.map((s) => `v1=${createHmac('sha256', s).update(`${ts}.${rawBody}`, 'utf8').digest('hex')}`);
  return {
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-magick-timestamp': ts,
      'x-magick-signature': [`t=${ts}`, ...v1].join(','),
      'x-magick-delivery-id': options.deliveryId ?? `dlv_${ts}_${Math.random().toString(16).slice(2, 10)}`,
    },
  };
}

/** One started run's stored answer, replayed for its key (as {@link StoredMessage}). */
interface StoredRun {
  apiKey: string;
  fingerprint: string;
  run: IntegrationAutomationRun | null;
  error: IntegrationTransportError | null;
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
  private readonly automations = new Map<string, IntegrationAutomation[]>();
  private defaultAutomations: IntegrationAutomation[] = [];
  /** Idempotency key → the run it started (MV105). */
  private readonly runsByKey = new Map<string, StoredRun>();
  /** Run id → its idempotency key. */
  private readonly runIds = new Map<string, string>();
  private runCount = 0;
  /** The events MagickVoice would have sent, oldest first (the latest `maxIdempotencyKeys`). */
  private readonly eventLog: IntegrationEvent[] = [];
  /**
   * Event id → the MagickVoice integration whose key the event was recorded for. MagickVoice's
   * `GET /events` serves an integration's own feed (MV155), so the fake keeps it beside the event
   * rather than on it: the envelope carries no integration.
   */
  private readonly eventIntegrations = new Map<string, string>();
  private eventCount = 0;
  private older = false;

  /** Answer as a MagickVoice from before MV166: none of its later fields, whatever was scripted. */
  answerAsOlder(on = true): void {
    this.older = on;
  }

  /**
   * How run `id` stands: each change is on the step at its `index`; `waitingUntil` when the run is at a
   * wait (null: at none). Null when there is no such run or it carries no steps.
   */
  reportSteps(
    id: string,
    changes: ReadonlyArray<Partial<IntegrationAutomationRunStep> & { index: number }>,
    waitingUntil: string | null = null,
  ): IntegrationAutomationRun | null {
    const run = this.runOf(id)?.run;
    if (!run?.steps) return null;
    for (const change of changes) {
      const step = run.steps.find((s) => s.index === change.index);
      if (!step) throw new Error(`fake: run ${id} has no step ${change.index}`);
      Object.assign(step, change);
    }
    run.waiting_until = waitingUntil;
    if (run.status === 'queued') run.status = 'running';
    return structuredClone(run);
  }

  private runOf(id: string): StoredRun | undefined {
    const key = this.runIds.get(id);
    return key === undefined ? undefined : this.runsByKey.get(key);
  }

  /** `run` as answered: without its steps where this answers as an older MagickVoice. */
  private wireRun(run: IntegrationAutomationRun): IntegrationAutomationRun {
    const out = structuredClone(run);
    if (this.older) {
      delete out.steps;
      delete out.waiting_until;
    }
    return out;
  }

  /** The automations this key's account has. */
  setAutomations(apiKey: string, automations: IntegrationAutomation[]): void {
    this.automations.set(apiKey, structuredClone(automations));
  }

  /**
   * An automation changed in MagickVoice, its `updated_at` moved on (now, unless said). It keeps its
   * place in the list: MagickVoice's v1 orders `GET /automations` by when each was made (MV152 amended).
   */
  editAutomation(apiKey: string, id: string, change: Partial<Omit<IntegrationAutomation, 'id'>>): IntegrationAutomation {
    const found = this.automationsOf(apiKey).find((a) => a.id === id);
    if (!found) throw new Error(`fake: no automation ${id}`);
    Object.assign(found, change, { updated_at: change.updated_at ?? new Date().toISOString() });
    return structuredClone(found);
  }

  /** The automations of a key with none set. */
  setDefaultAutomations(automations: IntegrationAutomation[]): void {
    this.defaultAutomations = structuredClone(automations);
  }

  /** The runs started, oldest first. */
  automationRuns(): IntegrationAutomationRun[] {
    return [...this.runsByKey.values()].flatMap((e) => (e.run ? [structuredClone(e.run)] : []));
  }

  /**
   * MagickVoice's retention, for tests: the oldest `count` events recorded are forgotten (all by
   * default). A cursor at a forgotten event still serves the events after it, as MagickVoice's does
   * (MV152); a refusal of a cursor (MV122) is scripted with `failNext`.
   */
  expireEvents(count = this.eventLog.length): void {
    this.forgetEvents(this.eventLog.splice(0, count));
  }

  private forgetEvents(gone: IntegrationEvent[]): void {
    for (const e of gone) this.eventIntegrations.delete(e.id);
  }

  /** The events recorded, oldest first. */
  events(): IntegrationEvent[] {
    return structuredClone(this.eventLog);
  }

  /**
   * End run `id` as MagickVoice would (`succeeded`, `failed` or `cancelled`) and record its
   * `automation_run.finished` event; a run already finished is left as it is. The event, or null. A
   * run that did not succeed always carries an error, as MagickVoice's does (its codes:
   * `conditions_not_met`, `event_not_accepted`, `automation_paused`, `automation_deleted`,
   * `cancelled`, `engine_error`; MV149): unless said, `cancelled` for a cancelled run and
   * `engine_error` for a failed one.
   */
  finishRun(id: string, status: 'succeeded' | 'failed' | 'cancelled', error: { code: string; message: string } | null = null): IntegrationEvent | null {
    const key = this.runIds.get(id);
    const stored = key === undefined ? undefined : this.runsByKey.get(key);
    if (!stored?.run || ['succeeded', 'failed', 'cancelled'].includes(stored.run.status)) return null;
    const byDefault = status === 'cancelled' ? { code: 'cancelled', message: 'fake cancel' } : { code: 'engine_error', message: 'fake engine error' };
    return this.endRun(stored, key!, status, status === 'succeeded' ? null : (error ?? byDefault));
  }

  private endRun(stored: StoredRun, key: string, status: 'succeeded' | 'failed' | 'cancelled', error: { code: string; message: string } | null): IntegrationEvent {
    const run = stored.run!;
    const at = new Date().toISOString();
    run.status = status;
    run.finished_at = at;
    run.error = error;
    if (run.steps) {
      run.waiting_until = null;
      for (const step of run.steps) if (step.status === 'pending' || step.status === 'waiting') step.status = status === 'succeeded' ? 'sent' : 'skipped';
    }
    const progress = run.steps && !this.older ? { steps: structuredClone(run.steps), waiting_until: null } : {};
    return this.recordEvent(stored.apiKey, key, {
      kind: 'automation_run', type: 'automation_run.finished', version: 1,
      data: { id: run.id, automation_id: run.automation_id, status, error, finished_at: at, ...progress },
    });
  }

  /** Records one event as MagickVoice would emit it for `apiKey`'s account and integration. */
  private recordEvent(
    apiKey: string,
    idempotencyKey: string,
    body: Pick<IntegrationEvent, 'kind' | 'type' | 'version' | 'data'>,
  ): IntegrationEvent {
    this.eventCount += 1;
    const event = {
      id: `evt_fake_${this.eventCount}`, occurred_at: new Date().toISOString(), account_id: this.accountOf(apiKey),
      idempotency_key: idempotencyKey, ...body,
    } as IntegrationEvent;
    this.eventLog.push(event);
    this.eventIntegrations.set(event.id, this.integrationOf(apiKey));
    if (this.eventLog.length > this.maxIdempotencyKeys) {
      this.forgetEvents(this.eventLog.splice(0, this.eventLog.length - this.maxIdempotencyKeys));
    }
    return structuredClone(event);
  }

  /**
   * `event` as MagickVoice's wire spells it (the envelope, the message's id as `data.message_id`),
   * for a delivery body: `kind` is the port's discriminator, never sent.
   */
  static wireOf(event: IntegrationEvent): Record<string, unknown> {
    const { kind: _kind, ...rest } = event;
    return rest;
  }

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
    if (status !== 'queued') {
      this.recordEvent(stored.apiKey, key!, {
        kind: 'message', type: `message.${status}`, version: 1,
        data: { message_id: m.id, failure: status === 'failed' ? { code: m.failure!.code } : null },
      } as Pick<IntegrationEvent, 'kind' | 'type' | 'version' | 'data'>);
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
    this.automations.clear();
    this.defaultAutomations = [];
    this.runsByKey.clear();
    this.runIds.clear();
    this.runCount = 0;
    this.older = false;
    this.eventLog.length = 0;
    this.eventIntegrations.clear();
    this.eventCount = 0;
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

  async getMessage(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationMessage>> {
    this.record({ method: 'getMessage', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'getMessage');
    const key = this.byId.get(id);
    const stored = key === undefined ? undefined : this.byKey.get(key);
    // Any key of the message's MagickVoice account reads it, as MagickVoice answers (a key replaced on
    // the same integration still follows its messages); another account's key does not.
    if (!stored?.message || this.accountOf(stored.apiKey) !== this.accountOf(apiKey)) throw fakeTransportError('not_found');
    return { data: structuredClone(stored.message), requestId: 'req_fake' };
  }

  async listAutomations(apiKey: string, query: IntegrationPageQuery = {}): Promise<IntegrationAutomationsPage> {
    this.record({ method: 'listAutomations', keyPrefix: prefixOf(apiKey), query: { ...query } });
    this.throwIfScripted(apiKey, 'listAutomations');
    // As MagickVoice's list: what an automation was made for, never what it does (MV166).
    const page = paged(this.automationsOf(apiKey).map(({ inputs: _i, steps: _s, ready: _r, problems: _p, source, ...rest }) =>
      (source === undefined || this.older ? rest : { ...rest, source })), query);
    return { ...page, has_more: page.next_cursor !== null };
  }

  async getAutomation(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationAutomation>> {
    this.record({ method: 'getAutomation', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'getAutomation');
    const found = this.automationsOf(apiKey).find((a) => a.id === id);
    if (!found) throw fakeTransportError('not_found');
    const data = structuredClone(found);
    if (this.older) for (const key of ['source', 'inputs', 'steps', 'ready', 'problems'] as const) delete data[key];
    return { data, requestId: 'req_fake' };
  }

  /**
   * `POST /automations/{id}/runs` in the order `sendMessage` keeps (MV105, MV76): the scripted
   * failures first, then the Idempotency-Key claimed (the same request replays the original run,
   * another request under it is `409 idempotency_key_reused`), then the checks where automations
   * were scripted (an unknown id `404 not_found`, one not `active` `422 validation_failed` with
   * `details.reason` `automation_paused`, MV148), each
   * stored for the key; then a run `fake_run_<n>`, `queued`; or, where a scripted automation lists
   * event names and not this one, the run ended `cancelled` at once with `event_not_accepted` and its
   * `automation_run.finished` recorded, as MagickVoice answers (MV149).
   */
  async runAutomation(apiKey: string, request: IntegrationRunAutomationRequest): Promise<IntegrationRunAutomationResult> {
    this.record({ method: 'runAutomation', keyPrefix: prefixOf(apiKey), automationRequest: structuredClone(request) });
    this.throwIfScripted(apiKey, 'runAutomation');
    const fingerprint = JSON.stringify([request.automationId, request.eventName,
      Object.entries(request.variables).sort(([x], [y]) => (x < y ? -1 : 1)), request.data]);
    const stored = this.runsByKey.get(request.idempotencyKey);
    if (stored && stored.apiKey === apiKey) {
      if (stored.fingerprint !== fingerprint) throw fakeTransportError('idempotency_key_reused');
      if (stored.error) throw stored.error;
      return { data: this.wireRun(stored.run!), requestId: 'req_fake_original', replayed: true };
    }
    const scripted = this.automations.get(apiKey) ?? (this.defaultAutomations.length > 0 ? this.defaultAutomations : null);
    let listens = true;
    if (scripted !== null) {
      const automation = scripted.find((a) => a.id === request.automationId);
      const names = automation?.event_names;
      listens = !names || names.length === 0 || names.includes(request.eventName);
      // MagickVoice's v1 has two statuses, `active` and `paused`: one not active is paused (MV148).
      const err = !automation ? fakeTransportError('not_found') : automation.status !== 'active' ? fakeValidationError('automation_paused') : null;
      if (err) {
        this.storeRun(request.idempotencyKey, { apiKey, fingerprint, run: null, error: err });
        throw err;
      }
    }
    this.runCount += 1;
    const run: IntegrationAutomationRun = {
      id: `fake_run_${this.runCount}`, automation_id: request.automationId, status: 'queued', error: null,
      created_at: new Date().toISOString(), finished_at: null,
      ...runStepsOf(scripted?.find((a) => a.id === request.automationId)),
    };
    const entry: StoredRun = { apiKey, fingerprint, run, error: null };
    this.storeRun(request.idempotencyKey, entry);
    this.runIds.set(run.id, request.idempotencyKey);
    if (!listens) {
      this.endRun(entry, request.idempotencyKey, 'cancelled', {
        code: 'event_not_accepted', message: 'The automation does not listen for this event name, so it did nothing.',
      });
    }
    return { data: this.wireRun(run), requestId: `req_fake_run_${this.runCount}`, replayed: false };
  }

  async getAutomationRun(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationAutomationRun>> {
    this.record({ method: 'getAutomationRun', keyPrefix: prefixOf(apiKey), id });
    this.throwIfScripted(apiKey, 'getAutomationRun');
    const key = this.runIds.get(id);
    const stored = key === undefined ? undefined : this.runsByKey.get(key);
    // MagickVoice scopes a run to the integration that started it: any key of that integration reads
    // it (a replaced key included); another integration's key, even on the same account, does not.
    if (!stored?.run || this.integrationOf(stored.apiKey) !== this.integrationOf(apiKey)
      || this.accountOf(stored.apiKey) !== this.accountOf(apiKey)) throw fakeTransportError('not_found');
    return { data: this.wireRun(stored.run), requestId: 'req_fake' };
  }

  /**
   * `GET /events?after=&limit=`: the events of the key's integration (on its account) after the
   * cursor, as MagickVoice scopes its feed (MV155): another integration's, even on the same account,
   * are never served. Oldest first, 100 a page
   * unless asked. A cursor is a position (the fake's is an event's id, `evt_fake_<n>`), as
   * MagickVoice's is: one whose event aged out (`expireEvents`) still serves the events after it,
   * never refused (MV152); only one that is not a cursor is `400 invalid_request`. A refusal of a
   * cursor (MV122) is scripted with `failNext`.
   */
  async listEvents(apiKey: string, query: { after?: string; limit?: number } = {}): Promise<IntegrationEventsPage> {
    this.record({ method: 'listEvents', keyPrefix: prefixOf(apiKey), query: { ...query } });
    this.throwIfScripted(apiKey, 'listEvents');
    const account = this.accountOf(apiKey);
    const integration = this.integrationOf(apiKey);
    const mine = this.eventLog.filter((e) => e.account_id === account && this.eventIntegrations.get(e.id) === integration);
    const position = query.after === undefined ? 0 : /^evt_fake_(\d{1,12})$/.exec(query.after)?.[1];
    if (position === undefined) throw fakeTransportError('invalid_request');
    const after = mine.filter((e) => Number(e.id.slice('evt_fake_'.length)) > Number(position));
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 100);
    const data = after.slice(0, limit);
    const hasMore = after.length > limit;
    return {
      data: structuredClone(data), unreadable: [], next_cursor: data.length > 0 ? data[data.length - 1]!.id : (query.after ?? null),
      has_more: hasMore, requestId: 'req_fake',
    };
  }

  private automationsOf(apiKey: string): IntegrationAutomation[] {
    return this.automations.get(apiKey) ?? this.defaultAutomations;
  }

  private storeRun(idempotencyKey: string, entry: StoredRun): void {
    this.runsByKey.set(idempotencyKey, entry);
    if (this.runsByKey.size > this.maxIdempotencyKeys) {
      const oldest = this.runsByKey.keys().next().value!;
      const gone = this.runsByKey.get(oldest)!.run;
      if (gone) this.runIds.delete(gone.id);
      this.runsByKey.delete(oldest);
    }
  }

  /** The MagickVoice integration a key belongs to: its identity's, else the default identity's. */
  private integrationOf(apiKey: string): string {
    return (this.identities.get(apiKey) ?? this.defaultIdentity).integration.id;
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

/** A new run's steps (MV169): the automation's sends and webhooks, not reached yet; none where it is not described. */
function runStepsOf(automation: IntegrationAutomation | undefined): Pick<IntegrationAutomationRun, 'steps' | 'waiting_until'> {
  if (!automation?.steps) return {};
  return {
    steps: automation.steps.filter((s) => s.kind === 'send' || s.kind === 'webhook').map((s) => ({
      index: s.index, step_id: s.step_id, kind: s.kind, channel: s.channel, status: 'pending', error_code: null, blank: null,
      connection_name: s.connection?.name ?? null, template_name: s.template?.name ?? null,
    })),
    waiting_until: null,
  };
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
