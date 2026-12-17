/**
 * A carrier's words for a number that does not exist, in any carrier's cause text: the one list
 * both readers use, so they cannot drift apart.
 *
 *  - `classifyAttemptOutcome` (`agency/outcome-classifier.ts`) reads it off a `failed` call's
 *    outcome and error text and suppresses the number (`invalid`, never redialled);
 *  - `voicelinkSaysUnreachable` (`voicelink/voicelink.webhook.ts`) lets it win over the
 *    switched-off words, so a dead number is never classified `unreachable` and redialled
 *    (docs/decisions.md SO1).
 *
 * Deliberately conservative: a false `invalid` permanently suppresses a real customer, which is
 * far worse than one wasted retry, so anything ambiguous is not on it.
 *
 * `text` is lower-cased by the caller. `no route` matches with a space or an underscore.
 */
export function isInvalidNumberCause(text: string): boolean {
  return /invalid|unallocated|not in service|no[ _]route|unobtainable/.test(text);
}
