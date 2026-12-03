/**
 * The calls whose recording is to be fetched from the carrier if its callback never comes
 * (docs/twilio.md TW31): a recorded call that ended with no recording URL, on a carrier whose
 * module declares `recoversMissingRecordings`. A carrier that does not retry a callback we
 * answered 5xx (or one lost on the way) would otherwise leave the call with no recording.
 *
 * A call leaves the set when its recording callback stores the URL (`handleCarrierRecording`), or
 * when the sweep has fetched it or found nothing left to fetch.
 *
 * Held in Redis as one sorted set (member: the call id, score: when it ended), so a call ended
 * in a media worker is recovered by the main process's sweep and the list outlives a restart;
 * in memory without Redis. Bounded by age: a call is due once it ended {@link
 * RECORDING_RECOVERY_MIN_AGE_MS} ago (the callback's own time to arrive) and is dropped once it
 * ended {@link RECORDING_RECOVERY_MAX_AGE_MS} ago, recovered or not. Every method is best effort
 * and never throws: a Redis failure is logged and recovers nothing.
 */
import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'webrtc-bridge-manager' });

/** How long after a call ends its recording callback has to arrive before the carrier is asked. */
export const RECORDING_RECOVERY_MIN_AGE_MS = 2 * 60_000;
/**
 * How long after a call ends its recording is still looked for: the dialer analysis waits as
 * long for a recording by default (`DIALER_ANALYSIS_RECORDING_WAIT_MINUTES`, 30).
 */
export const RECORDING_RECOVERY_MAX_AGE_MS = 30 * 60_000;
/** How many due calls one read of the queue returns: a pass reads page after page until none is left. */
export const RECORDING_RECOVERY_BATCH = 50;
/**
 * The most calls one pass looks at, so a pass always ends: well above what is due in one interval
 * (a call leaves the queue when its callback stores its URL, so only a call whose callback never
 * came, or has not come yet, is still due).
 */
export const RECORDING_RECOVERY_PASS_MAX = 2_000;
/** How often the main process sweeps (`bootstrap/voice.ts`); also the longest one pass runs. */
export const RECORDING_RECOVERY_INTERVAL_MS = 2 * 60_000;

export class RecordingRecoveryQueue {
  /** Without Redis: call id → when it ended (ms). */
  private readonly memory = new Map<string, number>();

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
  ) {}

  private get key(): string {
    return `${this.keyPrefix}webrtc:recording-recovery`;
  }

  /** Remember `callId`, ended at `endedAtMs`. */
  async add(callId: string, endedAtMs: number): Promise<void> {
    if (!this.redis) {
      this.memory.set(callId, endedAtMs);
      return;
    }
    try {
      await this.redis.zadd(this.key, endedAtMs, callId);
    } catch (err) {
      log.warn({ err, callId }, 'Could not note a call whose recording may need fetching from the carrier');
    }
  }

  /**
   * The calls due at `nowMs`, oldest first, at most `limit`, after skipping the first `offset`
   * (a pass's next page: the calls it kept are still at the front); those past the maximum age
   * are dropped first.
   */
  async due(nowMs: number, limit = RECORDING_RECOVERY_BATCH, offset = 0): Promise<string[]> {
    const oldest = nowMs - RECORDING_RECOVERY_MAX_AGE_MS;
    const newest = nowMs - RECORDING_RECOVERY_MIN_AGE_MS;
    if (!this.redis) {
      for (const [id, at] of this.memory) if (at < oldest) this.memory.delete(id);
      return [...this.memory]
        .filter(([, at]) => at <= newest)
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(offset, offset + limit)
        .map(([id]) => id);
    }
    try {
      await this.redis.zremrangebyscore(this.key, '-inf', `(${oldest}`);
      return await this.redis.zrangebyscore(this.key, oldest, newest, 'LIMIT', offset, limit);
    } catch (err) {
      log.warn({ err }, 'Could not read the calls whose recording may need fetching from the carrier');
      return [];
    }
  }

  /** Forget `callId`: recovered, or nothing left to recover. */
  async remove(callId: string): Promise<void> {
    if (!this.redis) {
      this.memory.delete(callId);
      return;
    }
    try {
      await this.redis.zrem(this.key, callId);
    } catch (err) {
      log.warn({ err, callId }, 'Could not drop a call from the recordings to fetch');
    }
  }
}
