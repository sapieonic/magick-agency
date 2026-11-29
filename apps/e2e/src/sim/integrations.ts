/**
 * MagickVoice's public v1 API, as far as Agency calls it in phase 1: `GET /integrations/v1/me`
 * (docs/integrations.md §3). Mounted on the simulator under {@link INTEGRATIONS_API_PREFIX}, so
 * the server reaches it through its own setting (`AGENCY_MAGICKVOICE_BASE_URL`) and the real
 * fetch transport, never the in-process fake.
 *
 * It answers as MagickVoice does:
 *  - a key the spec registered (`POST /_sim/integrations/keys`): `200` with that key's identity,
 *    in MagickVoice's shape (its whole governance catalogue as `capabilities`, dotted keys);
 *  - a key registered with a refusal: that refusal's v1 envelope and status, with the message
 *    MagickVoice sends (a revoked key, a disabled integration, an account it cannot act in, …);
 *  - any other key, or no `Authorization: Bearer mvk_live_…`: `401 unauthenticated`;
 *  - any other path under the prefix: `404 not_found`.
 * Every answer carries `X-Request-Id`. Each request is recorded with its key's prefix only.
 */
import type { ServerResponse } from 'node:http';

/** Where the simulator mounts the API: the server's base URL is `<sim>` + this. */
export const INTEGRATIONS_API_PREFIX = '/mv';

const KEY = /^mvk_live_[0-9a-f]{40}$/;
const PREFIX_LENGTH = 15;

/** The governance catalogue as MagickVoice answers it for a tenant with integrations on. */
export const SIM_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  calls: true,
  'calls.analytics': true,
  'calls.recording': true,
  'calls.dialer': false,
  'calls.dialer.analytics': false,
  sip: false,
  messaging: true,
  'messaging.whatsapp': true,
  'messaging.telegram': true,
  'messaging.email': true,
  'messaging.whatsapp_personal': false,
  'messaging.whatsapp_personal_groups': false,
  ivr: true,
  campaigns: true,
  scheduling: true,
  automations: true,
  'automations.branching': false,
  knowledge_bases: false,
  escalation: false,
  integrations: true,
});

/** The v1 refusals a spec can script, with the status and message MagickVoice sends. */
export const SIM_REFUSALS = {
  revoked: { status: 401, code: 'unauthenticated', message: 'This integration key has been revoked.' },
  disabled: { status: 401, code: 'unauthenticated', message: 'This integration is disabled or has been deleted.' },
  access_changed: { status: 403, code: 'permission_denied', message: 'This integration cannot act in its account right now.' },
  capability_disabled: { status: 403, code: 'capability_disabled', message: 'Integrations are not enabled for this account.' },
  rate_limited: { status: 429, code: 'rate_limited', message: 'Too many requests for this key. Try again later.' },
  unavailable: { status: 503, code: 'service_unavailable', message: 'The service is temporarily unavailable. Try again shortly.' },
} as const;
export type SimRefusal = keyof typeof SIM_REFUSALS;

export interface SimIdentityInput {
  integration?: { id: string; name: string };
  account?: { id: string; name: string };
  tenant?: { id: string; name: string };
  scopes?: string[];
  capabilities?: Record<string, boolean>;
}

export interface SimIntegrationRequest {
  method: string;
  path: string;
  /** The bearer key's first characters (`mvk_live_` and six hex), or null without one. */
  keyPrefix: string | null;
  status: number;
}

interface Registered {
  identity: Required<SimIdentityInput> & { keyId: string };
  refusal: SimRefusal | null;
}

export class IntegrationsApiSim {
  readonly requests: SimIntegrationRequest[] = [];
  private readonly keys = new Map<string, Registered>();
  private seq = 0;

  reset(): void {
    this.requests.length = 0;
    this.keys.clear();
  }

  /** What `/me` answers for `apiKey`: an identity, or a refusal (`refusal`). */
  register(apiKey: string, input: SimIdentityInput & { refusal?: SimRefusal | null }): void {
    if (!KEY.test(apiKey)) throw new Error('e2e sim: an integration key is mvk_live_ and 40 lowercase hex characters');
    if (input.refusal && !Object.hasOwn(SIM_REFUSALS, input.refusal)) throw new Error(`e2e sim: unknown refusal ${input.refusal}`);
    this.seq += 1;
    this.keys.set(apiKey, {
      identity: {
        integration: input.integration ?? { id: `int_${this.seq}`, name: 'Agency link' },
        account: input.account ?? { id: `acc_${this.seq}`, name: 'Collections' },
        tenant: input.tenant ?? { id: `ten_${this.seq}`, name: 'Acme' },
        scopes: input.scopes ?? ['messaging.send', 'messaging.read'],
        capabilities: input.capabilities ?? { ...SIM_CAPABILITIES },
        keyId: `key_${this.seq}`,
      },
      refusal: input.refusal ?? null,
    });
  }

  /** `path` is below {@link INTEGRATIONS_API_PREFIX}. */
  handle(method: string, path: string, authorization: string | undefined, res: ServerResponse): void {
    const requestId = `req_sim_${this.requests.length + 1}`;
    const bearer = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1] ?? null;
    const answer = (status: number, body: unknown) => {
      this.requests.push({ method, path, keyPrefix: bearer ? bearer.slice(0, PREFIX_LENGTH) : null, status });
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': requestId });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, code: string, message: string) =>
      answer(status, { error: { code, message, request_id: requestId } });

    if (method !== 'GET' || path !== '/integrations/v1/me') return refuse(404, 'not_found', 'No such endpoint.');
    if (!bearer || !KEY.test(bearer)) {
      return refuse(401, 'unauthenticated', 'Provide a valid integration key as "Authorization: Bearer mvk_live_…".');
    }
    const known = this.keys.get(bearer);
    if (!known) return refuse(401, 'unauthenticated', 'A valid integration key is required.');
    if (known.refusal) {
      const { status, code, message } = SIM_REFUSALS[known.refusal];
      return refuse(status, code, message);
    }
    const { identity } = known;
    answer(200, {
      integration: identity.integration,
      key: { id: identity.keyId, prefix: bearer.slice(0, PREFIX_LENGTH) },
      scopes: identity.scopes,
      account: identity.account,
      tenant: identity.tenant,
      capabilities: identity.capabilities,
    });
  }
}
