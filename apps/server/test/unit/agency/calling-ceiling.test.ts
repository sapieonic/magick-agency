import { describe, it, expect } from 'vitest';
import {
  callingWindowState,
  ceilingState,
  isValidCallingCeiling,
  nextWindowOpen,
  resolveAccountCallingWindow,
  resolveCallingWindow,
  scheduleCallbackInWindow,
  windowEndToday,
  type CallingWindow,
} from '../../../src/agency/calling-hours.js';

// The calling ceiling (docs/security.md SEC10, SEC11): every window is the campaign's (or the
// account's) intersected with the tenant's ceiling, read in the same zone. Nothing widens it.
//
// Anchors, from Intl:
//   2026-08-11 is a Tuesday. IST is UTC+5:30 all year.
//   08:00 IST = 02:30Z, 19:00 IST = 13:30Z.
//   America/New_York springs forward on 2026-03-08 (02:00 EST → 03:00 EDT) and falls back on
//   2026-11-01 (02:00 EDT → 01:00 EST). 08:00 EDT = 12:00Z, 08:00 EST = 13:00Z.

const at = (iso: string): Date => new Date(iso);
const CEILING = { start: '08:00', end: '19:00' };
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

/** A wide campaign window, 07:00–21:00 IST every day, under the 08:00–19:00 ceiling. */
const WIDE_IST: CallingWindow = {
  start: '07:00:00', end: '21:00:00', days: EVERY_DAY, timezone: 'Asia/Kolkata', ceiling: CEILING,
};

describe('the ceiling clips a wider window (IST)', () => {
  it('is closed before the ceiling opens, though the campaign window is open', () => {
    expect(callingWindowState(WIDE_IST, at('2026-08-11T02:00:00Z'))).toBe('closed'); // 07:30 IST
    expect(callingWindowState({ ...WIDE_IST, ceiling: null }, at('2026-08-11T02:00:00Z'))).toBe('open');
  });

  it('opens at 8:00 AM and closes at 7:00 PM exactly (the end is exclusive)', () => {
    expect(callingWindowState(WIDE_IST, at('2026-08-11T02:29:59Z'))).toBe('closed');
    expect(callingWindowState(WIDE_IST, at('2026-08-11T02:30:00Z'))).toBe('open');
    expect(callingWindowState(WIDE_IST, at('2026-08-11T13:29:59Z'))).toBe('open');
    expect(callingWindowState(WIDE_IST, at('2026-08-11T13:30:00Z'))).toBe('closed');
  });

  it('defers a 7:30 PM contact to 8:00 AM the next day, not to the campaign\'s 7:00 AM', () => {
    expect(nextWindowOpen(WIDE_IST, at('2026-08-11T14:00:00Z'))?.toISOString()).toBe('2026-08-12T02:30:00.000Z');
  });

  it('closes today at the earlier of the two ends', () => {
    expect(windowEndToday(WIDE_IST, at('2026-08-11T05:00:00Z'))?.toISOString()).toBe('2026-08-11T13:30:00.000Z');
    const narrow: CallingWindow = { ...WIDE_IST, start: '09:00', end: '17:00' };
    expect(windowEndToday(narrow, at('2026-08-11T05:00:00Z'))?.toISOString()).toBe('2026-08-11T11:30:00.000Z');
  });

  it('leaves a window already inside the ceiling as it was', () => {
    const inside: CallingWindow = { ...WIDE_IST, start: '10:00', end: '18:00' };
    expect(callingWindowState(inside, at('2026-08-11T04:00:00Z'))).toBe('closed'); // 09:30 IST
    expect(nextWindowOpen(inside, at('2026-08-11T04:00:00Z'))?.toISOString()).toBe('2026-08-11T04:30:00.000Z');
  });
});

describe('day boundaries', () => {
  it('moves a Friday-evening contact to Monday morning on a weekday campaign', () => {
    const weekdays: CallingWindow = { ...WIDE_IST, days: [1, 2, 3, 4, 5] };
    // Fri 2026-08-14 19:30 IST = 14:00Z → Mon 2026-08-17 08:00 IST = 02:30Z.
    expect(nextWindowOpen(weekdays, at('2026-08-14T14:00:00Z'))?.toISOString()).toBe('2026-08-17T02:30:00.000Z');
  });

  it('never lets an overnight window through: 8:00 PM–2:00 AM never meets 8:00 AM–7:00 PM', () => {
    const overnight: CallingWindow = { ...WIDE_IST, start: '20:00', end: '02:00' };
    expect(callingWindowState(overnight, at('2026-08-11T15:00:00Z'))).toBe('closed'); // 20:30 IST
    expect(callingWindowState(overnight, at('2026-08-11T19:00:00Z'))).toBe('closed'); // 00:30 IST
    expect(nextWindowOpen(overnight, at('2026-08-11T15:00:00Z'))).toBeNull();
  });

  it('answers null for a window that only touches the ceiling at its end', () => {
    const evening: CallingWindow = { ...WIDE_IST, start: '19:00', end: '23:00' };
    expect(nextWindowOpen(evening, at('2026-08-11T05:00:00Z'))).toBeNull();
  });

  it('opens a late-starting overnight window at its own start when the ceiling is the whole day', () => {
    const overnight: CallingWindow = { ...WIDE_IST, start: '20:00', end: '02:00', ceiling: { start: '00:00', end: '24:00' } };
    expect(callingWindowState(overnight, at('2026-08-11T19:00:00Z'))).toBe('open'); // 00:30 IST
  });
});

describe('a DST zone (America/New_York)', () => {
  const NY: CallingWindow = { start: '06:00', end: '22:00', days: EVERY_DAY, timezone: 'America/New_York', ceiling: CEILING };

  it('reads the ceiling in local time on the spring-forward day', () => {
    // 2026-03-08T07:00Z = 03:00 EDT (the clocks have just jumped): before the ceiling.
    expect(callingWindowState(NY, at('2026-03-08T07:00:00Z'))).toBe('closed');
    expect(nextWindowOpen(NY, at('2026-03-08T07:00:00Z'))?.toISOString()).toBe('2026-03-08T12:00:00.000Z');
    expect(callingWindowState(NY, at('2026-03-08T22:59:59Z'))).toBe('open'); // 18:59:59 EDT
    expect(callingWindowState(NY, at('2026-03-08T23:00:00Z'))).toBe('closed'); // 19:00 EDT
  });

  it('reads it in local time on the fall-back day', () => {
    // 2026-11-01T12:00Z = 07:00 EST (after the fall back): still before 8:00 AM.
    expect(callingWindowState(NY, at('2026-11-01T12:00:00Z'))).toBe('closed');
    expect(nextWindowOpen(NY, at('2026-11-01T12:00:00Z'))?.toISOString()).toBe('2026-11-01T13:00:00.000Z');
  });

  it('is the customer\'s zone that counts, not the campaign\'s', () => {
    const campaign = {
      calling_window_start: '07:00:00', calling_window_end: '21:00:00', calling_days: EVERY_DAY, default_timezone: 'Asia/Kolkata',
    };
    // 2026-08-11T05:00Z: 10:30 IST, but 01:00 in New York.
    const ny = resolveCallingWindow(campaign, { timezone: 'America/New_York' }, CEILING);
    expect(callingWindowState(ny, at('2026-08-11T05:00:00Z'))).toBe('closed');
    expect(ceilingState(ny, at('2026-08-11T05:00:00Z'))).toBe('closed');
    const ist = resolveCallingWindow(campaign, { timezone: null }, CEILING);
    expect(callingWindowState(ist, at('2026-08-11T05:00:00Z'))).toBe('open');
  });
});

describe('which of the two closed it (ceilingState)', () => {
  it('says the ceiling is open when only the campaign window is closed', () => {
    const office: CallingWindow = { ...WIDE_IST, start: '09:00', end: '17:00' };
    const sixPm = at('2026-08-11T12:30:00Z');
    expect(callingWindowState(office, sixPm)).toBe('closed');
    expect(ceilingState(office, sixPm)).toBe('open');
  });

  it('says the ceiling is closed outside 8:00 AM–7:00 PM', () => {
    expect(ceilingState(WIDE_IST, at('2026-08-11T14:00:00Z'))).toBe('closed');
  });

  it('is open for a window that carries no ceiling', () => {
    expect(ceilingState({ ...WIDE_IST, ceiling: null }, at('2026-08-11T20:00:00Z'))).toBe('open');
  });
});

describe('an unreadable ceiling fails closed', () => {
  it('is unresolvable, with no opening, when start is not before end', () => {
    for (const bad of [{ start: '19:00', end: '08:00' }, { start: '08:00', end: '08:00' }, { start: '8am', end: '19:00' }]) {
      const w: CallingWindow = { ...WIDE_IST, ceiling: bad };
      expect(isValidCallingCeiling(bad)).toBe(false);
      expect(callingWindowState(w, at('2026-08-11T05:00:00Z'))).toBe('unresolvable');
      expect(nextWindowOpen(w, at('2026-08-11T05:00:00Z'))).toBeNull();
    }
    expect(isValidCallingCeiling(CEILING)).toBe(true);
    expect(isValidCallingCeiling({ start: '00:00', end: '24:00' })).toBe(true);
  });
});

describe('callbacks land inside the ceiling', () => {
  it('moves a 9:00 PM callback to 8:00 AM the next day', () => {
    // 2026-08-11 21:00 IST = 15:30Z.
    expect(scheduleCallbackInWindow(WIDE_IST, at('2026-08-11T15:30:00Z')).toISOString()).toBe('2026-08-12T02:30:00.000Z');
  });
});

describe('the account\'s own window, for a call filed under no campaign (SEC13)', () => {
  it('reads the account\'s window in its zone, clipped to the ceiling', () => {
    const window = resolveAccountCallingWindow(
      { calling_window_start: '07:00', calling_window_end: '21:00', calling_days: EVERY_DAY, default_timezone: ' Asia/Kolkata ' },
      CEILING,
    );
    expect(window.timezone).toBe('Asia/Kolkata');
    expect(window.timezoneSource).toBe('account_default');
    expect(callingWindowState(window, at('2026-08-11T02:00:00Z'))).toBe('closed'); // 07:30 IST
    expect(callingWindowState(window, at('2026-08-11T05:00:00Z'))).toBe('open');
  });
});
