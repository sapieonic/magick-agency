import { UUID_RE } from '../utils/uuid.js';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { malformedScopeHeader } from './middleware/scope-header-shape.js';

/**
 * Refuse a malformed id in a route param BEFORE it reaches a `$n::uuid` / `uuid[]` cast.
 *
 * The baseline types these ids `UUID`, so a non-UUID value is a Postgres `22P02` — a 500
 * for what is a caller's typo. Each route family names, per param, the answer its route
 * gives for an id it cannot find, so a malformed id is indistinguishable from an unknown one (the id is not a capability; whether a well-formed id exists is not the
 * caller's business either).
 *
 * Registered as a preHandler in the wrapper scope `agencyPlugin` gives each family, so it
 * runs ahead of that family's own session → tenant-context → RBAC hooks, and the route files
 * need no id checks of their own. An unauthenticated caller with a malformed id therefore learns only
 * that the id is malformed, which says nothing about anybody's data.
 */
export { UUID_RE };

export interface MalformedIdAnswer {
  status: number;
  body: Record<string, unknown>;
}

export function rejectMalformedIdParams(
  answers: Readonly<Record<string, MalformedIdAnswer>>,
  opts: {
    /**
     * Apply only to routes whose registered URL starts with this (e.g. the campaign routes
     * of a plugin that also serves `/ingest/jobs/:id`, where the same param name means a
     * different object with a different not-found answer).
     */
    onlyUnder?: string;
  } = {},
): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (opts.onlyUnder && !(request.routeOptions.url ?? '').startsWith(opts.onlyUnder)) return undefined;
    return refuseMalformed(answers, request, reply);
  };
}

/** The first malformed param named in `answers` gets its answer; none: undefined (the request goes on). */
function refuseMalformed(answers: Readonly<Record<string, MalformedIdAnswer>>, request: FastifyRequest, reply: FastifyReply) {
  const params = (request.params ?? {}) as Record<string, unknown>;
  for (const [name, answer] of Object.entries(answers)) {
    const value = params[name];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !UUID_RE.test(value)) {
      return reply.code(answer.status).send(answer.body);
    }
  }
  return undefined;
}

/**
 * `X-Tenant-Id` and `X-Account-Id` must be hyphenated UUIDs before `tenantContextMiddleware`
 * passes them to a lookup (a `uuid` column; a malformed value is a `22P02` → 500, and another
 * spelling Postgres accepts, such as `{…}`, slips past every string comparison downstream).
 * Refused as the caller's error, alongside that middleware's own 400 for a missing header.
 * Absent is left to the middleware, which answers it.
 *
 * The check and its answer are `malformedScopeHeader`, which the middleware runs too, so the
 * platform routes answer a malformed id exactly as these do. Here it runs first, ahead of the
 * session, so an agency route answers it even to an unauthenticated caller.
 */
export function rejectMalformedTenantHeader(): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const refusal = malformedScopeHeader(request.headers);
    if (refusal) return reply.code(refusal.status).send(refusal.body);
    return undefined;
  };
}
