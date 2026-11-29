/*
 * The fake MagickVoice transport (docs/integrations.md §3, MV15): tests and the e2e stack use it
 * in place of `magickvoice-fetch-transport.ts` (`AGENCY_MAGICKVOICE_TRANSPORT=fake`). It makes no
 * network call. It is scriptable and it records what it was asked:
 *
 *  - `me(key)`: the identity set for that key (`setIdentity`), else the default identity (one
 *    integration, "Agency link" on the "Collections" account, whatever the key), unless the key
 *    was told to fail (`failKey`), the next call was (`failNext`), or unknown keys are refused
 *    (`refuseUnknownKeys`, `unauthenticated`).
 *  - `send(key, request)`: `{ externalId: 'fake_<n>', status: 'accepted' }`, unless told to fail.
 *    The same idempotency key answers the same external id, as MagickVoice's replay would.
 *
 * Every call is kept in `calls`, the key as its prefix only, so a test can assert what reached
 * MagickVoice and in what order without the full key ever being written anywhere.
 */
import { MAGICKVOICE_KEY_PREFIX_LENGTH } from '@magick-agency/contracts/api/agency/integrations';
import {
  IntegrationTransportError,
  type IntegrationIdentity,
  type IntegrationSendRequest,
  type IntegrationSendResult,
  type IntegrationTransport,
  type MagickVoiceErrorCode,
} from './integration-transport.js';

export interface FakeTransportCall {
  method: 'me' | 'send';
  keyPrefix: string;
  request?: IntegrationSendRequest;
}

/**
 * The capabilities MagickVoice's `/me` answers: its whole governance catalogue, by dotted key
 * (contract §4), as a newly made tenant with integrations switched on has them.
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

/** An `IntegrationTransportError` as the fetch adapter would raise it for `code`. */
export function fakeTransportError(code: MagickVoiceErrorCode, extra: { status?: number | null; retryAfterSeconds?: number | null } = {}): IntegrationTransportError {
  const status = extra.status !== undefined ? extra.status : FAKE_STATUS[code];
  return new IntegrationTransportError({
    code,
    message: `fake ${code}`,
    status,
    requestId: status === null ? null : 'req_fake',
    retryable: FAKE_RETRYABLE.has(code) || (code === 'unexpected_response' && status !== null && (status >= 500 || status === 429)),
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
  });
}

const FAKE_STATUS: Record<MagickVoiceErrorCode, number | null> = {
  invalid_request: 400,
  unauthenticated: 401,
  insufficient_credits: 402,
  permission_denied: 403,
  capability_disabled: 403,
  not_found: 404,
  conflict: 409,
  idempotency_key_reused: 409,
  validation_failed: 422,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
  connection_error: null,
  timeout: null,
  unexpected_response: 502,
};

/** As the fetch adapter and the SDK mark them: `conflict` (contract §4), 429, 5xx and no answer. */
const FAKE_RETRYABLE = new Set<MagickVoiceErrorCode>(['conflict', 'rate_limited', 'internal_error', 'service_unavailable', 'connection_error', 'timeout']);

export class FakeIntegrationTransport implements IntegrationTransport {
  readonly calls: FakeTransportCall[] = [];
  private readonly identities = new Map<string, IntegrationIdentity>();
  private readonly keyErrors = new Map<string, IntegrationTransportError>();
  private readonly queued: IntegrationTransportError[] = [];
  private readonly sent = new Map<string, IntegrationSendResult>();
  private defaultIdentity: IntegrationIdentity = fakeIdentity();
  private refuseUnknown = false;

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

  /** Every call with this key fails with `error` (a code, or the error itself). */
  failKey(apiKey: string, error: MagickVoiceErrorCode | IntegrationTransportError): void {
    this.keyErrors.set(apiKey, typeof error === 'string' ? fakeTransportError(error) : error);
  }

  clearKey(apiKey: string): void {
    this.keyErrors.delete(apiKey);
    this.identities.delete(apiKey);
  }

  /** The next call, whatever its key, fails with `error`. Queued in order. */
  failNext(error: MagickVoiceErrorCode | IntegrationTransportError): void {
    this.queued.push(typeof error === 'string' ? fakeTransportError(error) : error);
  }

  /** A key with no identity set is refused `unauthenticated` (off: answered with the default). */
  refuseUnknownKeys(on = true): void {
    this.refuseUnknown = on;
  }

  reset(): void {
    this.calls.length = 0;
    this.identities.clear();
    this.keyErrors.clear();
    this.queued.length = 0;
    this.sent.clear();
    this.defaultIdentity = fakeIdentity();
    this.refuseUnknown = false;
  }

  async me(apiKey: string): Promise<IntegrationIdentity> {
    this.calls.push({ method: 'me', keyPrefix: apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH) });
    this.throwIfScripted(apiKey);
    const known = this.identities.get(apiKey);
    if (known) return structuredClone(known);
    if (this.refuseUnknown) throw fakeTransportError('unauthenticated');
    return { ...structuredClone(this.defaultIdentity), key: { id: this.defaultIdentity.key.id, prefix: apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH) } };
  }

  async send(apiKey: string, request: IntegrationSendRequest): Promise<IntegrationSendResult> {
    this.calls.push({ method: 'send', keyPrefix: apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH), request: structuredClone(request) });
    this.throwIfScripted(apiKey);
    const replay = this.sent.get(request.idempotencyKey);
    if (replay) return { ...replay };
    const result: IntegrationSendResult = { externalId: `fake_${this.sent.size + 1}`, status: 'accepted' };
    this.sent.set(request.idempotencyKey, result);
    return { ...result };
  }

  private throwIfScripted(apiKey: string): void {
    const next = this.queued.shift();
    if (next) throw next;
    const keyError = this.keyErrors.get(apiKey);
    if (keyError) throw keyError;
  }
}
