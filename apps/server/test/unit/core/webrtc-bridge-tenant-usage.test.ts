import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// SEC130: per-tenant usage, counted at the bridge. A leg counts as one dial for its tenant once the
// carrier took it (never a dial it refused), and an ended call adds its talk time to its tenant.
// The `tenant-usage` alert group reads both. Self-contained harness (project convention), after
// `webrtc-bridge-unrequested-recording.test.ts`.

const h = vi.hoisted(() => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  dials: vi.fn(),
  talk: vi.fn(),
}));
vi.mock('@magick-agency/observability', () => ({
  logger: h.log,
  createChildLogger: () => h.log,
}));
vi.mock('@magick-agency/observability/metrics/voice', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackTenantDialPlaced: h.dials,
  trackTenantTalkSeconds: h.talk,
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    telephony: {
      voicelink: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink' },
      plivo: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/plivo' },
    },
    // The dialling policy's platform defaults (docs/security.md SEC12), opened to any hour and any
    // country: these cases are about usage counts, not it (`bridge-dialling-policy-guard.test.ts` is).
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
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

const { mockAccountSettings } = vi.hoisted(() => ({
  mockAccountSettings: {
    getAllowRecording: vi.fn().mockResolvedValue(true),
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
    get() { return mockAdapter; }
    async getForCredentialId() { return mockAdapter; }
  },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackWebrtcCallInitiated: vi.fn(),
  trackWebrtcCallRejected: vi.fn(),
  trackWebrtcCallCompleted: vi.fn(),
}));

import { WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';
import {
  setBridgeAnalysisHooks, resetBridgeAnalysisHooks, type BridgeAnalysisHooks,
} from '../../../src/seams/bridge-analysis-hooks.js';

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
      const i = list ? list.indexOf(cb) : -1;
      if (list && i >= 0) list.splice(i, 1);
    },
    emit(ev: string, ...a: any[]) { (handlers[ev] || []).slice().forEach((cb) => cb(...a)); },
    close() { this.readyState = 3; },
  };
}
function makeCallManager() {
  return {
    concurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    accountConcurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    triggerDequeue: vi.fn(),
    wakeSelfHeal: vi.fn(),
  };
}

async function dial(mgr: WebRtcBridgeManager) {
  return mgr.createBridgedCall({
    tenantId: 't1', accountId: 'a1', callerId: '+14155550100', destinationPhone: '+14155550199',
    provider: 'voicelink', record: false,
    browserSocket: fakeWs() as any,
    correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' },
  });
}

/** VoiceLink's terminal `call.completed`. */
const completed = (callStatus: string) => ({
  providerCallId: 'carrier-9', callId: 'call-1', eventType: 'hangup' as const, timestamp: new Date(),
  metadata: { event: 'call.completed', call: { id: 'carrier-9', callStatus } },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockRepo.create.mockImplementation(async (i: any) => ({
    id: 'call-1', tenant_id: i.tenant_id, account_id: i.account_id, caller_id: i.caller_id,
    destination_phone: i.destination_phone, provider: i.provider, status: 'initiating', provider_call_id: null,
    recording_requested: i.recording_requested, telephony_credential_id: i.telephony_credential_id ?? null,
    campaign_id: i.campaign_id ?? null, agency_attempt_id: i.agency_attempt_id ?? null,
  }));
  mockAdapter.initiateCall.mockResolvedValue({ providerCallId: 'pcid-1' });
  mockAccountSettings.getAllowRecording.mockResolvedValue(true);
  setBridgeAnalysisHooks({ onCallFinalized: vi.fn().mockResolvedValue(undefined), onRecordingReady: vi.fn().mockResolvedValue(undefined) } as unknown as BridgeAnalysisHooks);
});
afterEach(() => resetBridgeAnalysisHooks());

describe('per-tenant usage at the bridge (SEC130)', () => {
  it('counts a leg the carrier took as one dial for its tenant, and adds the talk time when it ends', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await dial(mgr);
    expect(h.dials.mock.calls).toEqual([['t1']]);

    mgr.getSession('call-1')!.answeredAt = new Date(Date.now() - 42_000);
    await mgr.handleVoicelinkStatus('call-1', completed('ANSWERED'));
    expect(mgr.getSession('call-1')).toBeUndefined();
    expect(h.talk.mock.calls).toEqual([['t1', 42]]);
  });

  it('an unanswered call adds no talk time', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await dial(mgr);
    await mgr.handleVoicelinkStatus('call-1', completed('NO_ANSWER'));
    expect(h.talk.mock.calls).toEqual([['t1', 0]]);
  });

  it('a dial the carrier refused is not counted', async () => {
    mockAdapter.initiateCall.mockRejectedValue(new Error('carrier said no'));
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await dial(mgr).catch(() => undefined);
    expect(h.dials).not.toHaveBeenCalled();
  });
});
