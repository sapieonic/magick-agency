/**
 * The shape check for the scope headers (`X-Tenant-Id`, `X-Account-Id`), one answer for both route
 * plugins: the agency plugin runs it as its first preHandler (`rejectMalformedTenantHeader`), and
 * `tenantContextMiddleware` runs it before any lookup, so a platform route and an agency route answer
 * a malformed id the same way (400, the same body).
 *
 * A header must be the hyphenated 8-4-4-4-12 form (`UUID_RE`, either case; the middleware then
 * lower-cases it, which makes it canonical). Postgres also reads `{…}`, the hyphen-less form and
 * hyphens after any group of four as the same uuid, so without this a membership lookup on such a
 * spelling succeeds while every string comparison and in-memory key downstream (the tenant access
 * gate, the membership cache key, an account seat) misses: the gate read a held tenant as active.
 * No client sends another spelling: the console, super-admin and the agent app send the ids the
 * API gave them.
 */
import type { FastifyRequest } from 'fastify';
import { UUID_RE } from '../../utils/uuid.js';

export interface MalformedScopeHeaderAnswer {
  status: 400;
  body: { error: 'Bad Request'; message: string };
}

const SCOPE_HEADERS = [
  ['x-tenant-id', 'X-Tenant-Id'],
  ['x-account-id', 'X-Account-Id'],
] as const;

/**
 * The refusal for the first scope header that is present and not a hyphenated uuid; null when both
 * are absent, empty or well-formed (absent is the middleware's own question: its 400 for a missing
 * `X-Tenant-Id`).
 */
export function malformedScopeHeader(headers: FastifyRequest['headers']): MalformedScopeHeaderAnswer | null {
  for (const [name, label] of SCOPE_HEADERS) {
    const value = headers[name];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !UUID_RE.test(value)) {
      return { status: 400, body: { error: 'Bad Request', message: `${label} must be a UUID` } };
    }
  }
  return null;
}
