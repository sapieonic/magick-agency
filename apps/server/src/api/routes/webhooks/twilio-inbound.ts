// Twilio's callbacks for calls CUSTOMERS place to a tenant's numbers linked to inbound
// (docs/twilio.md §2.10, TW19–TW22; docs/inbound.md §3, §3.1, §10), under
// `/api/v1/webhooks/twilio` (registered by `webhooks.routes.ts`, whose plugin-scoped form parser
// reads their bodies):
//
//   POST /twilio/inbound-answer/:credentialId   the TwiML App's VoiceUrl: we reply with TwiML
//   POST /twilio/inbound-status/:credentialId   the TwiML App's StatusCallback
//   POST /twilio/inbound-fallback               the TwiML App's VoiceFallbackUrl: fixed TwiML
//
// The first two are the credential's, not a call's: one TwiML App per credential names them for
// every number linked to it. Each is checked before anything is read or written (Plivo's checks,
// `plivo-inbound.ts`, with Twilio's signature):
//
//  1. the purpose token in the query (`?token=`, minted when inbound was enabled): its sha256 must
//     match the credential's current hash, or the previous one inside a Re-point's grace
//     (`findInboundForCallback`, in the same read as the credential), and the credential must be
//     a Twilio one with inbound enabled. Inbound state lives on a tenant credential row: the
//     service's own Twilio account has none, so no call to one of its numbers is ever taken (TW21);
//  2. `X-Twilio-Signature` against the credential's own Auth Token(s) (`call_control`: a disabled
//     or invalid credential still verifies, §10), computed over the URL STORED on the credential
//     (`inbound_answer_url` / `inbound_hangup_url`, the exact string the TwiML App was given) plus
//     the request's query (`inboundSignedUrl`). Never rebuilt from env or from the path the
//     request arrived on: the URL lives in the tenant's Twilio account and is the signature's
//     subject (PL9's rule, TW9). The callback's `AccountSid`, when sent, must be the credential's;
//  3. the status callback only: once per credential. Twilio's signature has no nonce, so its
//     SHA-256 is the replay key (`claimInboundCallbackNonce`, TW9): a captured status replayed is
//     refused, one that fails to process gives its key back so a retry passes (Twilio retries a
//     5xx only because the App's `StatusCallback` asks it to, `TWILIO_INBOUND_STATUS_OVERRIDES`;
//     an App made before that asks only once Re-pointed). When Redis cannot answer the check fails
//     OPEN (TW32), as the outbound status callback's does: the callback is processed once,
//     unchecked for replay, with a warning. Failing closed would only spend Twilio's few retries
//     inside an outage and then lose the hangup and its `CallDuration`; a replay of a hangup is
//     idempotent (the router ends a call once). Plivo's inbound stays fail closed
//     (`plivo-inbound.ts`: Plivo retries, and its fallback answers the caller). The ANSWER callback is not
//     replay-keyed: a repeat carries the same signature, refusing it would hang up a live caller,
//     and the router's answer is idempotent per call (the bridge returns the live session's stream).
// A refusal on the answer URL is a hangup (`<Hangup/>`); on the status URL a 403. A fault is not a
// refusal: when the credential could not be READ (its row, the credential store or the keyring:
// `findInboundForCallback` or `inboundCallbackAdapter` throws), or the router or the bridge fails,
// the status URL answers 503 with its replay key given back, so Twilio's retry is processed, and
// the answer URL answers the fallback message (`TWILIO_INBOUND_FALLBACK_TWIML`, 200): Twilio never
// retries an answer, and a 503 there would only send the caller to the App's VoiceFallbackUrl,
// which by default is that same message (TW22).
//
// "The number rung is synced from this credential, linked and assigned" is the router's check on
// every arrival (`agency/inbound/inbound-call-router.ts`, by credential and To): a number that is
// not is refused (hangup) whatever carrier it came from.
//
// The fallback URL takes no token and reads nothing: it is what Twilio plays while we are
// unreachable (TW22: unless `TWILIO_INBOUND_FALLBACK_URL` points the App elsewhere), so it
// answers the same fixed TwiML to anyone (rate-limited as every webhook, by the `webhook` bucket).
//
// What a verified call means is the agency area's (`seams/inbound-call-router.ts`): this file
// renders its decision as TwiML. `stream` is `<Connect><Stream>` to the bridge's path-token URL
// (TW8, `renderTwilioAnswerTwiml`, no `<Start><Recording>`: an inbound call is recorded on demand
// from its bind, TW13), `spoken` is `<Say>` then `<Hangup/>`, `hangup` is `<Hangup/>`. The answer
// is bounded ({@link TWILIO_INBOUND_ANSWER_BUDGET_MS}): past it the caller hears the fallback
// message and the router is told (its abort signal).
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import { trackInboundAnswer, type InboundAnswerResult } from '@magick-agency/observability/metrics/agency';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import type { TelephonyCredentialInboundRecord } from '@magick-agency/db/models/telephony-credential.model';
import type { WebRtcBridgeManager } from '../../../core/webrtc-bridge-manager.js';
import type { TelephonyProvider } from '../../../telephony/types.js';
import { UUID_RE } from '../../../utils/uuid.js';
import { withTimeout } from '../../../utils/with-timeout.js';
import { hashInboundToken, inboundQueryToken } from '../../../telephony/inbound/inbound-token.js';
import { INBOUND_ROUTES, inboundSignedUrl } from '../../../telephony/inbound/inbound-urls.js';
import { TWILIO_HANGUP_TWIML, TwilioAdapter } from '../../../telephony/twilio/twilio.adapter.js';
import { TWILIO_SIGNATURE_HEADER } from '../../../telephony/twilio/twilio-signature.js';
import {
  TWILIO_INBOUND_FALLBACK_TWIML,
  TWILIO_INBOUND_SPOKEN_TWIML,
  readTwilioInboundArrival,
  readTwilioInboundHangup,
  twilioInboundHangupEvent,
} from '../../../telephony/twilio/twilio-inbound.webhook.js';
import { getInboundCallRouter, type InboundAnswerDecision } from '../../../seams/inbound-call-router.js';

const log = createChildLogger({ component: 'twilio-inbound-webhooks' });

const PROVIDER = 'twilio';

/**
 * How long the answer webhook may take before the caller is answered with the fallback message
 * instead (Plivo's budget, `INBOUND_ANSWER_BUDGET_MS`): well inside Twilio's own answer-URL
 * timeout. The work is lean already; the budget guards a stalled pool or Redis.
 */
export const TWILIO_INBOUND_ANSWER_BUDGET_MS = 4_000;

type Kind = 'answer' | 'status';

/** What Twilio is answered with. */
export interface TwilioInboundAnswer {
  statusCode: number;
  contentType: 'text/xml' | 'application/json';
  body: string;
}

const xml = (body: string): TwilioInboundAnswer => ({ statusCode: 200, contentType: 'text/xml', body });
const HANGUP = xml(TWILIO_HANGUP_TWIML);
const FALLBACK = xml(TWILIO_INBOUND_FALLBACK_TWIML);
const OK: TwilioInboundAnswer = { statusCode: 200, contentType: 'application/json', body: '{"status":true}' };
const FORBIDDEN: TwilioInboundAnswer = { statusCode: 403, contentType: 'application/json', body: '{"status":false}' };
const UNAVAILABLE: TwilioInboundAnswer = { statusCode: 503, contentType: 'application/json', body: '{"status":false}' };

const refuse = (kind: Kind): TwilioInboundAnswer => (kind === 'answer' ? HANGUP : FORBIDDEN);

/** One inbound callback after the route's parsing: plain data. */
export interface TwilioInboundCallbackInput {
  kind: Kind;
  credentialId: string;
  token: string | undefined;
  /** The path and query the request arrived on: its query, appended to the stored URL, is the signature's subject (`inboundSignedUrl`). */
  requestUrl: string;
  params: Record<string, string>;
  headers: Record<string, string | undefined>;
}

/** The credential's verified callback: its record, the adapter that verified it and the replay key this request claimed (status only). */
interface Verified {
  credential: TelephonyCredentialInboundRecord;
  adapter: TelephonyProvider;
  replayKey: string | null;
}

/** The replay key of a signed callback (TW9): Twilio's signature has no nonce, so its own SHA-256. */
export function twilioInboundReplayKey(signature: string): string {
  return createHash('sha256').update(`twilio-inbound:${signature}`, 'utf8').digest('hex');
}

/**
 * Checks 1–3 of the header. Null: refused (logged, with ids only). Throws when the credential
 * could not be read: a fault, which the caller answers as one.
 */
async function verify(bridge: WebRtcBridgeManager, input: TwilioInboundCallbackInput): Promise<Verified | null> {
  const { kind, credentialId } = input;
  if (!UUID_RE.test(credentialId)) {
    log.warn({ kind }, 'Inbound Twilio callback for a malformed credential id — refusing');
    return null;
  }
  if (!input.token) {
    log.warn({ kind, credentialId }, 'Inbound Twilio callback with no purpose token — refusing');
    return null;
  }
  const credential = await telephonyCredentialRepository.findInboundForCallback(credentialId, hashInboundToken(input.token));
  const storedUrl = kind === 'answer' ? credential?.answer_url : credential?.hangup_url;
  if (!credential || credential.provider !== PROVIDER || !storedUrl) {
    log.warn({ kind, credentialId }, 'Inbound Twilio callback for a credential with no inbound TwiML App — refusing');
    return null;
  }
  if (!credential.token_matches) {
    log.warn({ kind, credentialId }, 'Inbound Twilio callback with a purpose token that does not match — refusing');
    return null;
  }
  const adapter = await bridge.inboundCallbackAdapter(credentialId, credential.tenant_id, PROVIDER);
  const signed = adapter?.verifyCarrierRequest?.({
    method: 'POST', url: inboundSignedUrl(storedUrl, input.requestUrl), params: input.params, headers: input.headers,
  }) === true;
  if (!adapter || !signed) {
    log.warn({ kind, credentialId }, 'Inbound Twilio callback with a signature that does not verify over the stored URL — refusing');
    return null;
  }
  // Signed with this account's token, so it is this account's; a callback naming another is refused all the same.
  const accountSid = input.params['AccountSid'];
  if (adapter instanceof TwilioAdapter && accountSid !== undefined && accountSid !== adapter.accountSid) {
    log.warn({ kind, credentialId }, 'Inbound Twilio callback naming another account — refusing');
    return null;
  }
  if (kind === 'answer') return { credential, adapter, replayKey: null };
  const signature = input.headers[TWILIO_SIGNATURE_HEADER];
  if (!signature) return null; // verified above: never reached
  const replayKey = twilioInboundReplayKey(signature.trim());
  const claimed = await bridge.claimInboundCallbackNonce(credentialId, replayKey);
  if (claimed === 'unavailable') {
    // Fails OPEN (TW32): nothing was claimed, so there is no key to give back on a fault.
    log.warn({ kind, credentialId }, 'Inbound Twilio status callback whose replay guard cannot be checked (Redis) — processing it unchecked for replay');
    return { credential, adapter, replayKey: null };
  }
  if (claimed === 'replay') {
    log.warn({ kind, credentialId }, 'Inbound Twilio status callback this credential has already seen (a replay) — refusing');
    return null;
  }
  return { credential, adapter, replayKey };
}

/** The decision, rendered as the TwiML Twilio runs (`adapter`: the one that verified the callback). */
function render(adapter: TelephonyProvider, decision: InboundAnswerDecision): TwilioInboundAnswer {
  switch (decision.kind) {
    case 'stream':
      return xml(adapter.generateAnswerResponse(decision.callId, decision.streamUrl, { maxDurationSeconds: decision.maxDurationSeconds }));
    case 'spoken':
      return xml(TWILIO_INBOUND_SPOKEN_TWIML[decision.message]);
    case 'hangup':
      return HANGUP;
    case 'fallback':
      return FALLBACK;
  }
}

const TIMED_OUT = Symbol('timed out');

/**
 * Handle one inbound callback. Never throws: a refusal is a hangup (answer) or 403 (status); a
 * fault is the fallback message (answer) or 503 (status), with the replay key given back.
 */
export async function handleTwilioInboundCallback(
  bridge: WebRtcBridgeManager,
  input: TwilioInboundCallbackInput,
  opts: { budgetMs?: number } = {},
): Promise<TwilioInboundAnswer> {
  const startedAt = performance.now();
  const answered = (result: InboundAnswerResult) => trackInboundAnswer(result, (performance.now() - startedAt) / 1000);
  const { kind, credentialId } = input;
  let verified: Verified | null = null;
  try {
    verified = await verify(bridge, input);
    if (!verified) {
      if (kind === 'answer') answered('refused');
      return refuse(kind);
    }
    const { credential, adapter } = verified;
    if (kind === 'answer') {
      const read = readTwilioInboundArrival(input.params);
      if (!read.ok) {
        log.warn({ credentialId, reason: read.reason }, 'Inbound Twilio answer callback that is not an arriving call — hanging up');
        answered('refused');
        return HANGUP;
      }
      const budget = new AbortController();
      const work = getInboundCallRouter().answer({
        credentialId,
        tenantId: credential.tenant_id,
        provider: PROVIDER,
        credentialStatus: credential.status,
        carrierCallId: read.arrival.callSid,
        fromE164: read.arrival.fromE164,
        toE164: read.arrival.toE164,
        callerIdVerification: read.arrival.callerIdVerification,
      }, { signal: budget.signal });
      // A fault of the work itself goes on to the catch below; only the budget's end is TIMED_OUT.
      let faulted = false;
      work.catch(() => { faulted = true; });
      const budgetMs = opts.budgetMs ?? TWILIO_INBOUND_ANSWER_BUDGET_MS;
      const decision = await withTimeout(work, budgetMs, 'Inbound answer')
        .catch((err: unknown): typeof TIMED_OUT => { if (faulted) throw err; return TIMED_OUT; });
      if (decision === TIMED_OUT) {
        budget.abort();
        work.catch((err: unknown) => log.error({ err, credentialId }, 'Inbound answer failed after its budget'));
        log.error({ credentialId, budgetMs }, 'Inbound answer over its budget — answering with the fallback message');
        answered('timed_out');
        return FALLBACK;
      }
      const answer = render(adapter, decision);
      answered(decision.kind);
      log.info({ credentialId, decision: decision.kind }, 'Inbound Twilio call answered');
      return answer;
    }
    const hangup = readTwilioInboundHangup(input.params);
    if (!hangup.callSid) {
      log.warn({ credentialId }, 'Inbound Twilio status callback with no CallSid — ignoring');
      return OK;
    }
    if (!hangup.terminal) return OK;
    const { legId } = await getInboundCallRouter().ended({
      credentialId,
      tenantId: credential.tenant_id,
      provider: PROVIDER,
      carrierCallId: hangup.callSid,
      callStatus: hangup.callStatus,
      // Twilio's status callback does not say who hung up.
      hangupSource: '',
      ...(hangup.durationSec !== undefined ? { durationSeconds: hangup.durationSec } : {}),
    });
    // The bridge settles its leg as the carrier ended it: no hangup is sent back, and a clip still
    // playing stops (its stream is gone). With no live session, the late path writes the terminal.
    if (legId) await bridge.handleCarrierStatus(legId, twilioInboundHangupEvent(hangup, legId), PROVIDER);
    return OK;
  } catch (err) {
    log.error({ err, credentialId, kind }, 'Inbound Twilio callback failed');
    if (verified?.replayKey) await bridge.releaseInboundCallbackNonce(credentialId, verified.replayKey);
    if (kind === 'answer') {
      answered('fallback');
      return FALLBACK;
    }
    return UNAVAILABLE;
  }
}

/** The form params, one string per key (a repeated key: its first value). */
function formParams(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!body || typeof body !== 'object') return out;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
    else if (Array.isArray(v) && typeof v[0] === 'string') out[k] = v[0];
  }
  return out;
}

/** Only the signature header (Fastify lower-cases incoming headers). */
function signatureHeaders(headers: Record<string, unknown>): Record<string, string> {
  const v = headers[TWILIO_SIGNATURE_HEADER];
  return typeof v === 'string' ? { [TWILIO_SIGNATURE_HEADER]: v } : {};
}

/** Register Twilio's inbound callback routes (the answer, the status and the fallback). */
export function registerTwilioInboundWebhookRoutes(
  app: FastifyInstance,
  opts: { webrtcBridge: WebRtcBridgeManager | null | undefined; budgetMs?: number },
): void {
  const route = (kind: Kind): void => {
    app.post(`/twilio/${INBOUND_ROUTES[kind]}/:credentialId`, async (
      request: FastifyRequest<{ Params: { credentialId: string }; Querystring: Record<string, unknown> }>,
      reply: FastifyReply,
    ) => {
      const send = (a: TwilioInboundAnswer) => reply.code(a.statusCode).type(a.contentType).send(a.body);
      const bridge = opts.webrtcBridge;
      if (!bridge) return send(kind === 'answer' ? FALLBACK : UNAVAILABLE);
      return send(await handleTwilioInboundCallback(bridge, {
        kind,
        credentialId: request.params.credentialId,
        token: inboundQueryToken(request.query),
        requestUrl: request.url,
        params: formParams(request.body),
        headers: signatureHeaders(request.headers),
      }, opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}));
    });
  };
  route('answer');
  route('status');
  // Fixed TwiML for anyone: no token, no read, no write (the TwiML App's VoiceFallbackUrl, TW22).
  app.post(`/twilio/${INBOUND_ROUTES.fallback}`, async (_request, reply) =>
    reply.code(200).type('text/xml').send(TWILIO_INBOUND_FALLBACK_TWIML));
}
