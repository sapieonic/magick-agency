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
});
afterEach(cleanup);

describe('an account template’s Automations section', () => {
  it('offers a WhatsApp message after each of the template’s outcomes, and keeps a run_automation rule as it is', async () => {
    await renderSection();
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Voicemail' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Callback' })).toBeTruthy();
    expect(screen.getByTestId('other-rule-0').textContent).toContain('not available yet');
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Callback' }));
    await act(async () => {});
    expect(latest.config.automationRules).toHaveLength(2);
    expect(latest.config.automationRules![0]).toEqual(RUN);
    expect(latest.config.automationRules![1]!.trigger).toEqual({ kind: 'call.dispositioned', codes: ['callback'] });
  });

  it('says where to connect when the account is not linked, and lists what it holds', async () => {
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderSection();
    expect(screen.getByTestId('automation-gate-not-linked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Then send WhatsApp/ })).toBeNull();
    expect(screen.getByTestId('other-rule-0')).toBeTruthy();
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
