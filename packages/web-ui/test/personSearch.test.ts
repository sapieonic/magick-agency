import { describe, expect, it } from 'vitest';
import { personMatches } from '../src/personSearch';

const RAVI = { display_name: 'Ravi Kumar', email: null, phone_e164: '+919876544821' };
const ASHA = { display_name: null, email: 'asha.98765@example.com', phone_e164: null };

describe('personMatches', () => {
  it.each(['', '  ', 'ravi', 'KUMAR', '98765 44821', '098765-44821', '+91 98765 44821', '4821'])('finds Ravi by "%s"', (typed) => {
    expect(personMatches(RAVI, typed)).toBe(true);
  });

  it.each(['asha', '1234', '0', 'ravi 98765'])('does not find Ravi by "%s"', (typed) => {
    expect(personMatches(RAVI, typed)).toBe(false);
  });

  it('finds an email address by any part of it, digits included', () => {
    expect(personMatches(ASHA, 'example.com')).toBe(true);
    expect(personMatches(ASHA, '98765')).toBe(true);
    expect(personMatches(ASHA, '4821')).toBe(false);
  });
});
