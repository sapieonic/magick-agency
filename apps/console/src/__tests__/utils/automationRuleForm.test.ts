import { describe, expect, it } from 'vitest';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import {
  automationRuleFindings,
  automationVariableNameProblem,
  followCatalogEditRuleRows,
  isCampaignRulePath,
  isEditableRule,
  newAutomationRule,
  newWhatsappRule,
  otherRules,
  refusalForRulesNow,
  ruleFieldMessages,
  rulesAfterButtonsReplaced,
  rulesTheCatalogCanFire,
  ruleSummary,
  targetOf,
  withAutomation,
  withTemplate,
} from '../../utils/integrations/automationRuleForm';
import { automationRuleWords } from '../../utils/integrations/automationRuleWords';
import { buildConfigPayload, configFromCampaign, editCatalog, emptyCampaignConfig } from '../../utils/agencyCampaignConfigForm';
import type { AgencyCampaign, AgencyDispositionEntry } from '../../types/agency-campaign';
import { changedSettings } from '../../utils/campaignSettingsChanges';
import { settingsTabOfChange } from '../../utils/campaignSettingsSections';
import { setupStepOfField } from '../../utils/campaignSetup/setupSteps';

/**
 * The rule editor's form rules (`docs/integrations.md` MV85–MV93): which rules it edits, a new
 * rule, a template picked, the rules following the buttons, what holds a save, and where a
 * refusal's key lands.
 */

const BUTTONS: AgencyDispositionEntry[] = [
  { code: 'will_pay', label: 'Will pay' },
  { code: 'callback', label: 'Callback', requires_datetime: true },
];

function wa(id: string, codes: string[], over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id,
    enabled: true,
    call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes },
    action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: { 1: { source: 'fact', fact: 'agent_name' } } },
    ...over,
  };
}

const RUN: AgencyAutomationRule = {
  id: 'run',
  enabled: true,
  call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
};

/** An automation over two outcomes: not one the editor edits (MV86). */
const RUN_MULTI: AgencyAutomationRule = { ...RUN, id: 'run_multi', trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'callback'] } };

/** An automation on the campaign's own pause (MV145). */
const ON_PAUSE: AgencyAutomationRule = {
  id: 'on_pause', enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.paused' },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: { why: { source: 'fact', fact: 'pause_reason' } } },
};

describe('which rules the editor edits (MV85, MV86)', () => {
  it('edits a WhatsApp message after one button or one unanswered outcome, and nothing else', () => {
    expect(targetOf(wa('a', ['will_pay']))).toEqual({ kind: 'code', code: 'will_pay' });
    expect(targetOf(wa('b', ['will_pay', 'callback']))).toBeNull();
    expect(targetOf(wa('c', [], { trigger: { kind: 'call.unanswered', outcomes: ['busy'] } }))).toEqual({ kind: 'unanswered', outcome: 'busy' });
    expect(isEditableRule(wa('d', ['gone']), BUTTONS)).toBe(false);
    expect(isEditableRule(wa('e', ['no_disposition']), BUTTONS)).toBe(false);
    expect(otherRules([wa('a', ['will_pay']), RUN_MULTI, wa('b', ['will_pay', 'callback'])], BUTTONS).map((r) => r.index)).toEqual([1, 2]);
  });

  it('edits an automation after one outcome, and on one of the campaign’s own changes; never a WhatsApp rule on one (MV140, MV145)', () => {
    expect(targetOf(RUN)).toEqual({ kind: 'code', code: 'will_pay' });
    expect(targetOf({ ...RUN, trigger: { kind: 'call.unanswered', outcomes: ['busy'] } })).toEqual({ kind: 'unanswered', outcome: 'busy' });
    expect(targetOf(ON_PAUSE)).toEqual({ kind: 'campaign', trigger: 'campaign.paused' });
    expect(targetOf(RUN_MULTI)).toBeNull();
    expect(targetOf(wa('w', [], { trigger: { kind: 'campaign.stopped' } }))).toBeNull();
    expect(isEditableRule(ON_PAUSE, [])).toBe(true);
    expect(otherRules([RUN, ON_PAUSE, wa('w', [], { trigger: { kind: 'campaign.stopped' } })], BUTTONS).map((r) => r.index)).toEqual([2]);
  });

  it('a campaign trigger’s rule is Agents & timing’s, every other rule Purpose & buttons’ (MV145)', () => {
    const rules = [wa('a', ['will_pay']), ON_PAUSE];
    expect(isCampaignRulePath('automation_rules[1].action.automation_id', rules)).toBe(true);
    expect(isCampaignRulePath('automation_rules[0].action.connection_id', rules)).toBe(false);
    expect(isCampaignRulePath('automation_rules', rules)).toBe(false);
    expect(setupStepOfField('automation_rules[1].action.variables.why.fact', rules)).toBe('agents');
    expect(setupStepOfField('automation_rules[0].action.template_name', rules)).toBe('purpose');
  });
});

describe('a new automation rule, and an automation picked (MV140, MV142)', () => {
  it('is on, a campaign call, the one outcome or change, nothing picked, with a UUID id', () => {
    const rule = newAutomationRule({ kind: 'code', code: 'will_pay' }, 'Will pay');
    expect(rule.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rule).toMatchObject({
      name: 'Automation after Will pay', enabled: true, call_types: ['campaign'],
      trigger: { kind: 'call.dispositioned', codes: ['will_pay'] }, action: { kind: 'run_automation', automation_id: '', variables: {} },
    });
    expect(newAutomationRule({ kind: 'campaign', trigger: 'campaign.completed' }, 'when the campaign is completed')).toMatchObject({
      name: 'Automation when the campaign is completed', trigger: { kind: 'campaign.completed' },
    });
    expect(newAutomationRule({ kind: 'unanswered', outcome: 'busy' }, 'Busy').trigger).toEqual({ kind: 'call.unanswered', outcomes: ['busy'] });
  });

  it('picking an automation keeps the id and the map; an empty map takes the names its sample declares, unmapped', () => {
    const fresh = newAutomationRule({ kind: 'code', code: 'will_pay' }, 'Will pay', 'r1');
    const picked = withAutomation(fresh, { id: 'auto_9', name: 'Dues flow', variable_keys: ['customer_name', 'amount'] });
    expect(picked.id).toBe('r1');
    expect(picked.action).toEqual({
      kind: 'run_automation', automation_id: 'auto_9', automation_name: 'Dues flow',
      variables: { customer_name: { source: 'literal', value: '' }, amount: { source: 'literal', value: '' } },
    });
    const none = withAutomation(RUN, { id: 'auto_2', name: 'Second flow', variable_keys: [] });
    expect(none.action).toEqual({ kind: 'run_automation', automation_id: 'auto_2', automation_name: 'Second flow', variables: {} });
    const mapped = withAutomation(ON_PAUSE, { id: 'auto_2', name: 'Second flow', variable_keys: ['x'] });
    expect(mapped.action).toMatchObject({ variables: { why: { source: 'fact', fact: 'pause_reason' } } });
  });

  it('a value’s name: letters, digits and _ up to 64, once, at most 20', () => {
    expect(automationVariableNameProblem('', {})).toBe('Type a name for the value.');
    expect(automationVariableNameProblem('header.name', {})).toMatch(/letters, numbers and _/);
    expect(automationVariableNameProblem('x'.repeat(65), {})).toMatch(/letters, numbers and _/);
    expect(automationVariableNameProblem('ok_1', { ok_1: 1 })).toBe('This automation already gets a value with this name.');
    expect(automationVariableNameProblem('ok', Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 1])))).toMatch(/up to 20/);
    expect(automationVariableNameProblem('ok', {})).toBeNull();
  });

  it('says what it starts, by name where the list was read, and never by its id', () => {
    expect(ruleSummary(RUN)).toBe('Then starts a MagickVoice automation.');
    expect(ruleSummary({ ...RUN, enabled: false }, () => null)).toBe('Would start a MagickVoice automation, but it is switched off.');
    expect(ruleSummary(RUN, (id) => (id === 'auto_1' ? 'Thank payers' : null))).toBe('Then starts the MagickVoice automation ‘Thank payers’.');
    expect(ruleSummary({ ...RUN, enabled: false, action: { kind: 'run_automation', automation_id: '', variables: {} } }))
      .toBe('Would start a MagickVoice automation (not set up yet), but it is switched off.');
  });
});

describe('what holds an automation rule’s save (MV142, MV145)', () => {
  it('no automation, an empty text, a call fact on a campaign change, a column on one, pause_reason off a pause', () => {
    const rules: AgencyAutomationRule[] = [
      { ...RUN, action: { kind: 'run_automation', automation_id: '', variables: { empty: { source: 'literal', value: ' ' }, notes: { source: 'fact', fact: 'notes' } } } },
      {
        ...ON_PAUSE,
        action: {
          kind: 'run_automation', automation_id: 'auto_1',
          variables: {
            why: { source: 'fact', fact: 'pause_reason' },
            what: { source: 'fact', fact: 'transition' },
            name: { source: 'fact', fact: 'campaign_name' },
            agent: { source: 'fact', fact: 'agent_name' },
            who: { source: 'contact_field', field: 'name' },
          },
        },
      },
      { ...ON_PAUSE, id: 'on_stop', trigger: { kind: 'campaign.stopped' } },
    ];
    expect(automationRuleFindings(rules, BUTTONS)).toEqual({
      'automation_rules[0].action.automation_id': 'Pick the MagickVoice automation to start.',
      'automation_rules[0].action.variables.empty': 'Pick what goes here, or type the text to send.',
      'automation_rules[1].action.variables.agent': 'This is not known for this change of the campaign. Pick something else.',
      'automation_rules[1].action.variables.who': 'A campaign’s own change has no customer, so a column of the customer’s row cannot be used. Pick something else.',
      'automation_rules[2].action.variables.why': 'This is not known for this change of the campaign. Pick something else.',
    });
  });

  it('a value name a rule already holds never holds the save: a stored phase-2 name (`header.name`) is kept (MV142 amended)', () => {
    const rules: AgencyAutomationRule[] = [
      { ...RUN, action: { kind: 'run_automation', automation_id: 'auto_1', variables: { 'header.name': { source: 'literal', value: 'x' }, amount: { source: 'literal', value: '5' } } } },
    ];
    expect(automationRuleFindings(rules, BUTTONS)).toEqual({});
    // A new name is judged when it is added.
    expect(automationVariableNameProblem('header.other', rules[0]!.action.variables)).toMatch(/letters, numbers and _/);
  });

  it('more than 20 values is said on the map', () => {
    const variables = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, { source: 'literal' as const, value: 'v' }]));
    expect(automationRuleFindings([{ ...RUN, action: { kind: 'run_automation', automation_id: 'a', variables } }], BUTTONS))
      .toEqual({ 'automation_rules[0].action.variables': 'An automation can get up to 20 values.' });
  });
});

describe('a new rule and a template (MV87, MV89)', () => {
  it('is on, a campaign call, the one outcome, nothing picked, with a UUID id', () => {
    const rule = newWhatsappRule({ kind: 'code', code: 'will_pay' }, 'Will pay');
    expect(rule.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rule).toMatchObject({ name: 'WhatsApp after Will pay', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['will_pay'] } });
    expect(newWhatsappRule({ kind: 'unanswered', outcome: 'no_answer' }, 'x'.repeat(200)).name).toHaveLength(80);
  });

  it('a template keeps what each of its keys was mapped to, starts the rest unmapped and drops keys it lacks', () => {
    const rule = wa('a', ['will_pay'], {
      action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 'old', language: 'en', variables: { 1: { source: 'fact', fact: 'agent_name' }, gone: { source: 'literal', value: 'x' } } },
    });
    const next = withTemplate(rule, {
      id: 't', name: 'fresh', language: 'hi', category: null, status: 'approved', sendable: true, unsendable_reason: null,
      parameters: [
        { variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: null },
        { variable: 'header.name', label: 'Header {{name}}', component: 'header', type: 'text', example: null },
        { variable: null, label: 'Header image', component: 'header', type: 'image', example: null },
      ],
    });
    expect(next.id).toBe('a');
    expect(next.action).toEqual({
      kind: 'whatsapp_template', connection_id: 'c', template_name: 'fresh', language: 'hi',
      variables: { 1: { source: 'fact', fact: 'agent_name' }, 'header.name': { source: 'literal', value: '' } },
    });
  });
});

/** The rules after one edit with no rows held: each rule's row read from its code. */
const followRows = (...args: Parameters<typeof followCatalogEditRuleRows>) => followCatalogEditRuleRows(...args).rules;

describe('the rules follow the buttons (MV90)', () => {
  const after = (label: string) => [{ ...BUTTONS[0]!, code: label }, BUTTONS[1]!];

  it('a code moved by a rename moves its WhatsApp messages and automations, never a rule over several outcomes', () => {
    const rules = [wa('a', ['will_pay']), RUN, RUN_MULTI, ON_PAUSE];
    const next = followRows(rules, BUTTONS, after('will_pay_soon'), { type: 'rename', index: 0, label: 'Will pay soon' });
    expect(next[0]!.trigger).toEqual({ kind: 'call.dispositioned', codes: ['will_pay_soon'] });
    expect(next[0]!.id).toBe('a');
    expect(next[1]!).toEqual({ ...RUN, trigger: { kind: 'call.dispositioned', codes: ['will_pay_soon'] } });
    expect(next[2]).toBe(RUN_MULTI);
    expect(next[3]).toBe(ON_PAUSE);
  });

  it('a hand-typed code moves them too, unless another button still has the old code', () => {
    const rules = [wa('a', ['will_pay'])];
    expect(followRows(rules, BUTTONS, after('paid'), { type: 'setCode', index: 0, code: 'paid' })[0]!.trigger)
      .toEqual({ kind: 'call.dispositioned', codes: ['paid'] });
    const twice = [...BUTTONS, { code: 'will_pay', label: 'Again' }];
    const renamed = [{ ...twice[0]!, code: 'paid' }, twice[1]!, twice[2]!];
    expect(followRows(rules, twice, renamed, { type: 'setCode', index: 0, code: 'paid' })).toBe(rules);
  });

  it('a button removed takes its WhatsApp messages and automations, and leaves every other rule', () => {
    const rules = [wa('a', ['will_pay']), wa('b', ['callback']), RUN, wa('c', ['will_pay', 'callback']), RUN_MULTI, ON_PAUSE];
    const next = followRows(rules, BUTTONS, [BUTTONS[1]!], { type: 'remove', index: 0 });
    expect(next.map((r) => r.id)).toEqual(['b', 'c', 'run_multi', 'on_pause']);
  });

  it('a message follows its row key by key, past a code another button has (typing "Paid later" over "Will pay" with "Paid" there)', () => {
    // "Paid" first, then a new button "Will pay" whose code follows its name.
    let state = { dispositions: [{ code: 'paid', label: 'Paid' }, { code: 'will_pay', label: 'Will pay' }] as AgencyDispositionEntry[], autoCodeRows: new Set([1]) as ReadonlySet<number> };
    let rules: AgencyAutomationRule[] = [wa('a', ['will_pay'])];
    let rows = {};
    const typed = 'Paid later';
    for (let i = 1; i <= typed.length; i++) {
      const edit = { type: 'rename' as const, index: 1, label: typed.slice(0, i) };
      const next = editCatalog(state, edit);
      const followed = followCatalogEditRuleRows(rules, state.dispositions, next.dispositions, edit, rows);
      state = next;
      rules = followed.rules;
      rows = followed.rows;
    }
    expect(state.dispositions.map((d) => d.code)).toEqual(['paid', 'paid_later']);
    expect(rules).toEqual([{ ...wa('a', ['paid_later']) }]);
    expect(rows).toEqual({ a: 1 });
  });

  it('without a row held, a rule on a code two buttons share stays on the first', () => {
    const twice = [{ code: 'paid', label: 'Paid' }, { code: 'paid', label: 'Paid' }];
    const rules = [wa('a', ['paid'])];
    const renamed = [twice[0]!, { code: 'paid_l', label: 'Paid l' }];
    expect(followCatalogEditRuleRows(rules, twice, renamed, { type: 'rename', index: 1, label: 'Paid l' })).toEqual({ rules, rows: { a: 0 } });
  });

  it('a move changes nothing', () => {
    const rules = [wa('a', ['will_pay'])];
    expect(followRows(rules, BUTTONS, [BUTTONS[1]!, BUTTONS[0]!], { type: 'move', index: 0, delta: 1 })).toBe(rules);
  });

  it('buttons replaced whole drop the editable messages of buttons that are gone, and keep the rest', () => {
    const rules = [wa('a', ['will_pay']), wa('b', ['callback']), RUN, RUN_MULTI, ON_PAUSE, wa('u', [], { trigger: { kind: 'call.unanswered', outcomes: ['busy'] } })];
    expect(rulesAfterButtonsReplaced(rules, BUTTONS, [BUTTONS[1]!]).map((r) => r.id)).toEqual(['b', 'run_multi', 'on_pause', 'u']);
  });

  it('a template’s rules its buttons cannot fire are left out, as the server’s fill-in does (MV35)', () => {
    expect(rulesTheCatalogCanFire([wa('a', ['will_pay']), RUN, wa('n', ['no_disposition']), wa('g', ['gone'])], [BUTTONS[1]!]).map((r) => r.id))
      .toEqual(['n']);
  });
});

describe('what holds a save (MV89, MV91)', () => {
  it('an outcome no button has, on any rule; the rest on the rules the editor edits', () => {
    const rules: AgencyAutomationRule[] = [
      wa('a', ['will_pay'], {
        action: {
          kind: 'whatsapp_template', connection_id: '', template_name: '', language: '',
          variables: {
            1: { source: 'literal', value: '  ' },
            2: { source: 'contact_field', field: '' },
            3: { source: 'literal', value: 'x'.repeat(501) },
            4: { source: 'fact', fact: 'notes' },
          },
        },
      }),
      { ...RUN, trigger: { kind: 'call.dispositioned', codes: ['gone'] } },
      wa('u', [], {
        trigger: { kind: 'call.unanswered', outcomes: ['busy'] },
        action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: { 1: { source: 'fact', fact: 'promise_amount' } } },
      }),
    ];
    expect(automationRuleFindings(rules, BUTTONS)).toEqual({
      'automation_rules[0].action.connection_id': 'Pick the WhatsApp number to send from.',
      'automation_rules[0].action.template_name': 'Pick a template.',
      'automation_rules[0].action.variables.1': 'Pick what goes here, or type the text to send.',
      'automation_rules[0].action.variables.2': 'Pick the column of the customer’s row.',
      'automation_rules[0].action.variables.3': 'Keep the text to 500 characters.',
      'automation_rules[1].trigger.codes': 'This rule fires on ‘gone’, which this campaign’s buttons no longer have. Remove the rule, or add the button back.',
      'automation_rules[2].action.variables.1': 'This is not known when a call is not answered. Pick something else.',
    });
  });

  it('with the templates read, the template’s parameters: one it needs and the rule does not map holds its row, one it no longer has is said on the rule', () => {
    const template = {
      id: 't1', name: 't', language: 'en', category: 'utility', status: 'approved', sendable: true, unsendable_reason: null,
      parameters: [
        { variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: null },
        { variable: '2', label: 'Body {{2}}', component: 'body', type: 'text', example: null },
      ],
    } as const;
    const rule = wa('a', ['will_pay'], {
      action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: { 1: { source: 'fact', fact: 'agent_name' }, old: { source: 'literal', value: '' } } },
    });
    const found = automationRuleFindings([rule], BUTTONS, [template as never]);
    expect(found).toEqual({
      'automation_rules[0].action.variables.2': 'Pick what goes here, or type the text to send.',
      'automation_rules[0]': expect.stringContaining('still fills {{old}}, which the template no longer has'),
    });
    // The stale part is said on the rule as a whole, where the editor shows it (no row of its own).
    expect(ruleFieldMessages(found, 0, ['1', '2'])['automation_rules[0]']).toContain('{{old}}');
    // Without the list (or a template not listed), the stored keys only, as before.
    expect(automationRuleFindings([rule], BUTTONS)).toEqual({ 'automation_rules[0].action.variables.old': 'Pick what goes here, or type the text to send.' });
    expect(automationRuleFindings([rule], BUTTONS, [])).toEqual({ 'automation_rules[0].action.variables.old': 'Pick what goes here, or type the text to send.' });
  });

  it('a refusal on a part the editor shows no row for is said on the rule', () => {
    expect(ruleFieldMessages({ 'automation_rules[0].action.variables.gone.source': 'unknown' }, 0, ['1'])).toEqual({ 'automation_rules[0]': 'unknown' });
  });

  it('more rules than a campaign holds', () => {
    const many = Array.from({ length: 21 }, (_, i) => wa(`r${i}`, ['will_pay']));
    expect(automationRuleFindings(many, BUTTONS)['automation_rules']).toBe('A campaign can have up to 20 automation rules.');
  });
});

describe('where a refusal lands (MV92)', () => {
  it('each key on the field that fixes it, the longest variable key first', () => {
    expect(ruleFieldMessages({
      'automation_rules[1].action.variables.header.name.fact': 'a',
      'automation_rules[1].action.variables.header.source': 'b',
      'automation_rules[1].action.language': 'c',
      'automation_rules[1].action.template_name': 'd',
      'automation_rules[1].trigger.codes[0]': 'e',
      'automation_rules[1].id': 'f',
      'automation_rules[1].call_types[0]': 'g',
      'automation_rules[10].action.connection_id': 'not this rule',
      'automation_rules[1].action.connection_id': 'h',
    }, 1, ['header', 'header.name'])).toEqual({
      'automation_rules[1].action.variables.header.name': 'a',
      'automation_rules[1].action.variables.header': 'b',
      'automation_rules[1].action.template_name': 'c d',
      'automation_rules[1].trigger': 'e',
      'automation_rules[1]': 'f g',
      'automation_rules[1].action.connection_id': 'h',
    });
  });

  it('a refusal follows its rule: gone when the rule is edited or removed, moved with a rule a removal moves', () => {
    const a = wa('a', ['will_pay']);
    const b = wa('b', ['callback']);
    const refusal = { 'automation_rules[0].action.connection_id': 'A', 'automation_rules[1].action.template_name': 'B', name: 'N' };
    expect(refusalForRulesNow(refusal, [a, b], [a, b])).toBe(refusal);
    // a edited: its refusal goes; b's stays.
    expect(refusalForRulesNow(refusal, [a, b], [{ ...a }, b])).toEqual({ 'automation_rules[1].action.template_name': 'B', name: 'N' });
    // a removed: b is now rule 0 and keeps its own refusal, never a's.
    expect(refusalForRulesNow(refusal, [a, b], [b])).toEqual({ 'automation_rules[0].action.template_name': 'B', name: 'N' });
  });

  it('a rule field is on Purpose & buttons, and a rules change too', () => {
    expect(setupStepOfField('automation_rules[0].action.connection_id')).toBe('purpose');
    expect(settingsTabOfChange('automationRules')).toBe('purpose');
  });
});

describe('the rules on the wire (MV93)', () => {
  const campaign = { disposition_catalog: BUTTONS, automation_rules: [wa('a', ['will_pay']), RUN] } as unknown as AgencyCampaign;

  it('loads them whole and sends them back exactly, only when asked', () => {
    const config = configFromCampaign(campaign);
    expect(config.automationRules).toEqual(campaign.automation_rules);
    expect(config.automationRules).not.toBe(campaign.automation_rules);
    expect('automation_rules' in buildConfigPayload(config)).toBe(false);
    expect(buildConfigPayload(config, 'all', { automationRules: true }).automation_rules).toEqual(campaign.automation_rules);
    expect(buildConfigPayload(emptyCampaignConfig(), 'all', { automationRules: true }).automation_rules).toEqual([]);
  });

  it('a changed rule is one unsaved change', () => {
    const saved = configFromCampaign(campaign);
    const now = { ...saved, automationRules: [{ ...saved.automationRules![0]!, enabled: false }, saved.automationRules![1]!] };
    const form = { name: 'x', callerIds: [], carrier: { telephony_provider: 'voicelink', telephony_credential_id: null }, recording: { record: false, profileId: '' } } as never;
    expect(changedSettings({ ...(form as object), config: saved } as never, { ...(form as object), config: now } as never)).toEqual(['automationRules']);
  });
});

describe('a rule the editor does not edit, in words (MV86, MV75)', () => {
  it('says when it fires and what it does, and that an automation rule is kept as it came', () => {
    expect(automationRuleWords(RUN_MULTI, BUTTONS)).toEqual({
      what: 'After ‘Will pay’ and ‘Callback’: start a MagickVoice automation.',
      note: 'Starts the MagickVoice automation when it fires. It is not changed here, and is kept as it is.',
    });
    expect(automationRuleWords(wa('b', ['will_pay', 'no_disposition', 'gone'], { conditions: [{ fact: 'talk_seconds', op: 'gte', value: 1 }] }), BUTTONS).what)
      .toBe('After ‘Will pay’, no outcome saved (the wrap-up ran out) and ‘gone’ (no button has it), if its condition holds: send WhatsApp ‘t’.');
    expect(automationRuleWords({ ...RUN, trigger: { kind: 'campaign.paused' } }, BUTTONS).what).toBe('When the campaign is paused: start a MagickVoice automation.');
    expect(automationRuleWords(RUN_MULTI, BUTTONS, () => 'Thank payers').what).toBe('After ‘Will pay’ and ‘Callback’: start the MagickVoice automation ‘Thank payers’.');
  });
});
