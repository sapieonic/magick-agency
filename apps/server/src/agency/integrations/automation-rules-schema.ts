/**
 * The shape of a campaign's automation rules (`agency_campaigns.automation_rules`, 0079;
 * `docs/integrations.md` §6, MV20–MV29), as zod, and its issues keyed by the campaign's own field
 * paths (`automation_rules[2].trigger.codes[0]`), the way every campaign setting's refusal is
 * keyed (`CampaignConfigIssue`).
 *
 * Shape only, plus the rules that need nothing but the rule itself: ids unique in the list, codes
 * and outcomes each once, what a campaign trigger may hold (no conditions, no WhatsApp message, no
 * call facts), and that a call trigger never reads `transition`. Whether a `call.dispositioned`
 * code is in the campaign's outcome list is the cross-field rule of `campaign-config.ts`
 * (`validateAutomationRules`), which runs this first.
 *
 * Here rather than in the contract (MV28): the contract is types and `as const` lists with no
 * runtime dependency, and both web UIs import it; the lists and limits this reads are the
 * contract's, so the two cannot drift.
 */
import { z } from 'zod';
import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  AGENCY_AUTOMATION_ACTION_KINDS,
  AGENCY_AUTOMATION_CALL_TYPES,
  AGENCY_AUTOMATION_CALLBACK_BOOKED_VALUES,
  AGENCY_AUTOMATION_CONDITION_FACTS,
  AGENCY_AUTOMATION_CONDITION_OPS,
  AGENCY_AUTOMATION_FACTS,
  AGENCY_AUTOMATION_FREQUENCY_MODES,
  AGENCY_AUTOMATION_LIMITS as L,
  AGENCY_AUTOMATION_MISSING_VALUES,
  AGENCY_AUTOMATION_TRIGGER_KINDS,
  AGENCY_AUTOMATION_VARIABLE_SOURCES,
  AGENCY_AUTOMATION_EXTERNAL_ID_RE as EXTERNAL_ID_RE,
  AGENCY_AUTOMATION_VALUE_NAME_MESSAGE,
  AGENCY_AUTOMATION_VALUE_NAME_RE,
} from '@magick-agency/contracts/agency';
import { factAllowedOn, isCallTrigger, isCampaignFact, isPausedFact } from '@magick-agency/domain/automation-rules';
import { DISPOSITION_CODE_RE } from '../disposition-code.js';

/** A campaign config issue: the field path and the message (`campaign-config.ts`'s shape). */
export interface AutomationRuleIssue {
  field: string;
  message: string;
}

/** A rule id (MV20): lowercase letters, digits, `_` and `-`, so a uuid fits. */
export const AUTOMATION_RULE_ID_RE = new RegExp(`^[a-z0-9_-]{1,${L.rule_id_chars}}$`);
/**
 * A template's or automation's variable name: `1`, `first_name`, and (MV67) a template parameter's
 * `variable` key as MagickVoice lists it, `header.<key>` and `button.<index>.<key>`: up to three
 * dot-separated parts of letters, digits and `_`, at most {@link L.variable_name_chars} in all. An
 * automation's own names are narrower still (`AGENCY_AUTOMATION_VALUE_NAME_RE`, MV142).
 */
export const VARIABLE_NAME_RE = new RegExp(`^(?=.{1,${L.variable_name_chars}}$)[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+){0,2}$`);
/** A WhatsApp template's name, as Meta allows it. */
const TEMPLATE_NAME_RE = new RegExp(`^[a-z0-9_]{1,${L.template_name_chars}}$`);
/** A WhatsApp language code: `en`, `en_US`, `hi`, `pt_BR`. */
const LANGUAGE_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** `a, b or c`. */
const orList = (list: readonly string[]): string =>
  list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;

/** One of `list`; anything else is refused with `message` (by default, the list). */
const oneOf = <T extends readonly [string, ...string[]]>(list: T, message = `must be one of: ${list.join(', ')}`) =>
  z.enum(list, { errorMap: () => ({ message }) });

/** A discriminated union on `key` whose unknown discriminator is refused with the list of `kinds`. */
const unionOf = <K extends string, O extends [z.ZodDiscriminatedUnionOption<K>, ...z.ZodDiscriminatedUnionOption<K>[]]>(
  key: K,
  kinds: readonly string[],
  options: O,
) => z.discriminatedUnion(key, options, {
  errorMap: (issue, ctx) => issue.code === 'invalid_union_discriminator' ? { message: `must be ${orList(kinds)}` } : { message: ctx.defaultError },
});

const text = z.string().min(1, 'must not be empty').max(L.text_chars, `must be at most ${L.text_chars} characters`);
const externalId = z.string().regex(EXTERNAL_ID_RE, `must be an id of the linked integration: letters, digits, _ and -, at most ${L.external_id_chars}`);

const callTypes = z.array(oneOf(AGENCY_AUTOMATION_CALL_TYPES, `must be one of: ${AGENCY_AUTOMATION_CALL_TYPES.join(', ')} (only campaign calls for now)`)).min(1, 'must name at least one call type');

const unique = <T>(list: readonly T[]): boolean => new Set(list).size === list.length;

const triggerSchema = unionOf('kind', AGENCY_AUTOMATION_TRIGGER_KINDS, [
  z.object({
    kind: z.literal('call.dispositioned'),
    codes: z.array(z.string().regex(DISPOSITION_CODE_RE, 'must be an outcome code'))
      .min(1, 'must name at least one outcome code')
      .max(L.codes_per_trigger, `at most ${L.codes_per_trigger} codes`)
      .refine(unique, 'each code once'),
  }).strict(),
  z.object({
    kind: z.literal('call.unanswered'),
    outcomes: z.array(oneOf(AGENCY_AUTO_DISPOSITION_OUTCOMES, `must be an unanswered outcome: ${AGENCY_AUTO_DISPOSITION_OUTCOMES.join(', ')}`)).min(1, 'must name at least one outcome').refine(unique, 'each outcome once'),
  }).strict(),
  // MV160: any call that finishes; its conditions narrow it.
  z.object({ kind: z.literal('call.finished') }).strict(),
  // The campaign triggers (`AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS`; a unit test holds the two equal).
  z.object({ kind: z.literal('campaign.paused') }).strict(),
  z.object({ kind: z.literal('campaign.stopped') }).strict(),
  z.object({ kind: z.literal('campaign.completed') }).strict(),
]);

const scalar = z.union([z.string().max(L.text_chars, `must be at most ${L.text_chars} characters`), z.number().finite()]);

/** Plain number text (`125000`, `-5`, `12.5`): what a saved condition holds; the roster's side may be formatted. */
const isNumberText = (v: unknown): boolean => typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim());
const isWhole = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** A number, or text that reads as one: what an amount is compared with. */
const isAmount = (v: unknown): boolean => typeof v === 'number' || isNumberText(v);
const isCode = (v: unknown): boolean => typeof v === 'string' && DISPOSITION_CODE_RE.test(v);

/** Why the value or op of a condition on what the call ended with (MV161) is refused, or null. */
function outcomeConditionProblem(c: { fact: string; op: string; value?: unknown }): [path: 'op' | 'value', message: string] | null {
  if (c.fact === 'outcome_code') {
    if (c.op !== 'in' && c.op !== 'eq' && c.op !== 'neq') return ['op', 'must be in, eq or neq for outcome_code'];
    if (c.op !== 'in') return isCode(c.value) ? null : ['value', 'must be one outcome code'];
    if (!Array.isArray(c.value) || !c.value.every(isCode)) return ['value', 'must be a list of outcome codes'];
    return unique(c.value) ? null : ['value', 'each code once'];
  }
  if (c.fact === 'promise_amount') {
    if (!['gte', 'lte', 'eq', 'exists'].includes(c.op)) return ['op', 'must be gte, lte, eq or exists for promise_amount'];
    if (c.op === 'exists') return c.value === undefined ? null : ['value', 'must be left out for exists'];
    return isAmount(c.value) ? null : ['value', 'must be a plain number, such as 125000'];
  }
  if (c.op !== 'eq') return ['op', 'must be eq for callback_booked'];
  return (AGENCY_AUTOMATION_CALLBACK_BOOKED_VALUES as readonly unknown[]).includes(c.value) ? null : ['value', 'must be yes or no'];
}

/**
 * One condition (MV25). A number fact (`attempt_number`, `talk_seconds`) takes `eq`, `neq`, `gte`,
 * `lte` with one whole number, or `in` with a list of them; never `exists` nor a `field`. A
 * `contact_field` names its `field` and takes `exists` (no value), `in` (a list), `gte` / `lte` (a
 * number, or text that reads as one) or `eq` / `neq` (one text or number). What the call ended with
 * (MV161): `outcomeConditionProblem`.
 */
const conditionSchema = z.object({
  fact: oneOf(AGENCY_AUTOMATION_CONDITION_FACTS),
  field: text.optional(),
  op: oneOf(AGENCY_AUTOMATION_CONDITION_OPS),
  value: z.union([scalar, z.array(scalar).min(1, 'must list at least one value').max(L.values_per_in, `at most ${L.values_per_in} values`)]).optional(),
}).strict().superRefine((c, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  const list = Array.isArray(c.value);
  if (c.fact !== 'contact_field') {
    if (c.field !== undefined) issue('field', `must be left out: ${c.fact} is a fact of the call, not a roster column`);
    if (c.fact !== 'attempt_number' && c.fact !== 'talk_seconds') {
      const problem = outcomeConditionProblem(c);
      if (problem) issue(...problem);
      return;
    }
    if (c.op === 'exists') issue('op', `cannot be exists: ${c.fact} is always there`);
    else if (c.op === 'in' ? !(list && (c.value as unknown[]).every(isWhole)) : !isWhole(c.value)) {
      issue('value', c.op === 'in' ? 'must be a list of whole numbers' : 'must be a whole number, 0 or more');
    }
    return;
  }
  if (c.field === undefined) issue('field', 'must name the roster column');
  const message = c.op === 'exists'
    ? (c.value === undefined ? null : 'must be left out for exists')
    : c.op === 'in'
      ? (list ? null : 'must be a list for in')
      : c.op === 'gte' || c.op === 'lte'
        ? (isAmount(c.value) ? null : 'must be a plain number, such as 125000')
        : (c.value !== undefined && !list ? null : 'must be one text or number');
  if (message) issue('value', message);
});

const sourceSchema = unionOf('source', AGENCY_AUTOMATION_VARIABLE_SOURCES, [
  z.object({ source: z.literal('contact_field'), field: text }).strict(),
  z.object({
    source: z.literal('fact'),
    fact: oneOf(AGENCY_AUTOMATION_FACTS),
  }).strict(),
  z.object({ source: z.literal('literal'), value: text }).strict(),
]);

const variablesSchema = z.record(z.string(), sourceSchema).superRefine((map, ctx) => {
  const names = Object.keys(map);
  if (names.length > L.variables_per_action) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `at most ${L.variables_per_action} variables` });
  }
  for (const name of names) {
    if (!VARIABLE_NAME_RE.test(name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: `is not a variable name: letters, digits and _ (or a template key such as header.name or button.0.code), at most ${L.variable_name_chars}` });
    }
  }
});

const actionSchema = unionOf('kind', AGENCY_AUTOMATION_ACTION_KINDS, [
  z.object({
    kind: z.literal('whatsapp_template'),
    connection_id: externalId,
    template_name: z.string().regex(TEMPLATE_NAME_RE, 'must be a WhatsApp template name: lowercase letters, digits and _'),
    language: z.string().regex(LANGUAGE_RE, 'must be a language code such as en, en_US or hi'),
    variables: variablesSchema,
  }).strict(),
  z.object({
    kind: z.literal('run_automation'),
    automation_id: externalId,
    // MV174: a label, optional; `storedAutomationRules` tidies it and decides which rules keep it.
    automation_name: z.string({ errorMap: () => ({ message: 'must be text' }) }).max(L.automation_name_chars, `must be at most ${L.automation_name_chars} characters`).optional(),
    variables: variablesSchema,
    // MV165.
    missing_values: oneOf(AGENCY_AUTOMATION_MISSING_VALUES).optional(),
  }).strict(),
]);

/** How often a rule may start its automation for one contact (MV162). */
const frequencySchema = unionOf('mode', AGENCY_AUTOMATION_FREQUENCY_MODES, [
  z.object({ mode: z.literal('every_call') }).strict(),
  z.object({ mode: z.literal('once_per_contact') }).strict(),
  z.object({
    mode: z.literal('once_in_hours'),
    hours: z.number({ errorMap: () => ({ message: `must be a whole number of hours, 1 to ${L.frequency_hours}` }) }).int().min(1).max(L.frequency_hours),
  }).strict(),
]);

const ruleSchema = z.object({
  id: z.string().regex(AUTOMATION_RULE_ID_RE, `must be an id: lowercase letters, digits, _ and -, at most ${L.rule_id_chars}`),
  name: z.string().min(1, 'must not be empty').max(L.rule_name_chars, `must be at most ${L.rule_name_chars} characters`).optional(),
  enabled: z.boolean({ errorMap: () => ({ message: 'must be true or false' }) }),
  call_types: callTypes,
  trigger: triggerSchema,
  conditions: z.array(conditionSchema).max(L.conditions_per_rule, `at most ${L.conditions_per_rule} conditions`).optional(),
  action: actionSchema,
  frequency: frequencySchema.optional(),
}).strict().superRefine((rule, ctx) => {
  const callTrigger = isCallTrigger(rule.trigger.kind);
  if (!callTrigger) {
    // MV26: a campaign event has no call and no customer.
    if ((rule.conditions ?? []).length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['conditions'], message: 'must be empty on a campaign trigger: there is no call to read' });
    }
    if (rule.action.kind === 'whatsapp_template') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['action', 'kind'], message: 'a campaign trigger cannot send a WhatsApp message: there is no customer to send it to. Use run_automation' });
    }
  }
  if (rule.frequency !== undefined && (!callTrigger || rule.action.kind !== 'run_automation')) {
    // MV162: a turn is a contact's, and only starting an automation takes one (a WhatsApp message has its own cap, MV53).
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['frequency'], message: 'must be left out: only a rule that starts an automation after a call can say how often' });
  }
  for (const [name, source] of Object.entries(rule.action.variables)) {
    const path = ['action', 'variables', name];
    // MV142's plain names for an automation are judged against the stored rules, not here
    // (`automationValueNameIssues`): a name phase 2 stored is kept as it is.
    if (!callTrigger && source.source === 'contact_field') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: 'a campaign trigger has no customer: use campaign_name, transition or a literal' });
    } else if (source.source === 'fact' && callTrigger && source.fact === 'transition') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'fact'], message: "'transition' is a campaign trigger's: a call has no transition" });
    } else if (source.source === 'fact' && isPausedFact(source.fact) && rule.trigger.kind !== 'campaign.paused') {
      // MV132: only a pause has a reason.
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'fact'], message: `'${source.fact}' is a pause's: use it on a campaign.paused rule` });
    } else if (source.source === 'fact' && !callTrigger && !isCampaignFact(source.fact)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'fact'], message: `'${source.fact}' is a call's: a campaign trigger has campaign_name, transition and, on a pause, pause_reason` });
    } else if (source.source === 'fact' && !factAllowedOn(source.fact, rule.trigger.kind)) {
      // MV65: an unanswered call has no notes, call-back or promise.
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'fact'], message: `'${source.fact}' is an outcome's: an unanswered call has none. Use it on a call.dispositioned or call.finished rule` });
    }
  }
});

export const automationRulesSchema = z.array(ruleSchema, { errorMap: () => ({ message: 'must be a list of automation rules' }) })
  .max(L.rules_per_campaign, `at most ${L.rules_per_campaign} rules`)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    rules.forEach((rule, i) => {
      if (seen.has(rule.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'id'], message: `'${rule.id}' is used by another rule: each rule needs its own id` });
      seen.add(rule.id);
    });
  });

/** `automation_rules[2].trigger.codes[0]` from zod's path. */
function fieldOf(path: ReadonlyArray<string | number>): string {
  let out = 'automation_rules';
  for (const part of path) out += typeof part === 'number' ? `[${part}]` : `.${part}`;
  return out;
}

/**
 * MV142 (amended): a `run_automation` rule's value names are plain (`[A-Za-z0-9_]`, at most 64):
 * MV67's dotted forms are a template's parameter keys, which an automation does not have. Phase 2's
 * shape took a dotted name on any action (`VARIABLE_NAME_RE`), so a stored rule may hold one: a name
 * `kept` already holds on the same rule (by id, a `run_automation` rule) is kept as it is; only a new
 * name, or one on a rule that did not have it, is refused. `rules` has passed the shape check.
 */
export function automationValueNameIssues(rules: unknown, kept: unknown): AutomationRuleIssue[] {
  if (!Array.isArray(rules)) return [];
  const keptNames = new Map<string, ReadonlySet<string>>();
  for (const k of Array.isArray(kept) ? kept : []) {
    const rule = k as { id?: unknown; action?: { kind?: unknown; variables?: unknown } } | null;
    if (rule && typeof rule.id === 'string' && rule.action?.kind === 'run_automation'
      && rule.action.variables !== null && typeof rule.action.variables === 'object') {
      keptNames.set(rule.id, new Set(Object.keys(rule.action.variables)));
    }
  }
  const issues: AutomationRuleIssue[] = [];
  rules.forEach((r, i) => {
    const rule = r as { id: string; action: { kind: string; variables: Record<string, unknown> } };
    if (rule.action.kind !== 'run_automation') return;
    for (const name of Object.keys(rule.action.variables)) {
      if (AGENCY_AUTOMATION_VALUE_NAME_RE.test(name) || keptNames.get(rule.id)?.has(name)) continue;
      issues.push({ field: fieldOf([i, 'action', 'variables', name]), message: AGENCY_AUTOMATION_VALUE_NAME_MESSAGE });
    }
  });
  return issues;
}

/** The shape issues of `value` as `automation_rules`, keyed by field path; empty when well-formed. */
export function automationRulesShapeIssues(value: unknown): AutomationRuleIssue[] {
  const result = automationRulesSchema.safeParse(value);
  if (result.success) return [];
  return result.error.issues.map((issue) => ({ field: fieldOf(issue.path), message: issue.message }));
}
