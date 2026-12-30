// The voice plugin's route surface, enumerated from Fastify's own `onRoute` hook (never by
// grep). Exactly the carrier surfaces the agency path uses are registered, under the
// `/api/v1/webrtc-call` and `/api/v1/webhooks` prefixes: the PSTN media leg every carrier
// connects to, VoiceLink's status webhook, Plivo's answer, status and recording
// callbacks, Plivo's inbound answer, hangup and fallback callbacks (docs/inbound.md §3.1), and
// Twilio's answer, status and recording callbacks (docs/twilio.md §2.7) and its inbound answer,
// status and fallback callbacks (docs/twilio.md §2.10), and GosSIP's callbacks (docs/gossip.md §6).
// There is no call control API, no `/browser-stream` leg and no VoBiz webhook.
import { describe, it, expect } from 'vitest';
import type { RouteOptions } from 'fastify';
import { buildApp } from '../../../src/app.js';

describe('voice plugin route table', () => {
  it('registers exactly the PSTN media leg, the VoiceLink bridge webhook and the Plivo callbacks (outbound and inbound)', async () => {
    const routes: string[] = [];
    const app = await buildApp({
      ctx: null,
      onRoute: (r: RouteOptions) => {
        const methods = Array.isArray(r.method) ? r.method : [r.method];
        for (const m of methods) if (m !== 'HEAD') routes.push(`${m} ${r.url}`);
      },
    });
    await app.ready();
    await app.close();

    // MagickVoice's signed events share the prefix but are the agency area's (`agencyWebhooksPlugin`,
    // docs/integrations.md MV111): pinned by the agency route table, not here.
    const voice = routes.filter((r) => (r.includes('/webrtc-call') || r.includes('/api/v1/webhooks')) && !r.includes('/:linkId')).sort();
    expect(voice).toEqual([
      'GET /api/v1/webrtc-call/:id/pstn-stream',
      'GET /api/v1/webrtc-call/:id/pstn-stream/:token',
      'GET /api/v1/webrtc-call/:id/pstn-stream/:token/:w',
      // docs/gossip.md §6: GosSIP's callbacks.
      'POST /api/v1/webhooks/gossip/events',
      'POST /api/v1/webhooks/gossip/webrtc-status/:callId',
      'POST /api/v1/webhooks/plivo/inbound-answer/:credentialId',
      'POST /api/v1/webhooks/plivo/inbound-fallback',
      'POST /api/v1/webhooks/plivo/inbound-status/:credentialId',
      'POST /api/v1/webhooks/plivo/webrtc-answer/:callId',
      'POST /api/v1/webhooks/plivo/webrtc-recording/:callId',
      'POST /api/v1/webhooks/plivo/webrtc-status/:callId',
      'POST /api/v1/webhooks/twilio/inbound-answer/:credentialId',
      'POST /api/v1/webhooks/twilio/inbound-fallback',
      'POST /api/v1/webhooks/twilio/inbound-status/:credentialId',
      // docs/twilio.md §2.7 (TW-D): Twilio's outbound callbacks.
      'POST /api/v1/webhooks/twilio/webrtc-answer/:callId',
      'POST /api/v1/webhooks/twilio/webrtc-recording/:callId',
      'POST /api/v1/webhooks/twilio/webrtc-status/:callId',
      'POST /api/v1/webhooks/voicelink/webrtc-status/:callId',
    ]);
    expect(routes.some((r) => r.includes('browser-stream'))).toBe(false);
    expect(routes.some((r) => r.includes('/vobiz/'))).toBe(false);
  });
});
