// Twilio's callbacks for a bridge leg, under `/api/v1/webhooks/twilio` (registered by
// `webhooks.routes.ts`, whose plugin-scoped form parser reads their bodies; docs/twilio.md §2.7):
//
//   POST /twilio/webrtc-answer/:callId     Url: we answer TwiML (`<Start><Recording>`, `<Connect><Stream>`)
//   POST /twilio/webrtc-status/:callId     StatusCallback: `ringing`, then one terminal status
//   POST /twilio/webrtc-recording/:callId  the `<Recording recordingStatusCallback>`
//
// Every one is checked twice before it can touch a call (TW9): the purpose-bound webhook token in
// its URL (`?token=`; Twilio keeps an answer or callback URL's query, only `<Stream url>` drops
// it), AND `X-Twilio-Signature` from the account the call was placed on (the tenant credential
// pinned on it, resolved for `call_control`, or the service's own account for a call with none;
// after teardown read off the call row). The signature covers the exact URL Twilio was given, so
// it is rebuilt by the function that built that URL at dial time (`carrierCallbackUrl`): env's
// `TWILIO_WEBHOOK_BASE_URL` as written, the route's own suffix and call id, and the request's
// query. Never from a Host header, and never from the path the request arrived on. A refused
// answer callback is answered with `<Hangup/>`, so a call we will not bridge is put down.
//
// A refusal and a fault are told apart. Refused (403, never retried; `<Hangup/>` for the answer):
// a bad token or signature, a replay, a call that is unknown or of another carrier, a credential
// that cannot serve (revoked, shredded, another tenant's). A fault (503, the replay key given
// back, so Twilio's retry is processed): the call row or its credential could not be READ (the
// database, the credential store or the keyring: `carrierCallbackAdapter` throws), the bridge
// failed, or a recording URL could not be written (`handleCarrierRecording` resolves `failed`).
// The ANSWER callback's fault is a `<Hangup/>` too: Twilio never retries an answer `Url` (it
// carries no overrides) and holds it to a deadline of its own, and a non-2xx there has Twilio
// speak its own error message to the customer before ending the call, so a clean hangup is the
// better end; the call's status callback then settles it.
//
// Twilio's signature has no nonce. A status or recording callback is accepted once: the SHA-256
// of its signature is its replay key for the call (`claimCallbackNonce`, wherever the callback
// is handled), and a callback that fails to process is answered 503 and gives the key back.
// Twilio retries a callback only as its URL's connection overrides ask (by default never on an
// HTTP answer): the adapter hands it the status and recording callback URLs with overrides that
// retry a 5xx (`withTwilioCallbackRetries`, `#rc=…&rp=ct,5xx`), so the retry (the same bytes, the
// same signature) comes and is processed. The overrides are the URL's fragment, which Twilio
// leaves out of the signature and no request carries: the URL verified below has none. The
// ANSWER callback is not keyed and carries no overrides: a repeat carries the same signature,
// refusing it would hang up a live call, and the bridge's answer is idempotent per leg (it
// returns the same plan). Redis failing fails open, with a log line.
//
// A recording's URL is never read off the callback: the adapter builds it from the validated
// Recording SID on the call's own account (`TwilioAdapter.recordingUrlFromCallback`, TW14).
//
// With media workers (`docs/scaling.md` §3.2) a callback whose URL carries `w` runs in the worker
// that slot names: the route hands its parsed input to the forwarder (`cluster/media-cluster.ts`,
// IPC `carrier.twilio_callback`) and answers with what the worker answered, TwiML included.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import { config } from '../../../config/index.js';
import type { WebRtcBridgeManager } from '../../../core/webrtc-bridge-manager.js';
import { carrierCallbackUrl, type CarrierCallbackRoute } from '../../../core/bridge/carrier-urls.js';
import { TWILIO_HANGUP_TWIML, TwilioAdapter } from '../../../telephony/twilio/twilio.adapter.js';
import { TWILIO_SIGNATURE_HEADER } from '../../../telephony/twilio/twilio-signature.js';
import { normalizeTwilioCallback, twilioCallEvent } from '../../../telephony/twilio/twilio.webhook.js';

const log = createChildLogger({ component: 'twilio-webhooks' });

const PROVIDER = 'twilio';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The three callbacks of a bridge leg. */
export type TwilioCallbackKind = 'answer' | 'status' | 'recording';

/** A Twilio callback after the route's parsing: plain data, so the process holding the call can run it. */
export interface TwilioCallbackInput {
  kind: TwilioCallbackKind;
  callId: string;
  /** The `token` query parameter. */
  token: string | undefined;
  /** The public URL Twilio called (`carrierCallbackUrl`: env base, route, call id, query): the signature's subject. */
  url: string;
  /** The form params, one string per key. */
  params: Record<string, string>;
  /** Only the signature header (`x-twilio-signature`, `TWILIO_SIGNATURE_HEADERS` in `cluster/ipc-protocol.ts`). */
  headers: Record<string, string | undefined>;
}

/** What Twilio is answered with: TwiML for the answer callback, a status body for the others. */
export interface TwilioCallbackAnswer {
  statusCode: number;
  contentType: 'text/xml' | 'application/json';
  body: string;
}

/**
 * With media workers: run a callback in the worker its URL's `w` names. Returns null to
 * handle it in this process instead (no hint). Unset in one process.
 */
export type TwilioCallbackForwarder = (
  input: TwilioCallbackInput & { hint: string | undefined },
) => Promise<TwilioCallbackAnswer | null>;

/** The answer callback's refusal: hang the call up. */
export const TWILIO_HANGUP_ANSWER: TwilioCallbackAnswer = { statusCode: 200, contentType: 'text/xml', body: TWILIO_HANGUP_TWIML };
const HANGUP = TWILIO_HANGUP_ANSWER;
const OK: TwilioCallbackAnswer = { statusCode: 200, contentType: 'application/json', body: '{"status":true}' };
const FORBIDDEN: TwilioCallbackAnswer = { statusCode: 403, contentType: 'application/json', body: '{"status":false}' };
const UNAVAILABLE: TwilioCallbackAnswer = { statusCode: 503, contentType: 'application/json', body: '{"status":false}' };

/**
 * A callback that could not be processed: the answer callback hangs the call up, the others
 * are 503, never a 200 for a post that was not processed.
 */
export function twilioCallbackUnavailable(kind: TwilioCallbackKind): TwilioCallbackAnswer {
  return kind === 'answer' ? HANGUP : UNAVAILABLE;
}

/** A refusal: the answer callback hangs the call up, the others are 403. */
function refuse(kind: TwilioCallbackKind): TwilioCallbackAnswer {
  return kind === 'answer' ? HANGUP : FORBIDDEN;
}

/** The headers the signature check reads, and no other (they are what crosses to a worker). */
export function twilioSignatureHeaders(headers: Record<string, unknown>): Record<string, string> {
  const v = headers[TWILIO_SIGNATURE_HEADER];
  return typeof v === 'string' ? { [TWILIO_SIGNATURE_HEADER]: v } : {};
}

/**
 * The replay key of a verified callback (TW9): the SHA-256 of its signature, hex. Twilio signs
 * the URL and every param, so two different callbacks never share one, and Twilio's own retry of
 * a callback (the same bytes) always does.
 */
export function twilioReplayKey(signature: string): string {
  return `twilio-sig:${createHash('sha256').update(signature.trim(), 'utf8').digest('hex')}`;
}

/**
 * Handle one Twilio callback: verify the webhook token and the signature, claim the replay key
 * (status and recording only), then hand it to the bridge. Never throws: a bad request is refused
 * (403, a hangup for the answer); a fault (the call or its account could not be read, the bridge
 * failed, a recording URL not written) answers the answer callback with a hangup and the others
 * with 503, giving the replay key back so Twilio's retry is processed.
 */
export async function handleTwilioCallback(
  bridge: WebRtcBridgeManager,
  input: TwilioCallbackInput,
): Promise<TwilioCallbackAnswer> {
  const { kind, callId } = input;
  /** The replay key this request claimed, given back if it fails to process. */
  let claimed: string | null = null;
  if (!UUID.test(callId)) {
    log.warn({ kind }, 'Twilio callback for a malformed call id — refusing');
    return refuse(kind);
  }
  try {
    if (!await bridge.verifyWsToken(callId, input.token, 'webhook')) {
      log.warn({ callId, kind }, 'Twilio callback with an invalid webhook token — refusing');
      return refuse(kind);
    }
    const adapter = await bridge.carrierCallbackAdapter(callId, PROVIDER);
    if (!(adapter instanceof TwilioAdapter)) {
      log.warn({ callId, kind }, 'Twilio callback for a call with no Twilio account to check it against — refusing');
      return refuse(kind);
    }
    // Twilio signs every callback: an adapter that cannot check one (an unconfigured service
    // account) refuses it.
    const signed = adapter.verifyCarrierRequest({ method: 'POST', url: input.url, params: input.params, headers: input.headers });
    if (!signed) {
      log.warn({ callId, kind, accountMode: adapter.accountMode }, 'Twilio callback with a signature that does not verify — refusing');
      return refuse(kind);
    }

    const n = normalizeTwilioCallback(kind, input.params);
    if (kind === 'answer') {
      // Not replay-keyed (TW9): the bridge answers a leg once and a repeat gets the same plan.
      const event = twilioCallEvent(n, callId);
      const plan = event ? await bridge.answerCarrierCall(callId, event, PROVIDER) : null;
      if (!plan) return HANGUP;
      const twiml = adapter.generateAnswerResponse(callId, plan.streamUrl, {
        enableRecording: plan.enableRecording,
        ...(plan.recordingCallbackUrl ? { recordingCallbackUrl: plan.recordingCallbackUrl } : {}),
        ...(plan.maxDurationSeconds ? { recordingMaxLengthSeconds: plan.maxDurationSeconds, maxDurationSeconds: plan.maxDurationSeconds } : {}),
      });
      log.info({ callId, record: plan.enableRecording, accountMode: adapter.accountMode }, 'Twilio answer callback — streaming the call to the bridge');
      return { statusCode: 200, contentType: 'text/xml', body: twiml };
    }

    // A verified signature is non-empty (`verifyTwilioSignature` refuses one without).
    const key = twilioReplayKey(input.headers[TWILIO_SIGNATURE_HEADER] ?? '');
    if (!await bridge.claimCallbackNonce(callId, key)) {
      log.warn({ callId, kind }, 'Twilio callback whose signature this call has already seen (a replay) — refusing');
      return refuse(kind);
    }
    claimed = key;

    if (kind === 'status') {
      const event = twilioCallEvent(n, callId);
      log.info(
        // `sipResponseCode` (digits only when read): what Twilio sent on a Busy or No answer call.
        { callId, callStatus: n.callStatus, eventType: event?.eventType, sequenceNumber: n.sequenceNumber, sipResponseCode: n.sipResponseCode },
        'Twilio status callback received',
      );
      if (event) await bridge.handleCarrierStatus(callId, event, PROVIDER);
      return OK;
    }

    // The URL we store is built by us, only for a completed recording on this call's account.
    const recordingUrl = adapter.recordingUrlFromCallback(n);
    log.info(
      { callId, recordingStatus: n.recordingStatus, hasRecordingSid: n.recordingSid !== '', stored: recordingUrl !== null },
      'Twilio recording callback received',
    );
    // `live` (kept for the call's terminal write), `written` and `unchanged` (no row, another
    // carrier's, a URL already there, one not asked for) are done with; `failed` (the row could
    // not be read or written) is a fault: 503, the key given back, so Twilio's retry stores it.
    // The call stays in the recovery queue meanwhile (TW31), should every retry fail too.
    if (recordingUrl && await bridge.handleCarrierRecording(callId, PROVIDER, { recordingUrl, carrierCallId: n.callSid }) === 'failed') {
      throw new Error('Twilio recording URL could not be stored');
    }
    return OK;
  } catch (err) {
    log.error({ err, callId, kind }, 'Twilio callback failed');
    if (claimed !== null) await bridge.releaseCallbackNonce(callId, claimed);
    return twilioCallbackUnavailable(kind);
  }
}

/** Form params as one string per key (a repeated key keeps its first value). */
function formParams(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!body || typeof body !== 'object') return out;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
    else if (Array.isArray(v) && typeof v[0] === 'string') out[k] = v[0];
  }
  return out;
}

/** Each callback kind's route under the Twilio namespace, as the dial named it. */
const ROUTE_OF: Record<TwilioCallbackKind, CarrierCallbackRoute> = {
  answer: 'webrtc-answer',
  status: 'webrtc-status',
  recording: 'webrtc-recording',
};

/**
 * The URL Twilio was handed for this callback, and so the one it signed: rebuilt from env's base
 * by the dial's own builder, with the request's query as it arrived. Never a fragment: the
 * connection overrides the adapter adds as one (`withTwilioCallbackRetries`) are not signed, and
 * an HTTP request does not carry one; should a request line carry one anyway, it is dropped.
 * Null when `TWILIO_WEBHOOK_BASE_URL` is unset or not an absolute URL (no dial could have named it).
 */
export function twilioCallbackPublicUrl(
  base: string,
  kind: TwilioCallbackKind,
  callId: string,
  requestUrl: string,
): string | null {
  if (!base) return null;
  try {
    new URL(base);
  } catch {
    return null;
  }
  const hash = requestUrl.indexOf('#');
  const path = hash >= 0 ? requestUrl.slice(0, hash) : requestUrl;
  const q = path.indexOf('?');
  return carrierCallbackUrl(base, ROUTE_OF[kind], callId, q >= 0 ? path.slice(q) : '');
}

/** Register Twilio's outbound callback routes (TW9). */
export function registerTwilioWebhookRoutes(
  app: FastifyInstance,
  opts: {
    webrtcBridge: WebRtcBridgeManager | null | undefined;
    /** The media-worker forwarder, read per request (set once the cluster starts); null in one process. */
    forwarder: () => TwilioCallbackForwarder | null;
    /** `TWILIO_WEBHOOK_BASE_URL`; read per request (tests set it). */
    webhookBaseUrl?: () => string;
  },
): void {
  const baseUrl = opts.webhookBaseUrl ?? (() => config.telephony.twilio?.webhookBaseUrl ?? '');
  const route = (kind: TwilioCallbackKind, path: string): void => {
    app.post(path, async (
      request: FastifyRequest<{ Params: { callId: string }; Querystring: { token?: string; w?: string } }>,
      reply: FastifyReply,
    ) => {
      const send = (a: TwilioCallbackAnswer) => reply.code(a.statusCode).type(a.contentType).send(a.body);
      const { callId } = request.params;
      const bridge = opts.webrtcBridge;
      if (!bridge) return send(refuse(kind));
      const url = twilioCallbackPublicUrl(baseUrl(), kind, callId, request.url);
      if (!url) {
        log.error({ callId, kind }, 'TWILIO_WEBHOOK_BASE_URL is not set: a Twilio callback cannot be verified — refusing');
        return send(refuse(kind));
      }
      const input: TwilioCallbackInput = {
        kind,
        callId,
        token: typeof request.query?.token === 'string' ? request.query.token : undefined,
        url,
        params: formParams(request.body),
        headers: twilioSignatureHeaders(request.headers),
      };
      const forwarder = opts.forwarder();
      const hint = typeof request.query?.w === 'string' ? request.query.w : undefined;
      const forwarded = forwarder ? await forwarder({ ...input, hint }) : null;
      return send(forwarded ?? await handleTwilioCallback(bridge, input));
    });
  };
  route('answer', `/twilio/${ROUTE_OF.answer}/:callId`);
  route('status', `/twilio/${ROUTE_OF.status}/:callId`);
  route('recording', `/twilio/${ROUTE_OF.recording}/:callId`);
}
