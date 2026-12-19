import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// A Twilio call through the bridge (docs/twilio.md §2.3–2.8), on the REAL Twilio carrier module
// (`twilio.media.ts`) and callback reader (`twilio.webhook.ts`), with a stub adapter on the
// tenant's credential or on the service's own account (TW3):
//
//  - the dial resolves the call's pinned credential for `dial`; a call with none is placed on
//    the service's account, and only while that account is configured;
//  - the stream URL goes in our answer TwiML, not the dial, with its token in the PATH (Twilio
//    drops a `<Stream url>`'s query, TW8); every callback URL is on the Twilio namespace with
//    the webhook token in its query;
//  - Twilio names the call (its Call SID) in the dial's answer, so a teardown before the answer
//    hangs it up by that id (TW10: `endCall` ends a ringing call too), never by an empty id;
//  - ring, answer and terminal callbacks drive the call; a recording callback after the call
//    ended is persisted, one on a live call is kept for the terminal write;
//  - the ring deadline: Twilio's `Timeout` (45 s here) plus 30 s, then Twilio is asked for the
//    call's state in its own vocabulary (the real adapter's reading).
//
// Mock harness mirrors webrtc-bridge-plivo.test.ts (project convention: no shared test utilities).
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
      twilio: {
        webhookBaseUrl: 'https://server.test/api/v1/webhooks/twilio',
        accountSid: `AC${'5a'.repeat(16)}`,
        authToken: '5e'.repeat(16),
      },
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

// One stub adapter stands for the tenant's account (`getForCredentialId`) and the service's own
// (`get('twilio')`): which one the bridge asked is what the tests read. Twilio has no dial
// request to cancel: no `cancelDialRequest`.
const { twilioAdapter, registry } = vi.hoisted(() => {
  const twilioAdapter = {
    name: 'twilio',
    capabilities: { cancelRinging: true, ringTimeoutSeconds: 45, recordsOnDemand: true },
    initiateCall: vi.fn(),
    getCallStatus: vi.fn().mockResolvedValue({ status: 'unknown' }),
    getRecordingUrl: vi.fn().mockResolvedValue(null),
    endCall: vi.fn().mockResolvedValue(undefined),
    generateAnswerResponse: vi.fn().mockReturnValue('<Response/>'),
    verifyCarrierRequest: vi.fn().mockReturnValue(true),
  };
  return {
    twilioAdapter,
    registry: {
      get: vi.fn((_provider: string) => twilioAdapter),
      // As the real registry: no credential is the service's own account (`get`).
      getForCredentialId: vi.fn(async (_p: string, _id: string | null, _purpose: string, _t: string): Promise<unknown> => twilioAdapter),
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
import { normalizeTwilioCallback, twilioCallEvent } from '../../../src/telephony/twilio/twilio.webhook.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter } from '../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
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
const ACCOUNT_SID = `AC${'a1'.repeat(16)}`;
const CALL_SID = `CA${'d4'.repeat(16)}`;
const RECORDING_URL = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Recordings/RE${'b2'.repeat(16)}.mp3`;
const TWILIO = {
  tenantId: 'tenant-a',
  accountId: 'a1',
  callerId: '+14155550100',
  destinationPhone: '+14155550199',
  provider: 'twilio',
  telephonyCredentialId: 'cred-1' as string | null,
  record: true,
  correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' },
};
const SERVICE = { ...TWILIO, telephonyCredentialId: null };

/** A Twilio callback as the route hands it to the bridge. */
function twilioEvent(kind: 'answer' | 'status', params: Record<string, string>) {
  const event = twilioCallEvent(normalizeTwilioCallback(kind, { AccountSid: ACCOUNT_SID, ...params }), CALL_ID);
  if (!event) throw new Error('no event');
  return event;
}
const ANSWER = () => twilioEvent('answer', { CallSid: CALL_SID, CallStatus: 'in-progress' });

let lifecycle: any[] = [];
const hooks = { onCallFinalized: vi.fn().mockResolvedValue(undefined), onRecordingReady: vi.fn().mockResolvedValue(undefined) };
const twilioConfig = (config as any).telephony.twilio as { webhookBaseUrl: string; accountSid: string; authToken: string };

beforeEach(() => {
  vi.clearAllMocks();
  registry.getForCredentialId.mockReset();
  registry.getForCredentialId.mockImplementation(async (p: string, id: string | null) => (id ? twilioAdapter : registry.get(p)));
  registry.get.mockReset();
  registry.get.mockImplementation(() => twilioAdapter);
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
  // Twilio's dial answers with the Call SID; there is no request id.
  twilioAdapter.initiateCall.mockResolvedValue({ providerCallId: CALL_SID });
  twilioAdapter.getCallStatus.mockResolvedValue({ status: 'unknown' });
  twilioAdapter.getRecordingUrl.mockReset().mockResolvedValue(null);
  mockRepo.update.mockReset().mockResolvedValue(null);
});

async function dial(mgr = new WebRtcBridgeManager(makeGuardHost() as any, null), params: typeof TWILIO = TWILIO) {
  mgr.onLifecycle((e) => lifecycle.push(e));
  await mgr.createBridgedCall({ ...params, browserSocket: fakeWs() as any });
  return mgr;
}

describe('a Twilio dial is placed on the call`s own account, with the URLs Twilio can keep', () => {
  it('a tenant`s call: its pinned credential resolved for `dial`, never the service`s account', async () => {
    await dial();
    expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ provider: 'twilio', telephony_credential_id: 'cred-1' }));
    expect(registry.getForCredentialId).toHaveBeenCalledWith('twilio', 'cred-1', 'dial', 'tenant-a');
    expect(registry.get).not.toHaveBeenCalled();
    expect(twilioAdapter.initiateCall).toHaveBeenCalledTimes(1);
  });

  it('the answer, status and recording URLs keep the webhook token in the query; the stream URL has its token in the path and no query', async () => {
    const mgr = await dial();
    const req = twilioAdapter.initiateCall.mock.calls[0]![0];
    expect(req.webhookUrl).toMatch(new RegExp(`^https://server\\.test/api/v1/webhooks/twilio/webrtc-answer/${CALL_ID}\\?token=[0-9a-f-]{36}$`));
    expect(req.statusCallbackUrl).toMatch(new RegExp(`^https://server\\.test/api/v1/webhooks/twilio/webrtc-status/${CALL_ID}\\?token=[0-9a-f-]{36}$`));
    expect(req.mediaStreamUrl).toBeUndefined();
    const session = mgr.getSession(CALL_ID)!;
    expect(session.answerStreamUrl).toMatch(new RegExp(`^wss://server\\.test/api/v1/webrtc-call/${CALL_ID}/pstn-stream/[0-9a-f-]{36}$`));
    expect(session.answerStreamUrl).not.toContain('?');
    // The provider token, not the webhook one.
    expect(session.answerStreamUrl!.split('/').pop()).not.toBe(req.webhookUrl.split('token=')[1]);
    expect(session.recordingCallbackUrl).toMatch(new RegExp(`^https://server\\.test/api/v1/webhooks/twilio/webrtc-recording/${CALL_ID}\\?token=[0-9a-f-]{36}$`));
  });

  it('a media worker`s slot: `&w=` on every callback, a last path segment on the stream', async () => {
    const mgr = await dial(new WebRtcBridgeManager(makeGuardHost() as any, null, { carrierRouteHint: '1' }));
    const req = twilioAdapter.initiateCall.mock.calls[0]![0];
    expect(req.webhookUrl).toMatch(/\/webrtc-answer\/.+\?token=[0-9a-f-]{36}&w=1$/);
    expect(req.statusCallbackUrl).toMatch(/\/webrtc-status\/.+\?token=[0-9a-f-]{36}&w=1$/);
    const session = mgr.getSession(CALL_ID)!;
    expect(session.recordingCallbackUrl).toMatch(/\/webrtc-recording\/.+\?token=[0-9a-f-]{36}&w=1$/);
    expect(session.answerStreamUrl).toMatch(/\/pstn-stream\/[0-9a-f-]{36}\/1$/);
  });

  it('keeps the dial`s Call SID on the session and persists it; there is no request id', async () => {
    const mgr = await dial();
    expect(mgr.getSession(CALL_ID)!.providerCallId).toBe(CALL_SID);
    expect(mgr.getSession(CALL_ID)!.providerRequestId).toBeNull();
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { provider_call_id: CALL_SID });
  });

  it('a call with no credential is placed on the service`s own account (TW3)', async () => {
    await dial(undefined, SERVICE);
    expect(registry.get).toHaveBeenCalledWith('twilio');
    expect(registry.getForCredentialId).not.toHaveBeenCalled();
    expect(twilioAdapter.initiateCall).toHaveBeenCalledTimes(1);
    expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ provider: 'twilio' }));
    expect(mockRepo.create.mock.calls[0]![0].telephony_credential_id ?? null).toBeNull();
  });

  it('the service`s account not configured: a dial not sent (configuration), the service adapter never asked, no `ended`', async () => {
    const saved = twilioConfig.authToken;
    twilioConfig.authToken = '';
    try {
      const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
      mgr.onLifecycle((e) => lifecycle.push(e));
      const err = await mgr.createBridgedCall({ ...SERVICE, browserSocket: fakeWs() as any }).catch((e) => e);
      expect(err).toBeInstanceOf(WebRtcCallError);
      expect(err.code).toBe('carrier_dial_not_sent');
      expect(registry.get).not.toHaveBeenCalled();
      expect(twilioAdapter.initiateCall).not.toHaveBeenCalled();
      expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
      expect(mgr.heldLeases()).toEqual([]);
    } finally {
      twilioConfig.authToken = saved;
    }
  });

  it('the service`s account unconfigured does not stop a tenant`s call', async () => {
    const saved = twilioConfig.accountSid;
    twilioConfig.accountSid = '';
    try {
      await dial();
      expect(twilioAdapter.initiateCall).toHaveBeenCalledTimes(1);
    } finally {
      twilioConfig.accountSid = saved;
    }
  });

  it('no Twilio webhook base: a dial not sent (configuration), before any adapter is asked', async () => {
    const saved = twilioConfig.webhookBaseUrl;
    twilioConfig.webhookBaseUrl = '';
    try {
      const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
      const err = await mgr.createBridgedCall({ ...TWILIO, browserSocket: fakeWs() as any }).catch((e) => e);
      expect(err).toMatchObject({ code: 'carrier_dial_not_sent' });
      expect(registry.getForCredentialId).not.toHaveBeenCalled();
      expect(twilioAdapter.initiateCall).not.toHaveBeenCalled();
    } finally {
      twilioConfig.webhookBaseUrl = saved;
    }
  });
});

describe('a Twilio teardown hangs the call up by its Call SID', () => {
  it('before the answer: `endCall` by the SID the dial returned (a ringing call is ended too, TW10)', async () => {
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(registry.getForCredentialId).toHaveBeenCalledWith('twilio', 'cred-1', 'call_control', 'tenant-a');
    expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
    expect(twilioAdapter.endCall).toHaveBeenCalledTimes(1);
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    // Nothing warns that the ringing leg could not be recalled.
    expect(logSpy.warn.mock.calls.some((c: any[]) => String(c[1]).includes('cannot cancel a ringing leg'))).toBe(false);
  });

  it('after the answer: `endCall` by the SID, finalised at once (no `ending` limbo)', async () => {
    const mgr = await dial();
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).not.toBeNull();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', outcome: 'agent_hangup' }));
  });

  it('a service-account call is hung up on the service`s account', async () => {
    const mgr = await dial(undefined, SERVICE);
    registry.get.mockClear();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(registry.get).toHaveBeenCalledWith('twilio');
    expect(registry.getForCredentialId.mock.calls.every((c) => c[1] === null)).toBe(true);
    expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
  });

  it('a dial that named no SID: nothing is sent (an empty id is never hung up)', async () => {
    twilioAdapter.initiateCall.mockResolvedValueOnce({ providerCallId: '' });
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it('a late answer for a call that ended here gets no plan, and its leg is hung up by the SID it names, once', async () => {
    twilioAdapter.initiateCall.mockResolvedValueOnce({ providerCallId: '' });
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    mockRepo.findById.mockResolvedValue({
      id: CALL_ID, tenant_id: 'tenant-a', account_id: 'a1', provider: 'twilio', status: 'canceled',
      telephony_credential_id: 'cred-1', provider_call_id: null, provider_request_id: null, recording_url: null,
    });
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).toBeNull();
    await vi.waitFor(() => expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID));
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).toBeNull();
    // The second answer's stray-leg path has run to its end (it found the leg hung up) before
    // the count is read: no sleep, no race with a slower second hangup.
    await vi.waitFor(() => expect(nothingSent()).toHaveLength(1));
    expect(nothingSent()[0]![0]).toMatchObject({ callId: CALL_ID, eventType: 'answer', settled: 'hung_up' });
    expect(twilioAdapter.endCall).toHaveBeenCalledTimes(1);
  });
});

/** The info line a late progress callback logs when it sends nothing, one per callback. */
const nothingSent = () => logSpy.info.mock.calls.filter((c: any[]) => /nothing sent$/.test(String(c[1])));
const stillConnecting = () => logSpy.warn.mock.calls.filter((c: any[]) => String(c[1]).includes('still connecting'));
const RINGING = () => twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'ringing', SequenceNumber: '0' });

// ---------------------------------------------------------------------------
// Twilio does not promise the order of its callbacks (§2.5). A stale one for a call that has
// settled sends nothing to Twilio and says so; a leg that may really still be live is still hung up.
// ---------------------------------------------------------------------------
describe('Twilio callbacks out of order', () => {
  /** A live call answered and streaming (the answer callback, then the stream's `start`). */
  async function streaming() {
    const mgr = await dial();
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).not.toBeNull();
    const pstn = fakeWs();
    expect(mgr.attachPstnLeg(CALL_ID, pstn as any)).toBe(true);
    pstn.emit('message', JSON.stringify({
      event: 'start',
      streamSid: `MZ${'c3'.repeat(16)}`,
      start: { callSid: CALL_SID, streamSid: `MZ${'c3'.repeat(16)}`, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    }));
    return { mgr, pstn };
  }
  const endedRow = { id: CALL_ID, tenant_id: 'tenant-a', account_id: 'a1', provider: 'twilio', status: 'completed', telephony_credential_id: 'cred-1', provider_call_id: CALL_SID, recording_url: null };

  it('`ringing` after the answer, on a live call: changes nothing and sends nothing', async () => {
    const { mgr } = await streaming();
    mockRepo.update.mockClear();
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    expect(mgr.getSession(CALL_ID)!.status).toBe('in_progress');
    expect(mockRepo.update).not.toHaveBeenCalledWith(CALL_ID, { status: 'ringing' });
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it.each(['stop', 'close'] as const)('`ringing` after the answer and the stream`s %s ended the call: nothing sent, logged as out of order', async (how) => {
    const { mgr, pstn } = await streaming();
    if (how === 'stop') pstn.emit('message', JSON.stringify({ event: 'stop', streamSid: `MZ${'c3'.repeat(16)}`, stop: { callSid: CALL_SID } }));
    else {
      pstn.close();
      pstn.emit('close');
    }
    await vi.waitFor(() => expect(mgr.getSession(CALL_ID)).toBeUndefined());
    mockRepo.findById.mockResolvedValue(endedRow);
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    await vi.waitFor(() => expect(nothingSent()).toHaveLength(1));
    expect(String(nothingSent()[0]![1])).toContain('out of order');
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    expect(stillConnecting()).toEqual([]);
    // The late terminal still lands on the row's late path.
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '30' }), 'twilio');
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it('`ringing` while the stream`s stop is still tearing the call down: nothing sent', async () => {
    const { mgr, pstn } = await streaming();
    let release: () => void = () => {};
    // Hold the terminal write so the session is still tearing down when the ringing lands.
    mockRepo.update.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(null); }));
    pstn.emit('message', JSON.stringify({ event: 'stop', streamSid: `MZ${'c3'.repeat(16)}`, stop: { callSid: CALL_SID } }));
    await vi.waitFor(() => expect(mgr.getSession(CALL_ID)!.isTearingDown).toBe(true));
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    await vi.waitFor(() => expect(nothingSent()).toHaveLength(1));
    release();
    await vi.waitFor(() => expect(mgr.getSession(CALL_ID)).toBeUndefined());
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    expect(stillConnecting()).toEqual([]);
  });

  it('`ringing` after the terminal: nothing sent', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'busy' }), 'twilio');
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    await vi.waitFor(() => expect(nothingSent()).toHaveLength(1));
    expect(nothingSent()[0]![0]).toMatchObject({ settled: 'terminal', eventType: 'ringing' });
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    expect(stillConnecting()).toEqual([]);
  });

  it('the terminal before the answer: the answer gets no plan, and nothing is sent', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '4' }), 'twilio');
    expect(lifecycle.filter((e) => e.phase === 'ended')).toEqual([expect.objectContaining({ status: 'completed', outcome: 'remote_hangup' })]);
    mockRepo.findById.mockResolvedValue(endedRow);
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).toBeNull();
    await vi.waitFor(() => expect(nothingSent()).toHaveLength(1));
    expect(nothingSent()[0]![0]).toMatchObject({ settled: 'terminal', eventType: 'answer' });
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    expect(lifecycle.filter((e) => e.phase === 'answered')).toEqual([]);
  });

  it('a leg that may still be live is still hung up: `ringing` after a teardown that had no SID to send', async () => {
    twilioAdapter.initiateCall.mockResolvedValueOnce({ providerCallId: '' });
    const mgr = await dial();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    mockRepo.findById.mockResolvedValue({ ...endedRow, status: 'canceled', provider_call_id: null });
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    await vi.waitFor(() => expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID));
    expect(stillConnecting()).toHaveLength(1);
  });

  it('a leg that may still be live is still hung up: `ringing` after an answered call whose own hangup failed', async () => {
    const { mgr } = await streaming();
    twilioAdapter.endCall.mockRejectedValueOnce(new Error('Twilio unreachable'));
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(twilioAdapter.endCall).toHaveBeenCalledTimes(1);
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    mockRepo.findById.mockResolvedValue(endedRow);
    await mgr.handleCarrierStatus(CALL_ID, RINGING(), 'twilio');
    await vi.waitFor(() => expect(twilioAdapter.endCall).toHaveBeenCalledTimes(2));
    expect(twilioAdapter.endCall).toHaveBeenLastCalledWith(CALL_SID);
    expect(nothingSent()).toEqual([]);
  });
});

describe('Twilio callbacks drive the call', () => {
  it('ringing, then the answer: status written, the answer anchored once, the plan carries the path-token stream URL', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'ringing' }), 'twilio');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { status: 'ringing' });
    const plan = await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'in_progress' }));
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    const session = mgr.getSession(CALL_ID)!;
    expect(plan).toEqual({
      streamUrl: session.answerStreamUrl,
      enableRecording: true,
      recordingCallbackUrl: session.recordingCallbackUrl,
      maxDurationSeconds: 600,
    });
    expect(plan!.streamUrl).not.toContain('?');
  });

  it('a second answer for a live call (Twilio retrying the answer URL) is the same plan, one answer', async () => {
    const mgr = await dial();
    const first = await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio');
    const answeredAt = mgr.getSession(CALL_ID)!.answeredAt;
    const second = await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio');
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(mgr.getSession(CALL_ID)!.answeredAt).toBe(answeredAt);
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it('an answer on another carrier`s route, or for an unknown call, gets no plan', async () => {
    const mgr = await dial();
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'plivo')).toBeNull();
    expect(await mgr.answerCarrierCall('7b1f7d4e-0c1a-4a55-9a3e-2f1d6c0b9e12', ANSWER(), 'twilio')).toBeNull();
    expect(mgr.getSession(CALL_ID)!.answeredAt).toBeNull();
  });

  it('the stream`s `start` frame (Twilio`s shape) anchors the answer too', async () => {
    const mgr = await dial();
    const pstn = fakeWs();
    expect(mgr.attachPstnLeg(CALL_ID, pstn as any)).toBe(true);
    pstn.emit('message', JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
    pstn.emit('message', JSON.stringify({
      event: 'start',
      streamSid: `MZ${'c3'.repeat(16)}`,
      start: { callSid: CALL_SID, streamSid: `MZ${'c3'.repeat(16)}`, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    }));
    expect(mgr.getSession(CALL_ID)!.answeredAt).not.toBeNull();
    await mgr.forceEndWithOutcome('att-1', 'agent_hangup');
    expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
  });

  it.each([
    [{ CallStatus: 'no-answer' }, 'no_answer', 'no_answer'],
    [{ CallStatus: 'busy', SipResponseCode: '486' }, 'busy', 'busy'],
    [{ CallStatus: 'canceled' }, 'canceled', 'canceled'],
    [{ CallStatus: 'failed', SipResponseCode: '404' }, 'failed', 'failed|404'],
    // Twilio's `completed` means answered: with no answer seen here and no duration, the customer
    // picked up a call we never put through. `failed` with its raw cause, as Plivo's, not `no_answer`.
    [{ CallStatus: 'completed' }, 'failed', 'completed'],
    [{ CallStatus: 'completed', CallDuration: '0' }, 'failed', 'completed'],
  ])('an unanswered terminal %j settles %s', async (params, status, outcome) => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { ...params, CallSid: CALL_SID }), 'twilio');
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status, answered: false });
    expect(ended[0].outcome).toContain(outcome);
    // Twilio's own terminal needs no hangup from us.
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it('a `completed` with no answer seen is written `failed` with TELEPHONY_ERROR and its raw cause', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '0' }), 'twilio');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({
      status: 'failed', outcome: 'completed', error_code: 'TELEPHONY_ERROR', error_message: 'completed',
    }));
  });

  it('a `completed` with a duration and no answer seen here counts as answered (as Plivo`s does): completed / remote_hangup', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '12' }), 'twilio');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', error_code: null }));
  });

  it('a completed terminal after the answer settles completed / remote_hangup', async () => {
    const mgr = await dial();
    await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio');
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '42' }), 'twilio');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'remote_hangup', answered: true });
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
  });

  it('a status on another carrier`s route is ignored', async () => {
    const mgr = await dial();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'busy' }), 'plivo');
    expect(mgr.getSession(CALL_ID)).toBeDefined();
    expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(0);
  });
});

describe('Twilio recordings', () => {
  it('a recording callback after the call ended persists the built URL and fires recording-ready', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'twilio', recording_requested: true, recording_url: null, provider_call_id: CALL_SID });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await mgr.handleCarrierRecording(CALL_ID, 'twilio', { recordingUrl: RECORDING_URL, carrierCallId: CALL_SID });
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, { recording_url: RECORDING_URL });
    expect(hooks.onRecordingReady).toHaveBeenCalledWith(CALL_ID);
  });

  it('a recording on a live call is kept for the terminal write', async () => {
    const mgr = await dial();
    await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio');
    await mgr.handleCarrierRecording(CALL_ID, 'twilio', { recordingUrl: RECORDING_URL, carrierCallId: CALL_SID });
    expect(mockRepo.findById).not.toHaveBeenCalled();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '9' }), 'twilio');
    expect(mockRepo.update).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ status: 'completed', recording_url: RECORDING_URL }));
  });

  it('a row of another carrier is left alone', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'plivo', recording_url: null, provider_call_id: null });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await mgr.handleCarrierRecording(CALL_ID, 'twilio', { recordingUrl: RECORDING_URL });
    expect(mockRepo.update).not.toHaveBeenCalled();
    expect(hooks.onRecordingReady).not.toHaveBeenCalled();
  });
});

describe('carrierCallbackAdapter — what a Twilio callback is checked against', () => {
  it('a live tenant call: its own credential, for call_control', async () => {
    const mgr = await dial();
    registry.getForCredentialId.mockClear();
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).toBe(twilioAdapter);
    expect(registry.getForCredentialId).toHaveBeenCalledWith('twilio', 'cred-1', 'call_control', 'tenant-a');
  });

  it('a live service-account call: the service`s own adapter', async () => {
    const mgr = await dial(undefined, SERVICE);
    registry.get.mockClear();
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).toBe(twilioAdapter);
    expect(registry.get).toHaveBeenCalledWith('twilio');
  });

  it('a call that ended: read off its row; a revoked credential: null', async () => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'twilio', tenant_id: 'tenant-b', telephony_credential_id: 'cred-9' });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).toBe(twilioAdapter);
    expect(registry.getForCredentialId).toHaveBeenCalledWith('twilio', 'cred-9', 'call_control', 'tenant-b');
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'twilio', tenant_id: 't', telephony_credential_id: 'cred-1' });
    registry.getForCredentialId.mockRejectedValueOnce(Object.assign(new Error('Telephony credential cred-1 could not be resolved: revoked'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true,
    }));
    expect(await mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).toBeNull();
  });

  // A read that failed says nothing about the callback: it throws, and the route answers 503 (retried), not 403.
  it('the call row could not be read: throws', async () => {
    const down = new Error('connection terminated');
    mockRepo.findById.mockRejectedValueOnce(down);
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await expect(mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).rejects.toBe(down);
  });

  it.each([
    ['the credential store`s database', new Error('connection terminated')],
    ['this server`s keyring (the credential is fine)', Object.assign(new Error('Telephony credential cred-1 could not be resolved: secret could not be opened'), {
      name: 'ByocCredentialUnavailableError', credentialUnavailable: true, keyringFault: true, credentialKind: 'unopenable',
    })],
  ])('the credential could not be read (%s): throws', async (_n, err) => {
    mockRepo.findById.mockResolvedValueOnce({ id: CALL_ID, provider: 'twilio', tenant_id: 't', telephony_credential_id: 'cred-1' });
    registry.getForCredentialId.mockRejectedValueOnce(err);
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await expect(mgr.carrierCallbackAdapter(CALL_ID, 'twilio')).rejects.toBe(err);
  });
});

// ---------------------------------------------------------------------------
// The ring deadline: Twilio's `Timeout` (45 s here) plus a 30 s margin. Twilio named the call in
// the dial's answer, so the deadline can always ask it for the call's state.
// ---------------------------------------------------------------------------
describe('a Twilio call whose callbacks never arrive is ended soon after its `Timeout`', () => {
  const terminalWrites = () => mockRepo.update.mock.calls.filter((c: any[]) => c[1]?.ended_at !== undefined);

  async function withFakeTimers(body: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  }

  /** The REAL adapter's reading of `GET …/Calls/{sid}.json` answering `status`. */
  function realReading(status: string, duration = '0') {
    const real = new TwilioAdapter({
      ...DEFAULT_TWILIO_SETTINGS,
      webhookBaseUrl: 'https://server.test/api/v1/webhooks/twilio',
      accountMode: 'tenant',
      accountSid: ACCOUNT_SID,
      authToken: new Secret('7f'.repeat(16)),
      fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify({ sid: CALL_SID, status, duration }) }),
    });
    return (sid: string) => real.getCallStatus(sid);
  }

  it('no callback at all: held until 45 + 30 s; Twilio says it still rings: ended `no_answer` and hung up by the SID', async () => {
    await withFakeTimers(async () => {
      twilioAdapter.getCallStatus.mockImplementation(realReading('ringing'));
      const host = makeGuardHost();
      const mgr = await dial(new WebRtcBridgeManager(host as any, null));
      await vi.advanceTimersByTimeAsync(74_000);
      expect(mgr.getSession(CALL_ID)).toBeDefined();
      expect(twilioAdapter.getCallStatus).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(twilioAdapter.getCallStatus).toHaveBeenCalledWith(CALL_SID);
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_passed' })]]);
      expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
      expect(host.concurrencyGuard.release).toHaveBeenCalledTimes(1);
      expect(lifecycle.filter((e) => e.phase === 'ended')).toHaveLength(1);
    });
  });

  // Settled as Twilio's own terminal callback with that `CallStatus` and `CallDuration` would
  // settle the call with no answer seen (`twilioLifecycle.classifyEndedState`, docs/twilio.md §2.5):
  // whichever gets there first, the deadline or the callback, the row is the same.
  it.each([
    ['busy', '0', { status: 'busy', outcome: 'busy', error_code: null }],
    ['no-answer', '0', { status: 'no_answer', outcome: 'no_answer', error_code: null }],
    ['canceled', '0', { status: 'canceled', outcome: 'canceled', error_code: null }],
    ['failed', '0', { status: 'failed', outcome: 'failed', error_code: 'TELEPHONY_ERROR', error_message: 'failed' }],
    // Picked up and never put through here (its answer callback lost): `failed`, never `no_answer`.
    ['completed', '0', { status: 'failed', outcome: 'completed', error_code: 'TELEPHONY_ERROR', error_message: 'completed' }],
    // Talked on at Twilio's end: `completed`, as the callback with that duration settles it.
    ['completed', '12', { status: 'completed', outcome: 'remote_hangup', error_code: null }],
  ] as const)('Twilio says %s (duration %s, the adapter`s reading): settled as its terminal callback would, nothing sent', async (state, duration, want) => {
    await withFakeTimers(async () => {
      twilioAdapter.getCallStatus.mockImplementation(realReading(state, duration));
      await dial();
      await vi.advanceTimersByTimeAsync(76_000);
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining(want)]]);
      expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    });
  });

  it.each(['in-progress', 'queued'])('Twilio says %s (live, or not yet ringing): ended and hung up by the SID', async (state) => {
    await withFakeTimers(async () => {
      twilioAdapter.getCallStatus.mockImplementation(realReading(state));
      const mgr = await dial();
      await vi.advanceTimersByTimeAsync(76_000);
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      expect(terminalWrites()).toEqual([[CALL_ID, expect.objectContaining({ status: 'no_answer', outcome: 'ring_deadline_passed' })]]);
      expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
    });
  });

  it('an answered call is not touched by it', async () => {
    await withFakeTimers(async () => {
      const mgr = await dial();
      expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(mgr.getSession(CALL_ID)).toBeDefined();
      expect(twilioAdapter.getCallStatus).not.toHaveBeenCalled();
      expect(terminalWrites()).toEqual([]);
    });
  });

  it('a terminal callback that arrives first settles the call; the deadline then does nothing', async () => {
    await withFakeTimers(async () => {
      const mgr = await dial();
      await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', { CallSid: CALL_SID, CallStatus: 'busy' }), 'twilio');
      expect(mgr.getSession(CALL_ID)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(terminalWrites()).toHaveLength(1);
      expect(twilioAdapter.getCallStatus).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// The sweep for recordings whose callback never came (TW31), with the queue in memory (no Redis;
// on Redis in `twilio-recording-recovery.test.ts`): a callback takes its call out of the queue, a
// pass drains everything due page by page, and a URL that could not be written stays queued.
// ---------------------------------------------------------------------------
describe('the missing-recording sweep (TW31)', () => {
  const ENDED = Date.now();
  /** When every call noted at `ENDED` is due. */
  const DUE = ENDED + 3 * 60_000;
  type Queue = { add(id: string, at: number): Promise<void>; due(now: number, limit?: number): Promise<string[]> };
  const queueOf = (mgr: WebRtcBridgeManager) => (mgr as unknown as { recordingRecovery: Queue }).recordingRecovery;
  const idOf = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const sidOf = (i: number) => `CA${String(i).padStart(32, '0')}`;
  const urlOf = (sid: string) => `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Recordings/RE${sid.slice(2)}.mp3`;
  /** `n` ended, recorded Twilio rows with no recording URL, keyed by call id, read and written by the repository double. */
  function rows(n: number) {
    const all = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < n; i += 1) {
      all.set(idOf(i), {
        id: idOf(i), provider: 'twilio', tenant_id: 'tenant-a', telephony_credential_id: 'cred-1',
        recording_requested: true, recording_url: null, provider_call_id: sidOf(i), ended_at: new Date(ENDED),
      });
    }
    mockRepo.findById.mockImplementation(async (id: string) => (all.has(id) ? { ...all.get(id) } : null));
    mockRepo.update.mockImplementation(async (id: string, patch: Record<string, unknown>) => {
      Object.assign(all.get(id) ?? {}, patch);
      return null;
    });
    return all;
  }
  /** Note calls 0..n-1 in the queue, call i ended i ms before `ENDED` (so the highest is the oldest). */
  async function queued(mgr: WebRtcBridgeManager, n: number) {
    for (let i = 0; i < n; i += 1) await queueOf(mgr).add(idOf(i), ENDED - i);
  }
  const storedLogs = () => logSpy.warn.mock.calls.filter((c: any[]) => String(c[1]).includes('fetched the recording from the carrier and stored it'));

  it('the recording callback takes its call out of the queue: the sweep never asks about it', async () => {
    const all = rows(1);
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 1);
    expect(await mgr.handleCarrierRecording(idOf(0), 'twilio', { recordingUrl: urlOf(sidOf(0)), carrierCallId: sidOf(0) })).toBe('written');
    expect(all.get(idOf(0))!['recording_url']).toBe(urlOf(sidOf(0)));
    expect(await queueOf(mgr).due(DUE)).toEqual([]);
    expect(await mgr.recoverMissingRecordings({ now: DUE })).toBe(0);
    expect(twilioAdapter.getRecordingUrl).not.toHaveBeenCalled();
  });

  it('a callback for a row that already has its URL takes the call out too; one whose write failed leaves it queued', async () => {
    const all = rows(2);
    all.get(idOf(0))!['recording_url'] = urlOf(sidOf(0));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 2);
    expect(await mgr.handleCarrierRecording(idOf(0), 'twilio', { recordingUrl: urlOf(sidOf(0)) })).toBe('unchanged');
    mockRepo.update.mockRejectedValueOnce(new Error('pool timeout'));
    expect(await mgr.handleCarrierRecording(idOf(1), 'twilio', { recordingUrl: urlOf(sidOf(1)) })).toBe('failed');
    expect(await queueOf(mgr).due(DUE)).toEqual([idOf(1)]);
  });

  it('one pass drains every due call page after page, not one batch (the load shape: 130 calls, pages of 50)', async () => {
    const all = rows(130);
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => urlOf(sid));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 130);
    expect(await mgr.recoverMissingRecordings({ now: DUE })).toBe(130);
    expect(twilioAdapter.getRecordingUrl).toHaveBeenCalledTimes(130);
    expect([...all.values()].every((r) => r['recording_url'] === urlOf(r['provider_call_id'] as string))).toBe(true);
    expect(hooks.onRecordingReady).toHaveBeenCalledTimes(130);
    expect(await queueOf(mgr).due(DUE)).toEqual([]);
  });

  it('calls kept for the next pass do not hold the later ones back: each due call is asked about once a pass', async () => {
    rows(120);
    // The carrier has no finished recording yet for calls 0..99; the 20 oldest (100..119) have one.
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => (Number(sid.slice(2)) < 100 ? null : urlOf(sid)));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 120);
    expect(await mgr.recoverMissingRecordings({ now: DUE, batch: 30 })).toBe(20);
    const asked = twilioAdapter.getRecordingUrl.mock.calls.map((c) => c[0]);
    expect(asked).toHaveLength(120);
    expect(new Set(asked).size).toBe(120);
    expect(await queueOf(mgr).due(DUE, 1_000)).toHaveLength(100);
  });

  it('a pass ends at its bound; the next one goes on', async () => {
    rows(10);
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => urlOf(sid));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 10);
    expect(await mgr.recoverMissingRecordings({ now: DUE, batch: 3, maxPerPass: 4 })).toBe(4);
    expect(logSpy.warn.mock.calls.some((c: any[]) => String(c[1]).includes('stopped at its bound'))).toBe(true);
    expect(await mgr.recoverMissingRecordings({ now: DUE, batch: 3, maxPerPass: 100 })).toBe(6);
    expect(await queueOf(mgr).due(DUE)).toEqual([]);
  });

  it('a recovered recording whose write fails is not counted or logged as stored, and is retried next pass', async () => {
    const all = rows(1);
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => urlOf(sid));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 1);
    mockRepo.update.mockRejectedValueOnce(new Error('pool timeout'));
    expect(await mgr.recoverMissingRecordings({ now: DUE })).toBe(0);
    expect(storedLogs()).toEqual([]);
    expect(all.get(idOf(0))!['recording_url']).toBeNull();
    expect(hooks.onRecordingReady).not.toHaveBeenCalled();
    expect(await queueOf(mgr).due(DUE)).toEqual([idOf(0)]);

    expect(await mgr.recoverMissingRecordings({ now: DUE })).toBe(1);
    expect(storedLogs()).toHaveLength(1);
    expect(all.get(idOf(0))!['recording_url']).toBe(urlOf(sidOf(0)));
    expect(await queueOf(mgr).due(DUE)).toEqual([]);
  });

  it('a recording-ready hook that throws does not undo a stored URL', async () => {
    rows(1);
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => urlOf(sid));
    hooks.onRecordingReady.mockRejectedValueOnce(new Error('queue down'));
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 1);
    expect(await mgr.recoverMissingRecordings({ now: DUE })).toBe(1);
    expect(await queueOf(mgr).due(DUE)).toEqual([]);
  });

  it('an aborted pass stops after the call it is on', async () => {
    rows(5);
    const stop = new AbortController();
    twilioAdapter.getRecordingUrl.mockImplementation(async (sid: string) => {
      stop.abort();
      return urlOf(sid);
    });
    const mgr = new WebRtcBridgeManager(makeGuardHost() as any, null);
    await queued(mgr, 5);
    expect(await mgr.recoverMissingRecordings({ now: DUE, signal: stop.signal })).toBe(1);
    expect(twilioAdapter.getRecordingUrl).toHaveBeenCalledTimes(1);
    expect(await queueOf(mgr).due(DUE)).toHaveLength(4);
  });
});

describe('Twilio answering-machine detection (docs/predictive.md stage 8, PR44, PR45)', () => {
  const dialAsking = (machineDetection: boolean) =>
    dial(new WebRtcBridgeManager(makeGuardHost() as any, null), { ...TWILIO, machineDetection } as typeof TWILIO);
  const machineAnswer = () => twilioEvent('answer', { CallSid: CALL_SID, CallStatus: 'in-progress', AnsweredBy: 'machine_start' });

  it('a machine verdict at the answer of a call that asked: a hangup answer, outcome `machine`, never answered', async () => {
    const mgr = await dialAsking(true);
    expect(await mgr.answerCarrierCall(CALL_ID, machineAnswer(), 'twilio')).toBeNull();
    expect(lifecycle.filter((e) => e.phase === 'answered')).toEqual([]);
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'machine', answered: false });
    // The carrier still holds the line at the answer: it is hung up by its Call SID too.
    expect(twilioAdapter.endCall).toHaveBeenCalledWith(CALL_SID);
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a machine verdict on a call that did not ask is ignored: an ordinary answer', async () => {
    const mgr = await dialAsking(false);
    expect(await mgr.answerCarrierCall(CALL_ID, machineAnswer(), 'twilio')).not.toBeNull();
    expect(lifecycle.filter((e) => e.phase === 'answered')).toHaveLength(1);
    expect(lifecycle.filter((e) => e.phase === 'ended')).toEqual([]);
    expect(mgr.getSession(CALL_ID)!.answeredAt).not.toBeNull();
  });

  it('a machine verdict on the terminal before any answer: the machine end, the carrier not hung up again', async () => {
    const mgr = await dialAsking(true);
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', {
      CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '0', AnsweredBy: 'machine_end_beep',
    }), 'twilio');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', outcome: 'machine', answered: false });
    expect(lifecycle.filter((e) => e.phase === 'answered')).toEqual([]);
    expect(twilioAdapter.endCall).not.toHaveBeenCalled();
    expect(mgr.getSession(CALL_ID)).toBeUndefined();
  });

  it('a machine verdict on the terminal after the answer: still a conversation', async () => {
    const mgr = await dialAsking(true);
    expect(await mgr.answerCarrierCall(CALL_ID, ANSWER(), 'twilio')).not.toBeNull();
    await mgr.handleCarrierStatus(CALL_ID, twilioEvent('status', {
      CallSid: CALL_SID, CallStatus: 'completed', CallDuration: '42', AnsweredBy: 'machine_start',
    }), 'twilio');
    const ended = lifecycle.filter((e) => e.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'completed', answered: true });
    expect(ended[0]!.outcome).not.toBe('machine');
  });
});
