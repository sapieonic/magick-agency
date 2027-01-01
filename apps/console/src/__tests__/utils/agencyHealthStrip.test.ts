import { describe, it, expect } from 'vitest';
import {
  AGENCY_STALL_PRIORITY,
  sortStallCodes,
  splitFact,
  stallCopy,
  stallLabel,
} from '../../utils/agencyHealthStrip';
import { RESTORED_CAMPAIGN_STATUS } from '../../utils/tenantAccessCopy';
import { AGENCY_STALL_PRIORITY as CONTRACT_STALL_PRIORITY, CARRIER_ACCOUNT_PAUSE_REASONS } from '@magick-agency/contracts/agency';
import type { AgencyStall, AgencyStallCode } from '../../types/agency-campaign';
import { CARRIER_PAUSE_COPY } from '../../utils/agencyCarriers';

/**
 * The health strip's derivations.
 *
 * Everything here is a claim made to a supervisor about a live campaign, so the
 * cases that matter are the ones where being wrong sends them after the wrong
 * problem: the ranking that decides which single diagnosis they read, and the
 * two "we don't know" values that must never render as reassuring zeroes.
 */

/** A fixed stand-in for the locale formatter, so no test depends on the host. */
const at = (iso: string) => `«${iso}»`;

describe('stall priority', () => {
  it('is exactly the API’s AGENCY_STALL_PRIORITY, in order', () => {
    // Mirrored by hand from the server's stall-priority contract. Pinned
    // literally rather than derived, because the whole point of the constant is
    // that a reorder is a decision someone made — it should break a test, not
    // quietly change which diagnosis a supervisor sees.
    expect([...AGENCY_STALL_PRIORITY]).toEqual([
      'auto_paused_account_on_hold',
      'auto_paused_abandonment',
      'auto_paused_carrier',
      'no_dialable_caller_ids',
      'no_carrier_capacity',
      'dnc_unavailable',
      'no_agents_available',
      'caller_ids_waiting',
      'concurrency_saturated',
      'outside_calling_hours',
      'list_exhausted_retries_pending',
      // There is no `credits_low` stall code: agency has no credits.
      'elevated_failure_rate',
      'predictive_one_to_one',
    ]);
  });

  it('agrees with the contract’s own list', () => {
    expect([...AGENCY_STALL_PRIORITY]).toEqual([...CONTRACT_STALL_PRIORITY]);
  });

  it('labels every code, on hold or not, so a disclosure can never render an empty line', () => {
    for (const code of AGENCY_STALL_PRIORITY) {
      expect(stallLabel(code, true)).toBeTruthy();
      expect(stallLabel(code, false)).toBeTruthy();
    }
  });
});

describe('sortStallCodes', () => {
  it('sorts by priority, NOT by the order the array arrived in', () => {
    // The API does send `other_stalls` ranked. This asserts the console does not
    // depend on that: reversed input must come back in priority order.
    // `credits_low` is not a stall code; `outside_calling_hours` takes its slot.
    const scrambled: AgencyStallCode[] = [
      'elevated_failure_rate',
      'no_agents_available',
      'outside_calling_hours',
      'dnc_unavailable',
    ];
    expect(sortStallCodes(scrambled)).toEqual([
      'dnc_unavailable',
      'no_agents_available',
      'outside_calling_hours',
      'elevated_failure_rate',
    ]);
  });

  it('drops a code this build has no label for', () => {
    // A "3 more issues" count whose disclosure lists two names is worse than an
    // honest two — so unknown codes leave the count as well as the list.
    const withUnknown = ['dnc_unavailable', 'time_travel_paradox'] as AgencyStallCode[];
    expect(sortStallCodes(withUnknown)).toEqual(['dnc_unavailable']);
  });

  it('does not mutate its input', () => {
    const input: AgencyStallCode[] = ['elevated_failure_rate', 'dnc_unavailable'];
    sortStallCodes(input);
    expect(input).toEqual(['elevated_failure_rate', 'dnc_unavailable']);
  });
});

describe('stallCopy — the abandonment guardrail’s pause', () => {
  const pause = (measured: number): AgencyStall => ({
    code: 'auto_paused_abandonment', measured_pct: measured, ceiling_pct: 3, paused_at: '2026-11-23T05:33:00.000Z',
  });

  it('says it as the Resume warning and the header line do: "the dialler", "the 3% limit"', () => {
    const copy = stallCopy(pause(4.24), at, { onHold: false });
    expect(copy.headline).toBe('Paused automatically — abandonment reached 4.2%, over the 3% limit.');
    expect(copy.advice).toBe('Get more agents on shift before resuming, or the dialler will pause it again.');
  });

  it('never says a rate over the limit as the limit itself', () => {
    expect(stallCopy(pause(3.03), at, { onHold: false }).headline).toBe('Paused automatically — abandonment reached 3.03%, over the 3% limit.');
  });
});

describe('stallCopy — the carrier-account diagnoses', () => {
  const VENDOR = /plivo|voicelink|vobiz/i;

  it.each(CARRIER_ACCOUNT_PAUSE_REASONS)('an automatic `%s` pause says what happened, when, and to contact support', (reason) => {
    const copy = stallCopy({ code: 'auto_paused_carrier', reason, paused_at: '2026-11-04T09:00:00.000Z' }, at, { onHold: false });
    // The strip says the same cause and action as Insights and Activity, from the one table.
    expect(copy.headline).toBe(`Paused automatically — ${CARRIER_PAUSE_COPY[reason].cause}.`);
    expect(copy.advice).toBe(CARRIER_PAUSE_COPY[reason].action);
    expect(copy.headline).toMatch(/^Paused automatically/);
    expect(copy.evidence).toContain('«2026-11-04T09:00:00.000Z»');
    expect(copy.advice).toMatch(/Contact support/);
    // Support fixes a carrier account, not the workspace's own administrators.
    expect(`${copy.headline} ${copy.advice}`).not.toMatch(/administrator/i);
    expect(`${copy.headline} ${copy.evidence} ${copy.advice}`).not.toMatch(VENDOR);
  });

  it('a reason this build has no sentence for still says it is the carrier account, and what to do', () => {
    const copy = stallCopy(
      { code: 'auto_paused_carrier', reason: 'carrier_from_the_future' as never, paused_at: '2026-11-04T09:00:00.000Z' }, at, { onHold: false },
    );
    expect(copy.headline).toMatch(/carrier account cannot place calls/);
    expect(copy.advice).toMatch(/Contact support/);
  });

  it('no_dialable_caller_ids counts the stored pool and says how to fix it', () => {
    const copy = stallCopy({ code: 'no_dialable_caller_ids', caller_ids_stored: 3 }, at, { onHold: false });
    expect(copy.headline).toMatch(/none of this campaign’s caller IDs is available/);
    expect(copy.evidence).toBe('3 caller IDs chosen, none still available.');
    expect(copy.advice).toMatch(/campaign’s settings.*contact support/);
    expect(`${copy.headline} ${copy.advice}`).not.toMatch(VENDOR);
  });

  it('a pause on the platform’s own trunks asks for support, never for the account’s destinations or balance', () => {
    const copy = stallCopy(
      { code: 'auto_paused_carrier', reason: 'carrier_refusing_calls', platform_trunk: true, paused_at: '2026-11-04T09:00:00.000Z' }, at, { onHold: false });
    expect(copy.headline).toBe('Paused automatically — several calls in a row could not be completed on this campaign’s carrier.');
    expect(copy.advice).toBe('Contact support and give them this campaign’s name. Resume it once they say the carrier is working.');
  });

  it('caller_ids_waiting says it clears by itself, and when to call support', () => {
    const copy = stallCopy({ code: 'caller_ids_waiting' }, at, { onHold: false });
    expect(copy.headline).toBe('Waiting for a free line on this campaign’s carrier.');
    expect(copy.advice).toMatch(/^Calls start again by themselves.*contact support\.$/);
    expect(`${copy.headline} ${copy.evidence} ${copy.advice}`).not.toMatch(VENDOR);
  });

  it('no_carrier_capacity names support as the fix', () => {
    const copy = stallCopy({ code: 'no_carrier_capacity' }, at, { onHold: false });
    expect(copy.headline).toMatch(/no call capacity on the campaign’s carrier/);
    expect(copy.advice).toMatch(/^Contact support to add capacity for this carrier/);
    expect(`${copy.headline} ${copy.advice}`).not.toMatch(/administrator/i);
  });
});

describe('stallCopy — each arm names its own evidence', () => {
  it('auto_paused_abandonment says the rate was MEASURED, not that it is current', () => {
    const stall: AgencyStall = {
      code: 'auto_paused_abandonment',
      measured_pct: 3.42,
      ceiling_pct: 3,
      paused_at: '2026-08-15T09:30:00.000Z',
    };
    const copy = stallCopy(stall, at, { onHold: false });

    expect(copy.headline).toContain('3.4%');
    expect(copy.headline).toContain('3%');
    // The figure is frozen at the instant the guardrail fired (`paused_at` /
    // `pause_abandonment_rate_pct`). Calling it a current rate means a supervisor who has since staffed
    // up watches a number that cannot move and concludes the fix failed.
    expect(copy.evidence).toContain('«2026-08-15T09:30:00.000Z»');
    expect(copy.evidence).toMatch(/not a live rate/i);
    expect(copy.headline).not.toMatch(/currently|right now/i);
  });

  it('dnc_unavailable says the whole organisation is affected', () => {
    const copy = stallCopy({ code: 'dnc_unavailable', tenant_wide: true }, at, { onHold: false });
    expect(copy.evidence).toMatch(/whole organisation/i);
    expect(copy.evidence).toMatch(/every campaign/i);
  });

  it('no_agents_available breaks the roster down by break reason', () => {
    const copy = stallCopy(
      {
        code: 'no_agents_available',
        agents_on_shift: 6,
        on_break_by_reason: { training: 1, lunch: 3 },
        on_call: 2,
        last_dial_at: '2026-08-15T10:00:00.000Z',
      },
      at,
      { onHold: false },
    );
    expect(copy.evidence).toContain('6 agents on shift');
    expect(copy.evidence).toContain('2 on a call');
    // Largest reason first — the one holding the most agents is the actionable
    // one, and it is what a supervisor scanning under pressure reads.
    expect(copy.evidence).toContain('4 on break (lunch 3, training 1)');
    // The last dial is EVIDENCE, not advice — a fact about the campaign the
    // supervisor can check, which sat in `advice` only because the banner had
    // nowhere else to put it. What to do about an empty floor is the "Open the
    // floor" link, so this arm now offers no advice sentence at all.
    expect(copy.evidence).toContain('«2026-08-15T10:00:00.000Z»');
    expect(copy.advice).toBeUndefined();
  });

  it('no_agents_available counts on shift by the floor’s rows when the caller has them', () => {
    // The server's `agents_on_shift` is `agents_live`: signed-out sessions too. The
    // banner said "2 agents on shift" above a floor of two Offline agents (QA).
    const stall: AgencyStall = {
      code: 'no_agents_available',
      agents_on_shift: 2,
      on_break_by_reason: {},
      on_call: 0,
      last_dial_at: null,
    };
    expect(stallCopy(stall, at, { onHold: false, agentsOnShift: 0 }).evidence).toMatch(/^0 agents on shift/);
    expect(stallCopy(stall, at, { onHold: false, agentsOnShift: 1 }).facts[0]).toEqual({ text: '1 agent on shift', emphasis: '1' });
    // No rows in the payload ("not known"): the server's figure is all there is.
    expect(stallCopy(stall, at, { onHold: false, agentsOnShift: null }).evidence).toMatch(/^2 agents on shift/);
    expect(stallCopy(stall, at, { onHold: false }).evidence).toMatch(/^2 agents on shift/);
  });

  it('no_agents_available distinguishes “never dialed” from “stopped dialing”', () => {
    const copy = stallCopy(
      {
        code: 'no_agents_available',
        agents_on_shift: 0,
        on_break_by_reason: {},
        on_call: 0,
        last_dial_at: null,
      },
      at,
      { onHold: false },
    );
    // Two different problems with two different fixes; a missing timestamp must
    // not silently render as a blank where a time would go.
    expect(copy.evidence).toMatch(/never placed a call/i);
    expect(copy.evidence).not.toMatch(/on break/i);
  });

  describe('auto_paused_account_on_hold follows the hold, as the status badge does (TA50)', () => {
    const held: AgencyStall = { code: 'auto_paused_account_on_hold', paused_at: '2026-12-13T09:30:00.000Z' };

    it('while the account is on hold, says so and that calls wait for a restore', () => {
      const copy = stallCopy(held, at, { onHold: true });
      expect(copy.headline).toBe('Paused automatically — your organisation’s account is on hold.');
      expect(copy.facts).toEqual([
        { text: 'Paused at «2026-12-13T09:30:00.000Z». No calls are placed while the account is on hold.', emphasis: '«2026-12-13T09:30:00.000Z»' },
      ]);
      expect(copy.advice).toBe('Calls start again only after access is restored and you resume the campaign. It does not restart by itself.');
      expect(stallLabel('auto_paused_account_on_hold', true)).toBe('Paused: account on hold');
    });

    it('once access is restored, says access is back and to resume it, never that the account is on hold', () => {
      // The server still sends this stall from `pause_reason` alone, until someone resumes the campaign.
      const copy = stallCopy(held, at, { onHold: false });
      expect(copy.headline).toBe(
        'Paused while your organisation’s account was on hold. Access is restored: resume the campaign to start calls again.',
      );
      expect(copy.facts).toEqual([
        { text: 'Paused at «2026-12-13T09:30:00.000Z». No calls are placed until it is resumed.', emphasis: '«2026-12-13T09:30:00.000Z»' },
      ]);
      expect(copy.advice).toBe('It does not restart by itself.');
      expect(`${copy.headline} ${copy.evidence} ${copy.advice}`).not.toMatch(/is on hold|after access is restored/);
      // The badge's own label, word for word.
      expect(stallLabel('auto_paused_account_on_hold', false)).toBe(RESTORED_CAMPAIGN_STATUS);
      expect(RESTORED_CAMPAIGN_STATUS).toBe('Paused while on hold');
    });

    it('the hold changes no other stall’s words', () => {
      for (const code of AGENCY_STALL_PRIORITY) {
        if (code === 'auto_paused_account_on_hold') continue;
        expect(stallLabel(code, false)).toBe(stallLabel(code, true));
      }
      const stall: AgencyStall = { code: 'concurrency_saturated', limit: 5, in_use: 5 };
      expect(stallCopy(stall, at, { onHold: true })).toEqual(stallCopy(stall, at, { onHold: false }));
    });
  });

  it('concurrency_saturated names the numbers and says who can change the limit', () => {
    const copy = stallCopy({ code: 'concurrency_saturated', limit: 5, in_use: 5 }, at, { onHold: false });
    expect(copy.headline).toContain('5 of 5');
    // `shift_seconds`: read-only. The advice must not imply the supervisor can raise it.
    expect(copy.advice).toMatch(/support/i);
  });

  it('concurrency_saturated says "lines", not "concurrency", in its label and headline (the strip and Home share both)', () => {
    expect(stallLabel('concurrency_saturated', false)).toBe('All lines in use');
    const copy = stallCopy({ code: 'concurrency_saturated', limit: 5, in_use: 5 }, at, { onHold: false });
    expect(copy.headline).toBe('All your lines are in use: 5 of 5.');
    expect(`${stallLabel('concurrency_saturated', false)} ${copy.headline}`).not.toMatch(/concurrency/i);
  });

  it('outside_calling_hours falls back honestly when no window resolves', () => {
    const withWindow = stallCopy(
      {
        code: 'outside_calling_hours',
        contacts_waiting: 412,
        next_window_opens_at: '2026-08-16T03:30:00.000Z',
      },
      at,
      { onHold: false },
    );
    expect(withWindow.evidence).toContain('412 contacts');
    expect(withWindow.advice).toContain('«2026-08-16T03:30:00.000Z»');

    const noWindow = stallCopy(
      { code: 'outside_calling_hours', contacts_waiting: 1, next_window_opens_at: null },
      at,
      { onHold: false },
    );
    expect(noWindow.evidence).toContain('1 contact ');
    expect(noWindow.advice).toMatch(/no upcoming window/i);
  });

  it('list_exhausted_retries_pending pluralises retries and handles a null next time', () => {
    const one = stallCopy(
      { code: 'list_exhausted_retries_pending', retries_pending: 1, next_retry_at: null },
      at,
      { onHold: false },
    );
    expect(one.evidence).toContain('1 retry');
    expect(one.advice).toMatch(/no retry time is set/i);

    const many = stallCopy(
      {
        code: 'list_exhausted_retries_pending',
        retries_pending: 12,
        next_retry_at: '2026-08-15T14:00:00.000Z',
      },
      at,
      { onHold: false },
    );
    expect(many.evidence).toContain('12 retries');
    expect(many.advice).toContain('«2026-08-15T14:00:00.000Z»');
  });

  it('credits_low is GONE — no label, dropped from a disclosure, no "top up" copy anywhere (magick-agency)', () => {
    // A `credits_low` stall must never render, even though an API could in
    // principle insert the arm from a balance. Agency v1 has no credits, so the
    // code is absent from the union AND the console's health-strip copy, because
    // a declared-but-unproducible code is a trap. This is that absence's test.
    const removed = 'credits_low' as AgencyStallCode;
    expect(AGENCY_STALL_PRIORITY).not.toContain(removed);
    expect(stallLabel(removed, false)).toBeUndefined();
    expect(sortStallCodes([removed, 'dnc_unavailable'])).toEqual(['dnc_unavailable']);
    for (const code of AGENCY_STALL_PRIORITY) {
      expect(stallLabel(code, true).toLowerCase()).not.toContain('credit');
      expect(stallLabel(code, false).toLowerCase()).not.toContain('credit');
    }
  });

  it('elevated_failure_rate names its window rather than implying “lately”', () => {
    const copy = stallCopy(
      { code: 'elevated_failure_rate', failed_pct: 62.5, attempts: 80, window_minutes: 15 },
      at,
      { onHold: false },
    );
    expect(copy.headline).toContain('62.5%');
    expect(copy.evidence).toContain('80 attempts');
    expect(copy.evidence).toContain('15 minutes');
  });
});

describe('the evidence run — facts, and the numbers inside them', () => {
  /**
   * The banner reads the facts, not the joined string. These pin the one thing
   * that could quietly go wrong once the two exist side by side: they must be
   * the same words.
   */
  it('joins to exactly the evidence sentence, for every arm', () => {
    const arms: AgencyStall[] = [
      { code: 'auto_paused_abandonment', measured_pct: 3.42, ceiling_pct: 3, paused_at: 'P' },
      { code: 'dnc_unavailable', tenant_wide: true },
      {
        code: 'no_agents_available',
        agents_on_shift: 2,
        on_break_by_reason: { lunch: 1 },
        on_call: 0,
        last_dial_at: 'D',
      },
      { code: 'concurrency_saturated', limit: 5, in_use: 5 },
      { code: 'outside_calling_hours', contacts_waiting: 412, next_window_opens_at: null },
      { code: 'list_exhausted_retries_pending', retries_pending: 3, next_retry_at: null },
      { code: 'elevated_failure_rate', failed_pct: 62.5, attempts: 80, window_minutes: 15 },
    ];
    for (const stall of arms) {
      const copy = stallCopy(stall, at, { onHold: false });
      expect(copy.facts.length).toBeGreaterThan(0);
      expect(copy.facts.map((fact) => fact.text).join(' · ')).toBe(copy.evidence);
    }
  });

  it('emphasises a number that is really a substring of its own fact', () => {
    // The emphasis is a substring rather than a separate value precisely so it
    // cannot drift from the sentence. If it ever stops matching, the fact still
    // renders — but the banner silently loses every bold number, which nothing
    // else here would catch.
    const copy = stallCopy(
      {
        code: 'no_agents_available',
        agents_on_shift: 1200,
        on_break_by_reason: { lunch: 3 },
        on_call: 7,
        last_dial_at: '2026-08-15T10:00:00.000Z',
      },
      at,
      { onHold: false },
    );
    for (const fact of copy.facts) {
      if (!fact.emphasis) continue;
      expect(fact.text).toContain(fact.emphasis);
    }
    // Localised, so the bold run covers the whole number and not "1" of "1,200".
    expect(copy.facts[0]).toEqual({ text: '1,200 agents on shift', emphasis: '1,200' });
    expect(splitFact(copy.facts[0]!)).toEqual({
      before: '',
      value: '1,200',
      after: ' agents on shift',
    });
  });

  it('splitFact degrades to the whole sentence rather than dropping words', () => {
    expect(splitFact({ text: 'No emphasis here.' })).toEqual({
      before: 'No emphasis here.',
      value: '',
      after: '',
    });
    // An emphasis that does not match is a styling miss, never a missing fact.
    expect(splitFact({ text: 'Nine lines free', emphasis: '9' })).toEqual({
      before: 'Nine lines free',
      value: '',
      after: '',
    });
    expect(splitFact({ text: 'Last call placed at 09:21', emphasis: '09:21' })).toEqual({
      before: 'Last call placed at ',
      value: '09:21',
      after: '',
    });
  });
});

describe('predictive_one_to_one copy', () => {
  const fmt = (iso: string) => iso;
  const stall = (reason: string, agents_on_campaign = 6, min_agents = 10) =>
    ({ code: 'predictive_one_to_one', reason, agents_on_campaign, min_agents }) as AgencyStall;
  it('says why it dials 1:1, and only promises a return on its own where that is true', () => {
    const below = stallCopy(stall('agents_below_minimum'), fmt, { onHold: false });
    // PD9: the agents on and the minimum, named.
    expect(below.headline).toBe('Dialling 1:1: 6 agents on the campaign, predictive needs 10.');
    expect(below.advice).toMatch(/on its own/);
    expect(stallCopy(stall('agents_below_minimum', 1, 2), fmt, { onHold: false }).headline)
      .toBe('Dialling 1:1: 1 agent on the campaign, predictive needs 2.');
    const off = stallCopy(stall('flag_off'), fmt, { onHold: false });
    expect(off.headline).toBe('Dialling 1:1: predictive dialling is not turned on for this account.');
    expect(off.advice).not.toMatch(/on its own/);
    expect(off.advice).toMatch(/support/);
    // PD10's own example. Neither a server setting nor a carrier changes by itself.
    const server = stallCopy(stall('media_workers'), fmt, { onHold: false });
    expect(server.headline).toBe('Dialling 1:1: this service cannot dial predictively yet.');
    expect(server.advice).not.toMatch(/on its own/);
    expect(server.advice).toMatch(/support/);
    const carrier = stallCopy(stall('carrier_not_capable'), fmt, { onHold: false });
    expect(carrier.headline).toBe('Dialling 1:1: this campaign’s carrier account cannot stop a call while it rings.');
    expect(carrier.advice).not.toMatch(/on its own/);
    expect(carrier.advice).toMatch(/choose another carrier account on Name & Number, or switch it to Power\./i);
    // A reason this build does not know: no promise either way.
    const unknown = stallCopy(stall('something_new'), fmt, { onHold: false });
    expect(unknown.headline).toBe('Dialling 1:1: predictive dialling cannot run now.');
    expect(unknown.advice).toBe('The campaign keeps dialling, one call for each free agent.');
  });

  it('an older server\'s stall with no agents: the minimum is stated without numbers', () => {
    const old = { code: 'predictive_one_to_one', reason: 'agents_below_minimum' } as unknown as AgencyStall;
    expect(stallCopy(old, fmt, { onHold: false }).headline).toBe('Dialling 1:1: fewer agents are on the campaign than its minimum.');
  });
});
