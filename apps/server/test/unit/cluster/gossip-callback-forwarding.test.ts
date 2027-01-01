import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { MemoryEventStore, MemoryNonceStore } from '@magick-comms/gossip-sdk';
import { newId, signRequest } from '@magick-comms/gossip-sdk/testing';
import { MediaCluster } from '../../../src/cluster/media-cluster.js';
import { IPC_REQUEST_DECODERS } from '../../../src/cluster/ipc-protocol.js';
import { installIpcGossipSync } from '../../../src/cluster/media-child.js';
import { webhooksRoutes, setGossipCallbackForwarder, setGossipRestartAnnouncer } from '../../../src/api/routes/webhooks.routes.js';
import { handleGossipCallback } from '../../../src/api/routes/webhooks/gossip.js';
import { getGossipSync, setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { EMPTY_SNAPSHOT, FakeChildProcess } from '../../helpers/fake-child-process.js';

/*
 * GosSIP's callbacks with media workers (docs/gossip.md §6): the real route verifies in the
 * primary, the real MediaCluster forwards over the real decoders, and the "worker" runs the real
 * handler on its own bridge (a stub that holds the call; the primary's holds none).
 */

const SETTINGS = {
  baseUrl: 'http://edge.test:8080', consumer: 'agency-test', token: 'control-token-0123456789-0123456789',
  callbackSecrets: ['callback-secret-0123456789-0123456789'], webhookBaseUrl: 'https://agency.example.com/api/v1/webhooks/gossip',
  ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
  recordingBucket: '', recordingRegion: '', recordingPrefix: '',
};
const CALL_ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

const makeBridge = () => ({
  verifyWsToken: vi.fn(async (_id: string, token: string | undefined) => token === 'wh'),
  handleCarrierStatus: vi.fn().mockResolvedValue(undefined),
  endCallsLostByCarrier: vi.fn().mockResolvedValue(undefined),
});
let workerBridge: ReturnType<typeof makeBridge>;
let primaryBridge: ReturnType<typeof makeBridge>;
let forks: FakeChildProcess[];
let cluster: MediaCluster;
let app: FastifyInstance;

const worker = (raw: unknown): Promise<unknown> => {
  const body = IPC_REQUEST_DECODERS['carrier.gossip_callback'].req(JSON.parse(JSON.stringify(raw)));
  if (!body) return Promise.reject(new Error('malformed'));
  return handleGossipCallback(workerBridge as never, body);
};

beforeEach(async () => {
  workerBridge = makeBridge();
  primaryBridge = makeBridge();
  forks = [];
  cluster = new MediaCluster({
    count: 2,
    fork: (slot) => {
      const child = new FakeChildProcess('media', slot);
      child.handlers.set('reaper.snapshot', () => EMPTY_SNAPSHOT);
      child.handlers.set('carrier.gossip_callback', worker);
      forks.push(child);
      setImmediate(() => child.ready());
      return child.asChild();
    },
    readOwner: async () => null,
    setAgentOffline: async () => {},
    readyTimeoutMs: 2_000,
  });
  await cluster.start();
  setGossipCallbackForwarder(cluster.gossipCallbackForwarder);
  setGossipRestartAnnouncer(cluster.announceGossipRestart);
  app = Fastify({ logger: false });
  await app.register(webhooksRoutes, {
    prefix: '/api/v1/webhooks',
    webrtcBridge: primaryBridge as never,
    gossip: { settings: () => SETTINGS, createStores: () => ({ nonces: new MemoryNonceStore(), events: new MemoryEventStore(), close: async () => {} }) },
  });
  await app.ready();
});
afterEach(async () => {
  setGossipCallbackForwarder(null);
  setGossipRestartAnnouncer(null);
  setGossipSync(null);
  await app.close();
  await cluster.stop(1_000);
});

/** Post an event as the edge does, to the call's own URL (`query`) or to `/events`. */
async function post(query: string | null, over: Record<string, unknown> = {}): Promise<number> {
  const path = query === null ? '/events' : `/webrtc-status/${CALL_ID}${query}`;
  const signed = signRequest({
    url: `${SETTINGS.webhookBaseUrl}${path}`, consumer: SETTINGS.consumer, secrets: SETTINGS.callbackSecrets,
    body: {
      event: 'hangup', event_id: newId('evt'), consumer: SETTINGS.consumer, call_id: newId('call'), client_ref: CALL_ID, sequence: 3,
      direction: 'outbound', occurred_at: new Date().toISOString(), from: '+918035550100', to: '+919812345678', trunk_id: 't', sip_call_id: 'x',
      status: 'completed', reason: null, sip_status: null, q850: 16, ended_by: 'remote', answered: true, duration_s: 5, ring_ms: 1, talk_ms: 2,
      timings: {}, recording_pending: false, ...over,
    },
  });
  const res = await app.inject({ method: 'POST', url: `/api/v1/webhooks/gossip${path}`, headers: { ...signed.headers, host: 'internal:3021' }, payload: signed.body });
  return res.statusCode;
}
/** An event a worker sends its primary. */
const emitFrom = (slot: number, type: string, body: unknown): void => { forks[slot]!.emit('message', { v: 1, kind: 'event', type, body }); };
const forwarded = (slot: number): number => forks[slot]!.requests('carrier.gossip_callback').length;

describe('GosSIP callbacks forwarded to the media worker their `w` names', () => {
  it('runs there, its token checked there, and not in the primary', async () => {
    expect(await post('?token=wh&w=1')).toBe(200);
    expect([forwarded(0), forwarded(1)]).toEqual([0, 1]);
    expect(workerBridge.handleCarrierStatus).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ callId: CALL_ID }), 'gossip');
    expect(primaryBridge.verifyWsToken).not.toHaveBeenCalled();
  });

  it('a wrong token is refused there, and does not use the event up', async () => {
    const event_id = newId('evt');
    expect(await post('?token=no&w=1', { event_id })).toBe(403);
    expect(await post('?token=wh&w=1', { event_id })).toBe(200);
    expect(workerBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
  });

  it('a duplicate never crosses', async () => {
    const event_id = newId('evt');
    expect(await post('?token=wh&w=1', { event_id })).toBe(200);
    expect(await post('?token=wh&w=1', { event_id })).toBe(200);
    expect(forwarded(1)).toBe(1);
  });

  it('a worker that fails is a 503, and the same event is taken when it is sent again', async () => {
    const event_id = newId('evt');
    forks[1]!.handlers.set('carrier.gossip_callback', () => Promise.reject(new Error('boom')));
    expect(await post('?token=wh&w=1', { event_id })).toBe(503);
    forks[1]!.handlers.set('carrier.gossip_callback', worker);
    expect(await post('?token=wh&w=1', { event_id })).toBe(200);
    expect(workerBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
    expect(primaryBridge.handleCarrierStatus).not.toHaveBeenCalled();
  });

  it('the worker gone: runs in the primary, off the call row', async () => {
    forks[1]!.exit(1, null);
    await new Promise((r) => setImmediate(r));
    expect(await post('?token=wh&w=1')).toBe(200);
    expect(primaryBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
  });

  it('one on /events goes to the worker holding the call, else runs in the primary; its other call events do nothing', async () => {
    expect(await post(null)).toBe(200);
    expect(primaryBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
    emitFrom(0, 'call.lease', { op: 'held', lease: { callId: CALL_ID, concurrencyKey: 'k', tenantId: 't', accountId: 'a', provider: 'gossip', credentialId: null } });
    await new Promise((r) => setImmediate(r));
    expect(await post(null)).toBe(200);
    expect([forwarded(0), forwarded(1)]).toEqual([1, 0]);
    expect(workerBridge.verifyWsToken).not.toHaveBeenCalled();
    expect(await post(null, { event: 'ringing', sip_status: 180 })).toBe(200);
    expect(forwarded(0)).toBe(1);
  });
});

describe('the edge restarted', () => {
  const started = { event: 'edge-started', boot_id: newId('boot' as never) };
  const announced = (slot: number): number => forks[slot]!.sent.filter((m) => (m as { type?: string }).type === 'gossip.edge_restarted').length;

  it('every process ends the calls the edge lost, before the event is answered, even when the trunk sync is not up', async () => {
    setGossipSync({ requestSync: vi.fn(), handleCallback: () => false });
    expect(await post(null, started)).toBe(503);
    expect(primaryBridge.endCallsLostByCarrier).toHaveBeenCalledExactlyOnceWith('gossip');
    expect([announced(0), announced(1)]).toEqual([1, 1]);
  });

  it('no other event does', async () => {
    expect(await post(null, { event: 'trunk-status' })).toBeLessThan(500);
    expect(await post('?token=wh&w=1')).toBe(200);
    expect(primaryBridge.endCallsLostByCarrier).not.toHaveBeenCalled();
    expect([announced(0), announced(1)]).toEqual([0, 0]);
  });
});

describe('the trunk sync across processes (GS8)', () => {
  it('a worker`s request goes out on its channel; the primary runs it', async () => {
    const emit = vi.fn();
    installIpcGossipSync({ emit } as never);
    getGossipSync()!.requestSync('x'.repeat(500));
    expect(emit).toHaveBeenCalledWith('gossip.request_sync', { reason: 'x'.repeat(128) });
    getGossipSync()!.handleCallback({} as never);

    const requestSync = vi.fn();
    setGossipSync({ requestSync, handleCallback: () => false });
    emitFrom(0, 'gossip.request_sync', { reason: 'dial found its trunk missing' });
    await new Promise((r) => setImmediate(r));
    expect(requestSync).toHaveBeenCalledWith('dial found its trunk missing');
  });
});
