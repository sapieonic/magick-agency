// Twilio's codec-free catalogue entry (docs/twilio.md §2.1): what a reader may know of the
// carrier without loading its media module and the codec tables it builds at load. The carrier
// module reads it (`twilio.media.ts`); the catalogue collects it (`../carrier-catalog.ts`).
import type { CarrierDescriptor } from '../carrier-catalog.js';

export const twilioCapabilities: CarrierDescriptor = {
  name: 'twilio',
  // The create-call answers with the call's id (`CA…`), and `POST …/Calls/{sid}.json` with
  // `Status=completed` ends it ringing or live (TW10).
  cancelsRinging: true,
  // Synchronous answering-machine detection on the create-call (`MachineDetection=Enable`, its
  // verdict as `AnsweredBy` on the answer callback; TW11 amended), pinned by the carrier
  // conformance test (docs/predictive.md stage 8).
  machineDetection: true,
  // The service's own Twilio account (optional, TW3) and tenants' own accounts (TW4).
  accounts: { service: true, tenant: true },
  // Inbound on tenant accounts (TW19, TW20): a TwiML App per credential (`../inbound/inbound-carriers.ts`).
  inbound: true,
  // Twilio asks for HTTP Basic on every media URL: every recording goes through the recording
  // proxy, on both account modes (TW13, CR12).
  recordingsArePublic: false,
  // Env only, never tenant data (the SSRF rule in `factory.ts`).
  webhookBaseUrl: (telephony) => telephony.twilio?.webhookBaseUrl ?? '',
  // The service's account is optional: ready only with both halves of the pair (TW3). The API
  // host is a constant (TW5), so a tenant account needs nothing more (no `tenantAccountsReady`).
  serviceAccountReady: (telephony) => (telephony.twilio?.accountSid ?? '') !== '' && (telephony.twilio?.authToken ?? '') !== '',
};
