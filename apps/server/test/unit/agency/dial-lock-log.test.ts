import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The dial lock's log lines never carry the customer's number (SEC7, docs/security.md §1.1). The
 * lock's key ends in the number's digits, and the logger masks contact fields by name (`phone`,
 * `to`, ...), not a `key` that holds one; ioredis also puts the failed command, key included, on
 * its errors. So the lines name the account and the holder instead, and an error goes out as its
 * kind and message. The logger here is built on the app logger's own serializers and redaction
 * (imported from the package, not re-implemented), writing to a sink this test reads.
 */
const sink = vi.hoisted(() => ({ out: '' }));
vi.mock('@magick-agency/observability', async () => {
  const real = await vi.importActual<typeof import('@magick-agency/observability/logger')>('@magick-agency/observability/logger');
  const stream = new Writable({ write(chunk, _enc, done) { sink.out += chunk.toString(); done(); } });
  const base = pino({ serializers: real.LOGGER_SERIALIZERS, redact: { paths: real.REDACT_PATHS, censor: real.logCensor } }, stream);
  return { createChildLogger: (bindings: Record<string, unknown>) => base.child(bindings) };
});

import { DialLocks } from '../../../src/agency/dial-lock.js';

const DIGITS = '919820041772';
const SCOPE = { tenantId: 't-1', accountId: 'a-1', phone: '+91 98200 41772' };
const TIMING = { ttlMs: 1_000, renewMs: 300, maxHoldMs: 5_000 };

/** An error as ioredis rejects a command with: the command, its args (the key) included. */
function redisError(message: string, args: unknown[]): Error {
  return Object.assign(new Error(message), { command: { name: 'eval', args } });
}

beforeEach(() => { vi.useFakeTimers(); sink.out = ''; });
afterEach(() => { vi.useRealTimers(); });

describe('the dial lock logs no phone digits', () => {
  it('a failed renewal names the holder and the account, not the key', async () => {
    const key = `p:agency:dial-lock:t-1:a-1:${DIGITS}`;
    const redis = {
      set: vi.fn().mockResolvedValue('OK'),
      get: vi.fn(),
      eval: vi.fn().mockRejectedValue(redisError('Connection is closed.', ['script', 1, key, 'attempt:a1:uuid', '1000'])),
    };
    const locks = new DialLocks(redis as never, 'p:', TIMING);
    const taken = await locks.acquire(SCOPE, 'attempt:a1');
    expect(taken.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(TIMING.renewMs + 10);

    expect(sink.out).toContain('Dial lock renewal failed');
    expect(sink.out).toContain('attempt:a1');
    expect(sink.out).toContain('Connection is closed.');
    expect(sink.out).not.toContain(DIGITS);
    if (taken.ok) await taken.handle.release();
  });

  it('a failed release and a failed SET say nothing of the number either', async () => {
    const key = `p:agency:dial-lock:t-1:a-1:${DIGITS}`;
    const redis = {
      set: vi.fn()
        .mockResolvedValueOnce('OK')
        .mockRejectedValueOnce(Object.assign(new Error('READONLY'), { command: { name: 'set', args: [key, 'manual:s2:uuid', 'PX', 1000, 'NX'] } })),
      get: vi.fn(),
      eval: vi.fn().mockRejectedValue(redisError('Connection is closed.', ['script', 1, key, 'attempt:a1:uuid'])),
    };
    const locks = new DialLocks(redis as never, 'p:', TIMING);
    const taken = await locks.acquire(SCOPE, 'attempt:a1');
    if (taken.ok) await taken.handle.release();
    expect((await locks.acquire(SCOPE, 'manual:s2')).ok).toBe(true);

    expect(sink.out).toContain('Dial lock not released');
    expect(sink.out).toContain('Dial lock could not be taken');
    expect(sink.out).toContain('manual:s2');
    expect(sink.out).not.toContain(DIGITS);
  });

  it('the longest-hold warning names the holder, not the key', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    expect((await locks.acquire(SCOPE, 'manual:s9')).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(TIMING.maxHoldMs + TIMING.renewMs);

    expect(sink.out).toContain('Dial lock held past its longest hold');
    expect(sink.out).toContain('manual:s9');
    expect(sink.out).not.toContain(DIGITS);
  });
});
