import { describe, it, expect } from 'vitest';
import { TENANT_ACCESS_REASONS } from '@magick-agency/contracts/api/platform/tenant-access';
import { AGENCY_INBOUND_ON_HOLD_WORDS, AGENCY_INBOUND_STANDARD_WORDS } from '@magick-agency/contracts/api/agency/inbound';
import {
  DEFAULT_MESSAGES,
  REASON_LABELS,
  agentMessageFor,
  counterAnnouncement,
  holdStartedNote,
  impactSentences,
  inferAgentMessageMode,
  messageAfterReasonChange,
} from '../../pages/super-admin/tenant-access/tenantAccessCopy';

/**
 * The Access tab's rules, as pure functions (docs/tenant-access.md §8.1): the reason pre-fill, the agent-message
 * mode a stored hold implies and what each mode sends, and the impact preview's sentences.
 */

describe('copy tables', () => {
  it('has a label and a default message for every reason, each fitting the message limit', () => {
    for (const r of TENANT_ACCESS_REASONS) {
      expect(REASON_LABELS[r].length).toBeGreaterThan(0);
      expect(DEFAULT_MESSAGES[r].length).toBeGreaterThan(0);
      expect(DEFAULT_MESSAGES[r].length).toBeLessThanOrEqual(500);
    }
    expect(Object.keys(DEFAULT_MESSAGES).sort()).toEqual([...TENANT_ACCESS_REASONS].sort());
  });

  it('pins the payment-due default (docs/tenant-access.md §8.1)', () => {
    expect(DEFAULT_MESSAGES.payment_due).toBe(
      'Your account is on hold because a payment is due. You can still sign in, view and export your data. Please contact us to restore full access.',
    );
  });
});

const TYPED = 'Your account is on hold until the March invoice is paid.';
const EDITED = `${DEFAULT_MESSAGES.payment_due} Thanks.`;

describe('messageAfterReasonChange: a reason fills the message only while it is untouched', () => {
  it.each([
    {
      name: 'fills an untouched message with the new reason’s default',
      message: '', touched: false, previousReason: null, nextReason: 'trial_ended', expected: DEFAULT_MESSAGES.trial_ended,
    },
    {
      name: 'replaces the previous reason’s default, even once marked touched',
      message: DEFAULT_MESSAGES.payment_due, touched: true, previousReason: 'payment_due', nextReason: 'other',
      expected: DEFAULT_MESSAGES.other,
    },
    {
      name: 'keeps text the operator wrote',
      message: TYPED, touched: true, previousReason: 'payment_due', nextReason: 'other', expected: TYPED,
    },
    {
      name: 'keeps an edited default (one changed word is still the operator’s text)',
      message: EDITED, touched: true, previousReason: 'payment_due', nextReason: 'other', expected: EDITED,
    },
    {
      name: 'keeps another reason’s default when it is not the previous one',
      message: DEFAULT_MESSAGES.trial_ended, touched: true, previousReason: 'payment_due', nextReason: 'other',
      expected: DEFAULT_MESSAGES.trial_ended,
    },
    {
      name: 'fills a message the operator cleared (nothing to lose)',
      message: '  ', touched: true, previousReason: 'payment_due', nextReason: 'other', expected: DEFAULT_MESSAGES.other,
    },
  ] satisfies (Parameters<typeof messageAfterReasonChange>[0] & { name: string; expected: string })[])(
    '$name',
    ({ name: _name, expected, ...input }) => {
      expect(messageAfterReasonChange(input)).toBe(expected);
    },
  );
});

describe('inferAgentMessageMode: the mode a stored hold implies', () => {
  it('null is Standard', () => {
    expect(inferAgentMessageMode({ message: 'Hold.', agent_message: null })).toBe('standard');
  });
  it('equal to the message is Same as above', () => {
    expect(inferAgentMessageMode({ message: 'Hold.', agent_message: 'Hold.' })).toBe('same');
  });
  it('anything else is Custom', () => {
    expect(inferAgentMessageMode({ message: 'Hold.', agent_message: 'Speak to Priya.' })).toBe('custom');
  });
});

describe('agentMessageFor: what each mode sends', () => {
  it('Standard sends null, Same sends the message, Custom the custom text, each trimmed', () => {
    expect(agentMessageFor('standard', ' Hold. ', ' Own. ')).toBeNull();
    expect(agentMessageFor('same', ' Hold. ', ' Own. ')).toBe('Hold.');
    expect(agentMessageFor('custom', ' Hold. ', ' Own. ')).toBe('Own.');
  });
});

describe('impactSentences', () => {
  it('reads the pinned confirm copy for plural counts', () => {
    expect(impactSentences({ running_campaigns: 3, calls_in_progress: 2, agents_online: 12, inbound_numbers: 4 }).join(' '))
      .toBe('3 running campaigns will be paused. 2 calls in progress will finish. 12 agents online cannot take new calls. '
        + 'Callers to 4 inbound numbers will hear “Thank you for calling. This service is not available right now. Please try again later. Goodbye.”');
  });

  it('says one of each in the singular, and zero in the plural', () => {
    expect(impactSentences({ running_campaigns: 1, calls_in_progress: 1, agents_online: 1, inbound_numbers: 1 })).toEqual([
      '1 running campaign will be paused.',
      '1 call in progress will finish.',
      '1 agent online cannot take new calls.',
      'Callers to 1 inbound number will hear “Thank you for calling. This service is not available right now. Please try again later. Goodbye.”',
    ]);
    expect(impactSentences({ running_campaigns: 0, calls_in_progress: 0, agents_online: 0, inbound_numbers: 0 })[0])
      .toBe('0 running campaigns will be paused.');
  });

  it('names the line a held tenant’s callers hear (TA49), from the contract, never the opening-hours one', () => {
    const [, , , inbound] = impactSentences({ running_campaigns: 0, calls_in_progress: 0, agents_online: 0, inbound_numbers: 2 });
    expect(inbound).toBe(`Callers to 2 inbound numbers will hear “${AGENCY_INBOUND_ON_HOLD_WORDS}”`);
    expect(inbound).not.toMatch(/closed message|opening hours/);
    expect(inbound).not.toContain(AGENCY_INBOUND_STANDARD_WORDS.closed);
  });

  it('groups large counts the Indian way', () => {
    expect(impactSentences({ running_campaigns: 0, calls_in_progress: 125000, agents_online: 0, inbound_numbers: 0 })[1])
      .toBe('1,25,000 calls in progress will finish.');
  });
});

describe('holdStartedNote', () => {
  it('counts the campaigns the hold paused', () => {
    expect(holdStartedNote(1)).toBe('Account put on hold. 1 campaign paused.');
    expect(holdStartedNote(4)).toBe('Account put on hold. 4 campaigns paused.');
  });

  it('promises no count when the list is empty: the reconciler may have paused them first', () => {
    expect(holdStartedNote(0)).toBe('Account put on hold. Any running campaigns are paused within a few seconds.');
  });
});

describe('counterAnnouncement', () => {
  it('says nothing until 20 or fewer characters are left, then counts down, then counts over', () => {
    expect(counterAnnouncement(0, 500)).toBe('');
    expect(counterAnnouncement(479, 500)).toBe('');
    expect(counterAnnouncement(480, 500)).toBe('20 characters left');
    expect(counterAnnouncement(499, 500)).toBe('1 character left');
    expect(counterAnnouncement(500, 500)).toBe('0 characters left');
    expect(counterAnnouncement(501, 500)).toBe('1 character over the limit');
    expect(counterAnnouncement(3000, 2000)).toBe('1,000 characters over the limit');
  });
});
