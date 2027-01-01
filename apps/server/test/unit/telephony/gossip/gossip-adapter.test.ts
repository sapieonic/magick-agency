// The GosSIP adapter against the client's own fake edge (docs/gossip.md §5): what is sent, and what
// every answer to a dial means for the call and the campaign.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge, type Fault } from '@magick-comms/gossip-sdk/testing';
import { GossipAdapter, primeGossipEdge } from '../../../../src/telephony/gossip/gossip.adapter.js';
import { setGossipClientForTests } from '../../../../src/telephony/gossip/gossip-edge.js';
import { setGossipSync } from '../../../../src/telephony/gossip/gossip-sync-seam.js';
import { isDialOutcomeUnknown, unknownDialCallId, CarrierRateLimitedError, CarrierDialNotSentError, CarrierDialAbortedError } from '../../../../src/telephony/carrier-errors.js';
import { getCallerIdHolds, setCallerIdHolds } from '../../../../src/telephony/caller-id-hold.js';
import { gossipCarrier } from '../../../../src/telephony/gossip/gossip.media.js';

const { refusal } = vi.hoisted(() => ({ refusal: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/voice', async (original) => ({
  ...(await original<typeof import('@magick-agency/observability/metrics/voice')>()), trackGossipDialRefusal: refusal,
}));

const CALL = 'c0ffee00-0000-4000-8000-000000000001';
const TRUNK = '7d9f4f0e-52a5-4a35-9a51-000000000001';
const BASE = 'https://srv.test/api/v1/webhooks/gossip';

let edge: FakeEdge;
let client: GossipClient;
let requestSync: ReturnType<typeof vi.fn>;
const settings = {
  baseUrl: 'http://edge.test:8080', consumer: 'agency-test', token: 't'.repeat(32), callbackSecrets: ['s'.repeat(32)],
  webhookBaseUrl: BASE, ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
  recordingBucket: '', recordingRegion: '', recordingPrefix: '',
};
const adapter = (over: Partial<ConstructorParameters<typeof GossipAdapter>[0]> = {}) =>
  new GossipAdapter({ settings, findTrunk: async () => ({ trunkId: TRUNK, callerIdDigits: '918035550100' }), ...over });
const dial = (over: Record<string, unknown> = {}) => ({
  callId: CALL, to: '+91 98123-45678', from: 'ignored', webhookUrl: `${BASE}/webrtc-answer/${CALL}?token=t`,
  statusCallbackUrl: `${BASE}/webrtc-status/${CALL}?token=t`, mediaStreamUrl: `wss://srv.test/api/v1/webrtc-call/${CALL}/pstn-stream?token=p`,
  maxDuration: 3600, ...over,
});
const answer = (status: number, code: string, details: Record<string, unknown> = {}, more: Partial<Fault> = {}): Fault =>
  ({ method: 'POST', path: /^\/v1\/calls$/, kind: 'answer', status, code: code as Fault['code'], details, times: Infinity, ...more });
const failure = async (p: Promise<unknown>): Promise<unknown> => p.then(() => { throw new Error('dialled'); }, (e: unknown) => e);
const dials = () => edge.requests.filter((r) => r.method === 'POST' && r.path === '/v1/calls');
const hangups = () => edge.requests.filter((r) => r.method === 'DELETE');

beforeEach(() => {
  edge = new FakeEdge({ consumer: settings.consumer, token: settings.token, secrets: settings.callbackSecrets, deliver: () => 200 });
  edge.setTrunk(TRUNK, {
    host: '203.0.113.10', transport: 'udp', auth: { mode: 'ip' }, number_format: 'e164_plus', caller_id_header: 'from', max_channels: 10, cps: 5,
  });
  client = new GossipClient({ baseUrl: settings.baseUrl, consumer: settings.consumer, token: settings.token, fetch: edge.fetch, timeoutMs: 300, logger: false } as never);
  setGossipClientForTests(client, settings);
  requestSync = vi.fn();
  setGossipSync({ handleCallback: vi.fn(), requestSync } as never);
});
afterEach(() => { setGossipClientForTests(null); setGossipSync(null); setCallerIdHolds(null); });

describe('GossipAdapter: what a dial sends', () => {
  it('the trunk and the caller ID from the lookup, E.164 with +, our call id as key and reference', async () => {
    const find = vi.fn(async () => ({ trunkId: TRUNK, callerIdDigits: '918035550100' }));
    const { providerCallId, settled } = await adapter({ findTrunk: find }).initiateCall(dial());
    expect(providerCallId).toMatch(/^call_/);
    expect(settled).toBeUndefined();
    expect(find).toHaveBeenCalledWith(CALL);
    expect(dials()).toHaveLength(1);
    expect(dials()[0]!.headers['idempotency-key']).toBe(CALL);
    expect(dials()[0]!.body).toEqual({
      to: '+919812345678', from: '+918035550100', trunk_id: TRUNK, client_ref: CALL,
      stream_url: `wss://srv.test/api/v1/webrtc-call/${CALL}/pstn-stream?token=p`,
      callback_urls: { default: `${BASE}/webrtc-status/${CALL}?token=t` },
      ring_timeout_s: 45, max_duration_s: 3600,
    });
  });

  it('asks for a recording only when the call wants one and the edge has a bucket for us (GS11)', async () => {
    const withBucket = { ...settings, recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1' };
    const sent = async (bucket: boolean, enableRecording: boolean | undefined, n: number) => {
      await adapter(bucket ? { settings: withBucket } : {}).initiateCall(dial({ callId: CALL.replace(/1$/, String(n)), enableRecording }));
      return (dials().at(-1)!.body as { record?: boolean }).record;
    };
    expect([await sent(true, true, 2), await sent(true, false, 3), await sent(true, undefined, 4), await sent(false, true, 5)])
      .toEqual([true, undefined, undefined, undefined]);
  });

  it('a recording the edge refuses for want of a bucket is a fault of our set-up, by its own cause', async () => {
    edge.fail(answer(400, 'invalid_request', { field: 'record', problem: 'no_recording_bucket' }));
    const err = await failure(adapter({ settings: { ...settings, recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1' } }).initiateCall(dial({ enableRecording: true })));
    expect(err).toMatchObject({ reason: 'configuration', message: expect.stringContaining('no recording bucket') });
  });

  it('asks an edge that does not answer for one recording, and rests before the next (the sweep is shared with other carriers)', async () => {
    const id = 'call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC';
    const a = adapter({ settings: { ...settings, recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1' } });
    const get = vi.spyOn(client.calls, 'get').mockRejectedValue(new Error('timed out'));
    await expect(a.getRecordingUrl(id)).rejects.toThrow('timed out');
    for (let i = 0; i < 20; i++) expect(await a.getRecordingUrl(id)).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('finds the recording whose callback never came, once it is uploaded (GS11)', async () => {
    const id = 'call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC';
    const on = { ...settings, recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1' };
    const key = `agency-test/2027/01/01/${id}.wav`;
    const get = vi.spyOn(client.calls, 'get');
    const ask = (recording: unknown, over = on) => {
      get.mockResolvedValueOnce({ id, state: 'ended', recording } as never);
      return adapter({ settings: over }).getRecordingUrl(id);
    };
    const uploaded = { status: 'uploaded', bucket: 'edge-recordings', key };
    expect(await ask(uploaded)).toBe(`https://edge-recordings.s3.ap-south-1.amazonaws.com/${key}`);
    for (const none of [null, { ...uploaded, status: 'uploading' }, { ...uploaded, status: 'failed' }, { ...uploaded, bucket: 'another' }]) {
      expect(await ask(none), JSON.stringify(none)).toBeNull();
    }
    expect(await ask(uploaded, settings as typeof on)).toBeNull();
  });

  it.each([[5, 10], [999_999, 14_400], [Number.NaN, 10], [90.7, 90]])('a max duration of %s is sent as %s', async (given, sent) => {
    await adapter().initiateCall(dial({ maxDuration: given }));
    expect(dials()[0]!.body).toMatchObject({ max_duration_s: sent });
  });

  it('learns the edge`s boot id before the first dial, once', async () => {
    await adapter().initiateCall(dial());
    await adapter().initiateCall(dial({ callId: CALL.replace(/1$/, '2') }));
    expect(edge.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /v1/health', 'POST /v1/calls', 'POST /v1/calls']);
  });

  it('an edge that is away cannot make start-up fail', async () => {
    edge.down();
    await expect(primeGossipEdge(settings, 100)).resolves.toBeUndefined();
  });
});

describe('GossipAdapter: nothing is sent', () => {
  it.each([
    ['no trunk for the caller ID', {}, async () => null, 'configuration'],
    ['the lookup failing', {}, async () => { throw new Error('db'); }, 'network'],
    ['a number that is not one', { to: '12ab' }, undefined, 'destination'],
    ['no stream URL', { mediaStreamUrl: undefined }, undefined, 'configuration'],
  ])('%s', async (_n, over, findTrunk, reason) => {
    const err = await failure(adapter(findTrunk ? { findTrunk: findTrunk as never } : {}).initiateCall(dial(over)));
    expect(err).toBeInstanceOf(CarrierDialNotSentError);
    expect(err).toMatchObject({ reason });
    expect(dials()).toHaveLength(0);
  });

  it('an unconfigured edge', async () => {
    const err = await failure(new GossipAdapter({ settings: { ...settings, baseUrl: '', token: '', callbackSecrets: [] } }).initiateCall(dial()));
    expect(err).toMatchObject({ reason: 'configuration' });
  });

  it('a dial given up before it is sent', async () => {
    const gone = new AbortController();
    const err = await failure(adapter({ findTrunk: async () => { gone.abort(); return { trunkId: TRUNK, callerIdDigits: '918035550100' }; } }).initiateCall(dial({ signal: gone.signal })));
    expect(err).toBeInstanceOf(CarrierDialAbortedError);
    expect(dials()).toHaveLength(0);
  });
});

describe('GossipAdapter: what each refusal means', () => {
  it.each([
    ['rate_limited', 429], ['quota_exceeded', 429], ['capacity_exceeded', 503], ['draining', 503],
  ])('%s is back-pressure', async (code, status) => {
    edge.fail(answer(status, code));
    expect(await failure(adapter().initiateCall(dial()))).toBeInstanceOf(CarrierRateLimitedError);
  });

  it.each([
    ['trunk_down', 503, {}, 'network'],
    // Locked out for wrong tokens: ours to fix, though it comes as a 429.
    ['rate_limited', 429, { reason: 'auth_failures' }, 'configuration'],
    ['not_found', 404, { resource: 'trunk' }, 'network'],
    ['not_sent', 504, {}, 'network'],
    ['internal_error', 500, { reason: 'invite_not_sent' }, 'network'],
    ['unauthorized', 401, {}, 'configuration'],
    ['auth_rejected', 502, {}, 'configuration'],
    ['destination_not_allowed', 403, {}, 'configuration'],
    ['url_not_allowed', 422, {}, 'configuration'],
    ['invalid_request', 400, { field: 'from', problem: 'caller_id_not_allowed' }, 'configuration'],
    ['invalid_request', 400, { field: 'to', problem: 'number_not_dialable_on_trunk' }, 'configuration'],
  ])('%s (%i) %j placed nothing: %s', async (code, status, details, reason) => {
    edge.fail(answer(status, code, details));
    const err = await failure(adapter().initiateCall(dial()));
    expect(err).toBeInstanceOf(CarrierDialNotSentError);
    expect(err).toMatchObject({ reason, name: 'CarrierDialNotSentError' });
    expect(isDialOutcomeUnknown(err)).toBe(false);
  });

  it('a trunk the edge does not have asks for a sync', async () => {
    edge.removeTrunk(TRUNK);
    expect(await failure(adapter().initiateCall(dial()))).toMatchObject({ reason: 'network' });
    expect(requestSync).toHaveBeenCalled();
  });

  it('an edge that restarted asks for a sync; the first boot id learnt does not', async () => {
    await adapter().initiateCall(dial());
    expect(requestSync).not.toHaveBeenCalled();
    edge.restart();
    await failure(adapter().initiateCall(dial({ callId: CALL.replace(/1$/, '3') })));
    expect(requestSync).toHaveBeenCalledWith('edge restarted');
  });

  it('nothing listening: not sent', async () => {
    await primeGossipEdge(settings);
    edge.fail({ path: /^\/v1\/calls$/, kind: 'refuse', times: Infinity });
    expect(await failure(adapter().initiateCall(dial()))).toMatchObject({ reason: 'network' });
  });

  it('a lost answer is asked about again with the same key: one call, and its id', async () => {
    edge.fail({ method: 'POST', path: /^\/v1\/calls$/, kind: 'lose_response' });
    const { providerCallId } = await adapter().initiateCall(dial());
    expect(edge.callIds).toEqual([providerCallId]);
    expect(new Set(dials().map((r) => r.headers['idempotency-key']))).toEqual(new Set([CALL]));
  });

  it('waits 6 s for the answer and 5 s for the lookup, inside the 15 s of a soft phone`s request', async () => {
    vi.useFakeTimers();
    setGossipClientForTests(null);
    const asked: string[] = [];
    // Every dial and lookup hangs until the client gives it up.
    vi.stubGlobal('fetch', (url: string | URL, init: RequestInit = {}) => {
      if (String(url).endsWith('/v1/health')) return edge.fetch(String(url), init as never);
      asked.push(`${init.method} at ${Math.round(performance.now() - began)}`);
      return new Promise((_resolve, reject) => { init.signal?.addEventListener('abort', () => reject(init.signal!.reason)); });
    });
    let began = performance.now();
    try {
      await primeGossipEdge(settings);
      began = performance.now();
      let gaveUp = -1;
      const dialled = failure(adapter().initiateCall(dial())).then((err) => { gaveUp = performance.now() - began; return err; });
      await vi.advanceTimersByTimeAsync(5_999);
      expect(asked).toEqual(['POST at 0']);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(asked.length).toBeGreaterThan(1);
      expect(gaveUp).toBe(-1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(isDialOutcomeUnknown(await dialled)).toBe(true);
      expect(gaveUp).toBeGreaterThan(10_000);
      expect(gaveUp).toBeLessThanOrEqual(11_100);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('given up once it is sent: it is not cut off, and the id comes back to hang it up by', async () => {
    const gone = new AbortController();
    const cut: unknown[] = [];
    setGossipClientForTests(new GossipClient({
      baseUrl: settings.baseUrl, token: settings.token,
      fetch: async (url: string, init: { method?: string; signal?: AbortSignal }) => {
        const res = await edge.fetch(url, init as never);
        if (init.method === 'POST') {
          gone.abort();
          if (init.signal?.aborted) { cut.push(url); throw init.signal.reason; }
        }
        return res;
      },
    } as never), settings);
    const { providerCallId } = await adapter().initiateCall(dial({ signal: gone.signal }));
    expect(edge.callIds).toEqual([providerCallId]);
    expect(cut).toEqual([]);
  });

  it('an INVITE that may have gone out: unknown, with the call it names for the bridge to hang up', async () => {
    edge.fail({ method: 'POST', path: /^\/v1\/calls$/, kind: 'invite_maybe_sent', times: Infinity });
    const err = await failure(adapter().initiateCall(dial()));
    expect(isDialOutcomeUnknown(err)).toBe(true);
    expect(unknownDialCallId(new Error('wrapped', { cause: err }))).toMatch(/^call_/);
  });
});

describe('GossipAdapter: the caller ID is held while its trunk cannot take a dial', () => {
  const held = async (fault: Fault): Promise<{ ms: number | null; err: unknown }> => {
    const hold = vi.fn(async () => {});
    setCallerIdHolds({ hold, withoutHeld: async (_p, ids) => [...ids] });
    edge.fail(fault);
    const err = await adapter().initiateCall(dial()).catch((e: unknown) => e);
    const call = hold.mock.calls[0] as unknown as [string, string, number] | undefined;
    if (call) expect(call.slice(0, 2)).toEqual(['gossip', '+918035550100']);
    return { ms: call?.[2] ?? null, err };
  };

  it.each([
    ['as long as the edge asks', { retryAfterS: 120 }, 120_000],
    ['never less than the floor', { retryAfterS: 1 }, 5_000],
    ['never more than the cap', { retryAfterS: 3_600 }, 600_000],
    ['a while when it does not say', {}, 15_000],
  ])('%s, and the contact waits as long', async (_n, more, ms) => {
    const got = await held(answer(503, 'capacity_exceeded', {}, more));
    expect(got.ms).toBe(ms);
    expect(got.err).toMatchObject({ retryAfterMs: ms });
  });

  it.each([
    ['trunk_down', 503, {}, true], ['not_sent', 504, {}, true],
    ['refused', 502, { call_id: 'call_01ARZ3NDEKTSV4RRFFQ69G5FAV', call_status: 'busy' }, false],
    ['auth_rejected', 502, {}, false], ['rate_limited', 429, { reason: 'auth_failures' }, false], ['destination_not_allowed', 403, {}, false],
  ])('%s (%s %j): held %s', async (code, status, details, isHeld) => {
    expect((await held(answer(status, code, details))).ms !== null).toBe(isHeld);
  });

  it('a held number is left out, whatever way it is written, until the hold ends', async () => {
    edge.fail(answer(503, 'draining'));
    await failure(adapter().initiateCall(dial()));
    expect(await getCallerIdHolds().withoutHeld('gossip', ['918035550100', '+918035550101'])).toEqual(['+918035550101']);
    expect(await getCallerIdHolds().withoutHeld('plivo', ['918035550100'])).toEqual(['918035550100']);
  });
});

describe('GossipAdapter: refused by the far side before it rang (GS12)', () => {
  const ID = 'call_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  it.each([
    ['busy', { call_status: 'busy', call_reason: null, q850: 17 }, 486, 'busy', 'busy'],
    ['switched off', { call_status: 'no_answer', call_reason: null, q850: 20 }, 480, 'unreachable', 'unreachable'],
    ['unallocated', { call_status: 'failed', call_reason: 'invalid_number', q850: 1 }, 404, 'failed', 'invalid_number'],
  ])('%s is the call`s result, never an error', async (_n, details, sip, status, outcome) => {
    edge.fail(answer(502, 'refused', { call_id: ID, ...details }, { headers: { 'x-gossip-sip-status': String(sip) } }));
    const result = await adapter().initiateCall(dial());
    expect(result.providerCallId).toBe(ID);
    expect(result.settled).toMatchObject({ status, outcome });
    expect(hangups()).toHaveLength(0);
  });

  it.each([
    ['rate_limited', 429, { call_status: 'busy', call_reason: null, q850: 17 }, 'busy', 'busy', undefined],
    ['rate_limited', 429, { call_status: 'no_answer', call_reason: null, q850: 19 }, 'no_answer', 'no_answer', undefined],
    ['rate_limited', 429, { call_status: 'failed', call_reason: 'rate_limited', q850: null }, 'failed', 'rate_limited', 'busy'],
    ['auth_rejected', 502, { call_status: 'failed', call_reason: 'auth_rejected', q850: null }, 'failed', 'auth_rejected', 'trunk'],
  ])('%s that says how the call ended (%s %j) settles it, whatever the code', async (code, http, details, status, outcome, fault) => {
    edge.fail(answer(http, code, { call_id: ID, ...details }));
    const { settled } = await adapter().initiateCall(dial());
    expect(settled).toMatchObject({ status, outcome });
    expect(settled!.fault).toBe(fault);
  });

  it('a refusal that names no call is an ordinary one', async () => {
    edge.fail(answer(502, 'refused', {}));
    expect(await failure(adapter().initiateCall(dial()))).toBeInstanceOf(CarrierDialNotSentError);
  });
});

describe('GossipAdapter: refusals counted by cause (GS15)', () => {
  beforeEach(() => { refusal.mockClear(); });

  it.each([
    ['auth_rejected', ['trunk_login']], ['transport_error', ['trunk_unreachable']], ['media_not_acceptable', ['trunk_refused']],
    ['carrier_congestion', ['busy']], ['refused', ['trunk_refused']], ['invalid_number', ['trunk_refused']], ['internal_error', ['edge_error']], ['declined', [], 'canceled'],
    ['edge_restart', []], ['system_shutdown', []],
  ])('%s, as the answer to the dial', async (reason, causes, status = 'failed') => {
    edge.fail(answer(502, 'refused', { call_id: 'call_01ARZ3NDEKTSV4RRFFQ69G5FAV', call_status: status, call_reason: reason, q850: null }));
    await adapter().initiateCall(dial());
    expect(refusal.mock.calls.flat()).toEqual(causes);
  });

  it('a dead number has a cause of its own, whichever way it is told', async () => {
    edge.fail(answer(502, 'refused', { call_id: 'call_01ARZ3NDEKTSV4RRFFQ69G5FAV', call_status: 'failed', call_reason: 'invalid_number', q850: 1 }));
    await adapter().initiateCall(dial());
    gossipCarrier.lifecycle!.noteFault!('invalid_number', 'refused', '+918035550100');
    expect(refusal.mock.calls).toEqual([['bad_number'], ['bad_number']]);
  });

  it('a trunk`s fault that comes by a hangup, but not the edge`s own', () => {
    const hold = vi.fn(async () => undefined);
    setCallerIdHolds({ hold, withoutHeld: async (_p, ids) => [...ids] });
    gossipCarrier.lifecycle!.noteFault!('auth_rejected', 'trunk', '+918035550100');
    gossipCarrier.lifecycle!.noteFault!('service_shutdown', 'edge', '+918035550100');
    expect(refusal.mock.calls).toEqual([['trunk_login']]);
    gossipCarrier.lifecycle!.noteFault!('internal_error', 'refused', '+918035550100');
    gossipCarrier.lifecycle!.noteFault!('telephony_error', 'refused', '+918035550100');
    expect(refusal.mock.calls.splice(1)).toEqual([['edge_error'], ['trunk_refused']]);
    expect(hold).not.toHaveBeenCalled();
    gossipCarrier.lifecycle!.noteFault!('carrier_congestion', 'busy', '+918035550100');
    expect(refusal.mock.calls).toEqual([['trunk_login'], ['busy']]);
    expect(hold.mock.calls).toEqual([['gossip', '+918035550100', 15_000]]);
  });
});

describe('GossipAdapter: hang-up and state', () => {
  it('hangs up by the edge`s id, and never with an id it did not give', async () => {
    const { providerCallId } = await adapter().initiateCall(dial());
    await adapter().endCall(providerCallId);
    expect(hangups()[0]!.path).toBe(`/v1/calls/${providerCallId}`);
    await expect(adapter().endCall('../trunks/x')).rejects.toThrow(/not a call id/);
    expect(hangups()).toHaveLength(1);
  });

  it('tries a failed hang-up again, twice', async () => {
    const { providerCallId } = await adapter().initiateCall(dial());
    edge.fail({ method: 'DELETE', kind: 'answer', status: 500, code: 'internal_error', times: 2 });
    await adapter().endCall(providerCallId);
    expect(hangups()).toHaveLength(3);
    edge.fail({ method: 'DELETE', kind: 'answer', status: 500, code: 'internal_error', times: Infinity });
    await expect(adapter().endCall(providerCallId)).rejects.toMatchObject({ code: 'internal_error' });
    expect(hangups()).toHaveLength(6);
  });

  it('does not try again when the edge refuses our token: it would lock us out', async () => {
    const { providerCallId } = await adapter().initiateCall(dial());
    edge.fail({ method: 'DELETE', kind: 'answer', status: 401, code: 'unauthorized', times: Infinity });
    await expect(adapter().endCall(providerCallId)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(hangups()).toHaveLength(1);
  });

  it('a call the edge does not know was lost with it: our fault, not the contact`s', async () => {
    const state = await adapter().getCallStatus('call_01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(gossipCarrier.lifecycle!.classifyEndedState!(state)).toMatchObject({ status: 'failed', outcome: 'service_shutdown', fault: 'edge' });
  });

  it('a call the edge no longer knows is over', async () => {
    await expect(adapter().endCall('call_01ARZ3NDEKTSV4RRFFQ69G5FAV')).resolves.toBeUndefined();
  });

  it('reads a live call as live and an ended one as its callback would settle it', async () => {
    const { providerCallId } = await adapter().initiateCall(dial());
    const live = await adapter().getCallStatus(providerCallId);
    expect(live.ended).toBeUndefined();
    expect(gossipCarrier.lifecycle!.classifyEndedState!(live)).toBeNull();
    await edge.end(providerCallId, { status: 'busy', reason: null, sip_status: 486, ended_by: 'remote' });
    const over = await adapter().getCallStatus(providerCallId);
    expect(gossipCarrier.lifecycle!.classifyEndedState!(over)).toMatchObject({ status: 'busy', outcome: 'busy' });
  });

  it('an unreadable call is unknown, never ended', async () => {
    edge.down();
    const state = await adapter().getCallStatus('call_01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(state).toEqual({ status: 'unknown' });
  });
});
