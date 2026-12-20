/**
 * The run's super-admin signs in with a code from an authenticator (docs/security.md SEC40,
 * SEC41): this is that authenticator. RFC 6238 TOTP, SHA-1, 30 s, six digits, on node:crypto.
 *
 * A code works once: a step the server has seen is refused, so a second sign-in inside the same
 * 30 seconds waits for the next step (`waitForNextStep`).
 */
import { createHmac } from 'node:crypto';

const PERIOD_MS = 30_000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('totp: the secret is not base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpStep(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / PERIOD_MS);
}

/** The six-digit code for `step` (RFC 4226 dynamic truncation). */
export function totpCode(secretBase32: string, step: number = totpStep()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32Decode(secretBase32)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(bin).padStart(6, '0');
}

/** Resolves just after the current 30-second step ends. */
export async function waitForNextStep(nowMs: number = Date.now()): Promise<void> {
  const next = (totpStep(nowMs) + 1) * PERIOD_MS;
  await new Promise((resolve) => setTimeout(resolve, next - nowMs + 250));
}
