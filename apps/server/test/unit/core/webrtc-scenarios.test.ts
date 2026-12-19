import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// FIXTURE: a call is dialled through the dialer's entry point `createBridgedCall` with the
// browser socket borrowed at dial time (the fake has `off`), or `createUnboundBridgedCall` for
// a browser that "never attaches"; carrier progress is VoiceLink's (`handleVoicelinkStatus`
// `ringing` / `answer` / `hangup`, plus the `start` frame that opens its relay); calls end via
// `forceEndWithOutcome('att-1', 'ended_by_user')`. There is no billing settlement: cases
// assert the terminal row and `trackWebrtcCallCompleted` instead.
//
// VoiceLink specifics the scenarios account for:
//  - no browser token is minted for a borrowed leg;
//  - the relay is VoiceLink's transcoded `media` frames: a real 20ms frame goes each way and
//    exactly one frame must come out, of the transcoded length (A-law 120-160 B, PCM16
//    480-640 B) and not silent;
//  - an answered VoiceLink hangup defers to the carrier's `call.ended`, which the cases drive;
//    the carrier leg is torn down by closing the PSTN socket (VoiceLink's only hangup);
//  - a max-duration hangup of an answered call closes the PSTN socket and finalizes on the 45s
//    confirmation timeout (the pending timers are run);
//  - the raw status for unanswered outcomes rides VoiceLink's terminal webhook (`call.ended`
//    with `call.callStatus`, classified by `classifyVoicelinkOutcome`);
//  - recording is wired through the dial request's `enableRecording` / `maxDuration`; VoiceLink
//    has no recording callback URL and never renders answer XML;
//  - the max-duration override comes from `account_settings.webrtc_max_duration_seconds`.

// ---------------------------------------------------------------------------
// Multi-step lifecycle scenarios over the REAL WebRtcBridgeManager.
// Mock harness copied from webrtc-bridge-manager.test.ts (project convention:
// no shared test utilities, vi.hoisted mocks, .js import extensions).
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    // The dialling policy's platform defaults (docs/security.md SEC12), opened to any hour and any
    // country: these cases are not about it (`bridge-dialling-policy-guard.test.ts` is).
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
    telephony: {
      vobiz: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/vobiz' },
      plivo: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/plivo' },
      // the bridge reads VoiceLink's base (the default provider is now VoiceLink).
      voicelink: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink' },
    },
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
// Governance recording ceiling read at dial; null ⇒ inherit true (no ceiling).
// The max duration is read here too (null ⇒ the 1800 default).
const { mockAccountSettings } = vi.hoisted(() => ({
  mockAccountSettings: {
    getAllowRecording: vi.fn().mockResolvedValue(null),
    getWebrtcMaxDurationSeconds: vi.fn().mockResolvedValue(null),
  },
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: mockAccountSettings,
}));

const { mockAdapter } = vi.hoisted(() => ({
  mockAdapter: {
    initiateCall: vi.fn().mockResolvedValue({ providerCallId: 'pcid-1' }),
    endCall: vi.fn().mockResolvedValue(undefined),
    generateAnswerResponse: vi.fn().mockReturnValue('<Response><Stream/></Response>'),
  },
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class {
    get() {
      return mockAdapter;
    }
  },
}));

const { mockAuditLogger } = vi.hoisted(() => ({ mockAuditLogger: { log: vi.fn() } }));
vi.mock('../../../src/audit/audit-logger.js', () => ({
  auditLogger: mockAuditLogger,
}));

const { mockAnalytics } = vi.hoisted(() => ({
  mockAnalytics: {
    trackWebrtcCallInitiated: vi.fn(),
    trackWebrtcCallRejected: vi.fn(),
    trackWebrtcCallCompleted: vi.fn(),
  },
}));
vi.mock('../../../src/analytics/posthog.js', () => mockAnalytics);

import { WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';
import { encodeAlaw, decodeAlaw } from '../../../src/utils/audio.js';

// ── Fake WebSocket ───────────────────────────────────────────────────────
// `off` added — a borrowed socket's listeners are removed at detach.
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

function makeCallManager() {
  return {
    concurrencyGuard: {
      tryAcquire: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined),
    },
    accountConcurrencyGuard: {
      tryAcquire: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined),
    },
    triggerDequeue: vi.fn(),
    wakeSelfHeal: vi.fn(),
  };
}

const PARAMS = {
  tenantId: 't1',
  accountId: 'a1',
  callerId: '+14155550100',
  destinationPhone: '+14155550199',
};
/** the agency back-references every bridge call carries. */
const AGENCY = { correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' } };

// `as any` (type-only) — this tsconfig typechecks tests; `eventType` is a string here.
const ev = (eventType: string, metadata: Record<string, unknown> = {}) => ({
  providerCallId: 'pcid-1',
  callId: 'call-1',
  eventType,
  timestamp: new Date(),
  metadata,
}) as any;

/** VoiceLink webhook bodies (the parser spreads the raw body into `metadata`). */
const VL_RINGING = { event: 'call.ringing', call: { id: 'pcid-1', status: 'ringing' } };
const VL_ANSWERED = { event: 'call.answered', call: { id: 'pcid-1', status: 'answered' } };
const VL_ENDED = { event: 'call.ended', call: { id: 'pcid-1', status: 'ended' } };

/** VoiceLink's A-law 8kHz `start` frame — negotiates media and opens the relay. */
function negotiateVoicelink(pstn: ReturnType<typeof fakeWs>): void {
  pstn.emit('message', JSON.stringify({
    event: 'start',
    start: { call_sid: 'pcid-1', stream_sid: 's1', media_format: { encoding: 'audio/alaw', sample_rate: '8000' } },
  }));
}

/**
 * Real 20ms frames for the relay checks. VoiceLink transcodes (PCM16 16k ⇄ A-law 8k), so the frames
 * must be real audio for the output length and level to mean anything.
 */
function pcm16kFrame(): string {
  const pcm = new Int16Array(320); // 20ms @16k = 640 bytes
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / 16000));
  return Buffer.from(pcm.buffer).toString('base64');
}
function alaw8kFrame(): string {
  const pcm = new Int16Array(160); // 20ms @8k = 160 A-law bytes
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / 8000));
  return encodeAlaw(pcm).toString('base64');
}
function peak(samples: ArrayLike<number>): number {
  let p = 0;
  for (let i = 0; i < samples.length; i++) p = Math.max(p, Math.abs(samples[i]!));
  return p;
}
/**
 * Relay one real frame each way and assert exactly one non-silent, correctly-sized frame came
 * out the other side (bounds as webrtc-bridge-manager.test.ts: first-frame FIR warm-up shortens
 * the output, never lengthens it).
 */
function expectRelaysBothWays(browser: ReturnType<typeof fakeWs>, pstn: ReturnType<typeof fakeWs>): void {
  const toPstn = pstn.sent.filter((m) => m.event === 'media').length;
  browser.emit('message', JSON.stringify({ event: 'media', media: { payload: pcm16kFrame() } }));
  const b2p = pstn.sent.filter((m) => m.event === 'media');
  expect(b2p).toHaveLength(toPstn + 1);
  const alaw = Buffer.from(b2p.at(-1).media.payload, 'base64');
  expect(alaw.length).toBeGreaterThan(120);
  expect(alaw.length).toBeLessThanOrEqual(160);
  expect(peak(decodeAlaw(alaw))).toBeGreaterThan(6400);

  const toBrowser = browser.sent.filter((m) => m.event === 'media').length;
  pstn.emit('message', JSON.stringify({ event: 'media', media: { payload: alaw8kFrame() } }));
  const p2b = browser.sent.filter((m) => m.event === 'media');
  expect(p2b).toHaveLength(toBrowser + 1);
  const pcm = Buffer.from(p2b.at(-1).media.payload, 'base64');
  expect(pcm.length).toBeGreaterThan(480);
  expect(pcm.length).toBeLessThanOrEqual(640);
  expect(peak(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2))).toBeGreaterThan(6400);
}

/** ends the call by attempt id via `localHangup` with the `ended_by_user` outcome. */
const endByUser = (mgr: WebRtcBridgeManager) => mgr.forceEndWithOutcome('att-1', 'ended_by_user');

beforeEach(() => {
  vi.clearAllMocks();
  mockRepo.create.mockImplementation(async (i: any) => ({
    id: 'call-1',
    tenant_id: i.tenant_id,
    account_id: i.account_id,
    caller_id: i.caller_id,
    destination_phone: i.destination_phone,
    provider: i.provider,
    status: 'initiating',
    provider_call_id: null,
    answered_at: null,
    ended_at: null,
    duration_seconds: null,
    talk_time_seconds: null,
    campaign_id: i.campaign_id ?? null,
    agency_attempt_id: i.agency_attempt_id ?? null,
  }));
  mockAdapter.initiateCall.mockResolvedValue({ providerCallId: 'pcid-1' });
  mockAccountSettings.getWebrtcMaxDurationSeconds.mockResolvedValue(null);
});

afterEach(() => {
  // ensure no scenario leaves real fake-timer state set
  vi.useRealTimers();
});

const lastUpdate = () => mockRepo.update.mock.calls.at(-1)![1];
const updateStatuses = () => mockRepo.update.mock.calls.map((c) => c[1]?.status).filter(Boolean);

// ───────────────────────────────────────────────────────────────────────────
// Scenario 1 — Happy path end-to-end
// ───────────────────────────────────────────────────────────────────────────
describe('Scenario: happy path (ring → answer → bridge → user hangup)', () => {
  it('drives the full chain with status transitions, relay, terminal row, slot release, analytics', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T00:00:00.000Z'));
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);

    // borrowed browser socket at dial time; no browser token is minted for it.
    const browser = fakeWs();
    const record = await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: browser as any });
    expect(record.id).toBe('call-1');
    expect(mgr.getSession('call-1')!.status).toBe('initiating');

    // 1. ringing
    await mgr.handleVoicelinkStatus('call-1', ev('ringing', VL_RINGING));
    expect(mgr.getSession('call-1')!.status).toBe('ringing');
    expect(browser.sent).toContainEqual({ event: 'status', status: 'ringing' });

    // 2. answer
    // VoiceLink has no answer XML; `answer` arrives as a status event.
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));
    const session = mgr.getSession('call-1')!;
    expect(session.status).toBe('in_progress');
    expect(session.answeredAt).not.toBeNull();
    expect(browser.sent).toContainEqual({ event: 'status', status: 'answered' });

    // 3. attach PSTN leg (both legs now connected)
    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);
    negotiateVoicelink(pstn); // VoiceLink media is ready only after `start`.
    expect(session.bothLegsConnected).toBe(true);
    expect(browser.sent).toContainEqual({ event: 'status', status: 'in_progress' });

    // 4. relay both directions
    // VoiceLink transcodes both ways, so
    // a real 20ms frame goes in and one correctly-sized, non-silent frame must come out.
    expectRelaysBothWays(browser, pstn);

    // 5. talk for 42 seconds, then user hangs up
    vi.advanceTimersByTime(42_000);
    const ended = await endByUser(mgr);
    expect(ended).toBe(true);
    // An answered VoiceLink hangup finalizes on the carrier's `call.ended`.
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', VL_ENDED));

    // terminal status persisted as completed with talk_time>0
    expect(updateStatuses()).toContain('completed');
    expect(lastUpdate().talk_time_seconds).toBe(42);

    // The terminal row above and the analytics event below carry the terminal facts.

    // slots released once each
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);

    // analytics: completed, connected, ended_by=user
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed', connected: true, endedBy: 'user', talkTimeSeconds: 42,
    }));

    // browser notified of end + carrier leg hung up
    expect(browser.sent).toContainEqual({ event: 'ended', reason: 'ended_by_user' });
    // VoiceLink's only hangup is closing the provider WS (not `adapter.endCall`).
    expect(pstn.readyState).toBe(3);

    // audit trail: initiating + ended
    const auditEvents = mockAuditLogger.log.mock.calls.map((c) => c[0].eventType);
    expect(auditEvents).toContain('webrtc_call.initiating');
    expect(auditEvents).toContain('webrtc_call.ended');

    expect(mgr.getSession('call-1')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0); // max-duration timer cleared
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Scenario 2 — No-answer / busy / cancel before answer
// ───────────────────────────────────────────────────────────────────────────
describe('Scenario: carrier hangup before answer', () => {
  it.each([
    ['no-answer', 'no_answer'],
    ['busy', 'busy'],
    ['cancel', 'canceled'],
  ])('rawCallStatus %s → status %s, connected=false', async (raw, expectedStatus) => {
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any });
    await mgr.handleVoicelinkStatus('call-1', ev('ringing', VL_RINGING));
    // carrier hangup BEFORE any answer
    // VoiceLink's terminal webhook carrying the raw status .
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', {
      event: 'call.ended', call: { id: 'pcid-1', callStatus: raw },
    }));

    expect(updateStatuses()).toContain(expectedStatus);
    // The terminal row carries the status and zero talk time.
    expect(lastUpdate()).toMatchObject({ status: expectedStatus, talk_time_seconds: 0 });
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: expectedStatus, connected: false,
    }));
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(mgr.getSession('call-1')).toBeUndefined();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Scenario 3 — PSTN answers, browser never attaches, max-duration fires
// ───────────────────────────────────────────────────────────────────────────
describe('Scenario: max-duration guard ends a one-legged call', () => {
  it('PSTN answers but browser never attaches → max-duration callback ends + hangs up provider', async () => {
    vi.useFakeTimers();
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    // an unbound dial is the "browser never attaches" call.
    await mgr.createUnboundBridgedCall({ ...PARAMS, ...AGENCY }); // arms a 1800s max-duration timer

    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);
    negotiateVoicelink(pstn); // the VoiceLink answer anchor.
    const session = mgr.getSession('call-1')!;
    expect(session.bothLegsConnected).toBe(false); // no browser leg
    expect(session.answeredAt).not.toBeNull();

    // advance past the 1800s max-duration window
    await vi.advanceTimersByTimeAsync(1_800_000);

    // the max-duration callback runs endCall as fire-and-forget; allow microtasks
    // on VoiceLink it closes the PSTN leg and arms the 45s carrier-confirmation
    // fallback; running the pending timers fires that and finalizes.
    await vi.runOnlyPendingTimersAsync();

    expect(mgr.getSession('call-1')).toBeUndefined();
    expect(updateStatuses()).toContain('completed'); // answered → completed
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed', endedBy: 'system', connected: true,
    }));
    // provider hung up by closing the VoiceLink WS (not `adapter.endCall`).
    expect(pstn.readyState).toBe(3);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Scenario 4 — PSTN 'stop' control event ends the call
// ───────────────────────────────────────────────────────────────────────────
describe("Scenario: PSTN 'stop' event ends the call", () => {
  it('after answer, a {event:stop} on the PSTN leg tears the call down', async () => {
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any });
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));
    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);
    negotiateVoicelink(pstn);

    pstn.emit('message', JSON.stringify({ event: 'stop' }));
    // endCall is fire-and-forget from onPstnMessage and releases the provider,
    // account, and global slots independently.
    await vi.waitFor(() => {
      expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    });

    expect(mgr.getSession('call-1')).toBeUndefined();
    expect(updateStatuses()).toContain('completed');
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed',
    }));
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Scenario 6 — Graceful shutdown mid-call
// ───────────────────────────────────────────────────────────────────────────
describe('Scenario: graceful shutdown mid-call', () => {
  it('finalizes, releases slots, hangs up provider, and removes the session for an answered call', async () => {
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any });
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));
    expect(mgr.getActiveCount()).toBe(1);

    await mgr.gracefulShutdown();

    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.getSession('call-1')).toBeUndefined();
    // answered → completed on shutdown
    expect(updateStatuses()).toContain('completed');
    // The analytics event below carries the terminal facts.
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed', endedBy: 'system',
    }));
    expect(mockAdapter.endCall).toHaveBeenCalledWith('pcid-1');
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Scenario 7 — Idempotent teardown (two end paths race)
// ───────────────────────────────────────────────────────────────────────────
describe('Scenario: idempotent teardown across two end paths', () => {
  it('browser close + carrier hangup → exactly one terminal write / one slot release', async () => {
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    const browser = fakeWs();
    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: browser as any });
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));

    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);

    // First end path: browser socket closes (fires endCall, browser_hangup)
    // a borrowed socket's close is `agent_disconnected`, and on an answered
    // VoiceLink call it enters `ending` and waits for the carrier.
    browser.emit('close');
    // Second end path: carrier hangup webhook arrives after teardown started
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', VL_ENDED));
    // also a PSTN close racing in
    pstn.emit('close');
    await Promise.resolve();
    await Promise.resolve();

    // endHandled guard → exactly one of each
    // Terminal row writes.
    expect(mockRepo.update.mock.calls.filter((c) => c[1]?.ended_at)).toHaveLength(1);
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledTimes(1);
    expect(mgr.getSession('call-1')).toBeUndefined();
  });

  it('ending by user twice → second is a no-op (session already gone)', async () => {
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);
    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any });
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));

    expect(await endByUser(mgr)).toBe(true);
    // an answered VoiceLink hangup holds the session in `ending` until the carrier
    // confirms. The confirmation is driven here, so
    // the second call meets the "session already gone" state.
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', VL_ENDED));
    expect(mgr.getSession('call-1')).toBeUndefined();
    expect(await endByUser(mgr)).toBe(false);
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledTimes(1);
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Recording lifecycle scenarios — opt-in WebRTC call recording.
//
// These exercise the recording feature as MULTI-STEP lifecycles over the real
// manager (not the single-assertion unit cases in webrtc-bridge-manager.test.ts).
// The invariant under test: recording is orthogonal to teardown/slot-release —
// opting in must change ONLY the dial request's recording options
// (enableRecording / maxDuration), never the terminal status, talk_time, or
// concurrency bookkeeping.
// ───────────────────────────────────────────────────────────────────────────
describe('recording lifecycle scenarios', () => {
  // VoiceLink requests (and caps) recording on the dial itself.
  const dialRequest = () => mockAdapter.initiateCall.mock.calls.at(-1)![0];

  it('Scenario R1: full recorded-call happy path — record:true sets the dial request\'s enableRecording yet end/slots are unchanged', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T00:00:00.000Z'));
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);

    // create with recording requested, on an account that allows it (NULL would not)
    // borrowed browser socket at dial; no token is minted for it.
    mockAccountSettings.getAllowRecording.mockResolvedValueOnce(true);
    const browser = fakeWs();
    const record = await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: browser as any, record: true });
    expect(record.id).toBe('call-1');
    // intent persisted on the row
    expect(mockRepo.create.mock.calls[0]![0].recording_requested).toBe(true);
    // the dial request carries the recording wiring (VoiceLink has no recording
    // callback URL — the URL arrives on `call.ended`).
    expect(dialRequest().enableRecording).toBe(true);
    expect(dialRequest().maxDuration).toBe(1800);

    // drive ringing
    await mgr.handleVoicelinkStatus('call-1', ev('ringing', VL_RINGING));
    expect(browser.sent).toContainEqual({ event: 'status', status: 'ringing' });

    // answer
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));

    // both legs live + relay each direction (recording doesn't touch the relay)
    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);
    negotiateVoicelink(pstn);
    expect(mgr.getSession('call-1')!.bothLegsConnected).toBe(true);
    expectRelaysBothWays(browser, pstn);

    // talk 30s, user hangs up
    vi.advanceTimersByTime(30_000);
    expect(await endByUser(mgr)).toBe(true);
    // An answered VoiceLink hangup finalizes on the carrier's `call.ended`.
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', VL_ENDED));

    // terminal status/slots are IDENTICAL to a non-recorded happy path
    expect(updateStatuses()).toContain('completed');
    expect(lastUpdate().talk_time_seconds).toBe(30);
    // The terminal analytics event carries the completed status and talk time.
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed', talkTimeSeconds: 30,
    }));
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
    // VoiceLink's only hangup is closing the provider WS (not `adapter.endCall`).
    expect(pstn.readyState).toBe(3);
    expect(mgr.getSession('call-1')).toBeUndefined();
  });

  it('Scenario R2: non-recorded call — record omitted leaves the dial request\'s enableRecording off but the lifecycle still ends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T00:00:00.000Z'));
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);

    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any }); // no record field
    expect(mockRepo.create.mock.calls[0]![0].recording_requested).toBe(false);

    await mgr.handleVoicelinkStatus('call-1', ev('ringing', VL_RINGING));
    await mgr.handleVoicelinkStatus('call-1', ev('answer', VL_ANSWERED));

    // the dial request (there is no callback URL to check).
    expect(dialRequest().enableRecording).toBe(false);
    // max-length is still resolved (used to cap the future <Record> if any), but no callback URL
    expect(dialRequest().maxDuration).toBe(1800);

    const pstn = fakeWs();
    mgr.attachPstnLeg('call-1', pstn as any);
    negotiateVoicelink(pstn);
    vi.advanceTimersByTime(12_000);
    expect(await endByUser(mgr)).toBe(true);
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', VL_ENDED));

    expect(updateStatuses()).toContain('completed');
    expect(lastUpdate().talk_time_seconds).toBe(12);
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed', talkTimeSeconds: 12,
    }));
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
  });

  it('Scenario R3: recorded call never answered — busy hangup finalizes at 0 talk-time and no answer XML is ever emitted', async () => {
    mockAccountSettings.getAllowRecording.mockResolvedValueOnce(true);
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);

    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any, record: true });
    expect(mockRepo.create.mock.calls[0]![0].recording_requested).toBe(true);

    // ring then carrier hangup BEFORE any answer
    await mgr.handleVoicelinkStatus('call-1', ev('ringing', VL_RINGING));
    await mgr.handleVoicelinkStatus('call-1', ev('hangup', {
      event: 'call.ended', call: { id: 'pcid-1', callStatus: 'BUSY' },
    }));

    // unanswered → busy, 0 talk-time
    expect(updateStatuses()).toContain('busy');
    // The terminal row carries the busy status and zero talk time.
    expect(lastUpdate()).toMatchObject({ status: 'busy', talk_time_seconds: 0 });
    expect(mockAnalytics.trackWebrtcCallCompleted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'busy', connected: false,
    }));
    // answer XML never rendered → recording opt-in never produced a <Record> directive
    // VoiceLink never renders answer XML at all, so this holds by construction.
    expect(mockAdapter.generateAnswerResponse).not.toHaveBeenCalled();

    // recording opt-in didn't break the unanswered slot release
    expect(cm.concurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(cm.accountConcurrencyGuard.release).toHaveBeenCalledTimes(1);
    expect(mgr.getSession('call-1')).toBeUndefined();
  });

  it('Scenario R4: max-duration override flows into the recording cap (3600 instead of 1800)', async () => {
    // override the max duration for this dial only: the account's `webrtc_max_duration_seconds`.
    mockAccountSettings.getWebrtcMaxDurationSeconds.mockResolvedValueOnce(3600);
    mockAccountSettings.getAllowRecording.mockResolvedValueOnce(true);
    const cm = makeCallManager();
    const mgr = new WebRtcBridgeManager(cm as any, null);

    await mgr.createBridgedCall({ ...PARAMS, ...AGENCY, browserSocket: fakeWs() as any, record: true });
    // the override is stamped on the session and capped into <Record>
    expect(mgr.getSession('call-1')!.maxDurationSeconds).toBe(3600);

    // VoiceLink has no answer XML; its recording is requested, and capped, on
    // the dial itself.
    expect(mockAdapter.initiateCall).toHaveBeenCalledWith(expect.objectContaining({
      maxDuration: 3600,
      enableRecording: true,
    }));

    await endByUser(mgr);
  });
});
