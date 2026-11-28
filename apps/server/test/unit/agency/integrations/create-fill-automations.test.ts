import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../src/config/index.js', () => ({ config: { agency: {}, redis: { keyPrefix: '' }, telephony: {} } }));

const { withDroppedRulesNote, withFireableTemplateRules } = await import('../../../../src/agency/campaign-templates/create-fill.js');

/**
 * MV35 at the create (`create-fill.ts`): a body that sends its own outcomes and not the automations
 * keeps only the template's rules its final outcome list can fire, and the note names the rest;
 * rules the body sends are its own, judged by the create's checks as sent.
 */

const rule = (id: string, codes: string[]) => ({
  id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes },
  action: { kind: 'run_automation', automation_id: 'a', variables: {} },
});
const CATALOG = [{ code: 'refused', label: 'Refused' }];

describe('withFireableTemplateRules', () => {
  it('drops the filled-in rules the final outcome list cannot fire, and names them', () => {
    const body = { disposition_catalog: CATALOG, automation_rules: [rule('thanks', ['will_pay']), rule('refusals', ['refused']), rule('lapsed', ['no_disposition'])] };
    const out = withFireableTemplateRules({ disposition_catalog: CATALOG }, body);
    expect(out.dropped).toEqual(['thanks']);
    expect((out.body['automation_rules'] as Array<{ id: string }>).map((r) => r.id)).toEqual(['refusals', 'lapsed']);
    // The body given is not changed.
    expect(body.automation_rules).toHaveLength(3);
  });

  it('leaves rules the caller sent alone (the create judges them as sent)', () => {
    const body = { disposition_catalog: CATALOG, automation_rules: [rule('thanks', ['will_pay'])] };
    expect(withFireableTemplateRules({ automation_rules: body.automation_rules }, body)).toEqual({ body, dropped: [] });
  });

  it('every rule fireable, or none: the same body', () => {
    const body = { disposition_catalog: CATALOG, automation_rules: [rule('refusals', ['refused'])] };
    expect(withFireableTemplateRules({}, body).body).toBe(body);
    const empty = { disposition_catalog: CATALOG, automation_rules: [] };
    expect(withFireableTemplateRules({}, empty).body).toBe(empty);
  });
});

describe('withDroppedRulesNote', () => {
  it('adds the note, or merges the ids into the fill-in\'s own, each once', () => {
    expect(withDroppedRulesNote([], [])).toEqual([]);
    expect(withDroppedRulesNote([{ code: 'recording_not_allowed', section: 'recording' }], ['a'])).toEqual([
      { code: 'recording_not_allowed', section: 'recording' },
      { code: 'automation_codes_missing', section: 'automations', rules: ['a'] },
    ]);
    expect(withDroppedRulesNote([{ code: 'automation_codes_missing', section: 'automations', rules: ['a'] }], ['a', 'b']))
      .toEqual([{ code: 'automation_codes_missing', section: 'automations', rules: ['a', 'b'] }]);
  });
});
