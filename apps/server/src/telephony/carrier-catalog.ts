// The carrier catalogue: every carrier, listed once, with what it declares about itself
// (docs/carriers.md §2.2). Built from each carrier's own `<carrier>/<carrier>.capabilities.ts`,
// which loads no codecs and no adapters, so the agency repository's projections, the dialer's
// `provider` metric label and the route code can read it without loading the carrier modules
// and the codec tables they build at load (`test/unit/db/projections-import-graph.test.ts`).
//
// Every rule that asks which carrier ACCOUNT a campaign, number or call may be on reads the
// mode helpers below (CR1), never a carrier's name and never whether a credential spec exists.
// `test/unit/telephony/carrier-conformance.test.ts` holds every per-carrier list (modules,
// adapters, credential specs, recording access) equal to this one (CR14).
import type { AppConfig } from '../config/index.js';
import { plivoCapabilities } from './plivo/plivo.capabilities.js';
import { voicelinkCapabilities } from './voicelink/voicelink.capabilities.js';
import { twilioCapabilities } from './twilio/twilio.capabilities.js';

/** The env-only carrier settings (`config.telephony`). */
export type TelephonyConfig = AppConfig['telephony'];

/** What a carrier declares about itself, without its codec or adapters (`CarrierModule` repeats `cancelsRinging`). */
export interface CarrierDescriptor {
  /** The provider name: `agency_calls.provider`, `telephony_providers.name`, its carrier module's name. */
  readonly name: string;
  /** Whether a hang-up stops a dial still ringing (`CarrierModule.cancelsRinging`, SP3). */
  readonly cancelsRinging: boolean;
  /**
   * Whether this server can ask the carrier to tell a person from an answering machine on an
   * answered outbound call (docs/predictive.md PD6, §4): its adapter sends synchronous detection
   * on a dial that asks (`OutboundCallRequest.machineDetection`) and its lifecycle reads the
   * verdict (`CarrierEventFacts.answeredByMachine`). Declared only once the code behind it exists
   * and the conformance test drives it (stage 8: Plivo and Twilio; VoiceLink has none), so the
   * campaign option is never offered on a carrier that would ignore it.
   */
  readonly machineDetection: boolean;
  /**
   * The account modes it supports (CR1). `service`: the service's own account, configured from
   * env, the row's credential null. `tenant`: a tenant's own account, the row's credential set.
   */
  readonly accounts: { readonly service: boolean; readonly tenant: boolean };
  /** Whether a tenant account on it takes inbound calls (docs/inbound.md; CR11). */
  readonly inbound: boolean;
  /**
   * Whether its recording URLs, on every account it supports, are unauthenticated and playable
   * by the viewer's browser directly (`utils/recording-url-resolver.ts`). A call on the
   * service's account goes to the client as its raw URL; a call pinned to a credential goes
   * through the recording proxy, which checks the credential and then redirects the viewer to
   * the URL rather than fetching it (CR12).
   */
  readonly recordingsArePublic: boolean;
  /**
   * The carrier's webhook namespace, from env only, never from tenant data (the SSRF rule in
   * `factory.ts`). Read by `core/webhook-url-builder.ts`.
   */
  webhookBaseUrl(telephony: TelephonyConfig): string;
  /**
   * Whether this server is configured to dial on a tenant's account of this carrier, beyond the
   * webhook base (`carrier-dial-readiness.ts`, PL12): e.g. an API host taken from env. Absent:
   * nothing more is needed (Plivo's API host is a constant). Read from env only.
   */
  tenantAccountsReady?(telephony: TelephonyConfig): boolean;
  /**
   * Whether the service's own account on this carrier is configured, for a carrier whose service
   * account is OPTIONAL (docs/twilio.md TW3): read by `carrierDialReady(p, 'service')` with the
   * webhook base, so a service account that is not ready is not offered, a campaign on it is not
   * started, and a dial on it is refused unsent. Absent: the service account is required at load
   * (VoiceLink's, `config/blocks/voice.ts`) and is not judged again. Declared only with
   * `accounts.service` (the conformance test). Read from env only.
   */
  serviceAccountReady?(telephony: TelephonyConfig): boolean;
}

const CATALOG: ReadonlyMap<string, CarrierDescriptor> = new Map(
  [voicelinkCapabilities, plivoCapabilities, twilioCapabilities].map((c) => [c.name, c]),
);

/** The descriptor for a provider name, or undefined for a name no carrier answers to. */
export function findCarrier(provider: string | null | undefined): CarrierDescriptor | undefined {
  return provider ? CATALOG.get(provider) : undefined;
}

/**
 * Every carrier in the catalogue: what the conformance test holds every registry equal to, and
 * the whole vocabulary of the dialer's `provider` metric label besides `other`
 * (`providerLabel` in `agency/agency-dialer.ts`), so a carrier added here is a new label value.
 */
export function carrierNames(): string[] {
  return [...CATALOG.keys()];
}

/** May a campaign, number or call on this carrier have a null credential (the service's own account)? */
export function carrierHasServiceAccount(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.accounts.service === true;
}

/** May a campaign, number or call on this carrier be pinned to a tenant credential? */
export function carrierTakesTenantAccounts(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.accounts.tenant === true;
}

/** Whether a tenant account on this carrier takes inbound calls (CR11). */
export function carrierSupportsInbound(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.inbound === true;
}

/**
 * The account-mode check for one row (CR1): a null credential needs a service account, a set
 * one needs tenant accounts. An unknown carrier allows neither.
 */
export function carrierAccountModeAllowed(provider: string | null | undefined, credentialId: string | null): boolean {
  return credentialId === null ? carrierHasServiceAccount(provider) : carrierTakesTenantAccounts(provider);
}

/**
 * Whether a hang-up stops a call on this carrier ringing. Fails closed, like
 * `canCancelRinging`: no provider (the leg is not placed yet) or a name no carrier answers to
 * reads as unable, so the agent is warned rather than misled.
 */
export function carrierCancelsRinging(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.cancelsRinging === true;
}

/** Whether this carrier declares answering-machine detection (PD6). Fails closed like the others. */
export function carrierDetectsMachines(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.machineDetection === true;
}

/**
 * Whether a campaign on this carrier may dial predictively (PD3, docs/predictive.md §4): it rings
 * more customers than there are free agents, so the surplus must be cancellable while it rings.
 * Read from the declaration, never from the carrier's name: a new carrier gets predictive by
 * declaring `cancelsRinging` and passing the conformance test. Read by the conditions check and by
 * pacing's 1:1 fallback (`carrier_not_capable`).
 */
export function carrierSupportsPredictive(provider: string | null | undefined): boolean {
  return carrierCancelsRinging(provider);
}
