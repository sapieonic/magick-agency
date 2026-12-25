import { describe, expect, it } from 'vitest';
import {
  AGENCY_CAMPAIGN_COLUMN_DEFAULTS,
  AGENCY_NEW_CAMPAIGN_TIMEZONE,
  AGENCY_CAMPAIGN_TEMPLATE_ACCOUNT_ONLY_SECTIONS,
  AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS,
  AGENCY_CAMPAIGN_TEMPLATE_SECTIONS,
  AGENCY_CONTACT_ASSIGNMENT_DEFAULTS,
  AGENCY_DEFAULT_ABANDONMENT_CEILING_PCT,
  AGENCY_DEFAULT_DISPOSITION_CATALOG,
  AGENCY_CALL_TONES_DEFAULT,
  AGENCY_PHONE_DISPLAY_DEFAULT,
  AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS,
  type AgencyCampaignTemplateSectionKey as Key,
  type AgencyCampaignTemplateSections,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import type { AgencyCampaign } from '@magick-agency/contracts/api/agency/agency-campaign';
import {
  accountOnlyPartsIn,
  builtinTemplateSections,
  configOfSections,
  diffSections,
  followedBy,
  normaliseSection,
  resolveTemplateSections,
  sameTemplateValue,
  sectionKeysSet,
  sectionOfPath,
  sectionSent,
  sectionSourcesForCreate,
  sectionsFromCampaign,
  withBuiltinFields,
  type TemplateCapabilities,
} from '../../../src/campaign-templates';

/**
 * Campaign templates' pure rules (docs/campaign-templates.md §5): the built-in settings, the
 * chain (CT2), the account's limits (CT5), a campaign as sections, the differences and a created
 * campaign's sources (CT9).
 */

const BUILTIN = builtinTemplateSections();
const ALL: TemplateCapabilities = { record: true, assignment: true, inbound: true, predictive: true };
const KEYS = [...AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS];
/** The sections an organisation template never holds (CT5, CT15, MV34). */
const ACCOUNT_ONLY: ReadonlySet<Key> = new Set(AGENCY_CAMPAIGN_TEMPLATE_ACCOUNT_ONLY_SECTIONS);

/** A `call.dispositioned` rule on `codes` that runs a MagickVoice automation. */
function rule(id: string, codes: string[]): AgencyAutomationRule {
  return {
    id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.dispositioned', codes },
    action: { kind: 'run_automation', automation_id: `auto_${id}`, variables: {} },
  };
}

/** A value for every section, each differing from built-in in every field. */
const ORG_VALUES: Required<AgencyCampaignTemplateSections> = {
  outcomes: {
    disposition_catalog: [{ code: 'paid', label: 'Paid', is_success: true }],
    outcome_dispositions: {},
  },
  retries: { retry_policy: { no_answer: { delay_minutes: 60, max_attempts: 2 } } },
  hours: { calling_window_start: '10:00:00', calling_window_end: '18:00:00', calling_days: [1, 2, 3], default_timezone: 'Asia/Kolkata' },
  wrapup: { wrapup_seconds: 45, wrapup_auto_return: false, allow_wrapup_redial: true },
  breaks: { break_reasons: [{ code: 'lunch', label: 'Lunch', limit_minutes: 30 }] },
  recording: { record_calls: true, analysis_profile_id: '11111111-1111-4111-8111-111111111111' },
  agent_screen: { agent_script: { opening: 'Hello' }, phone_display: 'masked', call_tones: false, daily_target_calls: 40 },
  safety: { abandonment_ceiling_pct: 2, abandonment_grace_ms: 4000 },
  assignment: {
    assignment_mode: 'strict', on_unstaff: 'keep', callback_owner_grace_minutes: 60, callback_fallback: 'wait',
    allow_agent_retry: true, agent_retry_rounds: 2, agent_retry_cooldown_minutes: 10,
  },
  // `no_agent_action` has one value today (`static_audio`), so it is the built-in one here.
  dialling: {
    dialling_mode: 'predictive', predictive_ceiling: 2.5, predictive_target_abandoned_pct: 1.5,
    predictive_min_agents: 5, no_agent_action: 'static_audio', machine_detection: true,
  },
  inbound: { inbound_sticky_enabled: false },
  numbers: { caller_ids: ['+918000000001'], telephony_provider: 'plivo', telephony_credential_id: '22222222-2222-4222-8222-222222222222' },
  automations: { automation_rules: [rule('org_lapsed', ['no_disposition'])] },
};

/** Another value for every section, differing from both built-in and {@link ORG_VALUES}. */
const ACCOUNT_VALUES: Required<AgencyCampaignTemplateSections> = {
  outcomes: {
    disposition_catalog: [{ code: 'will_pay', label: 'Will pay' }, { code: 'refused', label: 'Refused' }],
    outcome_dispositions: { busy: 'refused' },
  },
  retries: { retry_policy: { busy: { delay_minutes: 15, max_attempts: 1 } } },
  hours: { calling_window_start: '08:00:00', calling_window_end: '21:00:00', calling_days: [1, 2, 3, 4, 5, 6], default_timezone: 'Asia/Dubai' },
  wrapup: { wrapup_seconds: 20, wrapup_auto_return: true, allow_wrapup_redial: false },
  breaks: { break_reasons: [{ code: 'tea', label: 'Tea' }] },
  recording: { record_calls: false, analysis_profile_id: '33333333-3333-4333-8333-333333333333' },
  agent_screen: { agent_script: { steps: [{ text: 'Ask' }] }, phone_display: 'full', call_tones: false, daily_target_calls: 25 },
  safety: { abandonment_ceiling_pct: 2.5, abandonment_grace_ms: 2000 },
  assignment: {
    assignment_mode: 'preferred', on_unstaff: 'return_to_pool', callback_owner_grace_minutes: 15, callback_fallback: 'pool',
    allow_agent_retry: false, agent_retry_rounds: 3, agent_retry_cooldown_minutes: 5,
  },
  dialling: {
    dialling_mode: 'predictive', predictive_ceiling: 1.5, predictive_target_abandoned_pct: 1,
    predictive_min_agents: 20, no_agent_action: 'static_audio', machine_detection: false,
  },
  inbound: { inbound_sticky_enabled: false },
  numbers: { caller_ids: ['+918000000002', '+918000000003'], telephony_provider: 'voicelink', telephony_credential_id: null },
  // Rules that fire whatever the catalog: the automatic close, and an unanswered call.
  automations: {
    automation_rules: [
      rule('acct_lapsed', ['no_disposition']),
      {
        id: 'acct_busy', enabled: false, call_types: ['campaign'], trigger: { kind: 'call.unanswered', outcomes: ['busy'] },
        action: { kind: 'run_automation', automation_id: 'auto_busy', variables: {} },
      },
    ],
  },
};

/** Outcomes whose first entry grants an agent override (CA9: needs contact assignment). */
const OVERRIDE_OUTCOMES = {
  disposition_catalog: [
    { code: 'will_pay', label: 'Will pay', is_success: true, override: { extra_attempts: 1 } },
    { code: 'refused', label: 'Refused' },
  ],
  outcome_dispositions: {},
} as const satisfies AgencyCampaignTemplateSections['outcomes'];

const only = <K extends Key>(values: Required<AgencyCampaignTemplateSections>, ...keys: K[]): AgencyCampaignTemplateSections =>
  Object.fromEntries(keys.map((k) => [k, values[k]])) as AgencyCampaignTemplateSections;

const account = (sections: AgencyCampaignTemplateSections) => ({ scope: 'account' as const, sections });
const organisation = (sections: AgencyCampaignTemplateSections) => ({ scope: 'organisation' as const, sections });

const resolve = (
  chosen: Parameters<typeof resolveTemplateSections>[0]['chosen'],
  basedOn: AgencyCampaignTemplateSections | null = null,
  can: TemplateCapabilities = ALL,
) => resolveTemplateSections({ chosen, basedOn: basedOn ? { sections: basedOn } : null, builtin: BUILTIN, can });

const flatten = (sections: Record<string, object>) => Object.assign({}, ...KEYS.map((k) => sections[k]));

describe('builtinTemplateSections', () => {
  it('is every section with every field, from the contract\'s constants', () => {
    expect(BUILTIN).toEqual({
      outcomes: { disposition_catalog: [...AGENCY_DEFAULT_DISPOSITION_CATALOG], outcome_dispositions: {} },
      retries: { retry_policy: {} },
      hours: {
        calling_window_start: AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_window_start,
        calling_window_end: AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_window_end,
        calling_days: [...AGENCY_CAMPAIGN_COLUMN_DEFAULTS.calling_days],
        default_timezone: AGENCY_NEW_CAMPAIGN_TIMEZONE,
      },
      wrapup: { wrapup_seconds: 30, wrapup_auto_return: true, allow_wrapup_redial: false },
      breaks: { break_reasons: [] },
      recording: { record_calls: false, analysis_profile_id: null },
      agent_screen: {
        agent_script: {}, phone_display: AGENCY_PHONE_DISPLAY_DEFAULT, call_tones: AGENCY_CALL_TONES_DEFAULT, daily_target_calls: null,
      },
      safety: { abandonment_ceiling_pct: AGENCY_DEFAULT_ABANDONMENT_CEILING_PCT, abandonment_grace_ms: 3000 },
      assignment: { ...AGENCY_CONTACT_ASSIGNMENT_DEFAULTS },
      dialling: { ...AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS },
      inbound: { inbound_sticky_enabled: true },
      numbers: { caller_ids: [], telephony_provider: 'voicelink', telephony_credential_id: null },
      automations: { automation_rules: [] },
    });
    for (const key of KEYS) expect(Object.keys(BUILTIN[key])).toEqual([...AGENCY_CAMPAIGN_TEMPLATE_SECTIONS[key]]);
  });

  it('retries is "no rule stored": the retry engine applies its own default per outcome at run time', () => {
    expect(BUILTIN.retries.retry_policy).toEqual({});
  });

  it('is one deeply frozen object, sharing nothing with the contract\'s catalog', () => {
    expect(builtinTemplateSections()).toBe(BUILTIN);
    expect(Object.isFrozen(BUILTIN.outcomes.disposition_catalog[0])).toBe(true);
    expect(Object.isFrozen(BUILTIN.hours.calling_days)).toBe(true);
    expect(BUILTIN.outcomes.disposition_catalog[0]).not.toBe(AGENCY_DEFAULT_DISPOSITION_CATALOG[0]);
  });
});

describe('resolveTemplateSections: the chain (CT2)', () => {
  it('no template: every section built-in, no notes, the config the sections flattened', () => {
    const r = resolve(null);
    expect(r.sections).toEqual(BUILTIN);
    expect(Object.values(r.sources)).toEqual(KEYS.map(() => 'builtin'));
    expect(r.notes).toEqual([]);
    expect(r.config).toEqual(flatten(BUILTIN));
  });

  it.each(KEYS)('an account template alone sets %s for the account, and nothing else', (key) => {
    const r = resolve(account(only(ACCOUNT_VALUES, key)));
    for (const k of KEYS) {
      expect(r.sources[k], k).toBe(k === key ? 'account' : 'builtin');
      expect(r.sections[k], k).toEqual(k === key ? ACCOUNT_VALUES[k] : BUILTIN[k]);
    }
  });

  it.each(KEYS.filter((k) => !ACCOUNT_ONLY.has(k)))('an organisation template alone sets %s for the organisation', (key) => {
    const r = resolve(organisation(only(ORG_VALUES, key)));
    expect(r.sources[key]).toBe('organisation');
    const expected = key === 'recording' ? { ...ORG_VALUES.recording, analysis_profile_id: null } : ORG_VALUES[key];
    expect(r.sections[key]).toEqual(expected);
  });

  it.each(KEYS.filter((k) => !ACCOUNT_ONLY.has(k)))('an account template that leaves %s unset follows its organisation template there', (key) => {
    const r = resolve(account({}), only(ORG_VALUES, key));
    expect(r.sources[key]).toBe('organisation');
    for (const k of KEYS.filter((x) => x !== key)) expect(r.sources[k], k).toBe('builtin');
  });

  it.each(KEYS)('both set %s: the account template wins it, the organisation keeps the rest (sections independent)', (key) => {
    const r = resolve(account(only(ACCOUNT_VALUES, key)), ORG_VALUES);
    expect(r.sources[key]).toBe('account');
    expect(r.sections[key]).toEqual(ACCOUNT_VALUES[key]);
    for (const k of KEYS.filter((x) => x !== key && !ACCOUNT_ONLY.has(x))) expect(r.sources[k], k).toBe('organisation');
    // The organisation template's numbers and automations are never read (CT5, MV34).
    for (const k of ACCOUNT_ONLY) if (k !== key) expect(r.sources[k], k).toBe('builtin');
  });

  it('a section is won whole: a field the winner leaves out is built-in, never the organisation\'s', () => {
    const r = resolve(account({ hours: { calling_window_start: '07:00' } }), ORG_VALUES);
    expect(r.sources.hours).toBe('account');
    expect(r.sections.hours).toEqual({ ...BUILTIN.hours, calling_window_start: '07:00:00' });
  });

  it('an organisation template is never based on another: basedOn is ignored for it', () => {
    const r = resolve(organisation({}), ORG_VALUES);
    expect(Object.values(r.sources)).toEqual(KEYS.map(() => 'builtin'));
  });

  it('the config is the sections flattened', () => {
    const r = resolve(account(ACCOUNT_VALUES), ORG_VALUES);
    expect(r.config).toEqual(flatten(ACCOUNT_VALUES));
  });
});

describe('resolveTemplateSections: the account\'s limits (CT5, CT15)', () => {
  it('an organisation template\'s numbers and summary profile are never read', () => {
    const chosen = resolve(organisation(ORG_VALUES));
    expect(chosen.sources.numbers).toBe('builtin');
    expect(chosen.sections.numbers).toEqual(BUILTIN.numbers);
    expect(chosen.sections.recording).toEqual({ record_calls: true, analysis_profile_id: null });
    const followed = resolve(account({}), ORG_VALUES);
    expect(followed.sections.numbers).toEqual(BUILTIN.numbers);
    expect(followed.sections.recording.analysis_profile_id).toBeNull();
  });

  it('numbers come from an account template only', () => {
    const r = resolve(account(only(ACCOUNT_VALUES, 'numbers')), ORG_VALUES);
    expect(r.sources.numbers).toBe('account');
    expect(r.config.caller_ids).toEqual(ACCOUNT_VALUES.numbers.caller_ids);
  });

  it.each([
    { from: 'account', chosen: account({ recording: { record_calls: true } }), basedOn: null },
    { from: 'organisation', chosen: account({}), basedOn: { recording: { record_calls: true } } },
  ] as const)('record_calls from the $from template is off where the account cannot record, with a note', ({ chosen, basedOn }) => {
    const r = resolve(chosen, basedOn, { ...ALL, record: false });
    expect(r.config.record_calls).toBe(false);
    expect(r.notes).toEqual([{ code: 'recording_not_allowed', section: 'recording' }]);
    expect(resolve(chosen, basedOn).config.record_calls).toBe(true);
    expect(resolve(chosen, basedOn).notes).toEqual([]);
  });

  it('recording off asks nothing of an account that cannot record: no note', () => {
    const r = resolve(account({ recording: { record_calls: false } }), null, { ...ALL, record: false });
    expect(r.notes).toEqual([]);
  });

  it.each([
    { section: 'assignment', can: { ...ALL, assignment: false } },
    { section: 'inbound', can: { ...ALL, inbound: false } },
  ] as const)('$section with its flag off is built-in, with a note, from either level', ({ section, can }) => {
    for (const [chosen, basedOn] of [[account(ACCOUNT_VALUES), null], [account({}), ORG_VALUES]] as const) {
      const r = resolve(chosen, basedOn, can);
      expect(r.sources[section]).toBe('builtin');
      expect(r.sections[section]).toEqual(BUILTIN[section]);
      expect(r.notes).toEqual([{ code: 'section_flag_off', section }]);
    }
    // Nobody set it: built-in anyway, nothing to say.
    expect(resolve(account({}), null, can).notes).toEqual([]);
  });

  it.each([
    { from: 'account', chosen: account({ outcomes: OVERRIDE_OUTCOMES }), basedOn: null, source: 'account' },
    { from: 'organisation', chosen: account({}), basedOn: { outcomes: OVERRIDE_OUTCOMES }, source: 'organisation' },
    { from: 'organisation (chosen)', chosen: organisation({ outcomes: OVERRIDE_OUTCOMES }), basedOn: null, source: 'organisation' },
  ] as const)('outcome overrides from the $from template are left out without contact assignment, with a note', ({ chosen, basedOn, source }) => {
    const r = resolve(chosen, basedOn, { ...ALL, assignment: false });
    expect(r.sources.outcomes).toBe(source);
    expect(r.config.disposition_catalog).toEqual([
      { code: 'will_pay', label: 'Will pay', is_success: true },
      { code: 'refused', label: 'Refused' },
    ]);
    expect(r.notes).toEqual([{ code: 'outcome_overrides_off', section: 'outcomes' }]);
    // With contact assignment the overrides stay, and there is nothing to say.
    const kept = resolve(chosen, basedOn);
    expect(kept.config.disposition_catalog).toEqual(OVERRIDE_OUTCOMES.disposition_catalog);
    expect(kept.notes).toEqual([]);
    // The template's own sections are not changed.
    expect(OVERRIDE_OUTCOMES.disposition_catalog[0]).toHaveProperty('override');
  });

  it('outcomes with no override ask nothing of an account without contact assignment: no note', () => {
    expect(resolve(account({ outcomes: ACCOUNT_VALUES.outcomes }), null, { ...ALL, assignment: false }).notes).toEqual([]);
  });

  it('an organisation template\'s automations are never read (MV34)', () => {
    expect(resolve(organisation(ORG_VALUES)).sections.automations).toEqual(BUILTIN.automations);
    expect(resolve(account({}), ORG_VALUES).sources.automations).toBe('builtin');
  });

  describe('automation rules the filled-in outcomes cannot fire (MV35)', () => {
    const rules = [
      rule('kept_will_pay', ['will_pay']),
      rule('dropped_paid', ['will_pay', 'paid']),
      rule('kept_lapsed', ['no_disposition']),
      { ...rule('dropped_off', ['paid']), enabled: false },
    ];
    const chosen = account({ automations: { automation_rules: rules } });

    it('are left out, with a note naming them, when the outcomes come from another level', () => {
      const r = resolve(account({ automations: { automation_rules: rules }, outcomes: ACCOUNT_VALUES.outcomes }));
      expect(r.config.automation_rules.map((x) => x.id)).toEqual(['kept_will_pay', 'kept_lapsed']);
      expect(r.notes).toEqual([{ code: 'automation_codes_missing', section: 'automations', rules: ['dropped_paid', 'dropped_off'] }]);
      expect(r.sources.automations).toBe('account');
      // The template's own rules are not changed.
      expect(rules).toHaveLength(4);
    });

    it('the organisation\'s outcomes or the built-in list judge them as the campaign would get them', () => {
      // ORG_VALUES' catalog is `paid` alone: a rule naming any other code goes, the rest stay.
      const org = resolve(chosen, only(ORG_VALUES, 'outcomes'));
      expect(org.config.automation_rules.map((x) => x.id)).toEqual(['kept_lapsed', 'dropped_off']);
      expect(org.notes).toEqual([{ code: 'automation_codes_missing', section: 'automations', rules: ['kept_will_pay', 'dropped_paid'] }]);
      // Built-in outcomes have neither code.
      const builtin = resolve(chosen);
      expect(builtin.config.automation_rules.map((x) => x.id)).toEqual(['kept_lapsed']);
      expect(builtin.notes[0]?.rules).toEqual(['kept_will_pay', 'dropped_paid', 'dropped_off']);
    });

    it('every rule fireable: nothing to say', () => {
      const r = resolve(account({ automations: { automation_rules: [rules[0]!, rules[2]!] }, outcomes: ACCOUNT_VALUES.outcomes }));
      expect(r.notes).toEqual([]);
      expect(r.config.automation_rules).toHaveLength(2);
    });
  });

  it('every limit at once: each note once, flags in section order, then overrides, then recording', () => {
    const chosen = account({ ...ACCOUNT_VALUES, outcomes: OVERRIDE_OUTCOMES, recording: { record_calls: true } });
    const r = resolve(chosen, ORG_VALUES, { record: false, assignment: false, inbound: false });
    expect(r.notes.map((n) => `${n.code}:${n.section}`)).toEqual([
      'section_flag_off:assignment', 'section_flag_off:dialling', 'section_flag_off:inbound', 'outcome_overrides_off:outcomes', 'recording_not_allowed:recording',
    ]);
  });
});

describe('sectionsFromCampaign', () => {
  const campaign = { id: 'c1', name: 'Book 1', status: 'draft', context_display: { hidden: ['pan'] }, ...flatten(ACCOUNT_VALUES) };

  it('an account template takes every section as the campaign holds it, and nothing outside a section', () => {
    expect(sectionsFromCampaign(campaign, 'account')).toEqual(ACCOUNT_VALUES);
  });

  it('an organisation template leaves out the numbers and the summary profile (CT5)', () => {
    const s = sectionsFromCampaign(campaign, 'organisation');
    expect(s.numbers).toBeUndefined();
    expect(s.recording).toEqual({ record_calls: false });
    expect(accountOnlyPartsIn(s)).toEqual([]);
  });

  it('normalises: HH:MM to HH:MM:SS, days sorted once, an absent field built-in', () => {
    const s = sectionsFromCampaign({ calling_window_start: '08:30', calling_days: [5, 1, 1, 3] }, 'account', ['hours']);
    expect(s).toEqual({ hours: { ...BUILTIN.hours, calling_window_start: '08:30:00', calling_days: [1, 3, 5] } });
  });

  it('reads a filled-in config, and a template made from it fills in the same config', () => {
    const r = resolve(account(ACCOUNT_VALUES));
    const again = resolve(account(sectionsFromCampaign(r.config, 'account')));
    expect(again.config).toEqual(r.config);
  });
});

describe('diffSections', () => {
  it('nothing differs between a set of sections and itself', () => {
    expect(diffSections(ACCOUNT_VALUES, ACCOUNT_VALUES)).toEqual([]);
  });

  it('an untouched section never reads as changed: key order, HH:MM, day order, written-out false and null', () => {
    const a: AgencyCampaignTemplateSections = {
      hours: { calling_window_start: '09:00', calling_days: [5, 4, 3, 2, 1] },
      outcomes: { disposition_catalog: [{ code: 'x', label: 'X', retry: { max_attempts: 2, delay_minutes: 5 } }] },
      recording: {},
    };
    const b: AgencyCampaignTemplateSections = {
      recording: { analysis_profile_id: null, record_calls: false },
      outcomes: {
        outcome_dispositions: {},
        disposition_catalog: [{ label: 'X', code: 'x', suppress: false, terminal: undefined, retry: { delay_minutes: 5, max_attempts: 2 } }],
      },
      hours: { ...BUILTIN.hours },
    };
    expect(diffSections(a, b)).toEqual([]);
  });

  it('names each changed section once, in section order, with exactly its changed fields', () => {
    const b = {
      ...ACCOUNT_VALUES,
      hours: { ...ACCOUNT_VALUES.hours, default_timezone: 'UTC', calling_days: [1] },
      safety: { ...ACCOUNT_VALUES.safety, abandonment_grace_ms: 5000 },
    };
    expect(diffSections(ACCOUNT_VALUES, b)).toEqual([
      { section: 'hours', change: 'changed', fields: ['calling_days', 'default_timezone'] },
      { section: 'safety', change: 'changed', fields: ['abandonment_grace_ms'] },
    ]);
  });

  it('a section one side sets and the other leaves to the next level is set or unset, every field listed', () => {
    expect(diffSections({}, { wrapup: { wrapup_seconds: 30 } })).toEqual([
      { section: 'wrapup', change: 'set', fields: ['wrapup_seconds', 'wrapup_auto_return', 'allow_wrapup_redial'] },
    ]);
    expect(diffSections({ breaks: { break_reasons: [] } }, {})).toEqual([
      { section: 'breaks', change: 'unset', fields: ['break_reasons'] },
    ]);
  });

  it('array order is a change: a catalog\'s order is the station\'s', () => {
    const [first, second] = ACCOUNT_VALUES.outcomes.disposition_catalog!;
    const swapped = { outcomes: { ...ACCOUNT_VALUES.outcomes, disposition_catalog: [second!, first!] } };
    expect(diffSections(only(ACCOUNT_VALUES, 'outcomes'), swapped)).toEqual([
      { section: 'outcomes', change: 'changed', fields: ['disposition_catalog'] },
    ]);
  });

  it('call tones (AS24): turning them off is a change to agent_screen; a section that leaves them out reads as on', () => {
    const off = { agent_screen: { ...BUILTIN.agent_screen, call_tones: false } };
    expect(diffSections({ agent_screen: { ...BUILTIN.agent_screen } }, off)).toEqual([
      { section: 'agent_screen', change: 'changed', fields: ['call_tones'] },
    ]);
    expect(diffSections({ agent_screen: { phone_display: 'full' } }, { agent_screen: { ...BUILTIN.agent_screen } })).toEqual([]);
    expect(sectionsFromCampaign({ call_tones: false }, 'account', ['agent_screen']).agent_screen).toMatchObject({ call_tones: false });
  });

  it('a top-level false or null is a value, not an absence', () => {
    expect(sameTemplateValue(false, undefined)).toBe(false);
    expect(sameTemplateValue(null, undefined)).toBe(false);
    expect(sameTemplateValue({ a: false, b: null }, {})).toBe(true);
    expect(sameTemplateValue([{ a: false }], [{}])).toBe(true);
  });
});

describe('an automation\'s name on a rule is a label, never a change (MV174)', () => {
  const rules = (automation_name?: string, automation_id = 'auto_1') => [{
    id: 'r1', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
    action: { kind: 'run_automation', automation_id, ...(automation_name === undefined ? {} : { automation_name }), variables: {} },
  }] as AgencyCampaign['automation_rules'];
  const sections = (r: AgencyCampaign['automation_rules']): AgencyCampaignTemplateSections => ({ automations: { automation_rules: r } });

  it('gained, changed or gone: nothing differs; the rule itself still does', () => {
    for (const [a, b] of [[undefined, 'Send details'], ['Send details', 'Send policy'], ['Send details', undefined]] as const) {
      expect(diffSections(sections(rules(a)), sections(rules(b)))).toEqual([]);
    }
    const changed = [{ section: 'automations', change: 'changed', fields: ['automation_rules'] }];
    expect(diffSections(sections(rules('Send details')), sections(rules('Send details', 'auto_2')))).toEqual(changed);
    expect(diffSections(sections(rules()), sections([...rules()!, ...rules()!]))).toEqual(changed);
  });

  it('a campaign made with a newer name is still the template\'s, and the template keeps its own', () => {
    const resolved = resolve(account(sections(rules('Send details'))));
    expect(resolved.config.automation_rules).toEqual(rules('Send details'));
    expect(sectionSourcesForCreate({ automation_rules: rules('Send policy') }, resolved).automations).toBe('account');
    expect(sectionSourcesForCreate({ automation_rules: rules('Send details', 'auto_2') }, resolved).automations).toBe('campaign');
  });
});

describe('sectionSourcesForCreate (CT9)', () => {
  const resolved = resolve(account(only(ACCOUNT_VALUES, 'hours', 'outcomes')), only(ORG_VALUES, 'wrapup'));

  it('a section left out keeps the filled-in source', () => {
    const sources = sectionSourcesForCreate({ name: 'Book 1' }, resolved);
    expect(sources).toEqual(resolved.sources);
    expect(sources.hours).toBe('account');
    expect(sources.wrapup).toBe('organisation');
    expect(sources.safety).toBe('builtin');
  });

  it('a section sent as filled in, field order and HH:MM aside, keeps its source', () => {
    const sent = { ...resolved.config, calling_window_start: '08:00', calling_window_end: '21:00' };
    expect(sectionSourcesForCreate(sent, resolved)).toEqual(resolved.sources);
  });

  it.each([
    { section: 'hours', sent: { calling_window_end: '19:00' } },
    { section: 'wrapup', sent: { wrapup_seconds: 10 } },
    { section: 'safety', sent: { abandonment_ceiling_pct: 1 } },
    // An empty outcome list is an opinion, kept as sent (CT8).
    { section: 'outcomes', sent: { disposition_catalog: [], outcome_dispositions: {} } },
  ] as Array<{ section: Key; sent: Partial<AgencyCampaign> }>)('a $section changed in New campaign is the campaign\'s', ({ section, sent }) => {
    const sources = sectionSourcesForCreate({ ...resolved.config, ...sent }, resolved);
    for (const k of KEYS) expect(sources[k], k).toBe(k === section ? 'campaign' : resolved.sources[k]);
  });

  it('a section sent in part is the campaign\'s when its other fields differ from the filled-in ones: absent is built-in, as stored', () => {
    // The account template's hours start at 08:00; a body sending only the same start stores
    // the built-in end, days and zone (CT8), which is not the template's hours.
    expect(sectionSourcesForCreate({ calling_window_start: '08:00:00' }, resolved).hours).toBe('campaign');
    // Built-in safety sent in part as built-in: unchanged.
    expect(sectionSourcesForCreate({ abandonment_ceiling_pct: AGENCY_DEFAULT_ABANDONMENT_CEILING_PCT }, resolved).safety).toBe('builtin');
  });
});

describe('the small helpers', () => {
  it('accountOnlyPartsIn names the numbers and automations sections and the summary profile, nothing else', () => {
    expect(accountOnlyPartsIn(ACCOUNT_VALUES)).toEqual(['analysis_profile_id', 'numbers', 'automations']);
    expect(accountOnlyPartsIn({ recording: { record_calls: true } })).toEqual([]);
    expect(accountOnlyPartsIn({})).toEqual([]);
  });

  it('sectionKeysSet lists the sections set, in section order', () => {
    expect(sectionKeysSet({ numbers: {}, hours: {} })).toEqual(['hours', 'numbers']);
  });

  it('normaliseSection of an unset section is the built-in section, a copy', () => {
    const s = normaliseSection('outcomes', undefined);
    expect(s).toEqual(BUILTIN.outcomes);
    expect(s.disposition_catalog).not.toBe(BUILTIN.outcomes.disposition_catalog);
  });
});

describe('the rules the server reuses (D13)', () => {
  it('sectionSent: a section is sent when any of its fields is, undefined not counting', () => {
    expect(sectionSent('wrapup', { wrapup_seconds: 5 })).toBe(true);
    expect(sectionSent('wrapup', { wrapup_seconds: undefined, name: 'x' })).toBe(false);
    expect(sectionSent('hours', { wrapup_seconds: 5 })).toBe(false);
    expect(sectionSent('outcomes', { disposition_catalog: [] })).toBe(true);
    expect(sectionSent('wrapup', { wrapup_seconds: null })).toBe(true);
  });
  it('withBuiltinFields: an absent field of a set section is its built-in value, a copy', () => {
    const s = withBuiltinFields('wrapup', { wrapup_seconds: 5 });
    expect(s).toStrictEqual({
      wrapup_seconds: 5,
      wrapup_auto_return: BUILTIN.wrapup.wrapup_auto_return,
      allow_wrapup_redial: BUILTIN.wrapup.allow_wrapup_redial,
    });
    expect(Object.keys(s)).toEqual([...AGENCY_CAMPAIGN_TEMPLATE_SECTIONS.wrapup]);
    const outcomes = withBuiltinFields('outcomes', { outcome_dispositions: {} });
    expect(outcomes.disposition_catalog).toEqual(BUILTIN.outcomes.disposition_catalog);
    expect(outcomes.disposition_catalog).not.toBe(BUILTIN.outcomes.disposition_catalog);
    expect(Object.isFrozen(outcomes.disposition_catalog)).toBe(false);
  });

  it('withBuiltinFields: an unset section is the built-in section, as structuredClone would copy it', () => {
    for (const key of KEYS) expect(withBuiltinFields(key, undefined)).toStrictEqual(structuredClone(BUILTIN[key]));
  });

  it('withBuiltinFields keeps given values as they are: not normalised, not copied; `undefined` is absent, `null` a value', () => {
    const days = [3, 1, 1];
    const s = withBuiltinFields('hours', { calling_window_start: '10:00', calling_days: days, default_timezone: undefined });
    expect(s).toStrictEqual({
      calling_window_start: '10:00',
      calling_window_end: BUILTIN.hours.calling_window_end,
      calling_days: [3, 1, 1],
      default_timezone: AGENCY_NEW_CAMPAIGN_TIMEZONE,
    });
    expect(s.calling_days).toBe(days);
    expect(withBuiltinFields('agent_screen', { daily_target_calls: null }).daily_target_calls).toBeNull();
  });

  it('withBuiltinFields leaves out what is not a field of the section, and reads the builtin passed', () => {
    // The grace is absent, so it is the built-in's (an absent field of a set section, CT2).
    expect(withBuiltinFields('safety', { abandonment_ceiling_pct: 2, wrapup_seconds: 9 } as Record<string, unknown>))
      .toStrictEqual({ abandonment_ceiling_pct: 2, abandonment_grace_ms: 3000 });
    const other = { ...BUILTIN, safety: { abandonment_ceiling_pct: 1.5, abandonment_grace_ms: 5000 } };
    expect(withBuiltinFields('safety', {}, other)).toStrictEqual({ abandonment_ceiling_pct: 1.5, abandonment_grace_ms: 5000 });
  });

  it('normaliseSection is withBuiltinFields normalised', () => {
    expect(normaliseSection('hours', { calling_window_start: '10:00', calling_days: [3, 1, 1] })).toEqual({
      ...withBuiltinFields('hours', {}),
      calling_window_start: '10:00:00',
      calling_days: [1, 3],
    });
  });

  it('configOfSections: every section\'s fields in one object, in the map\'s order', () => {
    const config = configOfSections(BUILTIN);
    expect(Object.keys(config)).toEqual(KEYS.flatMap((k) => [...AGENCY_CAMPAIGN_TEMPLATE_SECTIONS[k]]));
    expect(config).toMatchObject({ ...BUILTIN.hours, ...BUILTIN.numbers, ...BUILTIN.outcomes });
    expect(config.disposition_catalog).toBe(BUILTIN.outcomes.disposition_catalog);
  });

  it('configOfSections is the config resolveTemplateSections answers', () => {
    const resolved = resolveTemplateSections({ chosen: { scope: 'account', sections: ACCOUNT_VALUES }, basedOn: null, builtin: BUILTIN, can: ALL });
    expect(resolved.config).toEqual(configOfSections(resolved.sections));
  });

  it('followedBy: only an account template follows its organisation template', () => {
    const basedOn = { sections: ORG_VALUES };
    expect(followedBy({ scope: 'account' }, basedOn)).toBe(basedOn);
    expect(followedBy({ scope: 'account' }, null)).toBeNull();
    expect(followedBy({ scope: 'organisation' }, basedOn)).toBeNull();
    expect(followedBy(null, basedOn)).toBeNull();
  });
});

describe('sectionOfPath: the section a campaign field path belongs to', () => {
  it('reads the field a path names, its index or sub-key dropped', () => {
    expect(sectionOfPath('calling_window_end')).toBe('hours');
    expect(sectionOfPath('disposition_catalog')).toBe('outcomes');
    expect(sectionOfPath('disposition_catalog[2].code')).toBe('outcomes');
    expect(sectionOfPath('retry_policy.no_answer.max_attempts')).toBe('retries');
  });

  it('is null for a field no section holds', () => {
    expect(sectionOfPath('name')).toBeNull();
    expect(sectionOfPath('')).toBeNull();
  });

  it('places every field of every section in that section', () => {
    for (const key of AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS) {
      for (const field of AGENCY_CAMPAIGN_TEMPLATE_SECTIONS[key] as readonly string[]) {
        expect(sectionOfPath(field), field).toBe(key);
      }
    }
  });
});
