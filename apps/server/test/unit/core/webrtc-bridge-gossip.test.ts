import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * A GosSIP call through the bridge (docs/gossip.md GS12, GS14), on the real carrier module, with a
 * stub adapter and the clock held: how long a dropped media socket is waited for, that nothing is
 * relayed meanwhile, that every end the edge did not report hangs the call up, and a dial whose own
 * answer settled it. The whole server is in `test/integration/telephony/gossip-call-e2e.test.ts`.
 */

const { logSpy } = vi.hoisted(() => ({ logSpy: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@magick-agency/observability', () => ({ logger: logSpy, createChildLogger: () => logSpy }));
vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
    telephony: {
      voicelink: { webhookBaseUrl: '' }, plivo: { webhookBaseUrl: '' }, twilio: { webhookBaseUrl: '', accountSid: '', authToken: '' },
      gossip: {
        baseUrl: 'http://edge.test:8080', consumer: 'agency-test', token: 'control-token-0123456789-0123456789',
        callbackSecrets: ['callback-secret-0123456789-0123456789'], webhookBaseUrl: 'https://server.test/api/v1/webhooks/gossip',
        ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
        recordingBucket: '', recordingRegion: '', recordingPrefix: '',
      },
    },
    telephonyCredentials: { keyring: '', activeKeyId: '' },
  },
}));
const { mockRepo, adapter } = vi.hoisted(() => ({
  mockRepo: { create: vi.fn(), findById: vi.fn(), update: vi.fn() },
  adapter: {
    name: 'gossip', capabilities: { cancelRinging: true, ringTimeoutSeconds: 45 },
    initiateCall: vi.fn(), getCallStatus: vi.fn(), getRecordingUrl: vi.fn(), endCall: vi.fn(),
  },
}));
vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({ webrtcCallRepository: mockRepo }));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: { getAllowRecording: vi.fn().mockResolvedValue(true), getWebrtcMaxDurationSeconds: vi.fn().mockResolvedValue(600) },
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class { get() { return adapter; } async getForCredentialId() { return adapter; } },
}));
const { clip } = vi.hoisted(() => ({ clip: vi.fn() }));
vi.mock('../../../src/tts/tts-file-cache.js', () => ({ readTtsPcm: clip }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
vi.mock('../../../src/analytics/posthog.js', () => ({ trackWebrtcCallInitiated: vi.fn(), trackWebrtcCallRejected: vi.fn(), trackWebrtcCallCompleted: vi.fn() }));

import { classifyGossipEnding, gossipCallEvent, LOST_BY_THE_EDGE, readGossipEnding } from '../../../src/telephony/gossip/gossip.ending.js';
import { CarrierDialOutcomeUnknownError } from '../../../src/telephony/carrier-errors.js';
import { gossipCarrier } from '../../../src/telephony/gossip/gossip.media.js';
import { MEDIA_RETURN_MARGIN_LOST_MS, MEDIA_RETURN_MARGIN_MS, WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';

function fakeWs() {
  const handlers: Record<string, ((...a: any[]) => void)[]> = {};
  return {
    readyState: 1,
    OPEN: 1,
    sent: [] as any[],
    send(s: string) { this.sent.push(JSON.parse(s)); },
    on(ev: string, cb: (...a: any[]) => void) { (handlers[ev] ||= []).push(cb); },
    off(ev: string, cb: (...a: any[]) => void) {
      const list = handlers[ev];
      if (!list) return;
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    },
    emit(ev: string, ...a: any[]) { (handlers[ev] || []).slice().forEach((cb) => cb(...a)); },
    close() { this.readyState = 3; },
  };
}

function makeGuardHost() {
  return {
    concurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    accountConcurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    triggerDequeue: vi.fn(),
    wakeSelfHeal: vi.fn(),
  };
}

const CALL_ID = '6b1f7d4e-0c1a-4a55-9a3e-2f1d6c0b9e11';
const EDGE_CALL = 'call_01J8Z3K4M5N6P7Q8R9S0T1V2W3';
const STREAM = 'str_01J8Z3K4M5N6P7Q8R9S0T1V2W3';
const WINDOW_MS = 10_000;
const ALAW = { encoding: 'audio/x-alaw', sample_rate: 8000, channels: 1 };

let lifecycle: Array<{ phase: string }> = [];
let station: ReturnType<typeof fakeWs>;
let mgr: WebRtcBridgeManager;

async function dial(): Promise<void> {
  mgr = new WebRtcBridgeManager(makeGuardHost() as never, null);
  mgr.onLifecycle((e) => { lifecycle.push(e); });
  station = fakeWs();
  await mgr.createBridgedCall({
    tenantId: 'tenant-a', accountId: 'a1', callerId: '+918035550100', destinationPhone: '+919812345678', provider: 'gossip',
    telephonyCredentialId: null, record: true, correlation: { kind: 'attempt', campaignId: 'camp-1', agencyAttemptId: 'att-1' },
    browserSocket: station as never,
  });
}
function open(): ReturnType<typeof fakeWs> {
  const ws = fakeWs();
  mgr.attachPstnLeg(CALL_ID, ws as never);
  return ws;
}
const start = (ws: ReturnType<typeof fakeWs>, over: Record<string, unknown> = {}): void => {
  ws.emit('message', JSON.stringify({ event: 'start', call_id: EDGE_CALL, stream_id: STREAM, media_format: ALAW, ...over }));
};
const speak = (ws: ReturnType<typeof fakeWs>): void => { ws.emit('message', JSON.stringify({ event: 'media', payload: Buffer.alloc(160, 0x2a).toString('base64') })); };
const drop = (ws: ReturnType<typeof fakeWs>, code: number): void => { ws.readyState = 3; ws.emit('close', code); };
const heard = (): number => station.sent.filter((f) => f.event === 'media').length;
const ended = (): boolean => mgr.getSession(CALL_ID) === undefined;
async function talking(): Promise<ReturnType<typeof fakeWs>> {
  await dial();
  const ws = open();
  start(ws);
  speak(ws);
  expect(heard()).toBe(1);
  return ws;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  lifecycle = [];
  mockRepo.findById.mockResolvedValue(null);
  mockRepo.update.mockResolvedValue(null);
  mockRepo.create.mockImplementation(async (i: Record<string, unknown>) => ({ ...i, id: CALL_ID, status: 'initiating', provider_call_id: null, provider_request_id: null }));
  adapter.initiateCall.mockResolvedValue({ providerCallId: EDGE_CALL });
  adapter.getCallStatus.mockResolvedValue({ status: 'unknown' });
  adapter.endCall.mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); });

describe('a dropped media socket is waited for (GS14)', () => {
  it.each([
    ['closed cleanly', 1001, WINDOW_MS + MEDIA_RETURN_MARGIN_MS],
    ['lost without a close', 1006, WINDOW_MS + MEDIA_RETURN_MARGIN_LOST_MS],
  ])('%s: the call lives through the wait, then ends and is hung up', async (_what, code, waitMs) => {
    drop(await talking(), code);
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(ended()).toBe(false);
    expect(adapter.endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', outcome: 'pstn_stream_closed' }));
  });

  it('back in time: nothing is relayed before its `start`, and the wait is over with it', async () => {
    drop(await talking(), 1006);
    const again = open();
    speak(again);
    expect(heard()).toBe(1);
    start(again, { resumed: true });
    speak(again);
    expect(heard()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended()).toBe(false);
  });

  it('back before the old socket`s close is seen: the old one closing then changes nothing', async () => {
    const old = await talking();
    const again = open();
    start(again, { resumed: true });
    drop(old, 1006);
    speak(again);
    expect(heard()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended()).toBe(false);
  });

  it('back without a `start`: the wait still ends the call', async () => {
    drop(await talking(), 1001);
    open();
    await vi.advanceTimersByTimeAsync(WINDOW_MS + MEDIA_RETURN_MARGIN_MS);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledTimes(1);
  });

  it('a `start` naming another call relays nothing and its socket is closed', async () => {
    drop(await talking(), 1001);
    const again = open();
    start(again, { resumed: true, call_id: 'call_01J8Z3K4M5N6P7Q8R9S0T1V2W4' });
    speak(again);
    expect(again.readyState).toBe(3);
    expect(heard()).toBe(1);
  });

  it('ended by us during the wait: hung up once, the timer gone with the call', async () => {
    drop(await talking(), 1001);
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.endCall).toHaveBeenCalledTimes(1);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
  });
});

describe('a media socket that does not start is a call to hang up, not one the edge has ended', () => {
  it('no `start` in time', async () => {
    await dial();
    open();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledWith(EDGE_CALL);
    // The edge opens a socket only once somebody has picked up.
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true, answeredUnheard: true, carrierMedia: 'never' });
  });

  it('a `start` in a format that is not ours', async () => {
    await dial();
    start(open(), { media_format: { encoding: 'audio/x-mulaw', sample_rate: 8000, channels: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledWith(EDGE_CALL);
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true, carrierMedia: 'never' });
  });
});

describe('a dial its own answer settled (GS12)', () => {
  it('ends as that answer says, with one `ended`, nothing hung up and no ring deadline', async () => {
    adapter.initiateCall.mockResolvedValue({ providerCallId: EDGE_CALL, settled: { status: 'busy', outcome: 'busy', rawCause: 'busy', sipCode: '486' } });
    await dial();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ended()).toBe(true);
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'busy' }));
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    expect(adapter.endCall).not.toHaveBeenCalled();
    expect(adapter.getCallStatus).not.toHaveBeenCalled();
  });
});

it('asks for no recording, whoever asked (GS11)', async () => {
  await dial();
  expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ recording_requested: false }));
});

/** A callback of the edge for the call, as its route hands it to the bridge. */
const callback = (eventType: 'ringing' | 'answer' | 'hangup', payload: Record<string, unknown> = {}): Promise<void> =>
  mgr.handleCarrierStatus(CALL_ID, gossipCallEvent({ event: eventType, call_id: EDGE_CALL, occurred_at: '2026-12-01T10:00:00.000Z', ...payload } as never, CALL_ID)!, 'gossip');
const lastEnded = (): Record<string, unknown> => lifecycle.filter((e) => e.phase === 'ended').at(-1) as unknown as Record<string, unknown>;

describe('whose fault an end was, as this call bears it out', () => {
  const FAULT = { status: 'failed', reason: 'carrier_congestion', sip_status: 503, q850: null, ended_by: 'remote', answered: false };

  it('the trunk`s before it rang; the contact`s attempt once it did', async () => {
    await dial();
    await callback('hangup', FAULT);
    expect(lastEnded()).toMatchObject({ status: 'failed', fault: 'busy', trunkRefusal: 'busy' });
    await dial();
    await callback('ringing');
    await callback('hangup', FAULT);
    expect(lastEnded()).toMatchObject({ status: 'failed', trunkRefusal: 'busy' });
    expect(lastEnded()).not.toHaveProperty('fault');
  });

  it.each([['internal_error', 'internal_error'], [null, 'telephony_error']])('a failed end of reason %s is nobody`s fault, and the carrier is told of it', async (reason, outcome) => {
    const noteFault = vi.spyOn(gossipCarrier.lifecycle!, 'noteFault');
    try {
      await dial();
      await callback('hangup', { ...FAULT, reason });
      expect(lastEnded()).toMatchObject({ status: 'failed', trunkRefusal: 'refused' });
      expect(lastEnded()).not.toHaveProperty('fault');
      expect(noteFault.mock.calls).toEqual([[outcome, 'refused', expect.any(String)]]);
    } finally {
      noteFault.mockRestore();
    }
  });

  it.each([['carrier_congestion', 'busy'], ['auth_rejected', 'trunk'], ['refused', 'refused']])(
    'learnt only at the ring deadline (%s), the carrier is told: the count, and the number`s rest', async (reason, told) => {
      const noteFault = vi.spyOn(gossipCarrier.lifecycle!, 'noteFault');
      try {
        await dial();
        adapter.getCallStatus.mockResolvedValue({ status: 'failed', ended: classifyGossipEnding(readGossipEnding({ ...FAULT, reason }), false) });
        await vi.advanceTimersByTimeAsync(80_000);
        expect(ended()).toBe(true);
        expect(noteFault.mock.calls).toEqual([[reason, told, '+918035550100']]);
      } finally {
        noteFault.mockRestore();
      }
    });

  it('a call the edge does not know at the ring deadline is the edge`s, though it rang', async () => {
    await dial();
    await callback('ringing');
    adapter.getCallStatus.mockResolvedValue({ status: 'failed', ended: LOST_BY_THE_EDGE });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(lastEnded()).toMatchObject({ outcome: 'service_shutdown', fault: 'edge' });
    expect(adapter.endCall).not.toHaveBeenCalled();
  });
});

describe('an answer with no stream and no hangup after it', () => {
  it('ends by itself and hangs up, so its agent is not held for the maximum duration', async () => {
    await dial();
    await callback('answer');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ended()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true, carrierMedia: 'never' });
  });

  it('a stream that starts is all it waits for', async () => {
    await dial();
    await callback('answer');
    await vi.advanceTimersByTimeAsync(5_000);
    start(open());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ended()).toBe(false);
  });
});

describe('an answer the edge tells of, and our media', () => {
  const NO_STREAM = { status: 'completed', reason: 'stream_unavailable', sip_status: 200, q850: null, ended_by: 'system', answered: true };
  const THEY_HUNG_UP = { ...NO_STREAM, reason: null, ended_by: 'remote' };
  const answers = (): number => lifecycle.filter((e) => e.phase === 'answered').length;

  it.each([['the media refused', NO_STREAM], ['the person hung up on the silence', THEY_HUNG_UP]])(
    'told only at the ring deadline, %s: answered, the edge lost it, no `answered` event', async (_what, how) => {
      await dial();
      adapter.getCallStatus.mockResolvedValue({ status: 'completed', ended: classifyGossipEnding(readGossipEnding(how), true) });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(lastEnded()).toMatchObject({
        status: 'completed', outcome: 'edge_lost', answered: true, answeredAt: expect.any(Date), answeredUnheard: true, carrierMedia: 'never', talkTimeSeconds: 0,
      });
      expect(answers()).toBe(0);
      expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', outcome: 'edge_lost', answered_at: expect.any(Date) }));
      expect(adapter.endCall).not.toHaveBeenCalled();
    });

  it('after an answer we heard: the person who hung up is said to have', async () => {
    await dial();
    await callback('answer');
    await callback('hangup', THEY_HUNG_UP);
    expect(lastEnded()).toMatchObject({ outcome: 'remote_hangup', answered: true, carrierMedia: 'never' });
    expect(lastEnded()).not.toHaveProperty('answeredUnheard');
  });

  it('an edge that stopped under it says nothing of its media', async () => {
    await dial();
    await callback('hangup', { ...NO_STREAM, reason: 'edge_restart' });
    expect(lastEnded()).toMatchObject({ outcome: 'edge_lost', answered: true, answeredUnheard: true });
    expect(lastEnded()).not.toHaveProperty('carrierMedia');
  });

  it('a call whose audio came ends by its own reason', async () => {
    await talking();
    await callback('hangup', { ...NO_STREAM, reason: 'stream_lost' });
    expect(lastEnded()).toMatchObject({ outcome: 'stream_lost', carrierMedia: 'came' });
  });
});

describe('the edge`s last frame on the media socket', () => {
  const stop = (ws: ReturnType<typeof fakeWs>, reason?: string): void => { ws.emit('message', JSON.stringify({ event: 'stop', sequence: 9, timestamp: 180, ...(reason ? { reason } : {}) })); };

  it.each([
    ['remote_hangup', 'remote_hangup'], ['consumer_hangup', 'remote_hangup'], ['max_duration', 'max_duration_reached'], ['media_timeout', 'media_timeout'],
    ['system_shutdown', 'edge_lost'], ['session_expired', 'session_expired'], ['transport_error', 'transport_error'], ['internal_error', 'internal_error'],
  ])('%s ends the call as its hangup would: %s', async (reason, outcome) => {
    const ws = await talking();
    stop(ws, reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome, carrierMedia: 'came' });
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', outcome }));
    // The edge's words and SIP status come with its callback, which fills them in when they are not there.
    expect(mockRepo.update).not.toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ carrier_hangup_cause: expect.anything() }));
    expect(adapter.endCall).not.toHaveBeenCalled();
  });

  it('before our audio ever started, it is a person who got none', async () => {
    await dial();
    await callback('answer');
    stop(open(), 'media_timeout');
    await vi.advanceTimersByTimeAsync(0);
    expect(lastEnded()).toMatchObject({ outcome: 'edge_lost', answered: true, carrierMedia: 'never' });
  });

  it.each([['handoff'], ['a_newer_reason'], [undefined]])('a reason we do not know (%s): the hangup callback says how it ended', async (reason) => {
    const ws = await talking();
    stop(ws, reason);
    drop(ws, 1000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended()).toBe(false);
    await callback('hangup', { status: 'completed', reason: 'media_timeout', sip_status: 200, q850: null, ended_by: 'system', answered: true });
    expect(lastEnded()).toMatchObject({ outcome: 'media_timeout' });
  });

  it('one whose callback is lost too ends with the wait', async () => {
    const ws = await talking();
    stop(ws, 'a_newer_reason');
    drop(ws, 1000);
    await vi.advanceTimersByTimeAsync(WINDOW_MS + MEDIA_RETURN_MARGIN_MS);
    expect(ended()).toBe(true);
  });
});

describe('a hang-up the edge is slow to take', () => {
  it('holds the agent two seconds, and goes on behind them', async () => {
    await talking();
    let done!: () => void;
    adapter.endCall.mockImplementation(() => new Promise<void>((resolve) => { done = resolve; }));
    const end = mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    await end;
    done();
  });

  it('one taken at once is not waited for, and one that fails behind them is only logged', async () => {
    await talking();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await talking();
    adapter.endCall.mockImplementation(() => new Promise<void>((_resolve, reject) => { setTimeout(() => reject(new Error('away')), 7_000); }));
    const end = mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.advanceTimersByTimeAsync(2_000);
    await end;
    logSpy.warn.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logSpy.warn).toHaveBeenCalledWith(expect.objectContaining({ callId: CALL_ID }), expect.stringContaining('hanging up'));
  });

  it('a shutdown waits for the ones still going on behind, of calls already ended too', async () => {
    await talking();
    let done!: () => void;
    adapter.endCall.mockImplementation(() => new Promise<void>((resolve) => { done = resolve; }));
    const end = mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.advanceTimersByTimeAsync(2_000);
    await end;
    let stopped = false;
    const shutdown = mgr.gracefulShutdown().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stopped).toBe(false);
    done();
    await shutdown;
    expect(stopped).toBe(true);
  });

  it('on another carrier it is waited for, as before', async () => {
    await talking();
    vi.spyOn(gossipCarrier, 'hangupWaitMs' as never, 'get').mockReturnValue(undefined as never);
    adapter.endCall.mockImplementation(() => new Promise<void>((resolve) => { setTimeout(resolve, 7_000); }));
    const end = mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.advanceTimersByTimeAsync(6_999);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await end;
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    vi.restoreAllMocks();
  });
});

describe('the edge restarted', () => {
  it('ends the calls it no longer knows, ringing or answered, and leaves the others', async () => {
    await dial();
    await mgr.endCallsLostByCarrier('gossip');
    expect(ended()).toBe(false);
    adapter.getCallStatus.mockResolvedValue({ status: 'busy', ended: { status: 'busy', outcome: 'busy', rawCause: '', sipCode: '' } });
    await mgr.endCallsLostByCarrier('gossip');
    expect(ended()).toBe(false);
    adapter.getCallStatus.mockResolvedValue({ status: 'failed', ended: LOST_BY_THE_EDGE });
    await mgr.endCallsLostByCarrier('voicelink');
    expect(ended()).toBe(false);
    const session = mgr.getSession(CALL_ID)! as { provider: string };
    session.provider = 'plivo';
    const lookup = vi.spyOn(mgr, 'carrierCallbackAdapter');
    await mgr.endCallsLostByCarrier('gossip');
    // Another carrier's call is not even looked at.
    expect(lookup).not.toHaveBeenCalled();
    session.provider = 'gossip';
    expect(ended()).toBe(false);
    await mgr.endCallsLostByCarrier('gossip');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(ended()).toBe(true);
    expect(lastEnded()).toMatchObject({ status: 'failed', outcome: 'service_shutdown', fault: 'edge', answered: false });

    await talking();
    await mgr.endCallsLostByCarrier('gossip');
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true });
    expect(lastEnded()).not.toHaveProperty('fault');
    expect(adapter.endCall).not.toHaveBeenCalled();
  });

  it('one that cannot be asked about is left alone', async () => {
    await dial();
    adapter.getCallStatus.mockRejectedValue(new Error('away'));
    await mgr.endCallsLostByCarrier('gossip');
    expect(ended()).toBe(false);
  });
});

describe('a dial with no clear answer', () => {
  const lost = (id?: string) => async () => { throw new CarrierDialOutcomeUnknownError('no clear answer', { carrierCallId: id }); };

  it('named by a callback meanwhile: placed, with its ring deadline', async () => {
    adapter.initiateCall.mockImplementation(async () => { await callback('ringing'); return lost()(); });
    await dial();
    expect(mgr.getSession(CALL_ID)?.providerCallId).toBe(EDGE_CALL);
    expect(adapter.endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80_000);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
  });

  it('named, but ended by us during the dial: hung up', async () => {
    adapter.initiateCall.mockImplementation(async () => {
      await mgr.forceEndWithOutcome('att-1', 'canceled');
      expect(adapter.endCall).not.toHaveBeenCalled();
      return lost(EDGE_CALL)();
    });
    await expect(dial()).rejects.toMatchObject({ code: 'telephony_init_failed' });
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
  });

  it('named by its own answer: hung up by that, once', async () => {
    adapter.initiateCall.mockImplementation(lost(EDGE_CALL));
    await expect(dial()).rejects.toMatchObject({ code: 'telephony_init_failed' });
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
    mockRepo.findById.mockResolvedValue({ id: CALL_ID, provider: 'gossip', tenant_id: 'tenant-a', telephony_credential_id: null });
    await callback('ringing');
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.endCall).toHaveBeenCalledTimes(1);
  });

  it('named only after we gave up: hung up then', async () => {
    adapter.initiateCall.mockImplementation(lost());
    await expect(dial()).rejects.toMatchObject({ code: 'telephony_init_failed' });
    expect(adapter.endCall).not.toHaveBeenCalled();
    mockRepo.findById.mockResolvedValue({ id: CALL_ID, provider: 'gossip', tenant_id: 'tenant-a', telephony_credential_id: null });
    await callback('ringing');
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
  });
});

describe('a media socket that is no longer the call`s, and the waits around it (GS14)', () => {
  it('a replaced socket`s audio and `stop` do nothing', async () => {
    const old = await talking();
    const next = open();
    start(next, { resumed: true });
    const before = heard();
    speak(old);
    expect(heard()).toBe(before);
    old.emit('message', JSON.stringify({ event: 'stop', reason: 'hangup' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(ended()).toBe(false);
    speak(next);
    expect(heard()).toBe(before + 1);
  });

  it('a socket that replaces a live one and never starts is waited for no longer than one that dropped', async () => {
    await talking();
    open();
    await vi.advanceTimersByTimeAsync(WINDOW_MS + MEDIA_RETURN_MARGIN_MS);
    expect(ended()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
  });

  it('a socket already closed when it is attached is waited for, not the end of the call', async () => {
    await dial();
    const ws = fakeWs();
    ws.readyState = 3;
    mgr.attachPstnLeg(CALL_ID, ws as never);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(ended()).toBe(false);
    start(open());
    await vi.advanceTimersByTimeAsync(WINDOW_MS * 3);
    expect(ended()).toBe(false);

    await dial();
    mgr.attachPstnLeg(CALL_ID, ws as never);
    await vi.advanceTimersByTimeAsync(WINDOW_MS + MEDIA_RETURN_MARGIN_LOST_MS);
    // The edge opens the socket for an answered call only: nobody was heard, and it is not `no_answer`.
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true, answeredUnheard: true, carrierMedia: 'never' });
  });

  it('a socket that drops before its `start` has the wait alone, not the start timeout too', async () => {
    await dial();
    const ws = open();
    await vi.advanceTimersByTimeAsync(20_000);
    drop(ws, 1006);
    // Past the 30 s its `start` had, still inside the wait.
    await vi.advanceTimersByTimeAsync(WINDOW_MS + MEDIA_RETURN_MARGIN_LOST_MS - 1);
    expect(ended()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The edge opens the socket for an answered call only: nobody was heard, and it is not `no_answer`.
    expect(lastEnded()).toMatchObject({ status: 'completed', outcome: 'edge_lost', answered: true, answeredUnheard: true, carrierMedia: 'never' });
  });
});

describe('the apology for a caller nobody took, while the stream is away', () => {
  const play = (): Promise<boolean> => mgr.playClipToCarrierThenHangUp('att-1', { clipHash: 'clip', outcome: 'abandoned' });
  beforeEach(() => { clip.mockReturnValue({ pcm16: Buffer.alloc(3_200), sampleRate: 16_000 }); });

  it('plays when the stream comes back in time', async () => {
    drop(await talking(), 1006);
    const played = play();
    await vi.advanceTimersByTimeAsync(1_000);
    const back = open();
    start(back, { resumed: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await played).toBe(true);
    expect(back.sent.filter((f) => f.event === 'media').length).toBeGreaterThan(0);
    expect(adapter.endCall).toHaveBeenCalledExactlyOnceWith(EDGE_CALL);
  });

  it('is given up when it does not', async () => {
    drop(await talking(), 1006);
    const played = play();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await played).toBe(false);
  });
});

describe('the check of a media upgrade', () => {
  it('a call that ends while its signature is checked is refused, not answered', async () => {
    await dial();
    const token = new URL(adapter.initiateCall.mock.calls[0]![0].mediaStreamUrl).searchParams.get('token')!;
    const verify = vi.spyOn(gossipCarrier.mediaUpgrade!, 'verify').mockResolvedValue({ ok: true });
    const check = () => mgr.checkPstnUpgrade(CALL_ID, { token, query: '', headers: { 'x-gossip-signature': 's' } });
    expect(await check()).toBe('verified');
    verify.mockImplementation(async () => { void mgr.forceEndWithOutcome('att-1', 'canceled'); return { ok: true }; });
    expect(await check()).toEqual({ refuse: 404, reason: 'call_ending' });
    verify.mockRestore();
  });
});

describe('a surplus cancel asks the edge first (GS9)', () => {
  const cancel = () => mgr.forceEndWithOutcome('att-1', 'canceled', { onlyWhileRinging: true });

  it.each(['dialing', 'ringing', 'unknown'])('it says `%s`: cancelled', async (status) => {
    await dial();
    adapter.getCallStatus.mockResolvedValue({ status });
    expect(await cancel()).toBe(true);
    expect(adapter.endCall).toHaveBeenCalledWith(EDGE_CALL);
    expect(ended()).toBe(true);
  });

  it.each(['answered', 'offering', 'ending', 'completed', 'no_answer'])('it says `%s`: left alone, nothing sent', async (status) => {
    await dial();
    adapter.getCallStatus.mockResolvedValue({ status });
    expect(await cancel()).toBe(false);
    expect(adapter.endCall).not.toHaveBeenCalled();
    expect(ended()).toBe(false);
  });

  it('it cannot say, or not in a second: cancelled on what we know', async () => {
    await dial();
    adapter.getCallStatus.mockRejectedValueOnce(new Error('away'));
    expect(await cancel()).toBe(true);
    await dial();
    adapter.getCallStatus.mockReturnValueOnce(new Promise(() => undefined));
    const going = cancel();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await going).toBe(true);
  });

  it('it ends, or is answered, while we ask: not cancelled', async () => {
    await dial();
    adapter.getCallStatus.mockImplementationOnce(async () => { mgr.getSession(CALL_ID)!.answeredAt = new Date(); return { status: 'ringing' }; });
    expect(await cancel()).toBe(false);
    expect(adapter.endCall).not.toHaveBeenCalled();
  });

  it('any other forced end does not ask, nor does another carrier', async () => {
    await dial();
    adapter.getCallStatus.mockResolvedValue({ status: 'answered' });
    expect(await mgr.forceEndWithOutcome('att-1', 'agent_hangup')).toBe(true);
    await dial();
    const { findCarrierModule } = await import('../../../src/telephony/carrier-modules.js');
    (mgr.getSession(CALL_ID) as unknown as { carrier: unknown }).carrier = findCarrierModule('plivo');
    expect(await cancel()).toBe(true);
    expect(adapter.getCallStatus).not.toHaveBeenCalled();
  });
});
