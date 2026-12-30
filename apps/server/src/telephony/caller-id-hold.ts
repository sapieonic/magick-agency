// A caller ID its carrier cannot take a dial from for now (docs/gossip.md §5): the trunk or our own
// SIP edge is full, stopping, down or does not answer, and said for how long. The adapter holds the
// number; pacing leaves a held number out of the pool its next dials go out from, so a busy trunk
// is not asked again four times a second with one contact after another. Only for a carrier whose
// catalogue entry says so (`holdsBusyCallerIds`); nothing is written or read for any other.
//
// In Redis, because the process that dials (a media worker) is not the one that paces (the
// primary); and always in this process too, so a Redis that is away only widens it to one process.
import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'caller-id-hold' });

/** The hold when the carrier is full and does not say for how long. */
export const HOLD_DEFAULT_MS = 15_000;
/** The hold after a dial with no clear answer: whatever swallowed it would swallow the next one too. */
export const HOLD_UNKNOWN_DIAL_MS = 60_000;

export interface CallerIdHolds {
  /** Hold `callerId` for `ms` from now, or longer when it is held longer already. Never throws. */
  hold(provider: string, callerId: string, ms: number): Promise<void>;
  /** `callerIds` less the held ones, in order. Never throws. */
  withoutHeld(provider: string, callerIds: readonly string[]): Promise<string[]>;
}

const digitsOf = (callerId: string): string => callerId.replace(/\D/g, '');

/** Never shortens a hold: two dials in flight may each bring their own. */
const HOLD_SCRIPT = `
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
end
return 1
`;

export class SharedCallerIdHolds implements CallerIdHolds {
  /** `provider:digits` → when it ends. As many entries as there are held numbers of ours. */
  private readonly local = new Map<string, number>();

  constructor(
    private readonly redis: Pick<Redis, 'eval' | 'mget'> | null,
    private readonly now: () => number = Date.now,
  ) {}

  async hold(provider: string, callerId: string, ms: number): Promise<void> {
    const key = `${provider}:${digitsOf(callerId)}`;
    this.local.set(key, Math.max(this.local.get(key) ?? 0, this.now() + ms));
    try {
      await this.redis?.eval(HOLD_SCRIPT, 1, `caller_id_hold:${key}`, String(Math.ceil(ms)));
    } catch (err) {
      log.warn({ err, provider }, 'Caller-ID hold not written to Redis, holding in this process');
    }
  }

  async withoutHeld(provider: string, callerIds: readonly string[]): Promise<string[]> {
    if (callerIds.length === 0) return [];
    const keys = callerIds.map((id) => `${provider}:${digitsOf(id)}`);
    let shared: Array<string | null> = [];
    try {
      shared = await this.redis?.mget(keys.map((k) => `caller_id_hold:${k}`)) ?? [];
    } catch (err) {
      log.warn({ err, provider }, 'Caller-ID holds not read from Redis, using this process`s own');
    }
    const now = this.now();
    return callerIds.filter((_id, i) => {
      const until = this.local.get(keys[i]!);
      if (until !== undefined && until <= now) this.local.delete(keys[i]!);
      return (until === undefined || until <= now) && (shared[i] ?? null) === null;
    });
  }
}

let holds: CallerIdHolds = new SharedCallerIdHolds(null);

/** Install the process-wide holds (voice bootstrap). Null restores the in-process ones. */
export function setCallerIdHolds(next: CallerIdHolds | null): void {
  holds = next ?? new SharedCallerIdHolds(null);
}

export function getCallerIdHolds(): CallerIdHolds {
  return holds;
}
