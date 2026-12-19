import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// A Plivo call through the bridge, on the REAL Plivo carrier module (`plivo.media.ts`)
// and callback reader (`plivo.webhook.ts`), with a stub adapter on the tenant's
// credential (decisions B18–B20):
//
//  - the dial resolves the call's pinned credential for `dial`, never the service's own
//    account; a credential that cannot dial is a leg never placed (no carrier request,
//    no `ended`, its own refusal code);
//  - the stream URL goes in our answer response, not the dial; every callback URL is on
//    the Plivo namespace with the webhook token;
//  - the dial's `request_uuid` is kept and persisted, and a teardown before the answer
//    cancels by it; after the answer the call is hung up by Plivo's call id; never by an
//    empty id;
//  - a calls-per-second refusal and a carrier 401 are refusals before anything was
//    placed, each with its own code;
//  - ring, answer and terminal callbacks drive the call; a recording callback after the
//    call ended is persisted and wakes analysis.
//
// Mock harness mirrors webrtc-bridge-credential-hangup.test.ts (project convention: no
// shared test utilities).
// ---------------------------------------------------------------------------

const { logSpy } = vi.hoisted(() => ({
  logSpy: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@magick-agency/observability', () => ({
  logger: logSpy,
  createChildLogger: () => logSpy,
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    // The dialling policy's platform defaults (docs/security.md SEC12), opened to any hour and any
    // country: these cases are not about it (`bridge-dialling-policy-guard.test.ts` is).
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
    telephony: {
      voicelink: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink' },
      plivo: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/plivo' },
    },
    telephonyCredentials: { keyring: '', activeKeyId: '' },
  },
}));

const { mockRepo } = vi.hoisted(() => ({
  mockRepo: {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
  },
}));
vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({
  webrtcCallRepository: mockRepo,
}));

vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: {
    getAllowRecording: vi.fn().mockResolvedValue(true),
    getWebrtcMaxDurationSeconds: vi.fn().mockResolvedValue(600),
  },
}));

// The tenant's Plivo adapter, and the service's own account (which, like the real
// registry, knows no Plivo: `get('plivo')` throws).
const { plivoAdapter, registry } = vi.hoisted(() => {
  const plivoAdapter = {
    name: 'plivo',
    capabilities: { cancelRinging: true, queuesOutboundDials: false, ringTimeoutSeconds: 45 },
    initiateCall: vi.fn(),
    getCallStatus: vi.fn().mockResolvedValue({ status: 'unknown' }),
    endCall: vi.fn().mockResolvedValue(undefined),
    cancelDialRequest: vi.fn().mockResolvedValue('canceled'),
    generateAnswerResponse: vi.fn().mockReturnValue('<Response/>'),
    verifyCarrierRequest: vi.fn().mockReturnValue(true),
  };
  return {
    plivoAdapter,
    registry: {
      get: vi.fn((provider: string) => { throw new Error(`Unknown telephony provider: ${provider}`); }),
      getForCredentialId: vi.fn(async (_p: string, _id: string | null, _purpose: string, _t: string) => plivoAdapter),
      recordCredentialRefused: vi.fn(async (_a: unknown, _reason: string, _at: unknown) => true),
    },
  };
});
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class {
    get(p: string) { return registry.get(p); }
    getForCredentialId(p: string, id: string | null, purpose: string, t: string) {
      return registry.getForCredentialId(p, id, purpose, t);
    }
    recordCredentialRefused(a: unknown, reason: string, at: unknown) { return registry.recordCredentialRefused(a, reason, at); }
  },
}));

vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackWebrtcCallInitiated: vi.fn(),
  trackWebrtcCallRejected: vi.fn(),
  trackWebrtcCallCompleted: vi.fn(),
}));

import { WebRtcBridgeManager, WebRtcCallError } from '../../../src/core/webrtc-bridge-manager.js';
import { classifyDialRefusal, dialWasSent } from '../../../src/core/bridge/dial-refusals.js';
import { normalizePlivoCallback, plivoCallEvent } from '../../../src/telephony/plivo/plivo.webhook.js';
import { readPlivoCallDetailRecord } from '../../../src/telephony/plivo/plivo.adapter.js';
import {
  CarrierAuthRejectedError, CarrierDialAbortedError, CarrierDialNotSentError, CarrierRateLimitedError,
} from '../../../src/telephony/carrier-errors.js';
import { config } from '../../../src/config/index.js';
import { setBridgeAnalysisHooks, resetBridgeAnalysisHooks } from '../../../src/seams/bridge-analysis-hooks.js';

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
const PLIVO = {
  tenantId: 'tenant-a',
  accountId: 'a1',
  callerId: '+14155550100',
  destinationPhone: '+14155550199',
  provider: 'plivo',
  telephonyCredentialId: 'cred-1',
  record: true,
  correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' },
};

/** A Plivo callback as the route would hand it to the bridge. */
function plivoEvent(kind: 'answer' | 'status', params: Record<string, string>) {
  const event = plivoCallEvent(normalizePlivoCallback(kind, params), CALL_ID);
  if (!event) throw new Error('no event');
  return event;
}

let lifecycle: any[] = [];
const hooks = { onCallFinalized: vi.fn().mockResolvedValue(undefined), onRecordingReady: vi.fn().mockResolvedValue(undefined) };

beforeEach(() => {
  vi.clearAllMocks();
  // Back to the original implementation: a test's unconsumed `…Once` must not leak into the next.
  registry.getForCredentialId.mockReset();
  lifecycle = [];
  resetBridgeAnalysisHooks();
  setBridgeAnalysisHooks(hooks);
  mockRepo.findById.mockResolvedValue(null);
  mockRepo.create.mockImplementation(async (i: any) => ({
    id: CALL_ID,
    tenant_id: i.tenant_id,
    account_id: i.account_id,
    caller_id: i.caller_id,
    destination_phone: i.destination_phone,
    provider: i.provider,
    status: 'initiating',
    provider_call_id: null,
    provider_request_id: null,
    telephony_credential_id: i.telephony_credential_id ?? null,
    campaign_id: i.campaign_id ?? null,
    agency_attempt_id: i.agency_attempt_id ?? null,
  }));
  plivoAdapter.initiateCall.mockResolvedValue({ providerCallId: '', providerRequestId: 'req-1' });
  plivoAdapter.cancelDialRequest.mockResolvedValue('canceled');
  plivoAdapter.getCallStatus.mockResolvedValue({ status: 'unknown' });
});

async function dial(mgr = new WebRtcBridgeManager(makeGuardHost() as any, null)) {
  mgr.onLifecycle((e) => lifecycle.push(e));
  await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
  return mgr;
}

describe('a Plivo dial places the leg on the call`s own credential', () => {
  it('pins the credential on the row and resolves it for `dial`, never the service`s own account', async () => {
    await dial();
    expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ provider: 'plivo', telephony_credential_id: 'cred-1' }));
    expect(registry.getForCredentialId).toHaveBeenCalledWith('plivo', 'cred-1', 'dial', 'tenant-a');
    expect(registry.get).not.toHaveBeenCalled();
    expect(plivoAdapter.initiateCall).toHaveBeenCalledTimes(1);
  });

  it('hands Plivo tokenized answer and status URLs on its own namespace, and no stream URL in the dial', async () => {
    const mgr = await dial();
    const req = plivoAdapter.initiateCall.mock.calls[0]![0];
    expect(req.webhookUrl).toMatch(new RegExp(`^https://server\\.test/api/v1/webhooks/plivo/webrtc-answer/${CALL_ID}\\?token=[0-9a-f-]{36}$`));
    expect(req.statusCallbackUrl).toMatch(new RegExp(`^https://server\\.test/api/v1/webhooks/plivo/webrtc-status/${CALL_ID}\\?token=[0-9a-f-]{36}$`));
    expect(req.mediaStreamUrl).toBeUndefined();
    // The stream URL is kept for the answer response, with the PROVIDER token (not the webhook one).
    const session = mgr.getSession(CALL_ID)!;
    expect(session.answerStreamUrl).toMatch(new RegExp(`^wss://server\\.test/api/v1/webrtc-call/${CALL_ID}/pstn-stream\\?token=[0-9a-f-]{36}$`));
    expect(session.answerStreamUrl!.split('token=')[1]).not.toBe(req.webhookUrl.split('token=')[1]);
    expect(session.recordingCallbackUrl).toMatch(/\/webhooks\/plivo\/webrtc-recording\/.+\?token=/);
  });

  it('keeps the dial`s request id on the session and persists it as provider_request_id', async () => {
    const mgr = await dial();
    expect(mgr.getSession(CALL_ID)!.providerRequestId).toBe('req-1');
    expect(mgr.getSession(CALL_ID)!.providerCallId).toBeNull();
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { provider_call_id: null, provider_request_id: 'req-1' });
  });

  it('a credential that cannot dial is a leg never placed: no carrier request, no `ended`, its own code', async () => {
    registry.getForCredentialId.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 could not be resolved: disabled'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true,
    }));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
    expect(err).toBeInstanceOf(WebRtcCallError);
    expect(err.code).toBe('telephony_credential_unavailable');
    expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
    expect(registry.get).not.toHaveBeenCalled();
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'failed', error_code: 'TELEPHONY_CREDENTIAL_UNAVAILABLE' }));
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a keyring fault (the credential fine, this server`s key missing) is a bridge failure, never the account: not `telephony_credential_unavailable`', async () => {
    const keyring = Object.assign(new Error('Telephony credential cred-1 could not be resolved: secret could not be opened'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true, keyringFault: true, credentialKind: 'unopenable',
    });
    registry.getForCredentialId.mockRejectedValueOnce(keyring);
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
    // The original error, as for any failure before the carrier: callers read it as `other`.
    expect(err).toBe(keyring);
    expect(classifyDialRefusal(err)).toEqual({ kind: 'other' });
    expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
    expect(mockRepo.update).not.toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ error_code: 'TELEPHONY_CREDENTIAL_UNAVAILABLE' }));
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a credential not active at the insert is refused with its own code: no row, no session, slots released', async () => {
    mockRepo.create.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 is not active'), {
      code: 'telephony_credential_not_active',
    }));
    const host = makeGuardHost();
    const mgr = new WebRtcBridgeManager(host as any, null);
    const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
    expect(err).toBeInstanceOf(WebRtcCallError);
    expect(err.code).toBe('telephony_credential_unavailable');
    expect(err.cause).toMatchObject({ code: 'telephony_credential_not_active' });
    expect(registry.getForCredentialId).not.toHaveBeenCalled();
    expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
    expect(mgr.getActiveCallIds()).toEqual([]);
    expect(mgr.heldLeases()).toEqual([]);
  });

  it('a Plivo dial with no credential never reaches the service`s account: unplaced', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    const err = await mgr.createBridgedCall({ ...PLIVO, telephonyCredentialId: null, browserSocket: fakeWs() as any }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/Unknown telephony provider: plivo/);
    expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
    expect(mgr.getActiveCallIds()).toEqual([]);
  });

  it.each([
    ['local calls-per-second gate', new CarrierRateLimitedError('plivo', 'local_gate', 5000), 'carrier_rate_limited', 'CARRIER_RATE_LIMITED'],
    ['carrier 429', new CarrierRateLimitedError('plivo', 'carrier', 0), 'carrier_rate_limited', 'CARRIER_RATE_LIMITED'],
    ['carrier 401', new CarrierAuthRejectedError('plivo', 401), 'carrier_auth_rejected', 'CARRIER_AUTH_REJECTED'],
    // The adapter's own pre-send refusals: never `telephony_init_failed` (an `ended` the
    // dialer charges to the contact as a carrier refusal), always a leg never placed.
    ['dial not sent for configuration', new CarrierDialNotSentError('plivo', 'configuration', 'PLIVO_WEBHOOK_BASE_URL is not set'), 'carrier_dial_not_sent', 'CARRIER_DIAL_NOT_SENT'],
    ['dial not sent for the API unreachable', new CarrierDialNotSentError('plivo', 'network', 'the carrier API could not be reached'), 'carrier_dial_not_sent', 'CARRIER_DIAL_NOT_SENT'],
    ['dial not sent for its number', new CarrierDialNotSentError('plivo', 'destination', "'to' is not a phone number"), 'carrier_dial_not_sent', 'CARRIER_DIAL_INVALID_NUMBER'],
  ])('a %s is a refusal before anything was placed: its own code, the adapter error as cause, no `ended`', async (_n, cause, code, errorCode) => {
    plivoAdapter.initiateCall.mockRejectedValueOnce(cause);
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
    expect(err).toBeInstanceOf(WebRtcCallError);
    expect(err.code).toBe(code);
    expect(err.cause).toBe(cause);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'failed', error_code: errorCode }));
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    // Only the carrier refusing the credential is a verdict on it; a rate limit says nothing.
    if (code === 'carrier_auth_rejected') {
      expect(registry.recordCredentialRefused).toHaveBeenCalledTimes(1);
      expect(registry.recordCredentialRefused).toHaveBeenCalledWith(
        plivoAdapter, 'The carrier refused the credential on a dial (HTTP 401)',
        { tenantId: 'tenant-a', accountId: 'a1', callId: CALL_ID },
      );
    } else {
      expect(registry.recordCredentialRefused).not.toHaveBeenCalled();
    }
  });

  it('no Plivo webhook base configured: a dial not sent (configuration), before the adapter is asked, no `ended`', async () => {
    const plivo = (config as any).telephony.plivo;
    const saved = plivo.webhookBaseUrl;
    plivo.webhookBaseUrl = '';
    try {
      const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
      mgr.onLifecycle((e) => lifecycle.push(e));
      const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
      expect(err).toBeInstanceOf(WebRtcCallError);
      expect(err.code).toBe('carrier_dial_not_sent');
      expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
      expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
      expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'failed', error_code: 'CARRIER_DIAL_NOT_SENT' }));
      expect(mgr.getActiveCallIds()).toEqual([]);
      expect(mgr.heldLeases()).toEqual([]);
    } finally {
      plivo.webhookBaseUrl = saved;
    }
  });

  it('a media worker places a Plivo dial with its slot in every URL Plivo gets: answer, status, recording and the stream', async () => {
    plivoAdapter.initiateCall.mockResolvedValueOnce({ providerCallId: '', providerRequestId: 'req-1' });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null, { carrierRouteHint: '1' });
    await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
    expect(plivoAdapter.initiateCall).toHaveBeenCalledTimes(1);
    const req = plivoAdapter.initiateCall.mock.calls[0]![0];
    expect(req.webhookUrl).toMatch(/\/webrtc-answer\/.+\?token=[0-9a-f-]{36}&w=1$/);
    expect(req.statusCallbackUrl).toMatch(/\/webrtc-status\/.+\?token=[0-9a-f-]{36}&w=1$/);
    const session = mgr.getSession(CALL_ID)!;
    expect(session.recordingCallbackUrl).toMatch(/\/webrtc-recording\/.+\?token=[0-9a-f-]{36}&w=1$/);
    expect(session.answerStreamUrl).toMatch(/\/pstn-stream\?token=[0-9a-f-]{36}&w=1$/);
  });
});

describe('a Plivo teardown reaches the carrier by the right id, and never an empty one', () => {
  it('before the answer: cancels the dial by its request id, sends no hangup', async () => {
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(registry.getForCredentialId).toHaveBeenCalledWith('plivo', 'cred-1', 'call_control', 'tenant-a');
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('before the answer, the request gone and the call named by its ring callback: hangs up by the call id', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
    expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1');
  });

  it('before the answer, the request gone and no call id yet: nothing more is sent until a callback names the call', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(logSpy.warn.mock.calls.some((c: any[]) => String(c[1]).includes('its next ring or answer callback names it'))).toBe(true);
    // The answer callback for that call finds nothing to bridge (the route answers with a
    // hangup), and the leg it names is hung up by that id, on the call's own credential.
    mockRepo.findById.mockResolvedValue(endedRow());
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo')).toBeNull();
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1'));
    expect(registry.getForCredentialId).toHaveBeenLastCalledWith('plivo', 'cred-1', 'call_control', 'tenant-a');
  });

  it('a second answer callback for a live call (Plivo fetching answer_url again, a new nonce) is idempotent: the same plan, one answer', async () => {
    // Plivo fetches answer_url once per answered call; a second fetch means the first reply did
    // not reach it (a timeout on its side), so it is given the same stream XML again rather than
    // a hangup that would cut a live customer off. The answer is anchored and announced once.
    // (A REPLAY of the same signed request, the same nonce, is refused at the route.)
    const mgr = await dial();
    const answer = plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1', RequestUUID: 'req-1' });
    const first = await mgr.answerCarrierCall(CALL_ID, answer, 'plivo');
    const answeredAt = mgr.getSession(CALL_ID)!.answeredAt;
    const second = await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(mgr.getSession(CALL_ID)!.answeredAt).toBe(answeredAt);
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(mockRepo.update).not.toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ ended_at: expect.anything() }));
  });

  it('after the answer: hangs up by Plivo`s call id from the answer callback, and cancels nothing', async () => {
    const mgr = await dial();
    const plan = await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    expect(plan).not.toBeNull();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1');
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
    // `answeredHangup: 'rest'`: finalized at once, no `ending` limbo.
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', outcome: 'agent_hangup' }));
  });

  it('after the answer, the call id from the stream`s start frame serves too', async () => {
    const mgr = await dial();
    const pstn = fakeWs();
    expect(mgr.attachPstnLeg(CALL_ID, pstn as any)).toBe(true);
    pstn.emit('message', JSON.stringify({
      event: 'start',
      start: { callId: 'uuid-from-stream', streamId: 's1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } },
    }));
    expect(mgr.getSession(CALL_ID)!.answeredAt).not.toBeNull();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-from-stream');
  });

  it('no call id and no request id: nothing is sent at all (an empty id would hang up every call on the account)', async () => {
    plivoAdapter.initiateCall.mockResolvedValueOnce({ providerCallId: '' });
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
  });

  it('a teardown that ran while the dial was in flight cancels by the request id once the dial returns', async () => {
    let release!: (v: unknown) => void;
    plivoAdapter.initiateCall.mockReturnValueOnce(new Promise((r) => { release = r; }));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    const placing = mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
    await vi.waitFor(() => expect(plivoAdapter.initiateCall).toHaveBeenCalled());
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    // Nothing to cancel yet: the dial has not said its request id.
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
    release({ providerCallId: '', providerRequestId: 'req-race' });
    await placing;
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-race');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
  });

  it('a teardown while the dial still waits to be sent aborts it: the adapter sends nothing, the call settles once', async () => {
    // The adapter as Plivo's behaves at its calls-per-second gate: it waits, and gives up
    // without sending when the request's signal is aborted.
    let seen: AbortSignal | undefined;
    plivoAdapter.initiateCall.mockImplementationOnce((req: { signal?: AbortSignal }) => new Promise((_, reject) => {
      seen = req.signal;
      req.signal!.addEventListener('abort', () => reject(new CarrierDialAbortedError('plivo')));
    }));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const placing = mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
    await vi.waitFor(() => expect(plivoAdapter.initiateCall).toHaveBeenCalled());
    expect(seen?.aborted).toBe(false);
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(seen?.aborted).toBe(true);
    // The dial resolves as for a teardown just before it: no error, nothing to hang up, and
    // no carrier handle on the record, so a caller does not take it for a placed call.
    const record = await placing;
    expect(record).toMatchObject({ id: CALL_ID, provider_call_id: null });
    expect(dialWasSent(record)).toBe(false);
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    expect(mgr.getActiveCallIds()).toEqual([]);
  });

  it('a dial that is placed is not aborted afterwards: a later teardown hangs it up as before', async () => {
    let seen: AbortSignal | undefined;
    plivoAdapter.initiateCall.mockImplementationOnce(async (req: { signal?: AbortSignal }) => {
      seen = req.signal;
      return { providerCallId: '', providerRequestId: 'req-1' };
    });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const record = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
    // The record names the leg the dial placed.
    expect(record).toMatchObject({ id: CALL_ID, provider_call_id: null, provider_request_id: 'req-1' });
    expect(dialWasSent(record)).toBe(true);
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(seen?.aborted).toBe(false);
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
  });
});

/** The call's row once it has ended here: what a callback with no live session reads. */
function endedRow(over: Record<string, unknown> = {}) {
  return {
    id: CALL_ID, tenant_id: 'tenant-a', account_id: 'a1', provider: 'plivo', status: 'canceled',
    telephony_credential_id: 'cred-1', provider_call_id: null, provider_request_id: 'req-1', recording_url: null,
    ...over,
  };
}

/** Let background work (the stray-leg hangup runs off the callback's path) finish. */
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('a leg the carrier is still connecting for a call that has ended here is hung up by the id its callback names', () => {
  it('the agent dismissed after the request left the queue (cancel 404, no call id): the late ring hangs it up, once', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    mockRepo.findById.mockResolvedValue(endedRow());

    const ring = plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' });
    await mgr.handleCarrierStatus(CALL_ID, ring, 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1'));
    expect(registry.getForCredentialId).toHaveBeenLastCalledWith('plivo', 'cred-1', 'call_control', 'tenant-a');
    // A retried ring, and then the answer, send nothing more.
    await mgr.handleCarrierStatus(CALL_ID, ring, 'plivo');
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo')).toBeNull();
    await settle();
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
    // Nothing on the row is resurrected by the progress event.
    expect(mockRepo.update).not.toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'ringing' }));
  });

  it('a ring that arrives while the cancel is still out: one hangup by the call id, not two', async () => {
    let answerCancel!: (v: 'not_found') => void;
    plivoAdapter.cancelDialRequest.mockImplementationOnce(() => new Promise((r) => { answerCancel = r; }));
    const mgr = await dial();
    const ending = mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    await vi.waitFor(() => expect(plivoAdapter.cancelDialRequest).toHaveBeenCalled());
    // The session is tearing down: the ring is ignored for the call, but its leg is hung up.
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1'));
    answerCancel('not_found');
    await ending;
    await settle();
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
  });

  it('never after the carrier reported the call`s terminal, and never with an empty id', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue(endedRow());
    // A ring with no CallUUID names nothing to hang up.
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', RequestUUID: 'req-1' }), 'plivo');
    await settle();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    // The carrier's terminal, then a stale ring delivered after it: nothing is sent.
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'no-answer', CallUUID: 'uuid-1', HangupCauseName: 'No Answer' }), 'plivo');
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await settle();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
  });

  it('a call we cancelled whose terminal says it was answered is reported at WARN with its attempt; one rung out is not', async () => {
    const said = (msg: string) => logSpy.warn.mock.calls.filter((c: any[]) => String(c[1]).includes(msg));
    const MSG = 'Carrier says a call we cancelled before the answer was answered';
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'canceled');
    mockRepo.findById.mockResolvedValue(endedRow({ outcome: 'canceled', answered_at: null, agency_attempt_id: 'att-1' }));
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'no-answer', CallUUID: 'uuid-1', HangupCauseName: 'No Answer' }), 'plivo');
    expect(said(MSG)).toEqual([]);
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '3' }), 'plivo');
    expect(said(MSG)).toHaveLength(1);
    expect(said(MSG)[0]![0]).toMatchObject({ callId: CALL_ID, provider: 'plivo', agencyAttemptId: 'att-1' });
    // Another outcome (an answered call ended by us) is not that.
    mockRepo.findById.mockResolvedValue(endedRow({ outcome: 'ended_by_user', answered_at: new Date(), agency_attempt_id: 'att-1' }));
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '3' }), 'plivo');
    expect(said(MSG)).toHaveLength(1);
  });

  it('a call whose credential cannot be resolved for call control: nothing is sent, said at ERROR', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue(endedRow());
    registry.getForCredentialId.mockRejectedValueOnce(new Error('credential unavailable'));
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1' }), 'plivo');
    await settle();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(logSpy.error.mock.calls.some((c: any[]) => String(c[1]).includes('may reach the customer'))).toBe(true);
  });

  it('a credential not resolvable for one callback claims nothing: the next callback, once it resolves, hangs the leg up', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue(endedRow());
    registry.getForCredentialId.mockRejectedValueOnce(new Error('credential unavailable'));
    const ring = plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' });
    await mgr.handleCarrierStatus(CALL_ID, ring, 'plivo');
    await settle();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    await mgr.handleCarrierStatus(CALL_ID, ring, 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1'));
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
  });

  it('a stray-leg hangup that fails is given back: the next callback hangs the leg up again', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue(endedRow());
    plivoAdapter.endCall.mockRejectedValueOnce(new Error('Plivo hangup error 503: upstream'));
    const ring = plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' });
    await mgr.handleCarrierStatus(CALL_ID, ring, 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1));
    await settle();
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo')).toBeNull();
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledTimes(2));
  });

  it('a failed hangup is not given back over the carrier`s terminal that arrived meanwhile', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue(endedRow());
    let failHangup!: (e: Error) => void;
    plivoAdapter.endCall.mockImplementationOnce(() => new Promise((_, reject) => { failHangup = reject; }));
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1));
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'no-answer', CallUUID: 'uuid-1', HangupCauseName: 'No Answer' }), 'plivo');
    failHangup(new Error('Plivo hangup error 503: upstream'));
    await settle();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await settle();
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
  });

  it('a carrier with no hangup API (VoiceLink, `close_media`): a late progress event sends nothing, as before', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mockRepo.findById.mockResolvedValue(endedRow({ provider: 'voicelink', telephony_credential_id: null }));
    for (const eventType of ['ringing', 'answer'] as const) {
      await mgr.handleCarrierStatus(CALL_ID, {
        providerCallId: 'vl-1', callId: CALL_ID, provider: 'voicelink', eventType, timestamp: new Date(), metadata: {},
      } as any, 'voicelink');
    }
    await settle();
    expect(registry.get).not.toHaveBeenCalled();
    expect(registry.getForCredentialId).not.toHaveBeenCalled();
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
  });
});

describe('a cancel that fails is not the end of the teardown', () => {
  it.each([
    ['a 5xx', new Error('Plivo cancel request error 503: upstream')],
    ['a network error', Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') })],
    ['a timeout', Object.assign(new Error('Plivo cancel request timed out'), { name: 'CarrierRequestTimeoutError' })],
  ])('%s with the call already named: hangs up by the call id', async (_n, failure) => {
    plivoAdapter.cancelDialRequest.mockRejectedValueOnce(failure);
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
    expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1');
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('cancel 404, call named, hangup 503: the late answer callback for that leg hangs it up again by REST', async () => {
    plivoAdapter.cancelDialRequest.mockResolvedValueOnce('not_found');
    plivoAdapter.endCall.mockRejectedValueOnce(new Error('Plivo hangup error 503: upstream'));
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(1);
    mockRepo.findById.mockResolvedValue(endedRow());
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo')).toBeNull();
    await settle();
    expect(plivoAdapter.endCall).toHaveBeenCalledTimes(2);
  });

  it('a failed cancel with no call id yet: the late ring hangs it up', async () => {
    plivoAdapter.cancelDialRequest.mockRejectedValueOnce(new Error('Plivo cancel request error 500: boom'));
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    mockRepo.findById.mockResolvedValue(endedRow());
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1' }), 'plivo');
    await vi.waitFor(() => expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1'));
  });
});

describe('Plivo callbacks drive the call', () => {
  it('ringing, then the answer: status written, the answer anchored once, the carrier id learnt', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', RequestUUID: 'req-1' }), 'plivo');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { status: 'ringing' });
    const plan = await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { provider_call_id: 'uuid-1' });
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'in_progress' }));
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    const session = mgr.getSession(CALL_ID)!;
    expect(plan).toEqual({
      streamUrl: session.answerStreamUrl,
      enableRecording: true,
      recordingCallbackUrl: session.recordingCallbackUrl,
      maxDurationSeconds: 600,
    });
  });

  it('an answer for a call that is not this carrier`s, or unknown, gets no plan', async () => {
    const mgr = await dial();
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'u' }), 'voicelink')).toBeNull();
    expect(await mgr.answerCarrierCall('7b1f7d4e-0c1a-4a55-9a3e-2f1d6c0b9e12', plivoEvent('answer', { CallStatus: 'in-progress' }), 'plivo')).toBeNull();
    expect(mgr.getSession(CALL_ID)!.answeredAt).toBeNull();
  });

  it.each([
    [{ CallStatus: 'no-answer', HangupCauseName: 'No Answer' }, 'no_answer', 'no_answer'],
    [{ CallStatus: 'timeout' }, 'no_answer', 'no_answer'],
    [{ CallStatus: 'busy', HangupCauseName: 'Busy Line' }, 'busy', 'busy'],
    [{ CallStatus: 'cancel', HangupCauseName: 'Canceled' }, 'canceled', 'canceled'],
    [{ CallStatus: 'failed', HangupCauseName: 'Network Error' }, 'failed', 'failed|network error'],
  ])('an unanswered terminal %j settles %s', async (params, status, outcome) => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { ...params, CallUUID: 'uuid-1' }), 'plivo');
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status, answered: false });
    expect(ended[0].outcome).toContain(outcome);
    // The carrier's own terminal needs no hangup from us.
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
  });

  it('a completed terminal after the answer settles completed / remote_hangup', async () => {
    const mgr = await dial();
    await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo');
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '42', HangupCauseName: 'Normal Hangup' }), 'plivo');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'remote_hangup', answered: true });
  });

  it('a status event from another carrier`s route is ignored', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'busy' }), 'voicelink');
    expect(mgr.getSession(CALL_ID)).toBeDefined();
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
  });
});

describe('Plivo recordings', () => {
  it('a recording callback after the call ended persists recording_url and fires recording-ready', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', recording_requested: true, recording_url: null, provider_call_id: 'uuid-1' });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await mgr.handleCarrierRecording(CALL_ID, 'plivo', { recordingUrl: 'https://media.plivo.com/v1/Account/MA1/Recording/r1.mp3', carrierCallId: 'uuid-1' });
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { recording_url: 'https://media.plivo.com/v1/Account/MA1/Recording/r1.mp3' });
    expect(hooks.onRecordingReady).toHaveBeenCalledWith(CALL_ID);
  });

  it('a recording already on the row is kept, and a row of another carrier is left alone', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', recording_url: 'https://media.plivo.com/x.mp3', provider_call_id: 'uuid-1' });
    await mgr.handleCarrierRecording(CALL_ID, 'plivo', { recordingUrl: 'https://media.plivo.com/y.mp3', carrierCallId: 'uuid-1' });
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'voicelink', recording_url: null, provider_call_id: null });
    await mgr.handleCarrierRecording(CALL_ID, 'plivo', { recordingUrl: 'https://media.plivo.com/y.mp3' });
    expect(mockRepo.update).not.toHaveBeenCalled();
    expect(hooks.onRecordingReady).not.toHaveBeenCalled();
  });

  it('a recording callback on a live call is kept for the terminal write', async () => {
    const mgr = await dial();
    await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo');
    await mgr.handleCarrierRecording(CALL_ID, 'plivo', { recordingUrl: 'https://media.plivo.com/r.mp3' });
    expect(mockRepo.findById).not.toHaveBeenCalled();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '9' }), 'plivo');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', recording_url: 'https://media.plivo.com/r.mp3' }));
  });
});

describe('carrierCallbackAdapter — what a Plivo callback is checked against', () => {
  it('a live call: its own credential, for call_control', async () => {
    const mgr = await dial();
    registry.getForCredentialId.mockClear();
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBe(plivoAdapter);
    expect(registry.getForCredentialId).toHaveBeenCalledWith('plivo', 'cred-1', 'call_control', 'tenant-a');
  });

  it('a call that ended: read off its row', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', tenant_id: 'tenant-b', telephony_credential_id: 'cred-9' });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBe(plivoAdapter);
    expect(registry.getForCredentialId).toHaveBeenCalledWith('plivo', 'cred-9', 'call_control', 'tenant-b');
  });

  it('unknown, another carrier`s, or a credential that does not resolve: null', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBeNull();
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'voicelink', tenant_id: 't', telephony_credential_id: null });
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBeNull();
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', tenant_id: 't', telephony_credential_id: 'cred-1' });
    registry.getForCredentialId.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 could not be resolved: revoked'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true,
    }));
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBeNull();
  });

  it('a call pinned to no credential on Plivo (no service account): null, whatever the registry throws', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', tenant_id: 't', telephony_credential_id: null });
    registry.getForCredentialId.mockRejectedValueOnce(new Error('Unknown telephony provider: plivo'));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).toBeNull();
  });

  // A read that failed says nothing about the callback: it throws, and the route answers 503 (retried), not 403.
  it('the call row, or its credential, could not be read: throws', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    const down = new Error('connection terminated');
    mockRepo.findById.mockRejectedValueOnce(down);
    await expect(mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).rejects.toBe(down);
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', tenant_id: 't', telephony_credential_id: 'cred-1' });
    registry.getForCredentialId.mockRejectedValueOnce(down);
    await expect(mgr.carrierCallbackAdapter(CALL_ID, 'plivo')).rejects.toBe(down);
  });
});

describe('inboundCallbackAdapter — what an inbound callback is checked against', () => {
  it('a credential that cannot serve: null (refused); one that could not be read: throws (a fault)', async () => {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    registry.getForCredentialId.mockClear();
    expect(await mgr.inboundCallbackAdapter('cred-1', 'tenant-a', 'plivo')).toBe(plivoAdapter);
    expect(registry.getForCredentialId).toHaveBeenCalledWith('plivo', 'cred-1', 'call_control', 'tenant-a');
    registry.getForCredentialId.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 could not be resolved: shredded'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true,
    }));
    expect(await mgr.inboundCallbackAdapter('cred-1', 'tenant-a', 'plivo')).toBeNull();
    const down = new Error('connection terminated');
    registry.getForCredentialId.mockRejectedValueOnce(down);
    await expect(mgr.inboundCallbackAdapter('cred-1', 'tenant-a', 'plivo')).rejects.toBe(down);
    const keyring = Object.assign(new Error('secret could not be opened'), { credentialUnavailable: true, keyringFault: true });
    registry.getForCredentialId.mockRejectedValueOnce(keyring);
    await expect(mgr.inboundCallbackAdapter('cred-1', 'tenant-a', 'plivo')).rejects.toBe(keyring);
  });
});

// ---------------------------------------------------------------------------
// The ring deadline: Plivo's own ring timeout (45 s here) plus a 30 s margin. A call whose
// answer and terminal callbacks both went missing is not held to its max duration (600 s).
// ---------------------------------------------------------------------------
describe('a Plivo call whose callbacks never arrive is ended soon after Plivo`s own ring timeout', () => {
  const terminalWrites = () => mockRepo.update.mock.calls.filter((c: any[]) => c[1]?.ended_at !== undefined);

  async function withFakeTimers(body: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  }

  it('no callback at all: held until 45 + 30 s, then ended `no_answer`, its dial cancelled by request id', async () => {
    await withFakeTimers(async () => {
      const host = makeGuardHost();
      const mgr = new WebRtcBridgeManager(host as any, null);
      mgr.onLifecycle((e) => lifecycle.push(e));
      await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any });
      await vi.advanceTimersByTimeAsync(74_000);
      expect(mgr.getSession(CALL_ID)).toBeDefined();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_passed' })]]);
      // No call id was ever named, so there is nothing to ask the carrier about: cancelled by the request id.
      expect(plivoAdapter.getCallStatus).not.toHaveBeenCalled();
      expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
      expect(host.concurrencyGuard.release).toHaveBeenCalledTimes(1);
      expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    });
  });

  it('named by its ring, the carrier says it ended (no-answer): settled as it ended, nothing sent', async () => {
    await withFakeTimers(async () => {
      plivoAdapter.getCallStatus.mockResolvedValue({ status: 'no-answer' });
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
      await vi.advanceTimersByTimeAsync(76_000);
      expect(plivoAdapter.getCallStatus).toHaveBeenCalledWith('uuid-1');
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_carrier_ended' })]]);
      expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
      expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['BUSY', 'busy'],
    ['NO_ANSWER', 'no_answer'],
    ['CANCEL', 'no_answer'],
    ['FAILED', 'failed'],
    // Plivo's lifecycle classifies no states of its own: its `completed` still reads `no_answer`
    // through the bridge's table (docs/twilio.md §5 Q12).
    ['COMPLETED', 'no_answer'],
  ])('the CDR`s call_state %s, as the adapter reads it, settles the call `%s` as it ended, nothing sent', async (state, want) => {
    await withFakeTimers(async () => {
      // The adapter's own reading of Plivo's CDR (`GET Call/{uuid}/`), so its vocabulary is
      // pinned to the ring deadline's.
      plivoAdapter.getCallStatus.mockResolvedValue(readPlivoCallDetailRecord(200, JSON.stringify({
        call_uuid: 'uuid-1', call_state: state, answer_time: null, end_time: '2026-11-07 10:00:45+05:30', hangup_cause_name: 'x', hangup_cause_code: 3000,
      })));
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
      await vi.advanceTimersByTimeAsync(76_000);
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: want, outcome: 'ring_deadline_carrier_ended' })]]);
      expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
      expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    });
  });

  it('no CDR yet (the CDR endpoint`s 404: still live) is not ended: ended `no_answer` and hung up by the call id', async () => {
    await withFakeTimers(async () => {
      plivoAdapter.getCallStatus.mockResolvedValue(readPlivoCallDetailRecord(404, '{"error":"call not found"}'));
      plivoAdapter.cancelDialRequest.mockResolvedValue('not_found');
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
      await vi.advanceTimersByTimeAsync(76_000);
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_passed' })]]);
      expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1');
    });
  });

  it('the carrier says it is live (answered, its answer callback lost): ended and hung up by the call id', async () => {
    await withFakeTimers(async () => {
      plivoAdapter.getCallStatus.mockResolvedValue({ status: 'in-progress' });
      plivoAdapter.cancelDialRequest.mockResolvedValue('not_found');
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'ringing', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo');
      await vi.advanceTimersByTimeAsync(76_000);
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_passed' })]]);
      expect(plivoAdapter.endCall).toHaveBeenCalledWith('uuid-1');
    });
  });

  it('an answered call is not touched by it', async () => {
    await withFakeTimers(async () => {
      const mgr = await dial();
      expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1', RequestUUID: 'req-1' }), 'plivo')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(mgr.getSession(CALL_ID)).toBeDefined();
      expect(plivoAdapter.getCallStatus).not.toHaveBeenCalled();
      expect(terminalWrites()).toEqual([]);
    });
  });

  it('a terminal callback that arrives first settles the call; the deadline then does nothing', async () => {
    await withFakeTimers(async () => {
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', { CallStatus: 'busy', CallUUID: 'uuid-1', HangupCauseName: 'Busy Line' }), 'plivo');
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(terminalWrites()).toHaveLength(1);
      expect(plivoAdapter.getCallStatus).not.toHaveBeenCalled();
    });
  });
});

describe('the carrier account\'s own concurrency cap (CR13)', () => {
  /** A host with the production entry point and the composite release, as `TelephonyGuardHost` has. */
  function capHost(admission: { result: string; providerScoped: boolean; newlyAcquired?: boolean }) {
    return {
      ...makeGuardHost(),
      tryAcquireTelephonyConcurrency: vi.fn().mockResolvedValue(admission),
      providerConcurrencyGuard: {
        releaseAll: vi.fn().mockResolvedValue({ status: 'released', scopes: 4 }),
        release: vi.fn().mockResolvedValue(undefined),
      },
    };
  }

  it('admits the dial on the credential it dials on, and the lease names it', async () => {
    const host = capHost({ result: 'acquired', providerScoped: true, newlyAcquired: true });
    const mgr = await dial(new WebRtcBridgeManager(host as any, null));
    expect(host.tryAcquireTelephonyConcurrency).toHaveBeenCalledWith(expect.any(String), 'tenant-a', 'a1', 'plivo', expect.any(Number), 'cred-1');
    expect(mgr.heldLeases()).toEqual([expect.objectContaining({ callId: CALL_ID, provider: 'plivo', credentialId: 'cred-1' })]);
  });

  it('a slot released before the call is placed hands the credential\'s slot back too', async () => {
    mockRepo.create.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 is not active'), {
      code: 'telephony_credential_not_active',
    }));
    const host = capHost({ result: 'acquired', providerScoped: true, newlyAcquired: true });
    await new WebRtcBridgeManager(host as any, null).createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch(() => undefined);
    expect(host.providerConcurrencyGuard.releaseAll).toHaveBeenCalledWith(expect.any(String), 'tenant-a', 'a1', 'plivo', 'cred-1');
  });

  it('the cap full: refused carrier_account_concurrency_limit (429) with nothing written, placed or held', async () => {
    const host = capHost({ result: 'credential_full', providerScoped: true });
    const mgr = new WebRtcBridgeManager(host as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    const err = await mgr.createBridgedCall({ ...PLIVO, browserSocket: fakeWs() as any }).catch((e) => e);
    expect(err).toBeInstanceOf(WebRtcCallError);
    expect(err).toMatchObject({ code: 'carrier_account_concurrency_limit', statusCode: 429 });
    expect(classifyDialRefusal(err)).toEqual({ kind: 'capacity' });
    expect(mockRepo.create).not.toHaveBeenCalled();
    expect(plivoAdapter.initiateCall).not.toHaveBeenCalled();
    expect(lifecycle).toHaveLength(0);
    expect(mgr.heldLeases()).toEqual([]);
  });
});

describe('Plivo answering-machine detection (docs/predictive.md stage 8, PR44, PR45)', () => {
  async function dialAsking(machineDetection: boolean) {
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    mgr.onLifecycle((e) => lifecycle.push(e));
    await mgr.createBridgedCall({ ...PLIVO, machineDetection, browserSocket: fakeWs() as any });
    return mgr;
  }
  const machineAnswer = () => plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1', RequestUUID: 'req-1', Machine: 'true' });

  it('a machine verdict at the answer of a call that asked: a hangup answer, outcome `machine`, never answered', async () => {
    const mgr = await dialAsking(true);
    expect(await mgr.answerCarrierCall(CALL_ID, machineAnswer(), 'plivo')).toBeNull();
    expect(lifecycle.filter((e) => e.phase === 'answered')).toEqual([]);
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'machine', answered: false });
    // The carrier still holds the line at the answer: it is hung up by our side too (never
    // answered here, so by the dial's request id, as before any answer).
    expect(plivoAdapter.cancelDialRequest).toHaveBeenCalledWith('req-1');
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a machine verdict on a call that did not ask is ignored: an ordinary answer', async () => {
    const mgr = await dialAsking(false);
    const plan = await mgr.answerCarrierCall(CALL_ID, machineAnswer(), 'plivo');
    expect(plan).not.toBeNull();
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toEqual([]);
    expect(mgr.getSession(CALL_ID)!.answeredAt).not.toBeNull();
  });

  it('a machine verdict on the terminal before any answer: the machine end, the carrier not hung up again', async () => {
    const mgr = await dialAsking(true);
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', {
      CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '0', HangupCauseName: 'Normal Hangup', Machine: 'true',
    }), 'plivo');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'machine', answered: false });
    expect(lifecycle.filter((e) => e.phase === 'answered')).toEqual([]);
    expect(plivoAdapter.endCall).not.toHaveBeenCalled();
    expect(plivoAdapter.cancelDialRequest).not.toHaveBeenCalled();
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a machine verdict on the terminal after the answer: still a conversation', async () => {
    const mgr = await dialAsking(true);
    expect(await mgr.answerCarrierCall(CALL_ID, plivoEvent('answer', { CallStatus: 'in-progress', CallUUID: 'uuid-1' }), 'plivo')).not.toBeNull();
    await mgr.handleCarrierStatus(CALL_ID, plivoEvent('status', {
      CallStatus: 'completed', CallUUID: 'uuid-1', Duration: '42', HangupCauseName: 'Normal Hangup', Machine: 'true',
    }), 'plivo');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'remote_hangup', answered: true });
  });
});
