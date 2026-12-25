import { describe, expect, it } from 'vitest';
import {
  AGENCY_AUTOMATION_CALL_TYPES,
  AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS,
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_NO_DISPOSITION_CODE,
  AGENCY_AUTOMATION_TRIGGER_KINDS,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import { AUTO_DISPOSITION_CODE } from '../../../../src/agency/disposition.js';
import { automationRulesShapeIssues } from '../../../../src/agency/integrations/automation-rules-schema.js';
import { validateAgencyCampaignConfig as validateStored, CAMPAIGN_CONFIG_COLUMN_DEFAULTS } from '../../../../src/agency/campaign-config.js';
import { validateAgencyCampaignConfig as validatePublic } from '../../../../src/agency/agency-campaign-config.js';

/**
 * A campaign's automation rules at the write (docs/integrations.md §6, MV20–MV29): the rule model's
 * shape (zod, `automation-rules-schema.ts`), keyed by the campaign's field paths, and the
 * cross-field rule against the outcome list in both validators (`validateAutomationRules`).
 */

const CATALOG = [{ code: 'will_pay', label: 'Will pay' }, { code: 'refused', label: 'Refused' }];

function rule(over: Record<string, unknown> = {}): AgencyAutomationRule {
  return {
    id: 'r1', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
    ...over,
  } as AgencyAutomationRule;
}
const campaignRule = (over: Record<string, unknown> = {}) => rule({ trigger: { kind: 'campaign.completed' }, ...over });

const issues = (rules: unknown) => automationRulesShapeIssues(rules);
const fields = (rules: unknown) => issues(rules).map((i) => i.field);

describe('the contract and the server agree', () => {
  it('no_disposition is the server\'s automatic close code', () => {
    expect(AGENCY_AUTOMATION_NO_DISPOSITION_CODE).toBe(AUTO_DISPOSITION_CODE);
  });

  it('the schema takes every trigger kind the contract lists, and no other', () => {
    for (const kind of AGENCY_AUTOMATION_TRIGGER_KINDS) {
      const r = (AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS as readonly string[]).includes(kind)
        ? campaignRule({ trigger: { kind } })
        : rule({ trigger: kind === 'call.finished' ? { kind } : kind === 'call.unanswered' ? { kind, outcomes: ['busy'] } : { kind, codes: ['will_pay'] } });
      expect(issues([r]), kind).toEqual([]);
    }
    expect(fields([rule({ trigger: { kind: 'call.ended' } })])).toEqual(['automation_rules[0].trigger.kind']);
  });
});

describe('automationRulesShapeIssues: the model (MV20–MV28)', () => {
  it('a full rule of every part is well-formed', () => {
    expect(issues([rule({
      name: 'Thank payers',
      conditions: [
        { fact: 'attempt_number', op: 'lte', value: 3 },
        { fact: 'talk_seconds', op: 'in', value: [30, 60] },
        { fact: 'contact_field', field: 'city', op: 'in', value: ['Pune', 'Mumbai'] },
        { fact: 'contact_field', field: 'amount', op: 'gte', value: '1000' },
        { fact: 'contact_field', field: 'email', op: 'exists' },
        { fact: 'contact_field', field: 'plan', op: 'neq', value: 'gold' },
      ],
      action: {
        kind: 'whatsapp_template', connection_id: 'conn-1', template_name: 'payment_thanks', language: 'en_US',
        variables: {
          '1': { source: 'contact_field', field: 'name' },
          agent: { source: 'fact', fact: 'agent_name' },
          sign: { source: 'literal', value: 'Team Magick' },
          campaign: { source: 'fact', fact: 'campaign_name' },
        },
      },
    })])).toEqual([]);
    expect(issues([])).toEqual([]);
  });

  it('call types: phase 1 takes campaign only, and at least one (MV21)', () => {
    expect([...AGENCY_AUTOMATION_CALL_TYPES]).toEqual(['campaign']);
    for (const bad of [['inbound'], ['soft_phone'], ['campaign', 'inbound']]) {
      expect(issues([rule({ call_types: bad })]).map((i) => i.message), JSON.stringify(bad)).toContainEqual(expect.stringMatching(/only campaign calls/));
    }
    expect(fields([rule({ call_types: [] })])).toEqual(['automation_rules[0].call_types']);
    expect(fields([{ ...rule(), call_types: undefined }])).toEqual(['automation_rules[0].call_types']);
  });

  it.each([
    ['an id with capitals', { id: 'Thanks' }, 'automation_rules[0].id'],
    ['an id too long', { id: 'x'.repeat(AGENCY_AUTOMATION_LIMITS.rule_id_chars + 1) }, 'automation_rules[0].id'],
    ['no id', { id: undefined }, 'automation_rules[0].id'],
    ['enabled as text', { enabled: 'true' }, 'automation_rules[0].enabled'],
    ['an empty name', { name: '' }, 'automation_rules[0].name'],
    ['an unknown key', { priority: 1 }, 'automation_rules[0]'],
    ['no codes', { trigger: { kind: 'call.dispositioned', codes: [] } }, 'automation_rules[0].trigger.codes'],
    ['a code twice', { trigger: { kind: 'call.dispositioned', codes: ['a', 'a'] } }, 'automation_rules[0].trigger.codes'],
    ['a code not a code', { trigger: { kind: 'call.dispositioned', codes: ['Will Pay'] } }, 'automation_rules[0].trigger.codes[0]'],
    ['too many codes', { trigger: { kind: 'call.dispositioned', codes: Array.from({ length: 51 }, (_, i) => `c${i}`) } }, 'automation_rules[0].trigger.codes'],
    ['an unanswered outcome that is not one', { trigger: { kind: 'call.unanswered', outcomes: ['connected'] } }, 'automation_rules[0].trigger.outcomes[0]'],
    ['an unanswered outcome twice', { trigger: { kind: 'call.unanswered', outcomes: ['busy', 'busy'] } }, 'automation_rules[0].trigger.outcomes'],
    ['codes on an unanswered trigger', { trigger: { kind: 'call.unanswered', outcomes: ['busy'], codes: ['x'] } }, 'automation_rules[0].trigger'],
    ['a field on a number fact', { conditions: [{ fact: 'talk_seconds', field: 'x', op: 'gte', value: 1 }] }, 'automation_rules[0].conditions[0].field'],
    ['exists on a number fact', { conditions: [{ fact: 'attempt_number', op: 'exists' }] }, 'automation_rules[0].conditions[0].op'],
    ['a fraction on a number fact', { conditions: [{ fact: 'talk_seconds', op: 'gte', value: 1.5 }] }, 'automation_rules[0].conditions[0].value'],
    ['text on a number fact', { conditions: [{ fact: 'talk_seconds', op: 'eq', value: '30' }] }, 'automation_rules[0].conditions[0].value'],
    ['in with one number', { conditions: [{ fact: 'attempt_number', op: 'in', value: 2 }] }, 'automation_rules[0].conditions[0].value'],
    ['no field on a contact field', { conditions: [{ fact: 'contact_field', op: 'exists' }] }, 'automation_rules[0].conditions[0].field'],
    ['exists with a value', { conditions: [{ fact: 'contact_field', field: 'x', op: 'exists', value: 'y' }] }, 'automation_rules[0].conditions[0].value'],
    ['gte with text', { conditions: [{ fact: 'contact_field', field: 'x', op: 'gte', value: 'lots' }] }, 'automation_rules[0].conditions[0].value'],
    ['gte with a formatted amount (a saved value is plain number text)', { conditions: [{ fact: 'contact_field', field: 'x', op: 'gte', value: '1,25,000' }] }, 'automation_rules[0].conditions[0].value'],
    ['gte with a hex number', { conditions: [{ fact: 'contact_field', field: 'x', op: 'gte', value: '0x10' }] }, 'automation_rules[0].conditions[0].value'],
    ['eq with a list', { conditions: [{ fact: 'contact_field', field: 'x', op: 'eq', value: ['a'] }] }, 'automation_rules[0].conditions[0].value'],
    ['in with no list', { conditions: [{ fact: 'contact_field', field: 'x', op: 'in', value: 'a' }] }, 'automation_rules[0].conditions[0].value'],
    ['an unknown op', { conditions: [{ fact: 'contact_field', field: 'x', op: 'like', value: 'a' }] }, 'automation_rules[0].conditions[0].op'],
    ['an unknown fact', { conditions: [{ fact: 'outcome', op: 'eq', value: 'a' }] }, 'automation_rules[0].conditions[0].fact'],
    ['too many conditions', { conditions: Array.from({ length: 21 }, () => ({ fact: 'contact_field', field: 'x', op: 'exists' })) }, 'automation_rules[0].conditions'],
    ['an unknown action', { action: { kind: 'email', variables: {} } }, 'automation_rules[0].action.kind'],
    ['a bad template name', { action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 'Hello World', language: 'en', variables: {} } }, 'automation_rules[0].action.template_name'],
    ['a bad language', { action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'English', variables: {} } }, 'automation_rules[0].action.language'],
    ['a bad automation id', { action: { kind: 'run_automation', automation_id: 'a b', variables: {} } }, 'automation_rules[0].action.automation_id'],
    ['a bad variable name', { action: { kind: 'run_automation', automation_id: 'a', variables: { 'first name': { source: 'literal', value: 'x' } } } }, 'automation_rules[0].action.variables.first name'],
    ['an unknown source', { action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'env', name: 'X' } } } }, 'automation_rules[0].action.variables.v.source'],
    ['an unknown fact', { action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'fact', fact: 'balance' } } } }, 'automation_rules[0].action.variables.v.fact'],
    ['an empty literal', { action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'literal', value: '' } } } }, 'automation_rules[0].action.variables.v.value'],
    ['transition on a call trigger', { action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'fact', fact: 'transition' } } } }, 'automation_rules[0].action.variables.v.fact'],
  ] as const)('refuses %s, keyed by its path', (_label, over, field) => {
    expect(fields([rule(over)])).toContain(field);
  });

  it('any call that finishes: taken with the outcome\'s own facts and with conditions on what it ended with (MV160, MV161)', () => {
    const finished = { trigger: { kind: 'call.finished' } };
    expect(issues([rule(finished)])).toEqual([]);
    expect(fields([rule({ trigger: { kind: 'call.finished', codes: ['x'] } })])).toEqual(['automation_rules[0].trigger']);
    for (const fact of ['notes', 'callback_at', 'promise_date', 'promise_amount']) {
      expect(issues([rule({ ...finished, action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'fact', fact } } } })]), fact).toEqual([]);
    }
    for (const c of [
      { fact: 'outcome_code', op: 'in', value: ['no_disposition', 'busy'] },
      { fact: 'outcome_code', op: 'eq', value: 'no_disposition' },
      { fact: 'outcome_code', op: 'neq', value: 'busy' },
      { fact: 'promise_amount', op: 'gte', value: 5000 },
      { fact: 'promise_amount', op: 'lte', value: '5000.50' },
      { fact: 'promise_amount', op: 'eq', value: 1 },
      { fact: 'promise_amount', op: 'exists' },
      { fact: 'callback_booked', op: 'eq', value: 'yes' },
      { fact: 'callback_booked', op: 'eq', value: 'no' },
    ]) expect(issues([rule({ ...finished, conditions: [c] })]), JSON.stringify(c)).toEqual([]);
  });

  it.each([
    [{ fact: 'outcome_code', op: 'gte', value: 'busy' }, 'op'],
    [{ fact: 'outcome_code', op: 'exists' }, 'op'],
    [{ fact: 'outcome_code', op: 'eq', value: ['busy'] }, 'value'],
    [{ fact: 'outcome_code', op: 'in', value: 'busy' }, 'value'],
    [{ fact: 'outcome_code', op: 'in', value: ['busy', 'busy'] }, 'value'],
    [{ fact: 'outcome_code', op: 'in', value: ['Not A Code'] }, 'value'],
    [{ fact: 'outcome_code', field: 'x', op: 'eq', value: 'busy' }, 'field'],
    [{ fact: 'promise_amount', op: 'in', value: [1] }, 'op'],
    [{ fact: 'promise_amount', op: 'gte', value: '1,25,000' }, 'value'],
    [{ fact: 'promise_amount', op: 'exists', value: 1 }, 'value'],
    [{ fact: 'callback_booked', op: 'neq', value: 'yes' }, 'op'],
    [{ fact: 'callback_booked', op: 'eq', value: true }, 'value'],
  ])('refuses the condition %j, keyed on its %s (MV161)', (condition, part) => {
    expect(fields([rule({ conditions: [condition] })])).toContain(`automation_rules[0].conditions[0].${part}`);
  });

  it('how often a rule starts its automation (MV162)', () => {
    const run = { action: { kind: 'run_automation', automation_id: 'a', variables: {} } };
    for (const frequency of [{ mode: 'every_call' }, { mode: 'once_per_contact' }, { mode: 'once_in_hours', hours: 1 }, { mode: 'once_in_hours', hours: 720 }]) {
      expect(issues([rule({ ...run, frequency })]), JSON.stringify(frequency)).toEqual([]);
    }
    for (const hours of [0, 721, 1.5, '24', undefined]) {
      expect(fields([rule({ ...run, frequency: { mode: 'once_in_hours', hours } })]), String(hours)).toEqual(['automation_rules[0].frequency.hours']);
    }
    expect(fields([rule({ ...run, frequency: { mode: 'weekly' } })])).toEqual(['automation_rules[0].frequency.mode']);
    expect(fields([rule({ ...run, frequency: { mode: 'once_per_contact', hours: 3 } })])).toEqual(['automation_rules[0].frequency']);
    // Only a rule that starts an automation after a call has a contact and a turn.
    expect(fields([campaignRule({ frequency: { mode: 'once_per_contact' } })])).toEqual(['automation_rules[0].frequency']);
    const wa = { action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} } };
    expect(fields([rule({ ...wa, frequency: { mode: 'once_per_contact' } })])).toEqual(['automation_rules[0].frequency']);
  });

  it('a detail with no value may be left out, on a rule that starts an automation only (MV165)', () => {
    const run = { kind: 'run_automation', automation_id: 'a', variables: {} };
    expect(issues([rule({ action: { ...run, missing_values: 'leave_out' } })])).toEqual([]);
    expect(fields([rule({ action: { ...run, missing_values: 'skip' } })])).toEqual(['automation_rules[0].action.missing_values']);
    expect(fields([rule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {}, missing_values: 'leave_out' } })]))
      .toEqual(['automation_rules[0].action']);
  });

  it('an automation\'s name is optional text, at most 200 characters, on a rule that starts one only (MV174)', () => {
    const run = { kind: 'run_automation', automation_id: 'a', variables: {} };
    expect(issues([rule({ action: run })])).toEqual([]);
    expect(issues([rule({ action: { ...run, automation_name: 'x'.repeat(AGENCY_AUTOMATION_LIMITS.automation_name_chars) } })])).toEqual([]);
    for (const automation_name of ['x'.repeat(AGENCY_AUTOMATION_LIMITS.automation_name_chars + 1), 7, null, { a: 1 }]) {
      expect(fields([rule({ action: { ...run, automation_name } })])).toEqual(['automation_rules[0].action.automation_name']);
    }
    expect(fields([rule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {}, automation_name: 'x' } })]))
      .toEqual(['automation_rules[0].action']);
  });

  it('too many variables', () => {
    const variables = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`v${i}`, { source: 'literal', value: 'x' }]));
    expect(fields([rule({ action: { kind: 'run_automation', automation_id: 'a', variables } })])).toEqual(['automation_rules[0].action.variables']);
  });

  it('a campaign trigger has no call: no conditions, no WhatsApp message, no call facts, no contact fields (MV26, MV27)', () => {
    expect(fields([campaignRule({ conditions: [{ fact: 'contact_field', field: 'x', op: 'exists' }] })])).toEqual(['automation_rules[0].conditions']);
    expect(issues([campaignRule({ conditions: [] })])).toEqual([]);
    expect(fields([campaignRule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} } })]))
      .toEqual(['automation_rules[0].action.kind']);
    expect(fields([campaignRule({ action: { kind: 'run_automation', automation_id: 'a', variables: { n: { source: 'fact', fact: 'customer_number' } } } })]))
      .toEqual(['automation_rules[0].action.variables.n.fact']);
    expect(fields([campaignRule({ action: { kind: 'run_automation', automation_id: 'a', variables: { n: { source: 'contact_field', field: 'name' } } } })]))
      .toEqual(['automation_rules[0].action.variables.n']);
    expect(issues([campaignRule({ action: { kind: 'run_automation', automation_id: 'a', variables: { c: { source: 'fact', fact: 'campaign_name' }, t: { source: 'fact', fact: 'transition' } } } })])).toEqual([]);
  });

  it('the pause reason is a pause\'s: taken on campaign.paused, refused on every other trigger, keyed on its fact (MV132)', () => {
    const why = { action: { kind: 'run_automation', automation_id: 'a', variables: { why: { source: 'fact', fact: 'pause_reason' } } } };
    expect(issues([rule({ ...why, trigger: { kind: 'campaign.paused' } })])).toEqual([]);
    for (const trigger of [{ kind: 'campaign.stopped' }, { kind: 'campaign.completed' }, { kind: 'call.dispositioned', codes: ['will_pay'] }, { kind: 'call.unanswered', outcomes: ['no_answer'] }]) {
      const found = issues([rule({ ...why, trigger })]);
      expect(found.map((i) => i.field), trigger.kind).toEqual(['automation_rules[0].action.variables.why.fact']);
      expect(found[0]!.message, trigger.kind).toContain('campaign.paused');
    }
  });

  it('a template parameter\'s variable key is a variable name: header.<key> and button.<index>.<key> (MV67)', () => {
    const wa = (variables: Record<string, unknown>) => rule({ action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables } });
    const lit = { source: 'literal', value: 'x' };
    expect(issues([wa({ '1': lit, customer_name: lit, 'header.name': lit, 'button.0.code': lit, 'header.1': lit })])).toEqual([]);
    for (const bad of ['header.', '.name', 'a.b.c.d', 'header name', 'header..x', 'button.0.code!', 'x'.repeat(65)]) {
      expect(fields([wa({ [bad]: lit })]), bad).toEqual([`automation_rules[0].action.variables.${bad}`]);
    }
    expect(issues([wa({ ['x'.repeat(64)]: lit })])).toEqual([]);
  });

  it('an automation\'s value names are plain where the stored rules are known: a new dotted name refused, a stored one kept (MV142 amended)', () => {
    const run = (variables: Record<string, unknown>, id = 'r1') => campaignRule({ id, action: { kind: 'run_automation', automation_id: 'a', variables } });
    const lit = { source: 'literal', value: 'x' };
    const NAME = 'Use only letters, numbers and _ in the name, up to 64 characters.';
    const stored = (rules: unknown[], base: Record<string, unknown> = CAMPAIGN_CONFIG_COLUMN_DEFAULTS) =>
      validateStored({ automation_rules: rules }, base);
    // The shape alone takes a dotted name on any action: phase 2 stored such names (VARIABLE_NAME_RE).
    expect(issues([run({ 'header.name': lit })])).toEqual([]);
    // A create: nothing stored, so every dotted name is new and refused, in the console's words.
    expect(stored([run({ customer_name: lit, A_1: lit, ['x'.repeat(64)]: lit })])).toEqual([]);
    for (const dotted of ['header.name', 'button.0.code', 'a.b']) {
      expect(stored([run({ [dotted]: lit })]), dotted).toEqual([{ field: `automation_rules[0].action.variables.${dotted}`, message: NAME }]);
    }
    // A PATCH that keeps the stored rule's dotted name: kept as it is, untouched or with its source changed.
    const before = [run({ 'header.name': lit })];
    expect(stored([run({ 'header.name': { source: 'literal', value: 'changed' } })], { ...CAMPAIGN_CONFIG_COLUMN_DEFAULTS, automation_rules: before })).toEqual([]);
    // A new dotted name on that rule, or the stored name moved to another rule: refused.
    expect(stored([run({ 'header.name': lit, 'header.other': lit })], { ...CAMPAIGN_CONFIG_COLUMN_DEFAULTS, automation_rules: before }))
      .toEqual([{ field: 'automation_rules[0].action.variables.header.other', message: NAME }]);
    expect(stored([run({ 'header.name': lit }, 'r2')], { ...CAMPAIGN_CONFIG_COLUMN_DEFAULTS, automation_rules: before }))
      .toEqual([{ field: 'automation_rules[0].action.variables.header.name', message: NAME }]);
    // A template's replace keeps its current version's names (`kept_automation_rules`).
    expect(stored([run({ 'header.name': lit })], { ...CAMPAIGN_CONFIG_COLUMN_DEFAULTS, kept_automation_rules: before })).toEqual([]);
    // The public layer holds no stored rules: it leaves the names to the internal handler.
    expect(validatePublic({ automation_rules: [run({ 'header.name': lit })] })).toEqual([]);
    // A name the shared rule refuses is refused by the shape, on any action.
    expect(fields([run({ 'first name': lit })])).toEqual(['automation_rules[0].action.variables.first name']);
  });

  it('the outcome\'s own facts on a call.dispositioned rule only: an unanswered call has no notes, call-back or promise (MV65)', () => {
    const unanswered = (fact: string) => rule({
      trigger: { kind: 'call.unanswered', outcomes: ['busy'] },
      action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'fact', fact } } },
    });
    for (const fact of ['notes', 'callback_at', 'promise_date', 'promise_amount']) {
      expect(fields([unanswered(fact)]), fact).toEqual(['automation_rules[0].action.variables.v.fact']);
      expect(issues([rule({ action: { kind: 'run_automation', automation_id: 'a', variables: { v: { source: 'fact', fact } } } })]), fact).toEqual([]);
    }
    for (const fact of ['disposition_label', 'ended_at', 'agent_name', 'talk_seconds']) expect(issues([unanswered(fact)]), fact).toEqual([]);
    expect(issues([unanswered('notes')])[0]!.message).toContain('an unanswered call has none');
  });

  it('the list: at most 20, each id once, a list at all', () => {
    expect(issues(Array.from({ length: 20 }, (_, i) => rule({ id: `r${i}` })))).toEqual([]);
    expect(fields(Array.from({ length: 21 }, (_, i) => rule({ id: `r${i}` })))).toEqual(['automation_rules']);
    expect(issues([rule(), rule({ id: 'r2' }), rule()])).toEqual([
      { field: 'automation_rules[2].id', message: "'r1' is used by another rule: each rule needs its own id" },
    ]);
    for (const bad of [{}, 'rules', null, 3]) expect(fields(bad), JSON.stringify(bad)).toEqual(['automation_rules']);
  });
});

describe('validateAutomationRules: the codes against the outcome list (MV24, MV29)', () => {
  it('a create: the rules against the catalog sent (no_disposition always taken)', () => {
    const body = { disposition_catalog: CATALOG, automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'no_disposition'] } })] };
    expect(validateStored(body, CAMPAIGN_CONFIG_COLUMN_DEFAULTS)).toEqual([]);
    const missing = { disposition_catalog: CATALOG, automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['paid', 'lost'] } })] };
    expect(validateStored(missing, CAMPAIGN_CONFIG_COLUMN_DEFAULTS)).toEqual([{
      field: 'automation_rules[0].trigger.codes',
      message: "'paid', 'lost' are not in this campaign's outcome list. Automation rule 'r1' can fire only on its outcomes (or no_disposition).",
    }]);
    // A create that sends no catalog stores [] (the internal create's column default): every code is missing.
    expect(validateStored({ automation_rules: [rule()] }, CAMPAIGN_CONFIG_COLUMN_DEFAULTS).map((i) => i.field)).toEqual(['automation_rules[0].trigger.codes']);
  });

  it('a PATCH of the catalog alone that takes away a code a rule fires on is refused, keyed on the rule', () => {
    const stored = { disposition_catalog: CATALOG, automation_rules: [rule(), rule({ id: 'r2', enabled: false, trigger: { kind: 'call.dispositioned', codes: ['refused'] } })] };
    expect(validateStored({ disposition_catalog: [CATALOG[1]] }, stored)).toEqual([{
      field: 'automation_rules[0].trigger.codes',
      message: "The outcome list no longer has 'will_pay', which automation rule 'r1' fires on. Remove the rule or change its outcomes first: on Purpose & buttons, a WhatsApp message is removed from its button, and other rules are listed under the buttons (with automations on for the account).",
    }]);
    expect(validateStored({ disposition_catalog: [CATALOG[0]] }, stored).map((i) => i.field)).toEqual(['automation_rules[1].trigger.codes']);
    // A named rule is named, its id beside the name (MV29).
    const named = { ...stored, automation_rules: [rule({ name: '  Thank payers ' })] };
    expect(validateStored({ disposition_catalog: [CATALOG[1]] }, named)[0]!.message).toMatch(/^The outcome list no longer has 'will_pay', which automation rule “Thank payers” \(r1\) fires on\./);
    expect(validateStored({ disposition_catalog: [...CATALOG, { code: 'paid', label: 'Paid' }] }, stored)).toEqual([]);
  });

  it('a PATCH of the rules alone is judged against the stored catalog', () => {
    const stored = { disposition_catalog: CATALOG, automation_rules: [] };
    expect(validateStored({ automation_rules: [rule()] }, stored)).toEqual([]);
    expect(validateStored({ automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['gone'] } })] }, stored)).toHaveLength(1);
  });

  it('a shape refusal comes first and alone', () => {
    expect(validateStored({ disposition_catalog: CATALOG, automation_rules: [rule({ id: 'Bad', trigger: { kind: 'call.dispositioned', codes: ['gone'] } })] }, {})
      .map((i) => i.field)).toEqual(['automation_rules[0].id']);
  });

  it('the public layer holds no stored campaign: the codes only when the body carries both', () => {
    expect(validatePublic({ automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['gone'] } })] })).toEqual([]);
    expect(validatePublic({ automation_rules: [rule({ call_types: ['inbound'] })] }).map((i) => i.field)).toEqual(['automation_rules[0].call_types[0]']);
    expect(validatePublic({ disposition_catalog: CATALOG, automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['gone'] } })] })
      .map((i) => i.field)).toEqual(['automation_rules[0].trigger.codes']);
  });

  it('neither field in the body: nothing to judge', () => {
    expect(validateStored({ name: 'x' }, { disposition_catalog: [], automation_rules: [rule()] })).toEqual([]);
  });
});
