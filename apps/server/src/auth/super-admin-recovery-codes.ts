/**
 * Super-admin recovery codes (docs/security.md SEC43): ten one-time codes per enrolment, shown
 * once, stored only as a hash.
 *
 * A code is 16 characters of the base32 alphabet (80 random bits) shown as four groups of four
 * (`ABCD-EFGH-JKLM-NPQR`). With 80 bits a fast hash is safe (no offline search reaches 2^80), so
 * the stored form is the SHA-256 of the normalised code, which lets a code be looked up and spent
 * by one atomic UPDATE.
 */
import crypto from 'node:crypto';
import { base32Encode } from './totp.js';

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_BYTES = 10; // 80 bits → 16 base32 characters

/** Upper case, without spaces or dashes; null when it cannot be a code (so nothing is hashed). */
export function normaliseRecoveryCode(input: string): string | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z2-7]{16}$/.test(clean) ? clean : null;
}

export function hashRecoveryCode(normalised: string): string {
  return crypto.createHash('sha256').update(`magick-agency/super-admin-recovery-code/v1:${normalised}`, 'utf8').digest('hex');
}

/** Ten fresh codes, as shown to the admin, and their hashes to store. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): { codes: string[]; hashes: string[] } {
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < count) {
    const raw = base32Encode(crypto.randomBytes(RECOVERY_CODE_BYTES));
    if (seen.has(raw)) continue;
    seen.add(raw);
    codes.push(raw.match(/.{4}/g)!.join('-'));
  }
  return { codes, hashes: codes.map((c) => hashRecoveryCode(normaliseRecoveryCode(c)!)) };
}
