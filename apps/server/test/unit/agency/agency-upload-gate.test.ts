import { describe, it, expect } from 'vitest';
import { UploadGate, UPLOADS_IN_FLIGHT_PER_TENANT, UPLOADS_IN_FLIGHT_SERVER } from '../../../src/agency/agency-upload-gate.js';

/** docs/security.md SEC88: uploads in flight, per tenant and server-wide. */
describe('UploadGate (SEC88)', () => {
  it('holds two per tenant and six on the server', () => {
    expect(UPLOADS_IN_FLIGHT_PER_TENANT).toBe(2);
    expect(UPLOADS_IN_FLIGHT_SERVER).toBe(6);
  });

  it('refuses a tenant past its own cap first, then the server past its cap', () => {
    const gate = new UploadGate(2, 3);
    const a1 = gate.acquire('a');
    const a2 = gate.acquire('a');
    expect(typeof a1).toBe('function');
    expect(typeof a2).toBe('function');
    expect(gate.acquire('a')).toBe('tenant_busy');
    expect(typeof gate.acquire('b')).toBe('function');
    expect(gate.acquire('c')).toBe('server_busy');
    // A tenant at its own cap is told that, even with the server full.
    expect(gate.acquire('a')).toBe('tenant_busy');
  });

  it('gives a slot back once, however often release is called, and forgets idle tenants', () => {
    const gate = new UploadGate(1, 2);
    const release = gate.acquire('a') as () => void;
    const other = gate.acquire('b') as () => void;
    release();
    release();
    expect(gate.inFlight).toBe(1);
    expect(gate.tenants).toBe(1);
    expect(typeof gate.acquire('a')).toBe('function');
    // The double release did not free a slot that was never its own.
    expect(gate.acquire('c')).toBe('server_busy');
    other();
    expect(gate.inFlight).toBe(1);
  });
});
