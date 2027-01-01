import { describe, expect, it } from 'vitest';
import {
  AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS,
  AGENCY_AUTOMATION_FACTS,
  AGENCY_AUTOMATION_NO_DISPOSITION_CODE,
  AGENCY_AUTOMATION_PAUSE_REASONS,
  type AgencyAutomationCondition,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import {
  automationVariableCatalogue,
  callEventKinds,
  callOutcomeCodes,
  conditionHolds,
  factAllowedOn,
  isPausedFact,
  rulesMayFireOnTransition,
  factValue,
  isCallTrigger,
  isCampaignFact,
  renderRuleAction,
  ruleFires,
  rulesMayFire,
  rulesWithMissingCodes,
  type AutomationCallFacts,
  type AutomationEvent,
} from '../../../src/automation-rules';

/**
 * The automation rules' pure rules (docs/integrations.md §6–§7, MV20–MV39): whether a rule fires,
 * each condition op on each fact, rendering the variable map from every source, and the codes a
 * catalog lacks. The save checks (shape, catalog) are the server's; these are the run's.
 */

const CALL: AutomationCallFacts = {
  call_type: 'campaign',
  campaign_name: 'March dues',
  outcome: 'connected',
  disposition_code: 'will_pay',
  auto_disposition_code: null,
  attempt_number: 2,
  talk_seconds: 75,
  agent_name: 'Asha Rao',
  customer_number: '+919800000001',
  contact: { name: 'Ravi', amount: '1500', city: ' Pune ', blank: '  ', count: 3, nested: { a: 1 }, nothing: null, flag: true },
};

const dispositioned = (call: Partial<AutomationCallFacts> = {}): AutomationEvent => ({ kind: 'call.dispositioned', call: { ...CALL, ...call } });
const unanswered = (call: Partial<AutomationCallFacts> = {}): AutomationEvent => ({
  kind: 'call.unanswered',
  call: { ...CALL, outcome: 'busy', disposition_code: null, talk_seconds: 0, agent_name: null, ...call },
});
const paused: AutomationEvent = { kind: 'campaign.paused', campaign_name: 'March dues', transition: 'paused' };

function rule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'r1',
    enabled: true,
    call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    ...over,
  };
}

const cond = (c: Partial<AgencyAutomationCondition> & Pick<AgencyAutomationCondition, 'op'>): AgencyAutomationCondition =>
  ({ fact: 'contact_field', field: 'name', ...c }) as AgencyAutomationCondition;

describe('ruleFires: the trigger (MV22, MV24)', () => {
  it('a call.dispositioned rule fires on a code it names, and on no other', () => {
    expect(ruleFires(rule(), dispositioned())).toBe(true);
    expect(ruleFires(rule(), dispositioned({ disposition_code: 'refused' }))).toBe(false);
    expect(ruleFires(rule(), dispositioned({ disposition_code: null }))).toBe(false);
  });

  it('fires on the automatic close when it names no_disposition (decision 5)', () => {
    const r = rule({ trigger: { kind: 'call.dispositioned', codes: [AGENCY_AUTOMATION_NO_DISPOSITION_CODE] } });
    expect(ruleFires(r, dispositioned({ disposition_code: 'no_disposition' }))).toBe(true);
    expect(ruleFires(r, dispositioned())).toBe(false);
  });

  it('a call.unanswered rule fires on an outcome it names, never on a dispositioned event', () => {
    const r = rule({ trigger: { kind: 'call.unanswered', outcomes: ['busy', 'no_answer'] } });
    expect(ruleFires(r, unanswered())).toBe(true);
    expect(ruleFires(r, unanswered({ outcome: 'no_answer' }))).toBe(true);
    expect(ruleFires(r, unanswered({ outcome: 'failed' }))).toBe(false);
    expect(ruleFires(r, unanswered({ outcome: null }))).toBe(false);
    expect(ruleFires(r, dispositioned({ outcome: 'busy' }))).toBe(false);
  });

  it('a dispositioned rule never fires on an unanswered event that happens to carry the code', () => {
    expect(ruleFires(rule(), unanswered({ disposition_code: 'will_pay' }))).toBe(false);
  });

  it.each(AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS)('a %s rule fires on that transition only', (kind) => {
    const r = rule({ trigger: { kind } });
    for (const other of AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS) {
      expect(ruleFires(r, { kind: other, campaign_name: 'x', transition: other.slice(9) }), other).toBe(other === kind);
    }
    expect(ruleFires(r, dispositioned())).toBe(false);
  });

  it('a campaign rule with a condition never fires (there is no call to read)', () => {
    expect(ruleFires(rule({ trigger: { kind: 'campaign.paused' }, conditions: [cond({ op: 'exists' })] }), paused)).toBe(false);
    expect(ruleFires(rule({ trigger: { kind: 'campaign.paused' }, conditions: [] }), paused)).toBe(true);
  });

  it('a rule switched off never fires, nor one whose enabled is not true', () => {
    expect(ruleFires(rule({ enabled: false }), dispositioned())).toBe(false);
    expect(ruleFires({ ...rule(), enabled: 'yes' } as unknown as AgencyAutomationRule, dispositioned())).toBe(false);
  });

  it('the call type must be one of the rule\'s (MV21)', () => {
    expect(ruleFires(rule({ call_types: [] }), dispositioned())).toBe(false);
    expect(ruleFires({ ...rule(), call_types: ['inbound'] } as unknown as AgencyAutomationRule, dispositioned())).toBe(false);
    expect(ruleFires({ ...rule(), call_types: undefined } as unknown as AgencyAutomationRule, dispositioned())).toBe(false);
  });

  it('a malformed rule does not fire', () => {
    for (const bad of [null, 'rule', {}, { ...rule(), trigger: null }, { ...rule(), trigger: { kind: 'call.dispositioned' } }, { ...rule(), conditions: {} }]) {
      expect(ruleFires(bad as unknown as AgencyAutomationRule, dispositioned())).toBe(false);
    }
  });

  it('every condition must hold (an and-list)', () => {
    const yes = cond({ op: 'eq', value: 'Ravi' });
    const no = cond({ op: 'eq', value: 'Sita' });
    expect(ruleFires(rule({ conditions: [yes, yes] }), dispositioned())).toBe(true);
    expect(ruleFires(rule({ conditions: [yes, no] }), dispositioned())).toBe(false);
    expect(ruleFires(rule({ conditions: [] }), dispositioned())).toBe(true);
  });
});

describe('conditionHolds: number facts (MV25)', () => {
  it.each([
    ['attempt_number', 'eq', 2, true], ['attempt_number', 'eq', 3, false],
    ['attempt_number', 'neq', 3, true], ['attempt_number', 'neq', 2, false],
    ['attempt_number', 'gte', 2, true], ['attempt_number', 'gte', 3, false],
    ['attempt_number', 'lte', 2, true], ['attempt_number', 'lte', 1, false],
    ['attempt_number', 'in', [1, 2], true], ['attempt_number', 'in', [3, 4], false],
    ['talk_seconds', 'gte', 60, true], ['talk_seconds', 'gte', 76, false],
    ['talk_seconds', 'lte', 75, true], ['talk_seconds', 'lte', 74, false],
    ['talk_seconds', 'eq', 75, true], ['talk_seconds', 'neq', 75, false],
    ['talk_seconds', 'in', [75], true],
  ] as const)('%s %s %j is %s', (fact, op, value, holds) => {
    expect(conditionHolds({ fact, op, value: value as number | number[] }, CALL)).toBe(holds);
  });

  it('refuses a number fact compared with text, exists, or an in with text', () => {
    expect(conditionHolds({ fact: 'attempt_number', op: 'eq', value: '2' }, CALL)).toBe(false);
    expect(conditionHolds({ fact: 'attempt_number', op: 'exists' }, CALL)).toBe(false);
    expect(conditionHolds({ fact: 'attempt_number', op: 'in', value: ['2'] }, CALL)).toBe(false);
    expect(conditionHolds({ fact: 'talk_seconds', op: 'gte' }, CALL)).toBe(false);
  });
});

describe('conditionHolds: contact fields (MV25)', () => {
  it.each([
    [{ op: 'eq', value: 'Ravi' }, true],
    [{ op: 'eq', value: ' Ravi ' }, true],
    [{ op: 'eq', value: 'ravi' }, false],
    [{ op: 'neq', value: 'Sita' }, true],
    [{ op: 'neq', value: 'Ravi' }, false],
    [{ op: 'in', value: ['Sita', 'Ravi'] }, true],
    [{ op: 'in', value: ['Sita'] }, false],
    [{ op: 'exists' }, true],
    [{ field: 'city', op: 'eq', value: 'Pune' }, true],
    [{ field: 'blank', op: 'exists' }, false],
    [{ field: 'missing', op: 'exists' }, false],
    [{ field: 'missing', op: 'eq', value: '' }, false],
    [{ field: 'missing', op: 'neq', value: 'x' }, true],
    [{ field: 'missing', op: 'in', value: [''] }, false],
    [{ field: 'nested', op: 'exists' }, false],
    [{ field: 'nothing', op: 'exists' }, false],
    [{ field: 'amount', op: 'gte', value: 1000 }, true],
    [{ field: 'amount', op: 'gte', value: '1500' }, true],
    [{ field: 'amount', op: 'gte', value: 1501 }, false],
    [{ field: 'amount', op: 'lte', value: 1500 }, true],
    [{ field: 'amount', op: 'lte', value: 1499 }, false],
    [{ field: 'amount', op: 'eq', value: 1500 }, true],
    [{ field: 'count', op: 'eq', value: '3' }, true],
    [{ field: 'count', op: 'in', value: [3] }, true],
    [{ field: 'flag', op: 'eq', value: 'true' }, true],
    [{ field: 'name', op: 'gte', value: 1 }, false],
    [{ field: 'blank', op: 'lte', value: 0 }, false],
    [{ field: 'amount', op: 'gte', value: 'lots' }, false],
  ] as const)('%j is %s', (c, holds) => {
    expect(conditionHolds(cond(c as Partial<AgencyAutomationCondition> & { op: AgencyAutomationCondition['op'] }), CALL)).toBe(holds);
  });

  it.each([
    ['₹1,25,000', 'gte', 100000, true],
    ['₹1,25,000', 'lte', 125000, true],
    ['₹1,25,000', 'gte', 125001, false],
    ['1,25,000', 'gte', '125000', true],
    ['125,000', 'eq', 125000, true],
    ['125000.50', 'gte', 125000.5, true],
    ['125000.50', 'lte', 125000.49, false],
    ['Rs. 12,500/-', 'lte', 12500, true],
    ['₹1,25,000', 'eq', 125000, true],
    ['₹1,25,000', 'eq', '125000', true],
    ['₹1,25,000', 'neq', 125000, false],
    ['₹1,25,000', 'neq', 99, true],
    ['-5', 'lte', 0, true],
    ['twelve', 'gte', 1, false],
  ] as const)('an amount as the roster writes it: %s %s %j is %s (MV25)', (amount, op, value, holds) => {
    const call = { ...CALL, contact: { ...CALL.contact, amount } };
    expect(conditionHolds(cond({ field: 'amount', op, value }), call)).toBe(holds);
  });

  const on = (value: unknown) => ({ ...CALL, contact: { ref: value } });
  const column = (op: AgencyAutomationCondition['op'], value: unknown) => ({ fact: 'contact_field', field: 'ref', op, value }) as AgencyAutomationCondition;
  /** Whether a rule with this one condition fires on each trigger: the two older ones, then `call.finished`. */
  const answers = (roster: unknown, op: AgencyAutomationCondition['op'], value: unknown) => {
    const call = { ...on(roster), disposition_code: 'will_pay', outcome: 'busy' as const };
    const fires = (trigger: object, kind: string) => ruleFires(
      { ...rule(), call_types: ['campaign'], conditions: [column(op, value)], trigger } as unknown as AgencyAutomationRule,
      { kind, call: { ...call, call_type: 'campaign' } } as unknown as AutomationEvent);
    return [
      fires({ kind: 'call.dispositioned', codes: ['will_pay'] }, 'call.dispositioned'),
      fires({ kind: 'call.unanswered', outcomes: ['busy'] }, 'call.unanswered'),
      fires({ kind: 'call.finished' }, 'call.finished'),
    ];
  };

  // The older triggers answer as they did before `call.finished`, right or wrong: saved rules send by it.
  it.each([
    ['007', 'eq', 7, true, false], ['007', 'eq', '7', true, false], ['007', 'neq', '7', false, true], ['7', 'eq', '007', true, false],
    ['+919800000001', 'eq', '919800000001', true, false], ['+919800000001', 'neq', '919800000001', false, true],
    ['9007199254740993', 'eq', '9007199254740992', true, false], ['9007199254740993', 'neq', '9007199254740992', false, true],
    ['1234567890123456', 'eq', '1234567890123456', true, true], ['1234567890123456', 'eq', 1234567890123456, true, false],
    ['1e3', 'eq', '1000', true, false], ['0x10', 'eq', '16', true, false], ['.5', 'eq', '0.5', true, false],
    ['₹1,25,000', 'eq', 125000, true, true], ['₹ 05,000', 'eq', 5000, true, false], ['12,500/-', 'eq', '12500', true, true], ['125000', 'eq', '₹1,25,000', false, true],
    ['1,25,000', 'eq', 125000, true, true], ['125000', 'eq', '1,25,000', false, true], ['1,25,000', 'eq', '125,000', false, true],
    ['₹1,25,000', 'in', [125000], false, true], ['1,25,000', 'in', [125000], false, true], ['2.0', 'in', [2], false, true], ['007', 'in', [7], false, false],
    ['₹1,25,000', 'gte', 9000, true, true], ['12,500/-', 'lte', 20000, true, true], ['₹007', 'gte', 5, true, false],
    ['1e5', 'gte', 50000, true, true], ['1234567890123456', 'gte', 1000, true, true], ['+919800000001', 'gte', 1, true, true],
    ['05', 'gte', 3, true, true], ['007', 'lte', 7, true, true], ['1,25,000', 'gte', 9000, true, true], ['125000.50', 'gte', '125000', true, true],
  ] as const)('%j %s %j: %s on the older triggers, as before; %s on call.finished (MV173)', (roster, op, value, before, now) => {
    expect(answers(roster, op, value)).toEqual([before, before, now]);
    expect(conditionHolds(column(op, value), on(roster))).toBe(before);
  });

  // A `call.finished` rule and MagickVoice's own condition on the same detail decide alike.
  it.each([
    ['2', 'eq', 2, true], [2, 'eq', '2', true], ['2', 'eq', '2', true], [2, 'eq', 2, true], ['2', 'eq', 3, false], ['2.0', 'eq', 2, true],
    ['2.50', 'eq', '2.5', true], ['0.5', 'eq', 0.5, true], ['0', 'eq', 0, true], ['-3', 'eq', -3, true], ['007', 'eq', 7, false],
    ['007', 'eq', '007', true], ['007', 'eq', '7', false], ['00', 'eq', 0, false], ['.5', 'eq', 0.5, false], ['5.', 'eq', 5, false],
    ['+7', 'eq', 7, false], ['1e3', 'eq', 1000, false], ['1,25,000', 'eq', 125000, true], ['1,25,000', 'eq', '1,25,000', true],
    ['1,25,000', 'eq', '125000', true], ['123456789012345', 'eq', 123456789012345, true], ['1234567890123456', 'eq', 1234567890123456, false],
    ['1234567890123456', 'eq', '1234567890123456', true], ['9007199254740993', 'eq', '9007199254740992', false],
    ['0.123456789012345', 'eq', 0.123456789012345, true], ['+919000000010', 'eq', '+919000000010', true], ['+919000000010', 'eq', '919000000010', false],
    ['+919000000010', 'eq', 919000000010, false], ['Will pay', 'eq', 'Will pay', true], ['Will pay', 'eq', 'will pay', false],
    ['true', 'eq', 'true', true], [true, 'eq', 'true', true], ['false', 'eq', 'false', true], ['true', 'eq', 'false', false],
    ['True', 'eq', 'true', false], ['TRUE', 'eq', 'true', false], ['yes', 'eq', 'true', false], ['1', 'eq', 'true', false], [1, 'eq', 'true', false],
    ['2', 'in', [1, 2], true], ['2', 'in', [1, 3], false], ['2', 'in', ['2'], true], ['007', 'in', [7, 8], false], ['true', 'in', ['true'], true],
    ['false', 'in', ['true'], false], ['1234567890123456', 'in', [1234567890123456], false], ['Will pay', 'in', ['Will pay', 'Paid'], true],
    [125000, 'eq', '1,25,000', true], ['125,000', 'eq', 125000, true], ['1,25,000', 'eq', '125,000', true], ['12,500.50', 'eq', 12500.5, true],
    ['-1,000', 'eq', -1000, true], ['1,25,000', 'eq', 125001, false], ['001,000', 'eq', 1000, false], ['+1,000', 'eq', 1000, false],
    ['1,2', 'eq', 12, false], ['12,34', 'eq', 1234, false], ['99,999,999,999,999', 'eq', 99999999999999, true],
    ['9,007,199,254,740,993', 'eq', 9007199254740992, false], ['9,007,199,254,740,993', 'eq', '9007199254740993', false],
    ['1234567890123456', 'eq', '1234567890123457', false], ['9007199254740993', 'eq', '9007199254740993', true],
    ['1,25,000', 'in', [100000, 125000], true], ['1,25,000', 'in', ['125000'], true], ['1,25,000', 'in', [100000], false],
    ['1,25,000', 'gte', 100000, true], ['1,25,000', 'lte', 100000, false], ['1,25,000', 'gte', 125000, true], ['1,25,000', 'lte', 125000, true],
    ['125,000', 'gte', 200000, false], ['125,000', 'lte', 200000, true], ['12,500.50', 'gte', 12500, true], ['12,500.50', 'lte', 12500, false],
    ['-1,000', 'gte', 0, false], ['-1,000', 'lte', 0, true], ['1,23,45,678', 'gte', 1, true], ['1,23,45,678', 'lte', 1, false], ['1,2', 'gte', 1, false],
    ['1,2', 'lte', 1, false], ['12,34', 'gte', 1, false], ['12,34', 'lte', 1, false], ['1,0000', 'gte', 1, false], ['1,0000', 'lte', 1, false],
    [',100', 'gte', 1, false], [',100', 'lte', 1, false], ['1,000,', 'gte', 1, false], ['1,000,', 'lte', 1, false], ['1 000', 'gte', 1, false],
    ['1 000', 'lte', 1, false], ['₹1,000', 'gte', 1, true], ['₹1,000', 'lte', 1, false], ['ten', 'gte', 1, false], ['ten', 'lte', 1, false],
    ['75', 'gte', 60, true], ['75', 'lte', 60, false], [75, 'gte', 60, true], [75, 'lte', 60, false], ['007', 'gte', 6, true], ['007', 'lte', 6, false],
    [true, 'gte', 0, false], [true, 'lte', 0, false], ['₹1,25,000', 'gte', 100000, true], ['₹1,25,000', 'lte', 100000, false],
    ['Rs. 5,000/-', 'gte', 5000, true], ['Rs. 5,000/-', 'lte', 5000, true], ['₹1,250.50', 'gte', 1251, false], ['₹1,250.50', 'lte', 1251, true],
    ['₹1,25,000', 'eq', 125000, true], ['₹1,25,000', 'eq', '1,25,000', true], ['₹1,25,000', 'eq', '125000', true], ['Rs. 5,000/-', 'eq', 5000, true],
    ['Rs. 5,000/-', 'eq', '₹5000', true], ['₹1,250.50', 'eq', 1250.5, true], ['₹1,250.50', 'eq', '1250.5', true], ['₹ 1,000', 'eq', 1000, true],
    ['rs1000', 'eq', 'INR 1,000', true], ['1,000/-', 'eq', 1000, true], [5000, 'eq', 'Rs. 5,000/-', true], ['₹-1,000', 'eq', -1000, true],
    ['₹1,250.50', 'eq', 1250, false], ['₹007', 'eq', 7, false], ['₹007', 'eq', '007', false], ['INR code 5', 'eq', 5, false],
    ['INR code 5', 'eq', 'code 5', false], ['₹', 'eq', '', false], ['₹', 'eq', 0, false], ['/-', 'eq', 0, false], ['Rs', 'eq', 'INR', false],
    ['₹₹5,000', 'eq', 5000, false], ['₹Rs 5,000', 'eq', 5000, false], ['5,000/-/-', 'eq', 5000, false], ['₹  5,000', 'eq', 5000, false],
    ['5,000 /-', 'eq', 5000, false], ['-₹5,000', 'eq', -5000, false], ['$5,000', 'eq', 5000, false], ['5,000 INR', 'eq', 5000, false],
    ['₹1234567890123456', 'eq', 1234567890123456, false], ['₹1234567890123456', 'eq', '1234567890123456', false],
    ['₹123456789012345', 'eq', 123456789012345, true], ['₹true', 'eq', 'true', false], ['₹1,25,000', 'in', [100000, 125000], true],
    ['₹1,25,000', 'in', ['₹1,00,000', 'Rs 125000/-'], true], ['INR code 5', 'in', [5, '5'], false],
  ] as Array<[unknown, 'eq' | 'in' | 'gte' | 'lte', string | number | Array<string | number>, boolean]>)(
    'call.finished compares as MagickVoice does: %j %s %j is %s (MV173)', (roster, op, value, holds) => {
      expect(conditionHolds(column(op, value), on(roster), 'as_automation')).toBe(holds);
      if (op === 'eq') expect(conditionHolds(column('neq', value), on(roster), 'as_automation')).toBe(!holds);
      // The detail MagickVoice gets is trimmed, so spaces round it change nothing here either.
      if (typeof roster === 'string') expect(conditionHolds(column(op, value), on(`  ${roster} `), 'as_automation')).toBe(holds);
    });

  it.each([undefined, null, '', '   ', '\u00a0', 'NA', '-'])('a column that is missing, blank or no number (%j) is never at least or at most anything', (roster) => {
    for (const value of [0, -1, 5000, '5000']) {
      for (const op of ['lte', 'gte'] as const) expect(answers(roster, op, value)).toEqual([false, false, false]);
    }
    for (const compare of ['as_before', 'as_automation'] as const) {
      expect(conditionHolds({ fact: 'contact_field', field: 'no_such_column', op: 'lte', value: 5000 }, on('1'), compare)).toBe(false);
    }
  });

  it.each([
    ['₹1,25,000', 125000], ['₹ 1,25,000', 125000], ['Rs. 5,000/-', 5000], ['Rs 5,000', 5000], ['rs.5000', 5000], ['INR 5000', 5000], ['inr5,000/-', 5000],
    ['₹1,250.50', 1250.5], ['5000/-', 5000], ['₹0', 0], ['₹-500', -500],
  ])('call.finished reads an amount with its currency sign: %s is %s (MV173)', (written, n) => {
    const holds = (roster: unknown, op: AgencyAutomationCondition['op'], value: unknown) => conditionHolds(column(op, value), on(roster), 'as_automation');
    expect([holds(written, 'eq', n), holds(written, 'neq', String(n)), holds(written, 'in', ['x', n])]).toEqual([true, false, true]);
    expect([holds(String(n), 'eq', written), holds(n, 'in', [written])]).toEqual([true, true]);
    expect([holds(written, 'gte', n), holds(written, 'gte', n + 1), holds(written, 'lte', n), holds(written, 'lte', n - 1)]).toEqual([true, false, true, false]);
  });

  it.each(['₹007', '₹', 'INR code 5', 'Rs', '₹₹500', 'Rs. ₹500', '500/-/-', '500/', '$500', '500 INR', '₹1,2', '₹1e3', '₹+500', '-₹500', '/-'])(
    'call.finished: %s is text, whatever sign it has, and only the same text is the same (MV173)', (written) => {
      const holds = (op: AgencyAutomationCondition['op'], value: unknown) => conditionHolds(column(op, value), on(written), 'as_automation');
      for (const n of [0, 5, 7, 12, 500, 1000]) expect([holds('eq', n), holds('in', [n]), holds('neq', n), holds('gte', n), holds('lte', n)]).toEqual([false, false, true, false, false]);
      expect([holds('eq', written), holds('in', [written])]).toEqual([true, true]);
    });

  it('call.finished: a currency sign does not make a number of 16 digits exact, nor unordered (MV173)', () => {
    const holds = (op: AgencyAutomationCondition['op'], value: unknown) => conditionHolds(column(op, value), on('₹9007199254740993'), 'as_automation');
    expect([holds('eq', '9007199254740993'), holds('eq', '₹9007199254740993'), holds('gte', 1000)]).toEqual([false, true, true]);
  });

  it.each(['', '  ', '\u200b', 'NULL', '#N/A'])('a cell with nothing to send (%j) is a missing one on call.finished, a text on the older triggers (MV173)', (roster) => {
    const text = roster.trim();
    expect(answers(roster, 'eq', text)).toEqual([true, true, false]);
    expect(answers(roster, 'neq', text)).toEqual([false, false, true]);
    expect(answers(roster, 'in', [text])).toEqual([true, true, false]);
    expect(answers(roster, 'exists', undefined)).toEqual([text !== '', text !== '', false]);
  });

  it('eq on text never reads as an amount when the condition\'s value is not a number', () => {
    const call = { ...CALL, contact: { ...CALL.contact, plan: '1,000' } };
    expect(conditionHolds(cond({ field: 'plan', op: 'eq', value: '1,000' }), call)).toBe(true);
    expect(conditionHolds(cond({ field: 'plan', op: 'eq', value: 'gold' }), call)).toBe(false);
  });

  it('reads only the contact\'s own keys, never its prototype', () => {
    expect(conditionHolds(cond({ field: 'toString', op: 'exists' }), CALL)).toBe(false);
    expect(conditionHolds(cond({ field: '__proto__', op: 'exists' }), CALL)).toBe(false);
  });

  it('a malformed condition is false', () => {
    for (const bad of [null, {}, { fact: 'contact_field', op: 'eq', value: 'Ravi' }, { fact: 'outcome', op: 'eq', value: 'x' }, cond({ op: 'like' as 'eq', value: 'R' })]) {
      expect(conditionHolds(bad as AgencyAutomationCondition, CALL)).toBe(false);
    }
    expect(conditionHolds(cond({ op: 'eq', value: { a: 1 } as unknown as string }), CALL)).toBe(false);
  });
});

describe('factValue (MV27)', () => {
  it('every fact of a call, as text', () => {
    const e = dispositioned();
    expect(Object.fromEntries(AGENCY_AUTOMATION_FACTS.map((f) => [f, factValue(f, e)]))).toEqual({
      campaign_name: 'March dues',
      transition: null,
      outcome: 'connected',
      disposition_code: 'will_pay',
      talk_seconds: '75',
      attempt_number: '2',
      agent_name: 'Asha Rao',
      customer_number: '+919800000001',
      // The catalogue's facts (MV64): none on a call that carries none of them.
      disposition_label: null,
      notes: null,
      callback_at: null,
      promise_date: null,
      promise_amount: null,
      ended_at: null,
      pause_reason: null,
    });
  });

  it('the disposition code falls back to the automatic outcome of an unanswered call, then none', () => {
    expect(factValue('disposition_code', unanswered({ auto_disposition_code: 'retry_later' }))).toBe('retry_later');
    expect(factValue('disposition_code', unanswered())).toBeNull();
    expect(factValue('agent_name', unanswered())).toBeNull();
  });

  it('talk seconds are whole and never negative', () => {
    expect(factValue('talk_seconds', dispositioned({ talk_seconds: 12.6 }))).toBe('13');
    expect(factValue('talk_seconds', dispositioned({ talk_seconds: -4 }))).toBe('0');
  });

  it('a campaign event has the campaign name and the transition, and nothing of a call', () => {
    for (const f of AGENCY_AUTOMATION_FACTS) {
      expect(factValue(f, paused), f).toBe(f === 'campaign_name' ? 'March dues' : f === 'transition' ? 'paused' : null);
      expect(isCampaignFact(f), f).toBe(f === 'campaign_name' || f === 'transition' || f === 'pause_reason');
    }
  });

  it('a pause carries its reason; a stop, a completion and a call never do (MV132)', () => {
    for (const reason of AGENCY_AUTOMATION_PAUSE_REASONS) {
      expect(factValue('pause_reason', { ...paused, pause_reason: reason }), reason).toBe(reason);
    }
    expect(factValue('pause_reason', { ...paused, pause_reason: null })).toBeNull();
    expect(factValue('pause_reason', { ...paused, pause_reason: '  ' })).toBeNull();
    // A reason handed to another trigger is not its fact.
    expect(factValue('pause_reason', { kind: 'campaign.stopped', campaign_name: 'March dues', transition: 'stopped', pause_reason: 'supervisor' })).toBeNull();
    expect(factValue('pause_reason', dispositioned())).toBeNull();
    expect(isPausedFact('pause_reason')).toBe(true);
    expect(isPausedFact('transition')).toBe(false);
  });

  it('rulesMayFireOnTransition: an enabled rule on campaign.<status> only (MV130)', () => {
    const on = (kind: string, enabled = true) => ({ ...rule(), enabled, trigger: { kind } });
    expect(rulesMayFireOnTransition([on('campaign.paused')], 'paused')).toBe(true);
    expect(rulesMayFireOnTransition([on('campaign.paused')], 'stopped')).toBe(false);
    expect(rulesMayFireOnTransition([on('campaign.stopped')], 'stopped')).toBe(true);
    expect(rulesMayFireOnTransition([on('campaign.completed')], 'completed')).toBe(true);
    expect(rulesMayFireOnTransition([on('campaign.stopped')], 'stopping')).toBe(false);
    expect(rulesMayFireOnTransition([on('campaign.paused', false)], 'paused')).toBe(false);
    expect(rulesMayFireOnTransition([on('call.dispositioned')], 'paused')).toBe(false);
    for (const none of [null, undefined, {}, 'x', [], [null], [{ enabled: true }], [{ enabled: true, trigger: 'campaign.paused' }]]) {
      expect(rulesMayFireOnTransition(none, 'paused')).toBe(false);
    }
    // Never no where ruleFires says yes.
    for (const kind of AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS) {
      const r = on(kind) as AgencyAutomationRule;
      const event: AutomationEvent = { kind, campaign_name: 'March dues', transition: kind.slice('campaign.'.length) };
      expect(ruleFires(r, event)).toBe(true);
      expect(rulesMayFireOnTransition([r], kind.slice('campaign.'.length)), kind).toBe(true);
    }
  });

  it('isCallTrigger splits the kinds', () => {
    expect(isCallTrigger('call.dispositioned')).toBe(true);
    expect(isCallTrigger('call.unanswered')).toBe(true);
    expect(isCallTrigger('campaign.paused')).toBe(false);
  });
});

describe('renderRuleAction (MV27, MV30)', () => {
  const whatsapp = (variables: Record<string, unknown>): AgencyAutomationRule => rule({
    action: { kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en', variables } as AgencyAutomationRule['action'],
  });

  it('a WhatsApp template to the number dialled, every source filled in', () => {
    const r = renderRuleAction(whatsapp({
      '1': { source: 'contact_field', field: 'name' },
      '2': { source: 'fact', fact: 'talk_seconds' },
      '3': { source: 'literal', value: 'Team Magick' },
      amount: { source: 'contact_field', field: 'count' },
    }), dispositioned());
    expect(r).toEqual({
      ok: true,
      action: {
        kind: 'whatsapp_template', connectionId: 'conn_1', to: '+919800000001', templateName: 'payment_thanks', language: 'en',
        variables: { '1': 'Ravi', '2': '75', '3': 'Team Magick', amount: '3' },
      },
    });
  });

  it('a MagickVoice automation, with the trigger as its event name', () => {
    const r = renderRuleAction(rule({
      trigger: { kind: 'campaign.stopped' },
      action: { kind: 'run_automation', automation_id: 'auto_9', variables: { c: { source: 'fact', fact: 'campaign_name' }, t: { source: 'fact', fact: 'transition' } } },
    }), { kind: 'campaign.stopped', campaign_name: 'March dues', transition: 'stopped' });
    expect(r).toEqual({ ok: true, action: { kind: 'run_automation', automationId: 'auto_9', eventName: 'campaign.stopped', variables: { c: 'March dues', t: 'stopped' } } });
  });

  it.each([
    [{ v: { source: 'contact_field', field: 'blank' } }, 'v'],
    [{ v: { source: 'contact_field', field: 'missing' } }, 'v'],
    [{ v: { source: 'contact_field', field: 'nested' } }, 'v'],
    [{ ok: { source: 'literal', value: 'x' }, agent: { source: 'fact', fact: 'agent_name' } }, 'agent'],
  ] as const)('a variable with no value is not sent blank: %j', (variables, name) => {
    const r = renderRuleAction(whatsapp(variables), unanswered());
    expect(r).toEqual({ ok: false, reason: 'variable_unavailable', detail: `variable '${name}' has no value for this call` });
  });

  it('a call fact on a campaign event has no value', () => {
    const r = renderRuleAction(rule({
      trigger: { kind: 'campaign.paused' },
      action: { kind: 'run_automation', automation_id: 'a', variables: { n: { source: 'fact', fact: 'customer_number' } } },
    }), paused);
    expect(r).toMatchObject({ ok: false, reason: 'variable_unavailable', detail: "variable 'n' has no value for this campaign" });
  });

  it('a WhatsApp message on a campaign event has nobody to go to', () => {
    expect(renderRuleAction({ ...whatsapp({}), trigger: { kind: 'campaign.paused' } }, paused)).toMatchObject({ ok: false, reason: 'rule_invalid' });
  });

  it('a malformed action or map is rule_invalid', () => {
    for (const action of [null, { kind: 'email', variables: {} }, { kind: 'run_automation', automation_id: 'a', variables: [] }, { kind: 'run_automation', automation_id: 'a', variables: { x: 'literal' } }, { kind: 'run_automation', automation_id: 'a', variables: { x: { source: 'env' } } }]) {
      expect(renderRuleAction({ ...rule(), action } as unknown as AgencyAutomationRule, dispositioned()), JSON.stringify(action)).toMatchObject({ ok: false, reason: 'rule_invalid' });
    }
  });
});

describe('rulesWithMissingCodes (MV24, MV29)', () => {
  const catalog = [{ code: 'will_pay', label: 'Will pay' }, { code: 'refused', label: 'Refused' }];

  it('names each dispositioned rule whose codes the catalog lacks, with the codes, disabled ones too', () => {
    const rules = [
      rule({ id: 'a', trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'gone', 'no_disposition'] } }),
      rule({ id: 'b', trigger: { kind: 'call.unanswered', outcomes: ['busy'] } }),
      rule({ id: 'c', enabled: false, trigger: { kind: 'call.dispositioned', codes: ['also_gone'] } }),
      rule({ id: 'd', trigger: { kind: 'campaign.completed' } }),
      rule({ id: 'e', trigger: { kind: 'call.dispositioned', codes: ['refused'] } }),
    ];
    expect(rulesWithMissingCodes(rules, catalog)).toEqual([
      { index: 0, id: 'a', codes: ['gone'] },
      { index: 2, id: 'c', codes: ['also_gone'] },
    ]);
  });

  it('no_disposition is never missing, even against an empty catalog', () => {
    expect(rulesWithMissingCodes([rule({ trigger: { kind: 'call.dispositioned', codes: ['no_disposition'] } })], [])).toEqual([]);
  });

  it('is shape-safe on what it reads', () => {
    expect(rulesWithMissingCodes(null, catalog)).toEqual([]);
    expect(rulesWithMissingCodes([null, 'x', { trigger: 'x' }], catalog)).toEqual([]);
    expect(rulesWithMissingCodes([rule()], 'not a catalog')).toEqual([{ index: 0, id: 'r1', codes: ['will_pay'] }]);
    expect(rulesWithMissingCodes([rule()], [null, { code: 'will_pay' }])).toEqual([]);
  });
});

describe('the variable catalogue\'s facts (MV64–MV67)', () => {
  const full = dispositioned({
    disposition_label: ' Will pay ',
    notes: '  After salary on the 5th ',
    callback_at: '2026-11-20T09:30:00Z',
    ended_at: new Date('2026-11-19T12:05:00Z'),
    promise_date: '2026-11-25',
    promise_amount: '125000.00',
    timezone: 'Asia/Kolkata',
  });

  it('each written in the house style: "20 Nov, 3:00 PM" in the customer\'s zone, "25 Nov", "1,25,000" with no ₹', () => {
    expect(factValue('disposition_label', full)).toBe('Will pay');
    expect(factValue('notes', full)).toBe('After salary on the 5th');
    expect(factValue('callback_at', full)).toBe('20 Nov, 3:00 PM');
    expect(factValue('ended_at', full)).toBe('19 Nov, 5:35 PM');
    expect(factValue('promise_date', full)).toBe('25 Nov');
    expect(factValue('promise_amount', full)).toBe('1,25,000');
    expect(factValue('promise_amount', dispositioned({ promise_amount: '12500.5' }))).toBe('12,500.50');
  });

  it('times in UTC when the call carries no zone; blank notes and labels are none', () => {
    expect(factValue('callback_at', dispositioned({ callback_at: '2026-11-20T09:30:00Z' }))).toBe('20 Nov, 9:30 AM');
    expect(factValue('notes', dispositioned({ notes: '   ' }))).toBeNull();
    expect(factValue('disposition_label', dispositioned({ disposition_label: '' }))).toBeNull();
    expect(factValue('promise_date', dispositioned({ promise_date: '2026-02-30' }))).toBeNull();
  });

  it('a required value that is empty skips the run, never sends it blank (MV27, MV30)', () => {
    const r = rule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {
      '1': { source: 'fact', fact: 'promise_amount' },
      'header.name': { source: 'contact_field', field: 'name' },
    } } });
    expect(renderRuleAction(r, dispositioned())).toEqual({
      ok: false, reason: 'variable_unavailable', detail: "variable '1' has no value for this call",
    });
    expect(renderRuleAction(r, dispositioned({ contact: { name: '   ' }, promise_amount: '500' }))).toMatchObject({ ok: false, reason: 'variable_unavailable' });
    expect(renderRuleAction(r, dispositioned({ promise_amount: '500' }))).toMatchObject({
      ok: true, action: { variables: { '1': '500', 'header.name': 'Ravi' } },
    });
  });

  it('a value longer than MagickVoice takes is not sent cut: the run is skipped, the variable named', () => {
    const r = rule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {
      note: { source: 'contact_field', field: 'long' },
    } } });
    expect(renderRuleAction(r, dispositioned({ contact: { long: 'x'.repeat(1025) } }))).toEqual({
      ok: false, reason: 'variable_unavailable', detail: "variable 'note' is longer than 1024 characters",
    });
    expect(renderRuleAction(r, dispositioned({ contact: { long: 'x'.repeat(1024) } }))).toMatchObject({ ok: true });
  });

  it('factAllowedOn: the outcome\'s own facts on call.dispositioned and call.finished only, a call\'s on call triggers, the campaign name everywhere', () => {
    for (const f of ['notes', 'callback_at', 'promise_date', 'promise_amount']) {
      expect(factAllowedOn(f, 'call.dispositioned'), f).toBe(true);
      expect(factAllowedOn(f, 'call.finished'), f).toBe(true);
      expect(factAllowedOn(f, 'call.unanswered'), f).toBe(false);
      expect(factAllowedOn(f, 'campaign.paused'), f).toBe(false);
    }
    for (const f of ['disposition_label', 'ended_at', 'talk_seconds', 'agent_name']) {
      expect(factAllowedOn(f, 'call.unanswered'), f).toBe(true);
      expect(factAllowedOn(f, 'campaign.stopped'), f).toBe(false);
    }
    expect(factAllowedOn('transition', 'call.dispositioned')).toBe(false);
    expect(factAllowedOn('transition', 'campaign.completed')).toBe(true);
    expect(factAllowedOn('campaign_name', 'campaign.paused')).toBe(true);
    // MV132: the pause's reason on campaign.paused only.
    expect(factAllowedOn('pause_reason', 'campaign.paused')).toBe(true);
    for (const t of ['campaign.stopped', 'campaign.completed', 'call.dispositioned', 'call.unanswered']) {
      expect(factAllowedOn('pause_reason', t), t).toBe(false);
    }
  });

  it('renders the pause reason into a campaign.paused run (MV132)', () => {
    const r = rule({
      trigger: { kind: 'campaign.paused' },
      action: { kind: 'run_automation', automation_id: 'auto_9', variables: { why: { source: 'fact', fact: 'pause_reason' }, t: { source: 'fact', fact: 'transition' } } },
    });
    expect(renderRuleAction(r, { ...paused, pause_reason: 'abandonment_ceiling' })).toEqual({
      ok: true, action: { kind: 'run_automation', automationId: 'auto_9', eventName: 'campaign.paused', variables: { why: 'abandonment_ceiling', t: 'paused' } },
    });
    expect(renderRuleAction(r, paused)).toEqual({ ok: false, reason: 'variable_unavailable', detail: "variable 'why' has no value for this campaign" });
  });

  it('the catalogue: every entry with its triggers, no recording link (MV66)', () => {
    const cat = automationVariableCatalogue();
    expect(cat.map((e) => e.key)).toEqual([
      'contact.*', 'call.disposition', 'call.disposition_label', 'call.notes', 'call.talk_seconds', 'call.callback_at',
      'call.promise_date', 'call.promise_amount', 'call.ended_at', 'customer.number', 'agent.name', 'campaign.name', 'campaign.transition',
      'campaign.pause_reason',
    ]);
    expect(cat.find((e) => e.key === 'campaign.pause_reason')!.triggers).toEqual(['campaign.paused']);
    // The campaign triggers' own fact (MV145): what the campaign did, on the three campaign triggers only.
    expect(cat.find((e) => e.key === 'campaign.transition')!.triggers).toEqual(['campaign.paused', 'campaign.stopped', 'campaign.completed']);
    expect(cat.find((e) => e.key === 'contact.*')!.triggers).toEqual(['call.dispositioned', 'call.unanswered', 'call.finished']);
    expect(cat.find((e) => e.key === 'customer.number')!.triggers).toEqual(['call.dispositioned', 'call.unanswered', 'call.finished']);
    expect(cat.find((e) => e.key === 'call.notes')!.triggers).toEqual(['call.dispositioned', 'call.finished']);
    expect(cat.find((e) => e.key === 'campaign.name')!.triggers).toHaveLength(6);
    expect(cat.some((e) => e.key.includes('recording'))).toBe(false);
    for (const e of cat) expect(e.fact === null || (AGENCY_AUTOMATION_FACTS as readonly string[]).includes(e.fact), e.key).toBe(true);
  });
});

describe('placeholders and invisible values are no value (MV83)', async () => {
  const { isMeaningfulValue } = await import('../../../src/automation-rules');
  const wa = (variables: AgencyAutomationRule['action']['variables']) => ({
    id: 'r', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables },
  }) as AgencyAutomationRule;
  const named = (value: unknown) => renderRuleAction(wa({ '1': { source: 'contact_field', field: 'name' } }), dispositioned({ contact: { name: value } }));

  it.each(['null', 'NULL', 'Null', 'undefined', 'NaN', '#N/A', '#n/a', ' null ', '​', '​‌﻿', ' ⁠ ', '​null​'])(
    'a roster cell of %j skips the run, never sent', (value) => {
      expect(named(value)).toMatchObject({ ok: false, reason: 'variable_unavailable' });
    });

  it('plain N/A and real text around a placeholder word are sent', () => {
    expect(named('N/A')).toMatchObject({ ok: true, action: { variables: { '1': 'N/A' } } });
    expect(named('Nullah Ravi')).toMatchObject({ ok: true });
    expect(named('null value')).toMatchObject({ ok: true });
  });

  it('a fact that is a placeholder (the agent\'s notes) is no value too; a literal is the operator\'s, taken as typed', () => {
    const notes = renderRuleAction(wa({ '1': { source: 'fact', fact: 'notes' } }), dispositioned({ notes: 'undefined' }));
    expect(notes).toMatchObject({ ok: false, reason: 'variable_unavailable' });
    const literal = renderRuleAction(wa({ '1': { source: 'literal', value: 'N/A' } }), dispositioned());
    expect(literal).toMatchObject({ ok: true });
    expect(isMeaningfulValue('Ravi')).toBe(true);
    expect(isMeaningfulValue('​ ​')).toBe(false);
  });
});

describe('rulesMayFire: whether a save site runs the hook at all', () => {
  const on = (trigger: AgencyAutomationRule['trigger'], over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule => ({
    id: 'r', enabled: true, call_types: ['campaign'], trigger,
    action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} },
    ...over,
  });

  it('a rule on code X: yes for X, no for Y; a rule on an unanswered outcome by that outcome', () => {
    const rules = [on({ kind: 'call.dispositioned', codes: ['will_pay'] }), on({ kind: 'call.unanswered', outcomes: ['busy'] })];
    expect(rulesMayFire(rules, { code: 'will_pay' })).toBe(true);
    expect(rulesMayFire(rules, { code: 'refused' })).toBe(false);
    expect(rulesMayFire(rules, { code: null, outcome: 'busy' })).toBe(true);
    expect(rulesMayFire(rules, { code: 'refused', outcome: 'no_answer' })).toBe(false);
  });

  it('never for a rule switched off, one not for campaign calls, a campaign trigger, or no list', () => {
    expect(rulesMayFire([on({ kind: 'call.dispositioned', codes: ['will_pay'] }, { enabled: false })], { code: 'will_pay' })).toBe(false);
    expect(rulesMayFire([on({ kind: 'call.dispositioned', codes: ['will_pay'] }, { call_types: [] as never })], { code: 'will_pay' })).toBe(false);
    expect(rulesMayFire([on({ kind: 'campaign.paused' })], { code: 'will_pay', outcome: 'busy' })).toBe(false);
    expect(rulesMayFire(null, { code: 'will_pay' })).toBe(false);
    expect(rulesMayFire([], { code: 'will_pay' })).toBe(false);
  });

  it('never says no where ruleFires says yes: conditions left out', () => {
    const conditioned = on({ kind: 'call.dispositioned', codes: ['will_pay'] }, { conditions: [{ fact: 'talk_seconds', op: 'gte', value: 30 }] });
    expect(ruleFires(conditioned, { kind: 'call.dispositioned', call: CALL })).toBe(true);
    expect(rulesMayFire([conditioned], { code: 'will_pay' })).toBe(true);
    const failing = on({ kind: 'call.dispositioned', codes: ['will_pay'] }, { conditions: [{ fact: 'talk_seconds', op: 'gte', value: 600 }] });
    expect(ruleFires(failing, { kind: 'call.dispositioned', call: CALL })).toBe(false);
    expect(rulesMayFire([failing], { code: 'will_pay' })).toBe(true);
  });
});

describe('any call that finishes (MV160)', () => {
  const finished = (call: Partial<AutomationCallFacts> = {}): AutomationEvent => ({ kind: 'call.finished', call: { ...CALL, ...call } });
  const any = rule({ trigger: { kind: 'call.finished' } });
  const UNANSWERED = ['no_answer', 'busy', 'unreachable', 'failed', 'machine', 'invalid', 'abandoned'] as const;

  it('every way a call ends: an outcome, the automatic close and an unanswered call each finish it once; a fault of ours never', () => {
    // An agent's outcome, whatever the call ended with, even one our side dropped.
    expect(callEventKinds({ ended: true, outcome: 'connected', disposition_code: 'will_pay' })).toEqual(['call.dispositioned', 'call.finished']);
    expect(callEventKinds({ ended: true, outcome: 'agent_disconnected', disposition_code: 'will_pay' })).toEqual(['call.dispositioned', 'call.finished']);
    // Closed on its own with no outcome saved.
    expect(callEventKinds({ ended: true, outcome: 'connected', disposition_code: 'no_disposition' })).toEqual(['call.dispositioned', 'call.finished']);
    for (const outcome of UNANSWERED) {
      expect(callEventKinds({ ended: true, outcome, disposition_code: null }), outcome).toEqual(['call.unanswered', 'call.finished']);
      expect(callEventKinds({ ended: false, outcome, disposition_code: null }), `${outcome}, not ended`).toEqual([]);
    }
    // Still talking, or connected and the outcome not saved yet. An outcome saved on the live
    // call is `call.dispositioned` only: `call.finished` waits until the call has ended (MV160).
    expect(callEventKinds({ ended: false, outcome: null, disposition_code: null })).toEqual([]);
    expect(callEventKinds({ ended: false, outcome: 'connected', disposition_code: 'will_pay' })).toEqual(['call.dispositioned']);
    expect(callEventKinds({ ended: true, outcome: 'connected', disposition_code: null })).toEqual([]);
    // Our side's: nobody saved an outcome, or the dialler closed it with a code of its own.
    for (const outcome of ['agent_disconnected', 'orphaned', 'canceled'] as const) {
      expect(callEventKinds({ ended: true, outcome, disposition_code: null }), outcome).toEqual([]);
      expect(callEventKinds({ ended: true, outcome, disposition_code: 'no_disposition' }), `${outcome}, closed`).toEqual(['call.dispositioned']);
    }
    for (const code of ['redialed', 'inbound_call']) {
      expect(callEventKinds({ ended: true, outcome: 'connected', disposition_code: code }), code).toEqual(['call.dispositioned']);
    }
  });

  it('fires on any finished call, on no other event, and still asks its conditions, call type and enabled', () => {
    expect(ruleFires(any, finished())).toBe(true);
    for (const outcome of UNANSWERED) expect(ruleFires(any, finished({ outcome, disposition_code: null })), outcome).toBe(true);
    for (const e of [dispositioned(), unanswered(), paused]) expect(ruleFires(any, e), e.kind).toBe(false);
    // The two older triggers never fire on it, so no rule runs twice for one call.
    expect(ruleFires(rule(), finished())).toBe(false);
    expect(ruleFires(rule({ trigger: { kind: 'call.unanswered', outcomes: ['busy'] } }), finished({ outcome: 'busy', disposition_code: null }))).toBe(false);
    expect(ruleFires({ ...any, enabled: false }, finished())).toBe(false);
    expect(ruleFires({ ...any, call_types: ['softphone'] as never }, finished())).toBe(false);
    expect(ruleFires({ ...any, conditions: [{ fact: 'talk_seconds', op: 'gte', value: 100 }] }, finished())).toBe(false);
  });

  describe('only when somebody spoke to the customer: what a new rule starts with (MV175)', () => {
    const spoke = { ...any, conditions: [{ fact: 'outcome_code', op: 'in', value: ['will_pay', 'callback'] }, { fact: 'talk_seconds', op: 'gte', value: 1 }] } as AgencyAutomationRule;

    it('a conversation with one of the outcomes fires; the others, the automatic close and an unanswered call do not', () => {
      expect(ruleFires(spoke, finished())).toBe(true);
      expect(ruleFires(spoke, finished({ disposition_code: 'no_one_spoke' }))).toBe(false);
      expect(ruleFires(spoke, finished({ disposition_code: 'no_disposition' }))).toBe(false);
      for (const outcome of UNANSWERED) expect(ruleFires(spoke, finished({ outcome, disposition_code: null, talk_seconds: 0 })), outcome).toBe(false);
    });

    it('nor an unanswered call given one of the outcomes automatically, whatever seconds it was stored with', () => {
      for (const outcome of UNANSWERED) {
        const call = { outcome, disposition_code: null, auto_disposition_code: 'callback', talk_seconds: 12 };
        expect(ruleFires(spoke, finished(call)), outcome).toBe(false);
        // The talk time is what holds it: the outcome alone names the button.
        expect(ruleFires({ ...spoke, conditions: [spoke.conditions![0]!] }, finished(call)), outcome).toBe(true);
        // An outcome a person saved on it counts: somebody said how it ended.
        expect(ruleFires(spoke, finished({ ...call, disposition_code: 'will_pay' })), outcome).toBe(true);
        // The automatic close is nobody's word.
        expect(ruleFires({ ...spoke, conditions: [spoke.conditions![1]!] }, finished({ ...call, disposition_code: 'no_disposition' })), outcome).toBe(false);
      }
    });

    it('nor a call whose talk time is not known', () => {
      for (const talk_seconds of [null, undefined, Number.NaN]) {
        expect(ruleFires(spoke, finished({ talk_seconds: talk_seconds as never })), String(talk_seconds)).toBe(false);
      }
    });

    it('the older triggers read the stored seconds, as their saved rules always did; the detail sent is never changed', () => {
      const old = rule({ trigger: { kind: 'call.unanswered', outcomes: ['abandoned'] }, conditions: [{ fact: 'talk_seconds', op: 'gte', value: 1 }] });
      const call = { outcome: 'abandoned', disposition_code: null, talk_seconds: 12 };
      expect(ruleFires(old, unanswered(call))).toBe(true);
      expect(factValue('talk_seconds', finished(call))).toBe('12');
    });
  });

  it('the gate opens for any outcome a call can finish with, and not for one it cannot', () => {
    expect(rulesMayFire([any], { code: 'will_pay' })).toBe(true);
    expect(rulesMayFire([any], { code: null, outcome: 'busy' })).toBe(true);
    expect(rulesMayFire([any], { code: null, outcome: 'orphaned' })).toBe(false);
    expect(rulesMayFire([{ ...any, enabled: false }], { code: 'will_pay' })).toBe(false);
  });

  it('always has an outcome: the list\'s label, else the unanswered outcome in words, else that none was saved', () => {
    expect(factValue('disposition_label', finished({ disposition_label: 'Will pay' }))).toBe('Will pay');
    expect(factValue('disposition_label', finished({ outcome: 'unreachable', disposition_code: null }))).toBe('Switched off or not reachable');
    expect(factValue('disposition_label', finished({ outcome: 'busy', disposition_code: null, disposition_label: 'Line busy' }))).toBe('Line busy');
    expect(factValue('disposition_label', finished({ disposition_code: 'no_disposition' }))).toBe('No outcome saved');
    for (const outcome of UNANSWERED) expect(factValue('disposition_label', finished({ outcome, disposition_code: null })), outcome).toMatch(/^[A-Z]/);
    expect(factValue('disposition_code', finished())).toBe('will_pay');
    expect(factValue('disposition_code', finished({ outcome: 'busy', disposition_code: null }))).toBe('busy');
    expect(factValue('disposition_code', finished({ outcome: 'busy', disposition_code: null, auto_disposition_code: 'line_busy' }))).toBe('line_busy');
    expect(factValue('disposition_code', finished({ disposition_code: 'no_disposition' }))).toBe('no_disposition');
    // The older triggers read as they always did.
    expect(factValue('disposition_label', unanswered())).toBeNull();
    expect(factValue('disposition_code', unanswered())).toBeNull();
  });
});

describe('conditions on what the call ended with (MV161)', () => {
  const holds = (c: object, call: Partial<AutomationCallFacts> = {}) => conditionHolds(c as AgencyAutomationCondition, { ...CALL, ...call });

  it('outcome_code: a saved outcome is its code alone; an unanswered call its outcome and the button it was stamped with', () => {
    expect(callOutcomeCodes({ outcome: 'connected', disposition_code: 'will_pay', auto_disposition_code: null })).toEqual(['will_pay']);
    expect(callOutcomeCodes({ outcome: 'busy', disposition_code: null, auto_disposition_code: 'line_busy' })).toEqual(['busy', 'line_busy']);
    expect(holds({ fact: 'outcome_code', op: 'in', value: ['paid', 'will_pay'] })).toBe(true);
    expect(holds({ fact: 'outcome_code', op: 'in', value: ['paid'] })).toBe(false);
    expect(holds({ fact: 'outcome_code', op: 'eq', value: 'will_pay' })).toBe(true);
    expect(holds({ fact: 'outcome_code', op: 'neq', value: 'will_pay' })).toBe(false);
    expect(holds({ fact: 'outcome_code', op: 'neq', value: 'paid' })).toBe(true);
    const busy = { outcome: 'busy' as const, disposition_code: null, auto_disposition_code: 'line_busy' };
    for (const code of ['busy', 'line_busy']) {
      expect(holds({ fact: 'outcome_code', op: 'eq', value: code }, busy), code).toBe(true);
      expect(holds({ fact: 'outcome_code', op: 'neq', value: code }, busy), code).toBe(false);
    }
  });

  it('promise_amount to the paisa, on the column\'s text (NUMERIC(14,2)) against the number the rule screen saves', () => {
    const promised = (promise_amount: string) => ({ promise_amount });
    expect(holds({ fact: 'promise_amount', op: 'eq', value: 125000.5 }, promised('125000.50'))).toBe(true);
    expect(holds({ fact: 'promise_amount', op: 'eq', value: 125000.5 }, promised('125000.51'))).toBe(false);
    expect(holds({ fact: 'promise_amount', op: 'lte', value: 125000.5 }, promised('125000.51'))).toBe(false);
    // As numbers, never as text: "9000.00" is after "125000.00" as text.
    expect(holds({ fact: 'promise_amount', op: 'gte', value: 125000 }, promised('9000.00'))).toBe(false);
    expect(holds({ fact: 'promise_amount', op: 'gte', value: 999999999999.98 }, promised('999999999999.99'))).toBe(true);
    expect(holds({ fact: 'promise_amount', op: 'eq', value: 999999999999.98 }, promised('999999999999.99'))).toBe(false);
  });

  it('promise_amount as a number, false with no promise; callback_booked yes or no', () => {
    const promised = { promise_amount: '125000.00' };
    expect(holds({ fact: 'promise_amount', op: 'gte', value: 125000 }, promised)).toBe(true);
    expect(holds({ fact: 'promise_amount', op: 'gte', value: 125001 }, promised)).toBe(false);
    expect(holds({ fact: 'promise_amount', op: 'lte', value: '125000' }, promised)).toBe(true);
    expect(holds({ fact: 'promise_amount', op: 'eq', value: 125000 }, promised)).toBe(true);
    expect(holds({ fact: 'promise_amount', op: 'exists' }, promised)).toBe(true);
    // No promise is not a promise of 0: "at most 5,000" does not fire.
    for (const none of [{}, { promise_amount: null }, { promise_amount: '' }, { promise_amount: '  ' }]) {
      for (const c of [{ op: 'gte', value: 0 }, { op: 'lte', value: 5000 }, { op: 'lte', value: 0 }, { op: 'eq', value: 0 }, { op: 'exists' }]) {
        expect(holds({ fact: 'promise_amount', ...c }, none), JSON.stringify([none, c])).toBe(false);
      }
    }
    expect(holds({ fact: 'callback_booked', op: 'eq', value: 'yes' }, { callback_at: '2026-11-20T09:30:00Z' })).toBe(true);
    expect(holds({ fact: 'callback_booked', op: 'eq', value: 'no' }, { callback_at: '2026-11-20T09:30:00Z' })).toBe(false);
    expect(holds({ fact: 'callback_booked', op: 'eq', value: 'no' })).toBe(true);
  });

  it('a code the outcome list no longer has is reported against the condition that names it', () => {
    const catalog = [{ code: 'will_pay' }];
    const rules = [rule({
      conditions: [
        { fact: 'talk_seconds', op: 'gte', value: 1 },
        { fact: 'outcome_code', op: 'in', value: ['will_pay', 'gone', 'no_disposition', 'busy'] },
      ],
    })];
    expect(rulesWithMissingCodes(rules, catalog as never)).toEqual([{ index: 0, id: 'r1', codes: ['gone'], condition: 1 }]);
  });
});

describe('a detail with no value (MV165)', () => {
  const variables = {
    customer_number: { source: 'fact', fact: 'customer_number' },
    callback_time: { source: 'fact', fact: 'callback_at' },
    policy: { source: 'contact_field', field: 'blank' },
  } as const;
  const action = { kind: 'run_automation' as const, automation_id: 'auto_1', variables };

  it('leave_out never sends a blank: an empty, a spaces-only or a missing cell and a detail the call has none of are not in `variables`', () => {
    const cells = { empty: '', spaces: '   ', nbsp: '\u00a0 ', invisible: '\u200b', nothing: null, absent: undefined, exported: 'NULL', kept: ' Pune ' };
    const facts = ['promise_amount', 'promise_date', 'callback_at', 'notes', 'agent_name', 'disposition_label', 'ended_at'] as const;
    const variables = Object.fromEntries([
      ...[...Object.keys(cells), 'no_such_column'].map((field) => [field, { source: 'contact_field', field }]),
      ...facts.map((fact) => [fact, { source: 'fact', fact }]),
      ['typed_blank', { source: 'literal', value: '  ' }],
    ]) as Extract<AgencyAutomationRule['action'], { kind: 'run_automation' }>['variables'];
    const sent = (call: Partial<AutomationCallFacts>) =>
      renderRuleAction(rule({ action: { ...action, variables, missing_values: 'leave_out' } }), dispositioned({ contact: cells, ...call }));
    for (const none of [
      { promise_amount: null, promise_date: null, callback_at: null, notes: null, agent_name: null, disposition_label: null, ended_at: null },
      { promise_amount: '', promise_date: '', notes: '  ', agent_name: '  ', disposition_label: ' ' },
    ]) {
      const result = sent(none);
      expect(result).toMatchObject({ ok: true });
      expect(result.ok && result.action.variables).toStrictEqual({ kept: 'Pune' });
    }
  });

  it('leave_out sends the run without it; a rule that does not say is skipped, as it always was', () => {
    expect(renderRuleAction(rule({ action: { ...action, missing_values: 'leave_out' } }), dispositioned())).toEqual({
      ok: true, action: { kind: 'run_automation', automationId: 'auto_1', eventName: 'call.dispositioned', variables: { customer_number: '+919800000001' } },
    });
    expect(renderRuleAction(rule({ action }), dispositioned())).toEqual({
      ok: false, reason: 'variable_unavailable', detail: "variable 'callback_time' has no value for this call",
    });
  });

  it('one too long still refuses the run', () => {
    const long = rule({ action: { ...action, variables: { policy: { source: 'contact_field', field: 'long' } }, missing_values: 'leave_out' } });
    expect(renderRuleAction(long, dispositioned({ contact: { long: 'x'.repeat(1025) } }))).toMatchObject({ ok: false });
  });
});
