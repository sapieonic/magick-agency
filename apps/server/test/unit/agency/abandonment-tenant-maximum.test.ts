import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * SEC17 and SEC18 (docs/security.md §1.2): an account admin sets a campaign's pause limit
 * (`abandonment_ceiling_pct`) at most to the tenant's maximum, 10% unless a super admin raised
 * it; a campaign stored above it still saves its other settings, and runs at the maximum: the
 * guardrail pauses at it, and the predictive brake's target stays under it.
 */

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const mocks = vi.hoisted(() => ({ pauseForAbandonment: vi.fn(), auditLog: vi.fn() }));

vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyCampaignRepository: { pauseForAbandonment: mocks.pauseForAbandonment },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: mocks.auditLog } }));

import { AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT } from '@magick-agency/contracts/agency';
import type { AgencyAbandonmentWindowRow } from '@magick-agency/domain/abandonment-predicate';
import { validateAgencyCampaignConfig } from '../../../src/agency/campaign-config.js';
import {
  clipToTenantMaximum,
  enforceAbandonmentCeiling,
  resetAbandonmentClipLog,
} from '../../../src/agency/abandonment-guardrail.js';
import { brakeSettingsOf } from '../../../src/agency/pacing/predictive-pacing-state.js';
import { effectiveAbandonmentLimits } from '../../../src/dialling-policy/abandonment.js';
import { resetDiallingPolicyReader, setDiallingPolicyReader } from '../../../src/seams/dialling-policy.js';
import type { TenantDiallingPolicy } from '../../../src/dialling-policy/policy.js';

function policy(maxAbandonmentCeilingPct: number): TenantDiallingPolicy {
  return {
    callingCeiling: { start: '08:00', end: '19:00' },
    allowedCallingCodes: ['91'],
    maxAbandonmentCeilingPct,
    dialledCallingCodes: [],
  };
}

function useMaxima(byTenant: Record<string, number | Error>): void {
  setDiallingPolicyReader({
    forTenant: async (tenantId) => {
      const max = byTenant[tenantId];
      if (max instanceof Error) throw max;
      return policy(max ?? AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT);
    },
    noteDialledCode: async () => false,
  });
}

function row(patch: Partial<AgencyAbandonmentWindowRow> = {}): AgencyAbandonmentWindowRow {
  return { tenant_id: 't1', campaign_id: 'camp-1', answered: 100, abandoned: 12, status: 'running', ceiling_pct: 15, ...patch };
}

afterEach(() => {
  resetDiallingPolicyReader();
  resetAbandonmentClipLog();
});

describe('SEC17: the most an account admin may set', () => {
  const issues = (body: Record<string, unknown>, max: number, stored?: number) =>
    validateAgencyCampaignConfig(body, stored === undefined ? {} : { abandonment_ceiling_pct: stored }, {
      maxAbandonmentCeilingPct: max,
    });

  it('the platform maximum is 10%', () => {
    expect(AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT).toBe(10);
  });

  it('accepts up to the maximum and refuses above it, saying what the maximum is', () => {
    expect(issues({ abandonment_ceiling_pct: 10 }, 10)).toEqual([]);
    expect(issues({ abandonment_ceiling_pct: 3 }, 10)).toEqual([]);
    expect(issues({ abandonment_ceiling_pct: 10.5 }, 10)).toEqual([{
      field: 'abandonment_ceiling_pct',
      message: 'The pause limit can be at most 10% for your organisation. Ask your platform administrator if you need it higher.',
    }]);
  });

  it('a super admin\'s raise lets the account set up to it', () => {
    expect(issues({ abandonment_ceiling_pct: 15 }, 20)).toEqual([]);
    expect(issues({ abandonment_ceiling_pct: 25 }, 20)).toHaveLength(1);
  });

  it('a stored value above the maximum is accepted unchanged, so the campaign\'s other settings still save', () => {
    expect(issues({ abandonment_ceiling_pct: 15 }, 10, 15)).toEqual([]);
    // Changed to another value above the maximum: refused.
    expect(issues({ abandonment_ceiling_pct: 14 }, 10, 15)).toHaveLength(1);
  });

  it('without a maximum (no tenant in hand) only the column\'s own bounds apply', () => {
    expect(validateAgencyCampaignConfig({ abandonment_ceiling_pct: 50 })).toEqual([]);
    expect(validateAgencyCampaignConfig({ abandonment_ceiling_pct: 101 })).toHaveLength(1);
  });
});

describe('SEC18: effectiveAbandonmentLimits', () => {
  it('the ceiling is the lower of the campaign\'s and the tenant\'s, and says when it clipped', () => {
    expect(effectiveAbandonmentLimits(3, 2, 10)).toEqual({ ceilingPct: 3, targetPct: 2, clipped: false });
    expect(effectiveAbandonmentLimits(15, 2, 10)).toEqual({ ceilingPct: 10, targetPct: 2, clipped: true });
  });

  it('a target the clipped ceiling no longer sits above is put at two thirds of it', () => {
    expect(effectiveAbandonmentLimits(15, 12, 9)).toEqual({ ceilingPct: 9, targetPct: 6, clipped: true });
  });
});

describe('SEC18: the guardrail pauses at the tenant\'s maximum', () => {
  beforeEach(() => {
    mocks.pauseForAbandonment.mockReset();
    mocks.auditLog.mockReset();
  });

  it('clips a campaign above the maximum, and leaves one under it alone', async () => {
    useMaxima({ t1: 10, t2: 20 });
    const clipped = await clipToTenantMaximum([
      row(),
      row({ campaign_id: 'camp-2', ceiling_pct: 3 }),
      row({ tenant_id: 't2', campaign_id: 'camp-3', ceiling_pct: 15 }),
      row({ campaign_id: 'gone', ceiling_pct: null, status: null }),
    ]);
    expect(clipped.map((r) => [r.campaign_id, r.ceiling_pct])).toEqual([
      ['camp-1', 10], ['camp-2', 3], ['camp-3', 15], ['gone', null],
    ]);
  });

  it('a 12% rate on a 15% campaign of a 10% tenant pauses, and the audit names the limit it ran at', async () => {
    useMaxima({ t1: 10 });
    mocks.pauseForAbandonment.mockResolvedValue({ tenant_id: 't1', account_id: 'a1' });
    const paused = await enforceAbandonmentCeiling([row()]);
    expect(paused).toEqual([{ tenant_id: 't1', campaign_id: 'camp-1', measured_pct: 12, ceiling_pct: 10 }]);
    expect(mocks.pauseForAbandonment).toHaveBeenCalledWith('camp-1', 12);
    expect(mocks.auditLog.mock.calls[0]![0].eventData).toMatchObject({ measured_pct: 12, ceiling_pct: 10 });
  });

  it('a raised tenant runs the campaign at its own limit', async () => {
    useMaxima({ t1: 20 });
    expect(await enforceAbandonmentCeiling([row()])).toEqual([]);
    expect(mocks.pauseForAbandonment).not.toHaveBeenCalled();
  });

  it('a tenant whose maximum cannot be read is held to the platform\'s, never left unclipped', async () => {
    useMaxima({ t1: new Error('db down') });
    mocks.pauseForAbandonment.mockResolvedValue({ tenant_id: 't1', account_id: 'a1' });
    expect(await enforceAbandonmentCeiling([row()])).toHaveLength(1);
  });
});

describe('SEC18: the predictive brake\'s target stays under the clipped limit', () => {
  const campaign = {
    predictive_ceiling: 2,
    predictive_target_abandoned_pct: 12,
    predictive_min_agents: 3,
    abandonment_ceiling_pct: 15,
  };

  it('a target above the clipped limit is put at two thirds of it', () => {
    expect(brakeSettingsOf(campaign, 9).targetAbandonedPct).toBe(6);
  });

  it('a target already under it is kept, and without a maximum the campaign\'s own is read', () => {
    expect(brakeSettingsOf({ ...campaign, predictive_target_abandoned_pct: 2 }, 10).targetAbandonedPct).toBe(2);
    expect(brakeSettingsOf(campaign).targetAbandonedPct).toBe(12);
  });
});
