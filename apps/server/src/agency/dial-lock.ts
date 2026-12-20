import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'agency-dial-lock' });

/**
 * ─── ONE NUMBER, ONE DIAL AT A TIME (SEC7–SEC9, docs/security.md §1.1) ──────────────
 *
 * Before a call to a customer is placed, the dialler takes a short lock on that customer's
 * number within the account: Redis `SET key holder NX PX ttl`. A second dial to the same number
 * in the same account, from anywhere (pacing, an agent's own dial, a wrap-up redial, a pooled
 * dial, the soft phone), finds the lock held and is not placed. The holder releases it when its
 * call ends; while the call lives the holder renews it, and a holder that dies (a crash, a lost
 * process) leaves it to lapse within {@link DIAL_LOCK_TTL_MS}.
 *
 * ── Why a lock and not the busy probe ────────────────────────────────────────────────
 *
 * The roster's busy probe (`numberLiveSql`, MC4) is a READ inside each claim, and it sees roster
 * contacts only: two claims in the same few milliseconds (a pacing tick and a soft-phone claim)
 * can each miss the other's uncommitted write, and an untagged soft-phone call claims no contact
 * at all, so pacing could ring the customer the agent is already talking to, and two agents could
 * ring one number by hand (finding F30). The lock is taken where each call is PLACED, by every
 * path, on the number itself, so it closes both. The probes stay: they keep pacing from
 * claiming a busy contact at all, which is cheaper than claiming and then backing off.
 *
 * ── The key ──────────────────────────────────────────────────────────────────────────
 *
 * `<prefix>agency:dial-lock:<tenant>:<account>:<digits>`: the number's digits, as the busy probe
 * compares numbers (`+91 98200 41772` and `+919820041772` are one customer). Per account, not per
 * tenant: two accounts of one organisation are separate businesses, each with its own roster and
 * Do Not Call list (SEC5), and the busy probe is per account too.
 *
 * ── A Redis error lets the dial go (fail OPEN, SEC8) ─────────────────────────────────
 *
 * A double dial is a nuisance to one customer; refusing every dial while Redis misbehaves stops the
 * whole floor. And the dial itself already needs Redis (the agent's lease, the soft phone's session
 * claim, both fail CLOSED), so an outage stops dials there; what reaches this lock on an error is a
 * slow or dropped reply, where the busy probes still stand behind it. So an error is logged and
 * the dial goes ahead unlocked. Compare the Do Not Call check, which fails closed: calling someone
 * who asked not to be called is a breach, ringing someone twice is not.
 *
 * Without Redis (a unit harness, `redis: null`) the lock is kept in this process, which is the
 * whole deployment on a single replica.
 */

/**
 * How long a lock lives unrenewed. Short, so a holder that died frees the number soon; renewed
 * every {@link DIAL_LOCK_RENEW_MS} while the call lives. A liveness window, as the agent's idle
 * lease is, and no longer than it (45 s): every Redis TTL under `src/agency` stays within the
 * agent lease's ceiling (the T-L4c guard in `test/integration/agency/chaos/lease-renewer-killed.test.ts`,
 * which names this one by file).
 */
export const DIAL_LOCK_TTL_MS = 45_000;
/** A third of the TTL: two renewals can fail before the lock lapses under a live call. */
export const DIAL_LOCK_RENEW_MS = 15_000;
/**
 * The longest a holder keeps renewing. A call this long is far past any real conversation; the
 * cap bounds what a holder that never hears its call end (a lost `ended` event) can block.
 */
export const DIAL_LOCK_MAX_HOLD_MS = 4 * 60 * 60_000;

/** Who holds the lock, as its value: kind and id, for the log line of the dial it refused. */
export type DialLockHolder = `attempt:${string}` | `manual:${string}`;

export interface DialLockScope {
  tenantId: string;
  accountId: string;
  /** The number dialled; compared by its digits. */
  phone: string;
}

/** A lock this dial holds. `release` is idempotent and never rejects. */
export interface DialLockHandle {
  release(): Promise<void>;
}

export type DialLockResult =
  | { ok: true; handle: DialLockHandle }
  /** Another dial holds the number: do not place this one. */
  | { ok: false; heldBy: string | null };

/**
 * A Redis error as a log line may carry it: its kind and message only. ioredis puts the failed
 * command on its errors (`command: { name, args }`), and every command here has the key, which
 * ends in the customer's number, among its args; the logger's serializer would write them out.
 */
function lockErrorForLog(err: unknown): { type: string; message: string } {
  return err instanceof Error
    ? { type: err.name, message: err.message }
    : { type: typeof err, message: String(err) };
}

/** Delete the key only while it still holds this token (a lapsed lock may be someone else's now). */
const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;
/** Extend the key only while it still holds this token. */
const RENEW_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`;

/** A number's digits, as the busy probe compares them (`CONTACT_PHONE_DIGITS_SQL`). */
export function dialLockDigits(phone: string): string {
  return phone.replace(/[^0-9]/g, '');
}

const NO_OP_HANDLE: DialLockHandle = { release: async () => undefined };

export class DialLocks {
  /** `redis: null` only: key → token and expiry, this process's own locks. */
  private readonly local = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
    private readonly timing: { ttlMs: number; renewMs: number; maxHoldMs: number } = {
      ttlMs: DIAL_LOCK_TTL_MS, renewMs: DIAL_LOCK_RENEW_MS, maxHoldMs: DIAL_LOCK_MAX_HOLD_MS,
    },
  ) {}

  key(scope: DialLockScope): string {
    return `${this.keyPrefix}agency:dial-lock:${scope.tenantId}:${scope.accountId}:${dialLockDigits(scope.phone)}`;
  }

  /**
   * Take the number for this dial. `ok: false` only when another holder has it. A number with no
   * digits takes no lock (`ok: true`, nothing held): there is nothing to compare it by, and the
   * carrier will refuse it anyway. A Redis error is `ok: true` with nothing held (SEC8).
   */
  async acquire(scope: DialLockScope, holder: DialLockHolder): Promise<DialLockResult> {
    if (dialLockDigits(scope.phone) === '') return { ok: true, handle: NO_OP_HANDLE };
    const key = this.key(scope);
    const token = `${holder}:${crypto.randomUUID()}`;
    if (!this.redis) return this.acquireLocal(key, token, logFieldsOf(scope, holder));
    let set: string | null;
    try {
      set = await this.redis.set(key, token, 'PX', this.timing.ttlMs, 'NX');
    } catch (err) {
      log.warn(
        { err: lockErrorForLog(err), ...logFieldsOf(scope, holder) },
        'Dial lock could not be taken (Redis error) — dialling without it (SEC8)',
      );
      return { ok: true, handle: NO_OP_HANDLE };
    }
    if (set !== 'OK') {
      const heldBy = await this.redis.get(key).catch(() => null);
      return { ok: false, heldBy: holderOf(heldBy) };
    }
    return { ok: true, handle: this.renewing(key, token, logFieldsOf(scope, holder)) };
  }

  private acquireLocal(key: string, token: string, who: LockLogFields): DialLockResult {
    const now = Date.now();
    const held = this.local.get(key);
    if (held && held.expiresAt > now) return { ok: false, heldBy: holderOf(held.token) };
    this.local.set(key, { token, expiresAt: now + this.timing.ttlMs });
    return { ok: true, handle: this.renewing(key, token, who) };
  }

  /**
   * The handle of a lock just taken: renews it until released or {@link DIAL_LOCK_MAX_HOLD_MS}.
   * `who` names the lock in its log lines; the key never does (it ends in the customer's number).
   */
  private renewing(key: string, token: string, who: LockLogFields): DialLockHandle {
    const startedAt = Date.now();
    let released = false;
    const stop = () => clearInterval(timer);
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= this.timing.maxHoldMs) {
        log.warn(who, 'Dial lock held past its longest hold — no longer renewed; it lapses');
        stop();
        return;
      }
      void this.renew(key, token, who).then((kept) => {
        if (!kept) stop();
      });
    }, this.timing.renewMs);
    // Never hold the event loop open for a renewer.
    timer.unref?.();
    return {
      release: async () => {
        if (released) return;
        released = true;
        stop();
        await this.releaseKey(key, token, who);
      },
    };
  }

  /** False once the lock is gone or someone else's: stop renewing. A Redis error keeps trying. */
  private async renew(key: string, token: string, who: LockLogFields): Promise<boolean> {
    if (!this.redis) {
      const held = this.local.get(key);
      if (!held || held.token !== token) return false;
      held.expiresAt = Date.now() + this.timing.ttlMs;
      return true;
    }
    try {
      return Number(await this.redis.eval(RENEW_LUA, 1, key, token, String(this.timing.ttlMs))) === 1;
    } catch (err) {
      log.warn({ err: lockErrorForLog(err), ...who }, 'Dial lock renewal failed — retrying at the next interval');
      return true;
    }
  }

  private async releaseKey(key: string, token: string, who: LockLogFields): Promise<void> {
    if (!this.redis) {
      if (this.local.get(key)?.token === token) this.local.delete(key);
      return;
    }
    try {
      await this.redis.eval(RELEASE_LUA, 1, key, token);
    } catch (err) {
      // The lock lapses by its TTL: the number is free again within DIAL_LOCK_TTL_MS.
      log.warn({ err: lockErrorForLog(err), ...who }, 'Dial lock not released (Redis error) — it lapses with its TTL');
    }
  }
}

/**
 * What a lock's log lines say about it: the account and the holder (`attempt:<id>`,
 * `manual:<session>`), which find the call. Never the key or the number: the key ends in the
 * customer's digits, and the logger masks contact fields by name, not a key that holds one.
 */
interface LockLogFields { tenantId: string; accountId: string; holder: DialLockHolder }

function logFieldsOf(scope: DialLockScope, holder: DialLockHolder): LockLogFields {
  return { tenantId: scope.tenantId, accountId: scope.accountId, holder };
}

/** `attempt:<id>` or `manual:<id>` from a stored token (`<holder>:<uuid>`), for a log line. */
function holderOf(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split(':');
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : null;
}
