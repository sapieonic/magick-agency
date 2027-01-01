import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Calls on GosSIP, our own SIP edge, end to end (docs/gossip.md §4–§7): the pacing loop dials
 * through the real bridge and adapter, the fake edge posts its signed callbacks to the real
 * routes and a real socket carries the audio. `gossip-rig.ts` says what is real.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    GOSSIP_BASE_URL: 'http://edge.test:8080',
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/gossip',
    GOSSIP_RECONNECT_WINDOW_MS: '1000',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});
// A real meter, installed before the metric modules create their instruments.
const { reader } = await vi.hoisted(async () => {
  const { installMetricReader } = await import('../../helpers/otel-metric-reader.js');
  return { reader: installMetricReader() };
});

import { newId, signRequest } from '@magick-comms/gossip-sdk/testing';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { config } from '../../../src/config/index.js';
import { collectMetric } from '../../helpers/otel-metric-reader.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { alawFrame, bits, isLoudAlaw, isLoudPcm16 } from '../../mocks/voicelink/audio-pattern.js';
import {
  ACCOUNT, EdgeMedia, GOSSIP_E2E_ENV, NUMBER, NUMBER_NO_TRUNK, TENANT, TRUNK, UpgradeRefused, attemptOf, callRow,
  closeGossipDb, dialled, dials, gossipCampaign, hangups, initGossipDb, joinAgent, joinSoftphone, mediaOf, openPhone, startGossipRig, waitFor,
  type GossipRig, type Station,
} from './gossip-rig.js';

let rig: GossipRig;
let station: Station | null = null;
const requestSync = vi.fn();
const handleCallback = vi.fn(() => true);

beforeAll(() => {
  expect(env).toEqual(GOSSIP_E2E_ENV);
  initGossipDb();
});
beforeEach(async () => {
  rig = await startGossipRig();
  setGossipSync({ requestSync, handleCallback });
});
afterEach(async () => {
  await station?.close();
  station = null;
  setGossipSync(null);
  await rig.stop();
  vi.clearAllMocks();
});
afterAll(closeGossipDb);

const PATTERN = Array.from({ length: 25 }, (_, i) => i % 3 !== 1);

/** A campaign call dialled, not yet answered. */
async function ringing(over: Record<string, unknown> = {}) {
  const { campaignId } = await gossipCampaign(over);
  station = await joinAgent(rig, campaignId);
  return { campaignId, ...await dialled(rig) };
}

/** The same, answered with its audio up. */
async function live(over: Record<string, unknown> = {}) {
  const call = await ringing(over);
  const media = mediaOf(rig, call);
  await rig.edge.answer(call.edgeCallId);
  await media.connect();
  await audioBothWays(media);
  return { ...call, media };
}

/** The agent hears the customer's pattern in order, and the customer hears the agent. */
async function audioBothWays(media: EdgeMedia): Promise<void> {
  const s = station!;
  // The bridge says when both sides are up; frames before that are nobody's.
  await waitFor('the relay open', () => rig.bridge.getSession(callIdOf(media))?.providerMediaReady);
  const before = s.media.length;
  media.speak(PATTERN);
  await waitFor('the customer heard', () => s.media.length - before >= PATTERN.length, 10_000, () => `${s.media.length - before} frames`);
  expect(bits(s.media.slice(before, before + PATTERN.length).map(isLoudPcm16))).toBe(bits(PATTERN));
  const heard = media.heard().length;
  s.talk(25, true);
  await waitFor('the agent heard', () => media.heard().length - heard >= 20);
  expect(media.heard().slice(heard).filter(Boolean).length).toBeGreaterThan(10);
}
const callIdOf = (media: EdgeMedia): string => /webrtc-call\/([0-9a-f-]{36})\//.exec(media.streamUrl)![1]!;

const terminal = (callId: string) => waitFor(`call ${callId} terminal`, async () => {
  const row = await callRow(callId);
  return row?.ended_at ? row : null;
}, 25_000);

/** The attempt closed, with its outcome. */
const attemptEnded = (campaignId: string) => waitFor('the attempt closed', async () => {
  const a = await attemptOf(campaignId);
  return a?.outcome ? a : null;
}, 25_000);

/** The refused signatures counted while `act` ran, as `what reason: n`. */
async function refusalsDuring(act: () => Promise<void>): Promise<string[]> {
  const read = async () => new Map((await collectMetric(reader, 'gossip_signature_refusals_total')).map((p) => [`${p.attributes['what']} ${p.attributes['reason']}`, p.value]));
  const before = await read();
  await act();
  return [...await read()].map(([k, v]) => [k, v - (before.get(k) ?? 0)] as const).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`).sort();
}

/** The rest of a `hangup`'s fields. */
const TIMES = { answered: true, ring_ms: 900, talk_ms: 5_000, timings: {}, recording_pending: false };

/** A signed callback for a call, as the edge builds it. */
function callback(call: { dial: { callback_urls: { default: string } }; edgeCallId: string; callId: string }, event: string, over: Record<string, unknown> = {}, sign: Partial<Parameters<typeof signRequest>[0]> = {}) {
  return signRequest({
    url: call.dial.callback_urls.default,
    body: {
      event, event_id: newId('evt'), consumer: config.telephony.gossip.consumer, call_id: call.edgeCallId, client_ref: call.callId,
      sequence: 1, occurred_at: new Date().toISOString(), direction: 'outbound', from: NUMBER, to: '+919812345678', trunk_id: TRUNK, sip_call_id: 'x',
      ...(event === 'ringing' ? { sip_status: 180 } : {}), ...over,
    },
    consumer: config.telephony.gossip.consumer, secrets: config.telephony.gossip.callbackSecrets, ...sign,
  });
}

describe('a campaign call', () => {
  it('dials the caller ID`s trunk, is answered, carries audio both ways, and the agent`s hang-up ends it at the edge', async () => {
    const { dial, edgeCallId, callId, campaignId, media } = await live();
    expect(dial).toMatchObject({
      to: '+919812345678', from: NUMBER, trunk_id: TRUNK, client_ref: callId, ring_timeout_s: 45,
      callback_urls: { default: expect.stringMatching(new RegExp(`^https://agency\\.test/api/v1/webhooks/gossip/webrtc-status/${callId}\\?token=`)) },
    });
    expect(dial.stream_url).toMatch(new RegExp(`^wss://agency\\.test/api/v1/webrtc-call/${callId}/pstn-stream\\?token=`));
    // The one sub-protocol the edge offers is answered (GS10).
    expect(media.ws!.protocol).toBe('gossip.media.v1');
    // Exactly two fields to a frame, or the edge drops it.
    expect(media.frames.filter((f) => f['event'] === 'media').every((f) => Object.keys(f).sort().join() === 'event,payload')).toBe(true);
    // GS11: nobody is told it is recorded, and the row did not ask.
    const { rows: [row] } = await getTestPool().query('SELECT recording_requested, provider, telephony_credential_id FROM agency_calls WHERE id = $1', [callId]);
    expect(row).toEqual({ recording_requested: false, provider: 'gossip', telephony_credential_id: null });

    const attempt = await attemptOf(campaignId);
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attempt!.id)).toBe(true);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
    expect(await terminal(callId)).toMatchObject({ status: 'completed', provider_call_id: edgeCallId, recording_url: null });
  }, 60_000);

  it('the customer hangs up: the stream stops, the hangup callback ends the call, nothing is hung up twice', async () => {
    const { edgeCallId, callId, campaignId, media } = await live();
    media.send({ event: 'stop', sequence: 900, timestamp: 18_000, reason: 'remote_hangup' });
    media.ws!.close(1000);
    expect(await terminal(callId)).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });
    await rig.edge.end(edgeCallId, { status: 'completed', reason: null, ended_by: 'remote' });
    // The edge's own words come after the row was closed, and are kept.
    await waitFor('the cause on the row', async () => (await getTestPool().query('SELECT carrier_hangup_cause AS cause FROM agency_calls WHERE id = $1', [callId])).rows[0].cause);
    await attemptEnded(campaignId);
    expect(rig.answers.every((a) => a.status === 200)).toBe(true);
  }, 60_000);

  it('busy by callback', async () => {
    const { edgeCallId, callId, campaignId } = await ringing();
    await rig.edge.end(edgeCallId, { status: 'busy', reason: null, sip_status: 486, ended_by: 'remote' });
    expect(await terminal(callId)).toMatchObject({ status: 'busy' });
    expect(await attemptEnded(campaignId)).toMatchObject({ outcome: 'busy' });
    expect(hangups(rig.edge)).toEqual([]);
  }, 60_000);

  it('refused before it rang (GS12): the dial`s own answer ends the attempt as busy, the agent is free, no hang-up is sent', async () => {
    const id = newId('call');
    rig.edge.fail({
      method: 'POST', path: /^\/v1\/calls$/, kind: 'answer', status: 502, code: 'refused' as never,
      details: { call_id: id, call_status: 'busy', call_reason: 'busy', q850: 17 },
    });
    const { campaignId } = await gossipCampaign();
    station = await joinAgent(rig, campaignId);
    expect(await attemptEnded(campaignId)).toMatchObject({ outcome: 'busy' });
    const callId = await waitFor('the attempt linked to its call', async () => (await attemptOf(campaignId))?.webrtc_call_id);
    expect(await terminal(callId)).toMatchObject({ status: 'busy', provider_call_id: id });
    expect(hangups(rig.edge)).toEqual([]);
    expect(rig.bridge.getSession(callId)).toBeUndefined();
    await waitFor('the agent free', async () => (await getAgencyRuntime()!.agents.get(station!.sessionId))?.state !== 'on_call');
  }, 60_000);

  it('the agent gives up while it rings: the ring is stopped at the edge', async () => {
    const { edgeCallId, callId, campaignId } = await ringing();
    const attempt = await attemptOf(campaignId);
    await getAgencyRuntime()!.dialer.hangupAttempt(attempt!.id);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
    expect((await terminal(callId)).answered_at).toBeNull();
  }, 60_000);

  it('a dial whose answer was lost is found again by its key, and rings once', async () => {
    rig.edge.fail({ method: 'POST', path: /^\/v1\/calls$/, kind: 'lose_response' });
    const { edgeCallId, callId } = await ringing();
    expect(rig.edge.callIds).toEqual([edgeCallId]);
    await rig.edge.end(edgeCallId, { status: 'no_answer', reason: 'ring_timeout', ended_by: 'local' });
    expect(await terminal(callId)).toMatchObject({ status: 'no_answer' });
  }, 60_000);

  it('a caller ID with no trunk places nothing', async () => {
    const { campaignId } = await gossipCampaign({ caller_ids: [NUMBER_NO_TRUNK] });
    station = await joinAgent(rig, campaignId);
    await waitFor('the attempt', () => attemptOf(campaignId));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(dials(rig.edge)).toEqual([]);
  }, 60_000);

  it('a number that is not in the inventory is never dialled from, the inventory switch off (GS5)', async () => {
    expect(config.agency.serviceCallerIdInventoryCheck).toBe(false);
    const { campaignId } = await gossipCampaign({ caller_ids: ['+918035559999'] });
    station = await joinAgent(rig, campaignId);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(dials(rig.edge)).toEqual([]);
    expect(await attemptOf(campaignId)).toBeNull();
  }, 60_000);
});

describe('the media socket drops', () => {
  it('and comes back (GS14): the call goes on, with no hang-up, and audio flows both ways again', async () => {
    const { media, callId, edgeCallId } = await live();
    media.ws!.terminate();
    await waitFor('the relay shut', () => rig.bridge.getSession(callId)?.providerMediaReady === false);
    // The agent's words meanwhile go nowhere.
    const heard = media.heard().length;
    station!.talk(5, true);
    await media.open();
    await new Promise((r) => setTimeout(r, 200));
    expect(media.heard().length).toBe(heard);
    media.start({ resumed: true });
    await audioBothWays(media);
    // Past the clean wait: the timer was put away.
    await new Promise((r) => setTimeout(r, 3_500));
    expect(rig.bridge.getSession(callId)).toBeDefined();
    expect(hangups(rig.edge)).toEqual([]);
    expect((await callRow(callId))!.ended_at).toBeNull();
    await rig.edge.end(edgeCallId, { status: 'completed', reason: null });
    await terminal(callId);
  }, 60_000);

  it('and does not come back: the call is ended and hung up at the edge', async () => {
    const { media, callId, edgeCallId } = await live();
    media.ws!.close(1000);
    expect(await terminal(callId)).toMatchObject({ status: 'completed', outcome: 'pstn_stream_closed' });
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
  }, 60_000);

  it('and the agent hangs up meanwhile: ended at once and hung up', async () => {
    const { media, callId, edgeCallId, campaignId } = await live();
    media.ws!.terminate();
    await waitFor('the relay shut', () => rig.bridge.getSession(callId)?.providerMediaReady === false);
    const attempt = await attemptOf(campaignId);
    await getAgencyRuntime()!.dialer.hangupAttempt(attempt!.id);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
    await terminal(callId);
    // Its media can no longer be opened.
    await expect(media.open()).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  it('a resumed start naming another call opens nothing', async () => {
    const { media, callId } = await live();
    media.ws!.terminate();
    await waitFor('the relay shut', () => rig.bridge.getSession(callId)?.providerMediaReady === false);
    await media.open();
    media.start({ resumed: true, call_id: newId('call') });
    await waitFor('that socket closed', () => media.closes.length === 2);
    expect(rig.bridge.getSession(callId)?.providerMediaReady).toBe(false);
    await terminal(callId);
  }, 60_000);
});

describe('the media upgrade is verified before it is answered (GS13)', () => {
  const refused = async (p: Promise<unknown>): Promise<number> => p.then(() => 0, (err: unknown) => (err as UpgradeRefused).status);

  it('unsigned, forged, stale, replayed, or for another URL: refused with HTTP, and the call`s own socket still opens', async () => {
    const call = await ringing();
    const media = mediaOf(rig, call);
    await rig.edge.answer(call.edgeCallId);
    expect(await refusalsDuring(async () => {
      expect(await refused(media.open({}))).toBe(401);
      expect(await refused(media.open(media.sign({ secrets: ['another-secret-that-is-long-enough-0'] })))).toBe(401);
      expect(await refused(media.open(media.sign({ timestamp: Math.floor(Date.now() / 1000) - 3_600 })))).toBe(401);
      expect(await refused(media.open(media.sign({ url: `${call.dial.stream_url}x` })))).toBe(401);
      expect(await refused(media.open(media.sign({ consumer: 'agency-other' })))).toBe(401);
    })).toEqual(['upgrade clock: 1', 'upgrade consumer: 1', 'upgrade signature: 2', 'upgrade unsigned: 1']);
    const good = media.sign();
    await media.open(good);
    media.start();
    await audioBothWays(media);
    expect(await refused(new EdgeMedia(rig.origin, call.dial.stream_url, call.edgeCallId).open(good))).toBe(401);
  }, 60_000);

  it('signed with the older secret while it is rotated: taken', async () => {
    const call = await ringing();
    const media = mediaOf(rig, call);
    await rig.edge.answer(call.edgeCallId);
    await media.open(media.sign({ secrets: [config.telephony.gossip.callbackSecrets[1]!] }));
    media.start();
    await audioBothWays(media);
  }, 60_000);

  it('signed but with a wrong call token, by the token-in-path route, or for a call nobody holds: refused', async () => {
    const call = await ringing();
    const at = (url: string) => new EdgeMedia(rig.origin, url, call.edgeCallId).open();
    const wrongToken = call.dial.stream_url.replace(/token=[^&]+/, 'token=5b0a7f04-7a0d-4c0e-9f7e-000000000000');
    expect(await refused(at(wrongToken))).toBe(401);
    expect(await refused(at(call.dial.stream_url.replace(call.callId, '5b0a7f04-7a0d-4c0e-9f7e-000000000001')))).toBe(404);
    // The other carriers' path form cannot be used to pass the signature by.
    const token = new URL(call.dial.stream_url).searchParams.get('token')!;
    const ws = new EdgeMedia(rig.origin, call.dial.stream_url.replace(/\?.*$/, `/${token}`), call.edgeCallId);
    await ws.open({}).catch(() => {});
    await waitFor('refused or closed', () => ws.closes.length > 0 || ws.ws === null);
    expect(rig.bridge.getSession(call.callId)?.pstnWs ?? null).toBeNull();
  }, 60_000);

  it('Redis away at the upgrade does not refuse a call its only first socket', async () => {
    const call = await ringing();
    const media = mediaOf(rig, call);
    await rig.edge.answer(call.edgeCallId);
    const { Redis } = await import('ioredis');
    const down = vi.spyOn(Redis.prototype, 'sendCommand').mockImplementation(((command: { promise: Promise<unknown>; reject(err: Error): void }) => {
      setTimeout(() => command.reject(new Error('redis down')), 20);
      return command.promise;
    }) as never);
    try {
      await media.open();
    } finally {
      down.mockRestore();
    }
    media.start();
    await audioBothWays(media);
  }, 60_000);
});

describe('callbacks are verified, then handled once', () => {
  it('forged, stale, altered, unsigned or with a wrong call token: refused, and nothing changes', async () => {
    const call = await ringing();
    const hangup = { status: 'completed', reason: null, q850: 16, sip_status: null, ended_by: 'remote', duration_s: 5, ...TIMES };
    expect(await refusalsDuring(async () => {
      expect(await rig.post(callback(call, 'hangup', hangup, { secrets: ['another-secret-that-is-long-enough-0'] }))).toBe(401);
      expect(await rig.post(callback(call, 'hangup', hangup, { timestamp: Math.floor(Date.now() / 1000) - 3_600 }))).toBe(401);
      const altered = callback(call, 'hangup', hangup);
      expect(await rig.post({ ...altered, body: altered.body.replace('"completed"', '"failed"') })).toBe(401);
      expect(await rig.post({ ...altered, headers: { 'content-type': 'application/json' } })).toBe(401);
      const twice = callback(call, 'ringing');
      expect(await rig.post(twice)).toBe(200);
      expect(await rig.post(twice)).toBe(401);
    })).toEqual(['callback clock: 1', 'callback replayed: 1', 'callback signature: 2', 'callback unsigned: 1']);
    const url = call.dial.callback_urls.default.replace(/token=[^&]+/, 'token=5b0a7f04-7a0d-4c0e-9f7e-000000000000');
    expect(await rig.post(callback(call, 'hangup', hangup, { url }))).toBe(403);
    expect(await rig.post(callback(call, 'hangup', { ...hangup, client_ref: '5b0a7f04-7a0d-4c0e-9f7e-000000000002' }))).toBe(403);
    expect((await callRow(call.callId))!.ended_at).toBeNull();
    expect(rig.bridge.getSession(call.callId)).toBeDefined();
  }, 60_000);

  it('the same request twice is a replay; the same event signed again is a duplicate, answered 200 and not handled again', async () => {
    const call = await ringing();
    const handled = vi.spyOn(rig.bridge, 'handleCarrierStatus');
    const eventId = newId('evt');
    const first = callback(call, 'ringing', { event_id: eventId });
    expect(await rig.post(first)).toBe(200);
    expect(await rig.post(first)).toBe(401);
    expect(await rig.post(callback(call, 'ringing', { event_id: eventId }))).toBe(200);
    expect(handled).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('the same event sent again while the first is still being handled is a 503: it is handled if that one fails', async () => {
    const call = await ringing();
    let fail!: (err: Error) => void;
    const handled = vi.spyOn(rig.bridge, 'handleCarrierStatus').mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const eventId = newId('evt');
    const first = rig.post(callback(call, 'ringing', { event_id: eventId }));
    await waitFor('the first at the bridge', () => handled.mock.calls.length === 1);
    expect(await rig.post(callback(call, 'ringing', { event_id: eventId }))).toBe(503);
    fail(new Error('db down'));
    expect(await first).toBe(503);
    expect(await rig.post(callback(call, 'ringing', { event_id: eventId }))).toBe(200);
    expect((await callRow(call.callId))!.status).toBe('ringing');
  }, 60_000);

  it('a callback that could not be handled is a 503 and is handled when it is sent again', async () => {
    const call = await ringing();
    const handled = vi.spyOn(rig.bridge, 'handleCarrierStatus').mockRejectedValueOnce(new Error('db down'));
    const eventId = newId('evt');
    expect(await rig.post(callback(call, 'ringing', { event_id: eventId }))).toBe(503);
    expect(await rig.post(callback(call, 'ringing', { event_id: eventId }))).toBe(200);
    expect(handled).toHaveBeenCalledTimes(2);
    expect((await callRow(call.callId))!.status).toBe('ringing');
  }, 60_000);

  it('an answer that comes before the dial`s own reply is not lost', async () => {
    let early: Promise<number> | null = null;
    rig.edge.onRequest = (request) => {
      if (request.method !== 'POST' || request.path !== '/v1/calls' || early) return;
      const dial = request.body as { client_ref: string; callback_urls: { default: string } };
      early = rig.post(callback({ dial, edgeCallId: newId('call'), callId: dial.client_ref }, 'ringing'));
      return early.then(() => {});
    };
    const call = await ringing();
    expect(await early!).toBe(200);
    expect((await callRow(call.callId))!.status).toBe('ringing');
  }, 60_000);

  it('an event of a newer edge is answered 200; a body that is no callback, 400', async () => {
    const call = await ringing();
    expect(await rig.post(callback(call, 'transfer-progress'))).toBe(200);
    expect(await rig.post(signRequest({
      url: call.dial.callback_urls.default, body: '{"nothing":1}', consumer: config.telephony.gossip.consumer, secrets: config.telephony.gossip.callbackSecrets,
    }))).toBe(400);
  }, 60_000);
});

describe('the account`s own URL, /events', () => {
  it('edge-started goes to the trunk sync', async () => {
    expect(await rig.edge.sendEdgeStarted()).toBe(200);
    expect(handleCallback).toHaveBeenCalledWith(expect.objectContaining({ event: 'edge-started', boot_id: rig.edge.bootId }));
  }, 60_000);

  it('edge-started is a 503 while no sync takes it, so the edge delivers it again', async () => {
    handleCallback.mockReturnValueOnce(false);
    expect(await rig.edge.sendEdgeStarted()).toBe(503);
    setGossipSync(null);
    expect(await rig.edge.sendEdgeStarted()).toBe(503);
    setGossipSync({ requestSync, handleCallback });
    expect(await rig.edge.sendEdgeStarted()).toBe(200);
  }, 60_000);

  it('a hang-up after the edge restarted ends the call it names', async () => {
    const call = await live();
    const url = `${config.telephony.gossip.webhookBaseUrl}/events`;
    const ended = { status: 'failed', reason: 'edge_restart', q850: null, sip_status: null, ended_by: 'local', duration_s: 5, ...TIMES };
    expect(await rig.post(callback(call, 'hangup', ended, { url, secrets: ['another-secret-that-is-long-enough-0'] }))).toBe(401);
    expect(rig.bridge.getSession(call.callId)).toBeDefined();
    // The sync says false of every event but `edge-started`; that refuses no call's.
    handleCallback.mockReturnValue(false);
    expect(await rig.post(callback(call, 'hangup', ended, { url }))).toBe(200);
    handleCallback.mockReturnValue(true);
    await terminal(call.callId);
    // One for a call we never made is answered and dropped.
    expect(await rig.post(callback({ ...call, callId: '5b0a7f04-7a0d-4c0e-9f7e-000000000003' }, 'hangup', ended, { url }))).toBe(200);
  }, 60_000);

  it('a call`s other events there change nothing', async () => {
    const call = await ringing();
    const url = `${config.telephony.gossip.webhookBaseUrl}/events`;
    const handled = vi.spyOn(rig.bridge, 'handleCarrierStatus');
    expect(await rig.post(callback(call, 'ringing', {}, { url }))).toBe(200);
    expect(await rig.post(callback(call, 'answer', { answered_at: new Date().toISOString(), ring_ms: 900, codec: 'pcma', timings: {} }, { url }))).toBe(200);
    expect(handled).not.toHaveBeenCalled();
    expect(handleCallback).not.toHaveBeenCalled();
    expect(rig.bridge.getSession(call.callId)).toMatchObject({ answeredAt: null });
  }, 60_000);

  it('while the edge is not configured, both routes are 404', async () => {
    const saved = { ...config.telephony.gossip };
    const call = await ringing();
    const signed = callback(call, 'ringing');
    const started = signRequest({ url: `${saved.webhookBaseUrl}/events`, body: rig.edge.edgeStarted(), consumer: saved.consumer, secrets: saved.callbackSecrets });
    Object.assign(config.telephony.gossip, { baseUrl: '', token: '' });
    try {
      expect(await rig.post(signed)).toBe(404);
      expect(await rig.post(started)).toBe(404);
    } finally {
      Object.assign(config.telephony.gossip, saved);
    }
  }, 60_000);
});

describe('the soft phone', () => {
  it('dials on the number`s trunk, is never marked recorded though its settings record, and an A-law phone hears and is heard', async () => {
    await getTestPool().query(
      `INSERT INTO agency_softphone_settings (tenant_id, account_id, disposition_catalog, call_fields, record_calls) VALUES ($1, $2, '[]', '[]', true)
       ON CONFLICT (tenant_id, account_id) DO UPDATE SET record_calls = true`, [TENANT, ACCOUNT]);
    const joined = await joinSoftphone(rig);
    const { sessionId } = joined.station;
    await joined.station.close();
    const phone = await openPhone(rig, sessionId);
    try {
      const placed = await getAgencyRuntime()!.softphone.placeCall(
        { tenantId: TENANT, accountId: ACCOUNT, userId: joined.userId, supervise: false }, { sessionId, to: '+919812345678', callerId: NUMBER });
      expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true, call: { recording_requested: false } });
      const call = await dialled(rig);
      expect(call.dial).toMatchObject({ from: NUMBER, trunk_id: TRUNK });
      const media = mediaOf(rig, call);
      await rig.edge.answer(call.edgeCallId);
      await media.connect();
      await waitFor('the relay open', () => rig.bridge.getSession(call.callId)?.providerMediaReady);
      const before = phone.media.length;
      media.speak(PATTERN);
      await waitFor('the customer heard', () => phone.media.length - before >= PATTERN.length);
      // Passed through as it came: the same A-law bytes the edge sent.
      expect(phone.media.slice(before, before + PATTERN.length).map((f) => f.equals(alawFrame(0, false)))).toContain(true);
      expect(bits(phone.media.slice(before, before + PATTERN.length).map(isLoudAlaw))).toBe(bits(PATTERN));
      for (let i = 0; i < 25; i++) phone.ws.send(alawFrame(i, true));
      await waitFor('the agent heard', () => media.heard().filter(Boolean).length >= 15);
      await rig.edge.end(call.edgeCallId, { status: 'completed', reason: null, ended_by: 'remote' });
      await terminal(call.callId);
    } finally {
      phone.ws.close();
    }
  }, 60_000);
});
