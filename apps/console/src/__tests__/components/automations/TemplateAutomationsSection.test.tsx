import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';

/**
 * An account template's Automations section (MV34, CT24–CT26): the same editor as a campaign's,
 * one "Then send WhatsApp" per outcome of the template, behind the same gate, and the outcomes
 * card leaving the rules to it.
 */

const mocks = vi.hoisted(() => ({
  flags: new Set<string>(['agency_automations_enabled']),
  getIntegrationLink: vi.fn(),
  getIntegrationConnections: vi.fn(),
  getIntegrationTemplates: vi.fn(),
  getIntegrationAutomations: vi.fn(),
  getIntegrationAutomation: vi.fn(),
}));

vi.mock('../../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: 'account_admin' }),
}));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));
vi.mock('../../../api/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/integrations')>()),
  getIntegrationLink: mocks.getIntegrationLink,
  getIntegrationConnections: mocks.getIntegrationConnections,
  getIntegrationTemplates: mocks.getIntegrationTemplates,
  getIntegrationAutomations: mocks.getIntegrationAutomations,
  getIntegrationAutomation: mocks.getIntegrationAutomation,
}));

import { TemplateSectionEditors } from '../../../components/agency/campaignTemplates/TemplateSectionEditors';
import { AutomationEditorContext, useAutomationEditor } from '../../../components/agency/automations/AutomationEditorContext';
import { filledConfig, formOfConfig, type TemplateForm } from '../../../utils/agency/campaignTemplates/templateForm';

const RUN: AgencyAutomationRule = {
  id: 'start_flow', name: 'Start the dues flow', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['voicemail'] },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
};

let latest: TemplateForm;

function Harness({ section }: { section: 'automations' | 'outcomes' }) {
  const editor = useAutomationEditor();
  const [form, setForm] = useState(() => formOfConfig(filledConfig('account', { automations: { automation_rules: [RUN] } }, null)));
  latest = form;
  return (
    <AutomationEditorContext.Provider value={editor}>
      <TemplateSectionEditors
        section={section}
        form={form}
        onChange={(next) => { latest = next; setForm(next); }}
        scope="account"
        liveErrors={{}}
        serverErrors={{}}
        recordingEnabled
        analyticsEnabled
        carriers={[]}
      />
    </AutomationEditorContext.Provider>
  );
}

async function renderSection(section: 'automations' | 'outcomes' = 'automations') {
  render(<MemoryRouter><Harness section={section} /></MemoryRouter>);
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flags = new Set(['agency_automations_enabled']);
  mocks.getIntegrationLink.mockResolvedValue({ link: { id: 'l-1' } });
  mocks.getIntegrationConnections.mockResolvedValue({ connections: [] });
  mocks.getIntegrationTemplates.mockResolvedValue({ templates: [], variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomations.mockResolvedValue({
    automations: [{ id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z' }],
    truncated: false, variables: automationVariableCatalogue(),
  });
  mocks.getIntegrationAutomation.mockResolvedValue({ automation: { id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z' } });
});
afterEach(cleanup);

describe('an account template’s Automations section', () => {
  it('has After each call too: a rule made there is the template’s, its stored rules untouched (MV176)', async () => {
    await renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Add a rule after each call' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Then run'), { target: { value: 'auto_1' } });
    await act(async () => {});
    expect(latest.config.automationRules).toEqual([RUN, {
      id: expect.any(String), name: 'Automation after each call', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', variables: {} }, frequency: { mode: 'once_per_contact' },
      conditions: [{ fact: 'outcome_code', op: 'in', value: ['callback'] }, { fact: 'talk_seconds', op: 'gte', value: 1 }],
    }]);
  });

  it('offers a WhatsApp message and an automation after each of the template’s outcomes, and edits a stored automation in place (MV140)', async () => {
    await renderSection();
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Voicemail' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Callback' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Then run automation after Callback' })).toBeTruthy();
    // The stored automation after Voicemail is in its own editor, with its automation picked.
    expect((screen.getByTestId('rule-automation-0') as HTMLSelectElement).value).toBe('auto_1');
    expect(screen.queryByTestId('other-automation-rules')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Callback' }));
    await act(async () => {});
    expect(latest.config.automationRules).toHaveLength(2);
    expect(latest.config.automationRules![0]).toEqual(RUN);
    expect(latest.config.automationRules![1]!.trigger).toEqual({ kind: 'call.dispositioned', codes: ['callback'] });
  });

  it('offers an automation, never a WhatsApp message, on each of the campaign’s own changes (MV145)', async () => {
    await renderSection();
    const block = screen.getByTestId('template-campaign-automations');
    expect(block.textContent).toContain('When this campaign is paused');
    expect(block.textContent).toContain('When this campaign is stopped');
    expect(block.textContent).toContain('When this campaign is completed');
    expect(screen.queryByRole('button', { name: /Then send WhatsApp when/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Then run automation when the campaign is stopped' }));
    await act(async () => {});
    expect(latest.config.automationRules![1]).toMatchObject({
      name: 'Automation when the campaign is stopped', trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: '', variables: {} },
    });
  });

  it('says where to connect when the account is not linked, and lists what it holds', async () => {
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderSection();
    expect(screen.getByTestId('automation-gate-not-linked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Then run automation/ })).toBeNull();
    expect(screen.getByTestId('template-whatsapp-voicemail').textContent).toContain('Then starts a MagickVoice automation. It is kept as it is.');
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
  });

  it('is empty with the flag off', async () => {
    mocks.flags = new Set();
    await renderSection();
    expect(screen.queryByTestId('template-automations')).toBeNull();
  });

  it('leaves the rules off the outcomes card, which has its own section', async () => {
    await renderSection('outcomes');
    fireEvent.click(screen.getByTestId('button-edit-0'));
    expect(screen.queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    expect(screen.queryByTestId('other-automation-rules')).toBeNull();
  });
});
