import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';

/**
 * "Then run automation" (`docs/integrations.md` MV140–MV145) on Purpose & buttons, as a supervisor
 * meets it: the editor's real state (`useAutomationEditor`) over mocked API calls. The picker's
 * states (loading, empty, refused in the server's words, a list cut short and a stored automation
 * read alone, a paused or draft one greyed with why, one no longer listed), the values and their
 * names, the gate, and the keyboard.
 */

const mocks = vi.hoisted(() => ({
  role: 'account_admin' as string,
  flags: new Set<string>(['agency_automations_enabled']),
  getIntegrationLink: vi.fn(),
  getIntegrationConnections: vi.fn(),
  getIntegrationTemplates: vi.fn(),
  getIntegrationAutomations: vi.fn(),
  getIntegrationAutomation: vi.fn(),
}));

vi.mock('../../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: mocks.role }),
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

import { PurposeButtonsStep } from '../../../pages/campaigns/agency/setup/PurposeButtonsStep';
import { AutomationEditorContext, useAutomationEditor } from '../../../components/agency/automations/AutomationEditorContext';
import { emptyCampaignConfig, validateConfig, type CampaignConfigState } from '../../../utils/agencyCampaignConfigForm';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';
import type { AgencyIntegrationAutomation } from '../../../types/integrations';

const BUTTONS: AgencyDispositionEntry[] = [
  { code: 'will_pay', label: 'Will pay', is_success: true },
  { code: 'callback', label: 'Callback', requires_datetime: true },
];

function automation(over: Partial<AgencyIntegrationAutomation> = {}): AgencyIntegrationAutomation {
  return {
    id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null,
    event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z', ...over,
  };
}

const AUTOMATIONS = [
  automation({ variable_keys: ['customer_name', 'amount'] }),
  automation({ id: 'auto_paused', name: 'Old flow', status: 'paused', selectable: false, unselectable_reason: 'paused' }),
  automation({ id: 'auto_draft', name: 'New flow', status: 'draft', selectable: false, unselectable_reason: 'draft' }),
];

let latest: CampaignConfigState;

function Page({ initial, fieldErrors = {} }: { initial: CampaignConfigState; fieldErrors?: Record<string, string> }) {
  const editor = useAutomationEditor({ columns: ['name'] });
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <AutomationEditorContext.Provider value={editor}>
      <PurposeButtonsStep
        mode="edit"
        config={config}
        onChange={(next) => { latest = next; setConfig(next); }}
        fieldErrors={fieldErrors}
      />
    </AutomationEditorContext.Provider>
  );
}

function withRules(rules: AgencyAutomationRule[] = []): CampaignConfigState {
  return { ...emptyCampaignConfig(), dispositions: BUTTONS.map((d) => ({ ...d })), automationRules: rules };
}

async function renderPage(initial = withRules(), fieldErrors?: Record<string, string>) {
  render(<MemoryRouter><Page initial={initial} fieldErrors={fieldErrors} /></MemoryRouter>);
  await act(async () => {});
}

const rowEdit = (index: number) => fireEvent.click(screen.getByTestId(`button-edit-${index}`));
const addAutomation = (what = 'Will pay') =>
  fireEvent.click(screen.getByRole('button', { name: `Then run automation after ${what}` }));
const picker = () => screen.getByLabelText('MagickVoice automation to start') as HTMLSelectElement;
const describedText = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');

function stored(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'start_flow', name: 'Start the dues flow', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    conditions: [{ fact: 'talk_seconds', op: 'gte', value: 30 }],
    action: { kind: 'run_automation', automation_id: 'auto_1', variables: { who: { source: 'fact', fact: 'agent_name' } } },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'account_admin';
  mocks.flags = new Set(['agency_automations_enabled']);
  mocks.getIntegrationLink.mockResolvedValue({ link: { id: 'l-1', provider: 'magickvoice', status: 'connected' } });
  mocks.getIntegrationConnections.mockResolvedValue({ connections: [] });
  mocks.getIntegrationTemplates.mockResolvedValue({ templates: [], variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomations.mockResolvedValue({ automations: AUTOMATIONS, truncated: false, variables: automationVariableCatalogue() });
  // The automation picked, read alone for what it does: here from a server that does not say (no `summary`).
  mocks.getIntegrationAutomation.mockImplementation(async (id: string) => ({ automation: AUTOMATIONS.find((a) => a.id === id) ?? automation({ id }) }));
});
afterEach(cleanup);

describe('"Then run automation": who sees it (MV93, MV94)', () => {
  it('nothing with the flag off, and nothing read', async () => {
    mocks.flags = new Set();
    await renderPage();
    rowEdit(0);
    expect(screen.queryByRole('button', { name: /Then run automation/ })).toBeNull();
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
  });

  it('with no link, the line to Settings › Integrations, and a stored automation said and kept', async () => {
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderPage(withRules([stored()]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getAllByTestId('automation-gate-not-linked')[0]!.textContent).toContain('start an automation');
    expect(screen.queryByRole('button', { name: /Then run automation/ })).toBeNull();
    expect(screen.getByTestId('button-whatsapp-0').textContent).toContain('Then starts a MagickVoice automation. It is kept as it is.');
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
  });

  it('the automations are read only once an automation editor opens, never for WhatsApp alone', async () => {
    await renderPage();
    rowEdit(0);
    fireEvent.click(screen.getByRole('button', { name: 'Then send WhatsApp after Will pay' }));
    await act(async () => {});
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
    addAutomation();
    await act(async () => {});
    expect(mocks.getIntegrationAutomations).toHaveBeenCalledTimes(1);
  });
});

describe('the picker (MV140, MV141)', () => {
  it('says it is loading', async () => {
    mocks.getIntegrationAutomations.mockReturnValue(new Promise(() => {}));
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('Loading the automations…');
  });

  it('a refusal in the server’s words, with Retry', async () => {
    mocks.getIntegrationAutomations.mockRejectedValueOnce(Object.assign(new Error('x'), {
      statusCode: 503, details: { code: 'integration_unavailable', message: 'Could not reach MagickVoice. Try again in a minute.' },
    }));
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain('Could not load the automations. Could not reach MagickVoice. Try again in a minute.');
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await act(async () => {});
    expect(mocks.getIntegrationAutomations).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an account with none says so', async () => {
    mocks.getIntegrationAutomations.mockResolvedValue({ automations: [], truncated: false, variables: automationVariableCatalogue() });
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    expect(screen.getByTestId('rule-automation-empty-0').textContent).toContain('has no automation that starts on an event from this app yet');
  });

  it('only an active automation is offered; a paused or draft one is greyed with why', async () => {
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    expect(Array.from(picker().options).map((o) => [o.textContent, o.disabled])).toEqual([
      ['Choose an automation', false], ['Dues flow', false], ['Old flow (paused)', true], ['New flow (draft)', true],
    ]);
  });

  it('a stored rule on a paused automation says why under the picker, tied to it, and is kept', async () => {
    await renderPage(withRules([stored({ action: { kind: 'run_automation', automation_id: 'auto_paused', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    expect(picker().value).toBe('auto_paused');
    const why = screen.getByTestId('rule-automation-why-0');
    expect(why.textContent).toContain('Switch it on in MagickVoice so Agency can use it.');
    expect(picker().getAttribute('aria-describedby')).toContain(why.id);
    // Not a finding: MagickVoice may switch it back on.
    expect(validateConfig(latest, { automationRules: true })).toEqual({});
  });

  it('a stored automation no longer listed says so; with the list cut short it is read alone', async () => {
    await renderPage(withRules([stored({ action: { kind: 'run_automation', automation_id: 'auto_gone', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-automation-missing-0').textContent).toContain('MagickVoice no longer lists this automation');
    expect(picker().value).toBe('auto_gone');
    expect(picker().selectedOptions[0]!.textContent).toBe('MagickVoice automation (not found in MagickVoice)');
    // The whole list was read and does not have it: reading it alone could say no more.
    expect(mocks.getIntegrationAutomation).not.toHaveBeenCalled();
    cleanup();

    mocks.getIntegrationAutomations.mockResolvedValue({ automations: AUTOMATIONS, truncated: true, variables: automationVariableCatalogue() });
    mocks.getIntegrationAutomation.mockResolvedValue({ automation: automation({ id: 'auto_far', name: 'Far flow', status: 'draft', selectable: false, unselectable_reason: 'draft' }) });
    await renderPage(withRules([stored({ action: { kind: 'run_automation', automation_id: 'auto_far', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-automation-truncated-0').textContent).toBe('Showing the first 200 automations. Some automations are not listed.');
    expect(mocks.getIntegrationAutomation).toHaveBeenCalledWith('auto_far', 't-1', 'a-1');
    expect(picker().selectedOptions[0]!.textContent).toBe('Far flow');
    expect(screen.getByTestId('rule-automation-why-0').textContent).toContain('still a draft');
  });

  it('ties each of the picker\u2019s notes to it: no longer listed, listens for other events, a read alone refused', async () => {
    await renderPage(withRules([stored({ action: { kind: 'run_automation', automation_id: 'auto_gone', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    expect(picker().getAttribute('aria-describedby')!.split(' ')).toContain(screen.getByTestId('rule-automation-missing-0').id);
    cleanup();

    mocks.getIntegrationAutomations.mockResolvedValue({
      automations: [automation({ event_names: ['campaign.paused'] })], truncated: false, variables: automationVariableCatalogue(),
    });
    await renderPage(withRules([stored()]));
    rowEdit(0);
    await act(async () => {});
    expect(picker().getAttribute('aria-describedby')!.split(' ')).toContain(screen.getByTestId('rule-automation-events-0').id);
    cleanup();

    mocks.getIntegrationAutomations.mockResolvedValue({ automations: AUTOMATIONS, truncated: true, variables: automationVariableCatalogue() });
    mocks.getIntegrationAutomation.mockRejectedValue(Object.assign(new Error('x'), {
      statusCode: 503, details: { code: 'integration_unavailable', message: 'Could not reach MagickVoice. Try again in a minute.' },
    }));
    await renderPage(withRules([stored({ action: { kind: 'run_automation', automation_id: 'auto_far', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    const note = screen.getByTestId('rule-automation-lookup-0');
    expect(note.textContent).toBe('Could not reach MagickVoice. Try again in a minute.');
    expect(picker().getAttribute('aria-describedby')!.split(' ')).toContain(note.id);
  });

  it('warns when the automation says it listens for other events (MV26: the rule sends its trigger)', async () => {
    mocks.getIntegrationAutomations.mockResolvedValue({
      automations: [automation({ event_names: ['campaign.paused'] })], truncated: false, variables: automationVariableCatalogue(),
    });
    await renderPage(withRules([stored()]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-automation-events-0').textContent)
      .toBe('This automation says it listens for ‘campaign.paused’. This rule sends ‘call.dispositioned’, so MagickVoice may not start it.');
  });
});

describe('building a rule (MV140, MV142)', () => {
  it('writes one run_automation rule naming the one outcome, its sample’s names offered and filled in', async () => {
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    // Held until an automation is picked.
    expect(validateConfig(latest, { automationRules: true })['automation_rules[0].action.automation_id']).toBe('Pick the MagickVoice automation to start.');
    fireEvent.change(picker(), { target: { value: 'auto_1' } });
    expect(latest.automationRules[0]!.action).toEqual({
      kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow',
      variables: { customer_name: { source: 'literal', value: '' }, amount: { source: 'literal', value: '' } },
    });
    // Each is held until it is filled in, on its own row.
    const amount = screen.getByLabelText('amount');
    expect(describedText(amount)).toContain('Pick what goes here, or type the text to send.');
    fireEvent.change(screen.getByLabelText('customer_name'), { target: { value: 'contact' } });
    fireEvent.change(screen.getByLabelText('Column for customer_name'), { target: { value: 'name' } });
    fireEvent.change(amount, { target: { value: 'fact:promise_amount' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove the value customer_name' }));
    expect(latest.automationRules[0]!).toMatchObject({
      name: 'Automation after Will pay', trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
      action: { automation_id: 'auto_1', variables: { amount: { source: 'fact', fact: 'promise_amount' } } },
    });
    expect(validateConfig(latest, { automationRules: true })).toEqual({});
  });

  it('a new value’s name: letters, numbers and _ only, once; said on the field, tied to it', async () => {
    await renderPage(withRules([stored()]));
    rowEdit(0);
    await act(async () => {});
    const name = screen.getByLabelText('Name of a new value');
    fireEvent.change(name, { target: { value: 'first.name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add value' }));
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(describedText(name)).toContain('Use only letters, numbers and _ in the name, up to 64 characters.');
    fireEvent.change(name, { target: { value: 'who' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add value' }));
    expect(describedText(name)).toContain('This automation already gets a value with this name.');
    fireEvent.change(name, { target: { value: 'first_name' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(Object.keys((latest.automationRules[0]!.action as { variables: object }).variables)).toEqual(['who', 'first_name']);
    expect((name as HTMLInputElement).value).toBe('');
  });

  it('after an unanswered call, offers no outcome-only value (MV65)', async () => {
    await renderPage(withRules([stored({ trigger: { kind: 'call.unanswered', outcomes: ['busy'] } })]));
    fireEvent.click(screen.getByText('Advanced settings (most campaigns don’t need these)'));
    await act(async () => {});
    const source = within(screen.getByTestId('unanswered-whatsapp')).getByLabelText('who') as HTMLSelectElement;
    const values = Array.from(source.options).map((o) => o.value);
    expect(values).toContain('fact:agent_name');
    expect(values).not.toContain('fact:notes');
    expect(values).not.toContain('fact:promise_amount');
  });

  it('keeps the rule’s id, name and conditions when it is edited; another automation keeps the map', async () => {
    await renderPage(withRules([stored()]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-conditions-0').textContent).toContain('a condition set outside this screen');
    fireEvent.change(picker(), { target: { value: 'auto_1' } });
    fireEvent.click(screen.getByTestId('rule-enabled-0'));
    expect(latest.automationRules[0]).toEqual({ ...stored(), enabled: false, action: { ...stored().action, automation_name: 'Dues flow' } });
  });

  it('the server’s keys land on their fields: the automation on the picker, a value on its row', async () => {
    await renderPage(withRules([stored()]), {
      'automation_rules[0].action.automation_id': 'must be a MagickVoice id',
      'automation_rules[0].action.variables.who.fact': '‘agent_name’ is not known here',
    });
    rowEdit(0);
    await act(async () => {});
    expect(picker().getAttribute('aria-invalid')).toBe('true');
    expect(describedText(picker())).toContain('must be a MagickVoice id');
    expect(describedText(screen.getByLabelText('who'))).toContain('‘agent_name’ is not known here');
  });
});

describe('by keyboard', () => {
  it('labels every control, opens a new automation on its picker, and gives focus back on Remove', async () => {
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    const editor = screen.getByTestId('automation-rule-editor-0');
    expect(document.activeElement).toBe(picker());
    fireEvent.change(picker(), { target: { value: 'auto_1' } });
    const focusables = Array.from(editor.querySelectorAll<HTMLElement>('input, select, button'));
    const names = focusables.map((el) => el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent?.trim() ?? el.textContent?.trim());
    expect(names).toEqual([
      'Start this automation',
      'Name in the Automations log',
      'MagickVoice automation to start',
      'Refresh',
      'customer_name',
      'Remove the value customer_name',
      'amount',
      'Remove the value amount',
      'Name of a new value',
      'Add value',
      'How often',
      'Remove this automation',
    ]);
    // A value removed: the next row's source takes focus; the last one's, the new name's field.
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove the value customer_name' }));
    await act(async () => {});
    expect(document.activeElement).toBe(within(editor).getByLabelText('amount'));
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove the value amount' }));
    await act(async () => {});
    expect(document.activeElement).toBe(within(editor).getByLabelText('Name of a new value'));
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove this automation' }));
    await act(async () => {});
    // Back to the button that adds an automation, whose name starts with the words it shows (WCAG 2.5.3).
    const add = screen.getByRole('button', { name: 'Then run automation after Will pay' });
    expect(add.textContent!.trim()).toBe('Then run automation');
    expect(document.activeElement).toBe(add);
    expect(latest.automationRules).toEqual([]);
  });
});

describe('a button\u2019s rules go with it, each kind said (MV90, MV146)', () => {
  const message: AgencyAutomationRule = {
    id: 'thanks', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} },
  };

  it('beside Remove: its WhatsApp message and its automation', async () => {
    await renderPage(withRules([message, stored()]));
    rowEdit(0);
    await act(async () => {});
    const note = screen.getByTestId('button-remove-note-0');
    expect(note.textContent).toBe('Removing this button also removes its WhatsApp message and its automation.');
    expect(screen.getByTestId('button-remove-0').getAttribute('aria-describedby')).toBe(note.id);
  });

  it('an automation alone is said as one', async () => {
    await renderPage(withRules([stored(), stored({ id: 'second' })]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('button-remove-note-0').textContent).toBe('Removing this button also removes its 2 automations.');
  });

  it('a starting point that replaces the buttons says both kinds go', async () => {
    await renderPage(withRules([message, stored()]));
    fireEvent.click(screen.getByRole('radio', { name: /Start blank/ }));
    expect(screen.getByRole('dialog').textContent).toContain('Their WhatsApp messages and automations go with them.');
  });
});

describe('a button\u2019s summary names its automation (MV146)', () => {
  it('the list is read once for the rules on the buttons, before any editor opens, and names each', async () => {
    await renderPage(withRules([stored()]));
    expect(mocks.getIntegrationAutomations).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('button-whatsapp-summary-0').textContent).toBe('Then starts the MagickVoice automation ‘Dues flow’.');
    rowEdit(0);
    await act(async () => {});
    expect(mocks.getIntegrationAutomations).toHaveBeenCalledTimes(1);
  });

  it('nothing is read with no automation rule', async () => {
    await renderPage();
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
  });

  it('an id a rule cannot use is greyed with why', async () => {
    mocks.getIntegrationAutomations.mockResolvedValue({
      automations: [automation({ id: 'auto.bad', name: 'Odd flow', selectable: false, unselectable_reason: 'invalid_id' })],
      truncated: false, variables: automationVariableCatalogue(),
    });
    await renderPage();
    rowEdit(0);
    addAutomation();
    await act(async () => {});
    expect(Array.from(picker().options).map((o) => [o.textContent, o.disabled])).toContainEqual(['Odd flow (its id cannot be used)', true]);
  });
});

