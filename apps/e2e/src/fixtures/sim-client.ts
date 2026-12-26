/**
 * The specs' handle on the simulator's control API (`/_sim/*`): script the customer, read what
 * the vendors received.
 */
import { urls } from '../env.js';
import type { SimCall } from '../sim/voicelink.js';
import type { Persona, PersonaName } from '../sim/personas.js';
import type { SimPlivoAccount, SimPlivoRequest } from '../sim/plivo.js';
import type { SimTwilioAccount } from '../sim/twilio.js';
import type { FaultVendor, SentMail } from '../sim/vendors.js';
import type { SimIdentityInput, SimIntegrationRequest, SimRefusal, SimRunStart, SimSend } from '../sim/integrations.js';
import type {
  SimAutomation, SimAutomationChange, SimAutomationInput, SimAutomationRun, SimDelivery, SimEvent, SimRunStatus, SimRunStepChange, SimTamper,
} from '../sim/integrations-events.js';
import type {
  SimConnection, SimConnectionInput, SimMessage, SimMessageFailureCode, SimMessageStatus, SimSendFailure, SimTemplate, SimTemplateInput,
} from '../sim/integrations-messaging.js';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${urls.sim}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && res.status !== 404) throw new Error(`sim ${method} ${path} -> ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

export const sim = {
  reset: () => call<{ ok: true }>('POST', '/_sim/reset'),
  /** Register a console sign-in (email + password) with the fake Firebase. */
  registerUser: (email: string, password: string, displayName?: string) =>
    call<{ localId: string }>('POST', '/_sim/firebase/users', { email, password, displayName }),
  /**
   * An ID token for `email`, for API calls made as that console user. Without `password` the
   * user must be registered already (their password is not touched). `signedInAgoSeconds` makes it
   * a token of a sign-in that long ago, refreshed since.
   */
  idToken: async (email: string, password?: string, signedInAgoSeconds?: number) => {
    const { idToken, error } = await call<{ idToken?: string; error?: string }>('POST', '/_sim/firebase/token', { email, password, signedInAgoSeconds });
    if (!idToken) throw new Error(`sim: no ID token for ${email}: ${error ?? 'unknown'}`);
    return idToken;
  },
  /** The code last texted to a mobile number (E.164) and not used yet; null when there is none. */
  smsCode: async (number: string) =>
    (await call<{ code: string | null }>('GET', `/_sim/firebase/sms?to=${encodeURIComponent(number)}`)).code,
  /** The run's seed (what `random` customers draw from) and the persona table. */
  health: () => call<{ seed: number; personas: Record<string, PersonaName> }>('GET', '/_sim/health'),
  /** The calls the carriers placed or took, to `number` only when given, placed at or after `since` (ms) when given. */
  calls: async (number?: string, since?: number) => {
    const q = new URLSearchParams();
    if (number) q.set('number', number);
    if (since) q.set('since', String(since));
    const qs = q.toString();
    return (await call<{ calls: SimCall[] }>('GET', `/_sim/calls${qs ? `?${qs}` : ''}`)).calls;
  },
  /** The customer hangs up the live call to `number`. */
  hangup: async (number: string) => (await call<{ ok: boolean }>('POST', `/_sim/calls/${encodeURIComponent(number)}/hangup`)).ok,
  /** An `on_cue` customer (suffix 09) still ringing answers now. False when no such call rings. */
  answer: async (number: string) => (await call<{ ok: boolean }>('POST', `/_sim/calls/${encodeURIComponent(number)}/answer`)).ok,
  /** Every customer still on a call hangs up (the suite does this after each test). */
  hangupAll: async () => (await call<{ hungUp: number }>('POST', '/_sim/calls/hangup-all')).hungUp,
  setPersona: (number: string, persona: PersonaName, opts: Omit<Persona, 'name'> = {}) =>
    call<{ ok: true }>('POST', '/_sim/personas', { number, persona, ...opts }),
  /** A Plivo account of its own on the simulated Plivo, with `numbers` numbers (default 2). */
  createPlivoAccount: async (numbers?: number) =>
    (await call<{ account: SimPlivoAccount }>('POST', '/_sim/plivo/accounts', numbers === undefined ? {} : { numbers })).account,
  /** Every request a Plivo account received (create-call, cancel, hangup, …), oldest first. */
  plivoRequests: async (authId: string) =>
    (await call<{ requests: SimPlivoRequest[] }>('GET', `/_sim/plivo/requests?authId=${encodeURIComponent(authId)}`)).requests,
  /** The address Plivo rings for a call to `number` (E.164), token included: what only the carrier should know. */
  plivoAnswerUrl: async (number: string) => (await call<{ answerUrl: string }>('GET', `/_sim/plivo/answer-url?number=${encodeURIComponent(number)}`)).answerUrl,
  /** A Twilio account of its own on the simulated Twilio, with `numbers` numbers (default 2). */
  createTwilioAccount: async (numbers?: number) =>
    (await call<{ account: SimTwilioAccount }>('POST', '/_sim/twilio/accounts', numbers === undefined ? {} : { numbers })).account,
  /**
   * A customer rings `to` (E.164, a Plivo or Twilio number linked to inbound) from `from`; they
   * talk until they hang up (`talkMs`, or `sim.hangup(from)`) or the server ends the call.
   */
  ringInbound: async (from: string, to: string, opts: { talkMs?: number } = {}) => {
    const r = await call<{ call?: SimCall; error?: string }>('POST', '/_sim/inbound', { from, to, ...opts });
    return r.call!;
  },
  /** The next `times` requests to a vendor are answered `status` (cleared after each test). */
  failVendor: (vendor: FaultVendor, status: number, times = 1) =>
    call<{ ok: true }>('POST', '/_sim/faults', { vendor, status, times }),
  /** The next `times` dials on a carrier are answered `status` (Plivo and Twilio: on one account). */
  failDials: (carrier: 'voicelink' | 'plivo' | 'twilio', status: number, times = 1, account?: string) =>
    call<{ ok: true }>('POST', '/_sim/faults', { vendor: carrier, status, times, ...(account ? { account } : {}) }),
  /** How many requests each vendor refused because a spec made it. */
  faultHits: async () => (await call<{ hits: Record<FaultVendor, number> }>('GET', '/_sim/faults')).hits,
  clearFaults: () => call<{ ok: true }>('DELETE', '/_sim/faults'),
  /** What every call's analysis says from now on, over the canned one (cleared after each test). */
  scriptAnalysis: (answer: { common?: Record<string, unknown>; custom?: Record<string, unknown>; style?: Record<string, unknown> }) =>
    call<{ ok: true }>('POST', '/_sim/ai/answer', answer),
  mail: async (to: string) => (await call<{ messages: SentMail[] }>('GET', `/_sim/mail?to=${encodeURIComponent(to)}`)).messages,
  s3Keys: async (bucket = 'e2e-bucket') => (await call<{ keys: string[] }>('GET', `/_sim/s3?bucket=${bucket}`)).keys,
  /** What MagickVoice's `/me` answers for `apiKey`: an identity, or a scripted refusal. */
  registerIntegrationKey: (apiKey: string, input: SimIdentityInput & { refusal?: SimRefusal } = {}) =>
    call<{ ok: true }>('POST', '/_sim/integrations/keys', { apiKey, ...input }),
  /** Every request MagickVoice's API received, the key as its prefix only. */
  integrationRequests: async () =>
    (await call<{ requests: SimIntegrationRequest[] }>('GET', '/_sim/integrations/requests')).requests,
  /** Add a connection to the MagickVoice account behind `apiKey` (a registered key). */
  addIntegrationConnection: async (apiKey: string, connection: SimConnectionInput) =>
    (await call<{ connection: SimConnection }>('POST', '/_sim/integrations/connections', { apiKey, ...connection })).connection,
  /** Add a WhatsApp template to the MagickVoice account behind `apiKey`. */
  addIntegrationTemplate: async (apiKey: string, template: SimTemplateInput) =>
    (await call<{ template: SimTemplate }>('POST', '/_sim/integrations/templates', { apiKey, ...template })).template,
  /** Sends left on that account before `402 insufficient_credits` (null: unlimited). */
  setIntegrationCredits: (apiKey: string, credits: number | null) =>
    call<{ ok: true }>('POST', '/_sim/integrations/credits', { apiKey, credits }),
  /**
   * Answer the next send on that account `failure` instead, once: a 429 `rate_limited` (with
   * `Retry-After`), a 503 or a 500 (none stored under the key), or a stored 422 `rejected_by_provider`.
   */
  failNextIntegrationSend: (apiKey: string, failure: SimSendFailure) =>
    call<{ ok: true }>('POST', '/_sim/integrations/send-failures', { apiKey, failure }),
  /** Every `POST /messages` MagickVoice received (optionally one key's, by its 15-character prefix): body, `Idempotency-Key`, answer. */
  integrationSends: async (keyPrefix?: string) =>
    (await call<{ sends: SimSend[] }>('GET', `/_sim/integrations/sends${keyPrefix ? `?keyPrefix=${encodeURIComponent(keyPrefix)}` : ''}`)).sends,
  integrationMessage: async (id: string) =>
    (await call<{ message?: SimMessage }>('GET', `/_sim/integrations/messages/${encodeURIComponent(id)}`)).message ?? null,
  /** Move a message on, as WhatsApp's callbacks would (forward only; `failed` with a failure code). */
  setIntegrationMessageStatus: async (id: string, status: SimMessageStatus, failure?: SimMessageFailureCode) =>
    (await sim.moveIntegrationMessage(id, status, { failure, deliver: false })).message,
  /**
   * Move a message on and record MagickVoice's `message.<status>` event; with a webhook set on its
   * account, the event is delivered, signed, before this resolves (unless `deliver: false`).
   */
  moveIntegrationMessage: (id: string, status: SimMessageStatus, opts: { failure?: SimMessageFailureCode; deliver?: boolean } = {}) =>
    call<{ message: SimMessage; event: SimEvent | null; delivery: SimDelivery | null }>(
      'POST', `/_sim/integrations/messages/${encodeURIComponent(id)}/status`, { status, ...opts }),
  /** Add an automation (on `external.event`, `active` unless said) to the account behind `apiKey`. */
  addIntegrationAutomation: async (apiKey: string, automation: SimAutomationInput) =>
    (await call<{ automation: SimAutomation }>('POST', '/_sim/integrations/automations', { apiKey, ...automation })).automation,
  /** An automation changed in MagickVoice (its name, status, or how it stands: `ready`, `problems`). */
  editIntegrationAutomation: async (apiKey: string, id: string, change: SimAutomationChange) =>
    (await call<{ automation: SimAutomation }>('PATCH', `/_sim/integrations/automations/${encodeURIComponent(id)}`, { apiKey, ...change })).automation,
  /** Where MagickVoice posts that account's events and the secret it signs them with (null: none). */
  setIntegrationWebhook: (apiKey: string, webhook: { url: string; secret: string } | null) =>
    call<{ ok: true }>('POST', '/_sim/integrations/webhook', webhook === null ? { apiKey, url: null } : { apiKey, ...webhook }),
  /** Every `POST /automations/{id}/runs` MagickVoice received (optionally one key's): body, `Idempotency-Key`, answer. */
  integrationRunStarts: async (keyPrefix?: string) =>
    (await call<{ runs: SimRunStart[] }>('GET', `/_sim/integrations/runs${keyPrefix ? `?keyPrefix=${encodeURIComponent(keyPrefix)}` : ''}`)).runs,
  integrationRun: async (id: string) =>
    (await call<{ run?: SimAutomationRun }>('GET', `/_sim/integrations/automation-runs/${encodeURIComponent(id)}`)).run ?? null,
  /** How a run of a described automation stands: its steps, and until when it waits. No event is sent for it. */
  reportIntegrationRunSteps: async (id: string, steps: SimRunStepChange[], waitingUntil: string | null = null) =>
    (await call<{ run: SimAutomationRun }>(
      'POST', `/_sim/integrations/automation-runs/${encodeURIComponent(id)}/steps`, { steps, waiting_until: waitingUntil })).run,
  /** End a run and record its `automation_run.finished`; delivered as a message's event is. */
  finishIntegrationRun: (id: string, status: SimRunStatus, opts: { error?: { code: string; message: string }; steps?: SimRunStepChange[]; deliver?: boolean } = {}) =>
    call<{ run: SimAutomationRun; event: SimEvent; delivery: SimDelivery | null }>(
      'POST', `/_sim/integrations/automation-runs/${encodeURIComponent(id)}/finish`, { status, ...opts }),
  integrationEvents: async () => (await call<{ events: SimEvent[] }>('GET', '/_sim/integrations/events')).events,
  /** Deliver a recorded event to its account's webhook, signed, or spoiled (`body` changed after signing, `wrong_secret`). */
  deliverIntegrationEvent: async (eventId: string, tamper?: SimTamper) =>
    (await call<{ delivery: SimDelivery }>('POST', `/_sim/integrations/events/${encodeURIComponent(eventId)}/deliver`, tamper ? { tamper } : {})).delivery,
  /** Every POST made to a webhook, with the server's answer. */
  integrationDeliveries: async () => (await call<{ deliveries: SimDelivery[] }>('GET', '/_sim/integrations/deliveries')).deliveries,
  /** POST delivery `seq` again, its bytes and headers verbatim. */
  replayIntegrationDelivery: async (seq: number) =>
    (await call<{ delivery: SimDelivery }>('POST', `/_sim/integrations/deliveries/${seq}/replay`)).delivery,
  carrierRequests: async () =>
    (await call<{ requests: Array<{ route: string; status: number; body?: Record<string, string> }> }>('GET', '/_sim/carrier/requests')).requests,
};

/** The link in the newest mail to `to` that matches `pattern` (an invite's /join/<token>). */
export async function linkInMail(to: string, pattern = /https?:\/\/\S+\/join\/[\w-]+/): Promise<string | null> {
  const messages = await sim.mail(to);
  for (const m of [...messages].reverse()) {
    const hit = pattern.exec(m.text) ?? pattern.exec(m.html);
    if (hit) return hit[0];
  }
  return null;
}
