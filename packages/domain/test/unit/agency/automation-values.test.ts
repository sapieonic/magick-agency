import { describe, expect, it } from 'vitest';
import {
  automationZone,
  formatDayMonth,
  formatDayMonthTime,
  formatPromisedAmount,
} from '../../../src/automation-values';

/**
 * The automation rules' house-style values (docs/integrations.md MV64): the same text the console
 * prints for the same value ("20 Nov", "20 Nov, 3:00 PM", "1,25,000" with no ₹, PT5), built from
 * the zone clock's parts so a customer's message never changes with the server's ICU data.
 */

describe('formatDayMonth', () => {
  it('a calendar day from its own parts', () => {
    expect(formatDayMonth('2026-11-20')).toBe('20 Nov');
    expect(formatDayMonth('2027-01-05')).toBe('5 Jan');
    expect(formatDayMonth(' 2026-12-31 ')).toBe('31 Dec');
  });
  it('a day that does not exist, or not a date: null', () => {
    expect(formatDayMonth('2026-02-30')).toBeNull();
    expect(formatDayMonth('2026-13-01')).toBeNull();
    expect(formatDayMonth('20 Nov')).toBeNull();
  });
});

describe('formatDayMonthTime', () => {
  it('"20 Nov, 3:00 PM" on the zone\'s wall clock, the day period in capitals', () => {
    expect(formatDayMonthTime('2026-11-20T09:30:00Z', 'Asia/Kolkata')).toBe('20 Nov, 3:00 PM');
    expect(formatDayMonthTime(new Date('2026-11-20T00:05:00Z'), 'UTC')).toBe('20 Nov, 12:05 AM');
    expect(formatDayMonthTime('2026-11-20T12:00:00Z', 'UTC')).toBe('20 Nov, 12:00 PM');
    // The customer's day, not the server's: 11:45 PM UTC is the next morning in Kolkata.
    expect(formatDayMonthTime('2026-11-19T23:45:00Z', 'Asia/Kolkata')).toBe('20 Nov, 5:15 AM');
  });
  it('an instant or a zone that cannot be read: null', () => {
    expect(formatDayMonthTime('not a time', 'UTC')).toBeNull();
    expect(formatDayMonthTime('2026-11-20T09:30:00Z', 'Mars/Olympus')).toBeNull();
  });
});

describe('formatPromisedAmount (PT5: grouped, no currency)', () => {
  it('Indian grouping from the decimal string, a whole amount without .00', () => {
    expect(formatPromisedAmount('125000.00')).toBe('1,25,000');
    expect(formatPromisedAmount('12500.5')).toBe('12,500.50');
    expect(formatPromisedAmount('999')).toBe('999');
    expect(formatPromisedAmount('0.00')).toBe('0');
    expect(formatPromisedAmount('123456789012.34')).toBe('1,23,45,67,89,012.34');
    expect(formatPromisedAmount('007500')).toBe('7,500');
  });
  it('never a symbol; not a plain decimal: null', () => {
    expect(formatPromisedAmount('1500')).not.toContain('₹');
    expect(formatPromisedAmount('₹1,500')).toBeNull();
    expect(formatPromisedAmount('-5')).toBeNull();
    expect(formatPromisedAmount('1.234')).toBeNull();
  });
});

describe('automationZone', () => {
  it('the contact\'s zone, else the campaign\'s, else UTC', () => {
    expect(automationZone('Asia/Dubai', 'Asia/Kolkata')).toBe('Asia/Dubai');
    expect(automationZone(null, 'Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(automationZone('Nowhere', 'Bad/Zone')).toBe('UTC');
  });
});
