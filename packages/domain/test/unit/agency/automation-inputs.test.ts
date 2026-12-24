import { describe, expect, it } from 'vitest';
import { AGENCY_AUTOMATION_STANDARD_DETAILS } from '@magick-agency/contracts/agency';
import type { AgencyAutomationSummaryInput } from '@magick-agency/contracts/api/agency/integrations';
import {
  automationInputDrift,
  detailLabel,
  driftProblems,
  frequencyWords,
  standardDetail,
  suggestColumn,
} from '../../../src/automation-inputs';

/** What an automation asks a rule for (docs/integrations.md MV162, MV166-MV168). */

describe('suggestColumn (MV166)', () => {
  it('the column named as the detail or its label, whatever its case and separators', () => {
    expect(suggestColumn('policy_number', 'policy_number', ['Name', 'Policy Number'])).toBe('Policy Number');
    expect(suggestColumn('policy_number', 'policy_number', ['POLICY-NUMBER'])).toBe('POLICY-NUMBER');
    expect(suggestColumn('customer_email', 'Customer’s email', ["customer's email", 'Email'])).toBe("customer's email");
  });

  it('never guesses between two, nor from half a name', () => {
    expect(suggestColumn('policy_number', 'policy_number', ['Policy Number', 'policy_number'])).toBeNull();
    expect(suggestColumn('customer_email', 'Customer’s email', ['Email', 'E-mail ID'])).toBeNull();
    expect(suggestColumn('policy_number', 'policy_number', ['Policy', 'Number', 'Old policy number'])).toBeNull();
    expect(suggestColumn('policy_number', 'policy_number', [])).toBeNull();
  });

  it('the usual names for the customer\'s name and email, and for no other detail', () => {
    expect(suggestColumn('customer_email', 'Customer’s email', ['Phone', 'Email ID'])).toBe('Email ID');
    expect(suggestColumn('customer_name', 'Customer’s name', ['Phone', 'Full Name'])).toBe('Full Name');
    expect(suggestColumn('manager_email', 'manager_email', ['Email'])).toBeNull();
  });

  it('the campaign\'s own name column first, when its list has it', () => {
    expect(suggestColumn('customer_name', 'Customer’s name', ['Name', 'Borrower'], { nameColumn: 'Borrower' })).toBe('Borrower');
    expect(suggestColumn('customer_name', 'Customer’s name', ['Name'], { nameColumn: 'Gone' })).toBe('Name');
  });
});

describe('what a rule sends against what its automation reads (MV167)', () => {
  const number: AgencyAutomationSummaryInput = { name: 'customer_number', label: 'Customer’s number', fill: 'auto', fact: 'customer_number', steps: [0] };
  const policy: AgencyAutomationSummaryInput = { name: 'policy_number', label: 'policy_number', fill: 'column', steps: [2] };
  const notes: AgencyAutomationSummaryInput = { name: 'notes', label: 'Agent’s notes', fill: 'auto', fact: 'notes', steps: [2] };

  it('nothing differs, or the automation does not say', () => {
    expect(automationInputDrift({ variables: { customer_number: 1 }, trigger: 'call.finished' }, [number])).toEqual({ needs: [], unused: [] });
    expect(automationInputDrift({ variables: { x: 1 }, trigger: 'call.finished' }, null)).toEqual({ needs: [], unused: [] });
  });

  it('a detail added or taken out, in words', () => {
    const drift = automationInputDrift({ variables: { customer_number: 1, talk_time: 1 }, trigger: 'call.finished' }, [number, policy]);
    expect(driftProblems(drift)).toEqual([
      { text: 'This automation now also needs policy_number. Choose its column in the rule, then save.', effect: '' },
      { text: `This automation no longer uses ${detailLabel('talk_time')}. Press “Update the rule” in the rule, then save, to stop sending it.`, effect: '' },
    ]);
  });

  it('a detail the trigger never has is not one the rule lacks; a web address may take any name', () => {
    expect(automationInputDrift({ variables: {}, trigger: 'call.unanswered' }, [notes]).needs).toEqual([]);
    expect(automationInputDrift({ variables: {}, trigger: 'call.finished' }, [notes]).needs).toEqual([notes]);
    expect(automationInputDrift({ variables: {}, trigger: 'campaign.paused' }, [number, policy]).needs).toEqual([]);
    expect(automationInputDrift({ variables: { extra: 1 }, trigger: 'call.finished' }, [], { forwardsAll: true }).unused).toEqual([]);
  });
});

it('the standard details: each name once, each fact a call may have (MV166)', () => {
  const names = AGENCY_AUTOMATION_STANDARD_DETAILS.map((d) => d.name);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toHaveLength(14);
  expect(standardDetail('customer_number')?.fact).toBe('customer_number');
  expect(standardDetail('policy_number')).toBeUndefined();
  expect(detailLabel('policy_number')).toBe('policy_number');
});

it('how often in words: a rule that does not say runs on every call (MV162)', () => {
  expect(frequencyWords(undefined)).toBe('Every call');
  expect(frequencyWords({ mode: 'every_call' })).toBe('Every call');
  expect(frequencyWords({ mode: 'once_per_contact' })).toBe('Once per contact in this campaign');
  expect(frequencyWords({ mode: 'once_in_hours', hours: 1 })).toBe('Once in 1 hour per contact');
  expect(frequencyWords({ mode: 'once_in_hours', hours: 24 })).toBe('Once in 24 hours per contact');
});
