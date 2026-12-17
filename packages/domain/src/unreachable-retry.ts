/**
 * The retry rule a campaign gives `unreachable` (switched off or not reachable, docs/decisions.md
 * SO1–SO2) when it sets none of its own.
 *
 * Until `unreachable` existed, the calls it now names settled as `busy` or `no_answer`, so a
 * campaign saved before it (or a template, or a retry inheriting one) has a rule for those two
 * and none for this. Falling straight to the built-in default (120 minutes apart, two calls in
 * all) would override what the supervisor set: a campaign that never retries busy or no answer
 * would start redialling switched-off phones, and one that allows five calls would retire such a
 * contact early. So an unset `unreachable` takes the campaign's OWN rule for those two outcomes,
 * the stricter one when both are set (fewer calls in all, then the longer wait), and only a
 * campaign that sets neither falls to the default.
 *
 * Pure and shared: the server's retry engine (`resolveRetryDecision`) and the console's retry
 * table and "doesn't pick up" sentence read the same rule, so the screen says what will happen.
 */

/** The shape both the server's and the console's retry rules share. */
export interface RetryRuleLike {
  delay_minutes?: number;
  max_attempts: number;
}

/** The two outcomes whose rule an unset `unreachable` inherits, in the order they are compared. */
export const UNREACHABLE_INHERITS_FROM = ['busy', 'no_answer'] as const;

const attemptsOf = (rule: RetryRuleLike): number =>
  Number.isFinite(rule.max_attempts) ? Math.max(0, Math.trunc(rule.max_attempts)) : 0;
const delayOf = (rule: RetryRuleLike): number =>
  Number.isFinite(rule.delay_minutes) ? Math.max(0, rule.delay_minutes!) : 0;

/**
 * The campaign's own rule for `unreachable`: its `unreachable` row when set, else the stricter of
 * its `busy` and `no_answer` rows, else undefined (the caller's built-in default applies).
 */
export function ownUnreachableRule<R extends RetryRuleLike>(
  policy: Partial<Record<string, R | undefined>> | null | undefined,
): R | undefined {
  if (!policy) return undefined;
  if (policy['unreachable']) return policy['unreachable'];
  let pick: R | undefined;
  for (const outcome of UNREACHABLE_INHERITS_FROM) {
    const rule = policy[outcome];
    if (!rule) continue;
    if (
      !pick
      || attemptsOf(rule) < attemptsOf(pick)
      || (attemptsOf(rule) === attemptsOf(pick) && delayOf(rule) > delayOf(pick))
    ) {
      pick = rule;
    }
  }
  return pick;
}
