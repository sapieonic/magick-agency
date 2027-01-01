// GosSIP's codec-free catalogue entry (docs/gossip.md §4): what a reader may know of the carrier
// without loading its media module, its client or Redis. The carrier module reads it
// (`gossip.media.ts`); the catalogue collects it (`../carrier-catalog.ts`).
import type { CarrierDescriptor } from '../carrier-catalog.js';

export const gossipCapabilities: CarrierDescriptor = {
  name: 'gossip',
  // A hang-up cancels a call that is still ringing.
  cancelsRinging: true,
  // Predictive (GS9): each dial waits for the trunk's first answer, up to 4 s, so in small batches.
  ringFirstBatchMax: 10,
  machineDetection: false,
  // The service's own account only (GS1): a trunk belongs to a number, not to an account.
  accounts: { service: true, tenant: false },
  inbound: false,
  // Only where the edge has a bucket for us and we know which (GS11).
  recordsCalls: (telephony) => (telephony.gossip?.recordingBucket ?? '') !== '',
  recordingsArePublic: false,
  // The caller ID decides the trunk, so it must be a number of ours (GS5).
  callerIdsFromInventoryOnly: true,
  numbersNeedTrunk: true,
  campaignsNeedReadyServiceAccount: true,
  // §5: what a busy, broken or silent trunk does to the dialling.
  holdsBusyCallerIds: true,
  unknownDialSpendsAttempt: true,
  trunkFaultsPauseCampaign: true,
  // Env only, never tenant data (the SSRF rule in `factory.ts`).
  webhookBaseUrl: (telephony) => telephony.gossip?.webhookBaseUrl ?? '',
  // Optional (GS1, as TW3): off until the account is set. Config refuses a part of one, so the
  // edge's address and token stand for the rest.
  serviceAccountReady: (telephony) => (telephony.gossip?.baseUrl ?? '') !== '' && (telephony.gossip?.token ?? '') !== '',
};
