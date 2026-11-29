import {
  AGENCY_AUTOMATION_LIMITS,
  type AgencyAutomationRule,
  type AgencyAutomationVariableSource,
  type AgencyAutomationWhatsappAction,
} from '@magick-agency/contracts/agency';
import type { AgencyAutoDispositionOutcome, AgencyDispositionEntry } from '../../types/agency-campaign';
import type {
  AgencyAutomationVariableCatalogueEntry,
  AgencyIntegrationConnection,
  AgencyIntegrationTemplate,
  AgencyIntegrationTemplateUnsendableReason,
} from '../../types/integrations';
import type { CatalogEdit } from '../agencyCampaignConfigForm';
import { factAllowedOn, rulesWithMissingCodes } from '@magick-agency/domain/automation-rules';

/**
 * The rule editor's form rules (`docs/integrations.md` MV85–MV94, `docs/campaign-setup.md`
 * CS22–CS25): which stored rules the console edits, a new rule, a template picked, the rules
 * following an edit of the buttons, what holds a save, and where a refusal's key lands. Pure: the
 * components are in `components/agency/automations/`.
 *
 * The editor writes the existing model (MV20–MV27) and nothing else: one rule per message, its
 * trigger naming ONE outcome (a button's code, or one unanswered outcome), its action a
 * `whatsapp_template`. Every other rule (a `run_automation`, which is phase 3's, MV75; a rule over
 * several outcomes; a campaign trigger; a code no button has) is shown as it is and saved as it is.
 */

/** What one editable rule is about: a button (by its code), or one outcome of an unanswered call. */
export type RuleTarget =
  | { kind: 'code'; code: string }
  | { kind: 'unanswered'; outcome: AgencyAutoDispositionOutcome };

/** A rule with its place in the campaign's list: refusal keys and findings are by that place. */
export interface IndexedRule {
  rule: AgencyAutomationRule;
  index: number;
}

/** The one outcome a WhatsApp rule names, or null when it is not one this editor edits (MV85). */
export function targetOf(rule: AgencyAutomationRule): RuleTarget | null {
  if (rule.action.kind !== 'whatsapp_template') return null;
  const t = rule.trigger;
  if (t.kind === 'call.dispositioned') return t.codes.length === 1 ? { kind: 'code', code: t.codes[0]! } : null;
  if (t.kind === 'call.unanswered') return t.outcomes.length === 1 ? { kind: 'unanswered', outcome: t.outcomes[0]! } : null;
  return null;
}

/** Whether the console edits `rule` here: a WhatsApp message after one button these buttons have, or one unanswered outcome. */
export function isEditableRule(rule: AgencyAutomationRule, dispositions: readonly AgencyDispositionEntry[]): boolean {
  const target = targetOf(rule);
  if (target === null) return false;
  return target.kind === 'unanswered' || dispositions.some((d) => d.code === target.code);
}

/** The rules about `target`, in list order, each with its index. */
export function rulesFor(rules: readonly AgencyAutomationRule[], target: RuleTarget): IndexedRule[] {
  const out: IndexedRule[] = [];
  rules.forEach((rule, index) => {
    const t = targetOf(rule);
    if (t === null || t.kind !== target.kind) return;
    if (t.kind === 'code' ? t.code === (target as { code: string }).code : t.outcome === (target as { outcome: string }).outcome) {
      out.push({ rule, index });
    }
  });
  return out;
}

/** The rules the console does not edit (shown read-only, kept as they are, MV86). */
export function otherRules(rules: readonly AgencyAutomationRule[], dispositions: readonly AgencyDispositionEntry[]): IndexedRule[] {
  return rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => !isEditableRule(rule, dispositions));
}

/** A new rule's id (MV20): a UUID, which fits `[a-z0-9_-]{1,40}`. Made once, and kept on every edit. */
export function newRuleId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // No `randomUUID` (an old browser): 32 random hex digits, still unique enough for one campaign's 20.
  let out = 'wa_';
  for (let i = 0; i < 32; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/** "WhatsApp after Will pay": the rule's name in the run log, at most 80 characters. */
export function defaultRuleName(what: string): string {
  return `WhatsApp after ${what.trim() || 'this outcome'}`.slice(0, AGENCY_AUTOMATION_LIMITS.rule_name_chars);
}

/** A new, empty WhatsApp rule about `target`: on, a campaign call, nothing picked yet (MV87). */
export function newWhatsappRule(target: RuleTarget, what: string, id: string = newRuleId()): AgencyAutomationRule {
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
export function parameterKeys(template: AgencyIntegrationTemplate): string[] {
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

/** Where row `row` is after `edit`, or `null` when the edit removed it. */
function rowAfterEdit(row: number, edit: CatalogEdit): number | null {
  if (edit.type === 'remove') {
    if (row === edit.index) return null;
    return row > edit.index ? row - 1 : row;
  }
  if (edit.type === 'move') {
    const target = edit.index + edit.delta;
    if (row === edit.index) return target;
    if (row === target) return edit.index;
  }
  return row;
}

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
 * goes), unless another button still has the code. Every other rule is left exactly as it is, a
 * `run_automation` above all (MV75): when its outcome goes, the save is held on it, and the
 * supervisor removes it or puts the button back.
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

/** {@link followCatalogEditRuleRows} with no rows held: each rule's row read from its code. */
export function followCatalogEditRules(
  rules: readonly AgencyAutomationRule[],
  before: readonly AgencyDispositionEntry[],
  after: readonly AgencyDispositionEntry[],
  edit: CatalogEdit,
): AgencyAutomationRule[] {
  return followCatalogEditRuleRows(rules, before, after, edit).rules;
}

/**
 * The rules once the buttons were replaced whole (a starting point, MV90): the editable rules
 * whose button is gone are dropped with it; the rest are kept as they are.
 */
export function rulesAfterButtonsReplaced(
  rules: readonly AgencyAutomationRule[],
  before: readonly AgencyDispositionEntry[],
  after: readonly AgencyDispositionEntry[],
): AgencyAutomationRule[] {
  return rules.filter((rule) => {
    if (!isEditableRule(rule, before)) return true;
    const code = codeOf(rule);
    return code === null || after.some((d) => d.code === code);
  });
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

/** How many editable WhatsApp rules name `code`: said on a button before it is removed. */
export function messagesAfter(rules: readonly AgencyAutomationRule[], dispositions: readonly AgencyDispositionEntry[], code: string): number {
  return rulesFor(rules, { kind: 'code', code }).filter(({ rule }) => isEditableRule(rule, dispositions)).length;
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
} as const;

/** `automation_rules[2]`. */
export function ruleAt(index: number): string {
  return `automation_rules[${index}]`;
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
  for (const { index, codes } of rulesWithMissingCodes(rules, dispositions)) {
    errors[`${ruleAt(index)}.trigger.codes`] = missingCodesMessage(codes, dispositions);
  }
  rules.forEach((rule, index) => {
    if (!isEditableRule(rule, dispositions)) return;
    const at = ruleAt(index);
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
      const field = `${at}.action.variables.${key}`;
      if (source.source === 'literal') {
        if (source.value.trim() === '') errors[field] = RULE_COPY.unmapped;
        else if (source.value.length > AGENCY_AUTOMATION_LIMITS.text_chars) errors[field] = RULE_COPY.textTooLong;
      } else if (source.source === 'contact_field') {
        if (source.field.trim() === '') errors[field] = RULE_COPY.pickColumn;
      } else if (!factAllowedOn(source.fact, rule.trigger.kind)) {
        errors[field] = RULE_COPY.notOnTrigger;
      }
    }
  });
  return errors;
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
  connection: string;
  template: string;
  variable: (key: string) => string;
  enabled: string;
  name: string;
}

export function ruleFieldKeys(index: number): RuleFieldKeys {
  const at = ruleAt(index);
  return {
    rule: at,
    trigger: `${at}.trigger`,
    connection: `${at}.action.connection_id`,
    template: `${at}.action.template_name`,
    variable: (key) => `${at}.action.variables.${key}`,
    enabled: `${at}.enabled`,
    name: `${at}.name`,
  };
}

/**
 * The messages about rule `index` (live findings and the server's refusal, by body path), each on
 * the field of its editor that fixes it (MV92): a variable's (`…variables.header.name.fact`) on its
 * parameter's row, the longest key that matches; the template's name and its language on the
 * template; the trigger's on the rule's outcome line; the name and the switch on theirs; anything
 * else (the id, the call types, a condition, the action's kind) on the rule as a whole. Two
 * messages for one field are joined.
 */
export function ruleFieldMessages(
  messages: Readonly<Record<string, string>>,
  index: number,
  variableKeys: readonly string[],
): Record<string, string> {
  const at = ruleAt(index);
  const keys = ruleFieldKeys(index);
  const byLength = [...variableKeys].sort((a, b) => b.length - a.length);
  const out: Record<string, string> = {};
  const put = (field: string, message: string) => {
    out[field] = out[field] && out[field] !== message ? `${out[field]} ${message}` : message;
  };
  for (const [path, message] of Object.entries(messages)) {
    if (path !== at && !path.startsWith(`${at}.`) && !path.startsWith(`${at}[`)) continue;
    const rest = path.slice(at.length);
    if (rest.startsWith('.action.variables.')) {
      const tail = rest.slice('.action.variables.'.length);
      const key = byLength.find((k) => tail === k || tail.startsWith(`${k}.`));
      // A part the editor shows no row for (one the template no longer has) is said on the rule.
      if (key === undefined) put(keys.rule, message);
      else put(keys.variable(key), message);
    } else if (rest === '.action.connection_id') put(keys.connection, message);
    else if (rest === '.action.template_name' || rest === '.action.language') put(keys.template, message);
    else if (rest.startsWith('.trigger')) put(keys.trigger, message);
    else if (rest === '.enabled') put(keys.enabled, message);
    else if (rest === '.name') put(keys.name, message);
    else put(keys.rule, message);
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

/** Whether any message is about rule `index`. */
export function hasRuleMessage(messages: Readonly<Record<string, string>>, index: number): boolean {
  const at = ruleAt(index);
  return Object.keys(messages).some((path) => path === at || path.startsWith(`${at}.`));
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

export function languageName(code: string): string {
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

/** What a rule sends, in one line, for a button's summary: "Sends WhatsApp ‘payment_thanks’". */
export function ruleSummary(rule: AgencyAutomationRule): string {
  const a = whatsappAction(rule);
  const what = a.template_name ? `WhatsApp ‘${a.template_name}’` : 'a WhatsApp message (not set up yet)';
  return rule.enabled ? `Then sends ${what}.` : `Would send ${what}, but it is switched off.`;
}
