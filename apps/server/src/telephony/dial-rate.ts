// The per-account calls-per-second gate in front of a carrier's create-call, for every carrier
// that has one (Plivo, and Twilio: docs/twilio.md). A carrier account admits only a few new
// calls a second, counted across everything that dials on it, so the gate is keyed by the
// carrier and the account ({@link dialRateKey}) and, in production, counted in Redis: the
// primary and every media worker dial, and one account's dials may come from any of them.
//
// A sliding window per key: a dial is admitted only while fewer than `perSecond` dials were
// admitted in the last 1000 ms, so no 1000 ms span ever holds more than `perSecond`
// admissions (a fixed per-second window let twice that through across a second boundary).
// The window is a log of admission times. A refused dial is told when the slot it needs
// frees (the admission that must age out, plus 1000 ms) and sleeps exactly that long, up to
// a bounded wait ({@link acquireDialSlot}). A dial that gets no slot in time is refused before
// anything reaches the carrier (`CarrierRateLimitedError`, `local_gate`).
//
// The limiter is process-wide and set at voice bootstrap ({@link setDialRateLimiter},
// `bootstrap/voice.ts`); until then, and in unit tests, an in-memory one counts per process.
// Plivo reaches this through `plivo/plivo-dial-rate.ts`, whose Redis key is unchanged
// (`plivo:dial_rate:<auth_id>`, the key {@link dialRateKey}`('plivo', auth_id)` maps to).
import { createHash, randomBytes } from 'node:crypto';
import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'dial-rate' });

const WINDOW_MS = 1000;

export type DialSlot = { admitted: true } | { admitted: false; retryAfterMs: number };

export interface DialRateLimiter {
  /**
   * Take a slot for `key` if fewer than `perSecond` were taken in the last 1000 ms. `key` is
   * {@link dialRateKey}`(carrier, account)` for the process-wide limiter. `perSecond` is a whole
   * number of at least 1 ({@link acquireDialSlot} clamps it). A refusal's `retryAfterMs` is at
   * least 1: the admission it waits on is still in the window, so it frees strictly later.
   */
  tryAcquire(key: string, perSecond: number): Promise<DialSlot>;
}

/**
 * The gate's key for one carrier account: `<carrier>:<account ref>` (the account ref is the
 * carrier's own public id, e.g. Plivo's auth_id, Twilio's Account SID). In Redis it is
 * `<prefix><carrier>:dial_rate:<account ref>` ({@link RedisDialRateLimiter}).
 */
export function dialRateKey(carrier: string, accountRef: string): string {
  return `${carrier}:${accountRef}`;
}

/** The Redis key for a gate key: `<carrier>:dial_rate:<account>`, split at the first `:`. */
function redisKeyFor(keyPrefix: string, key: string): string {
  const at = key.indexOf(':');
  if (at <= 0) return `${keyPrefix}dial_rate:${key}`;
  return `${keyPrefix}${key.slice(0, at)}:dial_rate:${key.slice(at + 1)}`;
}

/** Drop the admissions that have left the window: those at or before `t - WINDOW_MS`. */
function trim(admissions: number[], t: number): number[] {
  let i = 0;
  while (i < admissions.length && admissions[i]! <= t - WINDOW_MS) i++;
  return i === 0 ? admissions : admissions.slice(i);
}

/** Counts per process. Tests, and the fallback while Redis errors. Same rule as the Redis script. */
export class InMemoryDialRateLimiter implements DialRateLimiter {
  /** Per key, its admission times in the window, ascending. */
  private readonly logs = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  async tryAcquire(key: string, perSecond: number): Promise<DialSlot> {
    const t = this.now();
    if (this.logs.size > 1000) this.prune(t);
    const admissions = trim(this.logs.get(key) ?? [], t);
    this.logs.set(key, admissions);
    if (admissions.length < perSecond) {
      admissions.push(t);
      return { admitted: true };
    }
    // The slot frees when the admission `perSecond` places back from the newest ages out.
    const frees = admissions[admissions.length - perSecond]! + WINDOW_MS;
    return { admitted: false, retryAfterMs: Math.ceil(frees - t) };
  }

  /** Keys with nothing left in the window leave nothing behind. */
  private prune(t: number): void {
    for (const [k, v] of this.logs) if (trim(v, t).length === 0) this.logs.delete(k);
  }
}

/**
 * One atomic step over the key's ZSET of admission times (score = ms): drop what has left
 * the window; admit and record when fewer than the limit remain (the key then expires one
 * window after this newest admission, so an idle account leaves nothing behind); otherwise
 * return when the needed slot frees. The in-memory limiter's rule.
 *
 * KEYS[1] the account's log; ARGV: now (ms), limit, window (ms), a unique member.
 * Returns {1, 0} admitted, or {0, retryAfterMs}. Sent by its SHA1 (`EVALSHA`), and in full
 * only when Redis does not hold it yet (`NOSCRIPT`).
 */
const ACQUIRE_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local n = redis.call('ZCARD', key)
if n < limit then
  redis.call('ZADD', key, now, ARGV[4])
  redis.call('PEXPIRE', key, window)
  return {1, 0}
end
local at = redis.call('ZRANGE', key, n - limit, n - limit, 'WITHSCORES')
return {0, math.ceil(tonumber(at[2]) + window - now)}
`;
const ACQUIRE_SCRIPT_SHA = createHash('sha1').update(ACQUIRE_SCRIPT).digest('hex');

/** Whether a Redis error says the server does not hold the script `EVALSHA` named. */
function isNoScript(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('NOSCRIPT');
}

/**
 * Counts in Redis, so every process dialling on one account shares the window. Admission
 * times are each process's own clock: every process that dials (the primary and its media
 * workers) runs on this one host, a single replica, so they read one clock. A Redis error
 * falls back to the in-memory log (per process, the same sliding window) rather than
 * refusing the dial: Redis down must not stop dialling, and the concurrency guards
 * already degrade the same way.
 *
 * Each dial sends the script's SHA1 (`EVALSHA`), and the script itself only when Redis
 * answers `NOSCRIPT` (its first use, or after a restart or `SCRIPT FLUSH`). A client with
 * no `evalsha` sends the script every time.
 */
export class RedisDialRateLimiter implements DialRateLimiter {
  private readonly fallback: InMemoryDialRateLimiter;
  /** With `seq`, makes each admission its own ZSET member, even two in one millisecond. */
  private readonly instance = randomBytes(6).toString('hex');
  private seq = 0;

  constructor(
    private readonly redis: Pick<Redis, 'eval'> & Partial<Pick<Redis, 'evalsha'>>,
    private readonly keyPrefix: string,
    private readonly now: () => number = Date.now,
  ) {
    this.fallback = new InMemoryDialRateLimiter(now);
  }

  async tryAcquire(key: string, perSecond: number): Promise<DialSlot> {
    const t = this.now();
    const redisKey = redisKeyFor(this.keyPrefix, key);
    const member = `${t}:${this.instance}:${this.seq++}`;
    try {
      const res = await this.runScript(redisKey, t, perSecond, member);
      if (!Array.isArray(res) || typeof res[0] !== 'number' || typeof res[1] !== 'number') {
        throw new Error('unexpected dial-rate script reply');
      }
      if (res[0] === 1) return { admitted: true };
      return { admitted: false, retryAfterMs: res[1] };
    } catch (err) {
      const at = key.indexOf(':');
      log.warn({ err, carrier: at > 0 ? key.slice(0, at) : undefined }, 'Dial-rate count in Redis failed; counting in this process');
      return this.fallback.tryAcquire(key, perSecond);
    }
  }

  private async runScript(key: string, t: number, limit: number, member: string): Promise<unknown> {
    if (this.redis.evalsha) {
      try {
        return await this.redis.evalsha(ACQUIRE_SCRIPT_SHA, 1, key, t, limit, WINDOW_MS, member);
      } catch (err) {
        if (!isNoScript(err)) throw err;
      }
    }
    return this.redis.eval(ACQUIRE_SCRIPT, 1, key, t, limit, WINDOW_MS, member);
  }
}

let limiter: DialRateLimiter = new InMemoryDialRateLimiter();

/** Install the process-wide limiter (voice bootstrap). Null restores the in-memory one. */
export function setDialRateLimiter(next: DialRateLimiter | null): void {
  limiter = next ?? new InMemoryDialRateLimiter();
}

/** The process-wide limiter, keyed by {@link dialRateKey}. */
export function getDialRateLimiter(): DialRateLimiter {
  return limiter;
}

export interface AcquireOptions {
  perSecond: number;
  /** The longest a dial waits for a slot before it is refused. */
  maxWaitMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for a dial slot on `key`. Each refusal says when the needed slot frees and the dial
 * sleeps exactly that long, no blind polling (another dial may take the slot first; it then
 * waits for the next). Resolves `{ admitted: true }`, or `{ admitted: false, waitedMs }` when
 * the slot would free after `maxWaitMs`.
 */
export async function acquireDialSlot(
  rate: DialRateLimiter,
  key: string,
  opts: AcquireOptions,
): Promise<{ admitted: true; waitedMs: number } | { admitted: false; waitedMs: number }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  // The one clamp of the limit: a whole number of dials, at least one.
  const perSecond = Math.max(1, Math.floor(opts.perSecond));
  const started = now();
  for (;;) {
    const slot = await rate.tryAcquire(key, perSecond);
    const waited = now() - started;
    if (slot.admitted) return { admitted: true, waitedMs: waited };
    // The one floor of the wait, at least 1 ms whatever a limiter answers: a timer that
    // fires a little early retries once more, never spins.
    const wait = Math.max(1, slot.retryAfterMs);
    if (waited + wait > opts.maxWaitMs) return { admitted: false, waitedMs: waited };
    await sleep(wait);
  }
}
