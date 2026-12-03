// Whether a carrier can place calls from this server at all (PL12), decided from the
// carrier module registry and the carrier's env settings, never by a provider name.
//
// A carrier can dial when a carrier module answers to it and its webhook namespace is
// configured: the bridge hands every dial callback URLs under that base, and with none it
// refuses every dial before the carrier is asked (`carrier_dial_not_sent`,
// `webrtc-bridge-manager.ts` step 5b). A tenant-account carrier's base is optional
// (`PLIVO_WEBHOOK_BASE_URL`), so while it is unset its accounts are not offered to campaigns
// and a campaign pinned to one is not started. A tenant account may need more of this
// server's env than the webhook base (VoiceLink: its API host, CR2); the carrier says so in its
// catalogue entry (`tenantAccountsReady`).
//
// The service's own account (docs/twilio.md TW3, amending CR10's "not checked again here"): a
// carrier whose service account is required at load (VoiceLink, whose base is required in
// production) declares no `serviceAccountReady` and is not judged here, as before
// ({@link serviceAccountDialReady}). A carrier whose service account is optional (Twilio)
// declares it, and its service account is offered, started and dialled only while it and the
// webhook base are configured.
import { config } from '../config/index.js';
import { WebhookUrlBuilder } from '../core/webhook-url-builder.js';
import { findCarrier } from './carrier-catalog.js';
import { findCarrierModule } from './carrier-modules.js';

const webhookUrls = new WebhookUrlBuilder();

/**
 * True when `provider` can place calls from this server on the given account mode: a carrier
 * module answers to it, its webhook base is configured, and whatever else the carrier declares
 * that mode needs (`CarrierDescriptor.tenantAccountsReady` for a tenant account,
 * `CarrierDescriptor.serviceAccountReady` for the service's). Never throws.
 */
export function carrierDialReady(provider: string, account: 'service' | 'tenant'): boolean {
  if (!findCarrierModule(provider)) return false;
  try {
    const base = webhookUrls.baseUrl(provider);
    if (typeof base !== 'string' || base === '') return false;
    const descriptor = findCarrier(provider);
    const ready = account === 'tenant' ? descriptor?.tenantAccountsReady : descriptor?.serviceAccountReady;
    if (ready && !ready(config.telephony)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the service's own account on `provider` may be offered, started and dialled (TW3):
 * false for a carrier with no service account; true, unjudged, for one whose service account is
 * required at load (no `serviceAccountReady`: VoiceLink, as before); otherwise
 * {@link carrierDialReady}`(provider, 'service')`. Never throws.
 */
export function serviceAccountDialReady(provider: string): boolean {
  const descriptor = findCarrier(provider);
  if (!descriptor?.accounts.service) return false;
  if (!descriptor.serviceAccountReady) return true;
  return carrierDialReady(provider, 'service');
}
