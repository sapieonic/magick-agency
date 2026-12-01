/**
 * When an automation send is tried again, and which failures are final (`docs/integrations.md` §8,
 * MV37, MV38). Pure: the worker (`action-run-worker.ts`) and its unit test read it.
 *
 * ── The schedule (MV37) ──────────────────────────────────────────────────────
 * At most {@link ACTION_RUN_MAX_TRIES} sends. After a retryable failure of send `n` (1-based) the next
 * waits {@link ACTION_RUN_RETRY_DELAYS_S}`[n - 1]`, ±20% jitter so a burst that failed together does
 * not come back together: 1, 3, 7, 15 and 30 minutes, the sixth send about 56 minutes after the
 * first. A `Retry-After` the server sent is honoured when it is longer than the delay, up to
 * {@link ACTION_RUN_RETRY_AFTER_MAX_S}. After the sixth the run is `failed` (`tries_exhausted`'s
 * class: the last failure's code stays the run's `reason`).
 *
 * ── What is final (MV38) ─────────────────────────────────────────────────────
 * The port's own judgement (`IntegrationTransportError.retryable`: network errors, timeouts, 409
 * `conflict`, 429 and 5xx try again, as the SDK marks them) is the base. Two codes are decided here
 * whatever the flag says, so an adapter that marks them otherwise cannot change them: MagickVoice's
 * 409 `conflict` tries again (the same idempotent request is still being worked on there, so a
 * later try gets its answer), and `idempotency_key_reused` is final (the key was used for another
 * request: trying again cannot change that). Every other 4xx is final as the port says: the request
 * itself is wrong (a template that does not exist, a scope the key lacks, a bad number). An error
 * that is not the port's (a bug in an adapter) tries again: it says nothing about the request.
 *
 * ── The send's key and 402 (MV76) ────────────────────────────────────────────
 * MagickVoice claims the Idempotency-Key before it checks the message, and stores every answer
 * below 500 but 402, 409 and 429 for that key: a stored 4xx is replayed to every later try under
 * it, so such a refusal is final here (the payload is never re-rendered or changed under a key,
 * MV32). A 402 `insufficient_credits` is the one 4xx it does NOT store (its credit hold comes
 * last, after every check), so the same key sends once the account is topped up: on a send it is
 * tried again with the backoff (about an hour in all, MV37), decided here whatever the port's flag
 * (the SDK marks 402 final, and the link's check keeps that, MV8), and `failed` with
 * `insufficient_credits` when the tries run out.
 */
import { IntegrationTransportError, MAGICKVOICE_ERROR_TABLE, type IntegrationValidationReason } from './integration-transport.js';

/**
 * The run's line for each of MagickVoice's `422 validation_failed` reasons (MV68): the server's
 * own words, so `detail` may be sent (`AGENCY_ACTION_RUN_DETAIL_REASONS`). Each is final: the
 * message as the rule renders it will be refused the same way however often it is sent.
 */
const VALIDATION_DETAIL: Readonly<Record<IntegrationValidationReason, string>> = {
  template_not_found: 'MagickVoice has no approved template of this name and language on the account',
  template_not_approved: 'The template is not approved on WhatsApp yet',
  missing_variables: 'The template needs values the rule does not give',
  unknown_variables: 'The rule gives values the template does not take',
  components_required: 'The template needs an image, video, document or location, which rules cannot send',
  template_not_supported: 'This WhatsApp number does not send templates',
  text_not_supported: 'This WhatsApp number sends templates only',
  connection_inactive: 'The WhatsApp number the rule sends from is not active',
  rejected_by_provider: 'WhatsApp refused the message',
  // MV148: an automation start's one reason.
  automation_paused: 'The MagickVoice automation is paused, so it was not started',
};
import type { ActionRunFailureClass } from '@magick-agency/observability/metrics/agency';

/** Sends at most (MV37). */
export const ACTION_RUN_MAX_TRIES = 6;

/** The wait after the `n`th send failed, in seconds, for `n` = 1 … 5. */
export const ACTION_RUN_RETRY_DELAYS_S = [60, 180, 420, 900, 1800] as const;

/** ±this share of the delay, at random. */
export const ACTION_RUN_RETRY_JITTER = 0.2;

/** A `Retry-After` longer than this is held to it. */
export const ACTION_RUN_RETRY_AFTER_MAX_S = 3600;

/** A failed send, as the worker acts on it. A 422's `details.reason` is its `reason` (MV68). */
export interface ActionRunFailure {
  /** Try again (if any try is left), or fail now. */
  retryable: boolean;
  /** The metric's class. */
  class: ActionRunFailureClass;
  /** The run's `reason`: the port's error code, or the worker's own. */
  reason: string;
  /** A line for people: the error's message, never a key or a body. */
  detail: string;
  /** The server's `Retry-After`, when it sent one. */
  retryAfterSeconds: number | null;
}

/** What `error`, thrown by a send, means for the run (module note). */
export function classifySendError(error: unknown): ActionRunFailure {
  if (!(error instanceof IntegrationTransportError)) {
    return {
      retryable: true,
      class: 'unexpected',
      reason: 'unexpected_error',
      detail: error instanceof Error ? error.message : 'the send threw something that is not an error',
      retryAfterSeconds: null,
    };
  }
  // MV68: a 422's `details.reason` is the run's reason, with the server's own line (never
  // MagickVoice's message), naming the template keys it named (keys, never values).
  const validation = error.validationReason;
  const base = validation !== null
    ? {
      reason: validation,
      detail: error.variables && error.variables.length > 0
        ? `${VALIDATION_DETAIL[validation]}: ${error.variables.join(', ')}`
        : VALIDATION_DETAIL[validation],
      retryAfterSeconds: error.retryAfterSeconds,
    }
    : { reason: error.code, detail: error.message, retryAfterSeconds: error.retryAfterSeconds };
  const status = error.status;
  // MV38: these two are the contract's table's (conflict retryable, idempotency_key_reused final),
  // whatever the adapter's flag says.
  const decidedByCode = error.code === 'idempotency_key_reused' || (error.code === 'conflict' && status === 409);
  // MV96: a 2xx whose body could not be read is a send MagickVoice accepted; asked again under the
  // same key it is replayed with its id, so it is tried again, whatever an adapter marks it.
  const acceptedUnread = error.code === 'unexpected_response' && status !== null && status >= 200 && status < 300;
  // MV68: a 422's reason is final, whatever an adapter marks it. MV76: a 402 is not stored for the
  // key at MagickVoice, so it is tried again under the same key, whatever the SDK's flag says.
  const retryable = validation !== null
    ? false
    : error.code === 'insufficient_credits' || acceptedUnread
      ? true
      : decidedByCode ? MAGICKVOICE_ERROR_TABLE[error.code].retryable : error.retryable;
  return { ...base, retryable, class: failureClass(error) };
}

/** The metric's class of a port error, by its status, else its code. */
function failureClass(error: IntegrationTransportError): ActionRunFailureClass {
  const status = error.status;
  if (error.code === 'insufficient_credits') return 'insufficient_credits';
  if (status === 429) return 'rate_limited';
  if (status !== null && status >= 500) return 'server_error';
  if (status === 409 && error.code === 'conflict') return 'conflict';
  if (status !== null && status >= 400) return 'client_error';
  if (error.code === 'timeout') return 'timeout';
  if (error.code === 'connection_error') return 'network';
  return 'unexpected';
}

/**
 * How long to wait after send `tries` (1-based) failed retryably, in milliseconds, or null when it
 * was the last of `maxTries` (module note; the worker's own `maxTries` option, else
 * {@link ACTION_RUN_MAX_TRIES}). `random` is `Math.random`'s: [0, 1). A schedule with more sends
 * than {@link ACTION_RUN_RETRY_DELAYS_S} waits the last of them after each later one.
 */
export function retryDelayMs(
  tries: number,
  retryAfterSeconds: number | null,
  random: () => number = Math.random,
  maxTries: number = ACTION_RUN_MAX_TRIES,
): number | null {
  if (!Number.isInteger(tries) || tries < 1 || tries >= maxTries) return null;
  const base = ACTION_RUN_RETRY_DELAYS_S[Math.min(tries, ACTION_RUN_RETRY_DELAYS_S.length) - 1]!;
  const jittered = base * (1 - ACTION_RUN_RETRY_JITTER + 2 * ACTION_RUN_RETRY_JITTER * random());
  const after = retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(retryAfterSeconds, ACTION_RUN_RETRY_AFTER_MAX_S)
    : 0;
  return Math.round(Math.max(jittered, after) * 1000);
}
