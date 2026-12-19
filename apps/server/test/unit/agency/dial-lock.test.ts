/**
 * `DialLocks` (SEC7–SEC9, docs/security.md §1.1): one number, one dial at a time per account.
 * The in-process lock (`redis: null`) under fake timers, and the Redis path's fail-open on an
 * error (SEC8) through a stub client. Contention on a real Redis is
 * `test/integration/agency/dial-lock.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIAL_LOCK_RENEW_MS, DIAL_LOCK_TTL_MS, DialLocks, dialLockDigits } from '../../../src/agency/dial-lock.js';
import { AGENT_LEASE_MS } from '../../../src/agency/agent-state-machine.js';

const SCOPE = { tenantId: 't-1', accountId: 'a-1', phone: '+919820041772' };
const TIMING = { ttlMs: 1_000, renewMs: 300, maxHoldMs: 5_000 };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('DialLocks, in this process', () => {
  it('a second dial to the number is refused until the first lets it go', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    const first = await locks.acquire(SCOPE, 'attempt:a1');
    expect(first.ok).toBe(true);
    expect(await locks.acquire(SCOPE, 'manual:s2')).toEqual({ ok: false, heldBy: 'attempt:a1' });
    if (first.ok) await first.handle.release();
    expect((await locks.acquire(SCOPE, 'manual:s2')).ok).toBe(true);
  });

  it('compares numbers by their digits, and keeps accounts apart', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    expect((await locks.acquire(SCOPE, 'attempt:a1')).ok).toBe(true);
    expect((await locks.acquire({ ...SCOPE, phone: '+91 98200 41772' }, 'manual:s2')).ok).toBe(false);
    // Another account of the organisation is another business (SEC7's key is per account).
    expect((await locks.acquire({ ...SCOPE, accountId: 'a-2' }, 'manual:s2')).ok).toBe(true);
    expect((await locks.acquire({ ...SCOPE, phone: '+919820041773' }, 'manual:s2')).ok).toBe(true);
    expect(dialLockDigits('+91 (98200) 41-772')).toBe('919820041772');
  });

  it('a number with no digits takes no lock', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    expect((await locks.acquire({ ...SCOPE, phone: 'anonymous' }, 'attempt:a1')).ok).toBe(true);
    expect((await locks.acquire({ ...SCOPE, phone: 'anonymous' }, 'attempt:a2')).ok).toBe(true);
  });

  it('is renewed while held, so a long call keeps its number', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    expect((await locks.acquire(SCOPE, 'attempt:a1')).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(TIMING.ttlMs * 3);
    expect((await locks.acquire(SCOPE, 'manual:s2')).ok).toBe(false);
  });

  it('lapses once its holder stops renewing (the longest hold), freeing the number', async () => {
    const locks = new DialLocks(null, 'p:', TIMING);
    expect((await locks.acquire(SCOPE, 'attempt:a1')).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(TIMING.maxHoldMs + TIMING.ttlMs + TIMING.renewMs);
    expect((await locks.acquire(SCOPE, 'manual:s2')).ok).toBe(true);
  });

  it('a release is idempotent, and a stale holder cannot free a lock someone else took since', async () => {
    const locks = new DialLocks(null, 'p:', { ttlMs: 1_000, renewMs: 10_000, maxHoldMs: 5_000 });
    const first = await locks.acquire(SCOPE, 'attempt:a1');
    // No renewal before the TTL: the lock lapses under its holder, and another dial takes it.
    await vi.advanceTimersByTimeAsync(1_001);
    const second = await locks.acquire(SCOPE, 'manual:s2');
    expect(second.ok).toBe(true);
    if (first.ok) { await first.handle.release(); await first.handle.release(); }
    expect(await locks.acquire(SCOPE, 'attempt:a3')).toEqual({ ok: false, heldBy: 'manual:s2' });
  });

  it('keeps the default TTL short, so a holder that died frees the number within an agent lease', () => {
    expect(DIAL_LOCK_TTL_MS).toBeLessThanOrEqual(Math.max(...Object.values(AGENT_LEASE_MS)));
    expect(DIAL_LOCK_RENEW_MS * 3).toBeLessThanOrEqual(DIAL_LOCK_TTL_MS);
  });
});

describe('DialLocks over Redis: an error lets the dial go (SEC8)', () => {
  it('a failed SET answers ok with nothing held, and its release sends nothing', async () => {
    const redis = {
      set: vi.fn().mockRejectedValue(new Error('READONLY')),
      get: vi.fn(),
      eval: vi.fn(),
    };
    const locks = new DialLocks(redis as never, 'p:', TIMING);
    const res = await locks.acquire(SCOPE, 'attempt:a1');
    expect(res.ok).toBe(true);
    if (res.ok) await res.handle.release();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('a lock held elsewhere is refused, naming its holder; one taken is set NX with its TTL', async () => {
    const redis = {
      set: vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null),
      get: vi.fn().mockResolvedValue('attempt:a1:uuid'),
      eval: vi.fn().mockResolvedValue(1),
    };
    const locks = new DialLocks(redis as never, 'p:', TIMING);
    const first = await locks.acquire(SCOPE, 'attempt:a1');
    expect(redis.set).toHaveBeenCalledWith('p:agency:dial-lock:t-1:a-1:919820041772', expect.stringMatching(/^attempt:a1:/), 'PX', TIMING.ttlMs, 'NX');
    expect(await locks.acquire(SCOPE, 'manual:s2')).toEqual({ ok: false, heldBy: 'attempt:a1' });
    if (first.ok) await first.handle.release();
    // Compare-and-delete, by the token it set.
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('DEL'), 1, 'p:agency:dial-lock:t-1:a-1:919820041772', redis.set.mock.calls[0]![1]);
  });
});
