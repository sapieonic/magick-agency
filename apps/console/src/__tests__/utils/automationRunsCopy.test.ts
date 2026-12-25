import { describe, it, expect } from 'vitest';
import {
  AGENCY_ACTION_RUN_REASONS,
  AGENCY_ACTION_RUN_DETAIL_REASONS,
  AGENCY_AUTOMATION_RUN_STATUS_FILTERS,
  type AgencyAutomationRunRow,
} from '@magick-agency/contracts/api/agency/automation-runs';
import { AGENCY_AUTOMATION_PAUSE_REASONS, AGENCY_AUTOMATION_TRIGGER_KINDS, type AgencyActionRunStatus, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import {
  AUTOMATION_PAUSE_REASON_WORDS,
  AUTOMATION_RUN_STATUS_CHOICES,
  AUTOMATION_RUN_REASON_WORDS,
  AUTOMATION_RUN_AUTOMATION_REASON_WORDS,
  AUTOMATION_RUN_UNKNOWN_FINAL,
  AUTOMATION_RUN_UNKNOWN_RETRYING,
  AUTOMATION_TRIGGER_LABELS,
  automationRunDetailLine,
  automationRunReasonLine,
  automationRunShown,
  automationRunTone,
  automationRunStatusLabel,
  statusesOf,
  automationRunTriggerLine,
  formatRunWhen,
} from '../../utils/integrations/automationRunsCopy';
import { automationRuleWords } from '../../utils/integrations/automationRuleWords';

/**
 * A run's reason line (`docs/integrations.md` MV62): always the page's own words for the reason,
 * never the server's `detail`; every reason the server can write has words; an unknown one reads as
 * the generic line; the server's line is only the muted Details line.
 */

const base = { tries: 0, next_attempt_at: '2026-11-20T11:15:00.000Z', action_kind: 'whatsapp_template' as const };

describe('the reason words', () => {
  it('every reason in the contract has a sentence, and nothing else does', () => {
    for (const reason of AGENCY_ACTION_RUN_REASONS) {
      expect(AUTOMATION_RUN_REASON_WORDS[reason], reason).toMatch(/^[A-Z].*\.$/);
    }
    expect(Object.keys(AUTOMATION_RUN_REASON_WORDS).sort()).toEqual([...AGENCY_ACTION_RUN_REASONS].sort());
  });

  it('a failed or skipped run says why in the page words, whatever detail the server sent', () => {
    expect(automationRunReasonLine({ ...base, status: 'skipped', reason: 'variable_unavailable' }))
      .toBe('A value the message needs was missing for this customer.');
    expect(automationRunReasonLine({ ...base, status: 'failed', reason: 'unexpected_error' }))
      .toBe('Something went wrong while sending.');
    expect(automationRunReasonLine({ ...base, status: 'cancelled', reason: 'automations_disabled' }))
      .toBe('Automations were switched off before it was sent.');
  });

  it('a reason that names a message is said in an automation\'s words on a run_automation run, as the server\'s line is', () => {
    const automation = { ...base, action_kind: 'run_automation' as const };
    expect(automationRunReasonLine({ ...automation, status: 'cancelled', reason: 'unclear_send_after_stop' }))
      .toBe('The campaign was stopped and an earlier start of this automation could not be confirmed in time, so it was not started again. It may already have started.');
    expect(automationRunReasonLine({ ...automation, status: 'failed', reason: 'key_rotated_after_unclear_send' }))
      .toBe('The MagickVoice key was replaced while this automation’s start was unclear, so it was not started again to avoid a duplicate.');
    expect(automationRunReasonLine({ ...automation, status: 'sent', reason: 'delivery_status_unchecked' }))
      .toBe('Started. Whether it finished was not checked after 48 hours.');
    // A message's run keeps a message's words.
    expect(automationRunReasonLine({ ...base, status: 'cancelled', reason: 'unclear_send_after_stop' }))
      .toBe('The campaign was stopped and an earlier send of this message could not be confirmed in time, so it was not sent again. It may already have gone.');
    expect(automationRunReasonLine({ ...base, status: 'sent', reason: 'delivery_status_unchecked' })).toBe('Sent. Delivery was not checked after 48 hours.');
    // None of the automation's words speak of a message, and each is a sentence.
    for (const [reason, words] of Object.entries(AUTOMATION_RUN_AUTOMATION_REASON_WORDS)) {
      expect(words, reason).toMatch(/^[A-Z].*\.$/);
      expect(words, reason).not.toMatch(/message|sent|send|deliver/i);
    }
  });

  it('a run waiting after a try says when it is tried next', () => {
    expect(automationRunReasonLine({ ...base, tries: 2, status: 'pending', reason: 'internal_error' }))
      .toBe(`Something went wrong on our side. It will be tried again at ${formatRunWhen(base.next_attempt_at)}.`);
  });

  it('a run deferred before its first try says when it is tried (the calling hours, the pace)', () => {
    expect(automationRunReasonLine({ ...base, tries: 0, status: 'pending', reason: 'outside_calling_hours' }))
      .toBe(`Waiting for the customer's calling hours to open. It will be tried again at ${formatRunWhen(base.next_attempt_at)}.`);
    expect(automationRunReasonLine({ ...base, tries: 0, status: 'pending', reason: 'pace_limited' }))
      .toBe(`Waiting to keep this account's steady sending pace. It will be tried again at ${formatRunWhen(base.next_attempt_at)}.`);
    expect(formatRunWhen(base.next_attempt_at)).toMatch(/^\d{1,2} Nov, \d{1,2}:\d{2} (AM|PM)$/);
  });

  it('a waiting run with no time to say, or a send under way for the first time, says only that it will be tried', () => {
    expect(automationRunReasonLine({ ...base, tries: 0, next_attempt_at: '', status: 'pending', reason: 'outside_calling_hours' }))
      .toBe("Waiting for the customer's calling hours to open. It will be tried again.");
    expect(automationRunReasonLine({ ...base, tries: 0, status: 'sending', reason: 'rate_limited' }))
      .toBe('MagickVoice asked us to slow down. It will be tried again.');
    expect(automationRunReasonLine({ ...base, tries: 1, status: 'sending', reason: 'rate_limited' }))
      .toBe(`MagickVoice asked us to slow down. It will be tried again at ${formatRunWhen(base.next_attempt_at)}.`);
  });

  it('a reason this build does not know reads as the generic line', () => {
    expect(automationRunReasonLine({ ...base, status: 'sending', reason: 'quiet_hours_new' })).toBe(AUTOMATION_RUN_UNKNOWN_RETRYING);
    expect(automationRunReasonLine({ ...base, status: 'pending', reason: 'quiet_hours_new' }))
      .toBe(`Something went wrong. It will be tried again at ${formatRunWhen(base.next_attempt_at)}.`);
    expect(automationRunReasonLine({ ...base, status: 'failed', reason: 'quiet_hours_new' })).toBe(AUTOMATION_RUN_UNKNOWN_FINAL);
    expect(automationRunReasonLine({ ...base, status: 'skipped', reason: 'toString' })).toBe(AUTOMATION_RUN_UNKNOWN_FINAL);
  });

  it('no line for a run that went, or one with no reason', () => {
    expect(automationRunReasonLine({ ...base, status: 'sent', reason: 'rate_limited' })).toBeNull();
    // A sent run whose delivery checks stopped at the ceiling says so (MV73).
    expect(automationRunReasonLine({ ...base, status: 'sent', reason: 'delivery_status_unchecked' })).toBe('Sent. Delivery was not checked after 48 hours.');
    expect(automationRunReasonLine({ ...base, status: 'failed', reason: null })).toBeNull();
  });
});

describe('the details line', () => {
  it("is the server's line, marked as details, and only when sent", () => {
    expect(automationRunDetailLine({ detail: "variable '1' has no value for this call" })).toBe("Details: variable '1' has no value for this call");
    expect(automationRunDetailLine({ detail: null })).toBeNull();
    expect(automationRunDetailLine({ detail: '  ' })).toBeNull();
  });

  it('the reasons that may carry a line are reasons with words', () => {
    for (const reason of AGENCY_ACTION_RUN_DETAIL_REASONS) expect(AUTOMATION_RUN_REASON_WORDS[reason]).toBeTruthy();
  });
});

/** One word set for what made a rule fire: the run log's Rule column and a kept rule's words. */
describe('AUTOMATION_TRIGGER_LABELS', () => {
  it('has words for every trigger kind', () => {
    for (const kind of AGENCY_AUTOMATION_TRIGGER_KINDS) expect(AUTOMATION_TRIGGER_LABELS[kind]?.trim()).toBeTruthy();
  });

  it('is what a kept campaign-trigger rule says too', () => {
    for (const kind of ['campaign.paused', 'campaign.stopped', 'campaign.completed'] as const) {
      const rule: AgencyAutomationRule = {
        id: 'kept', enabled: true, call_types: ['campaign'], trigger: { kind },
        action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
      };
      expect(automationRuleWords(rule, []).what.startsWith(`${AUTOMATION_TRIGGER_LABELS[kind]}:`)).toBe(true);
    }
  });
});

describe('an automation run in its own words (MV115, MV116)', () => {
  it('Started and Completed for an automation, Sent and Delivered for a message; the filter names both', () => {
    expect(automationRunStatusLabel('sent', 'run_automation')).toBe('Started');
    expect(automationRunStatusLabel('delivered', 'run_automation')).toBe('Completed');
    expect(automationRunStatusLabel('failed', 'run_automation')).toBe('Failed');
    expect(automationRunStatusLabel('sent', 'whatsapp_template')).toBe('Sent');
    expect(automationRunStatusLabel('delivered')).toBe('Delivered');
  });

  it('says why an automation failed or was cancelled, on the run that stopped', () => {
    expect(automationRunReasonLine({ status: 'failed', reason: 'automation_failed', tries: 1, next_attempt_at: '', action_kind: 'run_automation' })).toBe('The MagickVoice automation failed.');
    expect(automationRunReasonLine({ status: 'cancelled', reason: 'automation_cancelled', tries: 1, next_attempt_at: '', action_kind: 'run_automation' }))
      .toBe('The MagickVoice automation was cancelled on MagickVoice.');
  });
});

describe('what a run came to for the customer (MV184)', () => {
  type Result = NonNullable<AgencyAutomationRunRow['automation']>['result'];
  const shown = (status: AgencyActionRunStatus, result?: Result) =>
    automationRunShown({ status, automation: { automation_id: 'auto_1', ...(result === undefined ? {} : { result }) } });

  it.each<[AgencyActionRunStatus, Result, string, string]>([
    ['delivered', 'sent', 'delivered', 'Completed'],
    ['delivered', 'partly_sent', 'partly_sent', 'Partly sent'],
    ['delivered', 'not_sent', 'not_sent', 'Not sent'],
    ['delivered', 'not_confirmed', 'not_confirmed', 'Not confirmed'],
    ['delivered', null, 'delivered', 'Completed'],
    ['delivered', undefined, 'delivered', 'Completed'],
    ['sent', 'waiting', 'waiting', 'Waiting'],
    ['sent', null, 'sent', 'Started'],
    ['failed', 'failed', 'failed', 'Failed'],
    ['failed', 'partly_sent', 'partly_sent', 'Partly sent'],
    ['failed', 'sent', 'failed', 'Failed'],
    ['cancelled', null, 'cancelled', 'Cancelled'],
  ])('%s with the result %s is listed as %s and reads %s', (status, result, value, word) => {
    expect(shown(status, result)).toBe(value);
    expect(automationRunStatusLabel(shown(status, result), 'run_automation')).toBe(word);
  });

  it('a result this build does not know reads as the run’s status', () => {
    expect(shown('delivered', 'something_new' as Result)).toBe('delivered');
  });

  it.each([
    ['partly_sent', 'warn'], ['not_confirmed', 'warn'], ['waiting', 'warn'], ['not_sent', 'bad'], ['failed', 'bad'], ['delivered', 'good'],
  ] as const)('%s looks %s', (value, tone) => {
    expect(automationRunTone(value)).toBe(tone);
  });

  it('a WhatsApp message’s run is by its status alone', () => {
    expect(automationRunShown({ status: 'delivered', automation: null })).toBe('delivered');
  });

  it('every value the server lists runs by is in exactly one choice, whose words are the badge’s', () => {
    const asked = AUTOMATION_RUN_STATUS_CHOICES.flatMap((c) => c.statuses);
    expect([...asked].sort()).toEqual([...AGENCY_AUTOMATION_RUN_STATUS_FILTERS].sort());
    for (const choice of AUTOMATION_RUN_STATUS_CHOICES) {
      for (const value of choice.statuses) {
        for (const kind of ['whatsapp_template', 'run_automation'] as const) {
          expect(choice.label.toLowerCase().split(' or '), `${value} ${kind}`).toContain(automationRunStatusLabel(value, kind).toLowerCase());
        }
      }
    }
  });

  it('"Waiting" asks for both kinds of wait', () => {
    expect(statusesOf(['failed', 'pending'])).toEqual(['pending', 'waiting', 'failed']);
    expect(statusesOf([])).toEqual([]);
  });

  it('an automation that failed after its line said what went does not say "failed" a second time', () => {
    const run = { status: 'failed' as const, reason: 'automation_failed' as const, tries: 1, next_attempt_at: '', action_kind: 'run_automation' as const };
    const line = 'WhatsApp sent. Email not sent: the automation was switched off in MagickVoice.';
    expect(automationRunReasonLine({ ...run, automation: { automation_id: 'auto_1', line } })).toBe('The MagickVoice automation did not finish.');
    expect(automationRunReasonLine({ ...run, automation: { automation_id: 'auto_1', line: null } })).toBe('The MagickVoice automation failed.');
  });
});

describe('a campaign trigger’s run (MV144)', () => {
  it('every pause reason in the contract has words, and nothing else does', () => {
    expect(Object.keys(AUTOMATION_PAUSE_REASON_WORDS).sort()).toEqual([...AGENCY_AUTOMATION_PAUSE_REASONS].sort());
    for (const reason of AGENCY_AUTOMATION_PAUSE_REASONS) expect(AUTOMATION_PAUSE_REASON_WORDS[reason]).toMatch(/^paused /);
  });

  it('says the pause’s reason on a pause’s run only', () => {
    expect(automationRunTriggerLine({ trigger: 'campaign.paused', pause_reason: 'supervisor' })).toBe('When the campaign is paused: paused by a supervisor');
    expect(automationRunTriggerLine({ trigger: 'campaign.paused', pause_reason: null })).toBe('When the campaign is paused');
    expect(automationRunTriggerLine({ trigger: 'campaign.completed', pause_reason: 'supervisor' })).toBe('When the campaign is completed');
  });
});
