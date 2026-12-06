/**
 * ─── A SEEDED RANDOM NUMBER SOURCE ──────────────────────────────────────────
 *
 * A LEAF module, no imports. The predictive simulator (`./simulator.ts`) and its tests draw every
 * random number from here, never from `Math.random`, so a run is the same for the same seed.
 */

/**
 * A small seeded PRNG (mulberry32): uniform in [0, 1), 32-bit state, the same sequence for the
 * same seed on every platform.
 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
