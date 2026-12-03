// Whether a carrier can place calls from this server (PL12): a carrier module answers to it
// and its webhook base is configured; never decided by a provider name. And the campaign
// start/resume refusal built on it: for a campaign pinned to a tenant credential, and for one on
// the service's own account of a carrier whose service account is optional (docs/twilio.md TW3),
// read from a catalogue double that gives VoiceLink a `serviceAccountReady` only when a test asks.
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CarrierOverride } from '../../helpers/carrier-catalog-double.js';

const cfg = vi.hoisted(() => ({
  config: {
    redis: { keyPrefix: '' },
    telephony: {
      voicelink: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink', baseUrl: 'https://voicelink.test/api' },
      plivo: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/plivo' },
    },
  },
}));
vi.mock('../../../src/config/index.js', () => cfg);

const carriers = vi.hoisted(() => ({} as Record<string, CarrierOverride | undefined>));
vi.mock('../../../src/telephony/carrier-catalog.js', async (importOriginal) =>
  (await import('../../helpers/carrier-catalog-double.js')).catalogDouble(await importOriginal(), carriers));

afterEach(() => { delete carriers['voicelink']; delete carriers['plivo']; });

/** VoiceLink's service account made optional, ready while `service.ready` says so. */
const service = vi.hoisted(() => ({ ready: true, seen: [] as unknown[] }));
function optionalServiceAccount(): void {
  carriers['voicelink'] = {
    serviceAccountReady: (telephony) => { service.seen.push(telephony); return service.ready; },
  };
}

import { carrierDialReady, serviceAccountDialReady } from '../../../src/telephony/carrier-dial-readiness.js';
import { carrierNotReadyBlocker } from '../../../src/agency/campaign-dialability.js';

describe('carrierDialReady', () => {
  it('a carrier with a module and a configured webhook base can dial', () => {
    expect(carrierDialReady('plivo', 'tenant')).toBe(true);
    expect(carrierDialReady('voicelink', 'tenant')).toBe(true);
  });

  it('an unset (empty) webhook base cannot; a name no carrier module answers to cannot', () => {
    cfg.config.telephony.plivo.webhookBaseUrl = '';
    try {
      expect(carrierDialReady('plivo', 'tenant')).toBe(false);
      expect(carrierDialReady('voicelink', 'tenant')).toBe(true);
    } finally {
      cfg.config.telephony.plivo.webhookBaseUrl = 'https://server.test/api/v1/webhooks/plivo';
    }
    expect(carrierDialReady('nope', 'tenant')).toBe(false);
  });

  it('a VoiceLink tenant account also needs the API host; its service account does not (CR2)', () => {
    cfg.config.telephony.voicelink.baseUrl = '';
    try {
      expect(carrierDialReady('voicelink', 'tenant')).toBe(false);
      expect(carrierDialReady('voicelink', 'service')).toBe(true);
      // Plivo declares nothing beyond its webhook base.
      expect(carrierDialReady('plivo', 'tenant')).toBe(true);
    } finally {
      cfg.config.telephony.voicelink.baseUrl = 'https://voicelink.test/api';
    }
  });
});

describe('carrierNotReadyBlocker', () => {
  const pinned = { telephony_provider: 'plivo', telephony_credential_id: 'cred-1' };

  it('refuses a pinned campaign whose carrier cannot dial, with a vendor-free message', () => {
    cfg.config.telephony.plivo.webhookBaseUrl = '';
    try {
      const refusal = carrierNotReadyBlocker(pinned);
      expect(refusal).toMatchObject({ status: 409, code: 'carrier_not_ready' });
      expect(refusal!.message).not.toMatch(/plivo|voicelink|PLIVO_/i);
      expect(refusal!.message).toMatch(/cannot place calls yet, as it is not fully set up on the platform/);
      // The service's own account is not judged here (its base is required at load).
      expect(carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: null })).toBeNull();
    } finally {
      cfg.config.telephony.plivo.webhookBaseUrl = 'https://server.test/api/v1/webhooks/plivo';
    }
  });

  it('refuses a campaign pinned to a VoiceLink credential while the API host is unset (CR2)', () => {
    cfg.config.telephony.voicelink.baseUrl = '';
    try {
      expect(carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: 'cred-2' }))
        .toMatchObject({ status: 409, code: 'carrier_not_ready' });
      expect(carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: null })).toBeNull();
    } finally {
      cfg.config.telephony.voicelink.baseUrl = 'https://voicelink.test/api';
    }
  });

  it('lets a pinned campaign start when its carrier can dial', () => {
    expect(carrierNotReadyBlocker(pinned)).toBeNull();
  });
});

describe('the service`s own account (TW3)', () => {
  it('a carrier with no serviceAccountReady (a service account required at load) is not judged: as before', () => {
    expect(serviceAccountDialReady('voicelink')).toBe(true);
    cfg.config.telephony.voicelink.webhookBaseUrl = '';
    try {
      // Unjudged even with its base unset: production refuses to boot without it.
      expect(serviceAccountDialReady('voicelink')).toBe(true);
      expect(carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: null })).toBeNull();
    } finally {
      cfg.config.telephony.voicelink.webhookBaseUrl = 'https://server.test/api/v1/webhooks/voicelink';
    }
  });

  it('a carrier with no service account: never ready for one, and its null-credential row is left to the mode rule', () => {
    expect(serviceAccountDialReady('plivo')).toBe(false);
    expect(serviceAccountDialReady('nope')).toBe(false);
    expect(carrierNotReadyBlocker({ telephony_provider: 'plivo', telephony_credential_id: null })).toBeNull();
  });

  it('an optional service account is ready only while it is configured AND the webhook base is set', () => {
    optionalServiceAccount();
    service.ready = true;
    expect(carrierDialReady('voicelink', 'service')).toBe(true);
    expect(serviceAccountDialReady('voicelink')).toBe(true);
    // It reads this server's env (`config.telephony`), nothing else.
    expect(service.seen.at(-1)).toBe(cfg.config.telephony);

    service.ready = false;
    expect(carrierDialReady('voicelink', 'service')).toBe(false);
    expect(serviceAccountDialReady('voicelink')).toBe(false);
    // The tenant mode does not read it.
    expect(carrierDialReady('voicelink', 'tenant')).toBe(true);

    service.ready = true;
    cfg.config.telephony.voicelink.webhookBaseUrl = '';
    try {
      expect(serviceAccountDialReady('voicelink')).toBe(false);
    } finally {
      cfg.config.telephony.voicelink.webhookBaseUrl = 'https://server.test/api/v1/webhooks/voicelink';
    }
  });

  it('a campaign on an optional service account that is not configured is refused carrier_not_ready, vendor-free', () => {
    optionalServiceAccount();
    service.ready = false;
    const refusal = carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: null });
    expect(refusal).toMatchObject({ status: 409, code: 'carrier_not_ready' });
    expect(refusal!.message).not.toMatch(/plivo|voicelink|twilio/i);
    // The webhook base is set here, so the reason given must not be the call updates it receives:
    // the same words as a missing webhook base, true for both causes.
    expect(refusal!.message).toMatch(/cannot place calls yet, as it is not fully set up on the platform/);
    expect(refusal!.message).not.toMatch(/call updates/);
    service.ready = true;
    expect(carrierNotReadyBlocker({ telephony_provider: 'voicelink', telephony_credential_id: null })).toBeNull();
  });

  it('a readiness check that throws reads as not ready, never as a throw', () => {
    carriers['voicelink'] = { serviceAccountReady: () => { throw new Error('boom'); } };
    expect(carrierDialReady('voicelink', 'service')).toBe(false);
    expect(serviceAccountDialReady('voicelink')).toBe(false);
  });
});
