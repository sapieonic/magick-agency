import { describe, expect, it } from 'vitest';
import { styleCapAllowance } from '../../../src/talking-style/cap';

/*
 * styleCapAllowance (docs/talking-style.md TS25, D8): the daily cap spread linearly over 8:00 AM to
 * 9:00 PM in the zone. Mutation-checked: the boundaries (0 before, the whole cap after) and the
 * rounding down.
 */

const IST = 'Asia/Kolkata'; // UTC+5:30, no DST
/** 2 Dec 2026 at a local IST wall time. */
const ist = (hh: number, mm: number, ss = 0) => new Date(Date.UTC(2026, 11, 2, hh, mm, ss) - 5.5 * 3600_000);

describe('styleCapAllowance', () => {
  it.each([
    [0, 0, 0, 0],
    [7, 59, 59, 0],
    [8, 0, 0, 0],
    [8, 3, 53, 0],
    [8, 3, 54, 1], // 13 h / 200 = 234 s per call
    [14, 30, 0, 100], // half the calling day
    [20, 59, 59, 199],
    [21, 0, 0, 200],
    [23, 59, 59, 200],
  ])('%i:%i:%i IST with a cap of 200 → %i', (h, m, s, allowance) => {
    expect(styleCapAllowance(200, ist(h, m, s), IST)).toBe(allowance);
  });

  it('GUARD the boundaries: nothing before 8:00 AM, the whole cap from 9:00 PM, whatever the cap', () => {
    for (const cap of [1, 7, 200, 100_000]) {
      expect(styleCapAllowance(cap, ist(8, 0, 0), IST)).toBe(0);
      expect(styleCapAllowance(cap, ist(21, 0, 0), IST)).toBe(cap);
      expect(styleCapAllowance(cap, ist(5, 0, 0), IST)).toBe(0);
    }
  });

  it('never runs ahead of the line: rounded down, and rising with the clock', () => {
    let last = 0;
    for (let minute = 8 * 60; minute <= 21 * 60; minute += 7) {
      const a = styleCapAllowance(37, ist(Math.floor(minute / 60), minute % 60), IST)!;
      expect(a).toBeGreaterThanOrEqual(last);
      expect(a).toBeLessThanOrEqual((37 * (minute - 480)) / 780);
      last = a;
    }
  });

  it('reads the wall clock of the zone it is given', () => {
    // 14:30 UTC is 9:30 AM in New York on 2 Dec (EST, UTC−5): 1.5 h of 13 into the day.
    expect(styleCapAllowance(260, new Date(Date.UTC(2026, 11, 2, 14, 30)), 'America/New_York')).toBe(30);
    // The same instant is 8:00 PM in India.
    expect(styleCapAllowance(260, new Date(Date.UTC(2026, 11, 2, 14, 30)), IST)).toBe(240);
  });

  it('a cap of 0 reads nothing; a fractional or negative cap is read as its floor, at least 0', () => {
    expect(styleCapAllowance(0, ist(21, 0), IST)).toBe(0);
    expect(styleCapAllowance(10.9, ist(21, 0), IST)).toBe(10);
    expect(styleCapAllowance(-5, ist(21, 0), IST)).toBe(0);
  });

  it('null on a zone it does not evaluate, or an invalid instant (no allowance without a clear yes)', () => {
    expect(styleCapAllowance(200, ist(12, 0), 'EST')).toBeNull();
    expect(styleCapAllowance(200, ist(12, 0), 'Not/AZone')).toBeNull();
    expect(styleCapAllowance(200, new Date(Number.NaN), IST)).toBeNull();
  });

  it('is deterministic: the same inputs give the same allowance', () => {
    const at = ist(11, 17, 3);
    expect(styleCapAllowance(200, at, IST)).toBe(styleCapAllowance(200, new Date(at.getTime()), IST));
  });
});
