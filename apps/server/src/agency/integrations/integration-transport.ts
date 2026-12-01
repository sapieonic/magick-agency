/*
 * The port every call to MagickVoice goes through (docs/integrations.md §3, MV15, MV68).
 *
 * Agency never imports an HTTP client or the MagickVoice SDK outside ONE adapter file. The
 * module ships two implementations of this interface:
 *
 *  - the fake (`fake-integration-transport.ts`), used by tests and the e2e simulator;
 *  - the fetch adapter (`magickvoice-fetch-transport.ts`), the only file that talks to
 *    MagickVoice's public v1 API. The swap to `@magickvoice/sdk` changes only that file (§9).
 *
 * The surface mirrors the v1 API's operations and the SDK 0.2's methods: `me`, `listConnections`,
 * `getConnection`, `listTemplates`, `getTemplate`, `sendMessage` and `getMessage` (the SDK 0.3's
 * name for 0.2's `messages.retrieve`, MV15 amended), and from phase 3 the SDK 0.3's
 * `automations.list/get/run`, `automationRuns.get` and `events.list` (`listAutomations`,
 * `getAutomation`, `runAutomation`, `getAutomationRun`, `listEvents`, MV105). Each is
 * ONE try (no retries: the caller decides, MV37), with the key as a bearer token; the results are
 * the API's own shapes (snake_case, as the SDK answers them), each with the answer's request id.
 *
 * The error codes below are the v1 API's closed list plus the SDK's three client-side codes,
 * spelt exactly as the SDK spells them, so the swap changes no caller.
 */

import type {
  MagickVoiceErrorCode,
  IntegrationValidationReason,
} from '@magick-agency/contracts/api/agency/integrations';

/*
 * The v1 API's closed list of error codes, the client's three, each code's status and retryability
 * (MAGICKVOICE_ERROR_TABLE), the scopes and the key's format are the wire
 * contract's (`packages/contracts/src/api/agency/integrations.ts`), so the console's link page
 * and this port read one list. Re-exported here under the same names.
 */
export {
  MAGICKVOICE_API_ERROR_CODES,
  MAGICKVOICE_CLIENT_ERROR_CODES,
  MAGICKVOICE_ERROR_TABLE,
  INTEGRATION_MESSAGE_FAILURE_CODES,
  INTEGRATION_MESSAGE_STATUSES,
  MAGICKVOICE_SCOPES,
  INTEGRATION_VALIDATION_REASONS,
  MAGICKVOICE_KEY_PATTERN,
  MAGICKVOICE_KEY_PREFIX_LENGTH,
  type MagickVoiceApiErrorCode,
  type MagickVoiceClientErrorCode,
  type MagickVoiceErrorCode,
  type IntegrationMessageFailureCode,
  type IntegrationMessageStatus,
  type MagickVoiceScope,
  type IntegrationValidationReason,
} from '@magick-agency/contracts/api/agency/integrations';

/** What `GET /integrations/v1/me` says about a key. */
export interface IntegrationIdentity {
  integration: { id: string; name: string };
  key: { id: string; prefix: string };
  scopes: string[];
  account: { id: string; name: string };
  tenant: { id: string; name: string };
  capabilities: Record<string, boolean>;
}

/**
 * One failed call. `retryable` is true for network errors, timeouts, 429 and 5xx; every other
 * status is final. `retryAfterSeconds` is the server's `Retry-After`, when it sent one.
 * `validationReason` is a `422 validation_failed`'s `details.reason` when it is one of the closed
 * list (MV68), else null; `variables` the template keys a `missing_variables` or
 * `unknown_variables` refusal names (`details.variables`: keys, never values), else null.
 */
export class IntegrationTransportError extends Error {
  readonly code: MagickVoiceErrorCode;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;
  readonly validationReason: IntegrationValidationReason | null;
  readonly variables: readonly string[] | null;
  /**
   * Whether the request reached MagickVoice. `false` only when it is known not to have (the
   * connection was never made: DNS, refused, unreachable, the TLS handshake), so nothing can have
   * been sent (MV97); `true` when an answer came; null when it cannot be told (a timeout, a reset).
   */
  readonly requestSent: boolean | null;

  constructor(args: {
    code: MagickVoiceErrorCode;
    message: string;
    status?: number | null;
    requestId?: string | null;
    retryable: boolean;
    retryAfterSeconds?: number | null;
    validationReason?: IntegrationValidationReason | null;
    variables?: readonly string[] | null;
    requestSent?: boolean | null;
  }) {
    super(args.message);
    this.name = 'IntegrationTransportError';
    this.code = args.code;
    this.status = args.status ?? null;
    this.requestId = args.requestId ?? null;
    this.retryable = args.retryable;
    this.retryAfterSeconds = args.retryAfterSeconds ?? null;
    this.validationReason = args.validationReason ?? null;
    this.variables = args.variables ?? null;
    this.requestSent = args.requestSent ?? (args.status !== null && args.status !== undefined ? true : null);
  }
}

/** A successful answer: the API's body and the answer's request id (`X-Request-Id`). */
export interface IntegrationResponse<T> {
  data: T;
  requestId: string | null;
}

/** One page of a v1 list. `next_cursor` is null on the last page; pass it back as given. */
export interface IntegrationPage<T> {
  data: T[];
  next_cursor: string | null;
  requestId: string | null;
}

/** A page's query: the opaque cursor and the page size (1–100; MagickVoice's default 25). */
export interface IntegrationPageQuery {
  cursor?: string;
  limit?: number;
}

/** One of the account's messaging connections (a sending number), as `GET /connections` lists it. */
export interface IntegrationConnection {
  id: string;
  /** `whatsapp` (a Business number, templates only) or `whatsapp_personal`; a later channel as MagickVoice spells it. */
  channel: string;
  name: string;
  /** `active`: it can send now. */
  status: string;
  phone_number: string | null;
  created_at: string;
  updated_at: string;
}

/** One parameter a template requires. `variable` is the key to send its value under, null for media or location. */
export interface IntegrationTemplateParameter {
  component: string;
  type: string;
  position: number | null;
  name: string | null;
  example: string | null;
  variable: string | null;
  button_index: number | null;
  button_sub_type: string | null;
}

/** A message template the account's WhatsApp Business numbers can send. Only `approved` sends. */
export interface IntegrationTemplate {
  id: string;
  channel: string;
  name: string;
  language: string;
  category: string | null;
  status: string;
  header_format: string | null;
  requires_media_header: boolean;
  parameters: IntegrationTemplateParameter[];
  created_at: string;
  updated_at: string;
}

/** One message sent through v1 and its status (`queued → sent → delivered → read`, or `failed`). */
export interface IntegrationMessage {
  id: string;
  connection_id: string;
  channel: string;
  to: string;
  type: string;
  template: { name: string; language: string } | null;
  /** One of `INTEGRATION_MESSAGE_STATUSES`, or a later status as MagickVoice spells it. */
  status: string;
  failure: { code: string; message: string } | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
}

/** `POST /messages`: one approved template to one number, from one of the account's connections. */
export interface IntegrationSendMessageRequest {
  /** The `Idempotency-Key` (the run's `run_<id>`): the same on every try, so MagickVoice acts once. */
  idempotencyKey: string;
  connectionId: string;
  /** E.164. */
  to: string;
  template: {
    name: string;
    language: string;
    /** Keyed by each parameter's `variable`. Empty: sent without `variables` (a template with none). */
    variables: Record<string, string>;
  };
}

/** A message MagickVoice accepted (201), or the stored answer replayed for the same key (`Idempotent-Replayed: true`). */
export interface IntegrationSendMessageResult extends IntegrationResponse<IntegrationMessage> {
  /** Kept though nothing reads it yet: the port mirrors the SDK's surface on purpose. */
  replayed: boolean;
}

export interface IntegrationTransport {
  /** Checks a key. Throws `IntegrationTransportError`; never retries (the caller decides). */
  me(apiKey: string): Promise<IntegrationIdentity>;
  /** `GET /connections`: one page of the account's connections, filtered by channel. */
  listConnections(apiKey: string, query?: IntegrationPageQuery & { channel?: string }): Promise<IntegrationPage<IntegrationConnection>>;
  /** `GET /connections/{id}`. Another account's id is `not_found`. Unused for now: the port mirrors the SDK on purpose. */
  getConnection(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationConnection>>;
  /** `GET /templates`: one page of the account's templates, filtered by language and status. */
  listTemplates(apiKey: string, query?: IntegrationPageQuery & { language?: string; status?: string }): Promise<IntegrationPage<IntegrationTemplate>>;
  /** `GET /templates/{id}`. Unused for now: the port mirrors the SDK on purpose. */
  getTemplate(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationTemplate>>;
  /** `POST /messages` with the request's `Idempotency-Key`. Throws `IntegrationTransportError`; never retries. */
  sendMessage(apiKey: string, request: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult>;
  /** `GET /messages/{id}`: the message and its status now. */
  getMessage(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationMessage>>;
  /** `GET /automations` (scope `automations.read`, MV105): one page of the key account's `external.event` automations. */
  listAutomations(apiKey: string, query?: IntegrationPageQuery): Promise<IntegrationAutomationsPage>;
  /** `GET /automations/{id}`. Another account's id is `not_found`. */
  getAutomation(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationAutomation>>;
  /**
   * `POST /automations/{id}/runs` (scope `automations.trigger`) with the request's `Idempotency-Key`
   * (the run's `run_<id>`, MV32): 202 and the run MagickVoice queued, or the original run replayed
   * for the same key. Throws `IntegrationTransportError`; never retries.
   */
  runAutomation(apiKey: string, request: IntegrationRunAutomationRequest): Promise<IntegrationRunAutomationResult>;
  /** `GET /automation-runs/{id}` (scope `automations.read`): the run and its status now. */
  getAutomationRun(apiKey: string, id: string): Promise<IntegrationResponse<IntegrationAutomationRun>>;
  /** `GET /events?after=&limit=` (scope `events.read`): one page of the account's events after a cursor. */
  listEvents(apiKey: string, query?: { after?: string; limit?: number }): Promise<IntegrationEventsPage>;
}

// ── Phase 3: automations and events (MV105–MV107) ────────────────────────────────────────────────

/** One of the key account's automations that start on `external.event`, as `GET /automations` lists it. */
export interface IntegrationAutomation {
  id: string;
  name: string;
  /** `active`, `paused` or `draft`, or a later word as MagickVoice spells it. */
  status: string;
  /** The event names it listens for, when it names any. */
  event_names: string[] | null;
  /** An example `data` it expects, when it gives one. */
  sample_payload: Record<string, unknown> | null;
  updated_at: string;
}

/**
 * A page of automations: `has_more` as MagickVoice answers it, `next_cursor` when it sends one.
 * `has_more` absent: not said (MagickVoice's v1 always says it), and the reader goes on by the cursor (MV158).
 */
export interface IntegrationAutomationsPage extends IntegrationPage<IntegrationAutomation> {
  has_more?: boolean;
}

/** One run of an automation (`queued → running → succeeded | failed | cancelled`). */
export interface IntegrationAutomationRun {
  id: string;
  automation_id: string;
  /** One of `INTEGRATION_AUTOMATION_RUN_STATUSES`, or a later word as MagickVoice spells it. */
  status: string;
  /** Why it failed, when it did. */
  error: { code: string; message: string } | null;
  created_at: string;
  finished_at: string | null;
}

/** An automation run's statuses at MagickVoice; the last three are final. */
export const INTEGRATION_AUTOMATION_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type IntegrationAutomationRunStatus = (typeof INTEGRATION_AUTOMATION_RUN_STATUSES)[number];

/** `POST /automations/{id}/runs`: start one automation for one event. */
export interface IntegrationRunAutomationRequest {
  /** The `Idempotency-Key` (the run's `run_<id>`): the same on every try, so MagickVoice starts it once. */
  idempotencyKey: string;
  automationId: string;
  /** The rule's trigger kind (`call.dispositioned`, `campaign.paused`, ...): the automation's `external.event` name (MV26). */
  eventName: string;
  /** The rule's variables, rendered at the enqueue. */
  variables: Record<string, string>;
  /** A small object about the event (MV117): ids and names only, never a secret. */
  data: Record<string, unknown>;
}

/** A run MagickVoice queued (202), or the original run replayed for the same key. */
export interface IntegrationRunAutomationResult extends IntegrationResponse<IntegrationAutomationRun> {
  replayed: boolean;
}

/** The message events MagickVoice signs and sends, and lists. */
export const INTEGRATION_MESSAGE_EVENT_TYPES = ['message.sent', 'message.delivered', 'message.read', 'message.failed'] as const;
export type IntegrationMessageEventType = (typeof INTEGRATION_MESSAGE_EVENT_TYPES)[number];
export const INTEGRATION_AUTOMATION_RUN_FINISHED = 'automation_run.finished' as const;

/** What every event carries: its id (the de-dup key), when it happened, the account, the key it is about. */
interface IntegrationEventBase {
  id: string;
  occurred_at: string;
  /** MagickVoice's account the event is about: must be the link's (MV111). */
  account_id: string;
  /** The `Idempotency-Key` the message was sent, or the run started, with (Agency's `run_<id>`); null when none. */
  idempotency_key: string | null;
}

/** `message.sent`, `.delivered`, `.read` or `.failed`: a message's status moved. */
export interface IntegrationMessageEvent extends IntegrationEventBase {
  kind: 'message';
  type: IntegrationMessageEventType;
  version: 1;
  data: {
    message_id: string;
    /** For `message.failed`: MagickVoice's failure code (`INTEGRATION_MESSAGE_FAILURE_CODES`, or another). */
    failure: { code: string } | null;
  };
}

/** `automation_run.finished`: a run reached its end. */
export interface IntegrationAutomationRunFinishedEvent extends IntegrationEventBase {
  kind: 'automation_run';
  type: typeof INTEGRATION_AUTOMATION_RUN_FINISHED;
  version: 1;
  data: {
    id: string;
    automation_id: string;
    status: Extract<IntegrationAutomationRunStatus, 'succeeded' | 'failed' | 'cancelled'>;
    error: { code: string; message: string } | null;
    finished_at: string | null;
  };
}

/** An event of a type or version this build does not know: accepted (signed, de-duplicated) and ignored. */
export interface IntegrationOtherEvent extends IntegrationEventBase {
  kind: 'other';
  type: string;
  version: number;
  data: null;
}

/** The typed event union `webhooks.verify` answers, and `events.list` pages. */
export type IntegrationEvent = IntegrationMessageEvent | IntegrationAutomationRunFinishedEvent | IntegrationOtherEvent;

/**
 * One page of `GET /events`. An entry that is not a readable event does not fail the page
 * (docs/integrations.md MV121 amended): it is left out of `data` and listed in `unreadable`, by its
 * `id` when that reads as one, so the sweep can judge it and go on.
 */
export interface IntegrationEventsPage {
  data: IntegrationEvent[];
  /** The entries that are not readable events, in page order: their `id` (a string of 1–128), else null. Never the body. */
  unreadable: Array<{ id: string | null }>;
  next_cursor: string | null;
  /** Absent: not said (MagickVoice's v1 always says it); the sweep goes on by the cursor (MV158). */
  has_more?: boolean;
  requestId: string | null;
}

/** Why a delivery's signature did not verify (`webhooks.verify`'s signature error), a closed list (MV107). */
export const INTEGRATION_WEBHOOK_SIGNATURE_REASONS = ['missing_headers', 'malformed', 'expired', 'mismatch', 'invalid_payload'] as const;
export type IntegrationWebhookSignatureReason = (typeof INTEGRATION_WEBHOOK_SIGNATURE_REASONS)[number];

/** A delivery that did not verify, or whose body is not an event. Carries no part of the body or the secret. */
export class IntegrationWebhookSignatureError extends Error {
  readonly reason: IntegrationWebhookSignatureReason;

  constructor(reason: IntegrationWebhookSignatureReason) {
    super(`webhook signature: ${reason}`);
    this.name = 'IntegrationWebhookSignatureError';
    this.reason = reason;
  }
}
