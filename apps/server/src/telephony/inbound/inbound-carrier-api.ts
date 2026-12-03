/**
 * What the inbound operator service (`../credentials/inbound-service.ts`) asks of a carrier, the
 * same on every carrier that takes inbound calls (docs/twilio.md TW19; docs/inbound.md §8.1): one
 * Application on the tenant's account holding the answer, hangup and fallback URLs (Plivo's
 * Application, Twilio's TwiML App), and each number pointed at it. Each inbound carrier implements
 * {@link InboundCarrierApi} on a resolved tenant credential; the per-carrier registry
 * (`inbound-carriers.ts`) builds it and reads its failures.
 *
 * Every failure is the carrier's own error class, read by the registry as an
 * {@link InboundCarrierFailure}. A "gone" the operation reads itself (`null`, `not_found`) is an
 * answer, not a failure. Nothing here is retried: the service decides.
 */
import type { InboundUrls } from './inbound-urls.js';

/** The Application as the carrier holds it: what the health check compares with the stored URLs. */
export interface InboundApplication {
  appId: string;
  appName: string;
  answerUrl: string;
  /** Upper-cased. */
  answerMethod: string;
  hangupUrl: string;
  hangupMethod: string;
  fallbackAnswerUrl: string;
  fallbackMethod: string;
}

/** The carrier REST calls inbound makes. */
export interface InboundCarrierApi {
  /** Create the Application named `appName`; its id. The answer and hangup URLs carry `token`. */
  createInboundApplication(appName: string, urls: InboundUrls, token: string): Promise<string>;
  /** The Application as the carrier holds it; null when it has no such Application. */
  getInboundApplication(appId: string): Promise<InboundApplication | null>;
  /** Point the Application at `urls` with `token`; `not_found` when the carrier has no such Application. */
  updateInboundApplication(appId: string, urls: InboundUrls, token: string): Promise<'updated' | 'not_found'>;
  /** Delete the Application; `not_found` when it is already gone. */
  deleteInboundApplication(appId: string): Promise<'deleted' | 'not_found'>;
  /** The ids of the account's Applications named exactly `appName` (bounded). */
  findInboundApplications(appName: string): Promise<string[]>;
  /**
   * The app number `e164` is on (`appId` null: none), or null when the account has no such number.
   * `onTrunk`: the number's calls go some other way on the carrier, and setting its app would take
   * it off that way (Twilio: a number attached to a SIP trunk; setting its `VoiceApplicationSid`
   * clears its `TrunkSid`, TW33), so it is never linked or written; absent means false.
   */
  getNumberApp(e164: string): Promise<{ appId: string | null; onTrunk?: boolean } | null>;
  /**
   * Put number `e164` on app `appId` (null: none); `not_found` when the account has no such
   * number; `on_trunk` when it is `onTrunk` (above): nothing is written, since the write would
   * take the number off its trunk. A carrier without such numbers (Plivo) never answers it.
   */
  setNumberApp(e164: string, appId: string | null): Promise<'updated' | 'not_found' | 'on_trunk'>;
  /**
   * Of `e164s`, the numbers whose app the carrier ignores (`onTrunk` above), for the health
   * check. Optional: a carrier without such numbers (Plivo) has none to report.
   */
  findNumbersOnTrunk?(e164s: readonly string[]): Promise<string[]>;
}

/** How a carrier REST call failed, as the inbound service reads it. */
export type InboundCarrierFailureKind =
  /** The carrier refused the credential. */
  | 'auth_rejected'
  /** Network, timeout, 429 or 5xx: the carrier could not be asked; says nothing about the request. */
  | 'unreachable'
  /** Any other refusal (a 4xx the operation does not read as "gone", an unreadable 2xx). */
  | 'refused';

/** A carrier's error, read: its kind and the HTTP status it answered (null: none, or not read). */
export interface InboundCarrierFailure {
  kind: InboundCarrierFailureKind;
  status: number | null;
}
