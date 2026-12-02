/**
 * Talking style coaching (docs/talking-style.md): the pure rules behind the Coaching page, as one
 * import, `@magick-agency/domain/talking-style`. A barrel over `./talking-style/*.ts`, each a leaf
 * that imports only the contract, `agent-compare` (whose rules it EXTENDS, TS2: the Wilson
 * interval, the percentiles, the rate-against-the-rest judgement, the floors) and, for the cap,
 * the zone clock. A single file is also importable on its own
 * (`@magick-agency/domain/talking-style/verdict`).
 *
 * - `measure.ts`: `measureTalk`, the measured facets of one transcript (§4.1, TS23).
 * - `standardise.ts`: the call-mix bands merged and the two agents weighted to one mix (§5.2 step 4).
 * - `verdict.ts`: `styleVerdict`, who is weaker (§5), and `styleStanding` against the team.
 * - `link.ts`: `styleLink`, which habits go with the result (§6), and the talk-share band (§6.2).
 * - `findings.ts`: `styleFindings`, each agent's standing on each habit, with the coverage guards (§7.1).
 * - `pointers.ts`: `stylePointers`, what to work on, "Also worth a look" and what is working (§7.2).
 * - `cap.ts`: `styleCapAllowance`, the daily cap spread through the calling day (TS25, D8).
 *
 * `rateDifferenceInterval`, the one new statistic, lives in `agent-compare/wilson.ts`.
 */
export * from './talking-style/measure';
export * from './talking-style/standardise';
export * from './talking-style/verdict';
export * from './talking-style/link';
export * from './talking-style/findings';
export * from './talking-style/pointers';
export * from './talking-style/cap';
