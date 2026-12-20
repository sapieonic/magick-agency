import { describe, it, expect } from 'vitest';
import { guardFormulaSigil, unguardFormulaSigil } from '../../src/csv-formula-guard';

/** The spreadsheet-formula guard every CSV this product writes runs (docs/security.md SEC66). */
describe('guardFormulaSigil', () => {
  it.each(['=1+1', '+919876543210', '-2', '@SUM(A1)', '\tcmd', '\rcmd'])('prefixes an apostrophe to %j', (cell) => {
    expect(guardFormulaSigil(cell)).toBe(`'${cell}`);
  });

  it('looks past leading spaces, and puts the apostrophe at position zero', () => {
    expect(guardFormulaSigil('  =SUM(A1:A9)')).toBe("'  =SUM(A1:A9)");
  });

  it.each(['Priya', 'Priya - team lead', '91 98765 43210', '', ' ', "'already"])('leaves %j as it is', (cell) => {
    expect(guardFormulaSigil(cell)).toBe(cell);
  });
});

describe('unguardFormulaSigil', () => {
  it('removes only the apostrophe the guard added', () => {
    for (const cell of ['=1+1', '+919876543210', '-2', '@x', '\tx', '  =x']) {
      expect(unguardFormulaSigil(guardFormulaSigil(cell))).toBe(cell);
    }
    expect(unguardFormulaSigil("'Priya")).toBe("'Priya");
    expect(unguardFormulaSigil('Priya')).toBe('Priya');
  });
});
