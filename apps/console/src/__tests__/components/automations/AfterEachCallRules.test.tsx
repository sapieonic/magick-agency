import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyAutomationRule, AgencyAutomationRunAction } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';

/**
 * "After each call" on Purpose & buttons (`docs/integrations.md` MV176–MV179), as a supervisor meets
 * it, over mocked API calls: a rule made from start to end, each state of "What it does", a column
 * still to pick, what differs, Refresh, how often, a rule saved before all this, the gates and the
 * keyboard.
 */

const mocks = vi.hoisted(() => ({
  role: 'account_admin' as string,
  flags: new Set<string>(['agency_automations_enabled']),
  getIntegrationLink: vi.fn(),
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
  getIntegrationConnections: vi.fn(async () => ({ connections: [] })),
  getIntegrationTemplates: vi.fn(async () => ({ templates: [], variables: [] })),
  getIntegrationAutomations: mocks.getIntegrationAutomations,
  getIntegrationAutomation: mocks.getIntegrationAutomation,
}));

import { PurposeButtonsStep } from '../../../pages/campaigns/agency/setup/PurposeButtonsStep';
import { AfterEachCallSummaries } from '../../../components/agency/automations/AfterEachCallRules';
import { AutomationEditorContext, useAutomationEditor } from '../../../components/agency/automations/AutomationEditorContext';
import { emptyCampaignConfig, validateConfig, type CampaignConfigState } from '../../../utils/agencyCampaignConfigForm';
import type { AgencyAutomationSummary, AgencyIntegrationAutomation } from '../../../types/integrations';

const SUMMARY: AgencyAutomationSummary = {
  state: 'ready',
  lines: [
    { text: 'Sends WhatsApp from Sales phone', depth: 0 },
    { text: 'Waits 1 day', depth: 0 },
    { text: 'Sends email “Your dues” from Accounts', depth: 0 },
  ],
  problems: [],
  inputs: [
    { name: 'customer_number', label: 'Customer’s number', fill: 'auto', fact: 'customer_number', steps: [0] },
    { name: 'customer_email', label: 'Customer’s email', fill: 'column', steps: [2] },
    { name: 'policy_number', label: 'policy_number', fill: 'column', steps: [0] },
  ],
};

const LISTED: AgencyIntegrationAutomation[] = [
  {
    id: 'auto_1', name: 'Dues flow', status: 'active', selectable: true, unselectable_reason: null, event_names: null,
    variable_keys: ['customer_number', 'customer_email', 'policy_number'], updated_at: '2026-12-01T10:00:00.000Z', source: 'agency_call',
  },
  {
    id: 'auto_off', name: 'Old flow', status: 'paused', selectable: false, unselectable_reason: 'paused', event_names: null,
    variable_keys: [], updated_at: '2026-12-01T10:00:00.000Z', source: 'agency_call',
  },
];

let summary: AgencyAutomationSummary | undefined;
let columns: string[] | null;
let latest: CampaignConfigState;
let attention: ((rule: AgencyAutomationRule) => string | null) | undefined;

function Page({ rules }: { rules: AgencyAutomationRule[] }) {
  const editor = useAutomationEditor({ columns, nameColumn: 'name', attention });
  const [config, setConfig] = useState<CampaignConfigState>(() => ({
    ...emptyCampaignConfig(),
    dispositions: [{ code: 'will_pay', label: 'Will pay' }, { code: 'callback', label: 'Callback', requires_datetime: true }],
    automationRules: rules,
  }));
  latest = config;
  return (
    <AutomationEditorContext.Provider value={editor}>
      <PurposeButtonsStep mode="edit" config={config} onChange={(next) => { latest = next; setConfig(next); }} fieldErrors={{}} />
    </AutomationEditorContext.Provider>
  );
}

const settle = () => act(async () => {});
async function renderPage(rules: AgencyAutomationRule[] = []) {
  render(<MemoryRouter><Page rules={rules} /></MemoryRouter>);
  await settle();
}
const section = () => within(screen.getByTestId('after-each-call'));
const pick = async (id: string) => {
  fireEvent.change(section().getByLabelText('Then run'), { target: { value: id } });
  await settle();
};
const addRule = async () => {
  fireEvent.click(section().getByRole('button', { name: 'Add a rule after each call' }));
  await settle();
};
const only = () => latest.automationRules[0]!;
const variables = () => (only().action as AgencyAutomationRunAction).variables;
const findings = () => validateConfig(latest, { automationRules: true });

function stored(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'after', name: 'Follow up', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
    action: {
      kind: 'run_automation', automation_id: 'auto_1', missing_values: 'leave_out',
      variables: {
        customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'Email' },
        policy_number: { source: 'contact_field', field: 'city' },
      },
    },
    frequency: { mode: 'once_per_contact' }, ...over,
  };
}
const openStored = async (rule = stored()) => {
  await renderPage([rule]);
  fireEvent.click(section().getByRole('button', { name: /^Edit the rule/ }));
  await settle();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'account_admin';
  mocks.flags = new Set(['agency_automations_enabled']);
  summary = SUMMARY;
  attention = undefined;
  columns = ['name', 'Email', 'city'];
  mocks.getIntegrationLink.mockResolvedValue({ link: { id: 'l-1', provider: 'magickvoice', status: 'connected' } });
  mocks.getIntegrationAutomations.mockResolvedValue({ automations: LISTED, truncated: false, variables: automationVariableCatalogue() });
  mocks.getIntegrationAutomation.mockImplementation(async (id: string) => ({
    automation: { ...LISTED.find((a) => a.id === id)!, ...(summary ? { summary } : {}) },
  }));
});
afterEach(cleanup);

describe('making a rule (MV176, MV178)', () => {
  it('any call, only if, the automation, its details and how often; what is left to pick is warned about and holds nothing', async () => {
    await renderPage();
    await addRule();
    expect(section().getByText(/^Any call finishes/)).toBeTruthy();
    // It starts on the calls where someone was spoken to (MV182); with both lines removed, on every call.
    expect(section().getByTestId('rule-conditions-start-0').textContent).toBe('For calls where someone was spoken to. Change or remove these if you want other calls.');
    expect(section().getByTestId('after-call-sentence-0').textContent)
      .toBe('When any call finishes, if Outcome is any of ‘Will pay’ or ‘Callback’ and Talk time is at least 1 second: run an automation (not picked yet). Once per contact in this campaign.');
    expect(section().queryByText('Nothing is checked, so it runs after every finished call.')).toBeNull();
    fireEvent.click(section().getByRole('button', { name: /^Remove the condition: Outcome/ }));
    expect(section().queryByTestId('rule-conditions-start-0')).toBeNull();
    expect(only().conditions).toEqual([{ fact: 'talk_seconds', op: 'gte', value: 1 }]);
    fireEvent.click(section().getByRole('button', { name: /^Remove the condition: Talk time/ }));
    expect('conditions' in only()).toBe(false);
    expect(section().getByText('Nothing is checked, so it runs after every finished call.')).toBeTruthy();
    fireEvent.click(section().getByRole('button', { name: 'Add a condition' }));
    fireEvent.change(section().getByLabelText('Condition 1: the value'), { target: { value: 'will_pay' } });
    fireEvent.click(section().getByRole('button', { name: 'Add another' }));
    fireEvent.change(section().getByLabelText('Condition 2: what to check'), { target: { value: 'column:city' } });
    fireEvent.change(section().getByLabelText('Condition 2: the value'), { target: { value: 'Pune' } });
    expect(section().getByText('All of these must be true.')).toBeTruthy();
    await pick('auto_1');

    // Only what Agency cannot fill is asked for; the clear column is chosen, the other is warned about.
    expect((section().getByLabelText('Customer’s email') as HTMLSelectElement).value).toBe('Email');
    const policy = section().getByLabelText('policy_number') as HTMLSelectElement;
    expect(policy.value).toBe('');
    expect(section().getByTestId('rule-details-auto-0').textContent).toBe('Agency fills in from the call: Customer’s number.');
    const warning = 'Choose the column that holds ‘policy_number’. Until you do, the WhatsApp message in step 1 is not sent.';
    expect(document.getElementById(policy.getAttribute('aria-describedby')!)!.textContent).toBe(warning);
    expect(section().getByTestId('rule-summary-0-state').textContent).toContain('Needs attention');
    expect(findings()).toEqual({});
    expect(only()).toMatchObject({
      trigger: { kind: 'call.finished' }, frequency: { mode: 'once_per_contact' },
      conditions: [{ fact: 'outcome_code', op: 'eq', value: 'will_pay' }, { fact: 'contact_field', field: 'city', op: 'eq', value: 'Pune' }],
      action: {
        automation_id: 'auto_1', missing_values: 'leave_out',
        variables: { customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'Email' } },
      },
    });

    fireEvent.change(policy, { target: { value: 'city' } });
    expect(section().getByTestId('rule-summary-0-state').textContent).toContain('Ready to run');
    expect(section().queryByText(warning)).toBeNull();
    // Closed, it reads as a sentence, with its own on and off.
    fireEvent.click(section().getByRole('button', { name: /^Close the rule/ }));
    expect(section().getByTestId('after-call-sentence-0').textContent)
      .toBe('When any call finishes, if Outcome is ‘Will pay’ and ‘city’ is ‘Pune’: run ‘Dues flow’. Once per contact in this campaign.');
    fireEvent.click(section().getByRole('switch', { name: 'Run the rule Automation after each call' }));
    expect(only().enabled).toBe(false);
  });

  it('with no columns known (a template), a column is typed', async () => {
    columns = null;
    await renderPage();
    await addRule();
    await pick('auto_1');
    fireEvent.change(section().getByLabelText('Customer’s email'), { target: { value: 'Email' } });
    expect(variables().customer_email).toEqual({ source: 'contact_field', field: 'Email' });
    fireEvent.change(section().getByLabelText('Customer’s email'), { target: { value: '' } });
    expect(variables()).not.toHaveProperty('customer_email');
    expect(findings()).toEqual({});
  });

  it('a paused automation is greyed with what to do, and Refresh asks past the cache', async () => {
    await renderPage();
    await addRule();
    const off = Array.from((section().getByLabelText('Then run') as HTMLSelectElement).options).find((o) => o.value === 'auto_off')!;
    expect(off.disabled).toBe(true);
    expect(section().getByTestId('rule-automation-greyed-0').textContent).toContain('Switch it on in MagickVoice so Agency can use it.');
    await pick('auto_1');
    fireEvent.click(section().getByRole('button', { name: 'Refresh' }));
    await settle();
    expect(mocks.getIntegrationAutomations).toHaveBeenLastCalledWith('t-1', 'a-1', { refresh: true });
    expect(mocks.getIntegrationAutomation).toHaveBeenLastCalledWith('auto_1', 't-1', 'a-1', { refresh: true });
    // Help in words: nothing links out.
    expect(section().getByText('Create in MagickVoice')).toBeTruthy();
    expect(section().queryByRole('link')).toBeNull();
  });
});

describe('What it does: every state (MV167, MV179)', () => {
  const stateText = () => section().getByTestId('rule-summary-0-state').textContent;

  it('ready: the steps numbered, and ready to run', async () => {
    await openStored();
    expect(stateText()).toContain('Ready to run');
    expect(section().getAllByRole('listitem').map((li) => li.textContent)).toEqual(expect.arrayContaining(['1.Sends WhatsApp from Sales phone', '2.Waits 1 day']));
    expect(section().queryByTestId('rule-summary-0-problems')).toBeNull();
  });

  it('the sender logged out: the server’s words for what stops and what still goes', async () => {
    summary = { ...SUMMARY, state: 'needs_attention', problems: [{ text: 'Sales phone is logged out. Ask your MagickVoice admin to link it again.', effect: 'Until then the WhatsApp message in step 1 is not sent. The other messages still go.' }] };
    await openStored();
    expect(stateText()).toContain('Needs attention');
    expect(section().getByTestId('rule-summary-0-problems').textContent)
      .toBe('Sales phone is logged out. Ask your MagickVoice admin to link it again. Until then the WhatsApp message in step 1 is not sent. The other messages still go.');
    expect(findings()).toEqual({});
  });

  it('switched off in MagickVoice', async () => {
    summary = { ...SUMMARY, state: 'paused' };
    await openStored();
    expect(stateText()).toContain('Switched off in MagickVoice. Calls that finish now are not sent later.');
  });

  it('an automation of an older MagickVoice cannot be checked, is never "ready", and its values are named as before', async () => {
    summary = { state: 'not_described', lines: [], problems: [], inputs: null };
    await openStored();
    expect(stateText()).toContain('Agency cannot check this automation.');
    expect(section().queryByText(/Ready to run/)).toBeNull();
    expect(section().getByLabelText('customer_email')).toBeTruthy();
    expect(section().queryByTestId('rule-details-0')).toBeNull();
  });

  it('not checked just now: says so, never "ready"', async () => {
    summary = { ...SUMMARY, state: 'not_checked' };
    await openStored();
    expect(stateText()).toContain('Agency could not check this automation just now.');
  });

  it('the read refused: the server’s words and Try again; the rule is edited and saved all the same', async () => {
    mocks.getIntegrationAutomation.mockRejectedValueOnce(Object.assign(new Error('x'), {
      statusCode: 503, details: { code: 'integration_unavailable', message: 'Could not reach MagickVoice. Try again in a minute.' },
    }));
    await openStored();
    expect(section().getByText(/Could not check this automation\. Could not reach MagickVoice\b/)).toBeTruthy();
    expect(section().getByLabelText('How often')).toBeTruthy();
    expect(findings()).toEqual({});
    expect(latest.automationRules).toEqual([stored()]);
  });

  it('the account’s automations refused: their error, never an empty list', async () => {
    mocks.getIntegrationAutomations.mockRejectedValue(Object.assign(new Error('x'), {
      statusCode: 503, details: { code: 'integration_unavailable', message: 'Could not reach MagickVoice. Try again in a minute.' },
    }));
    await openStored();
    expect(section().getAllByText(/Could not reach MagickVoice\b/).length).toBeGreaterThan(0);
    expect(section().queryByTestId('rule-automation-empty-0')).toBeNull();
    expect(findings()).toEqual({});
  });
});

describe('a rule and its automation apart (MV167, MV178)', () => {
  it('is said, and brought in step only when asked', async () => {
    const rule = stored({ action: { kind: 'run_automation', automation_id: 'auto_1', missing_values: 'leave_out', variables: { customer_name: { source: 'contact_field', field: 'name' }, policy_number: { source: 'contact_field', field: 'city' } } } });
    await openStored(rule);
    expect(section().getByTestId('rule-summary-0-problems').textContent).toContain('This automation now also needs Customer’s number.');
    expect(section().getByTestId('rule-summary-0-problems').textContent).toContain('This automation no longer uses Customer’s name.');
    expect(latest.automationRules).toEqual([rule]);
    fireEvent.click(section().getByRole('button', { name: 'Update the rule' }));
    expect(Object.keys(variables())).toEqual(['customer_number', 'customer_email', 'policy_number']);
    expect(section().getByTestId('rule-summary-0-state').textContent).toContain('Ready to run');
  });

  it('a clear column on a stored rule is offered, not taken', async () => {
    const { customer_email: _gone, ...rest } = (stored().action as AgencyAutomationRunAction).variables;
    void _gone;
    const rule = stored({ action: { kind: 'run_automation', automation_id: 'auto_1', missing_values: 'leave_out', variables: rest } });
    await openStored(rule);
    expect(latest.automationRules).toEqual([rule]);
    fireEvent.click(section().getByRole('button', { name: 'Use the column ‘Email’' }));
    expect(variables().customer_email).toEqual({ source: 'contact_field', field: 'Email' });
  });
});

describe('how often, on a button’s rule saved before it existed (MV162)', () => {
  const OLD: AgencyAutomationRule = {
    id: 'old', name: 'Old one', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: { kind: 'run_automation', automation_id: 'auto_1', variables: { who: { source: 'contact_field', field: 'name' } } },
  };
  it('reads "Every call", is not written by being opened, and is by being changed', async () => {
    await renderPage([OLD]);
    fireEvent.click(screen.getByTestId('button-edit-0'));
    await settle();
    const often = screen.getByLabelText('How often') as HTMLSelectElement;
    expect(often.selectedOptions[0]!.textContent).toBe('Every call');
    expect(latest.automationRules).toEqual([OLD]);
    expect(JSON.stringify(latest.automationRules)).toBe(JSON.stringify([OLD]));
    fireEvent.change(often, { target: { value: 'once_in_hours' } });
    fireEvent.change(screen.getByLabelText('Hours between two runs for one contact'), { target: { value: '' } });
    expect(findings()['automation_rules[0].frequency.hours']).toBe('Type whole hours, from 1 to 720.');
    fireEvent.change(screen.getByLabelText('Hours between two runs for one contact'), { target: { value: '48' } });
    expect(only().frequency).toEqual({ mode: 'once_in_hours', hours: 48 });
    expect(findings()).toEqual({});
  });
});

describe('who sees it, and the keyboard', () => {
  it('nothing with the flag off; without a link the gate’s line, and the rules it holds kept in words', async () => {
    mocks.flags = new Set();
    await renderPage([stored()]);
    expect(screen.queryByTestId('after-each-call')).toBeNull();
    cleanup();
    mocks.flags = new Set(['agency_automations_enabled']);
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await renderPage([stored()]);
    expect(section().getByText(/To run a MagickVoice automation after each call,/)).toBeTruthy();
    expect(section().getByText(/It is kept as it is\.$/)).toBeTruthy();
    expect(section().queryByRole('button')).toBeNull();
    expect(mocks.getIntegrationAutomations).not.toHaveBeenCalled();
  });

  it('a reader who cannot edit sees each rule in words', () => {
    render(<AfterEachCallSummaries rules={[stored({ enabled: false })]} dispositions={[]} />);
    expect(screen.getByTestId('after-each-call-read-only').textContent)
      .toBe('After each callFollow up (switched off)When any call finishes: run a MagickVoice automation. Once per contact in this campaign.');
  });

  it('focus: a condition added, the next one on Remove, and Add after the rule is removed', async () => {
    await renderPage();
    await addRule();
    expect(document.activeElement).toBe(section().getByLabelText('Then run'));
    const add = section().getByTestId('rule-condition-add-0');
    fireEvent.click(add);
    expect(document.activeElement).toBe(section().getByLabelText('Condition 3: what to check'));
    fireEvent.click(section().getAllByRole('button', { name: /^Remove the condition/ })[0]!);
    expect(document.activeElement).toBe(section().getByLabelText('Condition 1: what to check'));
    fireEvent.click(section().getAllByRole('button', { name: /^Remove the condition/ })[0]!);
    fireEvent.click(section().getByRole('button', { name: /^Remove the condition/ }));
    expect(document.activeElement).toBe(section().getByTestId('rule-condition-add-0'));
    expect('conditions' in only()).toBe(false);
    fireEvent.click(section().getByRole('button', { name: 'Remove this rule' }));
    expect(latest.automationRules).toEqual([]);
    expect(document.activeElement).toBe(section().getByRole('button', { name: 'Add a rule after each call' }));
  });

  it('a rule just added shows no error and asks for no values, until the person leaves it (MV182)', async () => {
    await renderPage();
    await addRule();
    const PICK = 'Pick the MagickVoice automation to start.';
    const row = () => section().getByTestId('after-call-rule-0');
    // The save is held all the same.
    expect(findings()).toEqual({ 'automation_rules[0].action.automation_id': PICK });
    const quiet = () => {
      expect(section().queryByText(PICK)).toBeNull();
      expect(row().hasAttribute('data-invalid')).toBe(false);
      expect(section().getByLabelText('Then run').hasAttribute('aria-invalid')).toBe(false);
    };
    quiet();
    expect(section().queryByText('Values the automation gets')).toBeNull();
    expect(section().queryByLabelText('Name of a new value')).toBeNull();
    // From one of its controls to another, or to another window: still in the rule.
    fireEvent.blur(section().getByLabelText('Then run'), { relatedTarget: section().getByTestId('rule-condition-add-0') });
    section().getByLabelText('Then run').focus();
    fireEvent.blur(section().getByLabelText('Then run'), { relatedTarget: null });
    quiet();
    fireEvent.blur(section().getByLabelText('Then run'), { relatedTarget: section().getByRole('button', { name: 'Add a rule after each call' }) });
    expect(section().getByText(PICK)).toBeTruthy();
    expect(row().hasAttribute('data-invalid')).toBe(true);
    // Left once, it stays said; and one opened later says it from the start.
    section().getByLabelText('Then run').focus();
    expect(section().getByText(PICK)).toBeTruthy();
  });

  it('a rule just added and closed with nothing picked says what is missing on its row', async () => {
    await renderPage();
    await addRule();
    fireEvent.click(section().getByRole('button', { name: /^Close the rule/ }));
    expect(section().getByTestId('after-call-rule-0').textContent).toContain('Pick the MagickVoice automation to start.');
  });

  it('opening a rule from before adds no condition, and says nothing about a start', async () => {
    const rule = stored();
    await openStored(rule);
    expect(only()).toEqual(rule);
    expect(section().queryByTestId('rule-conditions-start-0')).toBeNull();
    expect(section().getByText('Nothing is checked, so it runs after every finished call.')).toBeTruthy();
  });

  it('a detail only some of the rule’s calls have is said beside the details, and changes nothing else (MV183)', async () => {
    summary = { ...SUMMARY, inputs: [{ name: 'callback_at', label: 'Call-back time', fill: 'auto', fact: 'callback_at', steps: [2] }] };
    const { action } = stored();
    await openStored(stored({ action: { ...action, variables: { callback_at: { source: 'fact', fact: 'callback_at' } } } as AgencyAutomationRunAction }));
    expect(section().getByTestId('rule-details-sometimes-0').textContent)
      .toBe('Only ‘Callback’ asks for the call-back time. After any other outcome, the email in step 3 is not sent.');
    expect(section().getByTestId('rule-summary-0-state').textContent).toContain('Ready to run');
    expect(findings()).toEqual({});
    fireEvent.click(section().getByRole('button', { name: 'Add a condition' }));
    fireEvent.change(section().getByLabelText('Condition 1: the value'), { target: { value: 'callback' } });
    expect(section().queryByTestId('rule-details-sometimes-0')).toBeNull();
  });

  it('closed, a rule whose automation needs attention says why; open, "What it does" says it (MV180)', async () => {
    attention = (rule) => (rule.id === 'after' ? 'Needs attention: Sales phone is logged out.' : null);
    await renderPage([stored(), stored({ id: 'other', name: 'Other' })]);
    const edit = section().getByRole('button', { name: 'Edit the rule Follow up' });
    const line = section().getByTestId('after-call-attention-0');
    expect(line.textContent).toContain('Needs attention: Sales phone is logged out.');
    expect(edit.getAttribute('aria-describedby')).toBe(line.id);
    expect(section().queryByTestId('after-call-attention-1')).toBeNull();
    fireEvent.click(edit);
    await settle();
    expect(section().queryByTestId('after-call-attention-0')).toBeNull();
  });

  it('closed, a rule that needs fixing says so on its row, and Edit names it', async () => {
    await renderPage([stored({ conditions: [{ fact: 'outcome_code', op: 'eq', value: 'gone' }] })]);
    const edit = section().getByRole('button', { name: 'Edit the rule Follow up' });
    const described = edit.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent).join(' ');
    expect(described).toContain('no longer have ‘gone’');
  });
});
