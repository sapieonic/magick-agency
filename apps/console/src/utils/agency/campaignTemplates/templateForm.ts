import {
  AGENCY_CAMPAIGN_TEMPLATE_ACCOUNT_ONLY_SECTIONS,
  AGENCY_CAMPAIGN_TEMPLATE_FLAG_GATED_SECTIONS,
  AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS,
  type AgencyCampaignTemplateConfig,
  type AgencyCampaignTemplateScope,
  type AgencyCampaignTemplateSectionKey,
  type AgencyCampaignTemplateSections,
} from '@magick-agency/contracts/api/agency/campaign-templates';
import type { AgencyPhoneDisplay } from '@magick-agency/contracts/agency';
import {
  builtinTemplateSections,
  diffSections,
  resolveTemplateSections,
  sectionOfPath,
  sectionsFromCampaign,
} from '@magick-agency/domain/campaign-templates';
import type { AgencyCampaign } from '../../../types/agency-campaign';
import {
  buildConfigPayload,
  configFromCampaign,
  copyRules,
  validateConfig,
  type CampaignConfigState,
} from '../../agencyCampaignConfigForm';
import {
  NO_ANALYSIS_PROFILE,
  recordingStateFromCampaign,
  resolveProfileId,
  type CampaignRecordingState,
} from '../../agencyCampaignRecording';
import {
  breakReasonsErrors,
  breakReasonsFormOf,
  breakReasonsPayload,
  sameBreakLimits,
  type BreakReasonsForm,
} from '../breakLimits';
import { scriptPlaceholdersFor, unknownPlaceholdersIn } from '@magick-agency/domain/fact-fields';
import {
  dailyTargetError,
  listed,
  dailyTargetPayload,
  scriptErrors,
  scriptPayload,
  stationSettingsOf,
  type FactsForm,
  type ScriptForm,
} from '../stationSettings';
import { carrierOfCampaign, type CarrierChoice } from '../../agencyCarriers';
import type { ConfigCheckOptions } from '../config/configValidate';

/**
 * Campaign templates' one wire ↔ form mapping (`docs/campaign-templates.md` §7). A template's
 * sections, a filled-in config (`/campaign-templates/effective`) and a campaign all hold the same
 * campaign fields (`AGENCY_CAMPAIGN_TEMPLATE_SECTIONS`), so the editors campaign Settings and New
 * campaign compose are fed by the console's existing campaign → form readers
 * (`configFromCampaign`, `recordingStateFromCampaign`, `breakReasonsFormOf`, `stationSettingsOf`,
 * `carrierOfCampaign`), and read back by their payload builders (`buildConfigPayload`,
 * `breakReasonsPayload`, `scriptPayload`, …). Normalising and comparing sections is the domain's
 * (`@magick-agency/domain/campaign-templates`), never done here.
 */

/** Every section's editors' state: what the template editor, New campaign's chips and Reset read. */
export interface TemplateForm {
  /**
   * Outcomes, retries, hours, wrap-up, the abandonment limit, assignment, inbound, how it dials
   * (`dialling`, predictive, docs/predictive.md §3) and the automation rules (`automationRules`, CT24).
   */
  config: CampaignConfigState;
  recording: CampaignRecordingState;
  breakReasons: BreakReasonsForm;
  /**
   * The agent screen section: the target, the number display, the call tones (AS24) and the script
   * (no card: a template holds none).
   */
  station: { dailyTarget: string; phoneDisplay: AgencyPhoneDisplay; callTones: boolean; script: ScriptForm };
  callerIds: string[];
  carrier: CarrierChoice;
}

/** Predictive with contacts assigned to agents in the same template (PD4): said on the dialling section. */
export const TEMPLATE_SHARED_LIST_FINDING =
  'Predictive needs a shared list: any free agent may take any customer. Set contact assignment to the shared pool, or choose Power.';

/** What every section is named on screen, in `AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS` order. */
export const SECTION_LABELS: Readonly<Record<AgencyCampaignTemplateSectionKey, string>> = {
  outcomes: 'Outcomes',
  retries: 'Retries',
  hours: 'Calling hours',
  wrapup: 'Wrap-up',
  breaks: 'Breaks',
  recording: 'Recording',
  agent_screen: 'What agents see',
  safety: 'Abandonment limit',
  assignment: 'Contact assignment',
  dialling: 'How to dial',
  inbound: 'Customers who ring in',
  numbers: 'Numbers to call from',
  automations: 'Automations',
};

/**
 * The sections a template of `scope` can show and hold here: without the account-only ones on an
 * organisation template (CT5, CT15), and without those whose feature is off (`on`, by the gated
 * section's key; CT5). What the editor shows, and all that a copy of a campaign or of another
 * template may set (CTC6), so nothing is set that the editor cannot show or unset.
 */
export function templateSectionKeys(
  scope: AgencyCampaignTemplateScope,
  on: Readonly<Partial<Record<keyof typeof AGENCY_CAMPAIGN_TEMPLATE_FLAG_GATED_SECTIONS, boolean>>>,
  automations = false,
): AgencyCampaignTemplateSectionKey[] {
  const accountOnly: readonly AgencyCampaignTemplateSectionKey[] = AGENCY_CAMPAIGN_TEMPLATE_ACCOUNT_ONLY_SECTIONS;
  // A gated section shows only when its feature is said to be on (CT5): `dialling` with
  // `agency_predictive_enabled` (docs/predictive.md §3).
  return AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS.filter(
    (key) => !(scope === 'organisation' && accountOnly.includes(key))
      && !(key in AGENCY_CAMPAIGN_TEMPLATE_FLAG_GATED_SECTIONS && on[key as keyof typeof on] !== true)
      /*
        The automations (account-only, MV34) only with `agency_automations_enabled` on (CT24): the
        flag is not one of the contract's gated sections (MV40, the rules stay writable with it
        off), so it is its own argument. Hidden, a template that sets them keeps them on a save.
      */
      && !(key === 'automations' && !automations),
  );
}

/** Each field's name in a comparison, in plain words. */
export const FIELD_LABELS: Readonly<Record<string, string>> = {
  disposition_catalog: 'the outcomes',
  outcome_dispositions: 'what unanswered calls are filed as',
  retry_policy: 'the retry rules',
  calling_window_start: 'the start time',
  calling_window_end: 'the end time',
  calling_days: 'the days',
  default_timezone: 'the time zone',
  wrapup_seconds: 'the wrap-up time',
  wrapup_auto_return: 'what agents do after wrap-up',
  allow_wrapup_redial: 'redial from wrap-up',
  break_reasons: 'the break limits',
  record_calls: 'recording',
  analysis_profile_id: 'the call summary',
  agent_script: 'the script',
  phone_display: 'how the number is shown',
  call_tones: 'the call tones',
  daily_target_calls: 'the daily target',
  abandonment_ceiling_pct: 'the abandonment limit',
  abandonment_grace_ms: 'the time for the audio to connect',
  assignment_mode: 'the assignment mode',
  on_unstaff: 'what happens when an agent is taken off',
  callback_owner_grace_minutes: 'how long a callback waits for its agent',
  callback_fallback: 'who takes a callback after that',
  allow_agent_retry: 'agent retry',
  agent_retry_rounds: 'agent retry rounds',
  agent_retry_cooldown_minutes: 'the wait between agent retries',
  inbound_sticky_enabled: 'putting callers through to their agent',
  dialling_mode: 'how it dials',
  predictive_ceiling: 'the most calls per free agent',
  predictive_target_abandoned_pct: 'the target abandoned rate',
  predictive_min_agents: 'the fewest agents',
  no_agent_action: 'what happens when no agent is free',
  machine_detection: 'the answering-machine check',
  caller_ids: 'the numbers',
  telephony_provider: 'the carrier',
  telephony_credential_id: 'the carrier account',
  automation_rules: 'the automations',
};

/** A template's script editor has no customer card (no facts to name a key by). */
export const TEMPLATE_FACTS: FactsForm = Object.freeze({ name: '', place: null, list: [], types: {}, moreHidden: [] }) as FactsForm;

/**
 * The keys a template's script may use: the server's rule for a script with no card
 * (`scriptPlaceholdersFor(null)`, the legacy six, `AGENCY_SCRIPT_PLACEHOLDERS`), so the editor
 * takes what a save takes (CT4). New campaign fits it to the roster's card later (CTC10).
 */
export function templateScriptKeys(): string[] {
  return scriptPlaceholdersFor(null);
}

/** What a template's script is told of a key it may not use: the keys it may, never a card. */
export function templateUnknownKeysMessage(tokens: readonly string[]): string {
  const keys = listed(templateScriptKeys().map((key) => `{${key}}`));
  return `The script uses ${listed(tokens)}, which a template cannot fill in. Use only ${keys}.`;
}

/** Said wherever a copy of a campaign leaves its script out ({@link templateSectionsFromCampaign}). */
export const SCRIPT_LEFT_OUT_NOTE =
  'This campaign’s script uses facts from its roster card, which a template cannot hold, so the template leaves the script out.';

/** Whether a stored script uses a key a template's script may not (a card's fact, U2). */
function usesCardKeys(script: unknown): boolean {
  const s = (script ?? {}) as { opening?: unknown; steps?: unknown };
  const texts = [
    ...(typeof s.opening === 'string' ? [s.opening] : []),
    ...(Array.isArray(s.steps) ? s.steps.map((step) => (step as { text?: unknown } | null)?.text).filter((t): t is string => typeof t === 'string') : []),
  ];
  const keys = templateScriptKeys();
  return texts.some((text) => unknownPlaceholdersIn(text, keys).length > 0);
}

/**
 * A campaign's settings as a `scope` template copies them (Save as template, Copy from a campaign,
 * New template › A copy of a campaign): `sectionsFromCampaign`, except that a script using keys a
 * template may not hold (a card's facts) is left out of "What agents see", which keeps the number
 * display and the target (a field a section leaves out is built-in: no script). The server would
 * refuse the script, and a template never holds card keys (U2). `scriptLeftOut` says so.
 */
export function templateSectionsFromCampaign(
  campaign: Parameters<typeof sectionsFromCampaign>[0],
  scope: AgencyCampaignTemplateScope,
  keys: readonly AgencyCampaignTemplateSectionKey[],
): { sections: AgencyCampaignTemplateSections; scriptLeftOut: boolean } {
  const sections = sectionsFromCampaign(campaign, scope, keys);
  const screen = sections.agent_screen as Record<string, unknown> | undefined;
  if (!screen || !usesCardKeys(screen.agent_script)) return { sections, scriptLeftOut: false };
  const { agent_script: _left, ...rest } = screen;
  return { sections: { ...sections, agent_screen: rest } as AgencyCampaignTemplateSections, scriptLeftOut: true };
}

/** What would stop a template's script saving, keyed by its field path. */
export function templateScriptErrors(script: ScriptForm): Record<string, string> {
  return scriptErrors(script, templateScriptKeys(), templateUnknownKeysMessage);
}

/** The editors' state for a complete config: the filled-in form, or any campaign's settings. */
export function formOfConfig(config: AgencyCampaignTemplateConfig | Partial<AgencyCampaign>): TemplateForm {
  // A config holds the campaign fields every section has; the readers default anything absent.
  const campaign = config as AgencyCampaign;
  const station = stationSettingsOf(campaign);
  return {
    config: configFromCampaign(campaign),
    recording: recordingStateFromCampaign(campaign),
    breakReasons: breakReasonsFormOf(campaign.break_reasons),
    station: {
      dailyTarget: station.dailyTarget,
      phoneDisplay: station.phoneDisplay,
      callTones: station.callTones,
      script: station.script,
    },
    callerIds: [...(campaign.caller_ids ?? [])],
    carrier: carrierOfCampaign(campaign),
  };
}

/**
 * The config a template's sections fill in, before any account's limits (every capability on):
 * the template's own sections, then (for an account template) the organisation template it
 * follows, then built-in (CT2).
 */
export function filledConfig(
  scope: AgencyCampaignTemplateScope,
  sections: AgencyCampaignTemplateSections,
  inherited: AgencyCampaignTemplateSections | null,
): AgencyCampaignTemplateConfig {
  return resolveTemplateSections({
    chosen: { scope, sections },
    basedOn: inherited ? { sections: inherited } : null,
    builtin: builtinTemplateSections(),
    can: { record: true, assignment: true, inbound: true, predictive: true },
  }).config;
}

/**
 * The break reasons as a section holds them: `[]` while the form is the built-ins untouched (the
 * built-in value, served at read time), else the list as campaign Settings would save it.
 */
function breakReasonsValue(form: BreakReasonsForm): AgencyCampaign['break_reasons'] {
  return form.builtIn && sameBreakLimits(form, breakReasonsFormOf([])) ? [] : breakReasonsPayload(form);
}

/** The form as campaign fields: every section's, as campaign Settings would save them. */
export function campaignFieldsOfForm(form: TemplateForm): Partial<AgencyCampaign> {
  return {
    // The automation rules always: a section holds them whole, whether or not its editor is shown (CT24).
    // The dialling section always too: a template holds it whole, as it holds the rules.
    ...buildConfigPayload(form.config, 'all', { automationRules: true, dialling: 'all' }),
    record_calls: form.recording.record,
    analysis_profile_id: resolveProfileId(form.recording.profileId),
    break_reasons: breakReasonsValue(form.breakReasons),
    agent_script: scriptPayload(form.station.script),
    phone_display: form.station.phoneDisplay,
    call_tones: form.station.callTones,
    daily_target_calls: dailyTargetPayload(form.station.dailyTarget),
    caller_ids: [...form.callerIds],
    telephony_provider: form.carrier.telephony_provider,
    telephony_credential_id: form.carrier.telephony_credential_id,
  };
}

/** Sections `keys` of the form, normalised by the domain, as a template in `scope` stores them. */
export function sectionsOfForm(
  form: TemplateForm,
  scope: AgencyCampaignTemplateScope,
  keys: readonly AgencyCampaignTemplateSectionKey[],
): AgencyCampaignTemplateSections {
  return sectionsFromCampaign(campaignFieldsOfForm(form), scope, keys);
}

/** Whether section `key` of two forms (or a form and a config) is the same setting, by the domain's rule. */
export function sameSection(
  key: AgencyCampaignTemplateSectionKey,
  a: Partial<AgencyCampaign> | AgencyCampaignTemplateConfig,
  b: Partial<AgencyCampaign> | AgencyCampaignTemplateConfig,
): boolean {
  return diffSections(sectionsFromCampaign(a, 'account', [key]), sectionsFromCampaign(b, 'account', [key])).length === 0;
}

/** `target` with section `key` taken from `source`: Reset, and "Use <template>" in the editor. */
export function withSectionFrom(target: TemplateForm, source: TemplateForm, key: AgencyCampaignTemplateSectionKey): TemplateForm {
  const c = source.config;
  switch (key) {
    case 'outcomes':
      return {
        ...target,
        config: { ...target.config, dispositions: c.dispositions.map((d) => ({ ...d })), outcomeDispositions: { ...c.outcomeDispositions } },
      };
    case 'retries':
      return { ...target, config: { ...target.config, retryPolicy: { ...c.retryPolicy } } };
    case 'hours':
      return { ...target, config: { ...target.config, window: { ...c.window, days: [...c.window.days] } } };
    case 'wrapup':
      return {
        ...target,
        config: { ...target.config, wrapupSeconds: c.wrapupSeconds, autoReturn: c.autoReturn, allowWrapupRedial: c.allowWrapupRedial },
      };
    case 'safety':
      return {
        ...target,
        config: {
          ...target.config,
          abandonmentCeilingPct: c.abandonmentCeilingPct,
          abandonmentCeilingStoredPct: c.abandonmentCeilingStoredPct,
          abandonmentGraceMs: c.abandonmentGraceMs,
        },
      };
    case 'assignment':
      return { ...target, config: { ...target.config, assignment: { ...c.assignment } } };
    case 'inbound':
      return { ...target, config: { ...target.config, inboundSticky: c.inboundSticky } };
    case 'dialling':
      return { ...target, config: { ...target.config, dialling: { ...c.dialling } } };
    case 'breaks':
      return { ...target, breakReasons: source.breakReasons };
    case 'recording':
      return { ...target, recording: { ...source.recording } };
    case 'agent_screen':
      return { ...target, station: { ...source.station, script: { ...source.station.script, steps: [...source.station.script.steps] } } };
    case 'numbers':
      return { ...target, callerIds: [...source.callerIds], carrier: { ...source.carrier } };
    case 'automations':
      return { ...target, config: { ...target.config, automationRules: copyRules(c.automationRules) } };
  }
}

/** The recording an organisation template may hold: `record_calls` only (CT5). */
export function organisationRecording(recording: CampaignRecordingState): CampaignRecordingState {
  return { record: recording.record, profileId: NO_ANALYSIS_PROFILE };
}

/**
 * What would stop the template saving, keyed by campaign field path, for the sections it sets:
 * the checks campaign Settings makes as a field is typed (the server repeats them, CT4).
 */
export function templateFormErrors(
  form: TemplateForm,
  setKeys: readonly AgencyCampaignTemplateSectionKey[],
  checks: ConfigCheckOptions = {},
): Record<string, string> {
  const set = new Set(setKeys);
  const errors: Record<string, string> = {};
  // The rules are checked where their editor is shown (CT24, MV93), as on a campaign.
  const ruleChecks = {
    ...checks,
    automationRules: checks.automationRules === true && set.has('automations'),
    // How it dials, where the section is set: its bounds (a template holds no message, PR29).
    ...(set.has('dialling') ? { dialling: { clip: null } } : {}),
  };
  for (const [path, message] of Object.entries(validateConfig(form.config, ruleChecks))) {
    const key = sectionOfPath(path);
    if (key !== null && set.has(key)) errors[path] = message;
  }
  if (set.has('breaks')) {
    for (const [code, message] of Object.entries(breakReasonsErrors(form.breakReasons))) errors[`break_reasons.${code}`] = message;
  }
  if (set.has('agent_screen')) {
    const target = dailyTargetError(form.station.dailyTarget);
    if (target) errors['daily_target_calls'] = target;
    Object.assign(errors, templateScriptErrors(form.station.script));
  }
  // PD4 between this template's own two sections, as the server judges it (PR29).
  if (set.has('dialling') && set.has('assignment') && form.config.dialling.mode === 'predictive' && form.config.assignment.mode !== 'pool') {
    errors['dialling_mode'] = TEMPLATE_SHARED_LIST_FINDING;
  }
  if (set.has('numbers') && form.callerIds.length === 0) errors['caller_ids'] = 'Pick at least one number, or let each new campaign pick its own.';
  return errors;
}
