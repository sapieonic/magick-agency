import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { act } from '@testing-library/react';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';
import {
  ANALYSIS,
  applied,
  dropCsv,
  fillBasics,
  goToStep,
  renderPage,
  saveDraftButton,
  staffingHook,
} from './campaignBuilderFixtures';

/**
 * New campaign's rule editor (`docs/integrations.md` MV85–MV94, `docs/campaign-setup.md` CS22):
 * "Then send WhatsApp" on Purpose & buttons, and what Save as draft sends of the rules.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  getIngestLimits: vi.fn(),
  createAgencyCampaign: vi.fn(),
  updateAgencyCampaign: vi.fn(),
  isCapabilityEnabled: vi.fn(),
  trackConfigSaved: vi.fn(),
  useCallAnalysisProfiles: vi.fn(),
  applyStaffing: vi.fn(),
  flags: new Set<string>(),
  getIntegrationLink: vi.fn(),
  getIntegrationConnections: vi.fn(),
  getIntegrationTemplates: vi.fn(),
  getIntegrationAutomations: vi.fn(),
  getIntegrationAutomation: vi.fn(),
  uploadCustomerFile: vi.fn(),
  analyzeRosterColumns: vi.fn(),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));
vi.mock('../../api/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/integrations')>()),
  getIntegrationLink: mocks.getIntegrationLink,
  getIntegrationConnections: mocks.getIntegrationConnections,
  getIntegrationTemplates: mocks.getIntegrationTemplates,
  getIntegrationAutomations: mocks.getIntegrationAutomations,
  getIntegrationAutomation: mocks.getIntegrationAutomation,
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../analytics/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../analytics/events')>()),
  trackAgencyCampaignConfigSaved: mocks.trackConfigSaved,
}));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: mocks.isCapabilityEnabled, map: {}, loading: false, refresh: vi.fn() }),
}));
vi.mock('../../hooks/useCallAnalysisProfiles', () => ({
  useCallAnalysisProfiles: mocks.useCallAnalysisProfiles,
}));
// The caller-ID picker is a hard gate on this page: The API rejects a campaign with
// an empty `caller_ids`, so nothing downstream runs until one is chosen.
vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: [
      {
        phone_number_id: 'pn-1',
        phone_number: '+912200000001',
        provider_name: 'voicelink',
        provider_display_name: 'VoiceLink',
        label: 'Outbound 1',
        is_default: true,
      },
    ],
    loading: false,
    error: null,
    reload: vi.fn(),
    defaultNumber: '+912200000001',
  }),
}));
vi.mock('../../hooks/useCampaignStaffing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useCampaignStaffing')>()),
  useCampaignStaffing: () => staffingHook(mocks.applyStaffing),
}));
vi.mock('../../api/agencyCampaigns', () => ({
  getIngestLimits: mocks.getIngestLimits,
  uploadCustomerFile: mocks.uploadCustomerFile,
  analyzeRosterColumns: mocks.analyzeRosterColumns,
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

const PROFILES = [
  { id: 'prof-default', name: 'Standard summary', is_default: true },
  { id: 'prof-collections', name: 'Collections dimensions', is_default: false },
];


const save = () => fireEvent.click(saveDraftButton());
const sent = (call = 0) => mocks.updateAgencyCampaign.mock.calls[call]![1] as Record<string, unknown>;

beforeEach(() => {
  mocks.useTenant.mockReturnValue({ tenantId: 't1', accountId: 'a1', role: 'account_admin' });
  mocks.isCapabilityEnabled.mockReturnValue(true);
  mocks.useCallAnalysisProfiles.mockReturnValue({ profiles: [], loading: false, error: null });
  mocks.getIngestLimits.mockRejectedValue(new Error('not needed here'));
  mocks.createAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.updateAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.applyStaffing.mockResolvedValue(applied());
  mocks.flags = new Set(['agency_automations_enabled']);
  mocks.getIntegrationLink.mockResolvedValue({ link: { id: 'l-1', provider: 'magickvoice', status: 'connected' } });
  mocks.getIntegrationConnections.mockResolvedValue({ connections: [
    { id: 'conn_1', name: 'Collections', channel: 'whatsapp', status: 'active', active: true, phone_number: '+919800000001' },
  ] });
  mocks.getIntegrationTemplates.mockResolvedValue({ templates: [{
    id: 't1', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved', sendable: true, unsendable_reason: null,
    parameters: [{ variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: null }],
  }], variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomations.mockResolvedValue({ automations: [
    { id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z' },
  ], truncated: false, variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomation.mockResolvedValue({ automation: {
    id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z',
  } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openPurpose() {
  await renderPage();
  fillBasics();
  goToStep('Purpose & buttons');
  await act(async () => {});
}

describe('New campaign’s rule editor', () => {
  it('builds a WhatsApp message on a button and Save as draft sends it', async () => {
    await openPurpose();
    fireEvent.click(screen.getByTestId('button-edit-0'));
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Voicemail' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('WhatsApp number to send from'), { target: { value: 'conn_1' } });
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'payment_thanks\u0000en' } });
    fireEvent.change(screen.getByLabelText('Body {{1}}'), { target: { value: 'fact:agent_name' } });
    save();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    const rules = sent().automation_rules as Array<Record<string, unknown>>;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      trigger: { kind: 'call.dispositioned', codes: ['voicemail'] },
      action: { kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en', variables: { 1: { source: 'fact', fact: 'agent_name' } } },
    });
  // The first test here also loads New campaign itself: about 5 s run alone, at Vitest’s default.
  }, 30_000);

  it('adds a rule after each call, once per contact, and Save as draft sends it (MV176)', async () => {
    await openPurpose();
    fireEvent.click(screen.getByRole('button', { name: 'Add a rule after each call' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Then run'), { target: { value: 'auto_1' } });
    await act(async () => {});
    save();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(sent().automation_rules).toEqual([{
      id: expect.any(String), name: 'Automation after each call', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', variables: {} }, frequency: { mode: 'once_per_contact' },
      conditions: [{ fact: 'outcome_code', op: 'in', value: ['callback'] }, { fact: 'talk_seconds', op: 'gte', value: 1 }],
    }]);
  });

  it('holds Save as draft while a new message has no template', async () => {
    await openPurpose();
    fireEvent.click(screen.getByTestId('button-edit-0'));
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Voicemail' }));
    await act(async () => {});
    expect((saveDraftButton() as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.updateAgencyCampaign).not.toHaveBeenCalled();
  });

  it('sends the rules it lists with the account not linked (none here), and reads no lists', async () => {
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await openPurpose();
    fireEvent.click(screen.getByTestId('button-edit-0'));
    expect(screen.queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    save();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(sent().automation_rules).toEqual([]);
    expect(mocks.getIntegrationConnections).not.toHaveBeenCalled();
  });

  it('offers the roster’s kept columns for a customer value: not the phone column', async () => {
    mocks.uploadCustomerFile.mockResolvedValue({ s3_key: 'k', file_name: 'collections_aug.csv', dedupe_columns: [], file_size_bytes: 10 });
    mocks.analyzeRosterColumns.mockResolvedValue(ANALYSIS);
    await renderPage();
    fillBasics();
    goToStep('Customers');
    dropCsv();
    await waitFor(() => expect(mocks.analyzeRosterColumns).toHaveBeenCalled());
    await act(async () => {});
    goToStep('Purpose & buttons');
    await act(async () => {});
    fireEvent.click(screen.getByTestId('button-edit-0'));
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Voicemail' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'payment_thanks\u0000en' } });
    fireEvent.change(screen.getByLabelText('Body {{1}}'), { target: { value: 'contact' } });
    const column = screen.getByLabelText('Column for Body {{1}}') as HTMLSelectElement;
    expect(Array.from(column.options).map((o) => o.value)).toEqual(['', 'Full Name', 'TZ', 'Internal Score']);
  });

  it('sends no rules, and offers none, with the flag off', async () => {
    mocks.flags = new Set();
    await openPurpose();
    fireEvent.click(screen.getByTestId('button-edit-0'));
    expect(screen.queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    save();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect('automation_rules' in sent()).toBe(false);
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
  });

  it('an automation when the campaign completes, under Agents & timing › Advanced: held until one is picked, then sent by Save as draft (MV145)', async () => {
    await openPurpose();
    goToStep('Agents & timing');
    await act(async () => {});
    fireEvent.click(screen.getByText('Advanced settings (most campaigns don’t need these)'));
    const block = screen.getByTestId('campaign-automations');
    expect(block.textContent).not.toContain('Then send WhatsApp');
    fireEvent.click(screen.getByRole('button', { name: 'Then run automation when the campaign is completed' }));
    await act(async () => {});
    expect((saveDraftButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('MagickVoice automation to start'), { target: { value: 'auto_1' } });
    fireEvent.change(screen.getByLabelText('Name of a new value'), { target: { value: 'what' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add value' }));
    fireEvent.change(screen.getByLabelText('what'), { target: { value: 'fact:transition' } });
    save();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalled());
    expect(sent().automation_rules).toEqual([expect.objectContaining({
      trigger: { kind: 'campaign.completed' },
      action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', variables: { what: { source: 'fact', fact: 'transition' } } },
    })]);
  });
});
