import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// The dialling policy's bottom guard (docs/security.md SEC12): `placeOutboundLeg` asks the
// tenant's policy (through `seams/dialling-policy.ts`) for EVERY outbound leg, whichever dial
// path placed it, before the admission (`admitBridgeCall`), any read or the call row: a
// destination the tenant may not call is refused `destination_not_allowed` (403), a leg outside
// the calling ceiling in the customer's zone `outside_calling_ceiling` (409), and a policy that
// cannot be read refuses the leg (fail closed). Both entry points share the path.
//
// Mock harness after bridge-tenant-access-guard.test.ts.
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    // The platform's defaults, as production has them: the unwired reader answers these.
    dialling: { ceiling: { start: '08:00', end: '19:00' }, callingCodes: ['91'] },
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
const { platformAudit } = vi.hoisted(() => ({ platformAudit: vi.fn() }));
vi.mock('../../../src/audit/platform/audit-logger.js', () => ({ platformAuditLogger: { log: platformAudit } }));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackWebrtcCallInitiated: vi.fn(),
  trackWebrtcCallRejected: vi.fn(),
  trackWebrtcCallCompleted: vi.fn(),
}));

import { WebRtcBridgeManager, WebRtcCallError } from '../../../src/core/webrtc-bridge-manager.js';
import {
  resetDiallingPolicyReader, setDiallingPolicyReader, type DiallingPolicyReader,
} from '../../../src/seams/dialling-policy.js';
import type { TenantDiallingPolicy } from '../../../src/dialling-policy/policy.js';

function fakeStationWs() {
  return { readyState: 1, OPEN: 1, send: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn() };
}

function makeCallManager() {
  return {
    concurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    accountConcurrencyGuard: { tryAcquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    triggerDequeue: vi.fn(),
    wakeSelfHeal: vi.fn(),
  };
}

const params = (destinationPhone: string, customerTimezone: string | null = 'Asia/Kolkata') => ({
  tenantId: 't1',
  accountId: 'a1',
  callerId: '+919000000001',
  destinationPhone,
  customerTimezone,
  correlation: { kind: 'attempt' as const, campaignId: 'camp-1', agencyAttemptId: 'att-1' },
});

/** Tue 2026-08-11 10:30 IST: inside 8:00 AM–7:00 PM in India; 01:00 in New York. */
const IST_MIDDAY = new Date('2026-08-11T05:00:00Z');
/** Tue 2026-08-11 20:30 IST: outside the ceiling. */
const IST_EVENING = new Date('2026-08-11T15:00:00Z');

function reader(policy: Partial<TenantDiallingPolicy>, noted = vi.fn().mockResolvedValue(false)): DiallingPolicyReader {
  return {
    forTenant: vi.fn().mockResolvedValue({
      callingCeiling: { start: '08:00', end: '19:00' }, allowedCallingCodes: ['91'], maxAbandonmentCeilingPct: 10,
      dialledCallingCodes: [], ...policy,
    }),
    noteDialledCode: noted,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(IST_MIDDAY);
  mockRepo.create.mockImplementation(async (i: any) => ({
    id: 'call-1', tenant_id: i.tenant_id, account_id: i.account_id, caller_id: i.caller_id,
    destination_phone: i.destination_phone, provider: i.provider, status: 'initiating', provider_call_id: null,
    campaign_id: i.campaign_id ?? null, agency_attempt_id: i.agency_attempt_id ?? null,
    origin: i.origin ?? 'campaign', manual_call_id: null,
  }));
});

afterEach(() => {
  resetDiallingPolicyReader();
  vi.useRealTimers();
});

async function rejectionOf(p: Promise<unknown>): Promise<WebRtcCallError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(WebRtcCallError);
    return err as WebRtcCallError;
  }
  throw new Error('expected the dial to be refused');
}

function expectNothingPlaced(): void {
  expect(mockAdmit).not.toHaveBeenCalled();
  expect(mockRepo.create).not.toHaveBeenCalled();
  expect(mockAccountSettings.getAllowRecording).not.toHaveBeenCalled();
  expect(mockAdapter.initiateCall).not.toHaveBeenCalled();
}

describe('placeOutboundLeg: the dialling policy\'s bottom guard (SEC12)', () => {
  it('refuses a country the tenant may not call, 403, before admission, any read or the row', async () => {
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const err = await rejectionOf(mgr.createBridgedCall({ ...params('+14155550199'), browserSocket: fakeStationWs() as any }));
    expect(err.code).toBe('destination_not_allowed');
    expect(err.statusCode).toBe(403);
    expectNothingPlaced();
    // Audited with the calling code alone (SEC16): never the number.
    expect(platformAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'dialling.destination_refused', tenant_id: 't1', actor_type: 'system',
      details: { calling_code: '1', reason: 'country_not_allowed', path: 'bridge' },
    }));
    expect(JSON.stringify(platformAudit.mock.calls)).not.toContain('4155550199');
  });

  it('refuses a blocked range even for a tenant allowed every country', async () => {
    setDiallingPolicyReader(reader({ allowedCallingCodes: '*' }));
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const err = await rejectionOf(mgr.createUnboundBridgedCall(params('+8821612345678')));
    expect(err.code).toBe('destination_not_allowed');
    expectNothingPlaced();
  });

  it('refuses a leg outside the ceiling in the customer\'s zone, 409, on either entry point', async () => {
    vi.setSystemTime(IST_EVENING);
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const bound = await rejectionOf(mgr.createBridgedCall({ ...params('+919811100001'), browserSocket: fakeStationWs() as any }));
    expect(bound.code).toBe('outside_calling_ceiling');
    expect(bound.statusCode).toBe(409);
    const unbound = await rejectionOf(mgr.createUnboundBridgedCall(params('+919811100001')));
    expect(unbound.code).toBe('outside_calling_ceiling');
    expectNothingPlaced();
  });

  it('reads the ceiling in the zone the caller names, else in India\'s', async () => {
    setDiallingPolicyReader(reader({ allowedCallingCodes: ['91', '1'] }));
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    // 10:30 IST is 01:00 in New York.
    const ny = await rejectionOf(mgr.createUnboundBridgedCall(params('+12125550100', 'America/New_York')));
    expect(ny.code).toBe('outside_calling_ceiling');
    // No zone named (or an unusable one): the platform's home zone, where it is 10:30.
    await mgr.createBridgedCall({ ...params('+919811100001', null), browserSocket: fakeStationWs() as any });
    expect(mockRepo.create).toHaveBeenCalledTimes(1);
    await mgr.forceEndWithOutcome('att-1', 'ended_by_user');
  });

  it('places an Indian number inside the ceiling as before, and notes the code', async () => {
    const noted = vi.fn().mockResolvedValue(false);
    setDiallingPolicyReader(reader({}, noted));
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    const record = await mgr.createBridgedCall({ ...params('+919811100001'), browserSocket: fakeStationWs() as any });
    expect(record.id).toBe('call-1');
    expect(mockAdmit).toHaveBeenCalledTimes(1);
    expect(noted).toHaveBeenCalledWith('t1', '91');
    await mgr.forceEndWithOutcome('att-1', 'ended_by_user');
  });

  it('audits the tenant\'s first call to a new country (SEC16), once it is admitted', async () => {
    setDiallingPolicyReader(reader({ allowedCallingCodes: ['91', '44'] }, vi.fn().mockResolvedValue(true)));
    vi.setSystemTime(new Date('2026-08-11T10:00:00Z')); // 11:00 in London
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await mgr.createBridgedCall({ ...params('+442079460018', 'Europe/London'), browserSocket: fakeStationWs() as any });
    await vi.waitFor(() => expect(platformAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'dialling.first_foreign_destination', details: { calling_code: '44', path: 'bridge' },
    })));
    await mgr.forceEndWithOutcome('att-1', 'ended_by_user');
  });

  it('refuses the leg when the policy cannot be read (fail closed)', async () => {
    setDiallingPolicyReader({ forTenant: () => Promise.reject(new Error('db down')), noteDialledCode: async () => false });
    const mgr = new WebRtcBridgeManager(makeCallManager() as any, null);
    await expect(mgr.createUnboundBridgedCall(params('+919811100001'))).rejects.toThrow('db down');
    expectNothingPlaced();
  });
});
