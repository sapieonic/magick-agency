import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import type { AgencyCampaign } from '../../types/agency-campaign';
import type { TenantMember } from '../../types/team';

/**
 * Campaign settings › Purpose & buttons › the rule editor (`docs/integrations.md` MV85–MV94), at
 * the PAGE level: what the save sends, what holds it, and where its refusal lands.
 *
 * (The harness is the page test's.) Campaign settings, at the PAGE level.
 *
 * The point of this page is the round trip: `configFromCampaign` was written and
 * tested for a lossless load, then had no production caller for the whole life
 * of the feature. A unit test of that helper stayed green the entire time and
 * proved nothing about an operator's ability to change a calling window. So
 * every assertion here goes through the page.
 *
 * The page is the four setup steps as tabs (CS1): a test opens the tab a field is on, and
 * Agents & timing's Advanced fold for one inside it, before it reads the field by its role.
 */

const mocks = vi.hoisted(() => ({
  transitionAgencyCampaign: vi.fn(),
  useTenant: vi.fn(),
  getAgencyCampaign: vi.fn(),
  updateAgencyCampaign: vi.fn(),
  showToast: vi.fn(),
  isCapabilityEnabled: vi.fn(),
  useCallAnalysisProfiles: vi.fn(),
  getInsightsSummary: vi.fn(),
  getInsightsUploads: vi.fn(),
  getInsightsAllocation: vi.fn(),
  listCampaignAgents: vi.fn(),
  assignAgent: vi.fn(),
  unassignAgent: vi.fn(),
  listTenantMembers: vi.fn(),
  flags: new Set<string>(),
  getIntegrationLink: vi.fn(),
  getIntegrationConnections: vi.fn(),
  getIntegrationTemplates: vi.fn(),
  getIntegrationAutomations: vi.fn(),
  getIntegrationAutomation: vi.fn(),
  getCampaignAutomationChecks: vi.fn(),
}));
vi.mock('../../api/automationRuns', () => ({ getCampaignAutomationChecks: mocks.getCampaignAutomationChecks }));
vi.mock('../../api/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/integrations')>()),
  getIntegrationLink: mocks.getIntegrationLink,
  getIntegrationConnections: mocks.getIntegrationConnections,
  getIntegrationTemplates: mocks.getIntegrationTemplates,
  getIntegrationAutomations: mocks.getIntegrationAutomations,
  getIntegrationAutomation: mocks.getIntegrationAutomation,
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({
    isEnabled: mocks.isCapabilityEnabled,
    map: {},
    loading: false,
    refresh: vi.fn(),
  }),
}));
vi.mock('../../hooks/useCallAnalysisProfiles', () => ({
  useCallAnalysisProfiles: mocks.useCallAnalysisProfiles,
}));
vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: [
      {
        phone_number_id: 'pn-1',
        phone_number: '+912200000001',
        provider_name: 'voicelink',
        provider_display_name: 'VoiceLink',
        label: null,
        is_default: true,
      },
    ],
    loading: false,
    error: null,
    reload: vi.fn(),
    defaultNumber: '+912200000001',
  }),
}));
// One carrier account (the service's own): the carrier choice stays hidden here; its
// cases are in `AgencyCampaignSettingsPage.carrier.test.tsx`.
vi.mock('../../hooks/useAgencyCarriers', () => ({
  useAgencyCarriers: () => ({
    carriers: [{ telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', supports_predictive: false, supports_machine_detection: false }],
    error: null,
  }),
}));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));
vi.mock('../../api/agencyCampaigns', () => ({
  getAgencyCampaign: mocks.getAgencyCampaign,
  updateAgencyCampaign: mocks.updateAgencyCampaign,
  // The campaign header above the form: its lifecycle controls and lineage strip.
  transitionAgencyCampaign: mocks.transitionAgencyCampaign,
  campaignLineage: async () => ({ root_campaign_id: 'camp-1', campaigns: [] }),
}));
// Who calls (CS10): the campaign's staffing and the team it is picked from.
vi.mock('../../api/agency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/agency')>()),
  listCampaignAgents: mocks.listCampaignAgents,
  assignAgent: mocks.assignAgent,
  unassignAgent: mocks.unassignAgent,
}));
vi.mock('../../api/tenants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/tenants')>()),
  listTenantMembers: mocks.listTenantMembers,
}));
// The lifecycle and upload history (IN13), and the tab bar's overdue-callbacks badge.
vi.mock('../../api/agencyInsights', () => ({
  getInsightsSummary: mocks.getInsightsSummary,
  getInsightsUploads: mocks.getInsightsUploads,
  getInsightsAllocation: mocks.getInsightsAllocation,
}));

function campaign(over: Partial<AgencyCampaign> = {}): AgencyCampaign {
  return {
    id: 'camp-1',
    name: 'Collections — August',
    status: 'paused',
    calling_window_start: '10:00',
    calling_window_end: '18:00',
    calling_days: [1, 2, 3],
    default_timezone: 'Asia/Kolkata',
    wrapup_seconds: 45,
    wrapup_auto_return: false,
    caller_ids: ['+912200000001'],
    disposition_catalog: [
      { code: 'voicemail', label: 'Voicemail' },
      { code: 'callback', label: 'Callback', requires_datetime: true },
      { code: 'do_not_call', label: 'Do not call', suppress: true },
    ],
    retry_policy: {},
    ...over,
  };
}

/** Stands in for search: a push navigation from outside the page. */
function JumpTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(to)}>Jump</button>;
}

function HashProbe() {
  return <span data-testid="location-hash">{useLocation().hash}</span>;
}

function renderPage(path = '/agency/campaigns/camp-1/settings') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/agency/campaigns/:id/settings" element={<><SettingsPage /><HashProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

import SettingsPage from '../../pages/agency/AgencyCampaignSettingsPage';
import {
  agentsAdvanced,
  callerIdBox,
  currentTab,
  openAgentsAdvanced,
  openTab,
  saveSettings,
  settingsTab,
  tabPanel,
} from '../helpers/settingsForm';
import { CAMPAIGN_SETTINGS_SECTIONS } from '../../utils/campaignSettingsSections';
import * as insightsSamples from '../helpers/insights';
import { resetCampaignTabBadgesForTests } from '../../hooks/useCampaignTabBadges';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.useTenant.mockReturnValue({
    tenantId: 'tenant-1',
    accountId: 'account-1',
    role: 'tenant_owner',
  });
  mocks.getAgencyCampaign.mockResolvedValue(campaign());
  mocks.updateAgencyCampaign.mockImplementation(async (_id, body) => campaign(body));
  mocks.flags = new Set();
  mocks.getInsightsSummary.mockResolvedValue(insightsSamples.summary('running'));
  mocks.getInsightsUploads.mockResolvedValue(insightsSamples.uploads());
  mocks.getInsightsAllocation.mockResolvedValue(insightsSamples.allocation());
  mocks.listCampaignAgents.mockResolvedValue({ agents: [] });
  mocks.listTenantMembers.mockResolvedValue([]);
  mocks.assignAgent.mockResolvedValue(undefined);
  mocks.unassignAgent.mockResolvedValue(undefined);
  // The bar's badge counts are shared for 30 s; each test reads its own.
  resetCampaignTabBadgesForTests();
  mocks.getCampaignAutomationChecks.mockResolvedValue({ rules: [] });
  mocks.getIntegrationLink.mockResolvedValue({ link: { id: 'l-1', provider: 'magickvoice', status: 'connected' } });
  mocks.getIntegrationConnections.mockResolvedValue({ connections: [
    { id: 'conn_1', name: 'Collections', channel: 'whatsapp', status: 'active', active: true, phone_number: '+919800000001' },
  ] });
  mocks.getIntegrationTemplates.mockResolvedValue({ templates: [
    {
      id: 't1', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved', sendable: true, unsendable_reason: null,
      parameters: [
        { variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: 'Ravi' },
        { variable: '2', label: 'Body {{2}}', component: 'body', type: 'text', example: '20 Nov' },
      ],
    },
  ], variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomations.mockResolvedValue({
    automations: [
      { id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: ['customer_name'], updated_at: '2026-11-01T10:00:00.000Z' },
      { id: 'auto_old', name: 'Old flow', status: 'paused', selectable: false, unselectable_reason: 'paused', event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z' },
    ],
    truncated: false,
    variables: automationVariableCatalogue(),
  });
  mocks.getIntegrationAutomation.mockImplementation(async (id: string) => ({
    automation: { id, name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: ['customer_name'], updated_at: '2026-11-01T10:00:00.000Z' },
  }));
  // Governance fails OPEN, so the default posture here is every capability on —
  // matching a tenant whose map simply doesn't mention these keys.
  mocks.isCapabilityEnabled.mockReturnValue(true);
  mocks.useCallAnalysisProfiles.mockReturnValue({
    profiles: [
      { id: 'prof-1', name: 'Collections QA', is_default: true },
      { id: 'prof-2', name: 'Compliance spot-check', is_default: false },
    ],
    total: 2,
    defaultProfile: { id: 'prof-1', name: 'Collections QA', is_default: true },
    loading: false,
    error: null,
    reload: vi.fn(),
    remove: vi.fn(),
  });
});

/** Turn a named set of capabilities off; everything else stays fail-open. */
function capabilitiesOff(...off: string[]) {
  mocks.isCapabilityEnabled.mockImplementation((key: string) => !off.includes(key));
}

/** Shaped like the `ApiError` the client throws. */
function apiError(statusCode: number, details: unknown) {
  return Object.assign(new Error('ignored'), { statusCode, details });
}

afterEach(cleanup);

const AUTOMATIONS = 'agency_automations_enabled';

const THANK: AgencyAutomationRule = {
  id: 'thank_payers',
  name: 'Thank payers',
  enabled: true,
  call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['voicemail'] },
  action: {
    kind: 'whatsapp_template',
    connection_id: 'conn_1',
    template_name: 'payment_thanks',
    language: 'en',
    variables: { 1: { source: 'contact_field', field: 'name' }, 2: { source: 'fact', fact: 'agent_name' } },
  },
};

/** Over two outcomes: a rule the editor does not edit (MV86), sent back as it came. */
const RUN_AUTOMATION: AgencyAutomationRule = {
  id: 'start_flow',
  name: 'Start the dues flow',
  enabled: true,
  call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['callback', 'voicemail'] },
  action: { kind: 'run_automation', automation_id: 'auto_42', variables: {} },
};

async function openPurpose() {
  await screen.findByLabelText(/campaign name/i);
  openTab('purpose');
  await act(async () => {});
}

const purpose = () => within(tabPanel('purpose'));

describe('campaign settings — the rule editor', () => {
  it('sends the rules whole with the flag on and the account linked, the edited rule keeping its id and the run_automation rule unchanged', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, RUN_AUTOMATION] }));
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    await act(async () => {});
    fireEvent.change(purpose().getByLabelText('Body {{2}} (example: 20 Nov)'), { target: { value: 'fact:campaign_name' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    const body = mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: AgencyAutomationRule[] };
    expect(body.automation_rules).toEqual([
      { ...THANK, action: { ...THANK.action, variables: { 1: { source: 'contact_field', field: 'name' }, 2: { source: 'fact', fact: 'campaign_name' } } } },
      RUN_AUTOMATION,
    ]);
  });

  /*
    The rules a campaign may hold from before "After each call" (MV162, MV165): none says how often,
    or `leave_out`. Opened in the editor and the campaign saved for something else, each goes back
    byte for byte but for its automation's name, which the save adds (MV181): nothing here may
    start a rule running less often, or sending less, by itself. Nor does opening them ask to save.
  */
  it('rules saved before "how often" existed go back byte for byte, their editors opened, when something else is saved', async () => {
    const old = (over: Partial<AgencyAutomationRule>): AgencyAutomationRule => ({
      id: 'old_button', name: 'Old one', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['voicemail'] },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: { customer_name: { source: 'contact_field', field: 'name' }, 'header.name': { source: 'literal', value: 'x' } } },
      ...over,
    });
    const stored = [
      old({}),
      old({ id: 'old_unanswered', trigger: { kind: 'call.unanswered', outcomes: ['busy'] } }),
      old({ id: 'old_finished', trigger: { kind: 'call.finished' }, conditions: [{ fact: 'attempt_number', op: 'in', value: [1, 2] }] }),
      THANK,
      RUN_AUTOMATION,
    ];
    // The name is the action's last key; ‘auto_42’ is not on the list, so it gets none.
    const named = JSON.stringify(stored.map((rule) => (rule.action.kind === 'run_automation' && rule.action.automation_id === 'auto_1'
      ? { ...rule, action: { ...rule.action, automation_name: 'Dues flow' } }
      : rule)));
    mocks.flags = new Set([AUTOMATIONS]);
    // It reads details none of them sends, and was made for Agency: a difference to show, not to write.
    mocks.getIntegrationAutomation.mockResolvedValue({
      automation: {
        id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z',
        source: 'agency_call',
        summary: { state: 'ready', lines: [{ text: 'Sends WhatsApp from Sales phone', depth: 0 }], problems: [], inputs: [{ name: 'customer_number', label: 'Customer’s number', fill: 'auto', fact: 'customer_number', steps: [0] }] },
      },
    });
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: stored }));
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    fireEvent.click(purpose().getByRole('button', { name: 'Edit the rule Old one' }));
    await act(async () => {});
    expect(purpose().getAllByLabelText('How often').map((el) => (el as HTMLSelectElement).value)).toEqual(expect.arrayContaining(['every_call']));
    expect(purpose().getAllByText(/This automation now also needs Customer’s number/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('unsaved-changes-bar')).toBeNull();
    fireEvent.change(screen.getByLabelText(/campaign name/i), { target: { value: 'Renamed' } });
    expect(screen.getByTestId('unsaved-changes-bar').textContent).toContain('1 unsaved change');
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect(JSON.stringify((mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: unknown }).automation_rules)).toBe(named);
  });

  it('another automation picked goes with its own name, never the last one’s; an automation picked and put back asks for no save (MV181)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    const listed = (id: string, name: string) => ({
      id, name, status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z',
    });
    mocks.getIntegrationAutomations.mockResolvedValue({
      automations: [listed('auto_1', 'Dues flow'), listed('auto_2', 'Second flow')], truncated: false, variables: automationVariableCatalogue(),
    });
    const stored: AgencyAutomationRule = {
      id: 'kept', name: 'Kept', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['voicemail'] },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    };
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [stored] }));
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    await act(async () => {});
    const pick = async (value: string) => {
      fireEvent.change(purpose().getByLabelText('MagickVoice automation to start'), { target: { value } });
      await act(async () => {});
    };
    await pick('auto_2');
    await pick('auto_1');
    expect(screen.queryByTestId('unsaved-changes-bar')).toBeNull();
    await pick('auto_2');
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect((mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: AgencyAutomationRule[] }).automation_rules)
      .toEqual([{ ...stored, action: { ...stored.action, automation_id: 'auto_2', automation_name: 'Second flow' } }]);
  });

  /* Never a hold on the save (MV179): a column still to pick, a sender logged out, MagickVoice not answering. */
  it.each([
    ['a column still to pick and the sender logged out', () => mocks.getIntegrationAutomation.mockResolvedValue({
      automation: {
        id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: ['policy_number'], updated_at: '2026-11-01T10:00:00.000Z',
        source: 'agency_call',
        summary: {
          state: 'needs_attention', lines: [{ text: 'Sends email “Your dues” from Accounts', depth: 0 }],
          problems: [{ text: 'Accounts is not working. Check it in MagickVoice.', effect: 'Until then the email in step 1 is not sent.' }],
          inputs: [{ name: 'policy_number', label: 'policy_number', fill: 'column', steps: [0] }],
        },
      },
    }), 'Choose the column that holds ‘policy_number’. Until you do, the email in step 1 is not sent.'],
    ['MagickVoice not answering about it', () => mocks.getIntegrationAutomation.mockRejectedValue(apiError(503, { code: 'integration_unavailable', message: 'Could not reach MagickVoice.' })), 'Could not check this automation. Could not reach MagickVoice. You can still save.'],
  ])('a new "After each call" rule is saved with %s', async (_what, answer, warning) => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getIntegrationAutomations.mockResolvedValue({
      automations: [{ id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: ['policy_number'], updated_at: '2026-11-01T10:00:00.000Z', source: 'agency_call' }],
      truncated: false, variables: automationVariableCatalogue(),
    });
    answer();
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByRole('button', { name: 'Add a rule after each call' }));
    await act(async () => {});
    fireEvent.change(purpose().getByLabelText('Then run'), { target: { value: 'auto_1' } });
    await act(async () => {});
    expect(purpose().getAllByText(warning).length).toBeGreaterThan(0);
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect((mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: unknown[] }).automation_rules).toEqual([{
      id: expect.any(String), name: 'Automation after each call', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', variables: {}, missing_values: 'leave_out' }, frequency: { mode: 'once_per_contact' },
      conditions: [{ fact: 'outcome_code', op: 'in', value: ['callback'] }, { fact: 'talk_seconds', op: 'gte', value: 1 }],
    }]);
  });

  it('"Open the rules" leads to rules that say what is wrong, still closed: after each call, and on a button (MV180)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    const rule = (id: string, over: Partial<AgencyAutomationRule>): AgencyAutomationRule => ({
      id, name: id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} }, ...over,
    });
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [
      rule('after', {}), rule('on_button', { trigger: { kind: 'call.dispositioned', codes: ['callback'] } }),
    ] }));
    const wrong = { automation_id: 'auto_1', automation_name: 'Dues flow', state: 'needs_attention', problems: [{ text: 'Sales phone is logged out.', effect: 'Nothing is sent.' }] };
    mocks.getCampaignAutomationChecks.mockResolvedValue({ rules: [{ rule_id: 'after', ...wrong }, { rule_id: 'on_button', ...wrong }] });
    renderPage();
    await openPurpose();
    expect(mocks.getCampaignAutomationChecks).toHaveBeenCalledTimes(1);
    const WORDS = 'Needs attention: Sales phone is logged out. Nothing is sent.';
    expect(purpose().getByTestId('after-call-attention-0').textContent).toContain(WORDS);
    expect(purpose().getByTestId('button-whatsapp-summary-1').textContent).toBe(`Then starts the MagickVoice automation ‘Dues flow’. ${WORDS}`);
  });

  it('sends no rules with the flag off, and does not read the link', async () => {
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK] }));
    renderPage();
    await openPurpose();
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect('automation_rules' in (mocks.updateAgencyCampaign.mock.calls[0]![1] as object)).toBe(false);
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
  });

  it('sends the rules as they came when the account is not linked, and reads no lists', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, RUN_AUTOMATION] }));
    renderPage();
    await openPurpose();
    fireEvent.change(screen.getByLabelText(/campaign name/i), { target: { value: 'Renamed' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect((mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: unknown }).automation_rules).toEqual([THANK, RUN_AUTOMATION]);
    expect(mocks.getIntegrationConnections).not.toHaveBeenCalled();
  });

  it.each([
    ['not linked', () => mocks.getIntegrationLink.mockResolvedValue({ link: null })],
    ['the link unreadable', () => mocks.getIntegrationLink.mockRejectedValue(apiError(503, { error: 'unavailable' }))],
  ])('a rule removed under "Other automation rules" with the account %s stays removed: the save sends the list without it', async (_what, gate) => {
    mocks.flags = new Set([AUTOMATIONS]);
    gate();
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, RUN_AUTOMATION] }));
    renderPage();
    await openPurpose();
    fireEvent.click(await purpose().findByRole('button', { name: 'Remove the rule Start the dues flow' }));
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    expect((mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: unknown }).automation_rules).toEqual([THANK]);
  });

  it('holds Save while a parameter is unmapped, and says so on the field', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    fireEvent.click(purpose().getByRole('button', { name: 'Then send WhatsApp after Voicemail' }));
    await act(async () => {});
    fireEvent.change(purpose().getByLabelText('WhatsApp number to send from'), { target: { value: 'conn_1' } });
    fireEvent.change(purpose().getByLabelText('Template'), { target: { value: 'payment_thanks\u0000en' } });
    fireEvent.change(purpose().getByLabelText('Body {{1}} (example: Ravi)'), { target: { value: 'fact:agent_name' } });
    const save = screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(mocks.updateAgencyCampaign).not.toHaveBeenCalled();
    const unmapped = purpose().getByLabelText('Body {{2}} (example: 20 Nov)');
    expect(document.getElementById(unmapped.getAttribute('aria-describedby')!)!.textContent).toBe('Pick what goes here, or type the text to send.');
    expect(settingsTab('purpose').textContent).toMatch(/Purpose & buttons/);

    fireEvent.change(unmapped, { target: { value: 'fact:campaign_name' } });
    expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('puts the server’s refusal keys on the rule’s fields and brings Purpose & buttons forward', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK] }));
    mocks.updateAgencyCampaign.mockRejectedValueOnce(apiError(400, {
      error: 'Validation Error',
      details: { 'automation_rules[0].action.connection_id': 'must be a MagickVoice id: letters, digits, _ and -' },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('purpose'));
    expect(purpose().getByTestId('button-fix-0')).toBeTruthy();
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    await act(async () => {});
    const number = purpose().getByLabelText('WhatsApp number to send from');
    expect(number.getAttribute('aria-invalid')).toBe('true');
    const said = document.getElementById(number.getAttribute('aria-describedby')!)!;
    expect(said.textContent).toBe('must be a MagickVoice id: letters, digits, _ and -');
    expect(said.getAttribute('role')).toBe('alert');
  });

  it('"Then run automation" on a button: the automation picked and its values are sent in the PATCH, a paused one not offered (MV140, MV142)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    renderPage();
    await openPurpose();
    fireEvent.click(purpose().getByTestId('button-edit-1'));
    fireEvent.click(purpose().getByRole('button', { name: 'Then run automation after Callback' }));
    await act(async () => {});
    const picker = purpose().getByLabelText('MagickVoice automation to start') as HTMLSelectElement;
    expect(Array.from(picker.options).map((o) => [o.textContent, o.disabled])).toEqual([
      ['Choose an automation', false], ['Dues flow', false], ['Old flow (paused)', true],
    ]);
    fireEvent.change(picker, { target: { value: 'auto_1' } });
    // Its sample's names are offered; it starts with them, each to be filled in.
    fireEvent.change(purpose().getByLabelText('customer_name'), { target: { value: 'contact' } });
    fireEvent.change(purpose().getByLabelText('Column for customer_name'), { target: { value: 'name' } });
    fireEvent.change(purpose().getByLabelText('Name of a new value'), { target: { value: 'agent' } });
    fireEvent.click(purpose().getByRole('button', { name: 'Add value' }));
    fireEvent.change(purpose().getByLabelText('agent'), { target: { value: 'fact:agent_name' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    const body = mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: AgencyAutomationRule[] };
    expect(body.automation_rules).toEqual([{
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Automation after Callback', enabled: true, call_types: ['campaign'],
      trigger: { kind: 'call.dispositioned', codes: ['callback'] },
      action: {
        kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow',
        variables: { customer_name: { source: 'contact_field', field: 'name' }, agent: { source: 'fact', fact: 'agent_name' } },
      },
      // A new rule after a call runs once per contact (MV162).
      frequency: { mode: 'once_per_contact' },
    }]);
  });

  it('the campaign’s own changes under Agents & timing › Advanced: run automation only, with the campaign’s facts only (MV145)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    openAgentsAdvanced();
    await act(async () => {});
    const block = within(tabPanel('agents')).getByTestId('campaign-automations');
    expect(within(block).queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    fireEvent.click(within(block).getByRole('button', { name: 'Then run automation when the campaign is paused' }));
    await act(async () => {});
    fireEvent.change(within(block).getByLabelText('MagickVoice automation to start'), { target: { value: 'auto_1' } });
    const source = within(block).getByLabelText('customer_name') as HTMLSelectElement;
    // Only the campaign's facts for a pause: its name, what it did, why; and fixed text. No column, no call's facts.
    expect(Array.from(source.options).map((o) => o.value)).toEqual(['', 'fact:campaign_name', 'fact:transition', 'fact:pause_reason', 'literal']);
    fireEvent.change(source, { target: { value: 'fact:pause_reason' } });
    saveSettings();
    await waitFor(() => expect(mocks.updateAgencyCampaign).toHaveBeenCalledTimes(1));
    const body = mocks.updateAgencyCampaign.mock.calls[0]![1] as { automation_rules: AgencyAutomationRule[] };
    expect(body.automation_rules).toEqual([expect.objectContaining({
      name: 'Automation when the campaign is paused', trigger: { kind: 'campaign.paused' },
      action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', variables: { customer_name: { source: 'fact', fact: 'pause_reason' } } },
    })]);
  });

  it('a stopped campaign’s rule is not offered the pause’s reason; one stored with it holds Save on Agents & timing', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [{
      id: 'on_stop', name: 'On stop', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: { why: { source: 'fact', fact: 'pause_reason' } } },
    }] }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openTab('agents');
    await act(async () => {});
    const source = within(tabPanel('agents')).getByLabelText('why') as HTMLSelectElement;
    expect(Array.from(source.options).map((o) => o.value)).toEqual(['', 'fact:campaign_name', 'fact:transition', 'fact:pause_reason', 'literal']);
    expect(source.options[3]!.textContent).toContain('not known for this trigger');
    expect(document.getElementById(source.getAttribute('aria-describedby')!)!.textContent)
      .toBe('This is not known for this change of the campaign. Pick something else.');
    // Another change makes the save bar show: Save is held on the finding, which is on Agents & timing.
    fireEvent.change(screen.getByLabelText(/campaign name/i), { target: { value: 'Renamed' } });
    expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(true);
    // Advanced opened by itself, as the finding is inside it.
    expect(agentsAdvanced().open).toBe(true);
    expect(within(agentsAdvanced()).getByTestId('campaign-automations')).toBeTruthy();
    fireEvent.change(source, { target: { value: 'fact:transition' } });
    expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a server refusal of a campaign trigger’s rule brings Agents & timing forward, on its field', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, {
      id: 'on_done', name: 'On done', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.completed' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    }] }));
    mocks.updateAgencyCampaign.mockRejectedValueOnce(apiError(400, {
      error: 'Validation Error',
      details: { 'automation_rules[1].action.automation_id': 'must be a MagickVoice id: letters, digits, _ and -' },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('agents'));
    const picker = within(tabPanel('agents')).getByLabelText('MagickVoice automation to start');
    expect(picker.getAttribute('aria-invalid')).toBe('true');
    const said = document.getElementById(picker.getAttribute('aria-describedby')!.split(' ')[0]!)!;
    expect(said.textContent).toBe('must be a MagickVoice id: letters, digits, _ and -');
    expect(said.getAttribute('role')).toBe('alert');
  });

  it('a stale refusal never lands on another rule: removing the refused campaign rule leaves the next one clean; removing an outcome rule moves the refusal with its rule (MV92)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    const onStop: AgencyAutomationRule = {
      id: 'on_stop', name: 'On stop', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    };
    const onDone: AgencyAutomationRule = { ...onStop, id: 'on_done', name: 'On done', trigger: { kind: 'campaign.completed' } };
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, onStop, onDone] }));
    mocks.updateAgencyCampaign.mockRejectedValueOnce(apiError(400, {
      error: 'Validation Error',
      details: {
        'automation_rules[1].action.automation_id': 'refused for On stop',
        'automation_rules[2].action.automation_id': 'refused for On done',
      },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('agents'));
    const pickers = () => within(tabPanel('agents')).getAllByLabelText('MagickVoice automation to start');
    const said = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');
    expect(said(pickers()[0]!)).toContain('refused for On stop');
    expect(said(pickers()[1]!)).toContain('refused for On done');

    // The outcome rule before them goes (on Purpose & buttons): each refusal moves with its own rule.
    openTab('purpose');
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    await act(async () => {});
    fireEvent.click(purpose().getByRole('button', { name: 'Remove this message' }));
    openTab('agents');
    await act(async () => {});
    expect(said(pickers()[0]!)).toContain('refused for On stop');
    expect(said(pickers()[1]!)).toContain('refused for On done');

    // The refused On stop goes: On done keeps its own refusal and never takes On stop's.
    fireEvent.click(within(tabPanel('agents')).getAllByRole('button', { name: 'Remove this automation' })[0]!);
    await act(async () => {});
    expect(pickers()).toHaveLength(1);
    expect(said(pickers()[0]!)).not.toContain('refused for On stop');
    expect(said(pickers()[0]!)).toContain('refused for On done');
  });

  it('typing in the name moves no refusal to another rule, whether the name was refused too or not (MV92)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    const onStop: AgencyAutomationRule = {
      id: 'on_stop', name: 'On stop', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    };
    const onDone: AgencyAutomationRule = { ...onStop, id: 'on_done', name: 'On done', trigger: { kind: 'campaign.completed' } };
    const pickers = () => within(tabPanel('agents')).getAllByLabelText('MagickVoice automation to start');
    const said = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');
    for (const nameRefused of [false, true]) {
      mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, onStop, onDone] }));
      mocks.updateAgencyCampaign.mockRejectedValueOnce(apiError(400, {
        error: 'Validation Error',
        details: {
          'automation_rules[1].action.automation_id': 'refused for On stop',
          ...(nameRefused ? { name: 'refused name' } : {}),
        },
      }));
      const { unmount } = renderPage();
      const name = await screen.findByLabelText(/campaign name/i);
      saveSettings();
      await waitFor(() => expect(said(pickers()[0]!)).toContain('refused for On stop'));

      // The outcome rule before them goes, so On stop is now automation_rules[0] and On done [1].
      openTab('purpose');
      fireEvent.click(purpose().getByTestId('button-edit-0'));
      await act(async () => {});
      fireEvent.click(purpose().getByRole('button', { name: 'Remove this message' }));
      openTab('basics');
      fireEvent.change(name, { target: { value: 'Another name' } });
      openTab('agents');
      await act(async () => {});
      expect(screen.queryByText('refused name')).toBeNull();
      expect(said(pickers()[0]!)).toContain('refused for On stop');
      expect(said(pickers()[1]!)).not.toContain('refused for');
      unmount();
    }
  });

  it('a stale refusal never marks a step: the steps needing a fix read the refusal as it stands for the rules now (MV92)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    const onStop: AgencyAutomationRule = {
      id: 'on_stop', name: 'On stop', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    };
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, onStop] }));
    mocks.updateAgencyCampaign.mockRejectedValueOnce(apiError(400, {
      error: 'Validation Error',
      details: { 'automation_rules[0].action.template_name': 'refused for Thank payers' },
    }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    saveSettings();
    await waitFor(() => expect(currentTab()).toBe('purpose'));
    const marked = (id: string) => document.querySelector(`[data-step-id="${id}"]`)!.hasAttribute('data-invalid');
    expect(marked('purpose')).toBe(true);
    expect(marked('agents')).toBe(false);

    // The refused outcome rule goes: its refusal goes with it, and never marks On stop's step,
    // though On stop is now automation_rules[0].
    fireEvent.click(purpose().getByTestId('button-edit-0'));
    await act(async () => {});
    fireEvent.click(purpose().getByRole('button', { name: 'Remove this message' }));
    await act(async () => {});
    expect(marked('agents')).toBe(false);
    expect(marked('purpose')).toBe(false);
  });

  it('a reader who cannot edit sees the campaign\u2019s own rules in words, read-only, and nothing is read (MV145)', async () => {
    mocks.flags = new Set([AUTOMATIONS]);
    mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1', role: 'viewer' });
    mocks.getAgencyCampaign.mockResolvedValue(campaign({ automation_rules: [THANK, {
      id: 'on_pause', name: 'Tell the team', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.paused' },
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    }] }));
    renderPage();
    await screen.findByLabelText(/campaign name/i);
    openAgentsAdvanced();
    const block = within(tabPanel('agents')).getByTestId('campaign-automations-read-only');
    expect(block.textContent).toContain('Tell the team');
    expect(block.textContent).toContain('When this campaign is paused: Then starts a MagickVoice automation.');
    expect(within(block).queryByRole('combobox')).toBeNull();
    expect(within(block).queryByRole('button')).toBeNull();
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
  });
});

