import { afterEach, describe, expect, it } from 'vitest';
import { getTenantAccessGate, resetTenantAccessGate, setTenantAccessGate, type TenantAccessGate } from '../../../src/seams/tenant-access-gate.js';

/** The seam the voice engine, inbound and background work read tenant access through (docs/tenant-access.md). */
describe('tenant access gate (seam)', () => {
  afterEach(() => resetTenantAccessGate());

  it('allows everything until the platform registers its service', () => {
    const gate = getTenantAccessGate();
    expect(gate.refusesOutbound('t')).toBe(false);
    expect(gate.refusesInbound('t')).toBe(false);
    expect(gate.allowsBackground('t')).toBe(true);
  });

  it('answers through the registered gate; reset restores the default', () => {
    const held: TenantAccessGate = { refusesOutbound: (t) => t === 'held', refusesInbound: (t) => t === 'held', allowsBackground: (t) => t !== 'held' };
    setTenantAccessGate(held);
    expect(getTenantAccessGate().refusesOutbound('held')).toBe(true);
    expect(getTenantAccessGate().refusesOutbound('other')).toBe(false);
    resetTenantAccessGate();
    expect(getTenantAccessGate().refusesOutbound('held')).toBe(false);
  });
});
