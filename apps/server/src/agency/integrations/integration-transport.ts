/*
 * The port every call to MagickVoice goes through (docs/integrations.md).
 *
 * Agency never imports an HTTP client or the MagickVoice SDK outside ONE adapter file. The
 * module ships two implementations of this interface:
 *
 *  - the fake (`fake-integration-transport.ts`), used by tests and the e2e simulator;
 *  - the fetch adapter (`magickvoice-fetch-transport.ts`), the only file that talks to
 *    `GET /integrations/v1/me`. Phase 2 swaps `@magickvoice/sdk` in by changing only that file.
 *
 * The error codes below are the v1 API's closed list plus the SDK's three client-side codes,
 * spelt exactly as the SDK spells them, so the swap changes no caller.
 */

/** The v1 API's closed list of error codes (the `error.code` of its envelope). */
export const MAGICKVOICE_API_ERROR_CODES = [
  'invalid_request',
  'unauthenticated',
  'insufficient_credits',
  'permission_denied',
  'capability_disabled',
  'not_found',
  'conflict',
  'idempotency_key_reused',
  'validation_failed',
  'rate_limited',
  'internal_error',
  'service_unavailable',
] as const;

/** Codes the client itself produces: no response, too slow, or a body that is not v1's. */
export const MAGICKVOICE_CLIENT_ERROR_CODES = [
  'connection_error',
  'timeout',
  'unexpected_response',
] as const;

export type MagickVoiceApiErrorCode = (typeof MAGICKVOICE_API_ERROR_CODES)[number];
export type MagickVoiceClientErrorCode = (typeof MAGICKVOICE_CLIENT_ERROR_CODES)[number];
export type MagickVoiceErrorCode = MagickVoiceApiErrorCode | MagickVoiceClientErrorCode;

export const MAGICKVOICE_SCOPES = [
  'messaging.send',
  'messaging.read',
  'automations.trigger',
  'events.read',
] as const;
export type MagickVoiceScope = (typeof MAGICKVOICE_SCOPES)[number];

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
 */
export class IntegrationTransportError extends Error {
  readonly code: MagickVoiceErrorCode;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;

  constructor(args: {
    code: MagickVoiceErrorCode;
    message: string;
    status?: number | null;
    requestId?: string | null;
    retryable: boolean;
    retryAfterSeconds?: number | null;
  }) {
    super(args.message);
    this.name = 'IntegrationTransportError';
    this.code = args.code;
    this.status = args.status ?? null;
    this.requestId = args.requestId ?? null;
    this.retryable = args.retryable;
    this.retryAfterSeconds = args.retryAfterSeconds ?? null;
  }
}

/** One action the outbox worker hands over. Phase 1 sends only through the fake. */
export interface IntegrationSendRequest {
  /** `run_<id>`: the same key on every try, so MagickVoice never acts twice. */
  idempotencyKey: string;
  action:
    | {
        kind: 'whatsapp_template';
        connectionId: string;
        to: string;
        templateName: string;
        language: string;
        variables: Record<string, string>;
      }
    | {
        kind: 'run_automation';
        automationId: string;
        eventName: string;
        variables: Record<string, string>;
      };
}

export interface IntegrationSendResult {
  /** MagickVoice's id for what it did (a message id or an automation run id). */
  externalId: string;
  status: 'accepted' | 'sent';
}

export interface IntegrationTransport {
  /** Checks a key. Throws `IntegrationTransportError`; never retries (the caller decides). */
  me(apiKey: string): Promise<IntegrationIdentity>;
  /** Sends one action. Throws `IntegrationTransportError`; never retries. */
  send(apiKey: string, request: IntegrationSendRequest): Promise<IntegrationSendResult>;
}
