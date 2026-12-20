import { describe, expect, it } from 'vitest';
import {
  base32Decode, base32Encode, generateTotpSecret, hotp, matchTotpStep, otpauthUri, totp, totpStep,
  TOTP_STEP_SECONDS,
} from '../../../src/auth/totp.js';

/**
 * TOTP for the super-admin's second step (docs/security.md SEC41), against the published vectors:
 * RFC 4226 Appendix D (HOTP, six digits) and RFC 6238 Appendix B (TOTP, eight digits, SHA-1,
 * SHA-256 and SHA-512), and RFC 4648 §10 for base32.
 */

const RFC4226_KEY = Buffer.from('12345678901234567890', 'ascii');

describe('HOTP (RFC 4226 Appendix D)', () => {
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (const [counter, code] of expected.entries()) {
    it(`counter ${counter} → ${code}`, () => {
      expect(hotp(RFC4226_KEY, counter)).toBe(code);
    });
  }
});

describe('TOTP (RFC 6238 Appendix B)', () => {
  const keys = {
    sha1: Buffer.from('12345678901234567890', 'ascii'),
    sha256: Buffer.from('12345678901234567890123456789012', 'ascii'),
    sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii'),
  } as const;
  const vectors: Array<[number, string, 'sha1' | 'sha256' | 'sha512']> = [
    [59, '94287082', 'sha1'], [59, '46119246', 'sha256'], [59, '90693936', 'sha512'],
    [1111111109, '07081804', 'sha1'], [1111111109, '68084774', 'sha256'], [1111111109, '25091201', 'sha512'],
    [1111111111, '14050471', 'sha1'], [1111111111, '67062674', 'sha256'], [1111111111, '99943326', 'sha512'],
    [1234567890, '89005924', 'sha1'], [1234567890, '91819424', 'sha256'], [1234567890, '93441116', 'sha512'],
    [2000000000, '69279037', 'sha1'], [2000000000, '90698825', 'sha256'], [2000000000, '38618901', 'sha512'],
    [20000000000, '65353130', 'sha1'], [20000000000, '77737706', 'sha256'], [20000000000, '47863826', 'sha512'],
  ];
  for (const [t, code, algorithm] of vectors) {
    it(`T=${t} ${algorithm} → ${code}`, () => {
      expect(totp(keys[algorithm], t * 1000, { digits: 8, algorithm })).toBe(code);
    });
  }

  it('the step is 30 seconds from the epoch', () => {
    expect(TOTP_STEP_SECONDS).toBe(30);
    expect(totpStep(59_000)).toBe(1);
    expect(totpStep(1111111109_000)).toBe(0x23523ec);
  });
});

describe('base32 (RFC 4648 §10, no padding)', () => {
  const vectors: Array<[string, string]> = [
    ['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI'],
  ];
  for (const [plain, encoded] of vectors) {
    it(`"${plain}" ↔ "${encoded}"`, () => {
      expect(base32Encode(Buffer.from(plain, 'ascii'))).toBe(encoded);
      expect(base32Decode(encoded).toString('ascii')).toBe(plain);
    });
  }

  it('decodes lower case, spaces, dashes and padding as an authenticator shows them', () => {
    expect(base32Decode('mzxw 6ytb-oi======').toString('ascii')).toBe('foobar');
  });

  it('refuses a character outside the alphabet', () => {
    expect(() => base32Decode('MZXW1')).toThrow();
  });

  it('a generated secret is 160 bits and round-trips', () => {
    const secret = generateTotpSecret();
    expect(secret).toHaveLength(20);
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
    expect(base32Encode(secret)).toMatch(/^[A-Z2-7]{32}$/);
  });
});

describe('matchTotpStep: six digits, ±1 step (SEC41)', () => {
  const key = RFC4226_KEY;
  const now = 1_700_000_000_000;
  const step = totpStep(now);

  it('accepts the current step, the one before and the one after, naming the step', () => {
    expect(matchTotpStep(key, hotp(key, step), now)).toBe(step);
    expect(matchTotpStep(key, hotp(key, step - 1), now)).toBe(step - 1);
    expect(matchTotpStep(key, hotp(key, step + 1), now)).toBe(step + 1);
  });

  it('refuses two steps away either side', () => {
    expect(matchTotpStep(key, hotp(key, step - 2), now)).toBeNull();
    expect(matchTotpStep(key, hotp(key, step + 2), now)).toBeNull();
  });

  it('refuses anything but six digits', () => {
    const code = hotp(key, step);
    for (const bad of ['', code.slice(0, 5), `${code}0`, ` ${code}`, 'abcdef', '12345a', hotp(key, step, 8)]) {
      expect(matchTotpStep(key, bad, now), JSON.stringify(bad)).toBeNull();
    }
  });

  it('a different key does not match', () => {
    expect(matchTotpStep(Buffer.from('another-key-of-20-by'), hotp(key, step), now)).toBeNull();
  });
});

describe('otpauthUri', () => {
  it('is the Key Uri Format an authenticator reads: issuer, account, secret, SHA1, 6 digits, 30 s', () => {
    const uri = otpauthUri({ issuer: 'Magick Agency admin', account: 'ops@example.com', secretBase32: 'MZXW6YTBOI' });
    expect(uri.startsWith('otpauth://totp/Magick%20Agency%20admin:ops%40example.com?')).toBe(true);
    const q = new URL(uri).searchParams;
    expect(Object.fromEntries(q)).toEqual({
      secret: 'MZXW6YTBOI', issuer: 'Magick Agency admin', algorithm: 'SHA1', digits: '6', period: '30',
    });
  });
});
