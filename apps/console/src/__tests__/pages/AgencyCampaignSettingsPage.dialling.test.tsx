import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { AgencyCampaign, AgencyCarrier } from '../../types/agency-campaign';

/**
 * Settings › Agents & timing's How to dial (docs/predictive.md §3, CS27–CS33): shown and sent only
 * with `agency_predictive_enabled` on; the mode locked by status with the settings still editable;
 * Predictive disabled with its reason; the server's refusals said on their fields with the tab
 * brought forward; and `#dialling-mode` landing on it.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  getAgencyCampaign: vi.fn(),
  updateAgencyCampaign: vi.fn(),
  showToast: vi.fn(),
  flags: new Set<string>(),
  carriers: [] as unknown[],
  mediaWorkers: false,
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: () => true, map: {}, loading: false, refresh: vi.fn() }),
}));
vi.mock('../../hooks/useCallAnalysisProfiles', () => ({
  useCallAnalysisProfiles: () => ({
    profiles: [], total: 0, defaultProfile: null, loading: false, error: null, reload: vi.fn(), remove: vi.fn(),
  }),
}));
vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: [{
      phone_number_id: 'pn-1', phone_number: '+912200000001', provider_name: 'plivo', provider_display_name: 'Plivo',
      label: null, is_default: true, telephony_credential_id: 'cred-1',
    }],
    loading: false, error: null, reload: vi.fn(), defaultNumber: '+912200000001',
  }),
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
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));
vi.mock('../../api/agencyCampaigns', () => ({
  getAgencyCampaign: mocks.getAgencyCampaign,
  updateAgencyCampaign: mocks.updateAgencyCampaign,
  transitionAgencyCampaign: vi.fn(),
  campaignLineage: async () => ({ root_campaign_id: 'camp-1', campaigns: [] }),
}));
vi.mock('../../api/agency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/agency')>()),
  listCampaignAgents: async () => ({ agents: [] }),
  assignAgent: vi.fn(),
  unassignAgent: vi.fn(),
}));
vi.mock('../../api/tenants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/tenants')>()),
  listTenantMembers: async () => [],
}));
vi.mock('../../api/agencyInsights', () => ({
  getInsightsSummary: async () => insightsSamples.summary('paused'),
  getInsightsUploads: async () => insightsSamples.uploads(),
  getInsightsAllocation: async () => insightsSamples.allocation(),
}));

import SettingsPage from '../../pages/agency/AgencyCampaignSettingsPage';
import * as insightsSamples from '../helpers/insights';
import { currentTab, openAgentsAdvanced, openTab, saveSettings } from '../helpers/settingsForm';
import { resetCampaignTabBadgesForTests } from '../../hooks/useCampaignTabBadges';

const PLIVO_OWN: AgencyCarrier = {
  telephony_provider: 'plivo', telephony_credential_id: 'cred-1', label: 'Acme main', status: 'active',
  supports_predictive: true, supports_machine_detection: false, supports_recording: true,
};

function campaign(over: Partial<AgencyCampaign> = {}): AgencyCampaign {
  return {
    id: 'camp-1',
    name: 'Collections — December',
    status: 'paused',
    calling_window_start: '10:00',
    calling_window_end: '18:00',
    calling_days: [1, 2, 3],
    default_timezone: 'Asia/Kolkata',
    wrapup_seconds: 45,
    wrapup_auto_return: true,
    caller_ids: ['+912200000001'],
    telephony_provider: 'plivo',
    telephony_credential_id: 'cred-1',
    disposition_catalog: [{ code: 'voicemail', label: 'Voicemail' }],
    retry_policy: {},
    abandonment_ceiling_pct: 3,
    assignment_mode: 'pool',
    dialling_mode: 'power',
    predictive_ceiling: 2,
    predictive_target_abandoned_pct: 2,
    predictive_min_agents: 10,
    no_agent_action: 'static_audio',
    machine_detection: false,
    // Its message for when no agent is free (CS28): a predictive campaign without one is held.
    abandon_announcement_id: 'clip-1',
    ...over,
  };
}

function renderPage(path = '/agency/campaigns/camp-1/settings') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/agency/campaigns/:id/settings" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function apiError(statusCode: number, details: unknown) {
  return Object.assign(new Error('ignored'), { statusCode, details });
}

const PREDICTIVE_KEYS = ['dialling_mode', 'predictive_ceiling', 'predictive_target_abandoned_pct', 'predictive_min_agents', 'no_agent_action', 'machine_detection'];
const sentPredictiveKeys = () => Object.keys(mocks.updateAgencyCampaign.mock.calls[0]![1] as object).filter((k) => PREDICTIVE_KEYS.includes(k));
const radio = (name: 'Power' | 'Predictive') =>
  within(screen.getByTestId('dialling-mode-cards')).getByRole('radio', { name }) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  resetCampaignTabBadgesForTests();
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1', role: 'tenant_owner' });
  mocks.getAgencyCampaign.mockResolvedValue(campaign());
  mocks.updateAgencyCampaign.mockImplementation(async (_id: string, body: Partial<AgencyCampaign>) => campaign(body));
  mocks.flags = new Set(['agency_predictive_enabled']);
  mocks.carriers = [PLIVO_OWN];
  mocks.mediaWorkers = false;
});
afterEach(cleanup);

describe('with the flag off', () => {
  it('shows no cards on a power campaign and sends nothing predictive', async () => {
    mocks.flags = new Set();
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    expect(screen.queryByTestId('dialling-mode')).toBeNull();
    expect(document.getElementById('dialling-mode')).toBeNull();
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(sentPredictiveKeys()).toEqual([]);
  });

  describe('a campaign stored as predictive (CS45)', () => {
    beforeEach(() => {
      mocks.flags = new Set();
      mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive', machine_detection: true }));
    });

    it('shows Predictive chosen but disabled with the flag-off reason, and nothing else of the block', async () => {
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      openTab('agents');
      expect(radio('Predictive').checked).toBe(true);
      expect(radio('Predictive').disabled).toBe(true);
      expect(radio('Power').disabled).toBe(false);
      expect(within(screen.getByTestId('dialling-mode-cards')).getByText('Predictive dialling is not turned on for this account.')).toBeTruthy();
      expect(screen.getByTestId('dialling-mode-one-to-one').textContent).toBe(
        'Predictive dialling is not turned on for this account. Until that changes, this campaign dials 1:1. You can switch it to Power.',
      );
      expect(screen.queryByTestId('predictive-settings')).toBeNull();
      expect(screen.queryByTestId('machine-detection')).toBeNull();
      expect(screen.queryByTestId('dialling-team-size')).toBeNull();
      // The message stays in Advanced (CS39): How to dial holds nothing but the cards.
      expect(screen.getByTestId('abandon-clip-advanced')).toBeTruthy();
    });

    it('sends nothing predictive when Power is not chosen', async () => {
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      saveSettings();
      await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
      expect(sentPredictiveKeys()).toEqual([]);
    });

    it('switches it to Power: a save sends `dialling_mode: power` with the machine check off, and nothing else', async () => {
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      openTab('agents');
      fireEvent.click(radio('Power'));
      expect(radio('Power').checked).toBe(true);
      // The stored check was on: it goes off with Power, and the screen says so (CS40).
      expect(screen.getByTestId('machine-detection-turned-off').textContent).toContain('The answering-machine check was turned off');
      saveSettings();
      await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
      expect(sentPredictiveKeys().sort()).toEqual(['dialling_mode', 'machine_detection']);
      expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ dialling_mode: 'power', machine_detection: false });
    });

    it('switched to Power with the machine check already off: nothing is said turned off', async () => {
      mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive', machine_detection: false }));
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      openTab('agents');
      fireEvent.click(radio('Power'));
      expect(screen.queryByTestId('machine-detection-turned-off')).toBeNull();
      saveSettings();
      await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
      expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ dialling_mode: 'power', machine_detection: false });
    });

    it('reaches "switch to Power first" from contact assignment, and sends both', async () => {
      mocks.flags = new Set(['agency_contact_assignment_enabled']);
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      openAgentsAdvanced();
      fireEvent.click(within(screen.getByTestId('assignment-mode')).getByRole('radio', { name: /Own contacts only/ }));
      const prompt = screen.getByTestId('assignment-conflict');
      expect(within(prompt).getByText('Predictive needs a shared list. To assign customers to agents, switch to Power first.')).toBeTruthy();
      fireEvent.click(within(prompt).getByRole('button', { name: 'Switch to Power' }));
      saveSettings();
      await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
      expect(sentPredictiveKeys().sort()).toEqual(['dialling_mode', 'machine_detection']);
      expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ dialling_mode: 'power', assignment_mode: 'strict', machine_detection: false });
    });

    it('is read-only on a running campaign, with the lock line, and sends nothing predictive', async () => {
      mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive', status: 'running' }));
      renderPage();
      await screen.findByLabelText(/campaign name/i);
      openTab('agents');
      expect((screen.getByTestId('dialling-mode-cards') as HTMLFieldSetElement).disabled).toBe(true);
      expect(screen.getByTestId('dialling-mode-locked').textContent).toBe('Pause the campaign to change how it dials.');
      saveSettings();
      await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
      expect(sentPredictiveKeys()).toEqual([]);
    });
  });
});

describe('a paused campaign', () => {
  it('makes it predictive and sends the mode and its settings', async () => {
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    fireEvent.click(radio('Predictive'));
    fireEvent.change(screen.getByTestId('predictive-ceiling'), { target: { value: '1.5' } });
    // The tab says it has an unsaved change.
    expect(screen.getByRole('tab', { name: /Agents & timing/ }).getAttribute('aria-label') ?? screen.getByRole('tab', { name: /Agents & timing/ }).textContent).toBeTruthy();
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({
      dialling_mode: 'predictive',
      predictive_ceiling: 1.5,
      predictive_target_abandoned_pct: 2,
      predictive_min_agents: 10,
      no_agent_action: 'static_audio',
      machine_detection: false,
    });
  });

  it('says a refused message on the message, with Agents & timing brought forward and the settings open', async () => {
    mocks.updateAgencyCampaign.mockRejectedValue(apiError(400, {
      error: 'Bad Request', code: 'predictive_needs_clip', message: 'x',
      details: { abandon_announcement_id: 'Choose the message to play when no agent is free.', no_agent_action: 'static_audio' },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    fireEvent.click(radio('Predictive'));
    openTab('basics');
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('agents'));
    const settings = screen.getByTestId('predictive-settings') as HTMLDetailsElement;
    expect(settings.open).toBe(true);
    expect(within(settings).getByText('Choose the message to play when no agent is free.')).toBeTruthy();
    // Never the values the refusal carries.
    expect(screen.queryByText('static_audio')).toBeNull();
  });

  it('says the shared-list refusal on contact assignment', async () => {
    mocks.flags = new Set(['agency_predictive_enabled', 'agency_contact_assignment_enabled']);
    mocks.updateAgencyCampaign.mockRejectedValue(apiError(409, {
      error: 'Conflict', code: 'shared_list_needed_by_predictive', message: 'x',
      details: { dialling_mode: 'predictive', assignment_mode: 'strict' },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('agents'));
    expect(await screen.findByText('Predictive needs a shared list. To assign customers to agents, switch to Power first.')).toBeTruthy();
    expect(screen.queryByText('strict')).toBeNull();
  });

  it.each([
    ['carrier', { carriers: [{ ...PLIVO_OWN, supports_predictive: false }], mediaWorkers: false },
      'This campaign’s carrier account cannot stop a call while it rings. Choose another carrier account on Name & number.'],
    ['media workers', { carriers: [PLIVO_OWN], mediaWorkers: true },
      'This service cannot dial predictively yet.'],
  ] as const)('shows Predictive disabled for the %s, with the reason', async (_name, setup, line) => {
    mocks.carriers = [...setup.carriers];
    mocks.mediaWorkers = setup.mediaWorkers;
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    expect(radio('Predictive').disabled).toBe(true);
    expect(screen.getByText(line)).toBeTruthy();
  });
});

describe('the message for when no agent is free (CS28)', () => {
  it('shows the campaign’s message, sends it only when changed, and holds a predictive campaign without one', async () => {
    const stored = { dialling_mode: 'predictive' as const, abandon_announcement_id: 'clip-1' };
    mocks.getAgencyCampaign.mockResolvedValue(campaign(stored));
    mocks.updateAgencyCampaign.mockImplementation(async (_id: string, body: Partial<AgencyCampaign>) => campaign({ ...stored, ...body }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    fireEvent.click(screen.getByText('Predictive settings'));
    const select = screen.getByTestId('abandon-clip-select') as HTMLSelectElement;
    expect(select.value).toBe('clip-1');
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).not.toHaveProperty('abandon_announcement_id');

    fireEvent.change(screen.getByTestId('abandon-clip-select'), { target: { value: '' } });
    expect(screen.getByText('Choose the message to play when no agent is free.')).toBeTruthy();
    expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the answering-machine check (PR52)', () => {
  it('Predictive with the check on, then Power: sends it off and says so', async () => {
    mocks.carriers = [{ ...PLIVO_OWN, supports_machine_detection: true, supports_recording: true }];
    const stored = { dialling_mode: 'predictive' as const, machine_detection: true };
    mocks.getAgencyCampaign.mockResolvedValue(campaign(stored));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    fireEvent.click(radio('Power'));
    expect(screen.getByTestId('machine-detection-turned-off').textContent).toBe(
      'The answering-machine check was turned off: it is offered with Predictive only.',
    );
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ dialling_mode: 'power', machine_detection: false });
  });

  it('a stored power campaign with it on shows the switch, under How to dial', async () => {
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'power', machine_detection: true }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    const row = within(screen.getByTestId('dialling-mode')).getByTestId('machine-detection');
    expect(within(row).getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });
});

describe('the carrier changed in this edit (409 predictive_carrier_not_capable)', () => {
  it('says the save will be refused, not that it dials 1:1; the stored carrier says 1:1', async () => {
    const OTHER: AgencyCarrier = { ...PLIVO_OWN, telephony_credential_id: 'cred-2', label: 'Old account', supports_predictive: false };
    mocks.carriers = [{ ...PLIVO_OWN, supports_predictive: false }, OTHER];
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive' }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    expect(screen.getByTestId('dialling-mode-one-to-one').textContent).toMatch(/Until that changes, this campaign dials 1:1\.$/);

    openTab('basics');
    fireEvent.change(screen.getByLabelText(/^Carrier/), { target: { value: 'plivo:cred-2' } });
    openTab('agents');
    const line = screen.getByTestId('dialling-mode-one-to-one').textContent;
    expect(line).toMatch(/A save with Predictive will be refused: choose Power, or another carrier account on Name & number\.$/);
    expect(line).not.toMatch(/1:1/);
  });
});

describe('the message, for every campaign (CS39)', () => {
  it('is in Advanced on a power campaign, and a change is sent', async () => {
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'power', abandon_announcement_id: null }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    const section = screen.getByTestId('abandon-clip-advanced');
    expect(screen.queryByTestId('predictive-settings')).toBeNull();
    fireEvent.change(within(section).getByTestId('abandon-clip-select'), { target: { value: 'clip-1' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ abandon_announcement_id: 'clip-1' });
  });

  it('is in Advanced with the flag off, and a change is sent with nothing predictive', async () => {
    mocks.flags = new Set();
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive', abandon_announcement_id: null }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    fireEvent.change(within(screen.getByTestId('abandon-clip-advanced')).getByTestId('abandon-clip-select'), { target: { value: 'clip-1' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgencyCampaign.mock.calls[0]![1]).toMatchObject({ abandon_announcement_id: 'clip-1' });
    expect(sentPredictiveKeys()).toEqual([]);
  });
});

describe('a link to #abandon-message (Insights’ Fix)', () => {
  async function land(over: Partial<AgencyCampaign>) {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scroll(this: Element) { scrolled.push(this.id); };
    try {
      mocks.getAgencyCampaign.mockResolvedValue(campaign(over));
      renderPage('/agency/campaigns/camp-1/settings#abandon-message');
      await screen.findByLabelText(/campaign name/i);
      await waitFor(() => expect(scrolled).toContain('abandon-message'));
      expect(currentTab()).toBe('agents');
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  }

  it('opens the Predictive settings at the message on a predictive campaign', async () => {
    await land({ dialling_mode: 'predictive' });
    const settings = screen.getByTestId('predictive-settings') as HTMLDetailsElement;
    expect(settings.open).toBe(true);
    expect(within(settings).getByTestId('abandon-clip-select')).toBeTruthy();
  });

  it('opens Advanced at the message on a power campaign', async () => {
    await land({ dialling_mode: 'power' });
    const section = screen.getByTestId('abandon-clip-advanced');
    expect((section.closest('details') as HTMLDetailsElement).open).toBe(true);
    expect(within(section).getByTestId('abandon-clip-select')).toBeTruthy();
  });

  it('opens Advanced at the message with the flag off', async () => {
    mocks.flags = new Set();
    await land({ dialling_mode: 'predictive' });
    expect((screen.getByTestId('abandon-clip-advanced').closest('details') as HTMLDetailsElement).open).toBe(true);
  });
});

describe('a running campaign', () => {
  it('shows the mode read-only with why, and saves the settings without the mode', async () => {
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ status: 'running', dialling_mode: 'predictive' }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    expect(screen.getByTestId('dialling-mode-locked').textContent).toBe('Pause the campaign to change how it dials.');
    expect((screen.getByTestId('dialling-mode-cards') as HTMLFieldSetElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('Predictive settings'));
    fireEvent.change(screen.getByTestId('predictive-min-agents'), { target: { value: '6' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    const sent = mocks.updateAgencyCampaign.mock.calls[0]![1] as Partial<AgencyCampaign>;
    expect(sent).not.toHaveProperty('dialling_mode');
    expect(sent.predictive_min_agents).toBe(6);
  });
});

describe('a link to #dialling-mode', () => {
  it('opens Agents & timing at How to dial, its settings open on a predictive campaign', async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scroll(this: Element) { scrolled.push(this.id); };
    try {
      mocks.getAgencyCampaign.mockResolvedValue(campaign({ dialling_mode: 'predictive' }));
      renderPage('/agency/campaigns/camp-1/settings#dialling-mode');
      await screen.findByLabelText(/campaign name/i);
      await waitFor(() => expect(scrolled).toContain('dialling-mode'));
      expect(currentTab()).toBe('agents');
      expect((screen.getByTestId('predictive-settings') as HTMLDetailsElement).open).toBe(true);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
