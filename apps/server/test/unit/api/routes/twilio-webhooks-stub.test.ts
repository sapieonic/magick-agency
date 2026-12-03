// The Twilio webhook stubs (docs/twilio.md §4, TW-A): the shared wiring is in place with no
// Twilio registered. Neither register function adds a route, the media-child handler refuses
// every callback as unavailable (the answer with a hangup, the others 503). Twilio itself is in the
// carrier catalogue (TW-B) while its routes are still these stubs (TW-D replaces them).
import { describe, it, expect, vi } from 'vitest';
import Fastify, { type RouteOptions } from 'fastify';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { handleTwilioCallback, registerTwilioWebhookRoutes, twilioCallbackUnavailable, TWILIO_HANGUP_ANSWER } = await import(
  '../../../../src/api/routes/webhooks/twilio.js'
);
const { registerTwilioInboundWebhookRoutes } = await import('../../../../src/api/routes/webhooks/twilio-inbound.js');
const { carrierNames } = await import('../../../../src/telephony/carrier-catalog.js');

describe('the Twilio webhook stubs', () => {
  it('register no route', async () => {
    const routes: string[] = [];
    const app = Fastify({ logger: false });
    app.addHook('onRoute', (r: RouteOptions) => { routes.push(`${String(r.method)} ${r.url}`); });
    registerTwilioWebhookRoutes(app, { webrtcBridge: null, forwarder: () => null });
    registerTwilioInboundWebhookRoutes(app, { webrtcBridge: null });
    await app.ready();
    await app.close();
    expect(routes).toEqual([]);
  });

  it('the handler refuses every callback as unavailable: the answer hung up, the others 503', async () => {
    const input = { callId: 'c1', token: 't', url: 'https://agency.test/x', params: {}, headers: {} };
    const answer = await handleTwilioCallback(null as never, { ...input, kind: 'answer' });
    expect(answer).toEqual(TWILIO_HANGUP_ANSWER);
    expect(answer).toMatchObject({ statusCode: 200, contentType: 'text/xml' });
    expect(answer.body).toContain('<Response><Hangup/></Response>');
    for (const kind of ['status', 'recording'] as const) {
      expect(await handleTwilioCallback(null as never, { ...input, kind })).toEqual({ statusCode: 503, contentType: 'application/json', body: '{"status":false}' });
      expect(twilioCallbackUnavailable(kind).statusCode).toBe(503);
    }
  });

  it('Twilio is in the catalogue (TW-B) while its routes register nothing', () => {
    expect([...carrierNames()].sort()).toEqual(['plivo', 'twilio', 'voicelink']);
  });
});
