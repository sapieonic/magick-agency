import {
  AGENCY_AUTOMATION_LIMITS,
  AGENCY_AUTOMATION_VALUE_NAME_RE,
  type AgencyAutomationCondition,
  type AgencyAutomationFrequency,
  type AgencyAutomationFrequencyMode,
  type AgencyAutomationRule,
  type AgencyAutomationRunAction,
  type AgencyAutomationVariableMap,
  type AgencyAutomationVariableSource,
} from '@magick-agency/contracts/agency';
import { factAllowedOn, isCallTrigger } from '@magick-agency/domain/automation-rules';
import { automationInputDrift, driftProblems, frequencyWords, standardDetail, suggestColumn } from '@magick-agency/domain/automation-inputs';
import type {
  AgencyAutomationSummary,
  AgencyAutomationSummaryInput,
  AgencyAutomationSummaryLine,
  AgencyAutomationSummaryProblem,
  AgencyIntegrationAutomation,
} from '../../types/integrations';
import type { AgencyDispositionEntry } from '../../types/agency-campaign';
import { outcomeChoices } from './automationConditions';

/**
 * "This campaign’s details", "What it does" and "How often" of a `run_automation` rule
 * (`docs/integrations.md` MV162, MV165–MV168, MV178, MV179). Pure. An automation says which details
 * it reads (`inputs`): Agency fills the ones it knows from the call, and the person setting the rule
 * picks the column that holds each of the rest. One with no column picked is left out of the rule's
 * map and warned about; it never holds a save.
 */

/** The roster's columns a detail can be read from, and the one known to hold the name. */
export interface DetailColumns {
  /** Null where none is known (a template, a new campaign with no file yet): a column is typed. */
  columns: readonly string[] | null;
  nameColumn?: string | null;
}

type Listed = Pick<AgencyIntegrationAutomation, 'source' | 'variable_keys'>;

/** Whether `automation` was made for "after a Magick Agency call" (MV166). */
export function isAgencyCallAutomation(automation: Pick<AgencyIntegrationAutomation, 'source'> | undefined): boolean {
  return automation?.source === 'agency_call';
}

/** Whether a rule on `trigger` can ever have `input`: a fact the trigger knows, or a customer's column on a call. */
export function inputPossible(input: AgencyAutomationSummaryInput, trigger: string): boolean {
  return input.fill === 'auto' && input.fact !== undefined ? factAllowedOn(input.fact, trigger) : isCallTrigger(trigger);
}

/** The source a clear column gives `name`, or undefined when none is clear. */
function suggested(name: string, label: string, { columns, nameColumn }: DetailColumns): AgencyAutomationVariableSource | undefined {
  const column = columns ? suggestColumn(name, label, columns, { nameColumn: nameColumn ?? null }) : null;
  return column === null ? undefined : { source: 'contact_field', field: column };
}

const given = (source: AgencyAutomationVariableSource | undefined): source is AgencyAutomationVariableSource => {
  if (!source) return false;
  if (source.source === 'contact_field') return source.field.trim() !== '';
  return source.source === 'fact' || source.value.trim() !== '';
};

/**
 * The map for an `agency_call` automation just picked, before its details are read (MV178): the names
 * its sample declares that Agency can fill, and the columns that are clear. Nothing else, so a rule
 * saved while MagickVoice does not answer is never held for a name nobody was asked about.
 */
export function firstDetails(automation: Listed, before: AgencyAutomationVariableMap, trigger: string, from: DetailColumns): AgencyAutomationVariableMap {
  const inputs = automation.variable_keys.map((name): AgencyAutomationSummaryInput => {
    const detail = standardDetail(name);
    return detail?.fact
      ? { name, label: detail.label, fill: 'auto', fact: detail.fact, steps: [] }
      : { name, label: detail?.label ?? name, fill: 'column', steps: [] };
  });
  return detailsFor(inputs, before, trigger, from);
}

/** `inputs` mapped: each keeps what it was given, else its fact, else the column that clearly holds it, else is left out. */
function detailsFor(
  inputs: readonly AgencyAutomationSummaryInput[],
  before: AgencyAutomationVariableMap,
  trigger: string,
  from: DetailColumns,
): AgencyAutomationVariableMap {
  const out: AgencyAutomationVariableMap = {};
  for (const input of inputs) {
    if (!AGENCY_AUTOMATION_VALUE_NAME_RE.test(input.name) || !inputPossible(input, trigger)) continue;
    const kept = Object.hasOwn(before, input.name) ? before[input.name] : undefined;
    const source = given(kept) ? kept
      : input.fill === 'auto' && input.fact !== undefined ? { source: 'fact' as const, fact: input.fact }
        : suggested(input.name, input.label, from);
    if (source) out[input.name] = source;
  }
  return out;
}

/**
 * The rule's map brought in step with what the automation reads now (MV178): its details, each as
 * {@link detailsFor}. On an `agency_call` automation nothing else is kept, so only what it needs
 * leaves here, and a value one call does not have stops only its step (`leave_out`, MV165); on any
 * other, a value the person added under a name of their own stays.
 */
export function withDetails(
  rule: AgencyAutomationRule,
  action: AgencyAutomationRunAction,
  automation: Pick<AgencyIntegrationAutomation, 'source'>,
  inputs: readonly AgencyAutomationSummaryInput[],
  from: DetailColumns,
): AgencyAutomationRule {
  const mapped = detailsFor(inputs, action.variables, rule.trigger.kind, from);
  const read = new Set(inputs.map((i) => i.name));
  const extra = isAgencyCallAutomation(automation)
    ? {}
    : Object.fromEntries(Object.entries(action.variables).filter(([name, source]) => !read.has(name) && given(source)));
  return {
    ...rule,
    action: {
      ...action,
      variables: { ...mapped, ...extra },
      ...(isAgencyCallAutomation(automation) ? { missing_values: 'leave_out' as const } : {}),
    },
  };
}

/** One detail the person picks a column for, as its row shows it. */
export interface DetailRow {
  input: AgencyAutomationSummaryInput;
  source: AgencyAutomationVariableSource | undefined;
  /** A clear column the row could take, when it has none. */
  suggestion: string | null;
}

/** A rule's details split as the editor shows them. */
export interface DetailRows {
  /** A column each. */
  columns: DetailRow[];
  /** Filled by Agency from the call. */
  auto: AgencyAutomationSummaryInput[];
  /** Never known on this trigger. */
  unknown: AgencyAutomationSummaryInput[];
  /** Names in the map that are none of the above: a value of the person's own, or another source for a detail. */
  others: string[];
}

export function detailRows(
  inputs: readonly AgencyAutomationSummaryInput[],
  variables: AgencyAutomationVariableMap,
  trigger: string,
  from: DetailColumns,
): DetailRows {
  const rows: DetailRows = { columns: [], auto: [], unknown: [], others: [] };
  const shown = new Set<string>();
  for (const input of inputs) {
    const source = Object.hasOwn(variables, input.name) ? variables[input.name] : undefined;
    if (!inputPossible(input, trigger)) {
      if (!source) rows.unknown.push(input);
      continue;
    }
    if (input.fill === 'column') {
      if (source && source.source !== 'contact_field') continue;
      const clear = given(source) ? undefined : suggested(input.name, input.label, from);
      rows.columns.push({ input, source, suggestion: clear?.source === 'contact_field' ? clear.field : null });
      shown.add(input.name);
    } else if (source?.source === 'fact' && source.fact === input.fact) {
      rows.auto.push(input);
      shown.add(input.name);
    }
  }
  rows.others = Object.keys(variables).filter((name) => !shown.has(name));
  return rows;
}

// ── What is still wrong, in words ────────────────────────────────────────────

/** Whether a line of "What it does" only names a branch's arm ("If Will pay:", "Otherwise:"), so it is no step. */
export function isArmLine(line: AgencyAutomationSummaryLine): boolean {
  return line.depth > 0 && /^(If .*|Otherwise):$/s.test(line.text.trim());
}

/** The lines with their step's number (1 on the first), null on an arm's name. */
export function numberedLines(lines: readonly AgencyAutomationSummaryLine[]): Array<AgencyAutomationSummaryLine & { step: number | null }> {
  let step = 0;
  return lines.map((line) => ({ ...line, step: isArmLine(line) ? null : (step += 1) }));
}

/** What an automation does, as its messages are named from: its lines, and the server's names for its messages. */
export type SaidSummary = Pick<AgencyAutomationSummary, 'lines' | 'messages'>;

/**
 * The messages among `steps` (0-based), as a sentence names them: by the server's own names (MV167:
 * "the email “payment_promise”"), since MagickVoice's builder numbers its steps another way. An older
 * server sends none: "the email in step 3", by the numbers of the list above.
 */
function messagesIn(steps: readonly number[], { lines, messages }: SaidSummary): string[] {
  if (messages) return steps.flatMap((step) => messages.filter((m) => m.step === step).map((m) => m.name));
  const numbered = numberedLines(lines).filter((l) => l.step !== null);
  return steps.flatMap((step) => {
    const text = numbered[step]?.text ?? '';
    const what = /^Sends email\b/.test(text) ? 'email'
      : /^Sends WhatsApp\b/.test(text) ? 'WhatsApp message'
        : /^Sends\b/.test(text) ? 'message' : null;
    return what === null ? [] : [`the ${what} in step ${step + 1}`];
  });
}

const joinAnd = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;

/** "the customer’s email", "‘policy_number’": a detail inside a sentence. */
function detailInSentence(input: Pick<AgencyAutomationSummaryInput, 'name' | 'label'>): string {
  const label = standardDetail(input.name)?.label ?? null;
  return label ? `the ${label.charAt(0).toLowerCase()}${label.slice(1)}` : `‘${input.label}’`;
}

/** What does not go while `input` has no value: "the email in step 3 is not sent". */
function consequence(input: Pick<AgencyAutomationSummaryInput, 'steps'>, said: SaidSummary, strict: boolean): string {
  const messages = strict ? messagesIn(input.steps, said) : [];
  return messages.length === 0
    ? 'the automation starts without it'
    : `${joinAnd(messages)} ${messages.length === 1 ? 'is' : 'are'} not sent`;
}

/** The warning on a detail with no column picked (MV178): it never holds the save. */
export function missingColumnWarning(input: AgencyAutomationSummaryInput, said: SaidSummary, strict: boolean): string {
  return `Choose the column that holds ${detailInSentence(input)}. Until you do, ${consequence(input, said, strict)}.`;
}

/** The warning on a detail a rule on `trigger` never has. */
export function unknownDetailWarning(input: AgencyAutomationSummaryInput, trigger: string, said: SaidSummary, strict: boolean): string {
  const when = isCallTrigger(trigger) ? 'when a call is not answered' : 'on a campaign’s own change, which has no customer';
  return `There is no ‘${input.label}’ ${when}, so ${consequence(input, said, strict)}.`;
}

/** The details only some buttons ask an agent for, and the buttons that do (PT1, PT2). */
const ASKED_FOR: ReadonlyArray<{ facts: readonly string[]; askedBy: (d: AgencyDispositionEntry) => boolean; sure: (c: AgencyAutomationCondition) => boolean }> = [
  {
    facts: ['promise_date', 'promise_amount'],
    askedBy: (d) => d.requires_promise === true,
    // Every op on the amount fails with no promise, so the calls that pass have one.
    sure: (c) => c.fact === 'promise_amount',
  },
  {
    facts: ['callback_at'],
    askedBy: (d) => d.requires_datetime === true || (d.requires_promise === true && d.promise_follow_up_days !== undefined),
    sure: (c) => c.fact === 'callback_booked' && c.value === 'yes',
  },
];

/**
 * One line for each detail that some of an "After each call" rule's calls never have (MV183): the
 * promise and the call-back time are asked for by some buttons only. Read from the rule's own "Only
 * if", so a rule kept to the buttons that ask says nothing. A note: it holds no save, and the
 * automation is still ready.
 */
export function sometimesUnknownNotes(
  inputs: readonly AgencyAutomationSummaryInput[],
  conditions: readonly AgencyAutomationCondition[],
  dispositions: readonly AgencyDispositionEntry[],
  said: SaidSummary,
  strict: boolean,
): string[] {
  const { buttons, others } = outcomeChoices(dispositions);
  const covered = [...buttons, ...others].filter(({ code }) => conditions.every((c) => {
    if (c.fact !== 'outcome_code' || c.value === undefined) return true;
    const named = (Array.isArray(c.value) ? c.value : [c.value]).map(String).includes(code);
    return c.op === 'neq' ? !named : named;
  }));
  return ASKED_FOR.flatMap(({ facts, askedBy, sure }) => {
    const needed = inputs.filter((i) => i.fact !== undefined && facts.includes(i.fact));
    if (needed.length === 0 || conditions.some(sure)) return [];
    const asks = covered.filter(({ code }) => dispositions.some((d) => d.code === code && askedBy(d)));
    if (asks.length === covered.length) return [];
    const what = joinAnd(needed.map(detailInSentence));
    const steps = [...new Set(needed.flatMap((i) => i.steps))].sort((a, b) => a - b);
    const then = consequence({ steps }, said, strict);
    return [asks.length === 0
      ? `None of this rule’s outcomes asks for ${what}, so ${then}.`
      : `Only ${joinAnd(asks.map(({ label }) => `‘${label}’`))} ${asks.length === 1 ? 'asks' : 'ask'} for ${what}. After any other outcome, ${then}.`];
  });
}

/**
 * How a saved rule and its automation differ now, in the domain's words (MV167), but for a column
 * still to pick, which has a warning of its own. On an automation not made for Agency a name it does
 * not list is left alone: it may pass on everything it is sent.
 */
export function ruleDrift(
  variables: AgencyAutomationVariableMap,
  trigger: string,
  automation: Pick<AgencyIntegrationAutomation, 'source'>,
  inputs: readonly AgencyAutomationSummaryInput[] | null,
): AgencyAutomationSummaryProblem[] {
  const drift = automationInputDrift({ variables, trigger }, inputs, { forwardsAll: !isAgencyCallAutomation(automation) });
  return driftProblems({ ...drift, needs: drift.needs.filter((i) => i.fill !== 'column') });
}

/**
 * The state the editor shows (MV179): the automation's own, but never "ready" while the rule still
 * lacks something it sends.
 */
export function shownState(summary: AgencyAutomationSummary, warnings: number): AgencyAutomationSummary['state'] {
  return summary.state === 'ready' && warnings > 0 ? 'needs_attention' : summary.state;
}

// ── How often ────────────────────────────────────────────────────────────────

/** What a new rule after a call is written with (MV162). */
export const NEW_RULE_FREQUENCY: AgencyAutomationFrequency = Object.freeze({ mode: 'once_per_contact' }) as AgencyAutomationFrequency;

/** The hours a rule starts with when "Once in … hours" is picked. */
const DEFAULT_HOURS = 24;

/** The choices of "How often"; the hours are typed beside the third. */
export const FREQUENCY_CHOICES: ReadonlyArray<{ mode: AgencyAutomationFrequencyMode; label: string }> = [
  { mode: 'every_call', label: frequencyWords(undefined) },
  { mode: 'once_per_contact', label: frequencyWords(NEW_RULE_FREQUENCY) },
  { mode: 'once_in_hours', label: 'Once in … hours per contact' },
];

/** `rule` running as often as `mode` says. */
export function withFrequencyMode(rule: AgencyAutomationRule, mode: AgencyAutomationFrequencyMode): AgencyAutomationRule {
  return { ...rule, frequency: mode === 'once_in_hours' ? { mode, hours: DEFAULT_HOURS } : { mode } };
}

export const FREQUENCY_HOURS_MESSAGE = `Type whole hours, from 1 to ${AGENCY_AUTOMATION_LIMITS.frequency_hours}.`;

/** What is wrong with `frequency`, or null. */
export function frequencyProblem(frequency: AgencyAutomationFrequency | undefined): string | null {
  if (frequency?.mode !== 'once_in_hours') return null;
  const { hours } = frequency;
  return Number.isInteger(hours) && hours >= 1 && hours <= AGENCY_AUTOMATION_LIMITS.frequency_hours ? null : FREQUENCY_HOURS_MESSAGE;
}
