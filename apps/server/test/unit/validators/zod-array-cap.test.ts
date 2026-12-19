import { describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * SEC120 (docs/security.md §7): zod 3 has no release with the fix for GHSA-mrhx-c7xc-m3w5 (an
 * array of bad elements allocates one issue per element, so a 10 MB JSON body of them exhausts
 * the heap). patches/zod@3.25.76.patch backports the fix and caps the issues one array raises.
 * These fail when the patch is not applied (a lockfile or pnpm-workspace.yaml change that drops
 * it, or a zod upgrade that the patch no longer matches).
 */
describe('the patched zod array (SEC120)', () => {
  it('fails an array over its .max() before parsing any element', () => {
    const big = Array.from({ length: 50_000 }, () => 0);
    const result = z.object({ ids: z.array(z.string()).max(10) }).safeParse({ ids: big });
    expect(result.success).toBe(false);
    if (result.success) return;
    // One issue, the size: no element was parsed (unpatched: 50,001 issues).
    expect(result.error.issues).toEqual([expect.objectContaining({ code: 'too_big', path: ['ids'] })]);
  });

  it('fails an array over its exact .length() the same way, and still reports one too short', () => {
    const tooLong = z.array(z.string()).length(2).safeParse([1, 2, 3, 4]);
    expect(tooLong.success ? [] : tooLong.error.issues.map((i) => i.code)).toEqual(['too_big']);
    const tooShort = z.array(z.string()).length(2).safeParse([1]);
    expect(tooShort.success ? [] : tooShort.error.issues.map((i) => i.code)).toEqual(['too_small', 'invalid_type']);
  });

  it('stops an unbounded array after 100 element issues', () => {
    const result = z.array(z.string().uuid()).safeParse(Array.from({ length: 100_000 }, () => 'x'));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(100);
    expect(result.error.issues[99]?.path).toEqual([99]);
  });

  it('leaves valid arrays, and arrays with fewer bad elements, as they were', () => {
    expect(z.array(z.number()).max(3).parse([1, 2, 3])).toEqual([1, 2, 3]);
    const some = z.array(z.number()).safeParse([1, 'a', 3, 'b']);
    expect(some.success ? [] : some.error.issues.map((i) => i.path)).toEqual([[1], [3]]);
    // Issues elsewhere in the object still count against nothing: the cap is per array.
    const both = z.object({ a: z.array(z.number()), b: z.string() }).safeParse({ a: ['x'], b: 1 });
    expect(both.success ? [] : both.error.issues.map((i) => i.path)).toEqual([['a', 0], ['b']]);
  });
});
