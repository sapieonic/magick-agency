import { describe, expect, it } from 'vitest';
import { AGENCY_FLAGS, AGENCY_FLAG_KEYS, AGENCY_NUMBER_FLAG_RANGES } from '@magick-agency/contracts/flags';
import { analysisFlagFor } from '@magick-agency/db/repositories/agency-call.repository';
import { FLAGS, allFlags, clientExposedFlags, getFlag } from '../../../src/feature-flags/registry.js';

/**
 * The registry `defineFlag`s each agency flag
 * FROM `AGENCY_FLAGS` in `@magick-agency/contracts/flags` rather than restating
 * it, and `analysisFlagFor` (in `@magick-agency/db`, which cannot import the
 * server) returns the contracts' definition directly. These pin that the three
 * statements of one catalog agree, so the console's flag map, the server's
 * resolver and the bridge's analysis gate can never name different flags.
 */
describe('feature-flag registry ⇄ @magick-agency/contracts/flags', () => {
  it('registers exactly the contract keys', () => {
    expect(allFlags().map((f) => f.key).sort()).toEqual([...AGENCY_FLAG_KEYS].sort());
    expect(Object.keys(FLAGS).sort()).toEqual(Object.keys(AGENCY_FLAGS).sort());
  });

  it('each registered definition equals the contract definition field for field, apart from a number flag\'s validate', () => {
    for (const key of AGENCY_FLAG_KEYS) {
      const { validate, ...rest } = getFlag(key)!;
      expect(rest).toEqual(AGENCY_FLAGS[key]);
      const { validate: _v, ...fromMap } = FLAGS[key] as typeof FLAGS[typeof key] & { validate?: unknown };
      expect(fromMap).toEqual(AGENCY_FLAGS[key]);
      expect(Object.isFrozen(FLAGS[key])).toBe(true);
      // Only number flags carry a validate, built from the contracts' range.
      expect(typeof validate === 'function', key).toBe(AGENCY_FLAGS[key].type === 'number');
    }
  });

  it("a number flag's validate is its contract range: whole numbers from min to max", () => {
    for (const [key, { min, max }] of Object.entries(AGENCY_NUMBER_FLAG_RANGES)) {
      const validate = getFlag(key)!.validate!;
      expect(validate(min), key).toBe(true);
      expect(validate(max), key).toBe(true);
      expect(validate(min - 1), key).toBe(false);
      expect(validate(max + 1), key).toBe(false);
      expect(validate(min + 0.5), key).toBe(false);
      expect(validate(String(min)), key).toBe(false);
      expect(validate(getFlag(key)!.default), key).toBe(true);
    }
  });

  it('client exposure matches the contracts (ClientExposedAgencyFlagKey)', () => {
    const exposed = AGENCY_FLAG_KEYS.filter((k) => (AGENCY_FLAGS[k] as { clientExposed?: boolean }).clientExposed === true);
    expect(clientExposedFlags().map((f) => f.key).sort()).toEqual([...exposed].sort());
  });

  it("analysisFlagFor('agency') is the registry's agency_call_analysis", () => {
    expect(analysisFlagFor('agency')).toEqual(FLAGS.agency_call_analysis);
    expect(analysisFlagFor('agency').key).toBe('agency_call_analysis');
  });
});
