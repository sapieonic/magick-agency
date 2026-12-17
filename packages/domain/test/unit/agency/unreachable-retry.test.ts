import { describe, expect, it } from 'vitest';
import { UNREACHABLE_INHERITS_FROM, ownUnreachableRule } from '../../../src/unreachable-retry.js';

/** docs/decisions.md SO2: an unset `unreachable` keeps the campaign's own busy / no-answer rule. */
describe('ownUnreachableRule', () => {
  it('is its own row when set', () => {
    const own = { max_attempts: 4, delay_minutes: 45 };
    expect(ownUnreachableRule({ unreachable: own, busy: { max_attempts: 0 } })).toBe(own);
  });

  it('else the stricter of busy and no answer: fewer calls in all, then the longer wait', () => {
    const busy = { max_attempts: 3, delay_minutes: 15 };
    const noAnswer = { max_attempts: 5, delay_minutes: 60 };
    expect(ownUnreachableRule({ busy, no_answer: noAnswer })).toBe(busy);
    const tieBusy = { max_attempts: 3, delay_minutes: 15 };
    const tieNoAnswer = { max_attempts: 3, delay_minutes: 90 };
    expect(ownUnreachableRule({ busy: tieBusy, no_answer: tieNoAnswer })).toBe(tieNoAnswer);
    expect(ownUnreachableRule({ no_answer: noAnswer })).toBe(noAnswer);
  });

  it('reads an unset or malformed max as 0 calls, the strictest', () => {
    const zero = { max_attempts: Number.NaN };
    expect(ownUnreachableRule({ busy: zero, no_answer: { max_attempts: 2 } })).toBe(zero);
  });

  it('is undefined when the campaign sets none of the three (the default applies)', () => {
    expect(ownUnreachableRule({ failed: { max_attempts: 0 } })).toBeUndefined();
    expect(ownUnreachableRule(null)).toBeUndefined();
    expect([...UNREACHABLE_INHERITS_FROM]).toEqual(['busy', 'no_answer']);
  });
});
