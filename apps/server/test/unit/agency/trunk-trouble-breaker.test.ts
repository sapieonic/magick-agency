import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', () => {
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: log, createChildLogger: () => log };
});

import { TRUNK_TROUBLE_TTL_SECONDS, TrunkTroubleBreaker, type TrunkTrouble } from '../../../src/agency/trunk-trouble-breaker.js';

/** The count while Redis is away; on Redis it is `integration/telephony/gossip-trunk-trouble.test.ts`. */
let attempts = 0;
const noteAll = async (b: TrunkTroubleBreaker, trouble: TrunkTrouble, ids: string[]): Promise<boolean[]> => {
  const out: boolean[] = [];
  for (const contactId of ids) out.push(await b.note('camp', { contactId, attemptId: `a${attempts++}` }, trouble));
  return out;
};
const people = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => `c${from + i}`);
const failing = { multi: () => { throw new Error('away'); }, del: async () => { throw new Error('away'); } };

describe.each([['no Redis', null], ['Redis failing', failing]])('TrunkTroubleBreaker with %s', (_what, redis) => {
  const breaker = (now?: () => number) => new TrunkTroubleBreaker(redis as never, '', now);

  it.each([['fault', 5, 10], ['refused', 10, 15], ['busy', 20, 30]] as const)('%s: trips on person %i, or on dial %i in all', async (trouble, byPeople, byDials) => {
    expect((await noteAll(breaker(), trouble, people(40))).indexOf(true)).toBe(byPeople - 1);
    expect((await noteAll(breaker(), trouble, Array.from({ length: 40 }, (_, i) => `c${i % 3}`))).indexOf(true)).toBe(byDials - 1);
  });

  it('the same dial told twice is one', async () => {
    const b = breaker();
    for (let i = 0; i < 12; i++) expect(await b.note('camp', { contactId: 'c0', attemptId: 'once' }, 'fault')).toBe(false);
  });

  it('the rows are apart; a working call, a resume or a pause ends them all', async () => {
    const b = breaker();
    const fill = async (): Promise<void> => {
      expect(await noteAll(b, 'fault', people(4))).not.toContain(true);
      expect(await noteAll(b, 'refused', people(9))).not.toContain(true);
      expect(await noteAll(b, 'busy', people(19))).not.toContain(true);
    };
    await fill();
    await b.clear('camp');
    await fill();
    expect(await noteAll(b, 'fault', people(1, 4))).toEqual([true]);
    await fill();
  });

  it('a retry rule`s wait, over a weekend too, does not end a row', async () => {
    let now = 0;
    const b = breaker(() => now);
    expect(await noteAll(b, 'refused', people(7))).not.toContain(true);
    now = 2.5 * 24 * 60 * 60 * 1000;
    expect((await noteAll(b, 'refused', people(9))).indexOf(true)).toBe(7);
  });

  it('forgets an old row', async () => {
    let now = 0;
    const b = breaker(() => now);
    await noteAll(b, 'fault', people(4));
    now = TRUNK_TROUBLE_TTL_SECONDS * 1000;
    expect(await noteAll(b, 'fault', people(1, 4))).toEqual([false]);
  });
});
