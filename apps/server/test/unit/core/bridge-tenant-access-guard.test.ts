import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// The bridge's bottom guard (docs/tenant-access.md TA6): for a tenant whose account is on hold,
// `placeOutboundLeg` refuses the leg with `tenant_read_only` (423) as its FIRST statement, so
// neither the admission (`admitBridgeCall`: the concurrency slots) nor the call row's insert
// ever runs, and nothing reaches the carrier. Both entry points share the path. The gate is
// read through its seam (`seams/tenant-access-gate.ts`).
//
// Mock harness after webrtc-bridge-manual-correlation.test.ts (project convention: no shared
// test utilities), with the admission module spied.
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
      voicelink: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/voicelink' },
    },
  },
}));

const { mockRepo, mockAccountSettings, mockAdapter, mockAdmit } = vi.hoisted(() => ({
  mockRepo: {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
  },
  mockAccountSettings: {
    getAllowRecording: vi.fn().mockResolvedValue(null),
    getWebrtcMaxDurationSeconds: vi.fn().mockResolvedValue(null),
  },
  mockAdapter: {
    initiateCall: vi.fn().mockResolvedValue({ providerCallId: 'pcid-1' }),
    endCall: vi.fn().mockResolvedValue(undefined),
    generateAnswerResponse: vi.fn().mockReturnValue('<Response><Stream/></Response>'),
  },
  mockAdmit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({
  webrtcCallRepository: mockRepo,
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: mockAccountSettings,
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class {
    get() {
      return mockAdapter;
    }
  },
}));
vi.mock('../../../src/core/bridge/admission.js', () => ({ admitBridgeCall: mockAdmit }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackWebrtcCallInitiated: vi.fn(),
  trackWebrtcCallRejected: vi.fn(),
  trackWebrtcCallCompleted: vi.fn(),
}));

import { WebRtcBridgeManager, WebRtcCallError } from '../../../src/core/webrtc-bridge-manager.js';
import { resetTenantAccessGate, setTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';

const HELD = 't-held';

function fakeStationWs() {
  return {
    readyState: 1,
    OPEN: 1,
    send: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(),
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

const params = (tenantId: string) => ({
  tenantId,
  accountId: 'a1',
  callerId: '+14155550100',
  destinationPhone: '+14155550199',
  correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' },
});

/** The gate as the service answers it: only {@link HELD} is on hold. */
const refusesHeld = {
  refusesOutbound: (t: string) => t === HELD,
  refusesInbound: (t: string) => t === HELD,
  allowsBackground: (t: string) => t !== HELD,
};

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
    campaign_id: i.campaign_id ?? null,
    agency_attempt_id: i.agency_attempt_id ?? null,
    origin: i.origin ?? 'campaign',
    manual_call_id: null,
  }));
  setTenantAccessGate(refusesHeld);
});

afterEach(() => {
  resetTenantAccessGate();
});

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the dial to be refused');
}

describe('placeOutboundLeg: the tenant access bottom guard (TA6)', () => {
  it('refuses a held tenant`s bridged dial with tenant_read_only (423) before admission, any read or the row insert', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const err = await rejectionOf(mgr.createBridgedCall({ ...params(HELD), browserSocket: fakeStationWs() as any }));

    expect(err).toBeInstanceOf(WebRtcCallError);
    expect((err as WebRtcCallError).code).toBe('tenant_read_only');
    expect((err as WebRtcCallError).statusCode).toBe(423);
    expect((err as WebRtcCallError).message).toBe(TENANT_ACCESS_REFUSAL_MESSAGE);
    expect(mockAdmit).not.toHaveBeenCalled();
    expect(mockRepo.create).not.toHaveBeenCalled();
    expect(mockAccountSettings.getAllowRecording).not.toHaveBeenCalled();
    expect(mockAdapter.initiateCall).not.toHaveBeenCalled();
  });

  it('refuses a held tenant`s unbound (late-binding or pooled) dial the same way', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const err = await rejectionOf(mgr.createUnboundBridgedCall(params(HELD)));

    expect((err as WebRtcCallError).code).toBe('tenant_read_only');
    expect((err as WebRtcCallError).statusCode).toBe(423);
    expect(mockAdmit).not.toHaveBeenCalled();
    expect(mockRepo.create).not.toHaveBeenCalled();
    expect(mockAdapter.initiateCall).not.toHaveBeenCalled();
  });

  it('a tenant that is not on hold is admitted and its row inserted as before', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const record = await mgr.createBridgedCall({ ...params('t-active'), browserSocket: fakeStationWs() as any });

    expect(record.id).toBe('call-1');
    expect(mockAdmit).toHaveBeenCalledTimes(1);
    expect(mockRepo.create).toHaveBeenCalledTimes(1);
    await mgr.forceEndWithOutcome('att-1', 'ended_by_user');
  });

  it('with the seam unwired (the default) nothing is refused', async () => {
    resetTenantAccessGate();
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await mgr.createBridgedCall({ ...params(HELD), browserSocket: fakeStationWs() as any });
    expect(mockAdmit).toHaveBeenCalledTimes(1);
    expect(mockRepo.create).toHaveBeenCalledTimes(1);
    await mgr.forceEndWithOutcome('att-1', 'ended_by_user');
  });
});
