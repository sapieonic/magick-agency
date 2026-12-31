import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'agency-trunk-trouble-breaker' });

/**
 * When a campaign on a carrier whose trunks are set up one by one is paused
 * (`carrierTrunkFaultsPause`, docs/gossip.md §5). The refusal breaker (`carrier-refusal-breaker.ts`,
 * PL11) counts refused dials in a row; here three rows are kept per campaign, and each trips on so
 * many PEOPLE, or, for a list too short for that, on so many dials in all ({@link TRUNK_TROUBLE_LIMITS}):
 *
 *  - `fault`: the trunk, the edge or our own set-up could not dial them, or the dial had no clear
 *    answer.
 *  - `refused`: the trunk refused the call or the number, or the call failed and nothing says whose
 *    fault it was. That can be the number's own, so it takes more.
 *  - `busy`: the trunk said it is full. That passes by itself, so it takes the most.
 *
 * No row counts in another or ends it. A call that shows the trunk works ends all three, and so do a
 * pause and a resume.
 *
 * Two Redis sets per campaign and row, the contact ids and the attempt ids, shared by every process
 * that dials it; while Redis errors, the ids seen by this process. Their TTL only clears up after a
 * campaign nobody dials any more: it outlasts a retry rule's wait and a weekend, so that the second
 * round of a short list still finds the first.
 */
export type TrunkTrouble = 'fault' | 'refused' | 'busy';

export const TRUNK_TROUBLE_LIMITS: Readonly<Record<TrunkTrouble, { people: number; dials: number }>> = {
  fault: { people: 5, dials: 10 },
  refused: { people: 10, dials: 15 },
  busy: { people: 20, dials: 30 },
};
export const TRUNK_TROUBLE_TTL_SECONDS = 3 * 24 * 60 * 60;

const TROUBLES = Object.keys(TRUNK_TROUBLE_LIMITS) as TrunkTrouble[];

export class TrunkTroubleBreaker {
  /** Key → the ids seen while Redis errors. */
  private readonly local = new Map<string, { ids: Set<string>; expiresAt: number }>();

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** The row's two sets: its people and its dials. */
  private keys(campaignId: string, trouble: TrunkTrouble): [people: string, dials: string] {
    const row = `${this.keyPrefix}agency:trunk-${trouble}:${campaignId}`;
    return [`${row}:people`, `${row}:dials`];
  }

  /**
   * Count the dial in the row; the same one again is not one more. True when it is one too many:
   * the caller pauses the campaign. Never throws.
   */
  async note(campaignId: string, dial: { contactId: string; attemptId: string }, trouble: TrunkTrouble): Promise<boolean> {
    const [peopleKey, dialsKey] = this.keys(campaignId, trouble);
    let people: number;
    let dials: number;
    try {
      if (!this.redis) throw new Error('no Redis');
      const result = await this.redis.multi()
        .sadd(peopleKey, dial.contactId).sadd(dialsKey, dial.attemptId)
        .scard(peopleKey).scard(dialsKey)
        .expire(peopleKey, TRUNK_TROUBLE_TTL_SECONDS).expire(dialsKey, TRUNK_TROUBLE_TTL_SECONDS)
        .exec();
      [people, dials] = [sizeOf(result?.[2]), sizeOf(result?.[3])];
    } catch (err) {
      if (this.redis) log.warn({ err, campaignId, trouble }, 'Trunk trouble not written to Redis, counting in this process');
      people = this.noteLocally(peopleKey, dial.contactId);
      dials = this.noteLocally(dialsKey, dial.attemptId);
    }
    const limit = TRUNK_TROUBLE_LIMITS[trouble];
    if (people < limit.people && dials < limit.dials) return false;
    await this.clear(campaignId);
    return true;
  }

  /** A call showed the trunk works, or the campaign was resumed: every row starts again. Never throws. */
  async clear(campaignId: string): Promise<void> {
    const keys = TROUBLES.flatMap((trouble) => this.keys(campaignId, trouble));
    for (const key of keys) this.local.delete(key);
    try {
      await this.redis?.del(...keys);
    } catch (err) {
      log.warn({ err, campaignId }, 'Trunk trouble not cleared in Redis, it lapses with its TTL');
    }
  }

  private noteLocally(key: string, id: string): number {
    const now = this.now();
    const current = this.local.get(key);
    const ids = current && current.expiresAt > now ? current.ids : new Set<string>();
    ids.add(id);
    this.local.set(key, { ids, expiresAt: now + TRUNK_TROUBLE_TTL_SECONDS * 1000 });
    return ids.size;
  }
}

/** An `SCARD`'s answer in a `MULTI`; anything else throws. */
function sizeOf(reply: [Error | null, unknown] | undefined): number {
  if (!reply || reply[0] || typeof reply[1] !== 'number') throw reply?.[0] ?? new Error('SCARD answered nothing');
  return reply[1];
}
