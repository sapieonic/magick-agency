/**
 * ─── AUTOMATION INPUTS — WHAT AN AUTOMATION ASKS A RULE FOR (docs/integrations.md MV166–MV168) ──
 *
 * A LEAF module over the contract, `automation-rules.ts` and `customer-name.ts`: which column of the
 * campaign's list probably holds a detail ({@link suggestColumn}, the rule editor's), whether a
 * saved rule still sends what its automation asks for ({@link automationInputDrift}, the editor's and
 * the campaign's checks'), and how often a rule runs in words ({@link frequencyWords}). Pure, so the
 * server and the console say the same thing of the same rule.
 */
import {
  AGENCY_AUTOMATION_STANDARD_DETAILS,
  type AgencyAutomationFrequency,
} from '@magick-agency/contracts/agency';
import type { AgencyAutomationSummaryInput, AgencyAutomationSummaryProblem } from '@magick-agency/contracts/api/agency/integrations';
import { factAllowedOn, isCallTrigger } from './automation-rules';
import { NAME_GUESS_COLUMNS, squashColumnName } from './customer-name';

/** Column names read as the customer's name or email when none has the detail's own name. */
const COLUMN_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  customer_name: [...NAME_GUESS_COLUMNS, 'customer', 'contact_name', 'client_name', 'borrower_name'],
  customer_email: ['email', 'email_id', 'email_address', 'e-mail_id', 'mail', 'mail_id', 'contact_email', 'client_email'],
};

/** The standard detail called `name` (MV166), or undefined for a name of the automation's own. */
export function standardDetail(name: string): (typeof AGENCY_AUTOMATION_STANDARD_DETAILS)[number] | undefined {
  return AGENCY_AUTOMATION_STANDARD_DETAILS.find((d) => d.name === name);
}

/** What people call the detail `name`: the standard one's label, else the name as it is. */
export function detailLabel(name: string): string {
  return standardDetail(name)?.label ?? name;
}

/**
 * The column of `columns` that holds the detail `name`, when it is clear, else null (MV166):
 *
 *  1. for `customer_name`, the campaign's own name column (`options.nameColumn`, its `name` role),
 *     when the list has it;
 *  2. the one column named as the detail or its label, ignoring case, spaces, `_`, `-` and `.`
 *     (`squashColumnName`);
 *  3. for `customer_name` and `customer_email`, the one column whose name is a usual one for it.
 *
 * Two columns that match at a step are never guessed between: null, and the person chooses.
 */
export function suggestColumn(
  name: string,
  label: string,
  columns: readonly string[],
  options: { nameColumn?: string | null } = {},
): string | null {
  if (name === 'customer_name' && options.nameColumn && columns.includes(options.nameColumn)) return options.nameColumn;
  const only = (wanted: readonly string[]): string | null | undefined => {
    const squashed = new Set(wanted.map(plain).filter((w) => w !== ''));
    const found = [...new Set(columns)].filter((c) => squashed.has(plain(c)));
    return found.length === 0 ? undefined : found.length === 1 ? found[0]! : null;
  };
  const exact = only([name, label]);
  if (exact !== undefined) return exact;
  return only(Object.hasOwn(COLUMN_SYNONYMS, name) ? COLUMN_SYNONYMS[name]! : []) ?? null;
}

/** A column's name or a label, as they are compared: squashed, an apostrophe of either kind dropped. */
const plain = (text: string): string => squashColumnName(text).replace(/['’]/g, '');

/** What a rule's saved map and its automation's details differ by (MV167). */
export interface AutomationInputDrift {
  /** Details the automation reads that the rule does not send. */
  needs: AgencyAutomationSummaryInput[];
  /** Names the rule sends that the automation no longer reads. */
  unused: string[];
}

/**
 * How a saved rule's map differs from what its automation reads now (MV167). `inputs` null (an older
 * MagickVoice, which does not say): no difference can be told, so none. A detail a rule with this
 * `trigger` can never have (an agent's notes on an unanswered call, a customer on a campaign's own
 * trigger) is not one it lacks. With `forwardsAll` (an automation not made for Agency calls, which
 * may pass on everything it is sent) an unread name is no difference.
 */
export function automationInputDrift(
  rule: { variables: Readonly<Record<string, unknown>>; trigger: string },
  inputs: readonly AgencyAutomationSummaryInput[] | null,
  options: { forwardsAll?: boolean } = {},
): AutomationInputDrift {
  if (inputs === null) return { needs: [], unused: [] };
  const possible = (input: AgencyAutomationSummaryInput) =>
    input.fact !== undefined ? factAllowedOn(input.fact, rule.trigger) : isCallTrigger(rule.trigger);
  const read = new Set(inputs.map((i) => i.name));
  return {
    needs: inputs.filter((i) => !Object.hasOwn(rule.variables, i.name) && possible(i)),
    unused: options.forwardsAll ? [] : Object.keys(rule.variables).filter((name) => !read.has(name)),
  };
}

/** {@link automationInputDrift} in words, one problem per detail (MV167). `effect` is empty: the words say what to do,
 * and name the editor's button, since saving a rule as it is changes nothing in it (MV179). */
export function driftProblems(drift: AutomationInputDrift): AgencyAutomationSummaryProblem[] {
  return [
    ...drift.needs.map((i) => ({
      text: `This automation now also needs ${i.label}. ${i.fill === 'column' ? 'Choose its column in the rule, then save.' : 'Press “Update the rule” in the rule, then save.'}`,
      effect: '',
    })),
    ...drift.unused.map((name) => ({
      text: `This automation no longer uses ${detailLabel(name)}. Press “Update the rule” in the rule, then save, to stop sending it.`, effect: '',
    })),
  ];
}

/** How often a rule runs for one contact, in words (MV162); a rule that does not say runs on every call. */
export function frequencyWords(frequency: AgencyAutomationFrequency | undefined): string {
  switch (frequency?.mode) {
    case 'once_per_contact': return 'Once per contact in this campaign';
    case 'once_in_hours': return `Once in ${frequency.hours} ${frequency.hours === 1 ? 'hour' : 'hours'} per contact`;
    default: return 'Every call';
  }
}
