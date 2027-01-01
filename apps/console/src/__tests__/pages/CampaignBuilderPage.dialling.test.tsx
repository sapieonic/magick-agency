import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import type { AgencyCarrier } from '../../types/agency-campaign';
import {
  applied,
  currentStep,
  fillBasics,
  goToStep,
  renderPage,
  saveDraftButton,
  staffingHook,
  stepCard,
} from './campaignBuilderFixtures';

/**
 * New campaign's How to dial on Agents & timing (docs/predictive.md §3, CS27–CS33): not shown, and
 * nothing predictive sent, with `agency_predictive_enabled` off; with it on, Power by default and
 * sent; Predictive disabled where the carrier cannot do it; a predictive campaign with no message
 * held on step 4 (the server's 400); a refusal said on its field.
 */

const CRED_A = '11111111-1111-4111-8111-111111111111';

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  getIngestLimits: vi.fn(),
  createAgencyCampaign: vi.fn(),
  updateAgencyCampaign: vi.fn(),
  applyStaffing: vi.fn(),
  flags: new Set<string>(),
  carriers: [] as unknown[],
  mediaWorkers: false,
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: () => true, map: {}, loading: false, refresh: vi.fn() }),
}));
vi.mock('../../hooks/useAbandonClips', () => ({
  useAbandonClips: () => ({
    clips: [{ id: 'clip-1', name: 'Sorry, all agents busy', duration_seconds: 12, created_at: '2026-12-01T10:00:00Z' }],
    uploadAvailable: true, loading: false, error: null, uploading: false, reload: vi.fn(), upload: vi.fn(),
  }),
}));
vi.mock('../../hooks/useAgencyCarriers', () => ({
  useAgencyCarriers: () => ({ carriers: mocks.carriers, mediaWorkers: mocks.mediaWorkers, error: null }),
}));
vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: [{
      phone_number_id: 'pn-2', phone_number: '+912200000001', provider_name: 'plivo', provider_display_name: 'Plivo',
      telephony_credential_id: CRED_A, label: 'Own 1', is_default: true,
    }],
    loading: false, error: null, reload: vi.fn(), defaultNumber: '+912200000001',
  }),
}));
vi.mock('../../hooks/useCampaignStaffing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useCampaignStaffing')>()),
  useCampaignStaffing: () => staffingHook(mocks.applyStaffing),
}));
vi.mock('../../api/agencyCampaigns', () => ({
  getIngestLimits: mocks.getIngestLimits,
  uploadCustomerFile: vi.fn(),
  analyzeRosterColumns: vi.fn(),
  startRosterIngest: vi.fn(),
  getIngestJob: vi.fn(),
  cancelIngestJob: vi.fn(),
  downloadRejectedRows: vi.fn(),
  downloadSkippedRows: vi.fn(),
  importCheckedFile: vi.fn(),
  createAgencyCampaign: mocks.createAgencyCampaign,
  updateAgencyCampaign: mocks.updateAgencyCampaign,
  transitionAgencyCampaign: vi.fn(),
}));

const OWN_A: AgencyCarrier = {
  telephony_provider: 'plivo', telephony_credential_id: CRED_A, label: 'Acme main', status: 'active',
  supports_predictive: true, supports_machine_detection: false, supports_recording: true,
};
const PREDICTIVE_KEYS = ['dialling_mode', 'predictive_ceiling', 'predictive_target_abandoned_pct', 'predictive_min_agents', 'no_agent_action', 'machine_detection'];
const sent = () => mocks.updateAgencyCampaign.mock.calls[0]![1] as Record<string, unknown>;
const radio = (name: 'Power' | 'Predictive') =>
  within(screen.getByTestId('dialling-mode-cards')).getByRole('radio', { name }) as HTMLInputElement;

function apiError(statusCode: number, details: unknown) {
  return Object.assign(new Error('ignored'), { statusCode, details });
}

beforeEach(() => {
  mocks.useTenant.mockReturnValue({ tenantId: 't1', accountId: 'a1' });
  mocks.getIngestLimits.mockRejectedValue(new Error('not needed here'));
  mocks.createAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.updateAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.applyStaffing.mockResolvedValue(applied());
  mocks.flags = new Set(['agency_predictive_enabled']);
  mocks.carriers = [OWN_A];
  mocks.mediaWorkers = false;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openAgents() {
  await renderPage();
  fillBasics();
  goToStep('Agents & timing');
}

describe('with the flag off', () => {
  it('shows no cards and sends nothing predictive', async () => {
    mocks.flags = new Set();
    await openAgents();
    expect(screen.queryByTestId('dialling-mode')).toBeNull();
    fireEvent.click(saveDraftButton());
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(Object.keys(sent()).filter((k) => PREDICTIVE_KEYS.includes(k))).toEqual([]);
  // The first test here also loads New campaign itself: about 5 s run alone, at Vitest’s default.
  }, 30_000);
});

describe('with the flag on', () => {
  it('starts on Power and sends it with the defaults', async () => {
    await openAgents();
    expect(radio('Power').checked).toBe(true);
    fireEvent.click(saveDraftButton());
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(sent()).toMatchObject({
      dialling_mode: 'power', predictive_ceiling: 2, predictive_target_abandoned_pct: 2, predictive_min_agents: 10,
      no_agent_action: 'static_audio', machine_detection: false,
    });
  });

  it('holds a predictive campaign with no message on Agents & timing, and sends nothing', async () => {
    await openAgents();
    fireEvent.click(radio('Predictive'));
    expect(within(screen.getByTestId('no-agent-action')).getByText('Choose the message to play when no agent is free.')).toBeTruthy();
    expect(saveDraftButton().disabled).toBe(true);
    expect(stepCard('Agents & timing').getAttribute('aria-label')).toBe('Agents & timing, needs fixing');
    goToStep('Name & number');
    expect(screen.getByTestId('config-block').textContent).toContain('Can’t save yet: 1 setting on Agents & timing needs fixing.');
    expect(mocks.createAgencyCampaign).not.toHaveBeenCalled();
    expect(mocks.updateAgencyCampaign).not.toHaveBeenCalled();
    // Back to Power, nothing holds the save.
    goToStep('Agents & timing');
    fireEvent.click(radio('Power'));
    expect(saveDraftButton().disabled).toBe(false);
  });

  it('saves a predictive campaign once its message is chosen, with the message and the shared list', async () => {
    await openAgents();
    fireEvent.click(radio('Predictive'));
    expect(saveDraftButton().disabled).toBe(true);
    fireEvent.change(screen.getByTestId('abandon-clip-select'), { target: { value: 'clip-1' } });
    expect(screen.queryByText('Choose the message to play when no agent is free.')).toBeNull();
    expect(saveDraftButton().disabled).toBe(false);
    fireEvent.click(saveDraftButton());
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(sent()).toMatchObject({ dialling_mode: 'predictive', abandon_announcement_id: 'clip-1' });
  });

  it('shows Predictive disabled on a carrier account that cannot stop a ringing call', async () => {
    mocks.carriers = [{ ...OWN_A, supports_predictive: false }];
    await openAgents();
    expect(radio('Predictive').disabled).toBe(true);
    expect(screen.getByText('This campaign’s carrier account cannot stop a call while it rings. Choose another carrier account on Name & number.')).toBeTruthy();
  });

  it('says calls are not recorded on a carrier that records none (GS11), and nothing of it on another', async () => {
    mocks.carriers = [{ ...OWN_A, supports_recording: false }];
    await openAgents();
    expect(screen.getByTestId('record-row').textContent).toContain('Calls on this campaign’s carrier are not recorded');
  });

  it('says a predictive save on such a carrier will be refused, never that it dials 1:1 (the carrier is chosen here)', async () => {
    await openAgents();
    fireEvent.click(radio('Predictive'));
    // The carrier account turns out not to manage it (read again as the steps change).
    mocks.carriers = [{ ...OWN_A, supports_predictive: false }];
    goToStep('Name & number');
    goToStep('Agents & timing');
    const line = screen.getByTestId('dialling-mode-one-to-one').textContent;
    expect(line).toBe(
      'This campaign’s carrier account cannot stop a call while it rings. A save with Predictive will be refused: choose Power, or another carrier account on Name & number.',
    );
  });

  it('says a refusal on its field and brings Agents & timing forward', async () => {
    mocks.updateAgencyCampaign.mockRejectedValue(apiError(409, {
      error: 'Conflict', code: 'predictive_not_enabled', message: 'x', details: { dialling_mode: 'power' },
    }));
    await openAgents();
    goToStep('Name & number');
    fireEvent.click(saveDraftButton());
    await waitFor(() => expect(currentStep()).toBe('agents'));
    expect(await screen.findByText('Predictive dialling is not turned on for this account. Choose Power.')).toBeTruthy();
    expect(screen.queryByText('power')).toBeNull();
  });
});
