import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'agency-trunk-trouble-breaker' });

/**
 * When a campaign on a carrier whose trunks are set up one by one is paused
 * (`carrierTrunkFaultsPause`, docs/gossip.md §5). The refusal breaker (`carrier-refusal-breaker.ts`,
 * PL11) counts refused dials; here the count is of PEOPLE, so one contact that keeps failing never
 * pauses the campaign for the others. Two rows, each ended only by a call that shows the trunk works:
 *
 *  - `fault`: the trunk, the edge or our own set-up could not dial them, or the dial had no clear
 *    answer. {@link TRUNK_FAULT_THRESHOLD} pause the campaign.
 *  - `refused`: the trunk refused the call or the number. That can be the number's own, so it takes
 *    {@link TRUNK_REFUSED_THRESHOLD}; and it says nothing of the trunk, so it neither counts in the
 *    other row nor ends it.
 *
 * A Redis set of contact ids per campaign and row, shared by every process that dials it, with a
 * TTL; while Redis errors, the ids seen by this process. A pause clears both rows.
 */
export type TrunkTrouble = 'fault' | 'refused';

export const TRUNK_FAULT_THRESHOLD = 5;
export const TRUNK_REFUSED_THRESHOLD = 10;
export const TRUNK_TROUBLE_TTL_SECONDS = 15 * 60;

const THRESHOLDS: Readonly<Record<TrunkTrouble, number>> = { fault: TRUNK_FAULT_THRESHOLD, refused: TRUNK_REFUSED_THRESHOLD };
const TROUBLES = Object.keys(THRESHOLDS) as TrunkTrouble[];

export class TrunkTroubleBreaker {
  /** Key → the contacts seen while Redis errors. */
  private readonly local = new Map<string, { contacts: Set<string>; expiresAt: number }>();

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
    private readonly now: () => number = Date.now,
  ) {}

  private key(campaignId: string, trouble: TrunkTrouble): string {
    return `${this.keyPrefix}agency:trunk-${trouble}:${campaignId}`;
  }

  /** Count the contact in the row. True when it is the one too many: the caller pauses the campaign. Never throws. */
  async note(campaignId: string, contactId: string, trouble: TrunkTrouble): Promise<boolean> {
    const key = this.key(campaignId, trouble);
    let count: number;
    try {
      if (!this.redis) throw new Error('no Redis');
      const result = await this.redis.multi().sadd(key, contactId).scard(key).expire(key, TRUNK_TROUBLE_TTL_SECONDS).exec();
      const size = result?.[1];
      if (!size || size[0] || typeof size[1] !== 'number') throw size?.[0] ?? new Error('SCARD answered nothing');
      count = size[1];
    } catch (err) {
      if (this.redis) log.warn({ err, campaignId, trouble }, 'Trunk trouble not written to Redis, counting in this process');
      count = this.noteLocally(key, contactId);
    }
    if (count < THRESHOLDS[trouble]) return false;
    await this.noteWorked(campaignId);
    return true;
  }

  /** A call showed the trunk works: both rows start again. Never throws. */
  async noteWorked(campaignId: string): Promise<void> {
    const keys = TROUBLES.map((trouble) => this.key(campaignId, trouble));
    for (const key of keys) this.local.delete(key);
    try {
      await this.redis?.del(...keys);
    } catch (err) {
      log.warn({ err, campaignId }, 'Trunk trouble not cleared in Redis, it lapses with its TTL');
    }
  }

  private noteLocally(key: string, contactId: string): number {
    const now = this.now();
    const current = this.local.get(key);
    const contacts = current && current.expiresAt > now ? current.contacts : new Set<string>();
    contacts.add(contactId);
    this.local.set(key, { contacts, expiresAt: now + TRUNK_TROUBLE_TTL_SECONDS * 1000 });
    return contacts.size;
  }
}
