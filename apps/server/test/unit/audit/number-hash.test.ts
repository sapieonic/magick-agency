// SEC102 (docs/security.md §6): the keyed hash an audit row carries in place of a customer's number,
// and the boot check that production has its own key.
import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEVELOPMENT_NUMBER_HASH_KEY,
  assertNumberHashSecretConfigured,
  auditNumberHash,
} from '../../../src/audit/number-hash.js';

const SECRET = 'a-test-secret-that-is-at-least-32-characters-long';

describe('auditNumberHash', () => {
  it('is HMAC-SHA256 of the number under the key, with its scheme prefix', () => {
    const expected = createHmac('sha256', SECRET).update('+919876543210').digest('hex');
    expect(auditNumberHash('+919876543210', SECRET)).toBe(`hmac-sha256:v1:${expected}`);
  });

  it('is stable for one number and different for another', () => {
    expect(auditNumberHash('+919876543210', SECRET)).toBe(auditNumberHash('+919876543210', SECRET));
    expect(auditNumberHash('+919876543211', SECRET)).not.toBe(auditNumberHash('+919876543210', SECRET));
  });

  it('is keyed: another key gives another hash, and it is not the plain SHA-256 of the number', () => {
    const plain = createHash('sha256').update('+919876543210').digest('hex');
    const a = auditNumberHash('+919876543210', SECRET);
    expect(a).not.toContain(plain);
    expect(auditNumberHash('+919876543210', `${SECRET}-other`)).not.toBe(a);
  });

  it('never contains the number or its digits', () => {
    expect(auditNumberHash('+919876543210', SECRET)).not.toContain('9876543210');
  });

  it('outside production, without a configured key, uses the development key', () => {
    expect(auditNumberHash('+919876543210')).toBe(auditNumberHash('+919876543210', DEVELOPMENT_NUMBER_HASH_KEY));
  });
});

describe('assertNumberHashSecretConfigured', () => {
  it('refuses to boot production without a key', () => {
    expect(() => assertNumberHashSecretConfigured('production', undefined))
      .toThrow('AUDIT_NUMBER_HASH_SECRET is required in production');
  });

  it('lets production boot with a key, and every other env boot without one', () => {
    expect(() => assertNumberHashSecretConfigured('production', SECRET)).not.toThrow();
    expect(() => assertNumberHashSecretConfigured('development', undefined)).not.toThrow();
    expect(() => assertNumberHashSecretConfigured('test', undefined)).not.toThrow();
  });
});
