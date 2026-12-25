import { describe, expect, it } from 'vitest';
import { automationRunLine, storedSteps, type RunLineFacts, type StoredRunStep } from '../../../../src/agency/integrations/automation-run-line.js';
import { automationRunOutcomeOf } from '../../../../src/agency/integrations/action-run-status.js';
import { INTEGRATION_AUTOMATION_STEP_ERROR_CODES } from '../../../../src/agency/integrations/integration-transport.js';

/** What a started automation did, as the run log says it (docs/integrations.md MV169). */

const NOW = new Date('2026-12-24T09:30:00Z');
const step = (over: Partial<StoredRunStep> = {}): StoredRunStep => ({
  index: 0, kind: 'send', channel: 'whatsapp_personal', status: 'sent', error_code: null, blank: null, connection_name: 'Sales phone', template_name: null, ...over,
});
const email = (over: Partial<StoredRunStep> = {}) => step({ channel: 'email', connection_name: 'Acme mail', ...over });
const hook = (status: string) => step({ kind: 'webhook', channel: null, connection_name: null, status });
const line = (over: Partial<RunLineFacts>) => automationRunLine(
  { status: 'delivered', reason: null, detail: null, steps: null, waitingUntil: null, timezone: 'Asia/Kolkata', aboutCall: true, ...over }, NOW);
const done = (...steps: StoredRunStep[]) => line({ steps });
const failed = (error_code: string | null, over: Partial<StoredRunStep> = {}) => step({ status: 'failed', error_code, ...over });

describe('a run ended because its automation was switched off while it waited (MV169)', () => {
  const stopped = (code: string, ...steps: StoredRunStep[]) => {
    const { status, reason, detail } = automationRunOutcomeOf('failed', code);
    return line({ status, reason, detail, steps });
  };
  const left = email({ status: 'skipped' });

  it('its message was not sent, and why, in plain words beside what did go', () => {
    expect(stopped('automation_paused', step(), left)).toBe('WhatsApp sent. Email not sent: the automation was switched off in MagickVoice.');
    expect(stopped('automation_paused', left)).toBe('Email not sent: the automation was switched off in MagickVoice.');
    expect(stopped('automation_deleted', step(), left)).toBe('WhatsApp sent. Email not sent: the automation was deleted in MagickVoice.');
  });

  it('several left, some or all; none left; no steps said', () => {
    expect(stopped('automation_paused', step(), left, left)).toBe('WhatsApp sent. Its other messages were not sent: the automation was switched off in MagickVoice.');
    expect(stopped('automation_paused', left, left)).toBe('Its messages were not sent: the automation was switched off in MagickVoice.');
    expect(stopped('automation_paused', step(), hook('skipped'))).toBe('WhatsApp sent. The automation was switched off in MagickVoice before it finished.');
    const { status, reason, detail } = automationRunOutcomeOf('failed', 'automation_paused');
    expect(line({ status, reason, detail, steps: null })).toBe('The automation was switched off in MagickVoice before it finished.');
    expect(detail).toBe('The MagickVoice automation was switched off before this run finished');
  });

  it('a message tried and never settled before then: not confirmed; only what was never tried is not sent', () => {
    const unsure = failed('step_failed');
    expect(stopped('automation_paused', unsure)).toBe('WhatsApp: we could not confirm whether it was sent. The automation was switched off in MagickVoice before it finished.');
    expect(stopped('automation_deleted', unsure, left))
      .toBe('WhatsApp: we could not confirm whether it was sent. Email not sent: the automation was deleted in MagickVoice.');
  });

  it('an automation that broke says no such thing, and neither does another reason', () => {
    expect(stopped('engine_error', step(), left)).toBe('WhatsApp sent.');
    expect(line({ status: 'failed', reason: 'tries_exhausted', detail: automationRunOutcomeOf('failed', 'automation_paused').detail, steps: [left] })).toBeNull();
  });
});

describe('the detail a message had no value for, in words (MV169)', () => {
  const said = (blank: string, template_name: string | null) =>
    /no value for (.*)\.$/.exec(done(failed('unfilled_blank', { channel: 'email', blank, template_name })) ?? '')![1];

  it('a numbered blank of its own template is said so, by its place or by the detail made for it', () => {
    expect(said('2', 'payment_reminder')).toBe('blank 2 of the template “payment_reminder”');
    expect(said('payment_reminder_2', 'payment_reminder')).toBe('blank 2 of the template “payment_reminder”');
    expect(said('thanks_header_1', 'thanks')).toBe('blank 1 (header) of the template “thanks”');
    expect(said('Diwali_offer_2026_3', 'Diwali offer - 2026!')).toBe('blank 3 of the template “Diwali offer - 2026!”');
    expect(said('template_2024_offer_1', '2024_offer')).toBe('blank 1 of the template “2024_offer”');
    expect(said('2', null)).toBe('blank 2');
  });

  it('a standard detail by its label; any other name as MagickVoice sent it', () => {
    expect(said('customer_name', 'payment_reminder')).toBe('Customer’s name');
    // Looks like one, of another template or of none.
    expect(said('payment_reminder_2', 'thanks')).toBe('payment_reminder_2');
    expect(said('payment_reminder_2', null)).toBe('payment_reminder_2');
    expect(said('due_amount', 'payment_reminder')).toBe('due_amount');
  });
});

describe('the run log\'s line (MV169)', () => {
  it('started: no result yet, with no steps or none done', () => {
    expect(line({ status: 'sent' })).toBe('Started. No result yet.');
    expect(line({ status: 'sent', steps: [step({ status: 'pending' }), email({ status: 'pending' })] })).toBe('Started. No result yet.');
  });

  it('what was sent: one, one each, several of a kind, a mix', () => {
    expect(done(step())).toBe('WhatsApp sent.');
    expect(done(step(), email())).toBe('WhatsApp and email sent.');
    expect(done(step(), email(), step({ channel: 'telegram' }))).toBe('WhatsApp, email and Telegram sent.');
    expect(done(step(), step())).toBe('2 WhatsApp messages sent.');
    expect(done(step(), step(), email())).toBe('2 WhatsApp messages and 1 email sent.');
    expect(done(step({ channel: 'smoke' }))).toBe('Message sent.');
    expect(done(step(), step({ channel: 'whatsapp' }))).toBe('WhatsApp and WhatsApp Business sent.');
  });

  it('at a wait: what it sent and what comes next, on the contact\'s clock; a wait already over is none', () => {
    const waitingUntil = new Date('2026-12-26T09:30:00Z');
    expect(line({ status: 'sent', waitingUntil, steps: [step(), email({ status: 'waiting' })] }))
      .toBe('WhatsApp sent. Waiting until 26 Dec, 3:00 PM to send the email.');
    expect(line({ status: 'sent', waitingUntil, steps: [step({ status: 'waiting' })] })).toBe('Waiting until 26 Dec, 3:00 PM to send the WhatsApp message.');
    expect(line({ status: 'sent', waitingUntil, steps: [hook('waiting')] })).toBe('Waiting until 26 Dec, 3:00 PM to call a web address.');
    expect(line({ status: 'sent', waitingUntil, steps: [step({ status: 'pending' })] })).toBe('Waiting until 26 Dec, 3:00 PM.');
    expect(line({ status: 'sent', waitingUntil: NOW, steps: [step()] })).toBe('WhatsApp sent.');
  });

  it('n of m: sent, failed and still to come are counted; a skipped step and a web address are not', () => {
    expect(done(step(), email({ status: 'failed', error_code: 'recipient_missing' }), step({ status: 'skipped' }), hook('sent')))
      .toBe('1 of 2 sent. Email not sent: no email address for this contact. Web address called.');
    expect(line({ status: 'sent', steps: [failed('step_failed'), step({ status: 'waiting' }), email({ status: 'pending' })] }))
      .toBe('WhatsApp: we could not confirm whether it was sent.');
    expect(line({ status: 'sent', steps: [failed('recipient_missing'), step({ status: 'waiting' }), email({ status: 'pending' })] }))
      .toBe('0 of 3 sent. WhatsApp not sent: no number for this contact.');
    // Finished, a step left pending is not still to come.
    expect(done(failed('recipient_missing'), step({ status: 'pending' }))).toBe('WhatsApp not sent: no number for this contact.');
  });

  const WHY: Record<(typeof INTEGRATION_AUTOMATION_STEP_ERROR_CODES)[number], Array<[Partial<StoredRunStep>, string]>> = {
    recipient_missing: [[{}, 'WhatsApp not sent: no number for this contact.'], [{ channel: 'email' }, 'Email not sent: no email address for this contact.']],
    recipient_invalid: [[{}, 'WhatsApp not sent: the contact’s number is not valid.'], [{ channel: 'email' }, 'Email not sent: the contact’s email address is not valid.']],
    connection_inactive: [
      [{}, 'WhatsApp not sent: Sales phone is logged out.'], [{ connection_name: null }, 'WhatsApp not sent: its sender is logged out.'],
      [{ channel: 'email' }, 'Email not sent: Sales phone is not working.'],
    ],
    connection_missing: [[{}, 'WhatsApp not sent: the sender is no longer available.']],
    unfilled_blank: [
      [{ blank: 'customer_name' }, 'WhatsApp not sent: no value for Customer’s name.'], [{ blank: 'policy_no' }, 'WhatsApp not sent: no value for policy_no.'],
      [{}, 'WhatsApp not sent: one of its details has no value.'],
    ],
    insufficient_credits: [[{}, 'WhatsApp not sent: not enough MagickVoice credits.']],
    template_missing: [[{ channel: 'email' }, 'Email not sent: the template was not found.']],
    template_not_approved: [[{ channel: 'whatsapp' }, 'WhatsApp not sent: the template is not approved yet.']],
    capability_disabled: [[{}, 'WhatsApp not sent: this kind of message is switched off on the MagickVoice account.']],
    provider_rejected: [
      [{}, 'WhatsApp not sent: the message was refused.'], [{ channel: 'whatsapp' }, 'WhatsApp not sent: the message was refused.'],
      [{ channel: 'email' }, 'Email not sent: the message was refused.'],
    ],
    // Never "sent": a sender found logged out afterwards never let it go.
    delivery_failed: [[{}, 'WhatsApp not delivered: it did not reach the contact.'], [{ channel: 'email' }, 'Email not delivered: it did not reach the contact.']],
    // Never "not sent": also a send MagickVoice tried and never heard back on.
    step_failed: [[{}, 'WhatsApp: we could not confirm whether it was sent.'], [{ channel: 'email' }, 'Email: we could not confirm whether it was sent.']],
  };
  it.each(Object.entries(WHY).flatMap(([code, said]) => said.map(([over, words]) => [code, over, words] as const)))('%s %j', (code, over, words) => {
    expect(done(failed(code, over))).toBe(words);
  });

  it('every code has words of its own, or is one left to the general words on purpose', () => {
    // Deliberately general: MagickVoice's own catch-all, which says no more than that. A code it adds
    // needs a case, or a place here with the reason.
    const GENERAL: readonly string[] = ['step_failed'];
    expect([...INTEGRATION_AUTOMATION_STEP_ERROR_CODES].sort()).toEqual([
      'capability_disabled', 'connection_inactive', 'connection_missing', 'delivery_failed', 'insufficient_credits', 'provider_rejected',
      'recipient_invalid', 'recipient_missing', 'step_failed', 'template_missing', 'template_not_approved', 'unfilled_blank',
    ]);
    for (const channel of ['whatsapp_personal', 'whatsapp', 'email', 'telegram']) {
      const said = (code: string) => done(failed(code, { channel }));
      const general = said('a_code_nobody_knows');
      expect(INTEGRATION_AUTOMATION_STEP_ERROR_CODES.filter((code) => said(code) === general).sort()).toEqual([...GENERAL].sort());
      // Its own: no two codes share their words.
      const own = INTEGRATION_AUTOMATION_STEP_ERROR_CODES.filter((code) => !GENERAL.includes(code)).map(said);
      expect(new Set(own).size).toBe(own.length);
    }
  });

  it('a message not delivered is counted like one not sent; several failed the same way read as several', () => {
    expect(done(step(), email({ status: 'failed', error_code: 'delivery_failed' }))).toBe('1 of 2 sent. Email not delivered: it did not reach the contact.');
    expect(done(failed('delivery_failed'), failed('delivery_failed'))).toBe('0 of 2 sent. 2 WhatsApp messages not delivered: they did not reach the contact.');
    expect(done(failed('provider_rejected'), failed('provider_rejected'))).toBe('0 of 2 sent. 2 WhatsApp messages not sent: the messages were refused.');
    expect(done(failed('delivery_failed'), failed('provider_rejected')))
      .toBe('0 of 2 sent. WhatsApp not delivered: it did not reach the contact. WhatsApp not sent: the message was refused.');
  });

  it('an unapproved template beside a personal WhatsApp message names WhatsApp Business', () => {
    expect(done(step(), failed('template_not_approved', { channel: 'whatsapp', template_name: 'payment_reminder' })))
      .toBe('1 of 2 sent. WhatsApp Business not sent: the template is not approved yet.');
  });

  it('a code this build does not know, or none, gets the general words; the same failure twice is said once', () => {
    for (const code of ['new_code', null]) expect(done(failed(code))).toBe('WhatsApp: we could not confirm whether it was sent.');
    expect(done(failed('insufficient_credits'), failed('insufficient_credits'), email()))
      .toBe('1 of 3 sent. 2 WhatsApp messages not sent: not enough MagickVoice credits.');
  });

  it('a message nobody can confirm: never "not sent", in words or in a count, whatever is beside it', () => {
    const unsure = failed('step_failed');
    expect(done(unsure, unsure)).toBe('2 WhatsApp messages: we could not confirm whether they were sent.');
    expect(done(email(), unsure)).toBe('Email sent. WhatsApp: we could not confirm whether it was sent.');
    expect(done(email({ status: 'failed', error_code: 'recipient_missing' }), unsure))
      .toBe('Email not sent: no email address for this contact. WhatsApp: we could not confirm whether it was sent.');
    for (const code of ['engine_error', 'automation_paused', 'automation_deleted']) {
      const { status, reason, detail } = automationRunOutcomeOf('failed', code);
      expect(line({ status, reason, detail, steps: [unsure] }), code).not.toMatch(/not sent|of \d+ sent/);
    }
  });

  it('web addresses have their own words and are never messages', () => {
    expect(done(hook('sent'))).toBe('Web address called.');
    expect(done(hook('failed'))).toBe('Web address: we could not confirm the call.');
    expect(done(hook('sent'), hook('sent'), hook('failed'))).toBe('2 web addresses called. Web address: we could not confirm the call.');
    expect(done(hook('failed'), hook('failed'))).toBe('2 web addresses: we could not confirm the calls.');
  });

  it('finished and nothing done: no step applied; no steps reported (an older MagickVoice): it did not say, never "sent"', () => {
    expect(done(step({ status: 'skipped' }), hook('skipped'))).toBe('Nothing was sent: no step applied to this call.');
    expect(done()).toBe('Nothing was sent: no step applied to this call.');
    expect(line({ steps: [step({ status: 'skipped' })], aboutCall: false })).toBe('Nothing was sent: no step applied.');
    expect(line({ steps: null })).toBe('Completed in MagickVoice. It did not say what was sent.');
    // Kept apart as they come: no list is not an empty one.
    expect([storedSteps(undefined), storedSteps(null), storedSteps([])]).toEqual([null, null, []]);
    // A step of a kind, or a status, this build does not know is never said to be sent, nor "nothing".
    expect(done(step({ kind: 'voice_call' }))).toBe('Completed in MagickVoice. It did not say what was sent.');
    expect(done(step({ status: 'handed_over' }))).toBe('Completed in MagickVoice. It did not say what was sent.');
  });

  it('skipped for the contact\'s turn says so; every other reason, and a run not started, has no line', () => {
    const skipped = { status: 'skipped' as const, reason: 'already_ran_for_contact' };
    expect(line({ ...skipped, detail: 'Already ran for this contact' })).toBe('Skipped. Already ran for this contact.');
    expect(line({ ...skipped, detail: 'Already waiting to run for this contact' })).toBe('Skipped. Already waiting to run for this contact.');
    expect(line({ status: 'skipped', reason: 'do_not_call' })).toBeNull();
    for (const status of ['pending', 'sending'] as const) expect(line({ status })).toBeNull();
    expect(line({ status: 'sent', reason: 'unexpected_response' })).toBeNull();
  });

  it('failed or cancelled there, it says what it did before then, else no line beside the reason', () => {
    expect(line({ status: 'cancelled', reason: 'automation_cancelled', steps: [step(), email({ status: 'skipped' })] })).toBe('WhatsApp sent.');
    expect(line({ status: 'failed', reason: 'automation_failed', steps: null })).toBeNull();
  });
});

describe('the steps as they are kept', () => {
  it('field by field, names on one line and cut, at most fifty; none reported is null', () => {
    expect(storedSteps(null)).toBeNull();
    expect(storedSteps(undefined)).toBeNull();
    const wire = { ...step({ connection_name: 'A\nB', blank: ' ' }), step_id: 's', to: '+919000000001' } as never;
    expect(storedSteps([wire])).toEqual([step({ connection_name: 'A B', blank: null })]);
    expect(storedSteps(Array.from({ length: 80 }, () => wire))).toHaveLength(50);
  });
});
