/**
 * TOTP (RFC 6238) over HOTP (RFC 4226), with Node's crypto only (docs/security.md SEC41).
 *
 * The super-admin's second step: a 30-second step, six digits, HMAC-SHA1 (what every
 * authenticator app reads from an `otpauth://` URI without extra parameters), and a window of one
 * step either side for clock drift. The replay guard (a step already used is refused) is the
 * caller's, kept in Postgres (`super_admins.mfa_last_used_step`), so it holds across restarts.
 *
 * Pure: no config, no I/O. `test/unit/auth/totp.test.ts` checks it against the RFC 4226 and
 * RFC 6238 test vectors.
 */
import crypto from 'node:crypto';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of now that a code is accepted from (SEC41). */
export const TOTP_WINDOW = 1;
/** 160 bits, the RFC 4226 recommended length for an HMAC-SHA1 key. */
export const TOTP_SECRET_BYTES = 20;

export type HotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, upper case, without padding (what authenticator apps expect). */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes RFC 4648 base32; spaces, `-` and `=` padding are ignored, case is not significant. */
export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh random secret. */
export function generateTotpSecret(): Buffer {
  return crypto.randomBytes(TOTP_SECRET_BYTES);
}

/** HOTP (RFC 4226 §5.3): dynamic truncation of HMAC(key, counter) to `digits` decimal digits. */
export function hotp(key: Uint8Array, counter: number | bigint, digits = TOTP_DIGITS, algorithm: HotpAlgorithm = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = ((mac[offset]! & 0x7f) << 24)
    | ((mac[offset + 1]! & 0xff) << 16)
    | ((mac[offset + 2]! & 0xff) << 8)
    | (mac[offset + 3]! & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The TOTP time step of a moment (RFC 6238 §4.2, T0 = 0). */
export function totpStep(nowMs: number, stepSeconds = TOTP_STEP_SECONDS): number {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

/** The code for a moment. */
export function totp(key: Uint8Array, nowMs: number, opts: { digits?: number; algorithm?: HotpAlgorithm; stepSeconds?: number } = {}): string {
  return hotp(key, totpStep(nowMs, opts.stepSeconds), opts.digits ?? TOTP_DIGITS, opts.algorithm ?? 'sha1');
}

/**
 * The step a six-digit code matches within the window around `nowMs`, latest first, or null. The
 * caller refuses a step not later than the last one used (SEC41). Every candidate is compared in
 * constant time, and all of them are computed, so the answer's timing does not say which matched.
 */
export function matchTotpStep(key: Uint8Array, code: string, nowMs: number, window = TOTP_WINDOW): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = totpStep(nowMs);
  const given = Buffer.from(code, 'utf8');
  let matched: number | null = null;
  for (let step = now + window; step >= now - window; step--) {
    const expected = Buffer.from(hotp(key, step), 'utf8');
    if (crypto.timingSafeEqual(expected, given) && matched === null) matched = step;
  }
  return matched;
}

/** The `otpauth://` URI an authenticator app reads (the Key Uri Format), for the QR code and as text. */
export function otpauthUri(params: { issuer: string; account: string; secretBase32: string }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  const query = new URLSearchParams({
    secret: params.secretBase32,
    issuer: params.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
