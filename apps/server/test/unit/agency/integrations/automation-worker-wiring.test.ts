import { describe, it, expect, vi, beforeEach } from 'vitest';

// The automation worker's default injections (docs/integrations.md §8, MV36): the gate is the
// `agency_automations_enabled` flag for the run's tenant AND account, and the key is the live link's.

const flagIsEnabled = vi.fn();
const openKey = vi.fn();

vi.mock('../../../../src/config/index.js', () => ({
  config: {
    agency: { magickvoice: { transport: 'fake', baseUrl: 'http://localhost:1', timeoutMs: 1000 } },
    telephonyCredentials: {},
    redis: { keyPrefix: '' },
  },
}));
vi.mock('../../../../src/feature-flags/index.js', () => ({
  FLAGS: { agency_automations_enabled: { key: 'agency_automations_enabled' } },
  getFeatureFlagService: () => ({ isEnabled: flagIsEnabled }),
}));
vi.mock('../../../../src/agency/integrations/integration-link-service.js', () => ({
  IntegrationLinkService: class { openKey = openKey; },
  MAGICKVOICE_PROVIDER: 'magickvoice',
  toWireLink: () => ({}),
}));
vi.mock('../../../../src/telephony/credentials/index.js', () => ({ buildSealerFromConfig: () => null }));
vi.mock('../../../../src/db/repositories/agency.repository.js', () => ({ agencyIntegrationLinkRepository: {} }));

const { defaultAutomationWorkerDeps, FakeIntegrationTransport } = await import('../../../../src/agency/integrations/index.js');

describe('defaultAutomationWorkerDeps', () => {
  beforeEach(() => { flagIsEnabled.mockReset(); openKey.mockReset(); });

  it('asks the agency_automations_enabled flag for the tenant and the account', async () => {
    flagIsEnabled.mockResolvedValue(true);
    expect(await defaultAutomationWorkerDeps().isEnabled('t1', 'a1')).toBe(true);
    expect(flagIsEnabled).toHaveBeenCalledWith({ key: 'agency_automations_enabled' }, { tenantId: 't1', accountId: 'a1' });
  });

  it('resolves the key from the live link, and null when there is none', async () => {
    openKey.mockResolvedValueOnce({ link: {}, apiKey: 'mvk_live_' + 'a'.repeat(40) }).mockResolvedValueOnce(null);
    const deps = defaultAutomationWorkerDeps();
    expect(await deps.resolveApiKey('t1', 'a1')).toBe('mvk_live_' + 'a'.repeat(40));
    expect(openKey).toHaveBeenCalledWith({ tenantId: 't1', accountId: 'a1' });
    expect(await deps.resolveApiKey('t1', 'a2')).toBeNull();
  });

  it('sends through the configured transport (the fake, here)', () => {
    expect(defaultAutomationWorkerDeps().transport).toBeInstanceOf(FakeIntegrationTransport);
  });
});
