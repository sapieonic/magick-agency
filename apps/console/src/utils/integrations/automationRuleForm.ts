import {
  AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS,
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_VALUE_NAME_MESSAGE,
  AGENCY_AUTOMATION_VALUE_NAME_RE,
  type AgencyAutomationCampaignTriggerKind,
  type AgencyAutomationRule,
  type AgencyAutomationRunAction,
  type AgencyAutomationVariableSource,
  type AgencyAutomationWhatsappAction,
} from '@magick-agency/contracts/agency';
import type { AgencyAutoDispositionOutcome, AgencyDispositionEntry } from '../../types/agency-campaign';
import type {
  AgencyAutomationVariableCatalogueEntry,
  AgencyIntegrationAutomation,
  AgencyIntegrationAutomationUnselectableReason,
  AgencyIntegrationConnection,
  AgencyIntegrationTemplate,
  AgencyIntegrationTemplateUnsendableReason,
} from '../../types/integrations';
import { rowAfterEdit, type CatalogEdit } from '../agencyCampaignConfigForm';
import { factAllowedOn, rulesWithMissingCodes } from '@magick-agency/domain/automation-rules';
import { areSpokenToConditions, CONDITION_COPY, conditionFindings, conditionsWords, spokenToConditions } from './automationConditions';
import { automationNameOf, withAutomationId } from './automationName';
import { firstDetails, frequencyProblem, isAgencyCallAutomation, NEW_RULE_FREQUENCY, type DetailColumns } from './automationDetails';
import { frequencyWords } from '@magick-agency/domain/automation-inputs';

/**
 * The rule editor's form rules (`docs/integrations.md` MV85–MV94, `docs/campaign-setup.md`
 * CS22–CS25): which stored rules the console edits, a new rule, a template picked, the rules
 * following an edit of the buttons, what holds a save, and where a refusal's key lands. Pure: the
 * components are in `components/agency/automations/`.
 *
 * The editor writes the existing model (MV20–MV27) and nothing else: one rule per message or
 * automation, its trigger naming ONE outcome (a button's code, or one unanswered outcome) with a
 * `whatsapp_template` or a `run_automation` action, or one campaign trigger with a `run_automation`
 * action (MV140, MV145: a campaign trigger has no WhatsApp, MV26), or any finished call with a
 * `run_automation` action and its "Only if" conditions (MV176). Every other rule (a rule over
 * several outcomes; a WhatsApp rule on a campaign trigger; a code no button has) is shown as it is
 * and saved as it is.
 */

/**
 * What one editable rule is about: a button (by its code), one outcome of an unanswered call, any
 * finished call ("After each call", MV176), or one of the campaign's own transitions (MV145:
 * paused, stopped, completed).
 */
export type RuleTarget =
  | { kind: 'code'; code: string }
  | { kind: 'unanswered'; outcome: AgencyAutoDispositionOutcome }
  | { kind: 'finished' }
  | { kind: 'campaign'; trigger: AgencyAutomationCampaignTriggerKind };

/** Any finished call: what an "After each call" rule is about (MV176). */
export const FINISHED_TARGET: RuleTarget = Object.freeze({ kind: 'finished' });

/** Whether `kind` is one of the campaign's own triggers (paused, stopped, completed). */
export function isCampaignTriggerKind(kind: string): kind is AgencyAutomationCampaignTriggerKind {
  return (AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS as readonly string[]).includes(kind);
}

/** A rule with its place in the campaign's list: refusal keys and findings are by that place. */
export interface IndexedRule {
  rule: AgencyAutomationRule;
  index: number;
}

/**
 * The one outcome or transition a rule names, or null when it is not one this editor edits (MV85,
 * MV140): a WhatsApp message or an automation after ONE outcome, or an automation on ONE campaign
 * trigger (a WhatsApp rule on a campaign trigger is refused by the server, MV26, and is not edited).
 */
export function targetOf(rule: AgencyAutomationRule): RuleTarget | null {
  const t = rule.trigger;
  if (isCampaignTriggerKind(t.kind)) return rule.action.kind === 'run_automation' ? { kind: 'campaign', trigger: t.kind } : null;
  if (rule.action.kind !== 'whatsapp_template' && rule.action.kind !== 'run_automation') return null;
  // A WhatsApp message on any finished call is not one this editor makes: shown, and kept (MV86).
  if (t.kind === 'call.finished') return rule.action.kind === 'run_automation' ? FINISHED_TARGET : null;
  if (t.kind === 'call.dispositioned') return t.codes.length === 1 ? { kind: 'code', code: t.codes[0]! } : null;
  if (t.kind === 'call.unanswered') return t.outcomes.length === 1 ? { kind: 'unanswered', outcome: t.outcomes[0]! } : null;
  return null;
}

/** Whether `rule` is on one of the campaign's own triggers (step 4's Advanced, MV145). */
export function isCampaignRule(rule: AgencyAutomationRule | undefined): boolean {
  return rule !== undefined && isCampaignTriggerKind(rule.trigger.kind);
}

/** Whether `rule` is an "After each call" rule: an automation on any finished call (MV176). */
export function isFinishedRule(rule: AgencyAutomationRule): boolean {
  return targetOf(rule)?.kind === 'finished';
}

/**
 * Whether body path `field` is about a campaign-trigger rule (`automation_rules[n]…` with rule n on
 * paused, stopped or completed): such a rule is edited on Agents & timing, under Advanced (MV145),
 * so its findings and refusals are that step's, not Purpose & buttons'.
 */
export function isCampaignRulePath(field: string, rules: readonly AgencyAutomationRule[]): boolean {
  const i = ruleIndexOf(field);
  return i !== null && isCampaignRule(rules[i]);
}

/** Whether the console edits `rule` here: a WhatsApp message after one button these buttons have, or one unanswered outcome. */
export function isEditableRule(rule: AgencyAutomationRule, dispositions: readonly AgencyDispositionEntry[]): boolean {
  const target = targetOf(rule);
  if (target === null) return false;
  return target.kind !== 'code' || dispositions.some((d) => d.code === target.code);
}

/** Whether two targets are the same outcome or transition. */
function sameTarget(a: RuleTarget, b: RuleTarget): boolean {
  if (a.kind === 'code' && b.kind === 'code') return a.code === b.code;
  if (a.kind === 'unanswered' && b.kind === 'unanswered') return a.outcome === b.outcome;
  if (a.kind === 'campaign' && b.kind === 'campaign') return a.trigger === b.trigger;
  return a.kind === 'finished' && b.kind === 'finished';
}

/** The rules about `target`, in list order, each with its index. */
export function rulesFor(rules: readonly AgencyAutomationRule[], target: RuleTarget): IndexedRule[] {
  const out: IndexedRule[] = [];
  rules.forEach((rule, index) => {
    const t = targetOf(rule);
    if (t !== null && sameTarget(t, target)) out.push({ rule, index });
  });
  return out;
}

/** The rules the console does not edit (shown read-only, kept as they are, MV86). */
export function otherRules(rules: readonly AgencyAutomationRule[], dispositions: readonly AgencyDispositionEntry[]): IndexedRule[] {
  return rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => !isEditableRule(rule, dispositions));
}

/** A new rule's id (MV20): a UUID, which fits `[a-z0-9_-]{1,40}`. Made once, and kept on every edit. */
function newRuleId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // No `randomUUID` (an old browser): 32 random hex digits, still unique enough for one campaign's 20.
  let out = 'wa_';
  for (let i = 0; i < 32; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/** "WhatsApp after Will pay": the rule's name in the run log, at most 80 characters. */
function defaultRuleName(what: string): string {
  return `WhatsApp after ${what.trim() || 'this outcome'}`.slice(0, AGENCY_AUTOMATION_LIMITS.rule_name_chars);
}

/** A new, empty WhatsApp rule about `target`: on, a campaign call, nothing picked yet (MV87). A campaign's own change sends no WhatsApp (MV26). */
export function newWhatsappRule(target: Extract<RuleTarget, { kind: 'code' | 'unanswered' }>, what: string, id: string = newRuleId()): AgencyAutomationRule {
  return {
    id,
    name: defaultRuleName(what),
    enabled: true,
    call_types: ['campaign'],
    trigger: target.kind === 'code'
      ? { kind: 'call.dispositioned', codes: [target.code] }
      : { kind: 'call.unanswered', outcomes: [target.outcome] },
    action: { kind: 'whatsapp_template', connection_id: '', template_name: '', language: '', variables: {} },
  };
}

/** "Automation after Will pay", "Automation when the campaign is paused": at most 80 characters. */
function defaultAutomationRuleName(target: RuleTarget, what: string): string {
  const name = target.kind === 'campaign' ? `Automation ${what.trim()}`
    : `Automation after ${what.trim() || (target.kind === 'finished' ? 'each call' : 'this outcome')}`;
  return name.slice(0, AGENCY_AUTOMATION_LIMITS.rule_name_chars);
}

/**
 * A new, empty "run automation" rule about `target` (MV140, MV145): on, a campaign call, no
 * automation picked yet and no values, its id made once as a message's is (MV87). After a call it
 * runs once per contact unless the person says otherwise (MV162); a campaign's own change has no
 * contact to count, so it says nothing.
 */
export function newAutomationRule(target: RuleTarget, what: string, id: string = newRuleId()): AgencyAutomationRule {
  return {
    id,
    name: defaultAutomationRuleName(target, what),
    enabled: true,
    call_types: ['campaign'],
    trigger: target.kind === 'code'
      ? { kind: 'call.dispositioned', codes: [target.code] }
      : target.kind === 'unanswered'
        ? { kind: 'call.unanswered', outcomes: [target.outcome] }
        : target.kind === 'finished'
          ? { kind: 'call.finished' }
          : { kind: target.trigger },
    action: { kind: 'run_automation', automation_id: '', variables: {} },
    ...(target.kind === 'campaign' ? {} : { frequency: NEW_RULE_FREQUENCY }),
  };
}

/** A new "After each call" rule: it starts on the calls where someone was spoken to (MV182). */
export function newFinishedRule(dispositions: readonly AgencyDispositionEntry[]): AgencyAutomationRule {
  return { ...newAutomationRule(FINISHED_TARGET, ''), conditions: spokenToConditions(dispositions) };
}

/** The action of an automation rule (the automation editor is only ever given one). */
export function automationAction(rule: AgencyAutomationRule): AgencyAutomationRunAction {
  if (rule.action.kind !== 'run_automation') throw new Error('not an automation rule');
  return rule.action;
}

/** `rule` with its automation action patched: the id, name, trigger and any conditions are kept (MV88). */
export function withAutomationAction(rule: AgencyAutomationRule, patch: Partial<Omit<AgencyAutomationRunAction, 'kind'>>): AgencyAutomationRule {
  return { ...rule, action: { ...automationAction(rule), ...patch } };
}

/**
 * `rule` starting `automation` (MV142): its id and name (MV181), the map kept as it was; a map still empty takes the
 * names the automation's sample declares, each not mapped yet, so the admin sees what it expects.
 * One made for "after a Magick Agency call" (MV178) takes the details Agency can fill at once, and
 * is written `leave_out` (MV165): a value one call does not have stops only the step that needs it.
 */
export function withAutomation(
  rule: AgencyAutomationRule,
  automation: Pick<AgencyIntegrationAutomation, 'id' | 'name' | 'variable_keys' | 'source'>,
  from: DetailColumns = { columns: null },
): AgencyAutomationRule {
  const { missing_values: _missing, ...rest } = automationAction(rule);
  void _missing;
  const action = withAutomationId(rest, automation.id, automation.name);
  const before = action.variables;
  if (isAgencyCallAutomation(automation)) {
    const variables = firstDetails(automation, before, rule.trigger.kind, from);
    return { ...rule, action: { ...action, variables, missing_values: 'leave_out' } };
  }
  const variables = Object.keys(before).length > 0
    ? before
    : Object.fromEntries(automation.variable_keys.map((key) => [key, UNMAPPED]));
  return { ...rule, action: { ...action, variables } };
}

/**
 * Why `name` cannot be added to an automation's map, or null when it can: empty, not
 * `[A-Za-z0-9_]{1,64}`, already in the map, or the map full (MV28's 20).
 */
export function automationVariableNameProblem(name: string, variables: Readonly<Record<string, unknown>>): string | null {
  if (name === '') return RULE_COPY.nameEmpty;
  if (!AGENCY_AUTOMATION_VALUE_NAME_RE.test(name)) return RULE_COPY.nameShape;
  if (Object.hasOwn(variables, name)) return RULE_COPY.nameTaken;
  if (Object.keys(variables).length >= AGENCY_AUTOMATION_LIMITS.variables_per_action) return RULE_COPY.tooManyValues;
  return null;
}

/** The variable map with `name` taken out, the others kept in their order. */
export function withoutVariable<T>(variables: Readonly<Record<string, T>>, name: string): Record<string, T> {
  return Object.fromEntries(Object.entries(variables).filter(([key]) => key !== name));
}

/** The action of a WhatsApp rule (the editor is only ever given one). */
export function whatsappAction(rule: AgencyAutomationRule): AgencyAutomationWhatsappAction {
  if (rule.action.kind !== 'whatsapp_template') throw new Error('not a WhatsApp rule');
  return rule.action;
}

/** `rule` with its action patched: the id, name, trigger and any conditions are kept (MV88). */
export function withAction(rule: AgencyAutomationRule, patch: Partial<AgencyAutomationWhatsappAction>): AgencyAutomationRule {
  return { ...rule, action: { ...whatsappAction(rule), ...patch } };
}

/**
 * A parameter not mapped yet: an empty fixed text, which the findings refuse (MV89). The model has
 * no "unset" source, and a key left out of the map would let a save through that MagickVoice then
 * refuses (`missing_variables`); held as an empty text, the save is held instead.
 */
export const UNMAPPED: AgencyAutomationVariableSource = Object.freeze({ source: 'literal', value: '' }) as AgencyAutomationVariableSource;

/** The keys of the template's parameters a rule fills: the text ones (a media parameter has none). */
function parameterKeys(template: AgencyIntegrationTemplate): string[] {
  return template.parameters.map((p) => p.variable).filter((v): v is string => v !== null);
}

/**
 * `rule` sending `template`: its name and language, and a map with exactly the template's keys,
 * each keeping what it was mapped to and every new one unmapped (MV89).
 */
export function withTemplate(rule: AgencyAutomationRule, template: AgencyIntegrationTemplate): AgencyAutomationRule {
  const before = whatsappAction(rule).variables;
  const variables: Record<string, AgencyAutomationVariableSource> = {};
  for (const key of parameterKeys(template)) variables[key] = before[key] ?? UNMAPPED;
  return withAction(rule, { template_name: template.name, language: template.language, variables });
}

/** The template a rule names, among those read (name and language both), or undefined. */
export function templateOf(
  rule: AgencyAutomationRule,
  templates: readonly AgencyIntegrationTemplate[],
): AgencyIntegrationTemplate | undefined {
  const a = whatsappAction(rule);
  return templates.find((t) => t.name === a.template_name && t.language === a.language);
}

/** One template's key in the picker. */
export function templateKey(t: { name: string; language: string }): string {
  return `${t.name}\u0000${t.language}`;
}

/** The catalogue entries a rule on `trigger` may use (MV65: the server lists each entry's triggers). */
export function catalogueFor(
  catalogue: readonly AgencyAutomationVariableCatalogueEntry[],
  trigger: string,
): AgencyAutomationVariableCatalogueEntry[] {
  return catalogue.filter((entry) => entry.triggers.includes(trigger));
}

/** The variable-map select's value for a source: `contact`, `literal`, `fact:<fact>`, or `` for one not mapped yet. */
export type SourceChoice = string;

export function choiceOf(source: AgencyAutomationVariableSource | undefined, literalChosen: boolean): SourceChoice {
  if (!source) return '';
  if (source.source === 'contact_field') return 'contact';
  if (source.source === 'fact') return `fact:${source.fact}`;
  return source.value === '' && !literalChosen ? '' : 'literal';
}

/** The source a choice makes, keeping what the row already had where it is the same kind. */
export function sourceOfChoice(choice: SourceChoice, before: AgencyAutomationVariableSource | undefined): AgencyAutomationVariableSource {
  if (choice === 'contact') return before?.source === 'contact_field' ? before : { source: 'contact_field', field: '' };
  if (choice === 'literal') return before?.source === 'literal' ? before : { source: 'literal', value: '' };
  if (choice.startsWith('fact:')) return { source: 'fact', fact: choice.slice(5) as never };
  return UNMAPPED;
}

// ── The rules following the buttons ──────────────────────────────────────────

/**
 * The row each WhatsApp rule follows, by rule id: positions, kept in step through removals and
 * moves, as the automatic-outcome mapping's rows are (`followCatalogEdit`'s `MappedRows`).
 */
export type RuleRows = Readonly<Record<string, number>>;

/**
 * The rules after the buttons went from `before` to `after` by `edit` (MV90), and the row each
 * editable rule now follows. A rule's outcome is a button's code, and a new button's code follows
 * its name: a rename that moves a code moves the editable rules of THAT row with it, so a message
 * never stays behind on a code no button has. The row is the identity, not the code, so a rule
 * follows its row through every keystroke, even past a code another button has: typing "Paid
 * later" into "Will pay" while a "Paid" button exists passes through `paid` and carries the message
 * on to `paid_later`, never leaving it on "Paid". A rule follows the row it followed last while that
 * row still holds its code, otherwise the first row with it (a rule just loaded or added); one whose
 * row is not known for sure (no row held) and whose code another button still has after the edit
 * stays where it is. A button removed takes its editable rules with it (said on the button before it
 * goes), unless another button still has the code. An editable rule is a WhatsApp message or an
 * automation after one outcome (MV146), and both follow their row. Every other rule (one over
 * several outcomes, MV86) is left exactly as it is: when its outcome goes, the save is held on it,
 * and the supervisor removes it or puts the button back.
 *
 * An "After each call" rule's `outcome_code` conditions name buttons too (MV177): each code follows
 * its button's row the same way. A button removed is taken off a list that still names another
 * outcome; the last one named stays, and holds the save until another is picked, because a condition
 * dropped with it would run the rule after every call.
 */
export function followCatalogEditRuleRows(
  rules: readonly AgencyAutomationRule[],
  before: readonly AgencyDispositionEntry[],
  after: readonly AgencyDispositionEntry[],
  edit: CatalogEdit,
  rows: RuleRows = {},
): { rules: AgencyAutomationRule[]; rows: RuleRows } {
  const nextRows: Record<string, number> = {};
  if (rules.length === 0) return { rules: rules as AgencyAutomationRule[], rows: nextRows };
  const has = (code: string) => after.some((d) => d.code === code);
  let changed = false;
  const next: AgencyAutomationRule[] = [];
  for (const rule of rules) {
    const target = targetOf(rule);
    if (target?.kind === 'finished') {
      const followed = followConditionCodes(rule, before, after, edit, rows, nextRows);
      if (followed !== rule) changed = true;
      next.push(followed);
      continue;
    }
    if (target === null || target.kind !== 'code') {
      next.push(rule);
      continue;
    }
    const code = target.code;
    const held = Object.hasOwn(rows, rule.id) ? rows[rule.id] : undefined;
    const known = held !== undefined && before[held]?.code === code;
    const row = known ? held : before.findIndex((d) => d.code === code);
    if (row === -1) {
      // A code no button has: not the editor's, kept as it is.
      next.push(rule);
      continue;
    }
    const moved = rowAfterEdit(row, edit);
    if (moved === null) {
      // Its button removed: it goes with it, unless another button still has the code.
      if (has(code)) {
        next.push(rule);
        nextRows[rule.id] = after.findIndex((d) => d.code === code);
      } else {
        changed = true;
      }
      continue;
    }
    const entry = after[moved];
    if (!entry || entry.code === code || (!known && has(code))) {
      next.push(rule);
      nextRows[rule.id] = entry && entry.code === code ? moved : after.findIndex((d) => d.code === code);
      continue;
    }
    changed = true;
    next.push({ ...rule, trigger: { kind: 'call.dispositioned' as const, codes: [entry.code] } });
    nextRows[rule.id] = moved;
  }
  return { rules: changed ? next : (rules as AgencyAutomationRule[]), rows: nextRows };
}

/** The buttons' codes named in `rule`'s `outcome_code` conditions, following their rows through `edit` (MV177). */
function followConditionCodes(
  rule: AgencyAutomationRule,
  before: readonly AgencyDispositionEntry[],
  after: readonly AgencyDispositionEntry[],
  edit: CatalogEdit,
  rows: RuleRows,
  nextRows: Record<string, number>,
): AgencyAutomationRule {
  let changed = false;
  const has = (code: string) => after.some((d) => d.code === code);
  /** What `code` is now and the row it follows (null: no button's), or null when its button is gone. */
  const follow = (code: string, key: string): { code: string; row: number | null } | null => {
    const held = Object.hasOwn(rows, key) ? rows[key] : undefined;
    const known = held !== undefined && before[held]?.code === code;
    const row = known ? held : before.findIndex((d) => d.code === code);
    if (row === -1) return { code, row: null }; // An unanswered call's own outcome, or no outcome saved.
    const moved = rowAfterEdit(row, edit);
    if (moved === null) return has(code) ? { code, row: after.findIndex((d) => d.code === code) } : null;
    const entry = after[moved];
    if (!entry || (!known && entry.code !== code && has(code))) return { code, row: null };
    return { code: entry.code, row: moved };
  };
  const conditions = (rule.conditions ?? []).map((condition, c) => {
    if (condition.fact !== 'outcome_code' || condition.value === undefined) return condition;
    // Followed by its place in the list, so a name typed past another button's never merges the two.
    const at = `${rule.id}#${c}`;
    const codes = (Array.isArray(condition.value) ? condition.value : [condition.value]).map(String);
    const followed = codes.map((code, i) => follow(code, `${at}#${i}`));
    const left = followed.filter((f) => f !== null);
    // The last outcome named stays though its button went: the condition holds the save (see above).
    const now = left.length > 0 ? left : codes.map((code) => ({ code, row: null }));
    now.forEach(({ row }, i) => {
      if (row !== null) nextRows[`${at}#${i}`] = row;
    });
    const value = now.map(({ code }) => code);
    if (value.length === codes.length && value.every((code, i) => code === codes[i])) return condition;
    changed = true;
    return { ...condition, value: Array.isArray(condition.value) ? value : value[0]! };
  });
  return changed ? { ...rule, conditions } : rule;
}

/**
 * The rules once the buttons were replaced whole (a starting point, MV90): the editable rules
 * whose button is gone are dropped with it; the rest are kept as they are. A rule still on the
 * conditions a new one starts with (MV182) starts again on the new buttons, so it is not held for
 * outcomes nobody chose by hand.
 */
export function rulesAfterButtonsReplaced(
  rules: readonly AgencyAutomationRule[],
  before: readonly AgencyDispositionEntry[],
  after: readonly AgencyDispositionEntry[],
): AgencyAutomationRule[] {
  const kept = rules.filter((rule) => {
    if (!isEditableRule(rule, before)) return true;
    const code = codeOf(rule);
    return code === null || after.some((d) => d.code === code);
  });
  return kept.map((rule) => (isFinishedRule(rule) && areSpokenToConditions(rule.conditions, before)
    ? { ...rule, conditions: spokenToConditions(after) }
    : rule));
}

/**
 * A template's rules once its outcomes were filled in (MV35's rule, kept by the console): each rule
 * naming a code the outcomes lack is left out, as the server's fill-in leaves it out.
 */
export function rulesTheCatalogCanFire(
  rules: readonly AgencyAutomationRule[],
  dispositions: readonly AgencyDispositionEntry[],
): AgencyAutomationRule[] {
  const missing = new Set(rulesWithMissingCodes(rules, dispositions).map((m) => m.index));
  return missing.size === 0 ? [...rules] : rules.filter((_, i) => !missing.has(i));
}

function codeOf(rule: AgencyAutomationRule): string | null {
  const t = targetOf(rule);
  return t?.kind === 'code' ? t.code : null;
}

/** How many rules of each kind: a button's WhatsApp messages and automations, said apart. */
export interface RuleKindCounts {
  whatsapp: number;
  automations: number;
}

export const NO_RULE_COUNTS: RuleKindCounts = Object.freeze({ whatsapp: 0, automations: 0 });

function countKinds(rules: readonly AgencyAutomationRule[]): RuleKindCounts {
  let whatsapp = 0;
  let automations = 0;
  for (const rule of rules) {
    if (rule.action.kind === 'run_automation') automations += 1;
    else whatsapp += 1;
  }
  return { whatsapp, automations };
}

/** The editable rules naming `code`, by kind: said on a button before it is removed (MV90, MV146). */
export function messagesAfter(rules: readonly AgencyAutomationRule[], dispositions: readonly AgencyDispositionEntry[], code: string): RuleKindCounts {
  return countKinds(rulesFor(rules, { kind: 'code', code }).filter(({ rule }) => isEditableRule(rule, dispositions)).map(({ rule }) => rule));
}

/** The rules `before` has and `after` lacks, by kind: what a starting point takes away with the buttons (MV90). */
export function rulesDropped(before: readonly AgencyAutomationRule[], after: readonly AgencyAutomationRule[]): RuleKindCounts {
  const kept = new Set(after);
  return countKinds(before.filter((rule) => !kept.has(rule)));
}

/** "WhatsApp message and its automation", "2 WhatsApp messages": a button's rules, each kind said. */
export function rulesOnRemoveWords(counts: RuleKindCounts): string | null {
  const parts: string[] = [];
  if (counts.whatsapp > 0) parts.push(counts.whatsapp === 1 ? 'WhatsApp message' : `${counts.whatsapp} WhatsApp messages`);
  if (counts.automations > 0) parts.push(counts.automations === 1 ? 'automation' : `${counts.automations} automations`);
  return parts.length === 0 ? null : `Removing this button also removes its ${parts.join(' and its ')}.`;
}

/** " Their WhatsApp messages and automations go with them.": the starting point's question, each kind said. */
export function rulesDroppedWords(counts: RuleKindCounts): string {
  const parts: string[] = [];
  if (counts.whatsapp > 0) parts.push('WhatsApp messages');
  if (counts.automations > 0) parts.push('automations');
  return parts.length === 0 ? '' : ` Their ${parts.join(' and ')} go with them.`;
}

// ── What holds a save ────────────────────────────────────────────────────────

export const RULE_COPY = {
  pickConnection: 'Pick the WhatsApp number to send from.',
  pickTemplate: 'Pick a template.',
  unmapped: 'Pick what goes here, or type the text to send.',
  emptyText: 'Type the text to send.',
  pickColumn: 'Pick the column of the customer’s row.',
  textTooLong: `Keep the text to ${AGENCY_AUTOMATION_LIMITS.text_chars} characters.`,
  notOnTrigger: 'This is not known when a call is not answered. Pick something else.',
  staleParts: (parts: readonly string[]) =>
    `This message still fills ${parts.map((p) => `{{${p}}}`).join(', ')}, which the template no longer has, so MagickVoice would not send it. Pick another template and then this one again to update what goes in the message.`,
  tooMany: `A campaign can have up to ${AGENCY_AUTOMATION_LIMITS.rules_per_campaign} automation rules.`,
  pickAutomation: 'Pick the MagickVoice automation to start.',
  noCustomer: 'A campaign’s own change has no customer, so a column of the customer’s row cannot be used. Pick something else.',
  notOnCampaign: 'This is not known for this change of the campaign. Pick something else.',
  nameEmpty: 'Type a name for the value.',
  nameShape: AGENCY_AUTOMATION_VALUE_NAME_MESSAGE,
  nameTaken: 'This automation already gets a value with this name.',
  tooManyValues: `An automation can get up to ${AGENCY_AUTOMATION_LIMITS.variables_per_action} values.`,
} as const;

/** `automation_rules[2]`. */
export function ruleAt(index: number): string {
  return `automation_rules[${index}]`;
}

/**
 * Whether `path` is about the rules (`automation_rules…`), or with `index` about that one rule
 * (`automation_rules[2]`, `automation_rules[2].action…`, `automation_rules[2][…]`).
 */
export function isRulePath(path: string, index?: number): boolean {
  if (index === undefined) return path.startsWith('automation_rules');
  const at = ruleAt(index);
  return path === at || path.startsWith(`${at}.`) || path.startsWith(`${at}[`);
}

/** The messages about the rules only. */
export function onlyRuleErrors(errors: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(errors).filter(([path]) => isRulePath(path)));
}

/** Each code's first button, as the station files a code (the first entry with it). */
export function firstOfCode<T extends { code: string }>(dispositions: readonly T[]): T[] {
  return dispositions.filter((d, i) => dispositions.findIndex((e) => e.code === d.code) === i);
}

/**
 * What holds a save in the rules, keyed by body path as the server keys its refusal (MV89, MV91):
 * an outcome no button has, a WhatsApp rule with no number or no template, a parameter not mapped
 * (or mapped to an empty text or no column), a value an unanswered call does not have (MV65), and
 * more rules than a campaign may hold. A rule the editor does not edit is checked for its outcomes
 * only: the rest of it is the server's, as sent.
 *
 * With the templates read (`templates`, the editor's list once loaded), a rule whose template is
 * listed is checked against the TEMPLATE's parameters, not only the keys it stores: a parameter the
 * template needs that the rule does not map holds the save on its row, and a stored key the
 * template no longer has is said on the rule as a whole (`automation_rules[n]`, so it is seen, not
 * left on a row the editor does not show). Without the list, or a template not listed, the stored
 * keys are checked as before.
 */
export function automationRuleFindings(
  rules: readonly AgencyAutomationRule[],
  dispositions: readonly AgencyDispositionEntry[],
  templates: readonly AgencyIntegrationTemplate[] | null = null,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (rules.length > AGENCY_AUTOMATION_LIMITS.rules_per_campaign) errors['automation_rules'] = RULE_COPY.tooMany;
  for (const { index, codes, condition } of rulesWithMissingCodes(rules, dispositions)) {
    if (condition === undefined) errors[`${ruleAt(index)}.trigger.codes`] = missingCodesMessage(codes, dispositions);
    else errors[`${ruleAt(index)}.conditions[${condition}].value`] = CONDITION_COPY.gone(codes);
  }
  rules.forEach((rule, index) => {
    if (!isEditableRule(rule, dispositions)) return;
    const at = ruleAt(index);
    if (rule.action.kind === 'run_automation') {
      automationFindings(rule, rule.action, at, errors);
      if (isFinishedRule(rule)) {
        for (const [field, message] of Object.entries(conditionFindings(rule.conditions, at))) errors[field] ??= message;
      }
      return;
    }
    const action = whatsappAction(rule);
    if (action.connection_id.trim() === '') errors[`${at}.action.connection_id`] = RULE_COPY.pickConnection;
    if (action.template_name.trim() === '') errors[`${at}.action.template_name`] = RULE_COPY.pickTemplate;
    const template = templates && action.template_name !== '' ? templateOf(rule, templates) : undefined;
    if (template) {
      const needed = parameterKeys(template);
      for (const key of needed) {
        if (!Object.hasOwn(action.variables, key)) errors[`${at}.action.variables.${key}`] = RULE_COPY.unmapped;
      }
      const stale = Object.keys(action.variables).filter((key) => !needed.includes(key));
      if (stale.length > 0) errors[at] = RULE_COPY.staleParts(stale);
    }
    for (const [key, source] of Object.entries(action.variables)) {
      if (template && !parameterKeys(template).includes(key)) continue;
      const problem = sourceProblem(source, rule.trigger.kind);
      if (problem) errors[`${at}.action.variables.${key}`] = problem;
    }
  });
  return errors;
}

/** What is wrong with one value's source on a rule with `trigger`, or null (MV27, MV65, MV132). */
function sourceProblem(source: AgencyAutomationVariableSource, trigger: string): string | null {
  if (source.source === 'literal') {
    if (source.value.trim() === '') return RULE_COPY.unmapped;
    if (source.value.length > AGENCY_AUTOMATION_LIMITS.text_chars) return RULE_COPY.textTooLong;
    return null;
  }
  if (source.source === 'contact_field') {
    // A campaign's own change has no call and no customer (MV26).
    if (isCampaignTriggerKind(trigger)) return RULE_COPY.noCustomer;
    return source.field.trim() === '' ? RULE_COPY.pickColumn : null;
  }
  if (factAllowedOn(source.fact, trigger)) return null;
  return isCampaignTriggerKind(trigger) ? RULE_COPY.notOnCampaign : RULE_COPY.notOnTrigger;
}

/**
 * An automation rule's findings (MV140, MV142, MV145): an automation picked, each value's name a
 * rule may use and its source on the rule's trigger (on a campaign trigger only the campaign's own
 * facts: its name, what it did, and on a pause why, `factAllowedOn`), at most 20 values.
 */
function automationFindings(
  rule: AgencyAutomationRule,
  action: AgencyAutomationRunAction,
  at: string,
  errors: Record<string, string>,
): void {
  if (action.automation_id.trim() === '') errors[`${at}.action.automation_id`] = RULE_COPY.pickAutomation;
  const entries = Object.entries(action.variables);
  if (entries.length > AGENCY_AUTOMATION_LIMITS.variables_per_action) errors[`${at}.action.variables`] = RULE_COPY.tooManyValues;
  // A value's name is judged when it is added (`automationVariableNameProblem`, MV142); a name a
  // rule already holds is kept as it is, so a stored phase-2 name (`header.x`) never holds a save
  // (MV142 amended: the server keeps it too).
  for (const [key, source] of entries) {
    const field = `${at}.action.variables.${key}`;
    const problem = sourceProblem(source, rule.trigger.kind);
    if (problem) errors[field] = problem;
  }
  const often = frequencyProblem(rule.frequency);
  if (often) errors[`${at}.frequency.hours`] = often;
}

function missingCodesMessage(codes: readonly string[], dispositions: readonly AgencyDispositionEntry[]): string {
  void dispositions;
  const named = codes.map((c) => `‘${c}’`).join(', ');
  return `This rule fires on ${named}, which this campaign’s buttons no longer have. Remove the rule, or add the button back.`;
}

// ── Where a refusal lands ────────────────────────────────────────────────────

/** The fields of one rule's editor, by the keys it marks: see {@link ruleFieldMessages}. */
export interface RuleFieldKeys {
  rule: string;
  trigger: string;
  automation: string;
  connection: string;
  template: string;
  variable: (key: string) => string;
  enabled: string;
  name: string;
  frequency: string;
  condition: (index: number) => string;
}

export function ruleFieldKeys(index: number): RuleFieldKeys {
  const at = ruleAt(index);
  return {
    rule: at,
    trigger: `${at}.trigger`,
    automation: `${at}.action.automation_id`,
    connection: `${at}.action.connection_id`,
    template: `${at}.action.template_name`,
    variable: (key) => `${at}.action.variables.${key}`,
    enabled: `${at}.enabled`,
    name: `${at}.name`,
    frequency: `${at}.frequency`,
    condition: (i) => `${at}.conditions[${i}]`,
  };
}

/**
 * The messages about rule `index` (live findings and the server's refusal, by body path), each on
 * the field of its editor that fixes it (MV92): a variable's (`…variables.header.name.fact`) on its
 * parameter's row, the longest key that matches; the template's name and its language on the
 * template; the trigger's on the rule's outcome line; the name and the switch on theirs; anything
 * else (the id, the call types, the action's kind) on the rule as a whole. A condition's lands on its
 * line, and how often on its choice, where the editor shows them (`shown`); on the rule elsewhere.
 * Two messages for one field are joined.
 */
export function ruleFieldMessages(
  messages: Readonly<Record<string, string>>,
  index: number,
  variableKeys: readonly string[],
  shown: { conditions?: number; frequency?: boolean } = {},
): Record<string, string> {
  const at = ruleAt(index);
  const keys = ruleFieldKeys(index);
  const byLength = [...variableKeys].sort((a, b) => b.length - a.length);
  const out: Record<string, string> = {};
  const put = (field: string, message: string) => {
    out[field] = out[field] && out[field] !== message ? `${out[field]} ${message}` : message;
  };
  for (const [path, message] of Object.entries(messages)) {
    if (!isRulePath(path, index)) continue;
    const rest = path.slice(at.length);
    if (rest.startsWith('.action.variables.')) {
      const tail = rest.slice('.action.variables.'.length);
      const key = byLength.find((k) => tail === k || tail.startsWith(`${k}.`));
      // A part the editor shows no row for (one the template no longer has) is said on the rule.
      if (key === undefined) put(keys.rule, message);
      else put(keys.variable(key), message);
    } else if (rest === '.action.automation_id') put(keys.automation, message);
    else if (rest === '.action.connection_id') put(keys.connection, message);
    else if (rest === '.action.template_name' || rest === '.action.language') put(keys.template, message);
    else if (rest.startsWith('.trigger')) put(keys.trigger, message);
    else if (rest === '.enabled') put(keys.enabled, message);
    else if (rest === '.name') put(keys.name, message);
    else if (rest.startsWith('.frequency') && shown.frequency) put(keys.frequency, message);
    else {
      const condition = /^\.conditions\[(\d+)\]/.exec(rest);
      const line = condition ? Number(condition[1]) : null;
      put(line !== null && line < (shown.conditions ?? 0) ? keys.condition(line) : keys.rule, message);
    }
  }
  return out;
}

/**
 * The server's refusal as it stands for the rules now (MV92): its keys name rules by index, as the
 * rules were when it came (`rulesThen`). A rule edited or removed since (no longer the same object)
 * loses its refusal; a rule only moved by a removal before it keeps its refusal under its new
 * index, so a stale refusal never lands on another rule. Every other key is kept as it is. The
 * same object when nothing changed.
 */
export function refusalForRulesNow(
  errors: Readonly<Record<string, string>>,
  rulesThen: readonly AgencyAutomationRule[],
  rulesNow: readonly AgencyAutomationRule[],
): Record<string, string> {
  if (rulesThen === rulesNow) return errors as Record<string, string>;
  let changed = false;
  const out: Record<string, string> = {};
  for (const [path, message] of Object.entries(errors)) {
    const index = ruleIndexOf(path);
    if (index === null) {
      out[path] = message;
      continue;
    }
    const rule = rulesThen[index];
    const now = rule === undefined ? -1 : rulesNow.indexOf(rule);
    if (now === index) {
      out[path] = message;
      continue;
    }
    changed = true;
    if (now !== -1) out[`${ruleAt(now)}${path.slice(ruleAt(index).length)}`] = message;
  }
  return changed ? out : (errors as Record<string, string>);
}

/** The rule index a body path names (`automation_rules[3].action…` → 3), or null. */
export function ruleIndexOf(path: string): number | null {
  const m = /^automation_rules\[(\d+)\]/.exec(path);
  return m ? Number(m[1]) : null;
}

// ── Words ─────────────────────────────────────────────────────────────────────

/** Why a template cannot be sent by a rule, in plain words (MV79's reasons). */
export const UNSENDABLE_WORDS: Readonly<Record<AgencyIntegrationTemplateUnsendableReason, string>> = {
  not_approved: 'Not approved by WhatsApp yet, so it cannot be sent.',
  media_required: 'Needs a picture, video, file or location, which an automatic message cannot add.',
};

/** Short form, in the picker's option. */
export const UNSENDABLE_SHORT: Readonly<Record<AgencyIntegrationTemplateUnsendableReason, string>> = {
  not_approved: 'not approved yet',
  media_required: 'needs a picture or file',
};

/** Language codes in words; any other code is shown as it is. */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: 'English',
  en_US: 'English (US)',
  en_GB: 'English (UK)',
  en_IN: 'English (India)',
  hi: 'Hindi',
  bn: 'Bengali',
  gu: 'Gujarati',
  kn: 'Kannada',
  ml: 'Malayalam',
  mr: 'Marathi',
  pa: 'Punjabi',
  ta: 'Tamil',
  te: 'Telugu',
  ur: 'Urdu',
};

function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

/** A template as the picker names it: "payment_thanks (English)". */
export function templateLabel(t: { name: string; language: string }): string {
  return `${t.name} (${languageName(t.language)})`;
}

/** A WhatsApp number as the picker names it: "Collections · +91 98765 43210". */
export function connectionLabel(c: AgencyIntegrationConnection): string {
  return c.phone_number ? `${c.name} · ${c.phone_number}` : c.name;
}

/** Why an automation cannot be picked, in plain words (MV141). */
export const UNSELECTABLE_WORDS: Readonly<Record<AgencyIntegrationAutomationUnselectableReason, string>> = {
  paused: 'Switch it on in MagickVoice so Agency can use it.',
  draft: 'This automation is still a draft in MagickVoice, so it does not run until it is published there.',
  not_active: 'This automation is not active in MagickVoice, so it does not run until it is.',
  invalid_id: 'This automation’s id has characters a rule cannot use, so it cannot be started from here. Ask MagickVoice about it.',
};

/** Short form, in the picker's option. */
export const UNSELECTABLE_SHORT: Readonly<Record<AgencyIntegrationAutomationUnselectableReason, string>> = {
  paused: 'paused',
  draft: 'draft',
  not_active: 'not active',
  invalid_id: 'its id cannot be used',
};

/**
 * What a rule does, in one line, for a button's summary: "Then sends WhatsApp ‘payment_thanks’",
 * "Then starts the MagickVoice automation ‘Thank payers’" (its name where the list was read,
 * `automationName`, else the one the rule keeps; with neither, "a MagickVoice automation", MV181).
 */
export function ruleSummary(rule: AgencyAutomationRule, automationName?: (id: string) => string | null): string {
  if (rule.action.kind === 'run_automation') {
    const name = automationNameOf(rule.action, automationName);
    const what = name !== null ? `the MagickVoice automation ‘${name}’` : `a MagickVoice automation${rule.action.automation_id ? '' : ' (not set up yet)'}`;
    return rule.enabled ? `Then starts ${what}.` : `Would start ${what}, but it is switched off.`;
  }
  const a = whatsappAction(rule);
  const what = a.template_name ? `WhatsApp ‘${a.template_name}’` : 'a WhatsApp message (not set up yet)';
  return rule.enabled ? `Then sends ${what}.` : `Would send ${what}, but it is switched off.`;
}

/**
 * An "After each call" rule as one sentence (MV176): "When any call finishes, if Outcome is ‘Will
 * pay’ and Try number is at least 2: run ‘Dues follow-up’. Once per contact in this campaign."
 */
export function finishedRuleSentence(
  rule: AgencyAutomationRule,
  dispositions: readonly AgencyDispositionEntry[],
  automationName?: (id: string) => string | null,
): string {
  const action = automationAction(rule);
  const only = conditionsWords(rule.conditions, dispositions);
  const name = automationNameOf(action, automationName);
  const what = name !== null ? `run ‘${name}’` : action.automation_id ? 'run a MagickVoice automation' : 'run an automation (not picked yet)';
  return `When any call finishes${only ? `, if ${only}` : ''}: ${what}. ${frequencyWords(rule.frequency)}.`;
}
