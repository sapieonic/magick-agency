/**
 * Per-account lockout for the super-admin sign-in (docs/security.md SEC45).
 *
 * Failures are counted per email address (normalised, then hashed, so no address sits in Redis),
 * whether or not an admin has that address: an unknown address locks exactly as a known one does,
 * so the lockout says nothing about which addresses exist. A failed password, a failed code and a
 * failed recovery code all count. {@link LOCKOUT_THRESHOLD} failures lock the address for
 * {@link LOCKOUT_WINDOW_MS}; the window slides with each failure until the lock, and attempts
 * while locked are refused without counting, so the lock ends 15 minutes after the tenth failure.
 * Only a full sign-in (both steps) clears the count: a right password followed by wrong codes keeps
 * counting.
 *
 * Fail closed (SEC45): any store error or a store slower than {@link GUARD_TIMEOUT_MS} throws
 * `LoginGuardUnavailableError`, and the routes answer 503 rather than sign anyone in unguarded.
 * The per-IP limit (5 a minute on the password step) still runs in front of this.
 *
 * In a real process the store is Redis (`redisLoginGuardStore`, wired by the platform plugin); the
 * routing-only app the route-table tests build, and route tests without a context, use the
 * bounded in-process store.
 */
import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

export const LOCKOUT_THRESHOLD = 10;
export const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const GUARD_TIMEOUT_MS = 2_000;

export class LoginGuardUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Super-admin sign-in guard unavailable', { cause });
    this.name = 'LoginGuardUnavailableError';
  }
}

export interface LoginGuardStore {
  /** The failures counted for a key and the ms until they lapse (0 when none). */
  read(key: string): Promise<{ count: number; ttlMs: number }>;
  /** Counts one failure, (re)starting the window; returns the new count. */
  increment(key: string, windowMs: number): Promise<number>;
  clear(key: string): Promise<void>;
}

export function redisLoginGuardStore(redis: Redis, keyPrefix: string): LoginGuardStore {
  const k = (key: string) => `${keyPrefix}sa:login:fail:${key}`;
  return {
    async read(key) {
      const res = await redis.multi().get(k(key)).pttl(k(key)).exec();
      if (!res) throw new Error('transaction aborted');
      for (const [err] of res) if (err) throw err;
      const count = res[0]![1] as string | null;
      const ttl = Number(res[1]![1]);
      return { count: count === null ? 0 : Number(count), ttlMs: ttl > 0 ? ttl : 0 };
    },
    async increment(key, windowMs) {
      const res = await redis.multi().incr(k(key)).pexpire(k(key), windowMs).exec();
      if (!res) throw new Error('transaction aborted');
      for (const [err] of res) if (err) throw err;
      return res[0]![1] as number;
    },
    async clear(key) {
      await redis.del(k(key));
    },
  };
}

/** In-process store, bounded; for an app without Redis (tests, the routing-only app). */
export function memoryLoginGuardStore(now: () => number = Date.now, maxKeys = 10_000): LoginGuardStore {
  const map = new Map<string, { count: number; expiresAt: number }>();
  const live = (key: string) => {
    const e = map.get(key);
    if (e && e.expiresAt <= now()) { map.delete(key); return undefined; }
    return e;
  };
  return {
    async read(key) {
      const e = live(key);
      return e ? { count: e.count, ttlMs: e.expiresAt - now() } : { count: 0, ttlMs: 0 };
    },
    async increment(key, windowMs) {
      const e = live(key);
      const count = (e?.count ?? 0) + 1;
      if (!e && map.size >= maxKeys) map.delete(map.keys().next().value!);
      map.set(key, { count, expiresAt: now() + windowMs });
      return count;
    },
    async clear(key) {
      map.delete(key);
    },
  };
}

/** The key for an address: the SHA-256 of the trimmed, lower-cased address. */
export function lockoutKey(email: string): string {
  return crypto.createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class SuperAdminLoginGuard {
  constructor(private readonly store: LoginGuardStore, private readonly timeoutMs = GUARD_TIMEOUT_MS) {}

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await withTimeout(fn(), this.timeoutMs);
    } catch (err) {
      throw new LoginGuardUnavailableError(err);
    }
  }

  /** Whether the address is locked, and for how many seconds more. */
  async check(email: string): Promise<{ locked: false } | { locked: true; retryAfterSeconds: number }> {
    const { count, ttlMs } = await this.run(() => this.store.read(lockoutKey(email)));
    if (count < LOCKOUT_THRESHOLD) return { locked: false };
    return { locked: true, retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) };
  }

  /** Counts a failure; returns the new count. */
  async fail(email: string): Promise<number> {
    return this.run(() => this.store.increment(lockoutKey(email), LOCKOUT_WINDOW_MS));
  }

  /** A full sign-in: the count goes. */
  async succeed(email: string): Promise<void> {
    await this.run(() => this.store.clear(lockoutKey(email)));
  }
}
