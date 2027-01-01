/**
 * ─── AUTOMATION RULES — THE PURE RULES (docs/integrations.md §6–§7, MV20–MV39) ──
 *
 * A LEAF module: imports only the contract and one other leaf, `context-facts.ts`, for an amount as
 * a roster writes it (`parseMoneyFact`, MV25). Whether a campaign's rule fires for an event
 * ({@link ruleFires}), what one condition says of a call ({@link conditionHolds}), the action a
 * firing rule asks MagickVoice for, with every variable filled in ({@link renderRuleAction}), and
 * which rules name outcome codes a catalog lacks ({@link rulesWithMissingCodes}). The server's
 * enqueue (`agency/integrations/action-run-enqueue.ts`), its save check (`campaign-config.ts`) and
 * the campaign templates' fill-in (`campaign-templates.ts`) all call these, so the rule a save is
 * judged by and the rule a call is judged by are one definition.
 *
 * Shape-safe on what it reads: a stored rule passed the server's schema at its save, but the run
 * path never trusts a row (a hand fix, a later contract), so a malformed rule or condition simply
 * does not fire, and a variable with no value is said so rather than sent blank.
 */
import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  AGENCY_AUTOMATION_CAMPAIGN_FACTS,
  AGENCY_AUTOMATION_CALL_TRIGGER_KINDS,
  AGENCY_AUTOMATION_DISPOSITIONED_FACTS,
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_NO_DISPOSITION_CODE,
  AGENCY_AUTOMATION_PAUSED_FACTS,
  AGENCY_AUTOMATION_TRIGGER_KINDS,
  AGENCY_AUTOMATION_VARIABLE_CATALOGUE,
  AGENCY_INBOUND_TOOK_OVER_DISPOSITION_CODE,
  AGENCY_REDIALED_DISPOSITION_CODE,
  type AgencyAttemptOutcome,
  type AgencyAutoDispositionOutcome,
  type AgencyAutomationCallTriggerKind,
  type AgencyAutomationCallType,
  type AgencyAutomationCampaignTriggerKind,
  type AgencyAutomationCondition,
  type AgencyAutomationFact,
  type AgencyAutomationRule,
  type AgencyAutomationTriggerKind,
  type AgencyAutomationVariableMap,
} from '@magick-agency/contracts/agency';
import { parseMoneyFact } from './context-facts';
import { formatDayMonth, formatDayMonthTime, formatPromisedAmount } from './automation-values';

/** What a call trigger knows of the call (MV27): the facts, and the customer's roster row. */
export interface AutomationCallFacts {
  call_type: AgencyAutomationCallType;
  campaign_name: string;
  /** The attempt's outcome as the wire spells it (`connected`, `no_answer`, ...), or null. */
  outcome: string | null;
  /** The outcome code chosen (`no_disposition` for the automatic close), or null. */
  disposition_code: string | null;
  /** The automatic outcome stamped on an unanswered call (OD1), or null. */
  auto_disposition_code: string | null;
  attempt_number: number;
  talk_seconds: number;
  /** The name of the agent whose call it was, or null. */
  agent_name: string | null;
  /** The number dialled, E.164. */
  customer_number: string;
  /** The contact's roster row (`agency_contacts.context`). */
  contact: Readonly<Record<string, unknown>>;
  /**
   * The catalogue's label for the outcome code (`disposition_code`, else the automatic one), or
   * null (MV64). Optional, as every field below: a caller that does not read it has none.
   */
  disposition_label?: string | null;
  /** The agent's notes on the outcome (`agency_call_attempts.notes`). */
  notes?: string | null;
  /** The call-back the agent booked (`callback_at`). */
  callback_at?: Date | string | null;
  /** The promise to pay (PT1): its day `YYYY-MM-DD` and its amount as a decimal string. */
  promise_date?: string | null;
  promise_amount?: string | null;
  /** When the call ended. */
  ended_at?: Date | string | null;
  /** The zone the times are written in (`automationZone`: the contact's, else the campaign's, else UTC). */
  timezone?: string;
}

/** One thing that happened, as the rules read it. */
export type AutomationEvent =
  | { kind: AgencyAutomationCallTriggerKind; call: AutomationCallFacts }
  | {
      kind: AgencyAutomationCampaignTriggerKind;
      campaign_name: string;
      transition: string;
      /** Why the campaign paused (MV132), the row's `pause_reason`, on `campaign.paused` only; else absent. */
      pause_reason?: string | null;
    };

const CALL_TRIGGERS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_CALL_TRIGGER_KINDS);
const CAMPAIGN_FACTS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_CAMPAIGN_FACTS);

/** Whether `kind` is a call trigger (its runs name an attempt). */
export function isCallTrigger(kind: string): kind is AgencyAutomationCallTriggerKind {
  return CALL_TRIGGERS.has(kind);
}

/** Whether `fact` is one a campaign trigger has (MV27); every other fact is a call's. */
export function isCampaignFact(fact: string): boolean {
  return CAMPAIGN_FACTS.has(fact);
}

const DISPOSITIONED_FACTS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_DISPOSITIONED_FACTS);
const PAUSED_FACTS: ReadonlySet<string> = new Set(AGENCY_AUTOMATION_PAUSED_FACTS);

/** Whether `fact` is one only a pause carries (`pause_reason`, MV132). */
export function isPausedFact(fact: string): boolean {
  return PAUSED_FACTS.has(fact);
}

/**
 * Whether a variable may take `fact` on a rule with trigger `trigger` (MV27, MV65, MV132):
 * `transition` on a campaign trigger only, `pause_reason` on `campaign.paused` only; every call
 * fact on a call trigger only, the outcome's own (notes, call-back, promise) on
 * `call.dispositioned` and (MV160: some of its calls have one) `call.finished`; `campaign_name` on
 * every trigger. The save's check (the server's schema) and the catalogue's `triggers` read this
 * one rule.
 */
export function factAllowedOn(fact: string, trigger: string): boolean {
  if (fact === 'campaign_name') return true;
  if (!isCallTrigger(trigger)) return isCampaignFact(fact) && (!PAUSED_FACTS.has(fact) || trigger === 'campaign.paused');
  if (isCampaignFact(fact)) return false;
  return trigger !== 'call.unanswered' || !DISPOSITIONED_FACTS.has(fact);
}

/** One entry of the variable catalogue (MV64), with the triggers it is valid on. */
export interface AutomationCatalogueEntry {
  key: string;
  label: string;
  source: 'contact_field' | 'fact';
  fact: AgencyAutomationFact | null;
  example: string;
  triggers: AgencyAutomationTriggerKind[];
}

/** The contract's catalogue with each entry's triggers ({@link factAllowedOn}; a roster column: the call triggers). */
export function automationVariableCatalogue(): AutomationCatalogueEntry[] {
  return AGENCY_AUTOMATION_VARIABLE_CATALOGUE.map((entry) => ({
    key: entry.key,
    label: entry.label,
    source: entry.source,
    fact: entry.fact,
    example: entry.example,
    triggers: AGENCY_AUTOMATION_TRIGGER_KINDS.filter((t) => (entry.fact === null ? isCallTrigger(t) : factAllowedOn(entry.fact, t))),
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A number read from a number or text: an amount as a roster writes it (`₹1,25,000`, `1,25,000`,
 * `125000.50`, Indian or western grouping, the domain's `parseMoneyFact`, MV25), else plain number
 * text (`-5`, `10.375`), else null. Blank text is not 0.
 */
function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const money = parseMoneyFact(value);
  if (money !== null) return Number(money);
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : null;
}

/** A roster value as trimmed text: a string or a finite number; anything else (an object, null) is none. */
function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

/**
 * Whether a roster value and a condition's value are the same: the same trimmed text, or, when the
 * condition's value is a number (or plain number text), the same amount (`₹1,25,000` eq `125000`).
 */
function sameValue(text: string, value: string | number): boolean {
  if (text === String(value).trim()) return true;
  const wanted = typeof value === 'number' ? value : /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : null;
  if (wanted === null) return false;
  const actual = numberOf(text);
  return actual !== null && actual === wanted;
}

/** An amount with grouping commas: `1,25,000`, `125,000`, `12,500.50`. */
const GROUPED_NUMBER_RE = /^-?\d{1,3}(?:,\d{2,3})*,\d{3}(?:\.\d+)?$/;
/** A number as a number prints. Not `007`, `+91…`, `1e3` or `.5`: those are text. */
const PLAIN_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** What people write round an amount: `₹1,25,000`, `Rs. 5,000/-`, `INR 500`. */
const CURRENCY_RE = /^(?:₹|rs\.?|inr)\s?/i;
const RUPEES_ONLY_RE = /\/-$/;
/** With more digits than this, two different numbers may read as one: an account or a card number. */
const EXACT_DIGITS = 15;

/**
 * `text` as digits on a `call.finished` rule (MV173): one currency sign before it and one `/-` after
 * it dropped, then its grouping commas. Only when what is left is a grouped or a plain number: `₹007`
 * and `INR code 5` stay as they are, text.
 */
function amountDigits(text: string): string {
  const bare = text.replace(CURRENCY_RE, '').replace(RUPEES_ONLY_RE, '');
  const amount = GROUPED_NUMBER_RE.test(bare) || PLAIN_NUMBER_RE.test(bare) ? bare : text;
  return GROUPED_NUMBER_RE.test(amount) ? amount.replaceAll(',', '') : amount;
}

/** The number `text` is when compared for being the same on a `call.finished` rule (MV173), or null: it is text. */
function exactNumber(text: string): number | null {
  const plain = amountDigits(text);
  if (!PLAIN_NUMBER_RE.test(plain)) return null;
  return plain.replace(/[-.]/g, '').replace(/^0+/, '').length <= EXACT_DIGITS ? Number(plain) : null;
}

/** {@link sameValue} on a `call.finished` rule (MV173): the same trimmed text, or the same {@link exactNumber}. */
function sameAsAutomation(text: string, value: unknown): boolean {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const wanted = String(value).trim();
  if (typeof value === 'string' && text === wanted) return true;
  const actual = exactNumber(text);
  return actual !== null && actual === exactNumber(wanted);
}

/** The number a roster value is put in order by on a `call.finished` rule (MV173): an amount or any number text, else null. */
function orderAsAutomation(text: string): number | null {
  const n = Number(amountDigits(text));
  return Number.isFinite(n) ? n : null;
}

const UNANSWERED: ReadonlySet<string> = new Set(AGENCY_AUTO_DISPOSITION_OUTCOMES);

/**
 * The codes that name how `call` ended, for an `outcome_code` condition (MV161): the outcome a
 * person saved (or `no_disposition`) alone; else, for a call that was not answered, its own outcome
 * and the button's code the campaign stamps on it (OD1), either of which names it.
 */
export function callOutcomeCodes(call: Pick<AutomationCallFacts, 'outcome' | 'disposition_code' | 'auto_disposition_code'>): string[] {
  if (call.disposition_code !== null) return [call.disposition_code];
  const codes = call.outcome !== null && UNANSWERED.has(call.outcome) ? [call.outcome] : [];
  if (call.auto_disposition_code !== null && !codes.includes(call.auto_disposition_code)) codes.push(call.auto_disposition_code);
  return codes;
}

/** The outcomes a call ends with when our side ended it: never `call.finished` on their own (MV160). */
const OUR_FAULT: ReadonlySet<string> = new Set(['agent_disconnected', 'orphaned', 'canceled'] satisfies AgencyAttemptOutcome[]);
/** The codes the dialler itself writes on a call that goes on elsewhere (MV46): not an outcome. */
const SYSTEM_CODES: ReadonlySet<string> = new Set([AGENCY_REDIALED_DISPOSITION_CODE, AGENCY_INBOUND_TOOK_OVER_DISPOSITION_CODE]);

/**
 * The events a call is to its campaign's rules, as it stands (MV30, MV160): with an outcome code (a
 * person's, or `no_disposition`) it is `call.dispositioned`; ended with an unanswered outcome it is
 * `call.unanswered`. Beside either, once the call has ended, it is `call.finished`: an outcome a
 * person saved, the automatic close, or an unanswered call that settled. A call still live is never
 * `call.finished`, even when the agent has already saved the outcome (the pad opens on the bridge):
 * talk time and the end are not known yet, and the settle of that call enqueues again. A call the
 * dialler redialled or an inbound call took over ({@link SYSTEM_CODES}), and one our side ended
 * ({@link OUR_FAULT}) that nobody saved an outcome on, are never `call.finished`.
 */
export function callEventKinds(
  call: Pick<AutomationCallFacts, 'outcome' | 'disposition_code'> & { ended: boolean },
): AgencyAutomationCallTriggerKind[] {
  const kinds: AgencyAutomationCallTriggerKind[] = [];
  if (call.disposition_code !== null) kinds.push('call.dispositioned');
  if (call.ended && call.outcome !== null && UNANSWERED.has(call.outcome)) kinds.push('call.unanswered');
  const code = call.disposition_code;
  const closedByUs = code === AGENCY_AUTOMATION_NO_DISPOSITION_CODE && call.outcome !== null && OUR_FAULT.has(call.outcome);
  if (call.ended && kinds.length > 0 && (code === null || (!SYSTEM_CODES.has(code) && !closedByUs))) kinds.push('call.finished');
  return kinds;
}

/** One of the three conditions about what the call ended with (MV161). A malformed one is false. */
function outcomeConditionHolds(fact: string, op: string, value: unknown, call: AutomationCallFacts): boolean {
  if (fact === 'outcome_code') {
    const codes = callOutcomeCodes(call);
    if (op === 'in') return Array.isArray(value) && codes.some((c) => value.includes(c));
    if (typeof value !== 'string' || codes.length === 0) return false;
    return op === 'eq' ? codes.includes(value) : op === 'neq' ? !codes.includes(value) : false;
  }
  if (fact === 'callback_booked') return op === 'eq' && value === (call.callback_at ? 'yes' : 'no');
  const amount = numberOf(call.promise_amount);
  if (amount === null) return false;
  if (op === 'exists') return true;
  const wanted = numberOf(value);
  if (wanted === null) return false;
  return op === 'gte' ? amount >= wanted : op === 'lte' ? amount <= wanted : op === 'eq' ? amount === wanted : false;
}

/**
 * How a condition on a roster column compares (MV173). `as_automation`, a `call.finished` rule's: as
 * MagickVoice compares the same detail in an automation made for Agency calls, so both decide alike.
 * `as_before`, every older trigger's: as rules were compared before `call.finished`, kept as it was
 * because saved rules send by it.
 */
export type AutomationColumnCompare = 'as_before' | 'as_automation';

/**
 * What condition `condition` says of `call` (MV25). A number fact compares as a number; a contact
 * field as trimmed text or as a number, by `compare` (MV173), or `exists` (a non-blank value). A
 * contact field that is absent is `neq` anything and fails every other op. A malformed condition is
 * false.
 */
export function conditionHolds(
  condition: AgencyAutomationCondition, call: AutomationCallFacts, compare: AutomationColumnCompare = 'as_before',
): boolean {
  if (!isRecord(condition)) return false;
  const { fact, op, value } = condition;
  if (fact === 'attempt_number' || fact === 'talk_seconds') {
    const actual = call[fact];
    switch (op) {
      case 'eq': return typeof value === 'number' && actual === value;
      case 'neq': return typeof value === 'number' && actual !== value;
      case 'gte': return typeof value === 'number' && actual >= value;
      case 'lte': return typeof value === 'number' && actual <= value;
      case 'in': return Array.isArray(value) && value.some((v) => typeof v === 'number' && v === actual);
      default: return false;
    }
  }
  if (fact === 'outcome_code' || fact === 'promise_amount' || fact === 'callback_booked') return outcomeConditionHolds(fact, op, value, call);
  if (fact !== 'contact_field' || typeof condition.field !== 'string') return false;
  const raw = Object.hasOwn(call.contact, condition.field) ? call.contact[condition.field] : undefined;
  const cell = textOf(raw);
  // A detail with nothing in it is never sent (MV165), so on `call.finished` a blank cell is a missing one.
  const text = compare === 'as_automation' && cell !== null && !isMeaningfulValue(cell) ? null : cell;
  const same = compare === 'as_before' ? sameValue : sameAsAutomation;
  switch (op) {
    case 'exists': return text !== null && text !== '';
    case 'eq': return text !== null && (typeof value === 'string' || typeof value === 'number') && same(text, value);
    case 'neq': return (typeof value === 'string' || typeof value === 'number') && (text === null || !same(text, value));
    case 'in': return text !== null && Array.isArray(value)
      && value.some((v) => (compare === 'as_before' ? String(v).trim() === text : same(text, v)));
    case 'gte':
    case 'lte': {
      const a = compare === 'as_before' || text === null ? numberOf(text) : orderAsAutomation(text);
      const b = numberOf(value);
      if (a === null || b === null) return false;
      return op === 'gte' ? a >= b : a <= b;
    }
    default: return false;
  }
}

/**
 * A finished call as a `call.finished` rule's conditions read it (MV175): a call that ended with an
 * unanswered outcome, and on which nobody saved one, has no talk time. Its stored seconds count from the
 * customer's pick-up, so a call abandoned with no agent free, or answered by a machine, has some though
 * nobody talked. The older triggers read the stored seconds, as their saved rules always did.
 */
function asFinishedCall(call: AutomationCallFacts): AutomationCallFacts {
  const saved = call.disposition_code !== null && call.disposition_code !== AGENCY_AUTOMATION_NO_DISPOSITION_CODE;
  return !saved && call.outcome !== null && UNANSWERED.has(call.outcome) ? { ...call, talk_seconds: 0 } : call;
}

/**
 * Whether `rule` fires for `event` (MV22–MV25): it is on, its trigger is the event's kind (a
 * `call.dispositioned` rule naming the call's code, a `call.unanswered` rule its outcome, a
 * `call.finished` rule any call: the event itself is made only of a finished one,
 * {@link callEventKinds}), a call event's call type is one of the rule's, and every condition holds. A campaign event has no call,
 * so a campaign rule with a condition never fires (the save refuses one).
 */
export function ruleFires(rule: AgencyAutomationRule, event: AutomationEvent): boolean {
  if (!isRecord(rule) || rule.enabled !== true || !isRecord(rule.trigger)) return false;
  const trigger = rule.trigger as unknown as Record<string, unknown>;
  if (trigger['kind'] !== event.kind) return false;
  const conditions: unknown = rule.conditions ?? [];
  if (!Array.isArray(conditions)) return false;
  if (!('call' in event)) return conditions.length === 0;

  const call = event.kind === 'call.finished' ? asFinishedCall(event.call) : event.call;
  if (!Array.isArray(rule.call_types) || !rule.call_types.includes(call.call_type)) return false;
  if (event.kind === 'call.dispositioned') {
    const codes = trigger['codes'];
    if (call.disposition_code === null || !Array.isArray(codes) || !codes.includes(call.disposition_code)) return false;
  } else if (event.kind === 'call.unanswered') {
    const outcomes = trigger['outcomes'];
    if (call.outcome === null || !Array.isArray(outcomes) || !outcomes.includes(call.outcome)) return false;
  }
  const compare = event.kind === 'call.finished' ? 'as_automation' : 'as_before';
  return conditions.every((c) => conditionHolds(c as AgencyAutomationCondition, call, compare));
}

/**
 * Whether any of `rules` could fire on a call event with this outcome: an enabled rule for campaign
 * calls whose trigger names `code` (`call.dispositioned`) or `outcome` (`call.unanswered`), or is
 * `call.finished` (any code, or any unanswered outcome). The
 * trigger tests of {@link ruleFires} only, its conditions left out, so it never says no where
 * `ruleFires` would say yes: a save site that gets false skips the hook altogether (no flag read, no
 * transaction, no savepoint), on the dialer's hottest paths. Anything not a list of rules is none.
 */
export function rulesMayFire(rules: unknown, event: { code?: string | null; outcome?: string | null }): boolean {
  if (!Array.isArray(rules)) return false;
  const code = event.code ?? null;
  const outcome = event.outcome ?? null;
  return rules.some((rule: unknown) => {
    if (!isRecord(rule) || rule['enabled'] !== true || !isRecord(rule['trigger'])) return false;
    if (!Array.isArray(rule['call_types']) || !rule['call_types'].includes('campaign')) return false;
    const trigger = rule['trigger'];
    if (trigger['kind'] === 'call.dispositioned') return code !== null && Array.isArray(trigger['codes']) && trigger['codes'].includes(code);
    if (trigger['kind'] === 'call.unanswered') return outcome !== null && Array.isArray(trigger['outcomes']) && trigger['outcomes'].includes(outcome);
    if (trigger['kind'] === 'call.finished') return code !== null || (outcome !== null && UNANSWERED.has(outcome));
    return false;
  });
}

/**
 * Whether any of `rules` could fire on the campaign reaching `status` (MV130): an enabled rule whose
 * trigger is `campaign.<status>`. The trigger test of {@link ruleFires} only, so it never says no
 * where `ruleFires` would say yes: a transition that gets false skips the hook altogether (no flag
 * read, no transaction it would not have had). Anything not a list of rules is none.
 */
export function rulesMayFireOnTransition(rules: unknown, status: string): boolean {
  if (!Array.isArray(rules)) return false;
  const kind = `campaign.${status}`;
  return rules.some((rule: unknown) => isRecord(rule) && rule['enabled'] === true && isRecord(rule['trigger']) && rule['trigger']['kind'] === kind);
}

/** An unanswered call's outcome in words a customer may read, for `call.finished` (MV160). */
const UNANSWERED_WORDS: Readonly<Record<AgencyAutoDispositionOutcome, string>> = {
  no_answer: 'No answer',
  busy: 'Busy',
  unreachable: 'Switched off or not reachable',
  failed: 'Call failed',
  invalid: 'Invalid number',
  abandoned: 'Abandoned',
  machine: 'Answering machine',
};
/** What the outcome of a call closed with none saved reads as, on `call.finished` (MV160). */
export const NO_OUTCOME_WORDS = 'No outcome saved';

/**
 * The outcome of a finished call, which is never empty on `call.finished` (MV160): the outcome
 * list's label, else the unanswered outcome in words, else the code as it is (one the list no longer
 * has), else {@link NO_OUTCOME_WORDS}.
 */
function finishedOutcome(call: AutomationCallFacts): string {
  const label = trimmedOrNull(call.disposition_label);
  if (label !== null) return label;
  if (call.disposition_code !== null) return call.disposition_code === AGENCY_AUTOMATION_NO_DISPOSITION_CODE ? NO_OUTCOME_WORDS : call.disposition_code;
  return UNANSWERED_WORDS[call.outcome as AgencyAutoDispositionOutcome] ?? NO_OUTCOME_WORDS;
}

/**
 * The value of `fact` for `event` as text, or null when the event has none (MV27). On
 * `call.finished` the outcome and its code always have one (MV160).
 */
export function factValue(fact: AgencyAutomationFact, event: AutomationEvent): string | null {
  if (!('call' in event)) {
    if (fact === 'campaign_name') return event.campaign_name;
    if (fact === 'transition') return event.transition;
    // MV132: the reason on a pause only; a stop or completion has none (the save refuses it there).
    if (fact === 'pause_reason') return event.kind === 'campaign.paused' ? trimmedOrNull(event.pause_reason) : null;
    return null;
  }
  const { call } = event;
  switch (fact) {
    case 'campaign_name': return call.campaign_name;
    case 'outcome': return call.outcome;
    case 'disposition_code': {
      const code = call.disposition_code ?? call.auto_disposition_code;
      if (code !== null || event.kind !== 'call.finished') return code;
      return call.outcome !== null && UNANSWERED.has(call.outcome) ? call.outcome : AGENCY_AUTOMATION_NO_DISPOSITION_CODE;
    }
    case 'talk_seconds': return String(Math.max(0, Math.round(call.talk_seconds)));
    case 'attempt_number': return String(call.attempt_number);
    case 'agent_name': return call.agent_name;
    case 'customer_number': return call.customer_number;
    case 'disposition_label': return event.kind === 'call.finished' ? finishedOutcome(call) : trimmedOrNull(call.disposition_label);
    case 'notes': return trimmedOrNull(call.notes);
    case 'callback_at': return call.callback_at ? formatDayMonthTime(call.callback_at, call.timezone ?? 'UTC') : null;
    case 'ended_at': return call.ended_at ? formatDayMonthTime(call.ended_at, call.timezone ?? 'UTC') : null;
    case 'promise_date': return typeof call.promise_date === 'string' ? formatDayMonth(call.promise_date) : null;
    case 'promise_amount': return typeof call.promise_amount === 'string' ? formatPromisedAmount(call.promise_amount) : null;
    default: return null;
  }
}

function trimmedOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * The action a firing rule asks for, as the outbox stores it and the worker sends it (the shape of
 * the server's `IntegrationSendRequest['action']`, held to it by a type-level test there).
 */
export type RenderedAutomationAction =
  | {
      kind: 'whatsapp_template';
      connectionId: string;
      to: string;
      templateName: string;
      language: string;
      variables: Record<string, string>;
    }
  | {
      kind: 'run_automation';
      automationId: string;
      eventName: string;
      variables: Record<string, string>;
    };

/** Why a firing rule could not be rendered: its run is stored `skipped` with this reason (MV30). */
export type AutomationRenderRefusal = 'variable_unavailable' | 'rule_invalid';

export type AutomationRenderResult =
  | { ok: true; action: RenderedAutomationAction }
  | { ok: false; reason: AutomationRenderRefusal; detail: string };

/** Zero-width characters: invisible, so a cell holding only them is blank (MV83). */
const ZERO_WIDTH = /[\u200B\u200C\u200D\u2060\uFEFF]/g;
/**
 * Placeholders a spreadsheet, a database export or a script leaves in a cell for "no value" (MV83):
 * never sent as the value ("Dear null"). Plain `N/A` is not one of them: it is a real answer in some
 * columns ("Pending documents: N/A"), and stays text.
 */
const PLACEHOLDERS: ReadonlySet<string> = new Set(['null', 'undefined', 'nan', '#n/a']);

/**
 * Whether a roster value or a fact is worth sending (MV27, MV83): not blank once zero-width
 * characters and white space are stripped, and not a placeholder ({@link PLACEHOLDERS}, any case).
 */
export function isMeaningfulValue(value: string): boolean {
  const visible = value.replace(ZERO_WIDTH, '').trim();
  return visible !== '' && !PLACEHOLDERS.has(visible.toLowerCase());
}

/**
 * Each variable's value, or the name of the first one that has none (or one too long to send, MV67).
 * With `leaveOut` (MV165) one that has none is left out instead; one too long still refuses.
 */
function renderVariables(
  map: unknown,
  event: AutomationEvent,
  leaveOut: boolean,
): { ok: true; values: Record<string, string> } | { ok: false; variable: string; tooLong?: true } | null {
  if (!isRecord(map)) return null;
  const values: Record<string, string> = {};
  for (const [name, source] of Object.entries(map as AgencyAutomationVariableMap)) {
    if (!isRecord(source)) return null;
    let value: string | null;
    if (source.source === 'literal') {
      value = typeof source.value === 'string' ? source.value : null;
    } else if (source.source === 'fact') {
      value = factValue(source.fact, event);
    } else if (source.source === 'contact_field') {
      value = 'call' in event && typeof source.field === 'string' && Object.hasOwn(event.call.contact, source.field)
        ? textOf(event.call.contact[source.field])
        : null;
    } else {
      return null;
    }
    // MV27, MV83: never blank, and never a placeholder a spreadsheet or an export left in a cell.
    // A literal is the operator's own text and is taken as typed.
    if (value === null || (source.source === 'literal' ? value.trim() === '' : !isMeaningfulValue(value))) {
      if (leaveOut) continue;
      return { ok: false, variable: name };
    }
    if (value.length > AGENCY_AUTOMATION_LIMITS.variable_value_chars) return { ok: false, variable: name, tooLong: true };
    values[name] = value;
  }
  return { ok: true, values };
}

/**
 * The action `rule` asks for on `event`, every variable filled in (MV27, MV30). A variable whose
 * source has no value for this event (a blank roster column, a call with no agent) is not sent
 * blank: the answer says which, and the run is stored `skipped`. A WhatsApp message goes to the
 * number the call dialled; a campaign event has no customer, so one is `rule_invalid` (the save
 * refuses it). A `run_automation` is sent with the trigger as its event name, and with
 * `missing_values: 'leave_out'` (MV165) it is sent without the names that have no value for this call
 * rather than skipped.
 */
export function renderRuleAction(rule: AgencyAutomationRule, event: AutomationEvent): AutomationRenderResult {
  const action = isRecord(rule) && isRecord(rule.action) ? rule.action : null;
  if (!action) return { ok: false, reason: 'rule_invalid', detail: 'the rule has no action' };
  const rendered = renderVariables(action.variables, event, action.kind === 'run_automation' && action.missing_values === 'leave_out');
  if (rendered === null) return { ok: false, reason: 'rule_invalid', detail: 'the variable map is malformed' };
  if (!rendered.ok) {
    return {
      ok: false,
      reason: 'variable_unavailable',
      detail: rendered.tooLong
        ? `variable '${rendered.variable}' is longer than ${AGENCY_AUTOMATION_LIMITS.variable_value_chars} characters`
        : `variable '${rendered.variable}' has no value for this ${'call' in event ? 'call' : 'campaign'}`,
    };
  }
  if (action.kind === 'whatsapp_template') {
    if (!('call' in event)) return { ok: false, reason: 'rule_invalid', detail: 'a WhatsApp message needs a call to send to' };
    return {
      ok: true,
      action: {
        kind: 'whatsapp_template',
        connectionId: action.connection_id,
        to: event.call.customer_number,
        templateName: action.template_name,
        language: action.language,
        variables: rendered.values,
      },
    };
  }
  if (action.kind === 'run_automation') {
    return {
      ok: true,
      action: { kind: 'run_automation', automationId: action.automation_id, eventName: event.kind, variables: rendered.values },
    };
  }
  return { ok: false, reason: 'rule_invalid', detail: 'the action kind is not one' };
}

/** Whether `catalog` (an outcome list, untrusted) has an entry with `code`. */
function catalogHas(catalog: unknown, code: string): boolean {
  return Array.isArray(catalog) && catalog.some((e) => isRecord(e) && e['code'] === code);
}

/** One place a rule names codes a catalog lacks: the rule's position, its id, and the codes. */
export interface AutomationRuleMissingCodes {
  index: number;
  id: string;
  codes: string[];
  /** The `outcome_code` condition that names them (its position, MV161); absent: the trigger does. */
  condition?: number;
}

/** The codes an `outcome_code` condition names, or none for any other condition (MV161). */
function conditionCodes(condition: unknown): string[] {
  if (!isRecord(condition) || condition['fact'] !== 'outcome_code') return [];
  const value = condition['value'];
  return (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string');
}

/**
 * The `call.dispositioned` rules of `rules` that name a code `catalog` does not list (MV24, MV29):
 * each with the codes missing; and the rules with an `outcome_code` condition that names one, one
 * entry per condition (MV161; an unanswered outcome, which is no button's, is never missing there).
 * `no_disposition` is never missing: the server writes it on the
 * automatic close. Disabled rules count too, so a rule switched off cannot be left naming a code
 * that is gone. The save refuses these; a template's fill-in leaves them out (MV35).
 */
export function rulesWithMissingCodes(rules: unknown, catalog: unknown): AutomationRuleMissingCodes[] {
  if (!Array.isArray(rules)) return [];
  const out: AutomationRuleMissingCodes[] = [];
  rules.forEach((rule, index) => {
    if (!isRecord(rule) || !isRecord(rule['trigger'])) return;
    const trigger = rule['trigger'];
    const id = typeof rule['id'] === 'string' ? rule['id'] : '';
    const missing = (codes: unknown[]) => codes.filter(
      (c): c is string => typeof c === 'string' && c !== AGENCY_AUTOMATION_NO_DISPOSITION_CODE && !catalogHas(catalog, c),
    );
    if (trigger['kind'] === 'call.dispositioned' && Array.isArray(trigger['codes'])) {
      const codes = missing(trigger['codes'] as unknown[]);
      if (codes.length > 0) out.push({ index, id, codes });
    }
    if (!Array.isArray(rule['conditions'])) return;
    (rule['conditions'] as unknown[]).forEach((c, condition) => {
      const codes = missing(conditionCodes(c)).filter((code) => !UNANSWERED.has(code));
      if (codes.length > 0) out.push({ index, id, codes, condition });
    });
  });
  return out;
}
