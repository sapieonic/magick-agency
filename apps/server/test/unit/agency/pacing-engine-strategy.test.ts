// The pacing engine asks the campaign's strategy for its demand (docs/predictive.md §4,
// `pacing/pacing-strategy.ts`). The mock set is `pacing-engine.test.ts`'s, cut to what a tick
// that dials reads; that file is the tick's arithmetic, this one only who states the demand.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { powerPacing, type PacingInputs, type PacingStrategy } from '@magick-agency/domain/predictive/pacing-strategy';
// The dial scopes beyond the account cap (PL14, CR13) are not this file's subject: unbounded.
// The service caller-ID rule (AN2, AN5) reads the organisation's numbers; nothing here is
// dedicated elsewhere or missing from the inventory, so it refuses nothing.
vi.mock('../../../src/agency/service-caller-ids.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/agency/service-caller-ids.js')>()),
  serviceCallerIdsRefused: async () => new Map(),
}));
vi.mock('../../../src/agency/pacing/dial-scopes.js', async (importOriginal) =>
  (await import('../../helpers/pacing-scopes.js')).withUnboundedScopes(await importOriginal()));

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { repos, settings, dedications, flags, phoneNumbers } = vi.hoisted(() => ({
  dedications: { mapForCampaign: vi.fn() },
  repos: {
    campaign: {
      findById: vi.fn(),
      findActive: vi.fn().mockResolvedValue([]),
      countOutstanding: vi.fn().mockResolvedValue(0),
      transitionStatus: vi.fn(),
    },
    inboundRoutes: { listDefaultingTo: vi.fn().mockResolvedValue([]) },
    contact: {
      claimDialable: vi.fn().mockResolvedValue([]),
      unclaim: vi.fn().mockResolvedValue(undefined),
      unclaimMany: vi.fn().mockResolvedValue(undefined),
    },
    attempt: { countLive: vi.fn().mockResolvedValue(0), countLiveForAccount: vi.fn().mockResolvedValue(0), create: vi.fn(), setState: vi.fn().mockResolvedValue(null) },
    session: {
      findLiveForCampaign: vi.fn().mockResolvedValue([]),
      setState: vi.fn().mockResolvedValue(null),
    },
  },
  settings: { getMaxConcurrentCalls: vi.fn().mockResolvedValue(10) },
  flags: { isEnabled: vi.fn().mockResolvedValue(true) },
  phoneNumbers: { findPinnedAmong: vi.fn() },
}));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyCampaignRepository: repos.campaign,
  agencyContactRepository: repos.contact,
  agencyAttemptRepository: repos.attempt,
  agencyAgentSessionRepository: repos.session,
  agencyAgentCallerIdRepository: dedications,
  agencyInboundRouteRepository: repos.inboundRoutes,
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: settings,
}));
vi.mock('@magick-agency/db/repositories/tenant-phone-assignment.repository', () => ({
  tenantPhoneAssignmentRepository: { findCredentialNumbersForAccount: vi.fn() },
}));
vi.mock('@magick-agency/db/repositories/phone-number.repository', () => ({
  phoneNumberRepository: phoneNumbers,
}));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: { agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean', default: false } },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));

import { PacingEngine, type PacingEngineOptions } from '../../../src/agency/pacing-engine.js';
import { pacingStrategyFor } from '../../../src/agency/pacing/pacing-strategy.js';
import { invalidateDialableCallerIds } from '../../../src/agency/campaign-dialability.js';
import { agencyTickIdleTotal } from '@magick-agency/observability/metrics/agency';

// All day, every day, so no assertion depends on when the suite runs (as `pacing-engine.test.ts`).
const CAMPAIGN = {
  id: 'camp-1', name: 'Q3', tenant_id: 't1', account_id: 'a1',
  status: 'running', caller_ids: ['+14155550100', '+14155550101'],
  calling_window_start: '00:00:00', calling_window_end: '24:00:00',
  calling_days: [1, 2, 3, 4, 5, 6, 7], default_timezone: 'UTC',
  pause_reason: null, paused_at: null, pause_abandonment_rate_pct: null,
  abandonment_ceiling_pct: 3,
} as any;

const SESSIONS = ['s1', 's2', 's3', 's4'];

function contact(id: string) {
  return { id, phone_e164: '+919876543210', context: {}, attempt_count: 0 } as any;
}

/** Four agents, all available; the account's limit (10) is not the bound. */
function engine(options: PacingEngineOptions = {}) {
  const get = vi.fn(async (_id: string) => ({ state: 'available', attemptId: null, since: Date.now() }));
  const agents = {
    get,
    getMany: vi.fn(async (ids: readonly string[]) => Promise.all(ids.map((id) => get(id)))),
    reserve: vi.fn(async () => 'reserved'),
    set: vi.fn().mockResolvedValue(undefined),
  };
  const stations = {
    isLocallyOwned: vi.fn(() => true),
    ownerOf: vi.fn(async () => 'r1'),
    broadcast: vi.fn(() => SESSIONS.length),
    sessionIdsForCampaign: vi.fn(() => SESSIONS),
    get: vi.fn(() => undefined),
  };
  const dispatch = vi.fn().mockResolvedValue(undefined);
  const dnc = { check: vi.fn().mockResolvedValue('clear') };
  const e = new PacingEngine(null, '', 'r1', stations as any, agents as any, { dispatch } as any, dnc as any, options);
  return { e, dispatch, agents };
}

/** A strategy that asks for `n` dials whatever it is told, recording what it was told. */
function asking(n: number) {
  const seen: PacingInputs[] = [];
  const strategy: PacingStrategy = { mode: 'predictive', demand: (inputs) => { seen.push(inputs); return n; } };
  return { strategy, seen, strategyFor: vi.fn((_campaign: unknown) => strategy) };
}

beforeEach(() => {
  vi.clearAllMocks();
  dedications.mapForCampaign.mockResolvedValue(new Map());
  repos.campaign.findById.mockResolvedValue(CAMPAIGN);
  repos.campaign.countOutstanding.mockResolvedValue(0);
  repos.inboundRoutes.listDefaultingTo.mockResolvedValue([]);
  repos.attempt.countLive.mockResolvedValue(0);
  repos.attempt.countLiveForAccount.mockResolvedValue(0);
  repos.attempt.create.mockImplementation(async (p: any) => ({
    id: `att-${p.contactId}`, caller_id: p.callerId, attempt_number: p.attemptNumber, bridge_grace_ms: 3000,
  }));
  // The claim hands back as many contacts as it is asked for: the dials are the demand's.
  repos.contact.claimDialable.mockImplementation(async (_campaignId: string, n: number) =>
    Array.from({ length: n }, (_, i) => contact(`c${i + 1}`)));
  settings.getMaxConcurrentCalls.mockResolvedValue(10);
  repos.session.findLiveForCampaign.mockResolvedValue(SESSIONS.map((id) => ({ id, agent_user_id: `u-${id}` })));
  flags.isEnabled.mockResolvedValue(true);
  phoneNumbers.findPinnedAmong.mockResolvedValue([]);
  invalidateDialableCallerIds();
});

describe('pacingStrategyFor (phase 1)', () => {
  it('answers power for a campaign: no campaign has a dialling mode yet', () => {
    expect(pacingStrategyFor(CAMPAIGN)).toBe(powerPacing);
    expect(pacingStrategyFor({ ...CAMPAIGN, id: 'camp-2', status: 'paused' })).toBe(powerPacing);
  });
});

describe('PacingEngine asks the campaign\'s strategy for its demand', () => {
  it('by default dials power: one per available agent', async () => {
    const { e, dispatch } = engine();
    await e.tickOnce('camp-1');
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 4);
    expect(dispatch).toHaveBeenCalledTimes(4);
  });

  it('asks the campaign\'s strategy, telling it the agents it may reserve', async () => {
    const stub = asking(4);
    const { e } = engine({ strategyFor: stub.strategyFor });
    await e.tickOnce('camp-1');
    expect(stub.strategyFor).toHaveBeenCalledWith(expect.objectContaining({ id: 'camp-1' }));
    expect(stub.seen).toEqual([{ idleAgents: 4 }]);
  });

  it('a strategy asking for fewer dials than agents places fewer dials', async () => {
    const stub = asking(1);
    const { e, dispatch } = engine({ strategyFor: stub.strategyFor });
    await e.tickOnce('camp-1');
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a strategy asking for none places none and reserves no agent', async () => {
    const stub = asking(0);
    const { e, dispatch, agents } = engine({ strategyFor: stub.strategyFor });
    await e.tickOnce('camp-1');
    expect(repos.contact.claimDialable).not.toHaveBeenCalled();
    expect(agents.reserve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a strategy asking for none with agents free is its own hold (`strategy_held`), not out of contacts', async () => {
    const stub = asking(0);
    const { e } = engine({ strategyFor: stub.strategyFor });
    const ticks: Array<{ idle?: string; quiescent: boolean }> = [];
    e.registerTickObserver((o) => { if (o.mode === 'full') ticks.push({ idle: o.plan?.idle, quiescent: o.quiescent }); });
    const idleInc = vi.spyOn(agencyTickIdleTotal, 'inc');
    try {
      await e.tickOnce('camp-1');
      expect(stub.seen).toEqual([{ idleAgents: 4 }]);
      // Reported as the strategy's hold; never as an empty roster.
      expect(ticks).toEqual([{ idle: 'strategy_held', quiescent: false }]);
      expect(idleInc).toHaveBeenCalledWith({ campaign_id: 'camp-1', reason: 'strategy_held' });
      expect(idleInc).not.toHaveBeenCalledWith(expect.objectContaining({ reason: 'no_contacts' }));
      // It asked for none, so it reads no contacts and claims none.
      expect(repos.contact.claimDialable).not.toHaveBeenCalled();
    } finally {
      idleInc.mockRestore();
    }
  });

  it('power with agents free never records a strategy hold', async () => {
    const { e } = engine();
    const idleInc = vi.spyOn(agencyTickIdleTotal, 'inc');
    try {
      await e.tickOnce('camp-1');
      expect(idleInc).not.toHaveBeenCalledWith(expect.objectContaining({ reason: 'strategy_held' }));
    } finally {
      idleInc.mockRestore();
    }
  });

  it('never dials more than the agents it may reserve, whatever the strategy asks (until ring-first, phase 2)', async () => {
    // The plan, not only the dials: the dial reserves one agent per call whatever the plan
    // said, but the plan's `toDial` is the grant the split and the pending-dial ledger hold.
    const stub = asking(9);
    const { e, dispatch } = engine({ strategyFor: stub.strategyFor });
    const plans: Array<number | undefined> = [];
    e.registerTickObserver((o) => { if (o.mode === 'full') plans.push(o.plan?.toDial); });
    await e.tickOnce('camp-1');
    expect(plans).toEqual([4]);
    expect(repos.contact.claimDialable).toHaveBeenCalledWith('camp-1', 4);
    expect(dispatch).toHaveBeenCalledTimes(4);
  });
});
