/**
 * What a started automation did, as the run log says it (docs/integrations.md MV169): the steps
 * MagickVoice reported kept as {@link StoredRunStep}s, and one line of the server's words built from
 * them. Pure.
 *
 * **Never a claim MagickVoice did not make.** A finished run that carried no steps (an older
 * MagickVoice) says so, and only a step reported `sent` is ever said to be sent.
 *
 * **Never the customer's.** The words name the account's own sender, the detail that had no value and
 * the channel; the number and the address a message went to are not in the steps and never said.
 */
import type { AgencyActionRunStatus } from '@magick-agency/contracts/agency';
import { formatDayMonthTime } from '@magick-agency/domain/automation-values';
import { automationStoppedWords } from './action-run-status.js';
import { blankWords, capital, channelWordsFor, plainName, type ChannelWords } from './automation-channel-words.js';
import type { IntegrationAutomationRunStep } from './integration-transport.js';

/** One step as `agency_action_runs.steps` keeps it: only what the line reads. */
export type StoredRunStep = Pick<
  IntegrationAutomationRunStep, 'index' | 'kind' | 'channel' | 'status' | 'error_code' | 'blank' | 'connection_name' | 'template_name'
>;

/** The most steps kept of one run. */
export const STEPS_KEPT = 50;

/** The reported steps as they are kept, field by field, or null when MagickVoice reported none. */
export function storedSteps(steps: readonly IntegrationAutomationRunStep[] | null | undefined): StoredRunStep[] | null {
  if (!steps) return null;
  return steps.slice(0, STEPS_KEPT).map((s) => ({
    index: s.index, kind: s.kind, channel: s.channel, status: s.status, error_code: s.error_code,
    blank: plainName(s.blank), connection_name: plainName(s.connection_name), template_name: plainName(s.template_name),
  }));
}

/** What {@link automationRunLine} reads of a run. */
export interface RunLineFacts {
  status: AgencyActionRunStatus;
  reason: string | null;
  detail: string | null;
  steps: readonly StoredRunStep[] | null;
  /** When the wait it is at ends; one already past is no wait. */
  waitingUntil: Date | null;
  /** The zone its time is written in (`automationZone`). */
  timezone: string;
  /** Whether the run is about a call, not a campaign's own transition. */
  aboutCall: boolean;
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;

/** `items` counted by `key`, in first-seen order. */
function countBy<T>(items: readonly T[], key: (item: T) => string): Array<[string, number, T]> {
  const groups = new Map<string, [string, number, T]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group[1] += 1;
    else groups.set(k, [k, 1, item]);
  }
  return [...groups.values()];
}

/** What became of a message that failed, after its channel's name; `n` messages at once. */
function notSentWords(step: StoredRunStep, n: number): string {
  // MagickVoice took it, then it failed: whether it ever left is not said, so neither is "sent".
  if (step.error_code === 'delivery_failed') return `not delivered: ${n === 1 ? 'it' : 'they'} did not reach the contact`;
  const why = whyNotSent(step, n);
  // Nobody can say whether it went, so it is never called not sent.
  return why === null ? `we could not confirm whether ${n === 1 ? 'it was' : 'they were'} sent` : `not sent: ${why}`;
}

/**
 * Why a message was not sent, or null when that is not certain: MagickVoice's general `step_failed`, which
 * also stands for a send it tried and never heard back on, and a code this build does not know.
 */
function whyNotSent(step: StoredRunStep, n: number): string | null {
  // A name MagickVoice gave no longer has one when its sender was deleted.
  const sender = step.connection_name ?? 'its sender';
  const reachedBy = step.channel === 'email' ? 'email address' : step.channel === 'whatsapp' || step.channel === 'whatsapp_personal' ? 'number' : 'address';
  switch (step.error_code) {
    case 'recipient_missing': return `no ${reachedBy} for this contact`;
    case 'recipient_invalid': return `the contact’s ${reachedBy} is not valid`;
    case 'connection_inactive': return step.channel === 'whatsapp_personal' ? `${sender} is logged out` : `${sender} is not working`;
    case 'connection_missing': return 'the sender is no longer available';
    case 'unfilled_blank': return step.blank === null ? 'one of its details has no value' : `no value for ${blankWords(step.blank, step.template_name)}`;
    case 'insufficient_credits': return 'not enough MagickVoice credits';
    case 'template_missing': return 'the template was not found';
    case 'template_not_approved': return 'the template is not approved yet';
    case 'capability_disabled': return 'this kind of message is switched off on the MagickVoice account';
    // Not by whom: MagickVoice's own checks refuse a message too, before WhatsApp or the email service sees it.
    case 'provider_rejected': return n === 1 ? 'the message was refused' : 'the messages were refused';
    default: return null;
  }
}

/** "WhatsApp sent.", "WhatsApp and email sent.", "2 WhatsApp messages and 1 email sent." */
function sentWords(sent: readonly StoredRunStep[], words: (channel: string | null) => ChannelWords): string {
  const groups = countBy(sent, (s) => words(s.channel).name);
  const one = groups.every(([, n]) => n === 1);
  return `${capital(listed(groups.map(([name, n, s]) => (one ? name : `${n} ${n === 1 ? words(s.channel).one : words(s.channel).many}`))))} sent.`;
}

/** The run's line, or null while it has not started and when its reason says all there is. */
export function automationRunLine(run: RunLineFacts, now: Date): string | null {
  switch (run.status) {
    case 'skipped': return run.reason === 'already_ran_for_contact' ? `Skipped. ${run.detail ?? 'Already ran for this contact'}.` : null;
    // Its reason (an answer that could not be read, MV96) says more than "no result yet" would.
    case 'sent': return run.reason !== null ? null : stepsLine(run, now) ?? 'Started. No result yet.';
    case 'delivered':
    case 'read':
      return stepsLine(run, now) ?? (run.steps?.every((s) => s.status === 'skipped' && (isMessage(s) || isWebhook(s)))
        ? `Nothing was sent: no step applied${run.aboutCall ? ' to this call' : ''}.`
        : 'Completed in MagickVoice. It did not say what was sent.');
    // Ended early: what it did before then, beside the reason.
    case 'failed': return [stepsLine(run, now), stoppedLine(run)].filter((l) => l !== null).join(' ') || null;
    case 'cancelled': return stepsLine(run, now);
    default: return null;
  }
}

/**
 * A run ended because its automation was switched off or deleted while it waited (MV169): what was still
 * to come was not sent, and why. MagickVoice reports a message it never reached as `skipped`, the same as
 * one on a branch not taken, so one alone is named and several are not counted.
 */
function stoppedLine(run: RunLineFacts): string | null {
  const why = automationStoppedWords(run.reason, run.detail);
  if (why === null) return null;
  const messages = (run.steps ?? []).filter(isMessage);
  const left = messages.filter((s) => s.status === 'skipped');
  if (left.length === 0) return `${capital(why)} before it finished.`;
  const words = channelWordsFor(messages.map((s) => s.channel));
  const who = left.length === 1 ? capital(words(left[0]!.channel).name)
    : left.length === messages.length ? 'Its messages' : 'Its other messages';
  return `${who} ${left.length === 1 ? '' : 'were '}not sent: ${why}.`;
}

const isMessage = (s: StoredRunStep): boolean => s.kind === 'send';
/** A failed message nobody can say was sent or not. */
const isUnconfirmed = (s: StoredRunStep): boolean => s.error_code !== 'delivery_failed' && whyNotSent(s, 1) === null;
const isWebhook = (s: StoredRunStep): boolean => s.kind === 'webhook';

/** What the steps did and what the run waits for, or null when no step has done anything and it waits for none. */
function stepsLine(run: RunLineFacts, now: Date): string | null {
  const steps = run.steps ?? [];
  const words = channelWordsFor(steps.filter(isMessage).map((s) => s.channel));
  const messages = steps.filter(isMessage);
  const sent = messages.filter((s) => s.status === 'sent');
  const failed = messages.filter((s) => s.status === 'failed');
  const toCome = run.status === 'sent' ? messages.filter((s) => s.status === 'pending' || s.status === 'waiting') : [];
  const parts: string[] = [];

  if (failed.length === 0) {
    if (sent.length > 0) parts.push(sentWords(sent, words));
  } else {
    // A skipped step is not counted: its branch or condition did not apply (MV169). Nothing is counted
    // beside a message nobody can say was sent or not.
    const all = sent.length + failed.length + toCome.length;
    if (failed.some(isUnconfirmed)) {
      if (sent.length > 0) parts.push(sentWords(sent, words));
    } else if (all > 1) parts.push(`${sent.length} of ${all} sent.`);
    for (const [, n, s] of countBy(failed, (step) => `${words(step.channel).name}|${notSentWords(step, 1)}`)) {
      const channel = words(s.channel);
      parts.push(`${n === 1 ? capital(channel.name) : `${n} ${channel.many}`}${isUnconfirmed(s) ? ':' : ''} ${notSentWords(s, n)}.`);
    }
  }

  const webhooks = steps.filter(isWebhook);
  // A failed one may have been reached: its answer was an error, or never came.
  for (const [status, one, many] of [['sent', ' called', ' called'], ['failed', ': we could not confirm the call', ': we could not confirm the calls']] as const) {
    const n = webhooks.filter((s) => s.status === status).length;
    if (n > 0) parts.push(`${n === 1 ? `Web address${one}` : `${n} web addresses${many}`}.`);
  }

  const until = openWait(run, now);
  if (until !== null) {
    const next = steps.find((s) => s.status === 'waiting');
    const to = next === undefined ? '' : isWebhook(next) ? ' to call a web address' : isMessage(next) ? ` to send the ${words(next.channel).one}` : '';
    const at = formatDayMonthTime(until, run.timezone);
    parts.push(at === null ? `Waiting${to}.` : `Waiting until ${at}${to}.`);
  }
  return parts.length === 0 ? null : parts.join(' ');
}

/** The wait a started run is at, or null: none, one already over, or the run finished. */
export function openWait(run: Pick<RunLineFacts, 'status' | 'waitingUntil'>, now: Date): Date | null {
  return run.status === 'sent' && run.waitingUntil !== null && run.waitingUntil > now ? run.waitingUntil : null;
}
