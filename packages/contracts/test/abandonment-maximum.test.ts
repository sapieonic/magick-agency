import { describe, expect, it } from 'vitest';
import {
  AGENCY_ABANDONMENT_CEILING_COLUMN_MAX_PCT,
  AGENCY_ABANDONMENT_CEILING_MIN_PCT,
  AGENCY_ABANDONMENT_MAXIMUM_RULE,
  isSupportedAbandonmentMaximumPct,
} from '../src/agency';

/**
 * SNAPSHOTS, written out by hand, of the rule a tenant's highest pause limit is held to
 * (docs/security.md SEC19): the policy `PUT`, the super-admin form and the campaign controls all
 * judge by it, so no tenant is given a maximum its campaigns cannot be saved under.
 */
describe('the highest pause limit a tenant may be given (SEC19)', () => {
  it('bounds: 0.5% to 100%', () => {
    expect([AGENCY_ABANDONMENT_CEILING_MIN_PCT, AGENCY_ABANDONMENT_CEILING_COLUMN_MAX_PCT]).toEqual([0.5, 100]);
  });

  it('a maximum is in the bounds and on the controls\' 0.1 grid, nothing else', () => {
    for (const ok of [0.5, 0.6, 2.3, 3, 7.5, 10, 15, 99.9, 100]) {
      expect(isSupportedAbandonmentMaximumPct(ok), String(ok)).toBe(true);
    }
    for (const bad of [0, 0.1, 0.4, 0.49, 7.25, 100.1, 101, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null, undefined]) {
      expect(isSupportedAbandonmentMaximumPct(bad), String(bad)).toBe(false);
    }
  });

  it('says the rule in one sentence', () => {
    expect(AGENCY_ABANDONMENT_MAXIMUM_RULE).toBe(
      'The highest pause limit must be between 0.5% and 100%, with at most one decimal place, like 7.5.',
    );
  });
});
