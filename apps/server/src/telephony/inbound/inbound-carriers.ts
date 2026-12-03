/**
 * The per-carrier inbound registry (docs/twilio.md TW19): for each carrier that takes inbound
 * calls, what the carrier-neutral inbound service (`../credentials/inbound-service.ts`), its
 * process wiring (`../credentials/index.ts`) and the inbound monitor need of it, so none of them
 * imports a carrier: the client on a tenant credential ({@link InboundCarrier.client}), its env
 * settings (its webhook base and its off-deployment fallback), how its error class reads as an
 * inbound failure, and the operator copy that names it.
 *
 * A carrier is here exactly when its catalogue entry declares `inbound` (`carrier-catalog.ts`,
 * CR11 as amended by TW19); the conformance test holds the two equal and checks each client
 * serves every member of `InboundCarrierApi`. The carrier's inbound callback routes are its own
 * (`api/routes/webhooks/<carrier>-inbound.ts`), on the route names `inbound-urls.ts` builds.
 */
import type { AppConfig } from '../../config/index.js';
import type { ResolvedCredential } from '../credentials/credential-service.js';
import { createPlivoAdapter } from '../plivo/plivo.adapter.js';
import { PlivoApiError } from '../plivo/plivo-inbound.wire.js';
import { TwilioApiError } from '../twilio/twilio.adapter.js';
import { createTwilioInboundApi } from '../twilio/twilio-inbound.api.js';
import type { InboundCarrierApi, InboundCarrierFailure } from './inbound-carrier-api.js';

/** A carrier's inbound env settings, read per call. */
export interface InboundCarrierSettings {
  /** The carrier's public base for its callbacks ('' when unset: no URLs can be given). */
  webhookBaseUrl: string;
  /** The off-deployment fallback answer URL ('' when unset: our own `inbound-fallback` route). */
  inboundFallbackAnswerUrl: string;
}

export interface InboundCarrier {
  /** The catalogue name (`telephony_providers.name`). */
  provider: string;
  /** Operator copy only (super-admin answers, log lines): never shown to a tenant (PL10, TW29). */
  copy: {
    /** The carrier as an operator knows it. */
    name: string;
    /** The env setting that is its webhook base. */
    webhookBaseEnv: string;
    /** The env setting that is its off-deployment fallback answer URL. */
    fallbackEnv: string;
  };
  /** The inbound client on a resolved tenant credential of this carrier (its fixed host). */
  client(credential: ResolvedCredential, config: AppConfig): InboundCarrierApi;
  /** This carrier's inbound settings from config. */
  settings(telephony: AppConfig['telephony']): InboundCarrierSettings;
  /** The carrier's own error class read as an inbound failure; null for any other error. */
  failureOf(err: unknown): InboundCarrierFailure | null;
}

const plivo: InboundCarrier = {
  provider: 'plivo',
  copy: { name: 'Plivo', webhookBaseEnv: 'PLIVO_WEBHOOK_BASE_URL', fallbackEnv: 'PLIVO_INBOUND_FALLBACK_ANSWER_URL' },
  client: (credential, config) => createPlivoAdapter(credential, config),
  settings: (telephony) => ({
    webhookBaseUrl: telephony.plivo.webhookBaseUrl,
    inboundFallbackAnswerUrl: telephony.plivo.inboundFallbackAnswerUrl,
  }),
  failureOf: (err) => (err instanceof PlivoApiError ? { kind: err.kind, status: err.status } : null),
};

// Tenant accounts only (TW21): a TwiML App per tenant credential; the service's own Twilio
// account has no credential row to hold inbound state.
const twilio: InboundCarrier = {
  provider: 'twilio',
  copy: { name: 'Twilio', webhookBaseEnv: 'TWILIO_WEBHOOK_BASE_URL', fallbackEnv: 'TWILIO_INBOUND_FALLBACK_URL' },
  client: (credential, config) => createTwilioInboundApi(credential, config),
  settings: (telephony) => ({
    webhookBaseUrl: telephony.twilio?.webhookBaseUrl ?? '',
    inboundFallbackAnswerUrl: telephony.twilio?.inboundFallbackUrl ?? '',
  }),
  failureOf: (err) => (err instanceof TwilioApiError ? { kind: err.kind, status: err.httpStatus } : null),
};

const INBOUND_CARRIERS: ReadonlyMap<string, InboundCarrier> = new Map([plivo, twilio].map((c) => [c.provider, c]));

/** The inbound entry for `provider`, or undefined for a carrier that takes no inbound calls (or no carrier). */
export function findInboundCarrier(provider: string | null | undefined): InboundCarrier | undefined {
  return typeof provider === 'string' ? INBOUND_CARRIERS.get(provider) : undefined;
}

/** Every carrier with an inbound entry. */
export function inboundCarrierNames(): string[] {
  return [...INBOUND_CARRIERS.keys()];
}

/**
 * Each inbound carrier's off-deployment fallback from config: the env setting that holds it and
 * its value ('' when unset); null for a carrier with no inbound entry. The inbound monitor's
 * outage-cover warning reads it (`../credentials/inbound-monitor.ts`).
 */
export function inboundFallbackOf(telephony: AppConfig['telephony']): (provider: string) => { env: string; url: string } | null {
  return (provider) => {
    const carrier = findInboundCarrier(provider);
    return carrier ? { env: carrier.copy.fallbackEnv, url: carrier.settings(telephony).inboundFallbackAnswerUrl } : null;
  };
}

/** `err` read by whichever inbound carrier's error class it is, with that carrier's entry; null for anything else. */
export function inboundCarrierFailure(err: unknown): (InboundCarrierFailure & { carrier: InboundCarrier }) | null {
  for (const carrier of INBOUND_CARRIERS.values()) {
    const failure = carrier.failureOf(err);
    if (failure) return { ...failure, carrier };
  }
  return null;
}
