import { describe, expect, it } from 'vitest';
import { MEASURED_WRAPUP_RESOLUTIONS } from '@magick-agency/domain/predictive/estimates';
import { WRAPUP_MEASURED_RESOLUTIONS_SQL } from '../../../src/db/repositories/agency/sql-fragments.js';

/**
 * The predictive window's handle samples (docs/predictive.md §6, stage 1) are defined twice:
 * by `windowSamples` in the domain (the reference, and the go/no-go's figures) and by the
 * window SQL, which reads the house fragment the supervisor's average wrap-up reads. The
 * integration test holds the two equal on rows; this holds their lists of the wrap-up
 * resolutions that measure the work equal, so a resolution added to one cannot be missed by the other.
 */
describe('the wrap-up resolutions that measure the work', () => {
  it('are the same list in the domain and in the SQL fragment', () => {
    const inSql = [...WRAPUP_MEASURED_RESOLUTIONS_SQL.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(inSql.length).toBeGreaterThan(0);
    expect([...MEASURED_WRAPUP_RESOLUTIONS].sort()).toEqual(inSql.sort());
  });
});
