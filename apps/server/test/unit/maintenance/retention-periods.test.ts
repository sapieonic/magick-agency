import { describe, expect, it } from 'vitest';
import { perTenantCutoffParams, retentionPeriods } from '../../../src/maintenance/retention-periods.js';

/*
 * The floor (`RETENTION_MIN_DAYS`) holds for every period a run uses (docs/security.md SEC100a): a
 * tenant's period saved before the floor was raised is applied as the floor, on every cutoff the
 * purge reads (the per-tenant walk's, the across-tenants steps' and their bound).
 */
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20);
const days = (d: Date) => (NOW - d.getTime()) / DAY;

describe('retention periods are held to the floor (SEC100a)', () => {
  it('raises a saved period under the floor to it, and names the tenant', () => {
    const p = retentionPeriods(180, new Map([['t-short', 30], ['t-long', 400]]), 90, NOW);
    expect(p.daysFor('t-short')).toBe(90);
    expect(days(p.cutoffFor('t-short'))).toBe(90);
    expect(p.daysFor('t-long')).toBe(400);
    expect(p.daysFor('t-other')).toBe(180);
    expect(p.raisedToFloor).toEqual(['t-short']);
    expect(days(p.latestCutoff)).toBe(90);
    const [ids, cutoffs, fallback] = perTenantCutoffParams(p, undefined, NOW);
    expect(ids).toEqual(['t-short', 't-long']);
    expect(cutoffs.map(days)).toEqual([90, 400]);
    expect(days(fallback)).toBe(180);
  });

  it('a period at or above the floor is applied as saved', () => {
    const p = retentionPeriods(180, new Map([['t', 90]]), 90, NOW);
    expect(p.daysFor('t')).toBe(90);
    expect(p.raisedToFloor).toEqual([]);
  });
});
