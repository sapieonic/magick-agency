/**
 * Where a call may go (docs/security.md SEC14, SEC14a, SEC15): the country calling code, the
 * destination a NANP number is allowed by, the entries an allow-list may hold, and the check.
 */
import { describe, expect, it } from 'vitest';
import { NANP_SEPARATE_AREA_CODES } from '@magick-agency/contracts/api/platform/super-admin';
import {
  callingCodeOf,
  checkDestination,
  destinationOf,
  isListableCallingCode,
} from '../../../src/dialling-policy/destinations.js';

describe('callingCodeOf', () => {
  it('reads one, two and three digit codes', () => {
    expect(callingCodeOf('+919876543210')).toBe('91');
    expect(callingCodeOf('+12125550100')).toBe('1');
    expect(callingCodeOf('+18765550100')).toBe('1');
    expect(callingCodeOf('+74951234567')).toBe('7');
    expect(callingCodeOf('+971501234567')).toBe('971');
    expect(callingCodeOf('9198765')).toBeNull();
  });
});

describe('NANP areas outside the US and Canada are destinations of their own (SEC14a)', () => {
  it('names every listed area `1-NPA`, and the US and Canada `1`', () => {
    expect(NANP_SEPARATE_AREA_CODES).toHaveLength(27);
    for (const area of NANP_SEPARATE_AREA_CODES) {
      expect(destinationOf(`+1${area}5550100`)).toBe(`1-${area}`);
    }
    expect(destinationOf('+18765550100')).toBe('1-876'); // Jamaica
    expect(destinationOf('+18095550100')).toBe('1-809'); // Dominican Republic
    expect(destinationOf('+12125550100')).toBe('1'); // New York
    expect(destinationOf('+14165550100')).toBe('1'); // Toronto
    expect(destinationOf('+919876543210')).toBe('91');
    expect(destinationOf('not a number')).toBeNull();
  });

  it('`1` lets the US and Canada through but not a Caribbean area', () => {
    expect(checkDestination('+12125550100', ['1'])).toEqual({ ok: true, callingCode: '1' });
    expect(checkDestination('+16045550100', ['1'])).toEqual({ ok: true, callingCode: '1' });
    expect(checkDestination('+18765550100', ['1'])).toEqual({ ok: false, reason: 'country_not_allowed', callingCode: '1-876' });
    expect(checkDestination('+12425550100', ['1', '91'])).toEqual({ ok: false, reason: 'country_not_allowed', callingCode: '1-242' });
    expect(checkDestination('+17875550100', ['1'])).toEqual({ ok: false, reason: 'country_not_allowed', callingCode: '1-787' });
  });

  it('an area listed itself is allowed, without `1` and without its neighbours', () => {
    expect(checkDestination('+18765550100', ['1-876'])).toEqual({ ok: true, callingCode: '1-876' });
    expect(checkDestination('+16585550100', ['1-876'])).toEqual({ ok: false, reason: 'country_not_allowed', callingCode: '1-658' });
    expect(checkDestination('+12125550100', ['1-876'])).toEqual({ ok: false, reason: 'country_not_allowed', callingCode: '1' });
  });

  it('the built-in block still comes first, and `*` still lets every area through', () => {
    expect(checkDestination('+19005550100', ['1'])).toEqual({ ok: false, reason: 'blocked_range', callingCode: '1' });
    expect(checkDestination('+18765550100', '*')).toEqual({ ok: true, callingCode: '1-876' });
  });
});

describe('isListableCallingCode', () => {
  it('takes country codes and the listed NANP areas', () => {
    for (const ok of ['1', '91', '44', '971', '1-876', '1-242', '1-939']) expect(isListableCallingCode(ok), ok).toBe(true);
  });

  it('refuses an area `1` already covers, a malformed area, and what it refused before', () => {
    for (const bad of ['1-212', '1-416', '1-900', '1-87', '1-8766', '2-876', '1876', '+1-876', '911', '0', '1234', '800', '882', ''])
      expect(isListableCallingCode(bad), bad).toBe(false);
  });
});
