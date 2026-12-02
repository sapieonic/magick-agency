import { describe, it, expect } from 'vitest';
import {
  coachingLinkFrom,
  coachingPath,
  coachingStateFromParams,
  coachingStateToParams,
  longerCoachingWindow,
  swapSlots,
  type CoachingUrlState,
} from '../../utils/coaching/coachingUrl';

/**
 * Coaching's URL (`docs/talking-style.md` §8.3): the campaign, the window, exactly two agents in
 * their colour slots and the result round-trip; no result is no result chosen (D4); a third agent
 * or a result the page cannot compare on is dropped; Compare's and Team performance's links carry
 * over.
 */

const full: CoachingUrlState = {
  campaignId: 'camp-1',
  window: 'custom',
  from: '2026-11-01',
  to: '2026-11-28',
  slots: ['u-a', 'u-b'],
  result: { kind: 'builtin', key: 'promises_rate' },
};

describe('coachingStateToParams and back', () => {
  it('round-trips the whole state', () => {
    const params = coachingStateToParams(full);
    expect(params.toString()).toBe('campaign=camp-1&when=custom&from=2026-11-01&to=2026-11-28&agents=u-a%2Cu-b&result=promises_rate');
    expect(coachingStateFromParams(params)).toEqual(full);
  });

  it('round-trips an outcome set with its name', () => {
    const state: CoachingUrlState = { ...full, result: { kind: 'outcomes', codes: ['paid', 'ptp'], better: 'higher', label: 'Will pay' } };
    expect(coachingStateFromParams(coachingStateToParams(state))).toEqual(state);
  });

  it('keeps a free first slot, so the second agent keeps their colour', () => {
    const state: CoachingUrlState = { ...full, window: 'last_7_days', from: null, to: null, slots: [null, 'u-b'], result: null };
    const params = coachingStateToParams(state);
    expect(params.get('agents')).toBe(',u-b');
    expect(coachingStateFromParams(params)).toEqual(state);
  });

  it('reads no result as none chosen (D4): no default', () => {
    expect(coachingStateFromParams(new URLSearchParams('campaign=camp-1&agents=u-a,u-b')).result).toBeNull();
  });

  it('drops a result the page does not compare on, and a third agent', () => {
    for (const bad of ['connect_rate', 'outcomes:lower:refused', 'outcomes:neutral:paid', 'nonsense']) {
      expect(coachingStateFromParams(new URLSearchParams(`result=${encodeURIComponent(bad)}`)).result, bad).toBeNull();
    }
    expect(coachingStateFromParams(new URLSearchParams('agents=u-a,u-b,u-c')).slots).toEqual(['u-a', 'u-b']);
  });
});

describe('links into Coaching (§8.2)', () => {
  it('opens Coaching with the campaign, window and two agents, and no result', () => {
    const link = coachingLinkFrom({ window: 'last_30_days', from: null, to: null }, 'camp-1', ['u-a', 'u-b']);
    expect(link).toBe('/agency/coaching?campaign=camp-1&when=30d&agents=u-a%2Cu-b');
  });

  it('keeps a custom window’s dates and a result the source had', () => {
    const link = coachingLinkFrom({ window: 'custom', from: '2026-11-01', to: '2026-11-28' }, 'camp-1', ['u-a', 'u-b'], { kind: 'builtin', key: 'success_rate' });
    expect(new URLSearchParams(link.split('?')[1]).get('result')).toBe('success_rate');
    expect(new URLSearchParams(link.split('?')[1]).get('from')).toBe('2026-11-01');
  });

  it('never carries a result Coaching cannot compare on', () => {
    const link = coachingLinkFrom({ window: 'last_7_days', from: null, to: null }, 'camp-1', ['u-a', 'u-b'], { kind: 'builtin', key: 'calls_handled' });
    expect(link).not.toContain('result=');
  });

  it('is the bare page with nothing to say', () => {
    expect(coachingPath({ campaignId: null, window: 'last_7_days', from: null, to: null, slots: [null, null], result: null })).toBe('/agency/coaching');
  });
});

describe('the page’s moves', () => {
  it('swaps the two agents', () => {
    expect(swapSlots(['u-a', 'u-b'])).toEqual(['u-b', 'u-a']);
    expect(swapSlots(['u-a', null])).toEqual([null, 'u-a']);
  });

  it('checks a longer window: the 28 days ending on the window’s last day (§8.4)', () => {
    expect(longerCoachingWindow({ window: 'custom', from: '2026-11-22', to: '2026-11-28' }, '2026-12-02')).toEqual({
      window: 'custom',
      from: '2026-11-01',
      to: '2026-11-28',
    });
    expect(longerCoachingWindow({ window: 'last_7_days', from: null, to: null }, '2026-12-02')).toEqual({ window: 'custom', from: '2026-11-05', to: '2026-12-02' });
    // Already 28 days or more: nothing longer to offer.
    expect(longerCoachingWindow({ window: 'last_30_days', from: null, to: null }, '2026-12-02')).toBeNull();
  });
});
