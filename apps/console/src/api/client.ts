import { getAuth } from 'firebase/auth';
import { CLIENT_HEADERS } from '../config';
import { captureApiError } from './error-analytics';
import { clearSessionStart } from '../utils/session';
import { isLoginPath, sessionExpiredLoginUrl, type SessionEndReason } from '../utils/returnPath';
import { parseApiErrorBody } from '@magick-agency/web-ui/apiErrorBody';
import { retryAfterSecondsFromUnknown } from '../utils/poll-backoff';
import { errorCode, errorStatus } from '../utils/agencyErrors';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { emitTenantAccessSignal, noteTenantAccessHeader } from './tenantAccessSignal';

export class ApiError extends Error {
  /**
   * Server-side correlation id (from the `x-request-id` header, falling back to
   * the body `requestId`). Set for masked errors so users can quote it to
   * support. Also embedded in `message` for masked errors so it survives the
   * hook layer (which reduces errors to `.message`) — see `@magick-agency/web-ui/errors`.
   */
  public readonly requestId?: string;

  /** Whether the backend returned a masked/generic body (no actionable detail). */
  public readonly isMasked: boolean;

  /**
   * Seconds until a 429 may be retried. Taken from `Retry-After`, the server's
   * `retryAfter` body field, or `"Try again in N seconds"`. Poll loops must
   * honour this rather than charging the tenant+API-key budget at cadence.
   */
  public readonly retryAfterSeconds?: number;

  constructor(
    public statusCode: number,
    public details?: unknown,
    requestId?: string,
    retryAfterSeconds?: number,
  ) {
    // Prefer the header-provided id, then the body field. Message order
    // (field-level problems before a generic `message`) lives in
    // `parseApiErrorBody`, shared with the super-admin client.
    const parsedBody = parseApiErrorBody(
      statusCode,
      details,
      requestId ? new Headers({ 'x-request-id': requestId }) : null,
    );
    super(parsedBody.message);
    this.name = 'ApiError';
    this.requestId = parsedBody.requestId;
    this.isMasked = parsedBody.isMasked;
    const parsed = retryAfterSeconds
      ?? retryAfterSecondsFromUnknown(statusCode, details, parsedBody.baseMessage)
      ?? undefined;
    this.retryAfterSeconds = parsed;
  }
}

/**
 * Which notice the sign-in page shows after a 401 (SEC21): `session_revoked` (the person signed out
 * of every device, or was removed from their last organisation) is "signed out", `session_too_old`
 * (the sign-in is older than the server's maximum age, `AUTH_SESSION_MAX_AGE_HOURS`, 30 days by
 * default, SEC24) is "too old", so the page does not blame the six-hour timer (SEC33); a sign-in
 * made the wrong way for this person (docs/mobile-number-sign-in.md MN18) names the right one; anything
 * else (a token that no longer verifies) "expired".
 */
export function sessionEndReason(details: unknown): SessionEndReason {
  const code = details && typeof details === 'object' ? (details as { code?: unknown }).code : undefined;
  if (code === 'session_revoked') return 'signed_out';
  if (code === 'session_too_old') return 'too_old';
  if (code === 'phone_sign_in_required') return 'use_phone';
  if (code === 'email_sign_in_required') return 'use_email';
  return 'expired';
}

export async function apiFetch<T>(
  url: string,
  options: RequestInit = {},
  tenantId?: string,
  accountId?: string,
): Promise<T> {
  const auth = getAuth();
  const user = auth.currentUser;
  const token = user ? await user.getIdToken() : null;

  const headers: Record<string, string> = {
    ...CLIENT_HEADERS,
    ...((options.headers as Record<string, string>) || {}),
  };

  // Only set Content-Type for requests that have a body
  if (options.body) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  }

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (tenantId) {
    headers['X-Tenant-Id'] = tenantId;
  }
  if (accountId) {
    headers['X-Account-Id'] = accountId;
  }

  const res = await fetch(url, { ...options, headers });

  if (!res.ok) {
    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = { message: res.statusText };
    }
    // The backend echoes the correlation id on every response header; prefer it
    // over the body field so we still have it even if the body fails to parse.
    const requestId = res.headers.get('x-request-id') ?? undefined;
    const retryAfterSeconds = retryAfterSecondsFromUnknown(
      res.status,
      details,
      undefined,
      res.headers.get('Retry-After') ?? res.headers.get('retry-after'),
    ) ?? undefined;
    captureApiError(url, res);
    // A 401 means the session is no longer valid (e.g. backend-enforced 6-hour
    // expiry). Clear the session, sign out of Firebase, and bounce to login so
    // the user must re-authenticate. Guard against redirect loops on either
    // sign-in page — `isLoginPath`, not `startsWith('/login')`, because the agency
    // door does not share that prefix and a reload there would wipe the form and
    // hide the real error. See `utils/returnPath`.
    if (res.status === 401) {
      clearSessionStart();
      try { await auth.signOut(); } catch { /* */ }
      if (!isLoginPath(window.location.pathname)) {
        // Carries where they were, so re-authentication returns them there
        // instead of dumping everyone on `/app`.
        window.location.href = sessionExpiredLoginUrl(sessionEndReason(details));
      }
    }
    signalTenantAccess(res, tenantId, details);
    throw new ApiError(res.status, details, requestId, retryAfterSeconds);
  }

  signalTenantAccess(res, tenantId);
  if (res.status === 204) return undefined as T;
  return res.json();
}

/**
 * Tell `TenantAccessContext` what a response says about the tenant's account access
 * (docs/tenant-access.md TA14, TA16): a change in the `x-tenant-access` header, and a 423
 * `tenant_read_only` refusal (`body`, the parsed error body), which is said even when the header did
 * not change, since the session may still think the account is active (TA5, TA40). `apiFetch` calls
 * it on every answer; a request that cannot use `apiFetch` (a multipart upload, a blob) calls it too.
 */
export function signalTenantAccess(res: Response, tenantId: string | null | undefined, body?: unknown): void {
  const header = readTenantAccessHeader(res);
  noteTenantAccessHeader(header, tenantId ?? null);
  if (!res.ok && isTenantReadOnlyError({ statusCode: res.status, details: body })) emitTenantAccessSignal(header, tenantId ?? null);
}

/**
 * The `x-tenant-access` header, or null. Read as the literal name so the server's CORS guard test
 * (`cors.test.ts` (e)) sees it against `CORS_EXPOSED_HEADERS`. A stubbed response with no headers
 * reads as none.
 */
function readTenantAccessHeader(res: Response): string | null {
  try {
    return res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-tenant-access') : null;
  } catch {
    return null;
  }
}

/**
 * Whether an error is the server refusing a write because the tenant's account is on hold
 * (423 `tenant_read_only`, docs/tenant-access.md TA5).
 */
export function isTenantReadOnlyError(err: unknown): boolean {
  // Read by shape (`utils/agencyErrors`): an `ApiError`, or anything carrying its fields.
  return errorStatus(err) === 423 && errorCode(err) === 'tenant_read_only';
}

/**
 * What a catch path shows: the hold's refusal (`TENANT_ACCESS_REFUSAL_MESSAGE`) for a write the
 * account hold refused, whatever the path would otherwise say; else `otherwise`, a line or a
 * function of the error (for a path that words the error's code its own way).
 */
export function apiErrorMessage(err: unknown, otherwise: string | ((err: unknown) => string)): string {
  if (isTenantReadOnlyError(err)) return TENANT_ACCESS_REFUSAL_MESSAGE;
  return typeof otherwise === 'function' ? otherwise(err) : otherwise;
}
