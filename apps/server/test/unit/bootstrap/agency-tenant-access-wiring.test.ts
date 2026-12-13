import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tenant access (docs/tenant-access.md TA7, TA14): `startAgency` registers the hold hook (the
 * pause of a tenant's running campaigns on active → on hold) and the station relay (the
 * `tenant_access` frame), and its stop clears the hook. A source scrape, for the reason
 * `agency-reaper-wiring.test.ts` gives: the file has no factory a test can run, and the failure
 * worth catching is a hook that is tested and never registered.
 */
describe('src/bootstrap/agency.ts tenant access wiring (TA7, TA14)', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/bootstrap/agency.ts'), 'utf8');
  const startAt = source.indexOf('export async function startAgency');
  const stopAt = source.indexOf('const stop = async');
  const startPart = source.slice(startAt, stopAt);
  const stopPart = source.slice(stopAt);

  it('registers the hold hook and the station relay in startAgency, before any status can change', () => {
    expect(startAt).toBeGreaterThan(0);
    expect(stopAt).toBeGreaterThan(startAt);
    expect(startPart).toMatch(/setTenantHoldHook\(pauseCampaignsForAccountHold\)/);
    expect(startPart).toMatch(/ensureTenantAccessStationRelay\(agencyRuntime\.stations\)/);
    expect(startPart.indexOf('setTenantHoldHook(')).toBeLessThan(startPart.indexOf('await agencyRuntime.start()'));
  });

  it('clears the hold hook in the stop', () => {
    expect(stopPart).toMatch(/setTenantHoldHook\(null\)/);
  });
});
