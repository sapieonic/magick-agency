import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import { isUnsafeCorePath } from '../proxy/safe-core-path.js';
import {
  TENANT_HEADER, ACCOUNT_HEADER, ORIGINATOR_HEADER, PROVEN_CAMPAIGN_HEADER, TEMPLATE_APPLY_HEADER, provenCampaignProof,
  templateApplyHeaderValue,
} from './middleware/headers.js';
import type { TemplateSourceRefs } from '../agency/campaign-templates/template-source.js';
import { resolveCoreRoute } from './core-owners.js';

/*
 * `callCore`: how the public API layer's handlers reach the internal handler instance
 * (decision B16). The agency handler modules (`core-handlers.ts`) are registered on a
 * PRIVATE Fastify instance that is never listened on and is not part of the app's route
 * table; {@link callCore} runs them in-process through `inject` — no socket, no API key,
 * no service token.
 *
 * The public handlers keep their own validation, RBAC, behavioural-capability checks and
 * enrichment, and `callCore` gives them a stable request/response shape:
 *  - the query encoding (`new URLSearchParams(req.query)`, so an array value arrives
 *    comma-joined);
 *  - the body gate: a body (and a JSON content type) is sent only for POST/PUT/PATCH and
 *    only when truthy;
 *  - JSON on both sides, so a handler's `Date` reaches the caller as an ISO string;
 *  - `rawResponse` (a Buffer), and text for a non-JSON body; {@link callCoreStream} for a body
 *    that must not be held whole (a recording, docs/security.md SEC84);
 *  - the tenancy header contract: `x-mgkvc-tenant` / `x-mgkvc-account` (the private
 *    instance refuses a request without either — see `core-handlers.ts`);
 *  - the traversal refusal (`isUnsafeCorePath`), answered with a fixed 400.
 *
 * There is no transport, so there are no retries, no client span, no proxy metrics and no
 * transport error to mask.
 */

const log = createChildLogger({ component: 'core-dispatch' });

const UNSAFE_CORE_PATH_BODY = {
  error: 'Bad Request',
  message: 'Invalid path: traversal segments are not allowed',
} as const;

/** One in-process call into the internal handler instance. */
export interface CoreCallRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The handler's path under `/api/v1`, already interpolated (e.g. `/agency-campaigns/<id>/stats`). */
  path: string;
  body?: unknown;
  query?: Record<string, string>;
  tenantId: string;
  accountId?: string;
  /** Sent as `x-mgkvc-originator`, which the handlers read with `getOriginator`. */
  originator?: string;
  /** When true, return the raw response body as a Buffer. */
  rawResponse?: boolean;
  /** Extra request headers a handler reads (e.g. `range` on the recording stream). */
  headers?: Record<string, string>;
  /**
   * The campaign this request has ALREADY proved the caller owns — through a full
   * `GET /agency-campaigns/:id` (the feature gate and `requireOwned`, tenant AND
   * account) with these same `tenantId`/`accountId`. Sent as
   * `x-mgkvc-proven-campaign`, carrying this call's tenant and account with it
   * (`provenCampaignProof`), which the spine's two page reads honour for the campaign
   * in their path under their own tenant and account and no other, skipping their own
   * gate and ownership read.
   *
   * Only for a caller that has just made that probe on the same request: the CSV
   * export's page loop, which would otherwise repeat the flag read and the campaign
   * read on every one of up to 100 pages. A caller that sets it without the probe
   * reads a campaign's attempts with no ownership check at all, so
   * `test/unit/api/core-dispatch.test.ts` pins its call sites.
   */
  provenCampaignId?: string;
  /**
   * A campaign template's apply (CT16) only: the templates its campaign PATCH writes, sent as
   * `x-mgkvc-template-apply` so the internal PATCH handler stores the campaign's `template_source`
   * in the settings' own transaction. `test/unit/api/core-dispatch.test.ts` pins its one caller.
   */
  templateApply?: TemplateSourceRefs;
}

export interface CoreCallResult {
  status: number;
  body: unknown;
  headers: Headers;
}

let coreApp: FastifyInstance | null = null;

/** Called once by `agencyPlugin` with the private instance built by `buildCoreHandlers`. */
export function setCoreHandlers(app: FastifyInstance | null): void {
  coreApp = app;
}

export function getCoreHandlers(): FastifyInstance | null {
  return coreApp;
}

/**
 * One internal request as `callCore` hands it to the internal instance: everything it
 * built (the URL with its query, the tenancy headers it wrote, the JSON payload). Plain
 * data, so it can be run in another process (`docs/scaling.md` §3.4).
 */
export interface CoreInjectArgs {
  method: CoreCallRequest['method'];
  url: string;
  headers: Record<string, string>;
  payload?: string;
}

export interface CoreInjectResult {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  rawPayload: Buffer;
}

/**
 * Decides where an internal request runs. `local` runs it on this process's instance.
 * Unset (one process): every request runs locally, exactly as `app.inject` always did.
 * With media workers, the primary installs one that forwards a session-owned request to
 * the worker that owns the session (`core-owners.ts`).
 */
export type CoreInjector = (
  args: CoreInjectArgs,
  local: (args: CoreInjectArgs) => Promise<CoreInjectResult>,
) => Promise<CoreInjectResult>;

let coreInjector: CoreInjector | null = null;

export function setCoreInjector(injector: CoreInjector | null): void {
  coreInjector = injector;
}

/** Run an internal request on `app` (this process's internal instance). */
export async function injectLocal(app: FastifyInstance, args: CoreInjectArgs): Promise<CoreInjectResult> {
  const res = await app.inject({
    method: args.method,
    url: args.url,
    headers: args.headers,
    ...(args.payload !== undefined ? { payload: args.payload } : {}),
  });
  return { statusCode: res.statusCode, headers: res.headers, rawPayload: res.rawPayload };
}

/**
 * Run the internal handler for `req` and return its status, body and headers: in-process,
 * or, with media workers, in the worker that owns the request's session (`CoreInjector`).
 *
 * Throws when the handler table was never built (a wiring defect).
 */
export async function callCore(req: CoreCallRequest): Promise<CoreCallResult> {
  const built = buildCoreInject(req);
  if ('refused' in built) return built.refused;
  const { app, args } = built;
  const local = (a: CoreInjectArgs): Promise<CoreInjectResult> => injectLocal(app, a);
  const res = coreInjector ? await coreInjector(args, local) : await local(args);

  const outHeaders = toHeaders(res.headers);
  let body: unknown;
  if (req.rawResponse) {
    body = res.rawPayload;
  } else if (outHeaders.get('content-type')?.includes('application/json')) {
    body = JSON.parse(res.rawPayload.toString('utf8'));
  } else {
    body = res.rawPayload.toString('utf8');
  }
  return { status: res.statusCode, body, headers: outHeaders };
}

/** An internal answer whose body is a stream: read as it is written, never accumulated. */
export interface CoreStreamResult {
  status: number;
  headers: Headers;
  /**
   * The handler's body as it writes it, with back-pressure (the handler's writes wait while this
   * is not read). Destroying it before its end ends the handler's response too, so the handler's
   * own source (a carrier's recording body) is released at once.
   */
  body: Readable;
}

/**
 * {@link callCore} for an answer that must not be held in memory whole: a recording's bytes
 * (docs/security.md SEC84). The same request building, tenancy headers and path refusal; the
 * answer comes back as soon as the handler sends its headers, its body a stream (light-my-request's
 * `payloadAsStream`). Runs on this process's instance only: the media-worker injector forwards a
 * request as one buffered IPC message, so a route streamed here must be classified `none` in
 * `core-owners.ts` (it is checked, and a session-owned route throws, a wiring defect). The
 * caller owns `body`: pipe it to the client, or destroy it.
 */
export async function callCoreStream(req: Omit<CoreCallRequest, 'rawResponse'>): Promise<CoreStreamResult> {
  const built = buildCoreInject(req);
  if ('refused' in built) {
    const headers = new Headers(built.refused.headers);
    headers.set('content-type', 'application/json');
    return { status: built.refused.status, headers, body: Readable.from([Buffer.from(JSON.stringify(built.refused.body))]) };
  }
  const { app, args } = built;
  const owner = resolveCoreRoute(args.method, args.url);
  if (owner && owner.owner !== 'none') {
    throw new Error(`callCoreStream: ${args.method} ${req.path} is owned by a session (${owner.owner}) and cannot be streamed`);
  }
  const res = await app.inject({
    method: args.method,
    url: args.url,
    headers: args.headers,
    ...(args.payload !== undefined ? { payload: args.payload } : {}),
    payloadAsStream: true,
  });
  const body = res.stream();
  // The handler's response (light-my-request's) does not hear its reader go away: end it when
  // the stream is destroyed before its end, so the handler's source is released with it.
  const handlerResponse = (res.raw as { res?: { destroy?: (err?: Error) => void } }).res;
  body.once('close', () => {
    if (!body.readableEnded) handlerResponse?.destroy?.();
  });
  return { status: res.statusCode, headers: toHeaders(res.headers), body };
}

function toHeaders(raw: CoreInjectResult['headers']): Headers {
  const out = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) out.append(name, String(v));
    else out.set(name, String(value));
  }
  return out;
}

/** The internal request `callCore` sends for `req`, or the fixed answer that refuses it unsent. */
function buildCoreInject(
  req: Omit<CoreCallRequest, 'rawResponse'>,
): { app: FastifyInstance; args: CoreInjectArgs } | { refused: CoreCallResult } {
  if (isUnsafeCorePath(req.path)) {
    log.warn({ path: req.path, tenantId: req.tenantId }, 'Rejected path-escaping core path');
    return { refused: { status: 400, body: { ...UNSAFE_CORE_PATH_BODY }, headers: new Headers() } };
  }
  const app = coreApp;
  if (!app) throw new Error('internal handlers are not registered (agencyPlugin did not build them)');

  const queryString = req.query ? '?' + new URLSearchParams(req.query).toString() : '';
  // Tenancy comes from the typed arguments only (the tenant context at every call site),
  // never from the extra headers: the three identity headers (and the ownership-proof
  // header) are dropped from them before the context's values are written, so a
  // forwarded header can neither name another tenant, supply an account the context
  // lacks, nor claim an ownership proof nobody made.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    const lower = name.toLowerCase();
    if (
      lower === TENANT_HEADER || lower === ACCOUNT_HEADER || lower === ORIGINATOR_HEADER
      || lower === PROVEN_CAMPAIGN_HEADER || lower === TEMPLATE_APPLY_HEADER
    ) continue;
    headers[name] = value;
  }
  headers[TENANT_HEADER] = req.tenantId;
  if (req.accountId) headers[ACCOUNT_HEADER] = req.accountId;
  if (req.originator) headers[ORIGINATOR_HEADER] = req.originator;
  // Bound to this call's tenant and account, which the page read checks against its own.
  if (req.provenCampaignId) {
    headers[PROVEN_CAMPAIGN_HEADER] = provenCampaignProof(req.tenantId, req.accountId, req.provenCampaignId);
  }
  if (req.templateApply) headers[TEMPLATE_APPLY_HEADER] = templateApplyHeaderValue(req.templateApply);

  const sendsBody = Boolean(req.body) && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH');
  if (sendsBody) headers['content-type'] = 'application/json';

  // A forwarded client body nested deep enough (thousands of levels — the parser accepts
  // it) overflows `JSON.stringify`'s recursion with a RangeError, which surfaced as a
  // masked 500. It is the caller's malformed input: a fixed 400, the way the path check
  // above answers (`test/integration/load/hostile-input-fuzz.test.ts`).
  let payload: string | undefined;
  if (sendsBody) {
    try {
      payload = JSON.stringify(req.body);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      return {
        refused: {
          status: 400,
          body: { error: 'Bad Request', message: 'The request body is nested too deeply.' },
          headers: new Headers({ 'content-type': 'application/json' }),
        },
      };
    }
  }

  return {
    app,
    args: {
      method: req.method,
      url: `/api/v1${req.path}${queryString}`,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    },
  };
}

/** A {@link callCore} request whose tenancy is the request's tenant context. */
export type ForwardedCoreCall = Omit<CoreCallRequest, 'tenantId' | 'accountId'>;

/**
 * The plain pass-through: run the internal handler with the request's tenant context
 * (`request.tenantId` / `request.accountId`, never a client header) and answer with its
 * status and body unchanged.
 *
 * Built over a dispatcher so a suite that replaces {@link callCore} builds the same
 * pass-through over its double (`forwardCoreVia(double)`); the exported
 * {@link forwardCore} is over `callCore` itself. Every call site passes a `path:` object
 * literal, which `test/unit/api/core-dispatch.test.ts` resolves against the internal route
 * table exactly as it does `callCore`'s.
 */
export function forwardCoreVia(dispatch: (req: CoreCallRequest) => Promise<CoreCallResult>) {
  return async function forwardCore(
    request: FastifyRequest,
    reply: FastifyReply,
    call: ForwardedCoreCall,
  ): Promise<FastifyReply> {
    const result = await dispatch({ ...call, tenantId: request.tenantId!, accountId: request.accountId });
    return reply.code(result.status).send(result.body);
  };
}

export const forwardCore = forwardCoreVia(callCore);
