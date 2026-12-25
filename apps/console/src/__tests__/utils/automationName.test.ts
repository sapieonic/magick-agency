import { describe, expect, it } from 'vitest';
import type { AgencyAutomationRule, AgencyAutomationRunAction } from '@magick-agency/contracts/agency';
import { AGENCY_AUTOMATION_LIMITS } from '@magick-agency/contracts/agency';
import { automationNameOf, sentAutomationName, withAutomationId, withAutomationNames } from '../../utils/integrations/automationName';
import { automationAction, ruleSummary, withAutomation } from '../../utils/integrations/automationRuleForm';

/** The automation's name beside its id on a rule (docs/integrations.md MV181). */

const LIMIT = AGENCY_AUTOMATION_LIMITS.automation_name_chars;
const ACTION: AgencyAutomationRunAction = { kind: 'run_automation', automation_id: 'auto_1', automation_name: 'Thank payers', variables: {} };
const RULE: AgencyAutomationRule = {
  id: 'r-1', name: 'Thank', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' }, action: ACTION, frequency: { mode: 'every_call' },
};
const { automation_name: _none, ...NAMELESS } = ACTION;
void _none;

describe('the name a save sends', () => {
  it('is trimmed and cut to the limit, never within one character, and left out when empty', () => {
    expect(sentAutomationName('  Dues  ')).toBe('Dues');
    expect(sentAutomationName('x'.repeat(LIMIT + 1))).toBe('x'.repeat(LIMIT));
    expect(sentAutomationName(`${'x'.repeat(LIMIT - 1)}🙏`)).toBe('x'.repeat(LIMIT - 1));
    for (const empty of ['', '   ', null, undefined]) expect(sentAutomationName(empty)).toBeUndefined();
  });

  it('is the picked automation’s, never the last one’s; none when the new one has none', () => {
    const picked = (name: string) => automationAction(withAutomation(RULE, { id: 'auto_2', name, variable_keys: [] }));
    expect(picked('Dues flow')).toEqual({ ...ACTION, automation_id: 'auto_2', automation_name: 'Dues flow' });
    expect(picked(' ')).toEqual({ ...NAMELESS, automation_id: 'auto_2' });
    expect(withAutomationId(ACTION, '')).toEqual({ ...NAMELESS, automation_id: '' });
  });

  it('is the list’s where it names the automation, else what the rule kept; nothing else of a rule changes', () => {
    const other: AgencyAutomationRule = { ...RULE, id: 'r-2', action: { ...NAMELESS, automation_id: 'auto_gone' } };
    const listed = (id: string) => (id === 'auto_1' ? 'Thank payers, new' : null);
    expect(withAutomationNames([RULE, other], listed)).toEqual([{ ...RULE, action: { ...ACTION, automation_name: 'Thank payers, new' } }, other]);
    expect(withAutomationNames([RULE], () => null)).toEqual([RULE]);
  });
});

describe('what an automation is called', () => {
  it('by the list read, else by the name the rule keeps, else not at all: never its id', () => {
    expect(automationNameOf(ACTION, () => 'Listed')).toBe('Listed');
    expect(automationNameOf(ACTION, () => null)).toBe('Thank payers');
    expect(automationNameOf(ACTION)).toBe('Thank payers');
    expect(automationNameOf(NAMELESS)).toBeNull();
    expect(ruleSummary(RULE)).toBe('Then starts the MagickVoice automation ‘Thank payers’.');
  });
});
