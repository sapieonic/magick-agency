// The registry is `SERVICE_ADAPTERS` (the service's own accounts) plus `TENANT_ADAPTERS`
// (tenant credentials), held equal to the carrier catalogue by `carrier-conformance.test.ts`:
// VoiceLink, Plivo, Twilio and GosSIP. Plivo can cancel a ringing
// leg (by its request id, then its call id), Twilio and GosSIP by their call id; VoiceLink cannot. There is no transfer gate
// (no escalation).
import { describe, it, expect } from 'vitest';
import { canCancelRinging, queuesOutboundDials, recordsOnDemand, type TelephonyProvider } from '../../../src/telephony/types.js';
import { VoicelinkAdapter } from '../../../src/telephony/voicelink/voicelink.adapter.js';
import { serviceProviderNames, tenantProviderNames } from '../../../src/telephony/factory.js';
import { carrierNames } from '../../../src/telephony/carrier-catalog.js';
import { PlivoAdapter, DEFAULT_PLIVO_SETTINGS } from '../../../src/telephony/plivo/plivo.adapter.js';
import { TwilioAdapter, DEFAULT_TWILIO_SETTINGS } from '../../../src/telephony/twilio/twilio.adapter.js';
import { GossipAdapter } from '../../../src/telephony/gossip/gossip.adapter.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { findCarrierModule } from '../../../src/telephony/carrier-modules.js';

/**
 * `ProviderCapabilities` **substitutes for the compiler**, and that is the whole
 * reason this file exists.
 *
 * `TelephonyProvider.capabilities` is optional — 101 test files reference that
 * interface, mostly through hand-written stubs, so requiring the field would
 * churn every one of them. The cost is that a new adapter which forgets to
 * declare it compiles cleanly, and `canCancelRinging` then reports it as unable
 * to cancel a ringing leg. That direction is the safe one (a spurious warning
 * beats a customer's phone ringing with nobody behind it), but it is still
 * wrong, and nothing else in the tree would say so.
 *
 * So the registry is read from the source of truth rather than re-listed here:
 * the carrier catalogue, which the adapter maps in `factory.ts` are held equal to, and
 * a carrier added there but not below fails the first test. The per-adapter
 * verdicts are then pinned individually, because each one is a claim about a
 * carrier's API that someone will eventually be tempted to flip on a hunch —
 * the rationale for each sits at the declaration in that adapter.
 */

/** Minimal, inert configs — every one of these constructors only stores fields. */
const ADAPTERS: ReadonlyArray<{ name: string; provider: TelephonyProvider; cancelRinging: boolean }> = [
  {
    name: 'voicelink',
    // The pilot defect: `endCall` is a documented no-op, VoiceLink's spec exposes
    // no hangup endpoint, so a ringing leg cannot be recalled at all.
    cancelRinging: false,
    provider: new VoicelinkAdapter({
      baseUrl: 'https://voicelink.test', username: 'u', password: 'p',
      webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink',
      defaultCountryCode: '91',
    }),
  },
  {
    name: 'plivo',
    // A ringing dial is cancelled by its request id (`DELETE /Request/{id}/`), an
    // answered one hung up by its call id (`DELETE /Call/{id}/`).
    cancelRinging: true,
    provider: new PlivoAdapter({
      ...DEFAULT_PLIVO_SETTINGS,
      webhookBaseUrl: 'https://server.test/api/v1/webhooks/plivo',
      authId: 'MAABCDEFGHIJKLMNOPQR',
      authToken: new Secret('token'),
    }),
  },
  {
    name: 'twilio',
    // The dial answers with the call id at once, and `Status=completed` by that id ends the call
    // ringing or live (docs/twilio.md TW10).
    cancelRinging: true,
    provider: new TwilioAdapter({
      ...DEFAULT_TWILIO_SETTINGS,
      webhookBaseUrl: 'https://server.test/api/v1/webhooks/twilio',
      accountMode: 'tenant',
      accountSid: `AC${'0123456789abcdef'.repeat(2)}`,
      authToken: new Secret('token'),
    }),
  },
  {
    name: 'gossip',
    // Our own edge answers the dial with the call id and cancels the INVITE on a hang-up (docs/gossip.md §4).
    cancelRinging: true,
    provider: new GossipAdapter({
      settings: {
        baseUrl: 'http://edge.test:8080', consumer: 'agency-test', token: 'token', callbackSecrets: ['s'.repeat(32)],
        webhookBaseUrl: 'https://server.test/api/v1/webhooks/gossip', ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
        recordingBucket: '', recordingRegion: '', recordingPrefix: '',
      },
    }),
  },
];

describe('TelephonyProvider capabilities — every adapter in the registry declares them', () => {
  it('covers exactly the carriers in the catalogue, and every carrier factory.ts can build', () => {
    // Sanity: the catalogue is not empty. Without this an empty list would make the whole
    // assertion vacuously true.
    expect(carrierNames().length).toBeGreaterThan(0);
    expect([...ADAPTERS].map((a) => a.name).sort()).toEqual(carrierNames().sort());
    const buildable = [...new Set([...serviceProviderNames(), ...tenantProviderNames()])].sort();
    expect(buildable).toEqual(carrierNames().sort());
  });

  it.each(ADAPTERS.map((a) => [a.name, a] as const))(
    '%s declares a boolean cancelRinging',
    (_name, entry) => {
      // The assertion the compiler cannot make: the field is present at all.
      expect(entry.provider.capabilities).toBeDefined();
      expect(typeof entry.provider.capabilities?.cancelRinging).toBe('boolean');
    },
  );

  it.each(ADAPTERS.map((a) => [a.name, a] as const))(
    '%s: canCancelRinging agrees with its declaration',
    (_name, entry) => {
      expect(canCancelRinging(entry.provider)).toBe(entry.cancelRinging);
    },
  );

  it.each(ADAPTERS.map((a) => [a.name, a] as const))(
    '%s: its carrier module states the same cancelRinging (read where no adapter is built)',
    (name, entry) => {
      // The soft phone's `can_cancel_ringing` comes from the module, not an adapter (one
      // on a tenant's account opens its secrets): the two must never disagree.
      expect(findCarrierModule(name)?.cancelsRinging).toBe(canCancelRinging(entry.provider));
    },
  );

  it('fails closed for a provider that has not answered the question', () => {
    // The state a newly-added adapter is in before someone reads its `endCall`.
    // Unable-to-cancel is the conservative reading: the bridge then warns rather
    // than assuming a leg can be recalled that cannot be.
    expect(canCancelRinging({})).toBe(false);
    expect(canCancelRinging({ capabilities: undefined })).toBe(false);
  });

  it('only voicelink queues outbound dials, and an undeclared adapter reads as dialling at once', () => {
    // A true here moves every dispatch-anchored deadline for the carrier to a
    // pickup window, so a flip is a real change
    // to call lifetimes and lease sizing — stated as a set, like cancelRinging.
    expect(ADAPTERS.filter((a) => queuesOutboundDials(a.provider)).map((a) => a.name)).toEqual(['voicelink']);
    expect(queuesOutboundDials({})).toBe(false);
    expect(queuesOutboundDials({ capabilities: undefined })).toBe(false);
  });

  it('plivo and twilio record a live call on demand, and that needs the method as well as the flag', () => {
    // The bridge records a connected inbound call from its bind through this (docs/inbound.md §5):
    // a carrier outside the set records no inbound call, so a flip is a product change.
    expect(ADAPTERS.filter((a) => recordsOnDemand(a.provider)).map((a) => a.name).sort()).toEqual(['plivo', 'twilio']);
    expect(recordsOnDemand({})).toBe(false);
    expect(recordsOnDemand({ capabilities: { cancelRinging: true, recordsOnDemand: true } })).toBe(false);
  });

  it('plivo, twilio and gossip can cancel a ringing leg', () => {
    // Stated as a set as well as per adapter, so a flip is visible as a change
    // to the platform's cancel-capable cohort — which predictive dialling
    // gates on (the capability, less a carrier's own opt-out, never the provider name).
    expect(ADAPTERS.filter((a) => canCancelRinging(a.provider)).map((a) => a.name).sort())
      .toEqual(['gossip', 'plivo', 'twilio']);
  });

  it('every adapter that can cancel a ringing leg before the carrier names the call has cancelDialRequest', () => {
    // Plivo's dial returns only a request id; `cancelRinging` is true only because
    // `cancelDialRequest` can recall the dial before the call id exists.
    const plivo = ADAPTERS.find((a) => a.name === 'plivo')!.provider;
    expect(typeof plivo.cancelDialRequest).toBe('function');
    expect(typeof plivo.verifyCarrierRequest).toBe('function');
    // Twilio's dial returns the call id, so a ringing leg is hung up with `endCall`: no request id
    // to cancel by (the documented rule on `TelephonyProvider.cancelDialRequest`).
    const twilio = ADAPTERS.find((a) => a.name === 'twilio')!.provider;
    expect(twilio.cancelDialRequest).toBeUndefined();
    expect(typeof twilio.verifyCarrierRequest).toBe('function');
  });
});
