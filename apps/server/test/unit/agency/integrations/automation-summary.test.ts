import { describe, expect, it } from 'vitest';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import {
  AUTOMATION_GONE,
  automationLines,
  checkRule,
  forwardsAll,
  messageNames,
  summarizeAutomation,
  waitWords,
} from '../../../../src/agency/integrations/automation-summary.js';
import {
  fakeAutomation,
  fakeAutomationStep as step,
  fakeDescribedAutomation as described,
} from '../../../../src/agency/integrations/fake-integration-transport.js';
import {
  INTEGRATION_AUTOMATION_PROBLEM_CODES,
  type IntegrationAutomation,
  type IntegrationAutomationProblem,
} from '../../../../src/agency/integrations/integration-transport.js';

/** What an automation does, whether it can run, and what it needs, in words (docs/integrations.md MV166–MV168). */

const texts = (steps: IntegrationAutomation['steps']) => automationLines(steps ?? []).map((l) => `${'  '.repeat(l.depth)}${l.text}`);
/** The described automation (WhatsApp, a wait, an email) with these problems. */
const withProblems = (...problems: IntegrationAutomationProblem[]) => summarizeAutomation(described({ ready: false, problems })).problems;

describe('what it does (MV167)', () => {
  it('a fully described automation, whole: its state, a line per step, its details', () => {
    expect(summarizeAutomation(described())).toEqual({
      state: 'ready',
      lines: [
        { text: 'Sends WhatsApp from Sales phone, +919000000099', depth: 0 },
        { text: 'Waits 2 days', depth: 0 },
        { text: 'Sends email “Policy details” from hello@example.com', depth: 0 },
      ],
      problems: [],
      messages: [{ step: 0, name: 'the WhatsApp message from Sales phone' }, { step: 2, name: 'the email “Policy details”' }],
      inputs: [
        { name: 'customer_number', label: 'Customer’s number', fill: 'auto', fact: 'customer_number', steps: [0] },
        { name: 'customer_email', label: 'Customer’s email', fill: 'column', steps: [2] },
        { name: 'policy_number', label: 'policy_number', fill: 'column', steps: [2] },
      ],
    });
  });

  it('a branch: each arm headed once, its steps inside it, and back to the trunk; a second branch heads its own', () => {
    const arm = (id: string, label: string | null) => ({ id, label });
    expect(texts([
      step(0, { kind: 'webhook' }),
      step(1, { kind: 'branch' }),
      step(2, { depth: 1, arm: arm('a', 'Paid') }),
      step(3, { depth: 1, arm: arm('a', 'Paid'), kind: 'wait', wait_seconds: 3 * 3600 }),
      step(4, { depth: 1, arm: arm('b', null) }),
      step(5, { depth: 1, arm: arm('otherwise', 'Otherwise') }),
      step(6, { kind: 'branch' }),
      step(7, { depth: 1, arm: arm('a', 'Paid') }),
      step(8),
    ])).toEqual([
      'Calls a web address',
      'Then, depending on the result:',
      '  If Paid:',
      '    Sends WhatsApp from Sales phone, +919000000099',
      '    Waits 3 hours',
      '  If its condition is met:',
      '    Sends WhatsApp from Sales phone, +919000000099',
      '  Otherwise:',
      '    Sends WhatsApp from Sales phone, +919000000099',
      'Then, depending on the result:',
      '  If Paid:',
      '    Sends WhatsApp from Sales phone, +919000000099',
      'Sends WhatsApp from Sales phone, +919000000099',
    ]);
  });

  it('two branches in a row with one arm of the same id: each heads its own', () => {
    const only = { id: 'arm_1', label: 'Paid' };
    expect(texts([
      step(0, { kind: 'branch' }),
      step(1, { kind: 'wait', wait_seconds: 60, depth: 1, arm: only }),
      step(2, { kind: 'branch' }),
      step(3, { kind: 'wait', wait_seconds: 120, depth: 1, arm: only }),
    ])).toEqual([
      'Then, depending on the result:', '  If Paid:', '    Waits 1 minute',
      'Then, depending on the result:', '  If Paid:', '    Waits 2 minutes',
    ]);
  });

  it('a branch inside an arm: its arms sit inside that arm, and the next arm of the outer one is headed', () => {
    expect(texts([
      step(0, { kind: 'branch' }),
      step(1, { kind: 'branch', depth: 1, arm: { id: 'a', label: 'A' } }),
      step(2, { kind: 'wait', wait_seconds: 60, depth: 2, arm: { id: 'x', label: 'X' } }),
      step(3, { kind: 'wait', wait_seconds: 60, depth: 1, arm: { id: 'otherwise', label: null } }),
    ])).toEqual(['Then, depending on the result:', '  If A:', '    Then, depending on the result:', '      If X:', '        Waits 1 minute', '  Otherwise:', '    Waits 1 minute']);
  });

  it('a conditional step says so; a kind and a channel this build does not know are said plainly', () => {
    expect(texts([
      step(0, { conditional: true }),
      step(1, { kind: 'voice_call' }),
      step(2, { channel: 'carrier_pigeon' }),
      step(3, { channel: 'telegram', connection: { id: 'c', name: 'Bot', address: null, status: 'active' } }),
      step(4, { channel: 'email', connection: null, template: null }),
      step(5, { kind: 'wait', wait_seconds: null }),
    ])).toEqual([
      'Sends WhatsApp from Sales phone, +919000000099 (only if its condition is met)',
      'Does something Agency does not know yet',
      'Sends a message from Sales phone, +919000000099',
      'Sends Telegram from Bot',
      'Sends email from its sender',
      'Waits',
    ]);
  });

  it('both kinds of WhatsApp are WhatsApp, told apart only where one automation uses both', () => {
    expect(texts([step(0, { channel: 'whatsapp' })])[0]).toMatch(/^Sends WhatsApp from/);
    expect(texts([step(0, { channel: 'whatsapp' }), step(1)]).map((t) => t.split(' from')[0])).toEqual(['Sends WhatsApp Business', 'Sends WhatsApp']);
  });

  it.each([[172_800, '2 days'], [86_400, '1 day'], [10_800, '3 hours'], [900, '15 minutes'], [60, '1 minute'], [30, '30 seconds'],
    [5_400, '1 hour 30 minutes'], [90_000, '1 day 1 hour'], [0, null], [null, null], [Number.NaN, null]] as const)('waits %s s: %s', (s, words) => {
    expect(waitWords(s)).toBe(words);
  });

  it('a name from MagickVoice is one line, cut to a length', () => {
    const [line] = texts([step(0, { connection: { id: 'c', name: `A\nB\u2028${'x'.repeat(200)}`, address: null, status: 'active' } })]);
    expect(line).toMatch(/^Sends WhatsApp from A B x+…$/);
    expect(line!.length).toBeLessThan(110);
  });
});

describe('its problems (MV167)', () => {
  const WA = 'Until then the WhatsApp message from Sales phone is not sent. The other messages still go.';
  const MAIL = 'Until then the email “Policy details” is not sent. The other messages still go.';
  const CASES: Record<(typeof INTEGRATION_AUTOMATION_PROBLEM_CODES)[number], Array<[IntegrationAutomationProblem, string, string]>> = {
    connection_inactive: [
      [{ step: 0, code: 'connection_inactive' }, 'Sales phone is logged out. Link it again in MagickVoice.', WA],
      [{ step: 2, code: 'connection_inactive' }, 'Acme mail is not working. Check it in MagickVoice.', MAIL],
    ],
    connection_missing: [[{ step: 0, code: 'connection_missing' }, 'The sender of the WhatsApp message from Sales phone is no longer available. Choose another in MagickVoice.', WA]],
    template_missing: [[{ step: 2, code: 'template_missing' }, 'The template “Policy details” was not found in MagickVoice.', MAIL]],
    template_not_approved: [[{ step: 2, code: 'template_not_approved' }, 'The template “Policy details” is not approved yet.', MAIL]],
    capability_disabled: [
      [{ step: 0, code: 'capability_disabled' }, 'WhatsApp is not switched on for this MagickVoice account.', WA],
      [{ step: 2, code: 'capability_disabled' }, 'Email is not switched on for this MagickVoice account.', MAIL],
    ],
    unfilled_blank: [[{ step: 2, code: 'unfilled_blank', blank: 'policy_no' },
      'The template “Policy details” has a blank, policy_no, with no value. Fix the step in MagickVoice.', MAIL]],
  };
  it.each(INTEGRATION_AUTOMATION_PROBLEM_CODES.flatMap((code) => CASES[code].map((c) => [code, ...c] as const)))('%s: %o', (_code, problem, text, effect) => {
    expect(withProblems(problem)).toEqual([{ text, effect }]);
  });

  it('a code or a step this build cannot place gets the general words, and never "ready"', () => {
    expect(withProblems({ step: 2, code: 'quota_hold' })).toEqual([{ text: 'The email “Policy details” has a problem. Check it in MagickVoice.', effect: MAIL }]);
    expect(withProblems({ step: 8, code: 'quota_hold' })).toEqual([{ text: 'One of its steps has a problem. Check it in MagickVoice.', effect: '' }]);
    // A problem beside ready: true, and not ready with none named: both need attention.
    expect(summarizeAutomation(described({ ready: true, problems: [{ step: 0, code: 'x' }] })).state).toBe('needs_attention');
    expect(summarizeAutomation(described({ ready: false, problems: [] }))).toMatchObject({
      state: 'needs_attention', problems: [{ text: 'This automation has a problem. Check it in MagickVoice.' }],
    });
  });

  it('names missing: "its sender", "the template of the email"', () => {
    const steps = [step(0, { connection: null }), step(1, { channel: 'email', template: null, connection: null })];
    const s = summarizeAutomation(described({ steps, ready: false, problems: [{ step: 0, code: 'connection_inactive' }, { step: 1, code: 'template_missing' }] }));
    expect(s.problems.map((p) => p.text)).toEqual(['Its sender is logged out. Link it again in MagickVoice.', 'The template of the email was not found in MagickVoice.']);
  });

  it('the effect: nothing else affected with one message; never "the others still go" when they are stopped too', () => {
    expect(summarizeAutomation(described({ steps: [step(0)], ready: false, problems: [{ step: 0, code: 'connection_inactive' }] })).problems[0]!.effect)
      .toBe('Until then the WhatsApp message from Sales phone is not sent. Nothing else is affected.');
    expect(withProblems({ step: 0, code: 'connection_inactive' }, { step: 2, code: 'template_missing' }).map((p) => p.effect))
      .toEqual(['Until then the WhatsApp message from Sales phone is not sent.', 'Until then the email “Policy details” is not sent.']);
  });
});

describe('how a message is named: never by a step\'s number (MV167)', () => {
  const from = (name: string) => ({ connection: { id: name, name, address: null, status: 'active' as const } });
  const by = (name: string) => ({ template: { name, status: 'active' } });
  const mail = (i: number, sender: string, template: string | null) => step(i, { channel: 'email', ...from(sender), ...(template === null ? { template: null } : by(template)) });
  const names = (...steps: ReturnType<typeof step>[]) => messageNames(steps).map((m) => m.name);

  it('an email by its template, a WhatsApp message by its sender, each by its own step; a wait, a branch and a web address are none', () => {
    expect(messageNames([
      step(0, from('Sales phone')), step(1, { kind: 'wait' }), step(2, { kind: 'webhook' }), step(3, { kind: 'branch' }), mail(4, 'Acme mail', 'payment_promise'),
    ])).toEqual([{ step: 0, name: 'the WhatsApp message from Sales phone' }, { step: 4, name: 'the email “payment_promise”' }]);
  });

  it('two that would be named alike: sender and template together, else first and second', () => {
    // Another sender, another template.
    expect(names(step(0, from('Sales phone')), step(1, from('Dues phone')))).toEqual(['the WhatsApp message from Sales phone', 'the WhatsApp message from Dues phone']);
    // One template from two senders.
    expect(names(mail(0, 'Acme mail', 'reminder'), mail(1, 'Dues mail', 'reminder'))).toEqual(['the email “reminder” from Acme mail', 'the email “reminder” from Dues mail']);
    // One sender, two templates.
    expect(names(step(0, { ...from('Sales phone'), ...by('offer') }), step(1, { ...from('Sales phone'), ...by('thanks') })))
      .toEqual(['the WhatsApp message “offer” from Sales phone', 'the WhatsApp message “thanks” from Sales phone']);
    // All the same; the third is told apart by its sender alone.
    expect(names(step(0, from('Sales phone')), step(1, { kind: 'wait' }), step(2, from('Sales phone')), step(3, from('Dues phone'))))
      .toEqual(['the first WhatsApp message', 'the second WhatsApp message', 'the WhatsApp message from Dues phone']);
    expect(names(mail(0, 'Acme mail', 'reminder'), mail(1, 'Acme mail', 'reminder'))).toEqual(['the first email', 'the second email']);
  });

  it('nothing to name it: the kind alone, or its place among its kind; twelve alike are twelve names', () => {
    expect(names(step(0, { connection: null }), mail(1, 'Acme mail', null))).toEqual(['the WhatsApp message', 'the email from Acme mail']);
    expect(names(step(0, { connection: null }), step(1, from('Sales phone')))).toEqual(['the first WhatsApp message', 'the WhatsApp message from Sales phone']);
    const many = names(...Array.from({ length: 12 }, (_, i) => step(i, from('Sales phone'))));
    expect(new Set(many).size).toBe(12);
    expect(many.slice(9)).toEqual(['the tenth WhatsApp message', 'the 11th WhatsApp message', 'the 12th WhatsApp message']);
  });

  it('every problem on every step: no words carry a step\'s number', () => {
    const steps = [step(0, from('Sales phone')), step(1, { kind: 'wait' }), step(2, { kind: 'webhook' }), step(3, { kind: 'branch' }),
      step(4, { depth: 1, arm: { id: 'a', label: 'Paid' }, ...from('Sales phone') }), mail(5, 'Acme mail', null), step(6, { kind: 'later' })];
    for (const code of [...INTEGRATION_AUTOMATION_PROBLEM_CODES, 'quota_hold']) {
      const { problems } = summarizeAutomation(described({ steps, ready: false, problems: [0, 1, 2, 3, 4, 5, 6, 9].map((n) => ({ step: n, code, blank: 'policy_no' })) }));
      for (const p of problems) expect(`${p.text} ${p.effect}`, code).not.toMatch(/step \d|\bstep of|\d/i);
    }
    const said = (n: number) => withStepProblem(steps, n);
    expect([1, 2, 3, 6].map(said)).toEqual(['A step that waits', 'A step that calls a web address', 'A step that chooses what happens next', 'One of its steps']
      .map((w) => ({ text: `${w} has a problem. Check it in MagickVoice.`, effect: '' })));
  });
});

/** The one problem an unknown code gives on step `n` of `steps`. */
const withStepProblem = (steps: ReturnType<typeof step>[], n: number) =>
  summarizeAutomation(described({ steps, ready: false, problems: [{ step: n, code: 'quota_hold' }] })).problems[0];

describe('its state (MV167)', () => {
  it('an older MagickVoice, which says nothing: not_described, no details, never ready', () => {
    expect(summarizeAutomation(fakeAutomation())).toEqual({ state: 'not_described', lines: [], problems: [], messages: [], inputs: null });
    // Steps, but nothing on whether it can run.
    expect(summarizeAutomation(described({ ready: undefined })).state).toBe('not_described');
  });
  it('ready, with a list of problems that cannot be read: not_checked, never ready; an absent or an empty list is ready', () => {
    const s = summarizeAutomation(described({ ready: true, problems: null }));
    expect(s).toMatchObject({ state: 'not_checked', problems: [] });
    expect(s.lines).not.toEqual([]);
    expect(summarizeAutomation(described({ ready: true, problems: undefined })).state).toBe('ready');
    expect(summarizeAutomation(described({ ready: true, problems: [] })).state).toBe('ready');
    expect(summarizeAutomation(described({ ready: false, problems: null }))).toMatchObject({
      state: 'needs_attention', problems: [{ text: 'This automation has a problem. Check it in MagickVoice.' }],
    });
    expect(summarizeAutomation(described({ status: 'paused', ready: true, problems: null })).state).toBe('paused');
  });

  it('MagickVoice could not check just now: not_checked, its steps still said', () => {
    const s = summarizeAutomation(described({ ready: null, problems: null }));
    expect(s.state).toBe('not_checked');
    expect(s.lines).toHaveLength(3);
  });
  it('paused or a draft: paused, whatever else it says', () => {
    for (const a of [described({ status: 'paused' }), described({ status: 'draft', ready: false }), fakeAutomation({ status: 'paused' })]) {
      expect(summarizeAutomation(a).state).toBe('paused');
    }
  });
});

describe('its details (MV166)', () => {
  it('a standard detail Agency has a fact for is filled by itself; the rest from a column, a custom one under MagickVoice\'s label', () => {
    const inputs = summarizeAutomation(described({ inputs: [
      { name: 'outcome', label: 'x', steps: [0] }, { name: 'customer_name', label: 'x', steps: [0] },
      { name: 'policy_no', label: 'Policy number', steps: [2] }, { name: 'bad name', label: 'x', steps: [2] },
    ] })).inputs;
    expect(inputs).toEqual([
      { name: 'outcome', label: 'Outcome', fill: 'auto', fact: 'disposition_label', steps: [0] },
      { name: 'customer_name', label: 'Customer’s name', fill: 'column', steps: [0] },
      { name: 'policy_no', label: 'Policy number', fill: 'column', steps: [2] },
    ]);
  });
});

describe('a campaign\'s rule checked (MV168)', () => {
  const rule = (variables: Record<string, unknown>, trigger = 'call.finished') => ({
    id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: trigger },
    action: { kind: 'run_automation', automation_id: 'a1', variables },
  }) as unknown as AgencyAutomationRule & { action: { kind: 'run_automation' } };
  const FULL = {
    customer_number: { source: 'fact', fact: 'customer_number' }, customer_email: { source: 'contact_field', field: 'email' },
    policy_number: { source: 'contact_field', field: 'policy' },
  };
  const reading = (a: IntegrationAutomation) => ({ kind: 'read' as const, name: a.name, summary: summarizeAutomation(a), forwardsAll: forwardsAll(a) });

  it('no difference: the automation\'s own state and name', () => {
    expect(checkRule(rule(FULL), reading(described()))).toEqual({
      rule_id: 'r1', automation_id: 'a1', automation_name: 'After a call', state: 'ready', problems: [],
    });
  });

  it('a detail it now also needs, and one it no longer uses: needs attention, in the words', () => {
    const { policy_number: _p, ...less } = FULL;
    expect(checkRule(rule({ ...less, agent_name: { source: 'fact', fact: 'agent_name' } }), reading(described()))).toMatchObject({
      state: 'needs_attention',
      problems: [
        { text: 'This automation now also needs policy_number. Choose its column in the rule, then save.' },
        { text: 'This automation no longer uses Agent’s name. Press “Update the rule” in the rule, then save, to stop sending it.' },
      ],
    });
  });

  it('drift with the senders not checked still needs attention; one switched off stays paused; an older MagickVoice shows none', () => {
    expect(checkRule(rule({}), reading(described({ ready: null }))).state).toBe('needs_attention');
    expect(checkRule(rule({}), reading(described({ status: 'paused' })))).toMatchObject({ state: 'paused', problems: [{}, {}, {}] });
    expect(checkRule(rule({ any: {} }), reading(fakeAutomation()))).toMatchObject({ state: 'not_described', problems: [] });
  });

  it('an unread name is a difference only on an automation made for Agency calls, with a web address or without (MV167)', () => {
    const custom = described({ source: 'custom', steps: [step(0, { kind: 'webhook' })], inputs: [] });
    for (const other of [custom, { ...custom, steps: [step(0)] }]) {
      expect(checkRule(rule({ anything: {} }), reading(other))).toMatchObject({ state: 'ready', problems: [] });
    }
    expect(checkRule(rule({ anything: {} }), reading({ ...custom, source: 'agency_call' })).state).toBe('needs_attention');
  });

  it('gone: needs attention and says so; not askable: not checked, never ready', () => {
    expect(checkRule(rule(FULL), { kind: 'missing' })).toEqual({
      rule_id: 'r1', automation_id: 'a1', automation_name: null, state: 'needs_attention', problems: [AUTOMATION_GONE],
    });
    expect(checkRule(rule(FULL), { kind: 'unknown' })).toMatchObject({ automation_name: null, state: 'not_checked', problems: [] });
  });
});
