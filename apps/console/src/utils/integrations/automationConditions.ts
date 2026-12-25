import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_NO_DISPOSITION_CODE,
  type AgencyAutomationCondition,
  type AgencyAutomationConditionFact,
  type AgencyAutomationConditionOp,
} from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../types/agency-campaign';
import { OUTCOME_LABELS, joinAnd } from '../agencyCampaignConfigForm';

/**
 * "Only if" on an "After each call" rule (`docs/integrations.md` MV161, MV177): what each criterion
 * can be about, how it compares, what holds a save, and the criterion in words. Pure. The editor
 * writes the contract's `conditions` as they are (all must hold): a criterion half filled in keeps
 * `value` out, and its finding holds the save, as the server would refuse it.
 */

/** What a criterion can be about, in the order the editor offers them; a column is `contact_field`. */
export const CONDITION_FACT_LABELS: Readonly<Record<AgencyAutomationConditionFact, string>> = {
  outcome_code: 'Outcome',
  attempt_number: 'Try number',
  talk_seconds: 'Talk time',
  promise_amount: 'Promised amount',
  callback_booked: 'Call-back booked',
  contact_field: 'A column of the customer’s row',
};

const OP_WORDS: Readonly<Record<AgencyAutomationConditionOp, string>> = {
  eq: 'is',
  neq: 'is not',
  in: 'is any of',
  gte: 'is at least',
  lte: 'is at most',
  exists: 'has a value',
};

const OPS: Readonly<Record<AgencyAutomationConditionFact, readonly AgencyAutomationConditionOp[]>> = {
  outcome_code: ['eq', 'neq', 'in'],
  attempt_number: ['eq', 'neq', 'gte', 'lte'],
  talk_seconds: ['gte', 'lte', 'eq', 'neq'],
  promise_amount: ['exists', 'gte', 'lte', 'eq'],
  callback_booked: ['eq'],
  contact_field: ['eq', 'neq', 'gte', 'lte', 'exists'],
};

/** How a criterion on `fact` can compare, each in words. */
export function conditionOps(fact: AgencyAutomationConditionFact): { op: AgencyAutomationConditionOp; label: string }[] {
  return OPS[fact].map((op) => ({ op, label: fact === 'promise_amount' && op === 'exists' ? 'is filled in' : OP_WORDS[op] }));
}

/**
 * Whether the editor has controls for `condition`. A list of numbers or of a column's texts (`in`),
 * which only an API caller can have saved, has none: it is shown in words, kept, and can be removed.
 */
export function isEditableCondition(condition: AgencyAutomationCondition): boolean {
  return Object.hasOwn(OPS, condition.fact) && OPS[condition.fact].includes(condition.op);
}

/** A new criterion on `fact`, its value still to give. */
export function newCondition(fact: AgencyAutomationConditionFact, field?: string): AgencyAutomationCondition {
  switch (fact) {
    case 'attempt_number':
    case 'talk_seconds': return { fact, op: 'gte' };
    case 'promise_amount': return { fact, op: 'exists' };
    case 'callback_booked': return { fact, op: 'eq', value: 'yes' };
    case 'contact_field': return { fact, field: field ?? '', op: 'eq' };
    default: return { fact, op: 'eq' };
  }
}

/** Buttons that say nobody was spoken to, or that the customer should not hear from us: not ticked on a new rule. */
const NOT_SPOKEN_TO: ReadonlySet<string> = new Set(['no_one_spoke', 'voicemail', 'wrong_number', 'do_not_call']);

/**
 * What a new "After each call" rule starts with (MV182): the calls where someone was spoken to. Two
 * lines, both the person's to change or remove: one of this campaign's buttons but the four above,
 * and at least a second of talk, since an unanswered call can be given a button by itself. With no
 * button to tick, the talk time alone.
 */
export function spokenToConditions(dispositions: readonly AgencyDispositionEntry[]): AgencyAutomationCondition[] {
  const codes = outcomeChoices(dispositions).buttons.map((b) => b.code).filter((code) => !NOT_SPOKEN_TO.has(code));
  return [
    ...(codes.length > 0 ? [{ fact: 'outcome_code' as const, op: 'in' as const, value: codes }] : []),
    { fact: 'talk_seconds', op: 'gte', value: 1 },
  ];
}

/** Whether `conditions` are still the ones a new rule starts with on these buttons, in whatever order they are ticked. */
export function areSpokenToConditions(
  conditions: readonly AgencyAutomationCondition[] | undefined,
  dispositions: readonly AgencyDispositionEntry[],
): boolean {
  const plain = (list: readonly AgencyAutomationCondition[]) =>
    JSON.stringify(list.map(({ fact, op, value }) => [fact, op, Array.isArray(value) ? value.map(String).sort() : value]));
  return conditions !== undefined && plain(conditions) === plain(spokenToConditions(dispositions));
}

/** `condition` comparing by `op`, keeping its value where it still fits. */
export function withConditionOp(condition: AgencyAutomationCondition, op: AgencyAutomationConditionOp): AgencyAutomationCondition {
  const { value, ...rest } = condition;
  if (op === 'exists') return { ...rest, op };
  if (op === 'in') return { ...rest, op, ...(value === undefined ? {} : { value: Array.isArray(value) ? value : [value] }) };
  const one = Array.isArray(value) ? value[0] : value;
  return { ...rest, op, ...(one === undefined ? {} : { value: one }) };
}

/** `condition` with `value`, or with none while it is not given. */
export function withConditionValue(condition: AgencyAutomationCondition, value: AgencyAutomationCondition['value']): AgencyAutomationCondition {
  const { value: _value, ...rest } = condition;
  void _value;
  return value === undefined ? rest : { ...rest, value };
}

/** One outcome a criterion can name: a button's code, a way a call is not answered, or no outcome saved. */
export interface OutcomeChoice {
  code: string;
  label: string;
}

/** The outcomes of a criterion, in two groups: this campaign's buttons, and the calls with none. */
export function outcomeChoices(dispositions: readonly AgencyDispositionEntry[]): { buttons: OutcomeChoice[]; others: OutcomeChoice[] } {
  const buttons = dispositions
    .filter((d, i) => d.code !== '' && dispositions.findIndex((e) => e.code === d.code) === i)
    .map((d) => ({ code: d.code, label: d.label.trim() || d.code }));
  const taken = new Set(buttons.map((b) => b.code));
  return {
    buttons,
    others: [
      ...AGENCY_AUTO_DISPOSITION_OUTCOMES.map((code) => ({ code: code as string, label: OUTCOME_LABELS[code] })),
      { code: AGENCY_AUTOMATION_NO_DISPOSITION_CODE, label: 'No outcome saved (the wrap-up ran out)' },
    ].filter((c) => !taken.has(c.code)),
  };
}

/** Number text the server takes in a condition (`125000`, `12.5`). */
const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;
const isWhole = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isAmount = (v: unknown): boolean => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && NUMBER_TEXT.test(v.trim()));

export const CONDITION_COPY = {
  pickOutcome: 'Pick an outcome.',
  pickOutcomes: 'Tick at least one outcome.',
  pickColumn: 'Pick the column of the customer’s row.',
  wholeNumber: 'Type a whole number, 0 or more.',
  amount: 'Type a plain number, such as 125000.',
  value: 'Type a value.',
  tooLong: `Keep the value to ${AGENCY_AUTOMATION_LIMITS.text_chars} characters.`,
  tooMany: `A rule can check up to ${AGENCY_AUTOMATION_LIMITS.conditions_per_rule} things.`,
  gone: (codes: readonly string[]) =>
    `This campaign’s buttons no longer have ${joinAnd(codes.map((c) => `‘${c}’`))}. Pick another outcome, or remove this line.`,
} as const;

/** What `condition` still needs before the server takes it, and on which of its two controls; null when nothing. */
export function conditionProblem(condition: AgencyAutomationCondition): { on: 'field' | 'value'; message: string } | null {
  // One the editor has no controls for came from the server, which took it.
  if (!isEditableCondition(condition)) return null;
  const { fact, op, value } = condition;
  if (fact === 'outcome_code') {
    if (op === 'in') return Array.isArray(value) && value.length > 0 ? null : { on: 'value', message: CONDITION_COPY.pickOutcomes };
    return typeof value === 'string' && value !== '' ? null : { on: 'value', message: CONDITION_COPY.pickOutcome };
  }
  if (fact === 'callback_booked') return null;
  if (fact === 'attempt_number' || fact === 'talk_seconds') return isWhole(value) ? null : { on: 'value', message: CONDITION_COPY.wholeNumber };
  if (fact === 'contact_field' && (condition.field ?? '').trim() === '') return { on: 'field', message: CONDITION_COPY.pickColumn };
  if (op === 'exists') return null;
  if (fact === 'promise_amount' || op === 'gte' || op === 'lte') return isAmount(value) ? null : { on: 'value', message: CONDITION_COPY.amount };
  if (value === undefined || String(value).trim() === '') return { on: 'value', message: CONDITION_COPY.value };
  return String(value).length > AGENCY_AUTOMATION_LIMITS.text_chars ? { on: 'value', message: CONDITION_COPY.tooLong } : null;
}

/** Findings of `conditions`, keyed by body path under `at` (`automation_rules[2]`). */
export function conditionFindings(conditions: readonly AgencyAutomationCondition[] | undefined, at: string): Record<string, string> {
  const out: Record<string, string> = {};
  (conditions ?? []).forEach((condition, i) => {
    const problem = conditionProblem(condition);
    if (problem) out[`${at}.conditions[${i}].${problem.on}`] = problem.message;
  });
  if ((conditions?.length ?? 0) > AGENCY_AUTOMATION_LIMITS.conditions_per_rule) out[`${at}.conditions`] = CONDITION_COPY.tooMany;
  return out;
}

/** An outcome by its code, in words. */
function outcomeWord(code: string, dispositions: readonly AgencyDispositionEntry[]): string {
  if (code === AGENCY_AUTOMATION_NO_DISPOSITION_CODE) return 'No outcome saved';
  const { buttons, others } = outcomeChoices(dispositions);
  const known = [...buttons, ...others].find((c) => c.code === code);
  return known ? known.label : `${code} (no button has it)`;
}

/** An amount as it is read here: 1,25,000. No currency symbol, as a promised amount has none (PT5). */
const grouped = (value: unknown): string => {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('en-IN') : String(value);
};

/** One criterion in words: "Outcome is ‘Will pay’", "Try number is at least 2", "‘City’ is ‘Pune’". */
export function conditionWords(condition: AgencyAutomationCondition, dispositions: readonly AgencyDispositionEntry[]): string {
  const { fact, op, value } = condition;
  const list = (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(String);
  const op_ = OP_WORDS[op] ?? op;
  const missing = '…';
  switch (fact) {
    case 'outcome_code':
      return `Outcome ${op_} ${list.length === 0 ? missing : joinOr(list.map((c) => `‘${outcomeWord(c, dispositions)}’`))}`;
    case 'callback_booked':
      return value === 'no' ? 'No call-back is booked' : 'A call-back is booked';
    case 'promise_amount':
      return op === 'exists' ? 'An amount is promised' : `Promised amount ${op_} ${list.length === 0 ? missing : grouped(value)}`;
    case 'talk_seconds':
      return `Talk time ${op_} ${list.length === 0 ? missing : joinOr(list)} ${list.length === 1 && list[0] === '1' ? 'second' : 'seconds'}`;
    case 'attempt_number':
      return `Try number ${op_} ${list.length === 0 ? missing : joinOr(list)}`;
    default: {
      const column = condition.field?.trim() ? `‘${condition.field}’` : 'A column';
      return op === 'exists' ? `${column} ${op_}` : `${column} ${op_} ${list.length === 0 ? missing : joinOr(list.map((v) => `‘${v}’`))}`;
    }
  }
}

const joinOr = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;

/** Every criterion of a rule in one phrase ("Outcome is ‘Will pay’ and Try number is at least 2"), or null with none. */
export function conditionsWords(conditions: readonly AgencyAutomationCondition[] | undefined, dispositions: readonly AgencyDispositionEntry[]): string | null {
  if (!conditions || conditions.length === 0) return null;
  return joinAnd(conditions.map((c) => conditionWords(c, dispositions)));
}
