/**
 * The account-hold signal (docs/tenant-access.md TA14, TA16): how a response tells the console the
 * tenant's access may have changed, with no socket of its own.
 *
 * `apiFetch` (and every raw-fetch request, through `signalTenantAccess` in `client.ts`) emits when a
 * tenant-scoped answer carries an `x-tenant-access` value other than the
 * last one it saw for that tenant, and on every 423 `tenant_read_only` refusal. The one listener
 * is `TenantAccessContext`, which compares what the signal says with the session's view and, when
 * they differ, re-reads the session (`GET /auth/me`) once, debounced.
 *
 * - `header`: the raw header value (`active` or `read_only; v=<version>`), or null for a refusal
 *   that carried none (the 423 says "on hold" but no version).
 * - `tenantId`: the tenant the request was scoped to (`X-Tenant-Id`), or null when it was sent
 *   without one. The context ignores a signal for a tenant other than the one on screen.
 */
export interface TenantAccessSignal {
  header: string | null;
  tenantId: string | null;
}

type Listener = (signal: TenantAccessSignal) => void;

const listeners = new Set<Listener>();

/** The last header value seen per tenant (`''` for a request sent without one). */
const lastSeen = new Map<string, string | null>();

export function emitTenantAccessSignal(header: string | null, tenantId: string | null = null): void {
  for (const listener of [...listeners]) {
    try {
      listener({ header, tenantId });
    } catch {
      // One listener's failure must not keep the signal from the others, or break the request.
    }
  }
}

export function onTenantAccessSignal(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Record a response's header for its tenant and emit only when it changed. A response with no
 * header (an unscoped route, an old server) says nothing and is not recorded.
 */
export function noteTenantAccessHeader(header: string | null, tenantId: string | null): void {
  if (header === null) return;
  const key = tenantId ?? '';
  if (lastSeen.has(key) && lastSeen.get(key) === header) return;
  lastSeen.set(key, header);
  emitTenantAccessSignal(header, tenantId);
}

/**
 * Forget the value last seen for a tenant, so the next answer carrying it signals again. Called
 * when the session read a signal asked for failed: the same header would otherwise never ask
 * again, and the hold on screen would stay stale.
 */
export function forgetTenantAccessHeader(tenantId: string | null): void {
  lastSeen.delete(tenantId ?? '');
}

/** Tests only: forget every value seen and every listener. */
export function resetTenantAccessSignal(): void {
  lastSeen.clear();
  listeners.clear();
}
