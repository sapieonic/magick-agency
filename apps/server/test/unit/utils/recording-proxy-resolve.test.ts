import { describe, it, expect } from 'vitest';

// The pure resolution helpers live in a config-free module, so this test needs
// no config/logger stubbing.
import { resolveClientRecordingUrl } from '../../../src/utils/recording-url-resolver.js';

const VOICELINK_URL =
  'https://voiceflowai.elisiontec.com/voiceapp-recordings/client_1150/2026-07-11/abc.mp3';

describe('resolveClientRecordingUrl — the proxy-path-agnostic form', () => {
  // The WebRTC surface passes its own streaming route. Every playback surface answers with its
  // own proxy path for every carrier (SEC80).
  const WEBRTC_PROXY = '/api/v1/webrtc-call/call-1/recording';

  it('returns null when there is no recording', () => {
    expect(
      resolveClientRecordingUrl({ recordingUrl: null, provider: 'voicelink', telephonyCredentialId: null, proxyPath: WEBRTC_PROXY }),
    ).toBeNull();
    expect(
      resolveClientRecordingUrl({ recordingUrl: undefined, provider: 'vobiz', telephonyCredentialId: null, proxyPath: WEBRTC_PROXY }),
    ).toBeNull();
    expect(
      resolveClientRecordingUrl({ recordingUrl: '', provider: 'voicelink', telephonyCredentialId: null, proxyPath: WEBRTC_PROXY }),
    ).toBeNull();
  });

  // docs/security.md SEC80: a VoiceLink call on the service's account used to return the
  // carrier's stored URL, a lasting public link to the audio. No answer carries it now.
  it('returns the proxy path, never the stored URL, for a VoiceLink call on the service account (SEC80)', () => {
    for (const proxyPath of [WEBRTC_PROXY, '/api/v1/calls/call-1/recording']) {
      expect(
        resolveClientRecordingUrl({ recordingUrl: VOICELINK_URL, provider: 'voicelink', telephonyCredentialId: null, proxyPath }),
      ).toBe(proxyPath);
    }
  });

  it('returns the given proxy path for auth-gated providers', () => {
    for (const provider of ['twilio', 'vobiz', 'exotel', 'telnyx', 'z99', 'plivo', 'generic_sip']) {
      expect(
        resolveClientRecordingUrl({
          recordingUrl: 'https://provider.example/rec.mp3',
          provider,
          telephonyCredentialId: null,
          proxyPath: WEBRTC_PROXY,
        }),
      ).toBe(WEBRTC_PROXY);
    }
  });

  it('returns the proxy path for a VoiceLink call pinned to a credential (revoking it ends playback, B21)', () => {
    expect(
      resolveClientRecordingUrl({
        recordingUrl: VOICELINK_URL, provider: 'voicelink', telephonyCredentialId: 'cred-1', proxyPath: WEBRTC_PROXY,
      }),
    ).toBe(WEBRTC_PROXY);
  });

  it('proxies for an empty or unrecognised provider (fail closed — never leak an auth-gated URL)', () => {
    expect(
      resolveClientRecordingUrl({
        recordingUrl: 'https://media.vobiz.ai/rec/1.mp3',
        provider: '',
        telephonyCredentialId: null,
        proxyPath: WEBRTC_PROXY,
      }),
    ).toBe(WEBRTC_PROXY);
    expect(
      resolveClientRecordingUrl({
        recordingUrl: 'https://x/y.mp3',
        provider: 'brand_new_carrier',
        telephonyCredentialId: null,
        proxyPath: WEBRTC_PROXY,
      }),
    ).toBe(WEBRTC_PROXY);
  });
});
