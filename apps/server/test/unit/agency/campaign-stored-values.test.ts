import { describe, expect, it } from 'vitest';
import { storedAutomationRules, storedSettingValues } from '../../../src/agency/campaign-stored-values.js';

/**
 * The automations' names as a campaign's rules are stored (docs/integrations.md MV174): which rules
 * keep one, how it is tidied, and what a save that does not send it, or sends an old one, leaves.
 */

const run = (id = 'auto_1', name?: string, more: Record<string, unknown> = {}) =>
  ({ kind: 'run_automation', automation_id: id, ...(name === undefined ? {} : { automation_name: name }), variables: {}, ...more });
const rule = (action: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' }, action, ...over });
/** The stored action's name, or "none" when the key itself is gone. */
const nameOf = (rules: unknown): unknown => {
  const { action } = (rules as Array<{ action: Record<string, unknown> }>)[0]!;
  return 'automation_name' in action ? action['automation_name'] : 'none';
};
const OLD = { trigger: { kind: 'call.dispositioned', codes: ['will_pay'] } };

describe('storedAutomationRules: which rules keep a name (MV174)', () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>, unknown]>([
    ['any finished call', {}, {}, 'Send details'],
    ['how often, on an older trigger', { ...OLD, frequency: { mode: 'every_call' } }, {}, 'Send details'],
    ['leave out, on an older trigger', OLD, { missing_values: 'leave_out' }, 'Send details'],
    ['an older rule', OLD, {}, 'none'],
    ['a campaign that stops', { trigger: { kind: 'campaign.stopped' } }, {}, 'none'],
  ])('%s: %#', (_name, over, more, kept) => {
    const stored = storedAutomationRules([rule(run('auto_1', 'Send details', more), over)]);
    expect(nameOf(stored)).toBe(kept);
    // Only the name is ever taken out.
    const { automation_name: _gone, ...action } = run('auto_1', 'Send details', more) as Record<string, unknown>;
    expect(stored).toMatchObject([rule(action, over)]);
  });

  it('an older rule keeps none it already stored either', () => {
    expect(nameOf(storedAutomationRules([rule(run(), OLD)], [rule(run('auto_1', 'Send details'))]))).toBe('none');
  });
});

describe('the name is one short line of text', () => {
  it.each<[string, string, unknown]>([
    ['trimmed, on one line', '  Send\n\tdetails \u0000 ', 'Send details'],
    ['nothing in it', ' \n ', 'none'],
    ['cut at 80', 'x'.repeat(200), `${'x'.repeat(79)}…`],
    ['never half an emoji, which Postgres refuses', `${'x'.repeat(78)}😀tail`, `${'x'.repeat(78)}…`],
    ['a lone half as sent', 'Send \ud83d details', 'Send details'],
  ])('%s', (_name, sent, stored) => {
    expect(nameOf(storedAutomationRules([rule(run('auto_1', sent))]))).toBe(stored);
  });

  it('a name that is not text is left for the shape check', () => {
    expect(nameOf(storedAutomationRules([rule({ ...run(), automation_name: 7 })]))).toBe(7);
  });
});

describe('a save and the rules it replaces', () => {
  const kept = [rule(run('auto_1', 'Send details'))];
  it.each<[string, Record<string, unknown>, unknown]>([
    ['no name, the same automation: the stored one stays', run('auto_1'), 'Send details'],
    ['a new name, the same automation', run('auto_1', 'Send policy'), 'Send policy'],
    ['another automation with no name: none', run('auto_2'), 'none'],
    ['another automation and its name', run('auto_2', 'Send policy'), 'Send policy'],
    ['another automation under the last one\'s name, from a console that does not know the field: none', run('auto_2', ' Send details'), 'none'],
  ])('%s', (_name, action, name) => {
    expect(nameOf(storedAutomationRules([rule(action)], kept))).toBe(name);
  });

  it('another rule\'s name is never taken: rules are matched by id', () => {
    expect(nameOf(storedAutomationRules([rule(run('auto_1'), { id: 'r2' })], kept))).toBe('none');
  });

  it('a new rule keeps the name it sends', () => {
    expect(nameOf(storedAutomationRules([rule(run('auto_1', 'Send details'), { id: 'r2' })], [rule(run('auto_9'), { id: 'r2' })]))).toBe('Send details');
  });
});

describe('what it does not touch', () => {
  it('a WhatsApp rule, what is not a list, and entries that are not rules; the caller\'s object is never changed', () => {
    const whatsapp = rule({ kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} });
    const odd = [whatsapp, null, 'x', { id: 'r3' }, { id: 'r4', action: null }];
    expect(storedAutomationRules(odd, 'x')).toEqual(odd);
    expect(storedAutomationRules(undefined)).toBeUndefined();
    expect(storedAutomationRules('x')).toBe('x');
    const sent = [rule(run('auto_1', ' Send details '))];
    storedAutomationRules(sent);
    expect(nameOf(sent)).toBe(' Send details ');
  });

  it('storedSettingValues applies it, against the settings replaced; without rules it adds none', () => {
    expect(nameOf(storedSettingValues({ automation_rules: [rule(run())] }, { automation_rules: [rule(run('auto_1', 'Send details'))] }).automation_rules)).toBe('Send details');
    expect(storedSettingValues({ wrapup_seconds: 5 })).toEqual({ wrapup_seconds: 5 });
  });
});
