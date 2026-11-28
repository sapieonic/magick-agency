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
 * By the HTTP status when there is one: 429 and 5xx try again, any other 4xx is final (the request
 * itself is wrong: a template that does not exist, a scope the key lacks, a bad number), as is a
 * 2xx or 3xx that is not the v1 envelope. With no status: a connection error and a timeout try
 * again; an unexpected answer tries again (a proxy's page is not MagickVoice's refusal). An error
 * that is not the port's (a bug in an adapter) tries again too: it says nothing about the request.
 */
import { IntegrationTransportError } from './integration-transport.js';
import type { ActionRunFailureClass } from '@magick-agency/observability/metrics/agency';

/** Sends at most (MV37). */
export const ACTION_RUN_MAX_TRIES = 6;

/** The wait after the `n`th send failed, in seconds, for `n` = 1 … 5. */
export const ACTION_RUN_RETRY_DELAYS_S = [60, 180, 420, 900, 1800] as const;

/** ±this share of the delay, at random. */
export const ACTION_RUN_RETRY_JITTER = 0.2;

/** A `Retry-After` longer than this is held to it. */
export const ACTION_RUN_RETRY_AFTER_MAX_S = 3600;

/** A failed send, as the worker acts on it. */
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
  const base = { reason: error.code, detail: error.message, retryAfterSeconds: error.retryAfterSeconds };
  const status = error.status;
  if (status !== null) {
    if (status === 429) return { ...base, retryable: true, class: 'rate_limited' };
    if (status >= 500) return { ...base, retryable: true, class: 'server_error' };
    return { ...base, retryable: false, class: status >= 400 ? 'client_error' : 'unexpected' };
  }
  if (error.code === 'timeout') return { ...base, retryable: true, class: 'timeout' };
  if (error.code === 'connection_error') return { ...base, retryable: true, class: 'network' };
  return { ...base, retryable: true, class: 'unexpected' };
}

/**
 * How long to wait after send `tries` (1-based) failed retryably, in milliseconds, or null when it
 * was the last (module note). `random` is `Math.random`'s: [0, 1).
 */
export function retryDelayMs(tries: number, retryAfterSeconds: number | null, random: () => number = Math.random): number | null {
  if (!Number.isInteger(tries) || tries < 1 || tries >= ACTION_RUN_MAX_TRIES) return null;
  const base = ACTION_RUN_RETRY_DELAYS_S[tries - 1]!;
  const jittered = base * (1 - ACTION_RUN_RETRY_JITTER + 2 * ACTION_RUN_RETRY_JITTER * random());
  const after = retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(retryAfterSeconds, ACTION_RUN_RETRY_AFTER_MAX_S)
    : 0;
  return Math.round(Math.max(jittered, after) * 1000);
}
