import { describe, expect, it } from 'vitest';
import type { AgencyAutomationCondition, AgencyAutomationRule, AgencyAutomationRunAction } from '@magick-agency/contracts/agency';
import { ruleFires, type AutomationCallFacts } from '@magick-agency/domain/automation-rules';
import type { AgencyAutomationSummary, AgencyAutomationSummaryInput } from '../../types/integrations';
import {
  detailRows,
  frequencyProblem,
  FREQUENCY_HOURS_MESSAGE,
  missingColumnWarning,
  numberedLines,
  ruleDrift,
  shownState,
  sometimesUnknownNotes,
  unknownDetailWarning,
  withDetails,
  withFrequencyMode,
} from '../../utils/integrations/automationDetails';
import {
  automationAction,
  automationRuleFindings,
  FINISHED_TARGET,
  finishedRuleSentence,
  followCatalogEditRuleRows,
  isFinishedRule,
  newAutomationRule,
  newFinishedRule,
  otherRules,
  ruleFieldKeys,
  ruleFieldMessages,
  rulesAfterButtonsReplaced,
  targetOf,
  withAutomation,
} from '../../utils/integrations/automationRuleForm';
import { areSpokenToConditions, conditionFindings, conditionWords, isEditableCondition, newCondition, outcomeChoices, withConditionOp, withConditionValue } from '../../utils/integrations/automationConditions';
import { editCatalog } from '../../utils/agencyCampaignConfigForm';
import type { AgencyDispositionEntry } from '../../types/agency-campaign';

/**
 * "After each call" (`docs/integrations.md` MV176–MV179): a new rule and one saved before it, each
 * thing "Only if" can check, the details of an automation (the clear column, the one still to pick,
 * `leave_out`), the states "What it does" shows, how often, and what differs between a rule and its
 * automation.
 */

const BUTTONS: AgencyDispositionEntry[] = [
  { code: 'will_pay', label: 'Will pay' },
  { code: 'callback', label: 'Callback', requires_datetime: true },
];

const EMAIL: AgencyAutomationSummaryInput = { name: 'customer_email', label: 'Customer’s email', fill: 'column', steps: [2] };
const NUMBER: AgencyAutomationSummaryInput = { name: 'customer_number', label: 'Customer’s number', fill: 'auto', fact: 'customer_number', steps: [0] };
const POLICY: AgencyAutomationSummaryInput = { name: 'policy_number', label: 'policy_number', fill: 'column', steps: [0, 2] };
const NOTES: AgencyAutomationSummaryInput = { name: 'agent_notes', label: 'Agent’s notes', fill: 'auto', fact: 'notes', steps: [2] };
const LINES = [
  { text: 'Sends WhatsApp from Sales phone', depth: 0 },
  { text: 'Waits 1 day', depth: 0 },
  { text: 'Sends email “Your dues” from Accounts', depth: 0 },
];
const FROM = { columns: ['name', 'Email', 'city'], nameColumn: 'name' };

const CALL = { id: 'auto_1', name: 'Dues flow', variable_keys: ['customer_number', 'customer_email', 'policy_number'], source: 'agency_call' as const };
const CUSTOM = { ...CALL, source: 'custom' as const };

const fresh = () => newAutomationRule(FINISHED_TARGET, '', 'r1');
const mapOf = (rule: AgencyAutomationRule) => automationAction(rule).variables;
/** A rule saved before "how often", `leave_out` and "After each call" existed. */
const OLD: AgencyAutomationRule = {
  id: 'old', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: { who: { source: 'contact_field', field: 'name' } } },
};

describe('an "After each call" rule (MV176)', () => {
  it('new: on, any finished call, no condition, once per contact', () => {
    expect(fresh()).toEqual({
      id: 'r1', name: 'Automation after each call', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: '', variables: {} }, frequency: { mode: 'once_per_contact' },
    });
    expect(isFinishedRule(fresh())).toBe(true);
    expect(otherRules([fresh()], BUTTONS)).toEqual([]);
  });

  it('every new rule after a call runs once per contact; a campaign’s own change has no contact to count', () => {
    expect(newAutomationRule({ kind: 'code', code: 'will_pay' }, 'Will pay').frequency).toEqual({ mode: 'once_per_contact' });
    expect(newAutomationRule({ kind: 'unanswered', outcome: 'busy' }, 'Busy').frequency).toEqual({ mode: 'once_per_contact' });
    expect('frequency' in newAutomationRule({ kind: 'campaign', trigger: 'campaign.paused' }, 'when')).toBe(false);
  });

  it('a WhatsApp message on any finished call is not one the editor makes: kept with the other rules', () => {
    const wa: AgencyAutomationRule = {
      ...fresh(), action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} },
    };
    expect(targetOf(wa)).toBeNull();
    expect(otherRules([wa], BUTTONS)).toHaveLength(1);
  });

  it('is read as one sentence', () => {
    const rule: AgencyAutomationRule = {
      ...fresh(),
      conditions: [{ fact: 'outcome_code', op: 'eq', value: 'will_pay' }, { fact: 'attempt_number', op: 'gte', value: 2 }],
      action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    };
    expect(finishedRuleSentence(rule, BUTTONS, () => 'Dues follow-up'))
      .toBe('When any call finishes, if Outcome is ‘Will pay’ and Try number is at least 2: run ‘Dues follow-up’. Once per contact in this campaign.');
    // With no name known, never the id.
    expect(finishedRuleSentence(rule, BUTTONS, () => null)).toContain(': run a MagickVoice automation. ');
    expect(finishedRuleSentence({ ...fresh(), frequency: undefined }, BUTTONS))
      .toBe('When any call finishes: run an automation (not picked yet). Every call.');
  });
});

describe('a new rule after each call starts where someone was spoken to (MV182)', () => {
  const ALL: AgencyDispositionEntry[] = [
    ...BUTTONS,
    { code: 'ours', label: 'One of ours' },
    { code: 'no_one_spoke', label: 'No one spoke' },
    { code: 'voicemail', label: 'Voicemail' },
    { code: 'wrong_number', label: 'Wrong number' },
    { code: 'do_not_call', label: 'Do not call' },
  ];
  const TALKED = { fact: 'talk_seconds', op: 'gte', value: 1 };
  const spoken = [...BUTTONS.map((b) => b.code), 'ours'];
  const call = (over: Partial<AutomationCallFacts>): AutomationCallFacts => ({
    call_type: 'campaign', campaign_name: 'Dues', outcome: 'connected', disposition_code: 'will_pay', auto_disposition_code: null,
    attempt_number: 1, talk_seconds: 40, agent_name: 'Asha', customer_number: '+910000000001', contact: {}, ...over,
  });

  it('every button but the four that say nobody was, or wants no more; and a second of talk', () => {
    expect(newFinishedRule(ALL).conditions).toEqual([{ fact: 'outcome_code', op: 'in', value: spoken }, TALKED]);
    expect(newFinishedRule([]).conditions).toEqual([TALKED]);
    expect(newFinishedRule(ALL.slice(-4)).conditions).toEqual([TALKED]);
    // Only a rule after each call: one on a button is as before.
    expect('conditions' in newAutomationRule({ kind: 'code', code: 'will_pay' }, 'Will pay')).toBe(false);
  });

  it.each<[string, Partial<AutomationCallFacts>, boolean]>([
    ['a call someone spoke on', {}, true],
    ['one of the campaign’s own buttons', { disposition_code: 'ours' }, true],
    ['an unanswered call given a button by itself', { outcome: 'no_answer', disposition_code: null, auto_disposition_code: 'will_pay', talk_seconds: 0 }, false],
    ['a call whose talk time is not known, which the server reads as 0', { talk_seconds: 0 }, false],
    ['No one spoke, saved after a connected call', { disposition_code: 'no_one_spoke' }, false],
    ['the time to save an outcome ran out', { disposition_code: 'no_disposition' }, false],
  ])('%s: runs %s', (_what, over, runs) => {
    const rule = newFinishedRule(ALL);
    expect(ruleFires(rule, { kind: 'call.finished', call: call(over) })).toBe(runs);
    const { conditions: _conditions, ...everyCall } = rule;
    void _conditions;
    expect(ruleFires(everyCall, { kind: 'call.finished', call: call(over) })).toBe(true);
  });

  it('is told apart from conditions the person set, whatever the order ticked', () => {
    const [outcome, talk] = newFinishedRule(ALL).conditions!;
    expect(areSpokenToConditions([{ ...outcome!, value: [...spoken].reverse() }, talk!], ALL)).toBe(true);
    expect(areSpokenToConditions([outcome!, { ...talk!, value: 30 }], ALL)).toBe(false);
    expect(areSpokenToConditions([outcome!], ALL)).toBe(false);
    expect(areSpokenToConditions(undefined, [])).toBe(false);
  });

  it('a starting point picked after it starts it again on the new buttons; conditions of the person’s own stay', () => {
    const after: AgencyDispositionEntry[] = [{ code: 'booked', label: 'Booked' }, { code: 'voicemail', label: 'Voicemail' }];
    const own = { ...fresh(), id: 'own', conditions: [{ fact: 'outcome_code' as const, op: 'eq' as const, value: 'will_pay' }] };
    const [started, kept, none] = rulesAfterButtonsReplaced([newFinishedRule(ALL), own, fresh()], ALL, after);
    expect(started!.conditions).toEqual([{ fact: 'outcome_code', op: 'in', value: ['booked'] }, TALKED]);
    expect(kept).toEqual(own);
    expect(none).toEqual(fresh());
  });
});

describe('a detail only some of the rule’s calls have (MV183)', () => {
  const LINES = [{ text: 'Sends WhatsApp from Sales phone', depth: 0 }, { text: 'Sends email “Dues” from Accounts', depth: 0 }];
  const ASKING: AgencyDispositionEntry[] = [
    { code: 'promise', label: 'Promise to pay', requires_promise: true }, { code: 'part', label: 'Part payment', requires_promise: true, promise_follow_up_days: 1 },
    { code: 'callback', label: 'Callback', requires_datetime: true }, { code: 'no', label: 'Not interested' },
  ];
  const PROMISE_DATE = { name: 'promise_date', label: 'Promised date', fill: 'auto' as const, fact: 'promise_date' as const, steps: [1] };
  const PROMISE_AMOUNT = { name: 'promise_amount', label: 'Promised amount', fill: 'auto' as const, fact: 'promise_amount' as const, steps: [0, 1] };
  const CALLBACK_AT = { name: 'callback_at', label: 'Call-back time', fill: 'auto' as const, fact: 'callback_at' as const, steps: [] };
  const OUTCOME = { name: 'outcome', label: 'Outcome', fill: 'auto' as const, fact: 'disposition_label' as const, steps: [0] };
  const one = (value: string | string[]): AgencyAutomationCondition => ({ fact: 'outcome_code', op: Array.isArray(value) ? 'in' : 'eq', value });
  const notes = (inputs: Parameters<typeof sometimesUnknownNotes>[0], conditions: AgencyAutomationCondition[] = [], strict = true) =>
    sometimesUnknownNotes(inputs, conditions, ASKING, { lines: LINES }, strict);

  it('names the buttons that ask, and what is not sent after the others', () => {
    expect(notes([PROMISE_DATE, OUTCOME]))
      .toEqual(['Only ‘Promise to pay’ and ‘Part payment’ ask for the promised date. After any other outcome, the email in step 2 is not sent.']);
    expect(notes([PROMISE_DATE, PROMISE_AMOUNT], [one(['promise', 'no'])]))
      .toEqual(['Only ‘Promise to pay’ asks for the promised date and the promised amount. After any other outcome, the WhatsApp message in step 1 and the email in step 2 are not sent.']);
    expect(notes([CALLBACK_AT], [], false))
      .toEqual(['Only ‘Part payment’ and ‘Callback’ ask for the call-back time. After any other outcome, the automation starts without it.']);
  });

  it('a rule kept to outcomes that never ask says so', () => {
    expect(notes([PROMISE_DATE], [one('no')])).toEqual(['None of this rule’s outcomes asks for the promised date, so the email in step 2 is not sent.']);
  });

  it.each<[string, AgencyAutomationCondition[]]>([
    ['the buttons that ask', [one(['promise', 'part'])]],
    ['one of them', [one('promise')]],
    ['a promised amount', [{ fact: 'promise_amount', op: 'exists' }]],
  ])('says nothing for a rule kept to %s', (_what, conditions) => {
    expect(notes([PROMISE_DATE], conditions)).toEqual([]);
  });

  it('says nothing of a booked call-back’s time, or with no such detail', () => {
    expect(notes([CALLBACK_AT], [{ fact: 'callback_booked', op: 'eq', value: 'yes' }])).toEqual([]);
    expect(notes([CALLBACK_AT], [{ fact: 'callback_booked', op: 'eq', value: 'no' }])).toHaveLength(1);
    expect(notes([OUTCOME])).toEqual([]);
  });
});

describe('"Only if" (MV177)', () => {
  it.each([
    ['outcome', newCondition('outcome_code'), 'Pick an outcome.', 'will_pay', 'Outcome is ‘Will pay’'],
    ['try number', newCondition('attempt_number'), 'Type a whole number, 0 or more.', 3, 'Try number is at least 3'],
    ['talk time', newCondition('talk_seconds'), 'Type a whole number, 0 or more.', 30, 'Talk time is at least 30 seconds'],
    ['promised amount', withConditionOp(newCondition('promise_amount'), 'gte'), 'Type a plain number, such as 125000.', 125000, 'Promised amount is at least 1,25,000'],
    ['a column', newCondition('contact_field', 'city'), 'Type a value.', 'Pune', '‘city’ is ‘Pune’'],
  ])('%s: held until it has a value, then in words', (_what, condition, message, value, words) => {
    expect(conditionFindings([condition], 'automation_rules[0]')).toEqual({ 'automation_rules[0].conditions[0].value': message });
    const given = withConditionValue(condition, value);
    expect(conditionFindings([given], 'automation_rules[0]')).toEqual({});
    expect(conditionWords(given, BUTTONS)).toBe(words);
  });

  it('a call-back booked and an amount promised need no value typed; a column must be named', () => {
    expect(newCondition('callback_booked')).toEqual({ fact: 'callback_booked', op: 'eq', value: 'yes' });
    expect(newCondition('promise_amount')).toEqual({ fact: 'promise_amount', op: 'exists' });
    expect(conditionFindings([newCondition('callback_booked'), newCondition('promise_amount')], 'automation_rules[0]')).toEqual({});
    expect(conditionFindings([newCondition('contact_field')], 'automation_rules[0]')).toEqual({ 'automation_rules[0].conditions[0].field': 'Pick the column of the customer’s row.' });
  });

  it('offers the campaign’s buttons, then the calls with none', () => {
    const { buttons, others } = outcomeChoices(BUTTONS);
    expect(buttons.map((b) => b.code)).toEqual(['will_pay', 'callback']);
    expect(others.map((b) => b.code)).toEqual(expect.arrayContaining(['no_answer', 'busy', 'no_disposition']));
  });

  it('one outcome becomes a list and back; a list over other facts is shown, not edited', () => {
    const one = withConditionValue(newCondition('outcome_code'), 'will_pay');
    const many = withConditionOp(one, 'in');
    expect(many.value).toEqual(['will_pay']);
    expect(withConditionOp(many, 'neq').value).toBe('will_pay');
    expect(isEditableCondition({ fact: 'attempt_number', op: 'in', value: [1, 2] })).toBe(false);
    expect(conditionFindings([{ fact: 'attempt_number', op: 'in', value: [1, 2] }], 'automation_rules[0]')).toEqual({});
  });

  it('holds the save on its own line, and on the rule when it is edited elsewhere', () => {
    const rule = { ...fresh(), conditions: [newCondition('attempt_number')], action: { kind: 'run_automation' as const, automation_id: 'auto_1', variables: {} } };
    const found = automationRuleFindings([rule], BUTTONS);
    expect(found).toEqual({ 'automation_rules[0].conditions[0].value': 'Type a whole number, 0 or more.' });
    const keys = ruleFieldKeys(0);
    expect(Object.keys(ruleFieldMessages(found, 0, [], { conditions: 1 }))).toEqual([keys.condition(0)]);
    expect(Object.keys(ruleFieldMessages(found, 0, []))).toEqual([keys.rule]);
  });

  it('an outcome no button has is said on its line', () => {
    const rule = { ...fresh(), conditions: [{ fact: 'outcome_code' as const, op: 'eq' as const, value: 'gone' }], action: { kind: 'run_automation' as const, automation_id: 'a', variables: {} } };
    expect(automationRuleFindings([rule], BUTTONS)['automation_rules[0].conditions[0].value']).toContain('no longer have ‘gone’');
  });

  it('follows a button’s new code; a button removed leaves a list of others, and never the condition', () => {
    const rules: AgencyAutomationRule[] = [{
      ...fresh(),
      conditions: [
        { fact: 'outcome_code', op: 'eq', value: 'will_pay' },
        { fact: 'outcome_code', op: 'in', value: ['will_pay', 'callback'] },
        { fact: 'contact_field', field: 'x', op: 'eq', value: 'will_pay' },
      ],
    }];
    const rename = { type: 'setCode', index: 0, code: 'paid' } as const;
    const renamed = editCatalog({ dispositions: BUTTONS, autoCodeRows: new Set() }, rename).dispositions;
    const followed = followCatalogEditRuleRows(rules, BUTTONS, renamed, rename, {});
    expect(followed.rules[0]!.conditions!.map((c) => c.value)).toEqual([renamed[0]!.code, [renamed[0]!.code, 'callback'], 'will_pay']);
    expect(renamed[0]!.code).not.toBe('will_pay');

    const remove = { type: 'remove', index: 0 } as const;
    const left = editCatalog({ dispositions: BUTTONS, autoCodeRows: new Set() }, remove).dispositions;
    const after = followCatalogEditRuleRows(rules, BUTTONS, left, remove, {}).rules;
    expect(after).toHaveLength(1);
    // The one outcome named stays, and holds the save: without it the rule would run after every call.
    expect(after[0]!.conditions!.map((c) => c.value)).toEqual(['will_pay', ['callback'], 'will_pay']);
    expect(automationRuleFindings(after, left)).toHaveProperty(['automation_rules[0].conditions[0].value']);
    expect(rulesAfterButtonsReplaced(rules, BUTTONS, left)).toEqual(rules);
  });
});

describe('an automation picked (MV165, MV178)', () => {
  it('made for Agency: `leave_out`, its number from the call, the clear email column; an unclear one left out, never held', () => {
    const rule = withAutomation(fresh(), CALL, FROM);
    expect(rule.action).toEqual({
      kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Dues flow', missing_values: 'leave_out',
      variables: { customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'Email' } },
    });
    expect(automationRuleFindings([rule], BUTTONS)).toEqual({});
  });

  it('two columns that could hold it: none is picked for the person', () => {
    const rule = withAutomation(fresh(), CALL, { columns: ['Email', 'E-mail', 'name'], nameColumn: 'name' });
    expect(mapOf(rule)).not.toHaveProperty('customer_email');
  });

  it('any other automation, or one whose source is not said: no `leave_out`, its names to fill in as before', () => {
    for (const source of ['custom', null, undefined] as const) {
      const rule = withAutomation(fresh(), { ...CALL, source }, FROM);
      expect(rule.action).not.toHaveProperty('missing_values');
      expect(mapOf(rule).customer_email).toEqual({ source: 'literal', value: '' });
    }
    // Moved off one made for Agency, the key goes too.
    expect(withAutomation(withAutomation(fresh(), CALL, FROM), { ...CUSTOM, id: 'auto_2' }, FROM).action).not.toHaveProperty('missing_values');
  });

  it('once its details are read, only what it reads is sent; a custom one keeps the person’s own values', () => {
    const picked = withAutomation({ ...fresh(), action: { kind: 'run_automation', automation_id: '', variables: { own: { source: 'literal', value: 'x' } } } }, CUSTOM, FROM);
    const action = automationAction(picked) as AgencyAutomationRunAction;
    const inputs = [NUMBER, EMAIL, POLICY];
    expect(mapOf(withDetails(picked, action, CUSTOM, inputs, FROM))).toEqual({
      customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'Email' }, own: { source: 'literal', value: 'x' },
    });
    const strict = withDetails(picked, action, CALL, inputs, FROM);
    expect(mapOf(strict)).not.toHaveProperty('own');
    expect(strict.action).toMatchObject({ missing_values: 'leave_out' });
  });

  it('a fact the trigger never has is not mapped, and a row says so', () => {
    const rule: AgencyAutomationRule = { ...fresh(), trigger: { kind: 'call.unanswered', outcomes: ['busy'] } };
    const synced = withDetails(rule, automationAction(rule), CALL, [NOTES, NUMBER], FROM);
    expect(Object.keys(mapOf(synced))).toEqual(['customer_number']);
    const rows = detailRows([NOTES, NUMBER], mapOf(synced), 'call.unanswered', FROM);
    expect(rows.unknown).toEqual([NOTES]);
    expect(unknownDetailWarning(NOTES, 'call.unanswered', { lines: LINES }, true))
      .toBe('There is no ‘Agent’s notes’ when a call is not answered, so the email in step 3 is not sent.');
  });

  it('its rows: a column each, a clear one offered on a rule that lacks it, the rest of the map apart', () => {
    const rows = detailRows([NUMBER, EMAIL, POLICY], { who: { source: 'literal', value: 'x' }, customer_number: { source: 'fact', fact: 'customer_number' } }, 'call.finished', FROM);
    expect(rows.auto).toEqual([NUMBER]);
    expect(rows.columns.map((r) => [r.input.name, r.suggestion])).toEqual([['customer_email', 'Email'], ['policy_number', null]]);
    expect(rows.others).toEqual(['who']);
  });
});

describe('what a missing detail stops, in words (MV178)', () => {
  it('names the messages that are not sent, by their step', () => {
    expect(missingColumnWarning(EMAIL, { lines: LINES }, true)).toBe('Choose the column that holds the customer’s email. Until you do, the email in step 3 is not sent.');
    expect(missingColumnWarning(POLICY, { lines: LINES }, true))
      .toBe('Choose the column that holds ‘policy_number’. Until you do, the WhatsApp message in step 1 and the email in step 3 are not sent.');
    expect(missingColumnWarning({ ...EMAIL, steps: [] }, { lines: LINES }, true)).toMatch(/the automation starts without it\.$/);
    expect(missingColumnWarning(EMAIL, { lines: LINES }, false)).toMatch(/the automation starts without it\.$/);
  });

  it('names them as the server does, never by a number, where it says how (MV167)', () => {
    const messages = [{ step: 0, name: 'the WhatsApp message from Sales phone' }, { step: 2, name: 'the email “Your dues”' }];
    expect(missingColumnWarning(POLICY, { lines: LINES, messages }, true))
      .toBe('Choose the column that holds ‘policy_number’. Until you do, the WhatsApp message from Sales phone and the email “Your dues” are not sent.');
    expect(unknownDetailWarning(NOTES, 'call.unanswered', { lines: LINES, messages }, true))
      .toBe('There is no ‘Agent’s notes’ when a call is not answered, so the email “Your dues” is not sent.');
    // A step that is no message stops none.
    expect(missingColumnWarning({ ...EMAIL, steps: [1] }, { lines: LINES, messages }, true)).toMatch(/the automation starts without it\.$/);
  });

  it('a branch’s arm is no step of its own, so the numbers match the server’s', () => {
    const lines = [
      { text: 'Then, depending on the result:', depth: 0 },
      { text: 'If Will pay:', depth: 1 },
      { text: 'Sends email “Thank you” from Accounts', depth: 2 },
      { text: 'Otherwise:', depth: 1 },
      { text: 'Sends WhatsApp from Sales phone', depth: 2 },
    ];
    expect(numberedLines(lines).map((l) => l.step)).toEqual([1, null, 2, null, 3]);
    expect(missingColumnWarning({ ...EMAIL, steps: [1] }, { lines }, true)).toContain('the email in step 2 is not sent');
  });
});

describe('the state shown (MV179)', () => {
  const summary = (state: AgencyAutomationSummary['state']): AgencyAutomationSummary => ({ state, lines: [], problems: [], inputs: null });
  it('is the automation’s own, but never "ready" with something still missing', () => {
    expect(shownState(summary('ready'), 0)).toBe('ready');
    expect(shownState(summary('ready'), 1)).toBe('needs_attention');
    for (const state of ['needs_attention', 'paused', 'not_described', 'not_checked'] as const) {
      expect(shownState(summary(state), 0)).toBe(state);
      expect(shownState(summary(state), 2)).toBe(state);
    }
  });
});

describe('what a rule and its automation differ by (MV167)', () => {
  const vars = { customer_email: { source: 'contact_field' as const, field: 'Email' } };
  it('a new detail Agency can fill, and one no longer read; a column still to pick has its own warning', () => {
    expect(ruleDrift(vars, 'call.finished', CALL, [NUMBER, POLICY]).map((p) => p.text)).toEqual([
      'This automation now also needs Customer’s number. Press “Update the rule” in the rule, then save.',
      'This automation no longer uses Customer’s email. Press “Update the rule” in the rule, then save, to stop sending it.',
    ]);
  });
  it('nothing is said with no list, or of a name another kind of automation may pass on', () => {
    expect(ruleDrift(vars, 'call.finished', CALL, null)).toEqual([]);
    expect(ruleDrift(vars, 'call.finished', CUSTOM, [])).toEqual([]);
  });
});

describe('how often (MV162)', () => {
  it('writes the choice; hours are whole, 1 to 720', () => {
    expect(withFrequencyMode(OLD, 'every_call').frequency).toEqual({ mode: 'every_call' });
    expect(withFrequencyMode(OLD, 'once_in_hours').frequency).toEqual({ mode: 'once_in_hours', hours: 24 });
    for (const hours of [0, 1.5, 721]) expect(frequencyProblem({ mode: 'once_in_hours', hours })).toBe(FREQUENCY_HOURS_MESSAGE);
    for (const hours of [1, 720]) expect(frequencyProblem({ mode: 'once_in_hours', hours })).toBeNull();
    expect(frequencyProblem(undefined)).toBeNull();
  });
  it('its finding lands on the choice', () => {
    const rule: AgencyAutomationRule = { ...OLD, frequency: { mode: 'once_in_hours', hours: 0 } };
    const found = automationRuleFindings([rule], BUTTONS);
    expect(found).toEqual({ 'automation_rules[0].frequency.hours': FREQUENCY_HOURS_MESSAGE });
    expect(Object.keys(ruleFieldMessages(found, 0, [], { frequency: true }))).toEqual([ruleFieldKeys(0).frequency]);
  });
});
