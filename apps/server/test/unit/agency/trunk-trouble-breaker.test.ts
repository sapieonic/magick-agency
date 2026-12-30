import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', () => {
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: log, createChildLogger: () => log };
});

import { TRUNK_TROUBLE_TTL_SECONDS, TrunkTroubleBreaker, type TrunkTrouble } from '../../../src/agency/trunk-trouble-breaker.js';

/** The count while Redis is away; on Redis it is `integration/telephony/gossip-trunk-trouble.test.ts`. */
const noteAll = async (b: TrunkTroubleBreaker, trouble: TrunkTrouble, ids: string[]): Promise<boolean[]> => {
  const out: boolean[] = [];
  for (const id of ids) out.push(await b.note('camp', id, trouble));
  return out;
};
const people = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => `c${from + i}`);
const failing = { multi: () => { throw new Error('away'); }, del: async () => { throw new Error('away'); } };

describe.each([['no Redis', null], ['Redis failing', failing]])('TrunkTroubleBreaker with %s', (_what, redis) => {
  const breaker = (now?: () => number) => new TrunkTroubleBreaker(redis as never, '', now);

  it('trips on the fifth person with a fault and the tenth refused, the same person counting once', async () => {
    const b = breaker();
    expect(await noteAll(b, 'fault', ['c0', 'c0', 'c0', 'c0', 'c0', 'c0'])).not.toContain(true);
    expect(await noteAll(b, 'fault', people(4, 1))).toEqual([false, false, false, true]);
    expect((await noteAll(b, 'refused', people(10))).indexOf(true)).toBe(9);
  });

  it('the two rows are apart; a working call, or a pause, ends both', async () => {
    const b = breaker();
    await noteAll(b, 'fault', people(4));
    await noteAll(b, 'refused', people(9));
    await b.noteWorked('camp');
    expect(await noteAll(b, 'refused', people(9))).not.toContain(true);
    expect((await noteAll(b, 'fault', people(5))).at(-1)).toBe(true);
    expect(await noteAll(b, 'refused', people(1, 9))).toEqual([false]);
  });

  it('forgets an old row', async () => {
    let now = 0;
    const b = breaker(() => now);
    await noteAll(b, 'fault', people(4));
    now = TRUNK_TROUBLE_TTL_SECONDS * 1000;
    expect(await noteAll(b, 'fault', people(1, 4))).toEqual([false]);
  });
});
