import { describe, expect, it } from 'vitest';
import {
  clockLabel,
  meetsCeiling,
  reachesOutsideCeiling,
  windowFindings,
} from '../../utils/callSettings/accountCallingWindow';

/** Settings › Calls' calling hours for calls with no campaign (docs/security.md SEC19c). */
const CEILING = { start: '09:00', end: '21:00' };
const base = { start: '10:00', end: '18:00', days: [1, 2, 3, 4, 5], timezone: 'Asia/Kolkata' };

describe('the account calling window against the organisation’s ceiling (SEC19c)', () => {
  it('says times with minutes: 9:00 AM, 3:30 PM, 12:00 AM for midnight', () => {
    expect(clockLabel('09:00')).toBe('9:00 AM');
    expect(clockLabel('15:30')).toBe('3:30 PM');
    expect(clockLabel('24:00')).toBe('12:00 AM');
    expect(clockLabel('12:00')).toBe('12:00 PM');
  });

  it('meets the ceiling when any hour overlaps it, overnight windows included (the server’s rule)', () => {
    expect(meetsCeiling({ start: '07:00', end: '10:00' }, CEILING)).toBe(true);
    expect(meetsCeiling({ start: '20:00', end: '10:00' }, CEILING)).toBe(true);
    expect(meetsCeiling({ start: '00:00', end: '24:00' }, CEILING)).toBe(true);
    expect(meetsCeiling({ start: '21:00', end: '24:00' }, CEILING)).toBe(false);
    expect(meetsCeiling({ start: '06:00', end: '09:00' }, CEILING)).toBe(false);
    expect(meetsCeiling({ start: '22:00', end: '06:00' }, CEILING)).toBe(false);
  });

  it('reaches outside the ceiling when some hours are not used; “Any time” never says so', () => {
    expect(reachesOutsideCeiling({ start: '10:00', end: '18:00' }, CEILING)).toBe(false);
    expect(reachesOutsideCeiling({ start: '08:00', end: '18:00' }, CEILING)).toBe(true);
    expect(reachesOutsideCeiling({ start: '20:00', end: '10:00' }, CEILING)).toBe(true);
    expect(reachesOutsideCeiling({ start: '00:00', end: '24:00' }, CEILING)).toBe(false);
  });

  it('finds each field’s fault, and nothing in a good window', () => {
    expect(windowFindings(base, CEILING)).toEqual({});
    expect(windowFindings({ ...base, start: '10:00', end: '10:00' }, CEILING)).toEqual({ end: 'The hours cannot start and end at the same time.' });
    expect(windowFindings({ ...base, start: '', end: '18:00' }, CEILING)).toEqual({ start: 'Enter a time, like 9:00 AM.' });
    expect(windowFindings({ ...base, days: [] }, CEILING)).toEqual({ days: 'Pick at least one day.' });
    expect(windowFindings({ ...base, timezone: 'IST' }, CEILING)).toEqual({ timezone: 'Use a full time zone name, like Asia/Kolkata.' });
    expect(windowFindings({ ...base, start: '21:30', end: '23:00' }, CEILING).end).toBe(
      'These hours are all outside your organisation’s calling hours, 9:00 AM to 9:00 PM in the customer’s time, so no call could be placed. Choose hours that overlap them.');
  });
});
