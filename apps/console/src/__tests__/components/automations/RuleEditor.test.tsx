import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';

/**
 * The rule editor (`docs/integrations.md` MV85–MV94, `docs/campaign-setup.md` CS22–CS25) on
 * Purpose & buttons, as a supervisor meets it: a small page holding the config, with the editor's
 * real state (`useAutomationEditor`: the flag, the link read, the two reads) over mocked API calls.
 */

const mocks = vi.hoisted(() => ({
  role: 'account_admin' as string,
  flags: new Set<string>(['agency_automations_enabled']),
  getIntegrationLink: vi.fn(),
  getIntegrationConnections: vi.fn(),
  getIntegrationTemplates: vi.fn(),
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
}));

import { PurposeButtonsStep } from '../../../pages/campaigns/agency/setup/PurposeButtonsStep';
import { AutomationEditorContext, useAutomationEditor } from '../../../components/agency/automations/AutomationEditorContext';
import { emptyCampaignConfig, validateConfig, type CampaignConfigState } from '../../../utils/agencyCampaignConfigForm';
import type { AgencyDispositionEntry } from '../../../types/agency-campaign';

const BUTTONS: AgencyDispositionEntry[] = [
  { code: 'will_pay', label: 'Will pay', is_success: true },
  { code: 'callback', label: 'Callback', requires_datetime: true },
  { code: 'do_not_call', label: 'Do not call', suppress: true },
];

const CONNECTIONS = [
  { id: 'conn_1', name: 'Collections', channel: 'whatsapp', status: 'active', active: true, phone_number: '+919800000001' },
  { id: 'conn_2', name: 'Old line', channel: 'whatsapp', status: 'inactive', active: false, phone_number: '+919800000002' },
];

const TEMPLATES = [
  {
    id: 't1', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved', sendable: true, unsendable_reason: null,
    parameters: [
      { variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: 'Ravi' },
      { variable: '2', label: 'Body {{2}}', component: 'body', type: 'text', example: '20 Nov' },
    ],
  },
  {
    id: 't2', name: 'promo_banner', language: 'hi', category: 'marketing', status: 'approved', sendable: false, unsendable_reason: 'media_required',
    parameters: [{ variable: null, label: 'Header image', component: 'header', type: 'image', example: null }],
  },
  {
    id: 't3', name: 'pending_one', language: 'en', category: 'utility', status: 'pending', sendable: false, unsendable_reason: 'not_approved',
    parameters: [],
  },
];

const LINK = { id: 'l-1', provider: 'magickvoice', status: 'connected' };

let latest: CampaignConfigState;

function Page({ initial, fieldErrors = {} }: { initial: CampaignConfigState; fieldErrors?: Record<string, string> }) {
  const editor = useAutomationEditor({ columns: ['name', 'amount_due'] });
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <AutomationEditorContext.Provider value={editor}>
      <PurposeButtonsStep
        mode="edit"
        config={config}
        onChange={(next) => {
          latest = next;
          setConfig(next);
        }}
        fieldErrors={fieldErrors}
      />
    </AutomationEditorContext.Provider>
  );
}

function withRules(rules: AgencyAutomationRule[] = [], dispositions = BUTTONS): CampaignConfigState {
  return { ...emptyCampaignConfig(), dispositions: dispositions.map((d) => ({ ...d })), automationRules: rules };
}

async function renderPage(initial = withRules(), fieldErrors?: Record<string, string>) {
  render(
    <MemoryRouter>
      <Page initial={initial} fieldErrors={fieldErrors} />
    </MemoryRouter>,
  );
  await act(async () => {});
}

const rowEdit = (index: number) => fireEvent.click(screen.getByTestId(`button-edit-${index}`));
const addMessage = (what = 'Will pay') => fireEvent.click(screen.getByRole('button', { name: `Then send WhatsApp after ${what}` }));
function choose(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

function thankRule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'thank_payers',
    name: 'Thank payers',
    enabled: true,
    call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    conditions: [{ fact: 'talk_seconds', op: 'gte', value: 30 }],
    action: {
      kind: 'whatsapp_template',
      connection_id: 'conn_1',
      template_name: 'payment_thanks',
      language: 'en',
      variables: { 1: { source: 'contact_field', field: 'name' }, 2: { source: 'fact', fact: 'promise_date' } },
    },
    ...over,
  };
}

/** An automation over two outcomes: not one the editor edits, so read-only (MV86; one over one outcome is edited, MV140). */
const RUN_AUTOMATION: AgencyAutomationRule = {
  id: 'start_flow',
  name: 'Start the dues flow',
  enabled: true,
  call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'callback'] },
  action: { kind: 'run_automation', automation_id: 'auto_42', variables: { name: { source: 'contact_field', field: 'name' } } },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'account_admin';
  mocks.flags = new Set(['agency_automations_enabled']);
  mocks.getIntegrationLink.mockResolvedValue({ link: LINK });
  mocks.getIntegrationConnections.mockResolvedValue({ connections: CONNECTIONS });
  mocks.getIntegrationTemplates.mockResolvedValue({ templates: TEMPLATES, variables: automationVariableCatalogue() });
});
afterEach(cleanup);

describe('the rule editor: who sees it (MV94)', () => {
  it('shows nothing with the automations flag off, and reads nothing', async () => {
    mocks.flags = new Set();
    await renderPage(withRules([thankRule()]));
    rowEdit(0);
    expect(screen.queryByRole('button', { name: /then send whatsapp/i })).toBeNull();
    expect(screen.queryByText(/Settings › Integrations/)).toBeNull();
    expect(screen.queryByTestId('other-automation-rules')).toBeNull();
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
    expect(mocks.getIntegrationTemplates).not.toHaveBeenCalled();
  });

  it('points an account admin to Settings › Integrations when the account is not linked', async () => {
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderPage();
    rowEdit(0);
    const line = within(screen.getByTestId('button-whatsapp-0')).getByTestId('automation-gate-not-linked');
    expect(line.textContent).toContain('connect MagickVoice in Settings › Integrations');
    expect(within(line).getByRole('link', { name: 'Settings › Integrations' }).getAttribute('href')).toBe('/settings/integrations');
    expect(screen.queryByRole('button', { name: /then send whatsapp/i })).toBeNull();
    expect(mocks.getIntegrationConnections).not.toHaveBeenCalled();
  });

  it('names who can link to a reader who cannot, with no link', async () => {
    mocks.role = 'operator';
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderPage();
    rowEdit(0);
    const line = within(screen.getByTestId('button-whatsapp-0')).getByTestId('automation-gate-not-linked');
    expect(line.textContent).toContain('an account admin connects MagickVoice');
    expect(within(line).queryByRole('link')).toBeNull();
  });

  it('says when the link could not be read, and Retry reads it again', async () => {
    mocks.getIntegrationLink.mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 503, details: {} }));
    await renderPage();
    rowEdit(0);
    const row = screen.getByTestId('button-whatsapp-0');
    expect(within(row).getByTestId('automation-gate-unknown').textContent).toContain('Could not check whether this account is connected');
    fireEvent.click(within(row).getByRole('button', { name: 'Retry loading' }));
    await act(async () => {});
    expect(mocks.getIntegrationLink).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Will pay' })).toBeTruthy();
  });

  it('offers "Then send WhatsApp" on each button once the flag is on and the account linked, from the server’s reads only', async () => {
    await renderPage();
    rowEdit(0);
    expect(screen.getByRole('button', { name: 'Then send WhatsApp after Will pay' })).toBeTruthy();
    // Nothing is read until an editor asks.
    expect(mocks.getIntegrationConnections).not.toHaveBeenCalled();
    addMessage();
    await act(async () => {});
    expect(mocks.getIntegrationConnections).toHaveBeenCalledWith('t-1', 'a-1');
    expect(mocks.getIntegrationTemplates).toHaveBeenCalledWith('t-1', 'a-1');
  });
});

describe('the rule editor: its two reads', () => {
  it('says each read is loading', async () => {
    mocks.getIntegrationConnections.mockReturnValue(new Promise(() => {}));
    mocks.getIntegrationTemplates.mockReturnValue(new Promise(() => {}));
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    expect(screen.getByText('Loading the WhatsApp numbers…').getAttribute('role')).toBe('status');
    expect(screen.getByText('Loading the templates…').getAttribute('role')).toBe('status');
  });

  it('says a refused read in the server’s words, and Retry reads it again', async () => {
    const refusal = Object.assign(new Error('x'), {
      statusCode: 503,
      details: { error: 'Service Unavailable', code: 'integration_unavailable', message: 'MagickVoice did not answer. Try again in a minute.' },
    });
    mocks.getIntegrationTemplates.mockRejectedValueOnce(refusal);
    mocks.getIntegrationConnections.mockRejectedValueOnce(refusal);
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent ?? '');
    expect(alerts.some((t) => t.includes('Could not load the templates. MagickVoice did not answer. Try again in a minute.'))).toBe(true);
    expect(alerts.some((t) => t.includes('Could not load the WhatsApp numbers.'))).toBe(true);
    for (const button of screen.getAllByRole('button', { name: 'Retry loading' })) fireEvent.click(button);
    await act(async () => {});
    expect(mocks.getIntegrationTemplates).toHaveBeenCalledTimes(2);
    expect(mocks.getIntegrationConnections).toHaveBeenCalledTimes(2);
    expect(within(screen.getByTestId('rule-template-0')).getByRole('option', { name: 'payment_thanks (English)' })).toBeTruthy();
  });
});

describe('the rule editor: a list cut short (MV80)', () => {
  it('says when the server listed only the first 200 numbers or templates', async () => {
    mocks.getIntegrationConnections.mockResolvedValue({ connections: CONNECTIONS, truncated: true });
    mocks.getIntegrationTemplates.mockResolvedValue({ templates: TEMPLATES, truncated: true, variables: automationVariableCatalogue() });
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    expect(screen.getByTestId('rule-connection-truncated-0').textContent).toBe('Showing the first 200 numbers. Some numbers are not listed.');
    expect(screen.getByTestId('rule-template-truncated-0').textContent).toBe('Showing the first 200 templates. Some templates are not listed.');
  });

  it('says nothing when the lists are whole', async () => {
    mocks.getIntegrationConnections.mockResolvedValue({ connections: CONNECTIONS, truncated: false });
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    expect(screen.queryByTestId('rule-connection-truncated-0')).toBeNull();
    expect(screen.queryByTestId('rule-template-truncated-0')).toBeNull();
  });
});

describe('the rule editor: building a rule (MV87–MV89)', () => {
  it('writes one rule in the existing model, naming the one outcome, with a client id', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    choose(screen.getByLabelText('WhatsApp number to send from'), 'conn_1');
    choose(screen.getByLabelText('Template'), 'payment_thanks\u0000en');
    choose(screen.getByLabelText('Body {{1}} (example: Ravi)'), 'contact');
    choose(screen.getByLabelText('Column for Body {{1}}'), 'name');
    choose(screen.getByLabelText('Body {{2}} (example: 20 Nov)'), 'fact:promise_date');

    const rules = latest.automationRules!;
    expect(rules).toHaveLength(1);
    expect(rules[0]!.id).toMatch(/^[a-z0-9_-]{1,40}$/);
    expect(rules[0]).toEqual({
      id: rules[0]!.id,
      name: 'WhatsApp after Will pay',
      enabled: true,
      call_types: ['campaign'],
      trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
      action: {
        kind: 'whatsapp_template',
        connection_id: 'conn_1',
        template_name: 'payment_thanks',
        language: 'en',
        variables: { 1: { source: 'contact_field', field: 'name' }, 2: { source: 'fact', fact: 'promise_date' } },
      },
    });
    expect(validateConfig(latest, { automationRules: true })).toEqual({});
    // The example: the template's own for a column, the catalogue's for a fact.
    const preview = screen.getByTestId('rule-preview-0');
    expect(preview.textContent).toContain('Body {{1}}Ravi');
    expect(preview.textContent).toContain('Body {{2}}20 Nov');
    // The button's line says what it sends.
    rowEdit(0);
    expect(screen.getByTestId('button-whatsapp-summary-0').textContent).toBe('Then sends WhatsApp ‘payment_thanks’.');
  });

  it('shows each template’s language, and marks one that cannot be sent with why, in words', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    const options = within(screen.getByLabelText('Template')).getAllByRole('option') as HTMLOptionElement[];
    expect(options.map((o) => [o.textContent, o.disabled])).toEqual([
      ['Choose a template', false],
      ['payment_thanks (English)', false],
      ['promo_banner (Hindi): needs a picture or file', true],
      ['pending_one (English): not approved yet', true],
    ]);
    const numbers = within(screen.getByLabelText('WhatsApp number to send from')).getAllByRole('option') as HTMLOptionElement[];
    expect(numbers.map((o) => [o.textContent, o.disabled])).toEqual([
      ['Choose a number', false],
      ['Collections · +919800000001', false],
      ['Old line · +919800000002 (not active)', true],
    ]);
  });

  it('says why a stored rule’s template cannot be sent', async () => {
    await renderPage(withRules([thankRule({ action: { kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'pending_one', language: 'en', variables: {} } })]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-template-why-0').textContent).toBe('Not approved by WhatsApp yet, so it cannot be sent.');
    expect(screen.getByLabelText('Template').getAttribute('aria-describedby')).toContain(screen.getByTestId('rule-template-why-0').id);
  });

  it('holds the save with a message on a parameter left unmapped', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    choose(screen.getByLabelText('WhatsApp number to send from'), 'conn_1');
    choose(screen.getByLabelText('Template'), 'payment_thanks\u0000en');
    choose(screen.getByLabelText('Body {{1}} (example: Ravi)'), 'fact:agent_name');

    const found = validateConfig(latest, { automationRules: true });
    expect(found).toEqual({ 'automation_rules[0].action.variables.2': 'Pick what goes here, or type the text to send.' });
    const unmapped = screen.getByLabelText('Body {{2}} (example: 20 Nov)');
    expect(unmapped.getAttribute('aria-invalid')).toBe('true');
    const said = document.getElementById(unmapped.getAttribute('aria-describedby')!.split(' ')[0]!)!;
    expect(said.textContent).toBe('Pick what goes here, or type the text to send.');
    // Hidden, the rules hold nothing (MV93).
    expect(validateConfig(latest)).toEqual({});
  });

  it('holds the save on a new message with no number and no template', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    expect(validateConfig(latest, { automationRules: true })).toEqual({
      'automation_rules[0].action.connection_id': 'Pick the WhatsApp number to send from.',
      'automation_rules[0].action.template_name': 'Pick a template.',
    });
  });

  it('checks a stored rule against its template once read: a part it needs is held on its row, one it no longer has is said on the rule', async () => {
    await renderPage(withRules([thankRule({ conditions: undefined, action: { ...thankRule().action, variables: { 1: { source: 'fact', fact: 'agent_name' }, old: { source: 'literal', value: 'x' } } } as never })]));
    rowEdit(0);
    await act(async () => {});
    const editor = screen.getByTestId('rule-editor-0');
    const row2 = within(editor).getByLabelText('Body {{2}} (example: 20 Nov)');
    expect(document.getElementById(row2.getAttribute('aria-describedby')!.split(' ')[0]!)!.textContent).toBe('Pick what goes here, or type the text to send.');
    expect(editor.textContent).toContain('This message still fills {{old}}, which the template no longer has');
    expect(validateConfig(latest, { automationRules: true })).toEqual({});
  });

  it('takes fixed text', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    choose(screen.getByLabelText('Template'), 'payment_thanks\u0000en');
    choose(screen.getByLabelText('Body {{1}} (example: Ravi)'), 'literal');
    expect(validateConfig(latest, { automationRules: true })['automation_rules[0].action.variables.1']).toBe('Pick what goes here, or type the text to send.');
    fireEvent.change(screen.getByLabelText('Text for Body {{1}}'), { target: { value: 'Team Magick' } });
    expect((latest.automationRules![0]!.action as { variables: Record<string, unknown> }).variables['1']).toEqual({ source: 'literal', value: 'Team Magick' });
  });
});

describe('the rule editor: the values per trigger (MV65)', () => {
  it('offers an outcome’s values after a button, and not after an unanswered call', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    choose(screen.getByLabelText('Template'), 'payment_thanks\u0000en');
    const afterButton = (within(screen.getByLabelText('Body {{1}} (example: Ravi)')).getAllByRole('option') as HTMLOptionElement[]).map((o) => o.textContent);
    expect(afterButton).toEqual([
      'Choose what goes here',
      'A column of the customer’s roster row',
      'Outcome code',
      'Outcome',
      'Agent’s notes',
      'Talk time in seconds',
      'Call-back time',
      'Promised payment date',
      'Promised amount',
      'When the call ended',
      'Customer’s number',
      'Agent’s name',
      'Campaign name',
      'Fixed text',
    ]);

    // The unanswered outcomes, under Advanced.
    const fold = screen.getByTestId('purpose-advanced') as HTMLDetailsElement;
    fold.open = true;
    fireEvent.click(within(screen.getByTestId('unanswered-whatsapp')).getByRole('button', { name: 'Then send WhatsApp after No answer' }));
    await act(async () => {});
    const editor = screen.getByTestId('rule-editor-1');
    choose(within(editor).getByLabelText('Template'), 'payment_thanks\u0000en');
    const afterUnanswered = (within(within(editor).getByLabelText('Body {{1}} (example: Ravi)')).getAllByRole('option') as HTMLOptionElement[]).map((o) => o.textContent);
    expect(afterUnanswered).not.toContain('Agent’s notes');
    expect(afterUnanswered).not.toContain('Promised payment date');
    expect(afterUnanswered).not.toContain('Call-back time');
    expect(afterUnanswered).toContain('Outcome code');
    expect(latest.automationRules![1]!.trigger).toEqual({ kind: 'call.unanswered', outcomes: ['no_answer'] });
  });

  it('refuses a stored outcome’s value on an unanswered rule, on its row', async () => {
    const unanswered = thankRule({
      id: 'missed',
      trigger: { kind: 'call.unanswered', outcomes: ['no_answer'] },
      conditions: undefined,
    });
    await renderPage(withRules([unanswered]));
    // Its finding opens Advanced.
    expect((screen.getByTestId('purpose-advanced') as HTMLDetailsElement).open).toBe(true);
    await act(async () => {});
    const select = within(screen.getByTestId('rule-editor-0')).getByLabelText('Body {{2}} (example: 20 Nov)');
    expect((select as HTMLSelectElement).value).toBe('fact:promise_date');
    expect(within(select).getByRole('option', { name: 'Promised payment date (not known for this trigger)' })).toBeTruthy();
    expect(select.getAttribute('aria-invalid')).toBe('true');
  });
});

describe('the rule editor: a stored rule (MV88)', () => {
  it('keeps the rule’s id, name and conditions when it is edited', async () => {
    const stored = thankRule();
    await renderPage(withRules([stored]));
    rowEdit(0);
    await act(async () => {});
    expect(screen.getByTestId('rule-conditions-0').textContent).toContain('a condition set outside this screen');
    choose(screen.getByLabelText('Body {{2}} (example: 20 Nov)'), 'fact:agent_name');
    fireEvent.click(screen.getByLabelText('Send this message'));
    const rule = latest.automationRules![0]!;
    expect(rule.id).toBe('thank_payers');
    expect(rule.name).toBe('Thank payers');
    expect(rule.conditions).toEqual(stored.conditions);
    expect(rule.enabled).toBe(false);
    expect((rule.action as { variables: Record<string, unknown> }).variables).toEqual({
      1: { source: 'contact_field', field: 'name' },
      2: { source: 'fact', fact: 'agent_name' },
    });
  });

  it('keeps the id when the template changes, and its mapped values where the keys match', async () => {
    await renderPage(withRules([thankRule()]));
    rowEdit(0);
    await act(async () => {});
    choose(screen.getByLabelText('Template'), '');
    choose(screen.getByLabelText('Template'), 'payment_thanks\u0000en');
    const rule = latest.automationRules![0]!;
    expect(rule.id).toBe('thank_payers');
    // Cleared, then picked again: every key starts unmapped.
    expect((rule.action as { variables: Record<string, unknown> }).variables).toEqual({
      1: { source: 'literal', value: '' },
      2: { source: 'literal', value: '' },
    });
  });

  it('moves a message with its button when a new button’s name changes its code, and removes it with the button', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('button-add'));
    fireEvent.change(screen.getByLabelText('Button name'), { target: { value: 'Paid today' } });
    addMessage('Paid today');
    await act(async () => {});
    expect(latest.automationRules![0]!.trigger).toEqual({ kind: 'call.dispositioned', codes: ['paid_today'] });
    const id = latest.automationRules![0]!.id;
    fireEvent.change(screen.getByLabelText('Button name'), { target: { value: 'Paid in full' } });
    expect(latest.automationRules![0]).toMatchObject({ id, trigger: { kind: 'call.dispositioned', codes: ['paid_in_full'] } });
    expect(screen.getByTestId('button-remove-note-3').textContent).toBe('Removing this button also removes its WhatsApp message.');
    fireEvent.click(screen.getByTestId('button-remove-3'));
    expect(latest.automationRules).toEqual([]);
  });
});

describe('the rule editor: a message follows its own button (MV90)', () => {
  it('keeps a message on its button when the name, typed key by key, passes through another button’s code', async () => {
    await renderPage(withRules([], [...BUTTONS, { code: 'paid', label: 'Paid' }]));
    fireEvent.click(screen.getByTestId('button-add'));
    const name = screen.getByLabelText('Button name');
    fireEvent.change(name, { target: { value: 'Promise' } });
    addMessage('Promise');
    await act(async () => {});
    const id = latest.automationRules![0]!.id;
    expect(latest.automationRules![0]!.trigger).toEqual({ kind: 'call.dispositioned', codes: ['promise'] });
    // Retyped from empty: "Paid" is on the way to "Paid later", and Paid is a button.
    fireEvent.change(name, { target: { value: '' } });
    const typed = 'Paid later';
    for (let i = 1; i <= typed.length; i++) fireEvent.change(name, { target: { value: typed.slice(0, i) } });
    expect(latest.dispositions[4]).toMatchObject({ label: 'Paid later', code: 'paid_later' });
    expect(latest.automationRules).toHaveLength(1);
    expect(latest.automationRules![0]).toMatchObject({ id, trigger: { kind: 'call.dispositioned', codes: ['paid_later'] } });
    // The Paid button has no message; the new one keeps its own.
    expect(screen.queryAllByTestId('button-whatsapp-summary-3')).toHaveLength(0);
  });
});

describe('the rule editor: a run_automation rule over several outcomes (MV86)', () => {
  it('is shown read-only, says it is kept as it is, and is kept unchanged through edits', async () => {
    await renderPage(withRules([RUN_AUTOMATION, thankRule()]));
    const other = screen.getByTestId('other-rule-0');
    expect(other.textContent).toContain('Start the dues flow');
    expect(other.textContent).toContain('After ‘Will pay’ and ‘Callback’: start the MagickVoice automation ‘auto_42’.');
    expect(screen.getByTestId('other-rule-note-0').textContent).toBe(
      'Starts the MagickVoice automation when it fires. It is not changed here, and is kept as it is.',
    );
    expect(within(other).queryByRole('combobox')).toBeNull();

    rowEdit(0);
    await act(async () => {});
    // Only the WhatsApp message is on the button.
    expect(screen.getAllByTestId(/^rule-editor-/)).toHaveLength(1);
    choose(screen.getByLabelText('Body {{1}} (example: Ravi)'), 'fact:agent_name');
    // A rename of the button it fires on, and its WhatsApp message's edit, leave it as it was.
    fireEvent.change(screen.getByLabelText('Button name'), { target: { value: 'Will pay soon' } });
    expect(latest.automationRules![0]).toEqual(RUN_AUTOMATION);
    // A starting point that replaces the buttons keeps it too (its outcome then holds the save).
    fireEvent.click(screen.getByRole('radio', { name: /Start blank/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace buttons' }));
    expect(latest.automationRules).toEqual([RUN_AUTOMATION]);
    expect(validateConfig(latest, { automationRules: true })['automation_rules[0].trigger.codes']).toContain('which this campaign’s buttons no longer have');
  });

  it('is taken away only by its own Remove', async () => {
    await renderPage(withRules([RUN_AUTOMATION]));
    fireEvent.click(screen.getByRole('button', { name: 'Remove the rule Start the dues flow' }));
    expect(latest.automationRules).toEqual([]);
  });
});

describe('the rule editor: the server’s refusal on its fields (MV92)', () => {
  it('marks the button, and puts each key on the field that fixes it', async () => {
    const refusal = {
      'automation_rules[0].action.connection_id': 'must be a MagickVoice id',
      'automation_rules[0].action.variables.2.fact': "'promise_date' is an outcome's: an unanswered call has none.",
      'automation_rules[0].action.language': 'must be a language code such as en, en_US or hi',
      'automation_rules[0].call_types[0]': 'only campaign calls',
    };
    await renderPage(withRules([thankRule()]), refusal);
    expect(screen.getByTestId('button-fix-0')).toBeTruthy();
    // Closed, the row says them, and its Edit names them.
    const edit = screen.getByTestId('button-edit-0');
    expect(edit.getAttribute('aria-describedby')).toBeTruthy();
    rowEdit(0);
    await act(async () => {});
    const editor = screen.getByTestId('rule-editor-0');
    const said = (control: HTMLElement) =>
      (control.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent).join(' | ');
    expect(said(within(editor).getByLabelText('WhatsApp number to send from'))).toBe('must be a MagickVoice id');
    expect(said(within(editor).getByLabelText('Template'))).toBe('must be a language code such as en, en_US or hi');
    expect(said(within(editor).getByLabelText('Body {{2}} (example: 20 Nov)'))).toBe("'promise_date' is an outcome's: an unanswered call has none.");
    expect(within(editor).getByText('only campaign calls').closest('[role="alert"]')).toBeTruthy();
  });

  it('a refusal follows its rule: removing the rule it was about never leaves it on the next one', async () => {
    const second = thankRule({ id: 'second', name: 'Second', conditions: undefined, trigger: { kind: 'call.dispositioned', codes: ['callback'] } });
    await renderPage(withRules([thankRule({ conditions: undefined }), second]), {
      'automation_rules[0].action.connection_id': 'must be a MagickVoice id',
    });
    rowEdit(1);
    await act(async () => {});
    expect(screen.getByTestId('button-fix-0')).toBeTruthy();
    // The refused rule removed: the Callback rule, now rule 0, is not marked with its refusal.
    rowEdit(0);
    await act(async () => {});
    fireEvent.click(within(screen.getByTestId('rule-editor-0')).getByTestId('rule-remove-0'));
    await act(async () => {});
    expect(latest.automationRules!.map((r) => r.id)).toEqual(['second']);
    expect(screen.queryByText('must be a MagickVoice id')).toBeNull();
    expect(screen.queryByTestId('button-fix-1')).toBeNull();
  });

  it('says a refusal of the rules when the editor is not shown, on the step', async () => {
    mocks.flags = new Set();
    await renderPage(withRules([thankRule()]), {
      'automation_rules[0].trigger.codes': 'The outcome list no longer has ‘will_pay’.',
    });
    expect(screen.getByTestId('automation-rule-refusals').textContent).toContain('The outcome list no longer has');
  });
});

describe('the rule editor: its name and its focus', () => {
  it('ties the name’s message to the name field, outside its label', async () => {
    await renderPage(withRules([thankRule()]), { 'automation_rules[0].name': 'Keep the name to 80 characters.' });
    rowEdit(0);
    await act(async () => {});
    const name = within(screen.getByTestId('rule-editor-0')).getByLabelText('Name in the Automations log');
    const said = document.getElementById(name.getAttribute('aria-describedby')!.split(' ')[0]!)!;
    expect(said.textContent).toBe('Keep the name to 80 characters.');
    expect(said.closest('label')).toBeNull();
    expect((name as HTMLInputElement).labels?.[0]?.textContent).toBe('Name in the Automations log');
  });

  it('puts focus on a new message once: opened again later, it does not take it', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    const number = () => within(screen.getByTestId('rule-editor-0')).getByLabelText('WhatsApp number to send from');
    expect(document.activeElement).toBe(number());
    rowEdit(0);
    rowEdit(0);
    await act(async () => {});
    expect(document.activeElement).not.toBe(number());
  });
});

describe('the rule editor: by keyboard', () => {
  it('labels every control, opens a new message on its first control, and gives focus back on Remove', async () => {
    await renderPage();
    rowEdit(0);
    addMessage();
    await act(async () => {});
    const editor = screen.getByTestId('rule-editor-0');
    expect(document.activeElement).toBe(within(editor).getByLabelText('WhatsApp number to send from'));
    choose(within(editor).getByLabelText('Template'), 'payment_thanks\u0000en');
    // Reading order is focus order: every control in the DOM's order, each with a name.
    const focusables = Array.from(editor.querySelectorAll<HTMLElement>('input, select, button'));
    const names = focusables.map((el) => el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent?.trim() ?? el.textContent?.trim());
    expect(names).toEqual([
      'Send this message',
      'Name in the Automations log',
      'WhatsApp number to send from',
      'Template',
      'Body {{1}} (example: Ravi)',
      'Body {{2}} (example: 20 Nov)',
      'Remove this message',
    ]);
    for (const el of focusables) expect(el.tabIndex).toBeGreaterThanOrEqual(0);
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove this message' }));
    await act(async () => {});
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Then send WhatsApp after Will pay' }));
    expect(latest.automationRules).toEqual([]);
  });
});
