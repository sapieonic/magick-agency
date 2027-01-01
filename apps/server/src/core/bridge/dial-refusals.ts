/**
 * Dials the bridge refuses with nothing placed at the carrier, each with its own code
 * (`WebRtcRejectReason`), so a caller can tell them from a carrier's refusal of a dial
 * (`telephony_init_failed`, which ends the call with an `ended` and may be charged to the
 * contact). Each tears the registered call down with no `ended` (`abortUnplacedLeg`) and
 * rejects with a {@link WebRtcCallError} whose `cause` is the original error.
 *
 * Errors are recognised by the flags their classes carry rather than `instanceof`: the
 * bridge's suites mock the modules that define them (the call repository, the provider
 * registry), so the classes are not importable there.
 *
 * The callers' side of the same vocabulary is here too ({@link classifyDialRefusal}): what a
 * bridge rejection means to the paced dialler, the soft phone and the refusal breaker.
 */
import type { CarrierAccountPauseReason } from '@magick-agency/contracts/agency';
import {
  carrierDialNotSentAbout,
  carrierDialNotSentReason,
  carrierDialRefusalStatus,
  carrierRetryAfterMs,
  DIAL_OUTCOME_UNKNOWN_ERROR_CODE,
  isCarrierApiRefused,
  isCarrierAuthRejected,
  isCarrierRateLimited,
  isDialOutcomeUnknown,
  isTrunkRateLimited,
  type CarrierDialNotSentAbout,
  type CarrierDialNotSentReason,
} from '../../telephony/carrier-errors.js';
import { WebRtcCallError, type WebRtcRejectReason } from './bridge-types.js';

/**
 * The bridge's admission refusals: no concurrency slot, or no calls-per-second slot (our
 * per-account gate, or the carrier's 429). Nothing was placed and nothing failed: it is
 * back-pressure, says nothing about the contact, and the next attempt is the retry.
 */
export const CAPACITY_REFUSAL_CODES: ReadonlySet<WebRtcRejectReason> = new Set<WebRtcRejectReason>([
  'global_concurrency_limit',
  'account_concurrency_limit',
  'provider_concurrency_limit',
  'provider_concurrency_unavailable',
  // The tenant carrier account's own cap (CR13): the same back-pressure.
  'carrier_account_concurrency_limit',
  'carrier_rate_limited',
]);

/**
 * The refusals that say the carrier account the dial names cannot dial, and the campaign
 * pause each writes (`agency/carrier-account-pause.ts`): the carrier refused the credential
 * (HTTP 401, `carrier_auth`), or the credential is no longer active
 * (`carrier_account_unavailable`). Every further dial on it would be refused the same way.
 */
export const CARRIER_ACCOUNT_PAUSES: ReadonlyMap<WebRtcRejectReason, CarrierAccountPauseReason> = new Map<
  WebRtcRejectReason,
  CarrierAccountPauseReason
>([
  ['carrier_auth_rejected', 'carrier_auth'],
  ['telephony_credential_unavailable', 'carrier_account_unavailable'],
]);

/**
 * Why the adapter would not send the dial, for a bridge rejection `carrier_dial_not_sent`
 * (read through its `cause`), or null for any other error.
 */
export function dialNotSentReason(err: unknown): CarrierDialNotSentReason | null {
  if (!(err instanceof WebRtcCallError) || err.code !== 'carrier_dial_not_sent') return null;
  return carrierDialNotSentReason(err);
}

/**
 * What a dial's rejection means to the callers of the bridge:
 *  - `station_unavailable`: the agent's socket was not open at dial time;
 *  - `capacity`: an admission refusal ({@link CAPACITY_REFUSAL_CODES}), with how long the carrier
 *    wants no dial for when it says so (`CarrierRateLimitedError.retryAfterMs`), and whether it was
 *    the trunk's own answer (`about`);
 *  - `carrier_account`: the carrier account cannot dial, with the pause it writes
 *    ({@link CARRIER_ACCOUNT_PAUSES});
 *  - `not_sent`: the adapter would not send the dial, and why (`about`: `CarrierDialNotSentAbout`);
 *  - `carrier_api_refused`: the carrier took the account's login, then refused the dial
 *    request itself (`telephony_init_failed` whose adapter error is a `CarrierApiRefusedError`,
 *    {@link CARRIER_API_REFUSED_ERROR_CODE}): no verdict on the credential and no pause of its
 *    own, but its own streak in the refusal breaker;
 *  - `carrier_refused`: the carrier refused the dial (`telephony_init_failed`), with whether
 *    it may have been placed after all (`outcomeUnknown`) and the HTTP status it answered
 *    (`httpStatus`, null when the adapter's error carries none: a timeout, a network fault,
 *    a carrier whose adapter does not say);
 *  - `tenant_read_only`: the tenant's account is on hold (docs/tenant-access.md TA6): the
 *    bridge's bottom guard refused the leg before any slot, row or carrier request. Says
 *    nothing about the contact or the carrier: the paced dialler returns the contact at once,
 *    uncharged; the soft phone answers 423; the refusal breaker never counts it;
 *  - `dial_policy`: the bridge's bottom guard on where and when (docs/security.md SEC12): the
 *    destination may not be called (`destination_not_allowed`), or it is outside the tenant's
 *    calling ceiling in the customer's zone (`outside_calling_ceiling`). Before any slot, row or
 *    carrier request; the refusal breaker never counts it;
 *  - `other`: anything else (a bridge failure before the carrier, or not a bridge rejection).
 */
export type DialRefusal =
  | { kind: 'station_unavailable' }
  | { kind: 'capacity'; retryAfterMs?: number; about?: 'trunk' }
  | { kind: 'carrier_account'; pause: CarrierAccountPauseReason }
  | { kind: 'not_sent'; reason: CarrierDialNotSentReason; about?: CarrierDialNotSentAbout }
  | { kind: 'carrier_api_refused' }
  | { kind: 'carrier_refused'; outcomeUnknown: boolean; httpStatus: number | null }
  | { kind: 'tenant_read_only' }
  | { kind: 'dial_policy'; code: 'destination_not_allowed' | 'outside_calling_ceiling' }
  | { kind: 'other' };

/** Classify a dial's rejection ({@link DialRefusal}); the one reading every caller shares. */
export function classifyDialRefusal(err: unknown): DialRefusal {
  if (!(err instanceof WebRtcCallError)) return { kind: 'other' };
  if (err.code === 'station_socket_unavailable') return { kind: 'station_unavailable' };
  if (err.code === 'tenant_read_only') return { kind: 'tenant_read_only' };
  if (err.code === 'destination_not_allowed' || err.code === 'outside_calling_ceiling') return { kind: 'dial_policy', code: err.code };
  if (CAPACITY_REFUSAL_CODES.has(err.code)) {
    const retryAfterMs = carrierRetryAfterMs(err);
    return {
      kind: 'capacity',
      ...(retryAfterMs === null ? {} : { retryAfterMs }),
      ...(isTrunkRateLimited(err) ? { about: 'trunk' as const } : {}),
    };
  }
  const pause = CARRIER_ACCOUNT_PAUSES.get(err.code);
  if (pause) return { kind: 'carrier_account', pause };
  if (err.code === 'telephony_init_failed') {
    if (isCarrierApiRefused(err) && !isDialOutcomeUnknown(err)) return { kind: 'carrier_api_refused' };
    return { kind: 'carrier_refused', outcomeUnknown: isDialOutcomeUnknown(err), httpStatus: carrierDialRefusalStatus(err) };
  }
  const notSent = dialNotSentReason(err);
  if (notSent) {
    const about = carrierDialNotSentAbout(err);
    return about ? { kind: 'not_sent', reason: notSent, about } : { kind: 'not_sent', reason: notSent };
  }
  return { kind: 'other' };
}

/**
 * Whether a dial the bridge resolved (`createBridgedCall`, `createUnboundBridgedCall`) was
 * sent to the carrier: the record names the leg it placed (a call id, or the dial request
 * id that cancels it). A teardown that ran before the dial was sent (while the bridge
 * prepared it, or while it waited at the calls-per-second gate) resolves too, with neither:
 * nothing reached the carrier, so nothing a caller does for a placed call (the refusal
 * breaker's reset, PL11) applies to it.
 */
export function dialWasSent(record: { provider_call_id?: string | null; provider_request_id?: string | null }): boolean {
  return Boolean(record.provider_call_id || record.provider_request_id);
}

/** How an unplaced refusal is recorded on the call row and reported to the caller. */
export interface UnplacedRefusal {
  code: WebRtcRejectReason;
  statusCode: number;
  /** `agency_calls.outcome` / `error_code` of the torn-down row. */
  outcome: string;
  errorCode: string;
}

/**
 * The tenant credential the dial names cannot dial: `TelephonyCredentialNotActiveError`
 * from the call row's insert (`code: 'telephony_credential_not_active'`), or
 * `ByocCredentialUnavailableError` from the registry (`credentialUnavailable: true`) for
 * the credential itself (disabled, invalid, revoked, not found, shredded, no current secret).
 *
 * Not a keyring fault (`keyringFault: true`: no keyring on this server, or a secret that
 * would not open because its master key is missing). The credential is fine: a deploy that
 * dropped a key would otherwise pause every running campaign on a tenant's account with a
 * message saying the account is inactive. Such a dial is a bridge failure (torn down as
 * unplaced, the original error rethrown): the paced dialler holds the contact a minute and
 * pauses nothing, the breaker does not count it, the soft phone answers the retryable
 * `dial_failed` (PL3's addendum).
 */
export function isCredentialUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { credentialUnavailable?: unknown; keyringFault?: unknown; code?: unknown };
  return (e.credentialUnavailable === true && e.keyringFault !== true) || e.code === 'telephony_credential_not_active';
}

export const CREDENTIAL_UNAVAILABLE: UnplacedRefusal = {
  code: 'telephony_credential_unavailable',
  statusCode: 409,
  outcome: 'telephony_credential_unavailable',
  errorCode: 'TELEPHONY_CREDENTIAL_UNAVAILABLE',
};

/**
 * The `errorCode` of a dial the adapter refused before sending anything
 * (`CarrierDialNotSentError`): `CARRIER_DIAL_INVALID_NUMBER` when the number dialled was
 * the problem (`destination`), else `CARRIER_DIAL_NOT_SENT` (`configuration`, `network`).
 */
export const CARRIER_DIAL_NOT_SENT_ERROR_CODE = 'CARRIER_DIAL_NOT_SENT';
export const CARRIER_DIAL_INVALID_NUMBER_ERROR_CODE = 'CARRIER_DIAL_INVALID_NUMBER';

/**
 * The `errorCode` of a dial the carrier took our login for and then refused with 401 on the
 * fresh token (`CarrierApiRefusedError`, CR4: an account whose API access was withdrawn). Still
 * a carrier refusal (`telephony_init_failed`, with an `ended`, settled as any other), with a
 * code of its own so a lifecycle observer, the call row and its tenant-facing sentence can
 * tell it from the rest.
 */
export const CARRIER_API_REFUSED_ERROR_CODE = 'CARRIER_API_REFUSED';

/** The `errorCode` that ends a call the carrier refused or may have queued (`telephony_init_failed`). */
export const TELEPHONY_INIT_FAILED_ERROR_CODE = 'TELEPHONY_INIT_FAILED';

/**
 * The `errorCode` the bridge ends a call with when its dial failed at the carrier
 * (`telephony_init_failed`): {@link DIAL_OUTCOME_UNKNOWN_ERROR_CODE} when the carrier may have
 * queued it, {@link CARRIER_API_REFUSED_ERROR_CODE} when it took the login and refused the
 * dial request, else {@link TELEPHONY_INIT_FAILED_ERROR_CODE}.
 */
export function carrierInitFailureErrorCode(err: unknown): string {
  if (isDialOutcomeUnknown(err)) return DIAL_OUTCOME_UNKNOWN_ERROR_CODE;
  if (isCarrierApiRefused(err)) return CARRIER_API_REFUSED_ERROR_CODE;
  return TELEPHONY_INIT_FAILED_ERROR_CODE;
}

/** A calls-per-second limit gave the dial no slot (our gate, or the carrier's 429). */
export const CARRIER_RATE_LIMITED: UnplacedRefusal = {
  code: 'carrier_rate_limited',
  statusCode: 503,
  outcome: 'carrier_rate_limited',
  errorCode: 'CARRIER_RATE_LIMITED',
};

/** The carrier refused the credential itself (HTTP 401). */
export const CARRIER_AUTH_REJECTED: UnplacedRefusal = {
  code: 'carrier_auth_rejected',
  statusCode: 502,
  outcome: 'carrier_auth_rejected',
  errorCode: 'CARRIER_AUTH_REJECTED',
};

/**
 * A carrier request that the adapter refused before anything was placed, or that the
 * carrier answered by placing nothing: a calls-per-second limit (retryable), the carrier
 * refusing the credential itself (HTTP 401), or a dial the adapter would not send
 * (`CarrierDialNotSentError`: no webhook base, a malformed number, the API unreachable).
 * Null for any other dial failure, which stays a carrier refusal.
 */
export function carrierUnplacedRefusal(err: unknown): UnplacedRefusal | null {
  if (isCarrierRateLimited(err)) return CARRIER_RATE_LIMITED;
  if (isCarrierAuthRejected(err)) return CARRIER_AUTH_REJECTED;
  const notSent = carrierDialNotSentReason(err);
  if (notSent) {
    return {
      code: 'carrier_dial_not_sent',
      statusCode: 503,
      outcome: 'carrier_dial_not_sent',
      errorCode: notSent === 'destination' ? CARRIER_DIAL_INVALID_NUMBER_ERROR_CODE : CARRIER_DIAL_NOT_SENT_ERROR_CODE,
    };
  }
  return null;
}

/** The rejection for an unplaced refusal, carrying the original error as `cause`. */
export function unplacedRefusalError(refusal: UnplacedRefusal, err: unknown): WebRtcCallError {
  const out = new WebRtcCallError(
    err instanceof Error ? err.message : String(err),
    refusal.code,
    refusal.statusCode,
  );
  out.cause = err;
  return out;
}
