/**
 * The carrier media upgrade and the rate limiter (docs/gossip.md GS13): every carrier's query-form
 * upgrade shares the `carrier_media` count of its IP with the path form and the other media routes,
 * and a limiter whose store is down answers every carrier 500 as it always has, except an upgrade
 * GosSIP signed, which goes on to the bridge's own checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import type Redis from 'ioredis';
import { registerRateLimit } from '../../../../src/api/middleware/rate-limit.middleware.js';
import { webrtcCallRoutes } from '../../../../src/api/routes/webrtc-call.routes.js';
import { config } from '../../../../src/config/index.js';
import type { WebRtcBridgeManager } from '../../../../src/core/webrtc-bridge-manager.js';

const CALL = '11111111-1111-4111-8111-111111111111';
const SIGNED = { 'x-gossip-signature': 'v1=00' };

let app: FastifyInstance | null = null;
const saved = { ...config.telephony.gossip };
beforeEach(() => { Object.assign(config.telephony.gossip, { baseUrl: 'http://edge.test', token: 't'.repeat(32) }); });
afterEach(async () => {
  Object.assign(config.telephony.gossip, saved);
  await app?.close();
  app = null;
});

/** What the limiter's Redis store calls: a counter per key, or an outage. */
function fakeRedis(up: () => boolean): Redis {
  const counts = new Map<string, number>();
  return {
    rateLimit(key: string, windowMs: number, _max: number, _c: boolean, _e: boolean, cb: (err: Error | null, res?: [number, number]) => void) {
      if (!up()) { cb(new Error('Redis is down')); return; }
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      cb(null, [n, windowMs]);
    },
  } as unknown as Redis;
}

async function start(opts: { up?: () => boolean; carrierMediaMax?: number }): Promise<{ upgrade(path: string, headers?: Record<string, string>): Promise<number> }> {
  const bridge = {
    checkPstnUpgrade: vi.fn(async () => 'unsigned' as const),
    attachPstnLegVerified: vi.fn(async (_id: string, socket: { close(): void }) => { socket.close(); }),
  } as unknown as WebRtcBridgeManager;
  app = Fastify();
  await registerRateLimit(app, fakeRedis(opts.up ?? (() => true)), { carrierMediaMax: opts.carrierMediaMax ?? 100 });
  await app.register(websocket);
  await app.register(webrtcCallRoutes, { prefix: '/api/v1/webrtc-call', bridge });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  return {
    /** The status the upgrade is answered with: 101, or the HTTP refusal. */
    upgrade: (path, headers) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/webrtc-call/${CALL}${path}`, { headers });
      ws.on('open', () => { ws.close(); resolve(101); });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.on('error', (err) => { if (!/Unexpected server response/.test(err.message)) reject(err); });
    }),
  };
}

describe('the media upgrade and the rate limiter', () => {
  it('counts the query form and the path form in one carrier_media budget', async () => {
    const { upgrade } = await start({ carrierMediaMax: 3 });
    expect(await upgrade('/pstn-stream/tok')).toBe(101);
    expect(await upgrade('/pstn-stream/tok/0')).toBe(101);
    expect(await upgrade('/pstn-stream?token=tok')).toBe(101);
    expect(await upgrade('/pstn-stream?token=tok')).toBe(429);
    expect(await upgrade('/pstn-stream/tok')).toBe(429);
    expect(await upgrade('/pstn-stream?token=tok', SIGNED)).toBe(429);
  });

  it('answers the other carriers 500 while the limiter\'s Redis is down, as before', async () => {
    const { upgrade } = await start({ up: () => false });
    expect(await upgrade('/pstn-stream?token=tok')).toBe(500);
    expect(await upgrade('/pstn-stream/tok')).toBe(500);
  });

  it('lets an upgrade GosSIP signed through to its checks while the limiter\'s Redis is down', async () => {
    const { upgrade } = await start({ up: () => false });
    expect(await upgrade('/pstn-stream?token=tok', SIGNED)).toBe(101);
    // Its URL has only the query form, so the path form makes no exception.
    expect(await upgrade('/pstn-stream/tok', SIGNED)).toBe(500);
  });

  it('makes no exception for its header on a server without GosSIP', async () => {
    Object.assign(config.telephony.gossip, { baseUrl: '', token: '' });
    const { upgrade } = await start({ up: () => false });
    expect(await upgrade('/pstn-stream?token=tok', SIGNED)).toBe(500);
  });
});
