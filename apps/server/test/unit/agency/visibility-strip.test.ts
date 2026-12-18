// What agents can see (docs/decisions.md AV): every strip. Hidden means NOT SENT, and every key an
// old app build requires (AS18) is still there.
import { describe, expect, it } from 'vitest';
import type { AgencyContextDisplay, AgencyReservedAttempt } from '@magick-agency/contracts/agency';
import { customerFacts } from '../../../src/agency/customer-facts.js';
import { resolveAgentVisibility, type AgentVisibilityPolicy } from '../../../src/agency/visibility/policy.js';
import {
  agentCustomerView,
  agentInboundMatch,
  agentMyContact,
  agentPhone,
  agentPriorAttempts,
  agentReservedAttempt,
  agentSoftphoneContact,
  maskedDigitSearch,
  myContactHeroColumns,
  myContactQColumns,
  type PriorAttemptRow,
} from '../../../src/agency/visibility/strip.js';
import { agentMatchOf, wholeMatchOf } from '../../../src/agency/inbound/inbound-call-wire.js';
import { agentContactFields } from '../../../src/agency/customer-history/assemble.js';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

const policy = (agent_visibility: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): AgentVisibilityPolicy =>
  resolveAgentVisibility({ agent_visibility, phone_display: 'full', record_calls: true, ...extra });

const CONTEXT = { name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42', amount: '12500', alt_mobile: '9811122233', remark: 'Prefers evenings' };
const DISPLAY: AgencyContextDisplay = {
  roles: { name: 'name', place: 'city' },
  facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }, { column: 'amount', label: 'Due', key: 'amount_due' }],
  types: { amount: 'money', alt_mobile: 'phone' },
};

function panel(): AgencyReservedAttempt {
  return {
    attempt_id: 'att', campaign_id: 'camp', campaign_name: 'C', contact_id: 'con',
    phone_e164: '+919876543210', caller_id: '+911', attempt_number: 1,
    context: { ...CONTEXT },
    facts: customerFacts(CONTEXT, DISPLAY),
    prior_attempts: [],
    promise: { date: '2026-12-20', amount: '500.00' } as never,
  };
}

function row(i: number, agent: string | null, patch: Partial<PriorAttemptRow> = {}): PriorAttemptRow {
  return {
    id: `a${i}`, attempt_number: i, outcome: 'connected', disposition_code: 'PTP', auto_disposition_code: null,
    notes: `note ${i}`, ended_at: new Date(Date.UTC(2026, 11, 20 - i)), dialed_at: new Date(Date.UTC(2026, 11, 20 - i)),
    promise_date: '2026-12-25', promise_amount: '100.00', campaign_id: 'camp', campaign_name: 'C',
    webrtc_call_id: `call-${i}`, agent_user_id: agent, agent_name: agent === ME ? 'Me' : agent ? 'Ravi' : null,
    ...patch,
  } as PriorAttemptRow;
}

describe('agentPhone', () => {
  it('sends the number in full or masked by the one phone rule', () => {
    expect(agentPhone('+919876543210', { phone: 'full' })).toBe('+919876543210');
    expect(agentPhone('+919876543210', { phone: 'masked' })).toBe('98••• ••210');
  });
});

describe('agentReservedAttempt (the station panel)', () => {
  it('with the defaults sends the panel as built (today\'s behaviour)', () => {
    const p = panel();
    expect(agentReservedAttempt(p, DISPLAY, policy())).toEqual(p);
  });

  it('masked: the number, a phone column of context and a phone tile in More details, never in full', () => {
    const out = agentReservedAttempt(panel(), DISPLAY, policy({}, { phone_display: 'masked' }));
    expect(out.phone_e164).toBe('98••• ••210');
    expect(out.context['alt_mobile']).toBe('98••• ••233');
    expect(JSON.stringify(out)).not.toContain('9876543210');
    expect(JSON.stringify(out)).not.toContain('9811122233');
    const more = out.facts!.more!.find((t) => t.column === 'alt_mobile')!;
    expect(more).toMatchObject({ raw: '98••• ••233', value: null, type: 'phone' });
  });

  it('card facts only: the name, the place and the facts\' columns; no More details', () => {
    const out = agentReservedAttempt(panel(), DISPLAY, policy({ customer_details: 'card_facts' }));
    expect(Object.keys(out.context).sort()).toEqual(['amount', 'city', 'loan_no', 'name']);
    expect(out.facts!.more).toEqual([]);
    expect(out.facts!.tiles.map((t) => t.column)).toEqual(['loan_no', 'amount']);
    expect(out.facts).toMatchObject({ name: 'Asha Rao', place: 'Pune' });
    expect(JSON.stringify(out)).not.toContain('Prefers evenings');
  });

  it('name only: the name and nothing else, every required key still sent', () => {
    const out = agentReservedAttempt(panel(), DISPLAY, policy({ customer_details: 'name_only' }));
    expect(out.context).toEqual({ name: 'Asha Rao' });
    expect(out.facts).toEqual({ name: 'Asha Rao', tiles: [], more: [] });
    for (const key of ['phone_e164', 'context', 'prior_attempts'] as const) expect(out).toHaveProperty(key);
  });

  it('past outcomes off drops a call-later the agent did not book; their own and an inbound one stay', () => {
    const at = (callback: AgencyReservedAttempt['callback']) => ({ ...panel(), callback });
    const theirs = { due_at: '2026-12-20T10:00:00.000Z', booked_by_me: false, source: 'outcome' as const };
    const promise = { ...theirs, source: 'promise' as const };
    const mine = { ...theirs, booked_by_me: true };
    const inbound = { ...theirs, source: 'inbound' as const };
    const off = policy({ past_outcomes: false });
    expect(agentReservedAttempt(at(theirs), DISPLAY, off)).not.toHaveProperty('callback');
    expect(agentReservedAttempt(at(promise), DISPLAY, off)).not.toHaveProperty('callback');
    expect(agentReservedAttempt(at(mine), DISPLAY, off).callback).toEqual(mine);
    expect(agentReservedAttempt(at(inbound), DISPLAY, off).callback).toEqual(inbound);
    expect(agentReservedAttempt(at(theirs), DISPLAY, policy()).callback).toEqual(theirs);
  });

  it('past outcomes off drops the contact\'s latest promise (it may be another agent\'s)', () => {
    expect(agentReservedAttempt(panel(), DISPLAY, policy({ past_outcomes: false }))).not.toHaveProperty('promise');
    expect(agentReservedAttempt(panel(), DISPLAY, policy())).toHaveProperty('promise');
  });
});

describe('agentPriorAttempts (call history, past outcomes, recordings)', () => {
  const rows = [row(1, OTHER), row(2, ME), row(3, null), row(4, OTHER), row(5, ME)];

  it('off sends none; last 3 the newest three; full every row read', () => {
    expect(agentPriorAttempts(rows, policy({ call_history: 'off' }), ME)).toEqual([]);
    expect(agentPriorAttempts(rows, policy({ call_history: 'last_3' }), ME).map((p) => p.attempt_id)).toEqual(['a1', 'a2', 'a3']);
    expect(agentPriorAttempts(rows, policy(), ME)).toHaveLength(5);
  });

  it('each row says who took it, "by me" for the agent, its id and type', () => {
    const out = agentPriorAttempts(rows, policy(), ME);
    expect(out[0]).toMatchObject({ attempt_id: 'a1', call_type: 'dialler', agent_name: 'Ravi', by_me: false });
    expect(out[1]).toMatchObject({ attempt_id: 'a2', agent_name: 'Me', by_me: true });
    expect(out[2]).toMatchObject({ agent_name: null, by_me: false });
  });

  it('past outcomes off: another agent\'s outcome code, notes and promise go; the agent\'s own stay', () => {
    const out = agentPriorAttempts(rows, policy({ past_outcomes: false }), ME);
    expect(out[0]).toMatchObject({ disposition_code: null, notes: null, outcome: 'connected' });
    expect(out[0]).not.toHaveProperty('promise_date');
    expect(out[1]).toMatchObject({ disposition_code: 'PTP', notes: 'note 2', promise_date: '2026-12-25' });
  });

  it('each earlier call is judged by its OWN campaign\'s setting where the row carries it (a retry parent set differently)', () => {
    const parent = (r: PriorAttemptRow, agent_visibility: Record<string, unknown>, record_calls = true): PriorAttemptRow =>
      ({ ...r, campaign_id: 'parent', campaign_agent_visibility: agent_visibility, campaign_record_calls: record_calls, campaign_phone_display: 'full' });
    const out = agentPriorAttempts(
      [row(1, OTHER), parent(row(2, OTHER), { past_outcomes: false }), parent(row(3, ME), { recordings: 'own' }), parent(row(4, ME), { recordings: 'own' }, false)],
      policy({ recordings: 'own' }), ME,
    );
    expect(out[0]).toMatchObject({ disposition_code: 'PTP', notes: 'note 1' });
    expect(out[1]).toMatchObject({ disposition_code: null, notes: null });
    expect(out[2]!.can_play).toBe(true);
    expect(out[3]!.can_play).toBe(false);
    // The panel's campaign hides others' outcomes; a parent that shows them shows its own calls'.
    const shows = agentPriorAttempts([parent(row(1, OTHER), {})], policy({ past_outcomes: false }), ME);
    expect(shows[0]).toMatchObject({ disposition_code: 'PTP' });
  });

  it('can_play under "all calls": staffed only on the campaigns named, never by default', () => {
    const rows2 = [row(1, OTHER), { ...row(2, OTHER), campaign_id: 'other' }];
    expect(agentPriorAttempts(rows2, policy({ recordings: 'all' }), ME).map((p) => p.can_play)).toEqual([false, false]);
    expect(agentPriorAttempts(rows2, policy({ recordings: 'all' }), ME, { staffedCampaignIds: new Set(['camp']) }).map((p) => p.can_play)).toEqual([true, false]);
  });

  it('with no agent known (a pooled dial) no call is the agent\'s own', () => {
    expect(agentPriorAttempts(rows, policy({ past_outcomes: false }), null).every((p) => p.by_me === false && p.notes === null)).toBe(true);
  });

  it('can_play: off none; own the agent\'s; all every call with a media leg; none where the campaign does not record', () => {
    expect(agentPriorAttempts(rows, policy(), ME).some((p) => p.can_play)).toBe(false);
    expect(agentPriorAttempts(rows, policy({ recordings: 'own' }), ME).map((p) => p.can_play)).toEqual([false, true, false, false, true]);
    expect(agentPriorAttempts(rows, policy({ recordings: 'all' }), ME, { staffedCampaignIds: new Set(['camp']) }).every((p) => p.can_play)).toBe(true);
    expect(agentPriorAttempts([row(1, ME, { webrtc_call_id: null })], policy({ recordings: 'all' }), ME)[0]!.can_play).toBe(false);
    expect(agentPriorAttempts(rows, policy({ recordings: 'all' }, { record_calls: false }), ME).some((p) => p.can_play)).toBe(false);
  });
});

describe('the inbound match, the soft phone\'s contact and My customers', () => {
  it('inbound: context reduced and masked; context and prior_attempts always present', () => {
    const match = { contact_id: 'c', campaign_id: 'camp', campaign_name: 'C', contact_state: 'pending' as const, context: { ...CONTEXT }, context_display: DISPLAY, prior_attempts: [] };
    const out = agentInboundMatch(match, policy({ customer_details: 'name_only' }, { phone_display: 'masked' }));
    expect(out.context).toEqual({ name: 'Asha Rao' });
    expect(out.prior_attempts).toEqual([]);
    expect(agentInboundMatch(match, policy({}, { phone_display: 'masked' })).context['alt_mobile']).toBe('98••• ••233');
  });

  it('soft phone: the contact\'s context reduced; a list row without context untouched', () => {
    const contact = { contact_id: 'c', state: 'pending' as const, claimed: true, context: { ...CONTEXT } };
    expect(agentSoftphoneContact(contact, DISPLAY, policy({ customer_details: 'card_facts' })).context).toEqual({ name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42', amount: '12500' });
    const bare = { contact_id: 'c', state: 'pending' as const, claimed: true };
    expect(agentSoftphoneContact(bare, DISPLAY, policy({ customer_details: 'name_only' }))).toBe(bare);
  });

  it('My customers: the number masked (always sent), the hero cut to the name under name only', () => {
    const r = { phone_e164: '+919876543210', hero: [{ name: 'name', value: 'Asha Rao' }, { name: 'loan_no', value: 'LN-42' }] };
    expect(agentMyContact(r, DISPLAY, policy({}, { phone_display: 'masked' }))).toEqual({ ...r, phone_e164: '98••• ••210' });
    expect(agentMyContact(r, DISPLAY, policy({ customer_details: 'name_only' }))).toEqual({ phone_e164: '+919876543210', hero: [{ name: 'name', value: 'Asha Rao' }] });
    expect(agentMyContact(r, DISPLAY, policy({ customer_details: 'card_facts' }))).toEqual(r);
  });

  it('My customers under "card facts only": the hero keeps the name, the line under it and the card\'s tiles; q searches only those', () => {
    const hero = ['name', 'city', 'loan_no', 'remark', 'alt_mobile'];
    const r = { phone_e164: '+919876543210', hero: hero.map((name) => ({ name, value: String(CONTEXT[name as keyof typeof CONTEXT]) })) };
    const out = agentMyContact(r, DISPLAY, policy({ customer_details: 'card_facts' }), hero);
    expect(out.hero.map((h) => h.name)).toEqual(['name', 'city', 'loan_no']);
    expect(JSON.stringify(out)).not.toContain('Prefers evenings');
    expect(myContactQColumns(hero, DISPLAY, policy({ customer_details: 'card_facts' }))).toEqual(['name', 'city', 'loan_no']);
    // Every hero column is a tile on a card with no chosen facts: nothing is cut.
    const plain: AgencyContextDisplay = { hero: ['loan_no', 'remark'] };
    expect(myContactHeroColumns(['loan_no', 'remark'], plain, policy({ customer_details: 'card_facts' }))).toEqual(['loan_no', 'remark']);
    expect(myContactHeroColumns(hero, DISPLAY, policy())).toBeNull();
  });

  it('My customers\' q: a digit in it is refused only where numbers are masked', () => {
    expect(maskedDigitSearch('LN-42', policy({}, { phone_display: 'masked' }))).toBe(true);
    expect(maskedDigitSearch('９８', policy({}, { phone_display: 'masked' }))).toBe(true);
    expect(maskedDigitSearch('Asha', policy({}, { phone_display: 'masked' }))).toBe(false);
    expect(maskedDigitSearch('LN-42', policy())).toBe(false);
    expect(maskedDigitSearch(undefined, policy({}, { phone_display: 'masked' }))).toBe(false);
  });

  it('agentCustomerView with all and full is the row as it came', () => {
    expect(agentCustomerView(CONTEXT, DISPLAY, null, policy()).context).toEqual(CONTEXT);
  });
});

describe('review fixes (AV3, AV5, AV7, AV14)', () => {
  // A card whose chosen facts carry no declared type: such a tile is `text` (fact-tiles.ts).
  const UNTYPED: AgencyContextDisplay = {
    roles: { name: 'name' },
    facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }, { column: 'alt_mobile', label: 'Alt mobile', key: 'alt_mobile' }],
  };

  it('masks a text tile, a More details tile and a context value that look like a phone number, by one rule', () => {
    const facts = customerFacts(CONTEXT, UNTYPED);
    expect(facts.tiles.find((t) => t.column === 'alt_mobile')!.type).toBe('text');
    const p: AgencyReservedAttempt = { ...panel(), facts };
    const out = agentReservedAttempt(p, UNTYPED, policy({}, { phone_display: 'masked' }));
    expect(out.facts!.tiles.find((t) => t.column === 'alt_mobile')).toMatchObject({ raw: '98••• ••233', value: null });
    expect(JSON.stringify(out)).not.toContain('9811122233');
    // A text tile that is not a number is untouched.
    expect(out.facts!.tiles.find((t) => t.column === 'loan_no')!.raw).toBe('LN-42');
  });

  it('My customers: a hero value that looks like a number is masked; past outcomes off hides another agent\'s latest outcome', () => {
    const r = {
      phone_e164: '+919876543210', hero: [{ name: 'name', value: 'Asha Rao' }, { name: 'alt_mobile', value: '9811122233' }],
      last_disposition: 'PTP', override: { disposition: 'PTP' }, last_by_me: false,
    };
    const masked = agentMyContact(r, UNTYPED, policy({}, { phone_display: 'masked' }));
    expect(masked.hero[1]!.value).toBe('98••• ••233');
    expect(masked.last_disposition).toBe('PTP');
    const hidden = agentMyContact(r, UNTYPED, policy({ past_outcomes: false }));
    expect(hidden).toMatchObject({ last_disposition: null, override: null });
    expect(agentMyContact({ ...r, last_by_me: true }, UNTYPED, policy({ past_outcomes: false }))).toMatchObject({ last_disposition: 'PTP' });
  });

  it('My customers\' q searches only what the agent may see', () => {
    const hero = ['name', 'loan_no', 'alt_mobile'];
    expect(myContactQColumns(hero, DISPLAY, policy())).toBeNull();
    expect(myContactQColumns(hero, DISPLAY, policy({ customer_details: 'name_only' }))).toEqual(['name']);
    expect(myContactQColumns(hero, DISPLAY, policy({}, { phone_display: 'masked' }))).toEqual(['name', 'loan_no']);
  });
});

describe('the inbound match fails closed (AV1)', () => {
  const match = { contact_id: 'c', campaign_id: 'camp', campaign_name: 'C', contact_state: 'pending' as const, context: { ...CONTEXT }, context_display: DISPLAY, prior_attempts: [] };

  it('with no campaign policy read: no context and no history, both keys still sent', () => {
    for (const matchPolicy of [null, undefined]) {
      expect(agentMatchOf({ match, matchPriorRows: [row(1, ME)], matchPolicy }, ME)).toEqual({ ...match, context: {}, prior_attempts: [] });
    }
  });

  it('a supervisor\'s on-behalf answer has the contact whole', () => {
    const whole = wholeMatchOf({ match, matchPriorRows: [row(1, OTHER)] })!;
    expect(whole.context).toEqual(CONTEXT);
    expect(whole.prior_attempts[0]).toMatchObject({ notes: 'note 1', disposition_code: 'PTP' });
  });
});

describe('customer history contact fields (AV2, AV3)', () => {
  const campaign = { id: 'camp', account_id: 'acc', name: 'C', status: 'running', root_id: 'camp', retry_generation: 0, context_display: DISPLAY, disposition_catalog: [] };
  const fields = Object.entries(CONTEXT).map(([column, value]) => ({ column, value }));

  it('card facts only keeps the card\'s columns; a masked campaign masks a phone value; a supervisor gets them as they are', () => {
    const card = agentContactFields(fields, CONTEXT, campaign, policy({ customer_details: 'card_facts' }));
    expect(card.map((f) => f.column).sort()).toEqual(['amount', 'city', 'loan_no', 'name']);
    const masked = agentContactFields(fields, CONTEXT, campaign, policy({}, { phone_display: 'masked' }));
    expect(masked.find((f) => f.column === 'alt_mobile')!.value).toBe('98••• ••233');
    expect(agentContactFields(fields, CONTEXT, campaign, null)).toBe(fields);
  });
});
