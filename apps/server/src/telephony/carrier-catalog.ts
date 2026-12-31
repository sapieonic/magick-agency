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
import { gossipCapabilities } from './gossip/gossip.capabilities.js';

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
   * False: a campaign on it never dials predictively, although a hang-up stops it ringing
   * (docs/gossip.md GS9). An opt-out only: absent, `cancelsRinging` decides (PD3), and it can
   * never grant what `cancelsRinging` does not.
   */
  readonly predictive?: false;
  /**
   * False: no call on it is ever recorded, whatever the campaign or the soft phone asks
   * (docs/gossip.md GS11), so its calls have no playback, transcript or AI summary. Absent: a
   * call is recorded when it is asked for, as on every other carrier. Read through
   * {@link carrierRecordsCalls}.
   */
  readonly recording?: false;
  /**
   * True: a call on its service account may only present a number of our inventory
   * (`phone_numbers`), whatever `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` says (docs/gossip.md
   * GS5): the number decides which trunk the call goes out on. Absent: the setting decides.
   */
  readonly callerIdsFromInventoryOnly?: true;
  /** True: a number on it goes out on one SIP trunk, chosen when the number is added (docs/gossip.md GS2). */
  readonly numbersNeedTrunk?: true;
  /**
   * True: no campaign may be put on its service account while this server is not configured for it
   * (docs/gossip.md GS1). Absent: such a campaign is saved, and refused when it is started, as on
   * every other carrier with an optional service account. Read where a campaign's carrier is
   * judged (`agency/campaign-carrier.ts`).
   */
  readonly campaignsNeedReadyServiceAccount?: true;
  /**
   * True: its adapter holds a caller ID the carrier cannot take dials from for now
   * (`caller-id-hold.ts`), and pacing leaves a held one out (docs/gossip.md §5).
   */
  readonly holdsBusyCallerIds?: true;
  /**
   * True: a dial that may have rung the person, with no answer to say so, spends one of the
   * contact's own attempts (docs/gossip.md §5). Absent: it is charged to the our-fault ledger.
   */
  readonly unknownDialSpendsAttempt?: true;
  /**
   * True: people, or dials, that the trunk did not take pause a campaign, on the SERVICE account too
   * (docs/gossip.md §5; `agency/trunk-trouble-breaker.ts`).
   * Absent: refusals are counted for a tenant's own account only (PL11).
   */
  readonly trunkFaultsPauseCampaign?: true;
  /**
   * Whether its recording URLs, on every account it supports, are unauthenticated. A fact
   * about the carrier only: it no longer changes playback, which streams every recording
   * through our proxy and never hands a viewer the URL (docs/security.md SEC80, SEC81; it once
   * sent VoiceLink's URL to the browser, CR12).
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
  [voicelinkCapabilities, plivoCapabilities, twilioCapabilities, gossipCapabilities].map((c) => [c.name, c]),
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
 * declaring `cancelsRinging` and passing the conformance test, unless it opts out (`predictive:
 * false`, GS9). Read by the conditions check and by pacing's 1:1 fallback (`carrier_not_capable`).
 */
export function carrierSupportsPredictive(provider: string | null | undefined): boolean {
  return carrierCancelsRinging(provider) && findCarrier(provider)?.predictive !== false;
}

/**
 * Whether predictive dialling is off on this carrier by its own opt-out (GS9), and not because a
 * hang-up cannot stop it ringing: what a refusal must say instead of "cannot cancel".
 */
export function carrierOptsOutOfPredictive(provider: string | null | undefined): boolean {
  return carrierCancelsRinging(provider) && findCarrier(provider)?.predictive === false;
}

/**
 * Whether a call on this carrier may be recorded at all (GS11). Only a carrier that declares it
 * records nothing says no: a name no carrier answers to is not one of those, and is refused
 * where it would be dialled.
 */
export function carrierRecordsCalls(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.recording !== false;
}

/** Whether pacing leaves out a caller ID this carrier's adapter holds (`caller-id-hold.ts`). */
export function carrierHoldsBusyCallerIds(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.holdsBusyCallerIds === true;
}

/** Whether a dial of unknown outcome on this carrier spends one of the contact's own attempts. */
export function carrierChargesUnknownDials(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.unknownDialSpendsAttempt === true;
}

/** Whether this carrier's trunk faults and refusals pause a campaign on the service's own account. */
export function carrierTrunkFaultsPause(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.trunkFaultsPauseCampaign === true;
}

/** Whether a number on this carrier must name a SIP trunk (GS2). */
export function carrierNumbersNeedTrunk(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.numbersNeedTrunk === true;
}

/** Whether a service-account call on this carrier may only present a number of our inventory (GS5). */
export function carrierCallerIdsFromInventoryOnly(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.callerIdsFromInventoryOnly === true;
}
