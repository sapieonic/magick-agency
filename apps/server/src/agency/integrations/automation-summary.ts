/**
 * What a MagickVoice automation does, whether it can run for the next call, and what it needs, in the
 * server's words (docs/integrations.md MV166–MV168). Built from what MagickVoice's one-automation
 * read says of its steps, senders and templates; pure, so the picker's read and the campaign's checks
 * say the same thing of the same automation.
 *
 * **Never ready without MagickVoice saying so.** An older one that says nothing is `not_described`;
 * one that could not check its senders just now is `not_checked`.
 *
 * The words name senders and templates of the account's own MagickVoice, never a customer, a message's
 * text or a web address.
 */
import {
  AGENCY_AUTOMATION_STANDARD_DETAILS,
  AGENCY_AUTOMATION_VALUE_NAME_RE,
  type AgencyAutomationRule,
} from '@magick-agency/contracts/agency';
import type {
  AgencyAutomationSummary,
  AgencyAutomationSummaryInput,
  AgencyAutomationSummaryLine,
  AgencyAutomationSummaryProblem,
  AgencyAutomationSummaryState,
  AgencyCampaignAutomationCheck,
} from '@magick-agency/contracts/api/agency/integrations';
import { automationInputDrift, driftProblems } from '@magick-agency/domain/automation-inputs';
import { capital, channelWordsFor, detailWords, plainName, type ChannelWords } from './automation-channel-words.js';
import type { IntegrationAutomation, IntegrationAutomationProblem, IntegrationAutomationStep } from './integration-transport.js';

type Words = (channel: string | null) => ChannelWords;

const quoted = (name: string): string => `“${name}”`;
const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** A wait's length: its two largest units ("2 days", "1 hour 30 minutes"), or null when it does not say. */
export function waitWords(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return plural(Math.round(seconds), 'second');
  const minutes = Math.round(seconds / 60);
  const parts = [
    [Math.floor(minutes / 1440), 'day'], [Math.floor((minutes % 1440) / 60), 'hour'], [minutes % 60, 'minute'],
  ] as const;
  return parts.filter(([n]) => n > 0).slice(0, 2).map(([n, unit]) => plural(n, unit)).join(' ');
}

/** A send step's sender as people know it: "Sales phone, +919000000099"; an email's is its from-address. */
function senderWords(step: IntegrationAutomationStep): string {
  const name = plainName(step.connection?.name);
  const address = plainName(step.connection?.address);
  if (step.channel === 'email') return address ?? name ?? 'its sender';
  return name === null ? 'its sender' : address === null ? name : `${name}, ${address}`;
}

function stepWords(step: IntegrationAutomationStep, words: Words): string {
  switch (step.kind) {
    case 'send': {
      const template = step.channel === 'email' ? plainName(step.template?.name) : null;
      const what = words(step.channel).name === 'message' ? 'a message' : words(step.channel).name;
      return `Sends ${what}${template === null ? '' : ` ${quoted(template)}`} from ${senderWords(step)}`;
    }
    case 'wait': {
      const time = waitWords(step.wait_seconds);
      return time === null ? 'Waits' : `Waits ${time}`;
    }
    case 'webhook': return 'Calls a web address';
    case 'branch': return 'Then, depending on the result:';
    default: return 'Does something Agency does not know yet';
  }
}

/**
 * "What it does", a line per step in walk order. A branch's arms are headed "If …:" and "Otherwise:"
 * one level in from the branch, and an arm's steps one level in from its heading.
 */
export function automationLines(steps: readonly IntegrationAutomationStep[]): AgencyAutomationSummaryLine[] {
  const words = wordsOf(steps);
  const lines: AgencyAutomationSummaryLine[] = [];
  /** The arm last headed at each depth. */
  const armAt: Array<string | undefined> = [];
  for (const step of steps) {
    const depth = Math.max(0, Math.trunc(step.depth) || 0);
    armAt.length = Math.min(armAt.length, depth + 1);
    if (depth > 0 && step.arm && armAt[depth] !== step.arm.id) {
      armAt[depth] = step.arm.id;
      const label = plainName(step.arm.label);
      lines.push({ text: step.arm.id === 'otherwise' ? 'Otherwise:' : label === null ? 'If its condition is met:' : `If ${label}:`, depth: depth * 2 - 1 });
    }
    // A branch opens new arms one level down, whatever a branch before it left there.
    if (step.kind === 'branch') armAt.length = Math.min(armAt.length, depth + 1);
    lines.push({ text: `${stepWords(step, words)}${step.conditional ? ' (only if its condition is met)' : ''}`, depth: depth * 2 });
  }
  return lines;
}

const wordsOf = (steps: readonly IntegrationAutomationStep[]): Words => channelWordsFor(steps.filter((s) => s.kind === 'send').map((s) => s.channel));

function problemText(problem: IntegrationAutomationProblem, step: IntegrationAutomationStep | undefined, words: Words): string {
  const n = problem.step + 1;
  const sender = capital(plainName(step?.connection?.name) ?? 'its sender');
  const named = plainName(step?.template?.name);
  const template = named === null ? `The template of step ${n}` : `The template ${quoted(named)}`;
  switch (problem.code) {
    case 'connection_inactive':
      return step?.channel === 'whatsapp_personal'
        ? `${sender} is logged out. Link it again in MagickVoice.`
        : `${sender} is not working. Check it in MagickVoice.`;
    case 'connection_missing': return `The sender of step ${n} is no longer available. Choose another in MagickVoice.`;
    case 'template_missing': return `${template} was not found in MagickVoice.`;
    case 'template_not_approved': return `${template} is not approved yet.`;
    case 'capability_disabled': {
      const channel = words(step?.channel ?? null).name;
      return `${channel === 'message' ? 'This kind of message' : capital(channel)} is not switched on for this MagickVoice account.`;
    }
    case 'unfilled_blank': {
      const blank = plainName(problem.blank);
      return `${template} has a blank${blank === null ? '' : `, ${blank},`} with no value. Fix the step in MagickVoice.`;
    }
    default: return `Step ${n} has a problem. Check it in MagickVoice.`;
  }
}

/** Which message stops and which still go; `stopped` every step with a problem. Empty for a step that sends nothing. */
function problemEffect(problem: IntegrationAutomationProblem, steps: readonly IntegrationAutomationStep[], stopped: ReadonlySet<number>, words: Words): string {
  const step = steps.find((s) => s.index === problem.step);
  if (step?.kind !== 'send') return '';
  const others = steps.filter((s) => s.kind === 'send' && s.index !== step.index);
  const rest = others.length === 0 ? ' Nothing else is affected.'
    : others.some((s) => !stopped.has(s.index)) ? ' The other messages still go.'
    // Every other message is stopped too: its own problem says so.
    : '';
  return `Until then the ${words(step.channel).one} in step ${problem.step + 1} is not sent.${rest}`;
}

/** The problems MagickVoice lists, in words. */
export function automationProblems(
  problems: readonly IntegrationAutomationProblem[], steps: readonly IntegrationAutomationStep[],
): AgencyAutomationSummaryProblem[] {
  const words = wordsOf(steps);
  const stopped = new Set(problems.map((p) => p.step));
  return problems.map((p) => ({
    text: problemText(p, steps.find((s) => s.index === p.step), words),
    effect: problemEffect(p, steps, stopped, words),
  }));
}

/** MagickVoice says it is not ready and names nothing this build can read. */
const UNSAID_PROBLEM: AgencyAutomationSummaryProblem = { text: 'This automation has a problem. Check it in MagickVoice.', effect: '' };

/** The details it reads (MV166): a standard one Agency has a fact for is filled by itself; any other comes from a column. */
function summaryInputs(automation: IntegrationAutomation): AgencyAutomationSummaryInput[] | null {
  if (!automation.inputs) return null;
  return automation.inputs.filter((i) => AGENCY_AUTOMATION_VALUE_NAME_RE.test(i.name)).map((input) => {
    const standard = AGENCY_AUTOMATION_STANDARD_DETAILS.find((d) => d.name === input.name);
    const label = standard?.label ?? plainName(input.label) ?? input.name;
    return standard?.fact
      ? { name: input.name, label, fill: 'auto', fact: standard.fact, steps: [...input.steps] }
      : { name: input.name, label, fill: 'column', steps: [...input.steps] };
  });
}

function stateOf(automation: IntegrationAutomation, problems: readonly unknown[]): AgencyAutomationSummaryState {
  // Off is known whatever else MagickVoice says, or leaves out.
  if (automation.status !== 'active') return 'paused';
  if (!automation.steps || automation.ready === undefined) return 'not_described';
  if (automation.ready === null) return 'not_checked';
  return automation.ready && problems.length === 0 ? 'ready' : 'needs_attention';
}

/** `automation` as {@link AgencyAutomationSummary}. */
export function summarizeAutomation(automation: IntegrationAutomation): AgencyAutomationSummary {
  const steps = automation.steps ?? [];
  const listed = automationProblems(automation.problems ?? [], steps);
  const problems = automation.ready === false && listed.length === 0 ? [UNSAID_PROBLEM] : listed;
  return { state: stateOf(automation, problems), lines: automationLines(steps), problems, inputs: summaryInputs(automation) };
}

/**
 * Whether a name the automation does not read may still matter there (MV167): one not made for Agency
 * that calls a web address may post on everything it was sent, so a rule's extra name is no difference.
 */
export function forwardsAll(automation: IntegrationAutomation): boolean {
  return automation.source !== 'agency_call' && (automation.steps ?? []).some((s) => s.kind === 'webhook');
}

/** What a read of one automation says of it, for {@link checkRule}. */
export type AutomationReading =
  | { kind: 'read'; name: string; summary: AgencyAutomationSummary; forwardsAll: boolean }
  /** MagickVoice has no automation with this id. */
  | { kind: 'missing' }
  /** It could not be asked just now. */
  | { kind: 'unknown' };

/** The line of a rule whose automation is gone. */
export const AUTOMATION_GONE: AgencyAutomationSummaryProblem = {
  text: 'This automation is no longer in MagickVoice. Open the rule and choose another.',
  effect: 'Until then this rule sends nothing.',
};

/**
 * One rule checked (MV168): its automation's state and problems, and what the rule sends that the
 * automation no longer reads, or the other way round. Such a difference needs attention even when the
 * senders could not be checked; an automation that is switched off stays `paused`, its problems beside it.
 */
export function checkRule(
  rule: AgencyAutomationRule & { action: { kind: 'run_automation' } }, reading: AutomationReading,
): AgencyCampaignAutomationCheck {
  const base = { rule_id: rule.id, automation_id: rule.action.automation_id };
  if (reading.kind === 'missing') return { ...base, automation_name: null, state: 'needs_attention', problems: [AUTOMATION_GONE] };
  if (reading.kind === 'unknown') return { ...base, automation_name: null, state: 'not_checked', problems: [] };
  const { summary } = reading;
  const drift = driftProblems(automationInputDrift(
    { variables: rule.action.variables ?? {}, trigger: rule.trigger.kind }, summary.inputs, { forwardsAll: reading.forwardsAll }));
  return {
    ...base,
    automation_name: reading.name,
    state: drift.length > 0 && summary.state !== 'paused' ? 'needs_attention' : summary.state,
    problems: [...summary.problems, ...drift],
  };
}
