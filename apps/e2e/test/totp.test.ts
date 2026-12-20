import { describe, expect, it } from 'vitest';
import { totpCode, totpStep } from '../src/fixtures/totp.js';

// RFC 6238 Appendix B, SHA-1: the 20-byte ASCII secret "12345678901234567890", the last six digits.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('the e2e authenticator (RFC 6238 vectors)', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ])('at %i s the code is %s', (seconds, code) => {
    expect(totpCode(RFC_SECRET, totpStep(seconds * 1000))).toBe(code);
  });
});
