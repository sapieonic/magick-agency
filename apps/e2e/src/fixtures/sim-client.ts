/**
 * The specs' handle on the simulator's control API (`/_sim/*`): script the customer, read what
 * the vendors received.
 */
import { urls } from '../env.js';
import type { PersonaName, SimCall } from '../sim/voicelink.js';
import type { SentMail } from '../sim/vendors.js';
import type { SimIdentityInput, SimIntegrationRequest, SimRefusal, SimSend } from '../sim/integrations.js';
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
   * user must be registered already (their password is not touched).
   */
  idToken: async (email: string, password?: string) => {
    const { idToken, error } = await call<{ idToken?: string; error?: string }>('POST', '/_sim/firebase/token', { email, password });
    if (!idToken) throw new Error(`sim: no ID token for ${email}: ${error ?? 'unknown'}`);
    return idToken;
  },
  calls: async (number?: string) =>
    (await call<{ calls: SimCall[] }>('GET', `/_sim/calls${number ? `?number=${encodeURIComponent(number)}` : ''}`)).calls,
  /** The customer hangs up the live call to `number`. */
  hangup: async (number: string) => (await call<{ ok: boolean }>('POST', `/_sim/calls/${encodeURIComponent(number)}/hangup`)).ok,
  /** Every customer still on a call hangs up (the suite does this after each test). */
  hangupAll: async () => (await call<{ hungUp: number }>('POST', '/_sim/calls/hangup-all')).hungUp,
  setPersona: (number: string, persona: PersonaName, opts: { ringMs?: number; talkMs?: number } = {}) =>
    call<{ ok: true }>('POST', '/_sim/personas', { number, persona, ...opts }),
  clearPersonas: () => call<{ ok: true }>('DELETE', '/_sim/personas'),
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
    (await call<{ message: SimMessage }>('POST', `/_sim/integrations/messages/${encodeURIComponent(id)}/status`, { status, failure })).message,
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
