import { describe, it, expect } from 'vitest';
import type { OrganisationPhoneNumber } from '@magick-agency/contracts/api/agency/phone-numbers';
import {
  accountDefaults,
  bodyFrom,
  campaignLossSentence,
  defaultsLost,
  draftChanged,
  draftFrom,
  groupNumbers,
} from '../../pages/settings/phone-numbers/numberAccounts';

/** Settings › Phone numbers' rules on the console side (docs/decisions.md AN3–AN11). */

function number(over: Partial<OrganisationPhoneNumber>): OrganisationPhoneNumber {
  return {
    assignment_id: 'as-1', phone_number_id: 'pn-1', phone_number: '+912200000001', label: null, provider_name: 'voicelink',
    telephony_credential_id: null, used_by: 'all', accounts: [], campaigns: [], inbound_route: null, inbound_linked: false, ...over,
  };
}

const SHARED = number({ assignment_id: 'as-s' });
const FOR_A = number({ assignment_id: 'as-a', used_by: 'accounts', accounts: [{ account_id: 'a', account_name: 'A', is_default: true }] });
const FOR_AB = number({
  assignment_id: 'as-ab',
  used_by: 'accounts',
  accounts: [{ account_id: 'a', account_name: 'A', is_default: false }, { account_id: 'b', account_name: 'B', is_default: false }],
});

describe('groupNumbers', () => {
  it('keeps shared and dedicated numbers apart', () => {
    const g = groupNumbers([SHARED, FOR_A, FOR_AB], null);
    expect(g.shared.map((n) => n.assignment_id)).toEqual(['as-s']);
    expect(g.dedicated.map((n) => n.assignment_id)).toEqual(['as-a', 'as-ab']);
  });

  it('for one account: every shared number, and only the dedicated ones that name it', () => {
    const g = groupNumbers([SHARED, FOR_A, FOR_AB], 'b');
    expect(g.shared.map((n) => n.assignment_id)).toEqual(['as-s']);
    expect(g.dedicated.map((n) => n.assignment_id)).toEqual(['as-ab']);
    expect(groupNumbers([SHARED, FOR_A, FOR_AB], 'c').dedicated).toEqual([]);
  });
});

describe('the draft', () => {
  it('reads the number as it is, and changes only on a real change', () => {
    expect(draftFrom(SHARED)).toEqual({ scope: 'all', ticked: {} });
    expect(draftFrom(FOR_A)).toEqual({ scope: 'accounts', ticked: { a: true } });
    expect(draftChanged(FOR_A, { scope: 'accounts', ticked: { a: true } })).toBe(false);
    expect(draftChanged(FOR_A, { scope: 'accounts', ticked: { a: false } })).toBe(true);
    expect(draftChanged(FOR_A, { scope: 'accounts', ticked: { a: true, b: false } })).toBe(true);
    expect(draftChanged(FOR_A, { scope: 'all', ticked: { a: true } })).toBe(true);
    // "All accounts" ignores what was ticked under "Only these accounts".
    expect(draftChanged(SHARED, { scope: 'all', ticked: { a: false } })).toBe(false);
  });

  it('becomes the body: All accounts alone, or the ticked accounts with their defaults, and the route’s choice', () => {
    expect(bodyFrom({ scope: 'all', ticked: { a: true } }, null)).toEqual({ used_by: 'all' });
    expect(bodyFrom({ scope: 'accounts', ticked: { b: false, a: true } }, { action: 'detach' })).toEqual({
      used_by: 'accounts',
      accounts: [{ account_id: 'a', is_default: true }, { account_id: 'b', is_default: false }],
      inbound: { action: 'detach' },
    });
  });

  it('names the accounts whose default the number stops being', () => {
    expect(defaultsLost(FOR_A, { scope: 'all', ticked: {} })).toEqual(['A']);
    expect(defaultsLost(FOR_A, { scope: 'accounts', ticked: { a: false } })).toEqual(['A']);
    expect(defaultsLost(FOR_A, { scope: 'accounts', ticked: { a: true } })).toEqual([]);
  });

  it('knows each account’s default now', () => {
    expect(accountDefaults([SHARED, FOR_A, FOR_AB]).get('a')).toEqual({ assignmentId: 'as-a', phoneNumber: '+912200000001' });
    expect(accountDefaults([SHARED, FOR_A, FOR_AB]).has('b')).toBe(false);
  });
});

describe('campaignLossSentence', () => {
  it('agrees in number', () => {
    expect(campaignLossSentence(2, 'Sales West')).toBe('2 campaigns in Sales West use this number. They will stop dialling from it.');
    expect(campaignLossSentence(1, 'Sales West')).toBe('1 campaign in Sales West uses this number. It will stop dialling from it.');
  });
});
