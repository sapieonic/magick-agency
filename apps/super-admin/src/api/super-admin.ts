import { API_BASE, CLIENT_HEADERS } from '../config';
import { parseApiErrorBody } from '@magick-agency/web-ui/apiErrorBody';
import type { Account, CreateAccountBody, CreateAccountResponse } from '@magick-agency/contracts/api/platform/auth';
import type {
  SuperAdminLoginResponse,
  SuperAdminMfaEnrolStartResponse,
  SuperAdminMfaEnrolConfirmResponse,
  SuperAdminMfaVerifyResponse,
  SuperAdminSessionRefreshResponse,
  SuperAdminChangePasswordResponse,
  ResetSuperAdminMfaBody,
  SuperAdminTenant,
  SuperAdminTenantDetail,
  SuperAdminUser,
  SuperAdmin,
  SuperAdminAuditListParams,
  SuperAdminAuditListResponse,
  CreateTenantBody,
  CreateTenantResponse,
  AddUserToTenantBody,
  AddUserToTenantResponse,
  ChangeMembershipRoleBody,
  ChangeMembershipRoleResponse,
  RevokeMembershipResponse,
  AccountConcurrencyAllocation,
  AccountConcurrencyDetail,
  TenantAccountWithConcurrency,
  UpdateAccountConcurrencyBody,
  FeatureFlagCatalogResponse,
  FeatureFlagResolveResponse,
  UpsertFlagOverrideBody,
  DeleteFlagOverrideBody,
  BulkFlagOverrideResult,
  PhoneNumber,
  TelephonyProvider as ContractTelephonyProvider,
  TenantPhoneAssignment,
  PhoneNumberDetailResponse,
  CreatePhoneNumberBody,
  PinPhoneNumberBody,
  PinPhoneNumberResponse,
  UpdatePhoneNumberBody,
  AssignPhoneNumberBody,
  SuperAdminTenantAccess,
  SuperAdminTenantAccessImpact,
  SuperAdminTenantDiallingPolicy,
  UpdateTenantDiallingPolicyBody,
  SetTenantAccessBody,
  SetTenantAccessResponse,
  RestoreTenantAccessBody,
  RestoreTenantAccessResponse,
  SuperAdminTenantRetention,
  SetTenantRetentionBody,
} from '@magick-agency/contracts/api/platform/super-admin';
import type {
  CustomerErasureResponse,
  SuperAdminCustomerErasureRequest,
} from '@magick-agency/contracts/api/agency/customer-erasure';
import type {
  AgencyAccountSettingsResponse,
  UpdateAgencyAccountSettingsBody,
} from '@magick-agency/contracts/api/platform/settings';
import type { UsageCountsQuery, UsageCountsResponse } from '@magick-agency/contracts/api/platform/super-admin-usage';
import type {
  CreateTelephonyCredentialBody,
  RotateTelephonyCredentialSecretBody,
  SetTelephonyCredentialConcurrencyBody,
  TelephonyCredential,
  TelephonyCredentialDetailResponse,
  TelephonyCredentialProvidersResponse,
  TelephonyCredentialResponse,
  TelephonyCredentialSyncNumbersResponse,
  TelephonyCredentialsResponse,
  UpdateTelephonyCredentialBody,
} from '@magick-agency/contracts/api/platform/super-admin-telephony-credentials';
import type {
  CreateGossipTrunkBody,
  GossipTrunk,
  GossipTrunkResponse,
  GossipTrunksResponse,
  GossipTrunkSyncResponse,
  MoveNumberToTrunkBody,
  MoveNumberToTrunkResponse,
  UpdateGossipTrunkBody,
} from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import type {
  PhoneNumberInboundResponse,
  TelephonyCredentialInboundHealthResponse,
  TelephonyCredentialInboundRepointResponse,
  TelephonyCredentialInboundResponse,
} from '@magick-agency/contracts/api/platform/super-admin-inbound';

const SA_TOKEN_KEY = 'sa_token';
const SA_BASE = `${API_BASE}/super-admin`;

function getToken(): string | null {
  return sessionStorage.getItem(SA_TOKEN_KEY);
}

export function setToken(token: string): void {
  sessionStorage.setItem(SA_TOKEN_KEY, token);
}

export function clearToken(): void {
  sessionStorage.removeItem(SA_TOKEN_KEY);
}

export function hasToken(): boolean {
  return !!sessionStorage.getItem(SA_TOKEN_KEY);
}

/**
 * A session lasts an hour and can be refreshed for up to 12 hours from the sign-in
 * (docs/security.md SEC48). While the admin is using the console, the token is swapped for a
 * fresh one once less than this is left, so a working admin is not signed out; an admin away
 * for longer than the token has left is.
 */
export const SESSION_REFRESH_WHEN_LEFT_MS = 45 * 60 * 1000;
/** A new or changed super-admin password's least length (docs/security.md SEC49). */
export const SUPER_ADMIN_PASSWORD_MIN = 12;

/** Matches the server's cap (`SESSION_MAX_AGE_SECONDS`): past it, both steps again. */
export const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** `exp` and `auth_time` (seconds) read from the stored token, unverified; null if not a JWT. */
export function readSessionTimes(token: string | null = getToken()): { exp: number; authTime: number } | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(json) as { exp?: unknown; auth_time?: unknown };
    if (typeof claims.exp !== 'number' || typeof claims.auth_time !== 'number') return null;
    return { exp: claims.exp, authTime: claims.auth_time };
  } catch {
    return null;
  }
}

let refreshing: Promise<void> | null = null;

/**
 * Refreshes the session when it is due (SEC48): less than {@link SESSION_REFRESH_WHEN_LEFT_MS}
 * left, not yet expired, and the sign-in under 12 hours old. One refresh at a time; a failed
 * refresh is left alone (the next request's 401 sends the admin to sign in).
 */
export function maybeRefreshSession(nowMs: number = Date.now()): Promise<void> {
  const times = readSessionTimes();
  if (!times || refreshing) return refreshing ?? Promise.resolve();
  const left = times.exp * 1000 - nowMs;
  const due = left > 0 && left < SESSION_REFRESH_WHEN_LEFT_MS
    && nowMs - times.authTime * 1000 < SESSION_MAX_AGE_MS;
  if (!due) return Promise.resolve();
  refreshing = refreshSession()
    .then(() => undefined, () => undefined)
    .finally(() => { refreshing = null; });
  return refreshing;
}

/**
 * Build an `Error` from a non-ok super-admin response. For masked errors (same
 * contract as the customer API client) the support correlation id is embedded
 * in the message so the shared display primitives can render it as a copyable
 * chip; validation/business errors keep their original message untouched.
 */
export class SuperAdminApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly details: unknown,
    message: string,
  ) {
    super(message);
    this.name = 'SuperAdminApiError';
  }
}

function saError(res: Response, details: unknown): SuperAdminApiError {
  // Field-level `details` / `issues` beat a generic top-level `message`, and
  // masked bodies carry the request id: the console's `ApiError` reads the
  // same way, through the same helper.
  const { message } = parseApiErrorBody(res.status, details, res.headers);
  return new SuperAdminApiError(res.status, details, message);
}

export async function saFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  // A request is the admin at work: keep the session going (SEC48). Runs beside this request,
  // which goes out on the current token (still valid: it is refreshed well before it ends).
  void maybeRefreshSession();
  const token = getToken();
  const headers: Record<string, string> = {
    ...CLIENT_HEADERS,
    ...((options.headers as Record<string, string>) || {}),
  };
  if (options.body) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401) {
    clearToken();
    window.location.href = '/login';
    throw new Error('Session expired');
  }

  if (!res.ok) {
    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = { message: res.statusText };
    }
    throw saError(res, details);
  }

  if (res.status === 204) return undefined as T;
  return res.json();
}

// ── Auth ──────────────────────────────────────────────────

/**
 * A sign-in step: no session yet, so not `saFetch` (whose 401 means "session ended" and sends
 * the browser to /login). Throws {@link SuperAdminApiError}, its `details` carrying the server's
 * `code` (`mfa_challenge_expired`, `sign_in_locked`, `mfa_unavailable`).
 */
async function signInStep<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${SA_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...CLIENT_HEADERS },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = { message: res.statusText };
    }
    const { message } = parseApiErrorBody(res.status, details, res.headers, 'Login failed');
    throw new SuperAdminApiError(res.status, details, message);
  }

  return res.json();
}

/** Step one (docs/security.md SEC44): email and password earn a five-minute challenge. */
export async function superAdminLogin(email: string, password: string): Promise<SuperAdminLoginResponse> {
  return signInStep('/login', { email, password });
}

/** Enrolment (SEC40): a new authenticator secret for an admin without two-step sign-in. */
export async function startMfaEnrolment(challengeToken: string): Promise<SuperAdminMfaEnrolStartResponse> {
  return signInStep('/login/mfa/enrol', { challenge_token: challengeToken });
}

/** Enrolment's first code: the session, and the ten recovery codes, shown this once. */
export async function confirmMfaEnrolment(challengeToken: string, code: string): Promise<SuperAdminMfaEnrolConfirmResponse> {
  return signInStep('/login/mfa/enrol/confirm', { challenge_token: challengeToken, code });
}

/** Step two (SEC41, SEC43): a six-digit code or a recovery code. */
export async function verifyMfa(
  challengeToken: string,
  proof: { code: string } | { recovery_code: string },
): Promise<SuperAdminMfaVerifyResponse> {
  return signInStep('/login/mfa/verify', { challenge_token: challengeToken, ...proof });
}

/**
 * Signs out on the server (SEC47): every session of this admin ends. Best effort and never
 * redirects: the caller clears the token whatever happens here.
 */
export async function superAdminLogout(): Promise<void> {
  const token = getToken();
  if (!token) return;
  try {
    await fetch(`${SA_BASE}/logout`, {
      method: 'POST',
      headers: { ...CLIENT_HEADERS, Authorization: `Bearer ${token}` },
    });
  } catch {
    // Offline: the token still ends within the hour.
  }
}

/** A fresh session token (SEC48); stored when it comes. Never redirects. */
export async function refreshSession(): Promise<void> {
  const token = getToken();
  if (!token) return;
  const res = await fetch(`${SA_BASE}/session/refresh`, {
    method: 'POST',
    headers: { ...CLIENT_HEADERS, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new SuperAdminApiError(res.status, null, 'Session refresh failed');
  const body = (await res.json()) as Partial<SuperAdminSessionRefreshResponse>;
  // Only if the admin did not sign out (or in again) while this was on its way.
  if (body.token && getToken() === token) setToken(body.token);
}

export async function getSuperAdminMe(): Promise<{ admin: SuperAdmin }> {
  return saFetch(`${SA_BASE}/me`);
}

// ── Tenants ───────────────────────────────────────────────

export async function listTenants(): Promise<{ tenants: SuperAdminTenant[] }> {
  return saFetch(`${SA_BASE}/tenants`);
}

export async function getTenantDetail(id: string): Promise<SuperAdminTenantDetail> {
  return saFetch(`${SA_BASE}/tenants/${id}`);
}

export async function createTenant(data: CreateTenantBody): Promise<CreateTenantResponse> {
  return saFetch(`${SA_BASE}/tenants`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function addUserToTenant(tenantId: string, data: AddUserToTenantBody): Promise<AddUserToTenantResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/users`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

/** NEW: change a membership's role. */
export async function changeMembershipRole(
  tenantId: string,
  membershipId: string,
  data: ChangeMembershipRoleBody,
): Promise<ChangeMembershipRoleResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/memberships/${membershipId}/role`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

/** NEW: revoke a membership; the server also closes its campaign staffing. */
export async function revokeMembership(tenantId: string, membershipId: string): Promise<RevokeMembershipResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/memberships/${membershipId}`, { method: 'DELETE' });
}

// ── Tenant access (docs/tenant-access.md) ───────────────

/** The tenant's access row, internal note included; `level` is `active` when there is no hold. */
export async function getTenantAccess(tenantId: string): Promise<SuperAdminTenantAccess> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/access`);
}

/** What a hold would touch now: the counts the form's confirm shows. */
export async function getTenantAccessImpact(tenantId: string): Promise<SuperAdminTenantAccessImpact> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/access/impact`);
}

/** Put the account on hold, or change the hold's text (`since` is kept). */
export async function setTenantAccess(tenantId: string, body: SetTenantAccessBody): Promise<SetTenantAccessResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/access`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/** Restore full access. Nothing is resumed: paused campaigns stay paused. */
export async function restoreTenantAccess(
  tenantId: string,
  body: RestoreTenantAccessBody,
): Promise<RestoreTenantAccessResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/access/restore`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ── Dialling policy (docs/security.md SEC19) ────────────

/** The tenant's calling ceiling, allowed countries and highest pause limit: in effect, the platform's, and its own. */
export async function getTenantDiallingPolicy(tenantId: string): Promise<SuperAdminTenantDiallingPolicy> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/dialling-policy`);
}

/** Change it (a key left out stays; null is the platform's). Audited with the reason. */
export async function updateTenantDiallingPolicy(
  tenantId: string,
  body: UpdateTenantDiallingPolicyBody,
): Promise<SuperAdminTenantDiallingPolicy> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/dialling-policy`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

// ── Customer data (docs/security.md §6) ───────────────

/** How long the tenant's customer data is kept: its own period or the deployment's. */
export async function getTenantRetention(tenantId: string): Promise<SuperAdminTenantRetention> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/retention`);
}

/** Set the tenant's own period, or null to follow the deployment's. */
export async function setTenantRetention(tenantId: string, body: SetTenantRetentionBody): Promise<SuperAdminTenantRetention> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/retention`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/** Erase one number's data across the tenant, and keep it off every campaign unless `add_to_dnc` is false. */
export async function eraseTenantNumber(tenantId: string, body: SuperAdminCustomerErasureRequest): Promise<CustomerErasureResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/erasures`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ── Users ─────────────────────────────────────────────────

export async function listAllUsers(): Promise<{ users: SuperAdminUser[] }> {
  return saFetch(`${SA_BASE}/users`);
}

// ── Account Concurrency ──────────────────────────────────

/**
 * Add an account to a tenant. A refusal throws with the server's sentence
 * (409 `account_name_taken`, 404 for an unknown tenant).
 */
export async function createTenantAccount(tenantId: string, name: string): Promise<Account> {
  const body: CreateAccountBody = { name };
  const res = await saFetch<CreateAccountResponse>(`${SA_BASE}/tenants/${tenantId}/accounts`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return res.account;
}

export async function getTenantAccounts(tenantId: string): Promise<TenantAccountWithConcurrency[]> {
  const res = await saFetch<{ accounts: TenantAccountWithConcurrency[] }>(`${SA_BASE}/tenants/${tenantId}/accounts`);
  return res.accounts;
}

export async function updateAccountConcurrency(
  tenantId: string,
  accountId: string,
  maxConcurrentCalls: number,
): Promise<unknown> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/accounts/${accountId}/concurrency`, {
    method: 'PUT',
    body: JSON.stringify({ max_concurrent_calls: maxConcurrentCalls }),
  });
}

export async function getAccountConcurrency(
  tenantId: string,
  accountId: string,
): Promise<AccountConcurrencyDetail> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/accounts/${accountId}/concurrency`);
}

export async function updateProviderConcurrency(
  tenantId: string,
  accountId: string,
  body: Extract<UpdateAccountConcurrencyBody, { mode: string }>,
): Promise<AccountConcurrencyAllocation> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/accounts/${accountId}/concurrency`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

// ── Per-account settings (NEW, plan) ────────────────

export async function getAccountSettings(
  tenantId: string,
  accountId: string,
): Promise<AgencyAccountSettingsResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/accounts/${accountId}/settings`);
}

export async function updateAccountSettings(
  tenantId: string,
  accountId: string,
  body: UpdateAgencyAccountSettingsBody,
): Promise<AgencyAccountSettingsResponse> {
  return saFetch(`${SA_BASE}/tenants/${tenantId}/accounts/${accountId}/settings`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

// ── Usage counts (NEW, plan) ────────────────────────

export async function getUsageCounts(query: UsageCountsQuery): Promise<UsageCountsResponse> {
  const qs = new URLSearchParams({ from: query.from, to: query.to });
  if (query.tenant_id) qs.set('tenant_id', query.tenant_id);
  if (query.account_id) qs.set('account_id', query.account_id);
  return saFetch(`${SA_BASE}/usage?${qs.toString()}`);
}

// ── Feature flags ────────────────────────────────────────

export async function getFeatureFlagCatalog(): Promise<FeatureFlagCatalogResponse> {
  return saFetch(`${SA_BASE}/feature-flags`);
}

export async function resolveFeatureFlags(
  tenantId: string,
  accountId?: string,
): Promise<FeatureFlagResolveResponse> {
  const params = new URLSearchParams({ tenant_id: tenantId });
  if (accountId) params.set('account_id', accountId);
  return saFetch(`${SA_BASE}/feature-flags/resolve?${params.toString()}`);
}

export async function putFeatureFlagOverride(
  flagKey: string,
  body: UpsertFlagOverrideBody,
): Promise<unknown> {
  return saFetch(`${SA_BASE}/feature-flags/${encodeURIComponent(flagKey)}/overrides`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function deleteFeatureFlagOverride(
  flagKey: string,
  body: DeleteFlagOverrideBody,
): Promise<unknown> {
  return saFetch(`${SA_BASE}/feature-flags/${encodeURIComponent(flagKey)}/overrides`, {
    method: 'DELETE',
    body: JSON.stringify(body),
  });
}

export async function bulkFeatureFlagOverride(
  flagKey: string,
  body: { tenant_ids: string[]; value: unknown; reason?: string | null },
): Promise<BulkFlagOverrideResult> {
  return saFetch(`${SA_BASE}/feature-flags/${encodeURIComponent(flagKey)}/overrides/bulk`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ── Password ─────────────────────────────────────────────

/**
 * Changes the admin's own password. Every other session ends (SEC47); this one goes on with the
 * new token the server returns.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<SuperAdminChangePasswordResponse> {
  const res = await saFetch<SuperAdminChangePasswordResponse>(`${SA_BASE}/change-password`, {
    method: 'PUT',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
  if (res?.token) setToken(res.token);
  return res;
}

// ── Admins ────────────────────────────────────────────────

export async function listAdmins(): Promise<{ admins: SuperAdmin[] }> {
  return saFetch(`${SA_BASE}/admins`);
}

export async function createAdmin(data: { email: string; password: string; name: string }): Promise<{ admin: SuperAdmin }> {
  return saFetch(`${SA_BASE}/admins`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function removeAdmin(id: string): Promise<{ success: boolean }> {
  return saFetch(`${SA_BASE}/admins/${id}`, { method: 'DELETE' });
}

export async function reactivateAdmin(id: string): Promise<{ admin: SuperAdmin }> {
  return saFetch(`${SA_BASE}/admins/${id}/reactivate`, { method: 'POST' });
}

export async function resetAdminPassword(
  id: string,
  body: { admin_password: string; new_password: string },
): Promise<{ success: boolean }> {
  return saFetch(`${SA_BASE}/admins/${id}/password`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/** Turns another admin's two-step sign-in off (SEC46): they set it up again at their next sign-in. */
export async function resetAdminMfa(id: string, body: ResetSuperAdminMfaBody): Promise<{ success: boolean }> {
  return saFetch(`${SA_BASE}/admins/${id}/mfa/reset`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ── Audit ─────────────────────────────────────────────────

export async function listAuditLog(
  params: SuperAdminAuditListParams = {},
): Promise<SuperAdminAuditListResponse> {
  const qs = new URLSearchParams();
  qs.set('limit', String(params.limit ?? 50));
  qs.set('offset', String(params.offset ?? 0));
  if (params.actor) qs.set('actor', params.actor);
  if (params.action) qs.set('action', params.action);
  if (params.resource_type) qs.set('resource_type', params.resource_type);
  if (params.resource_id) qs.set('resource_id', params.resource_id);
  if (params.q) qs.set('q', params.q);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  return saFetch(`${SA_BASE}/audit?${qs.toString()}`);
}

// ── Telephony providers (read-only) ──────────────────────

/** The capability fields of a provider row (contract `TelephonyProvider`): optional, an older server omits them. */
type TelephonyProviderCapabilities = 'takes_tenant_credentials' | 'service_account' | 'tenant_accounts' | 'number_source' | 'supports_inbound';

/**
 * A telephony provider (no `live_transfer_enabled`: no AI escalation). Only the read survives:
 * the migrations seed the rows and the add-number form picks its id. The contract's shape, its
 * capability fields optional (an older server omits them).
 */
export type TelephonyProvider = Omit<ContractTelephonyProvider, TelephonyProviderCapabilities>
  & Partial<Pick<ContractTelephonyProvider, TelephonyProviderCapabilities>>;

export async function listTelephonyProviders(): Promise<TelephonyProvider[]> {
  const res = await saFetch<{ providers: TelephonyProvider[] }>(`${SA_BASE}/telephony-providers`);
  return res.providers;
}

// ── Phone Numbers ────────────────────────────────────────

export async function listPhoneNumbers(filters?: { provider_id?: string; status?: string }): Promise<PhoneNumber[]> {
  const params = new URLSearchParams();
  if (filters?.provider_id) params.set('provider_id', filters.provider_id);
  if (filters?.status) params.set('status', filters.status);
  const qs = params.toString();
  const res = await saFetch<{ phone_numbers: PhoneNumber[] }>(
    `${SA_BASE}/phone-numbers${qs ? `?${qs}` : ''}`,
  );
  return res.phone_numbers;
}

export async function getPhoneNumberDetail(id: string): Promise<PhoneNumberDetailResponse> {
  return saFetch(`${SA_BASE}/phone-numbers/${id}`);
}

export async function createPhoneNumber(data: CreatePhoneNumberBody): Promise<{ phone_number: PhoneNumber }> {
  return saFetch<{ phone_number: PhoneNumber }>(`${SA_BASE}/phone-numbers`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updatePhoneNumber(id: string, data: UpdatePhoneNumberBody): Promise<{ phone_number: PhoneNumber }> {
  return saFetch<{ phone_number: PhoneNumber }>(`${SA_BASE}/phone-numbers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function retirePhoneNumber(id: string): Promise<void> {
  await saFetch(`${SA_BASE}/phone-numbers/${id}`, { method: 'DELETE' });
}

export async function reactivatePhoneNumber(id: string): Promise<void> {
  await saFetch(`${SA_BASE}/phone-numbers/${id}/reactivate`, { method: 'POST' });
}

export async function deletePhoneNumber(id: string): Promise<void> {
  await saFetch(`${SA_BASE}/phone-numbers/${id}/delete`, { method: 'POST' });
}

/**
 * Move a number on the service's own carrier account onto a tenant's own account of the same
 * carrier (docs/carriers.md CR6): pinned to the credential and assigned to its tenant. One way.
 * Refusals carry a `PinPhoneNumberErrorCode` in `details.code` (`PinPhoneNumberError`).
 */
export async function pinPhoneNumber(id: string, data: PinPhoneNumberBody): Promise<PinPhoneNumberResponse> {
  return saFetch<PinPhoneNumberResponse>(`${SA_BASE}/phone-numbers/${id}/pin`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

/** Put a number on another SIP trunk (docs/gossip.md GS2). Refusals carry a `GossipTrunkErrorCode` in `details.code`. */
export async function moveNumberToTrunk(id: string, data: MoveNumberToTrunkBody): Promise<MoveNumberToTrunkResponse> {
  return saFetch<MoveNumberToTrunkResponse>(`${SA_BASE}/phone-numbers/${id}/trunk`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

// ── SIP trunks (docs/gossip.md GS7) ───────────────────────
// The password is only ever sent. Refusals carry a `GossipTrunkErrorCode` in `details.error`.

export async function listGossipTrunks(): Promise<GossipTrunksResponse> {
  return saFetch<GossipTrunksResponse>(`${SA_BASE}/gossip/trunks`);
}

export async function createGossipTrunk(data: CreateGossipTrunkBody): Promise<GossipTrunk> {
  return (await saFetch<GossipTrunkResponse>(`${SA_BASE}/gossip/trunks`, { method: 'POST', body: JSON.stringify(data) })).trunk;
}

export async function updateGossipTrunk(id: string, data: UpdateGossipTrunkBody): Promise<GossipTrunk> {
  return (await saFetch<GossipTrunkResponse>(`${SA_BASE}/gossip/trunks/${id}`, { method: 'PUT', body: JSON.stringify(data) })).trunk;
}

export async function deleteGossipTrunk(id: string): Promise<void> {
  await saFetch(`${SA_BASE}/gossip/trunks/${id}`, { method: 'DELETE' });
}

/** Every trunk to the edge again, changed or not; answers within about ten seconds. */
export async function sendGossipTrunksAgain(): Promise<GossipTrunkSyncResponse> {
  return saFetch<GossipTrunkSyncResponse>(`${SA_BASE}/gossip/trunks/sync`, { method: 'POST' });
}

export async function assignPhoneNumber(phoneNumberId: string, data: AssignPhoneNumberBody): Promise<void> {
  await saFetch(`${SA_BASE}/phone-numbers/${phoneNumberId}/assign`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function unassignPhoneNumber(phoneNumberId: string, tenantId: string): Promise<void> {
  await saFetch(`${SA_BASE}/phone-numbers/${phoneNumberId}/assign/${tenantId}`, {
    method: 'DELETE',
  });
}

export async function getTenantPhoneNumbers(tenantId: string): Promise<TenantPhoneAssignment[]> {
  const res = await saFetch<{ phone_numbers: TenantPhoneAssignment[] }>(
    `${SA_BASE}/tenants/${tenantId}/phone-numbers`,
  );
  return res.phone_numbers;
}

// ── Telephony credentials (per-tenant carrier accounts, BYOC) ─────────────
//
// The secret is write-only: these calls send it, nothing returns it (decision B20).

export async function listTelephonyCredentialProviders(): Promise<TelephonyCredentialProvidersResponse> {
  return saFetch<TelephonyCredentialProvidersResponse>(`${SA_BASE}/telephony-credential-providers`);
}

export async function listTelephonyCredentials(filters?: {
  tenant_id?: string; provider?: string; include_revoked?: boolean;
}): Promise<TelephonyCredential[]> {
  return (await listTelephonyCredentialsWithUsage(filters)).credentials;
}

/**
 * The credentials with the live calls each one's own cap counts now (CR13,
 * `concurrent_calls_in_use`, by id; best effort).
 */
export async function listTelephonyCredentialsWithUsage(filters?: {
  tenant_id?: string; provider?: string; include_revoked?: boolean;
}): Promise<TelephonyCredentialsResponse> {
  const params = new URLSearchParams();
  if (filters?.tenant_id) params.set('tenant_id', filters.tenant_id);
  if (filters?.provider) params.set('provider', filters.provider);
  if (filters?.include_revoked) params.set('include_revoked', 'true');
  const qs = params.toString();
  const res = await saFetch<TelephonyCredentialsResponse>(`${SA_BASE}/telephony-credentials${qs ? `?${qs}` : ''}`);
  return { credentials: res.credentials, concurrent_calls_in_use: res.concurrent_calls_in_use ?? {} };
}

/** Set (or clear, with null) the carrier account's own concurrency cap (CR13). */
export async function setTelephonyCredentialConcurrency(
  id: string, data: SetTelephonyCredentialConcurrencyBody,
): Promise<TelephonyCredential> {
  const res = await saFetch<TelephonyCredentialResponse>(`${SA_BASE}/telephony-credentials/${id}/concurrency`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
  return res.credential;
}

export async function getTelephonyCredential(id: string): Promise<TelephonyCredentialDetailResponse> {
  return saFetch<TelephonyCredentialDetailResponse>(`${SA_BASE}/telephony-credentials/${id}`);
}

export async function createTelephonyCredential(data: CreateTelephonyCredentialBody): Promise<TelephonyCredential> {
  const res = await saFetch<TelephonyCredentialResponse>(`${SA_BASE}/telephony-credentials`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  return res.credential;
}

export async function renameTelephonyCredential(id: string, data: UpdateTelephonyCredentialBody): Promise<TelephonyCredential> {
  const res = await saFetch<TelephonyCredentialResponse>(`${SA_BASE}/telephony-credentials/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
  return res.credential;
}

export async function rotateTelephonyCredentialSecret(id: string, data: RotateTelephonyCredentialSecretBody): Promise<TelephonyCredential> {
  const res = await saFetch<TelephonyCredentialResponse>(`${SA_BASE}/telephony-credentials/${id}/secret`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  return res.credential;
}

async function credentialAction(id: string, action: 'verify' | 'disable' | 'enable' | 'revoke'): Promise<TelephonyCredential> {
  const res = await saFetch<TelephonyCredentialResponse>(`${SA_BASE}/telephony-credentials/${id}/${action}`, {
    method: 'POST',
  });
  return res.credential;
}

/** Re-ask the carrier with the stored secret; a refusal marks it invalid. */
export async function verifyTelephonyCredential(id: string): Promise<TelephonyCredential> {
  return credentialAction(id, 'verify');
}

/** No new dials; calls in flight still hang up. */
export async function disableTelephonyCredential(id: string): Promise<TelephonyCredential> {
  return credentialAction(id, 'disable');
}

export async function enableTelephonyCredential(id: string): Promise<TelephonyCredential> {
  return credentialAction(id, 'enable');
}

/** Terminal. Refused while a campaign dials on it. */
export async function revokeTelephonyCredential(id: string): Promise<TelephonyCredential> {
  return credentialAction(id, 'revoke');
}

/**
 * Read the carrier account's numbers and make its voice numbers the tenant's: added,
 * reactivated, taken over from a revoked credential of the same account, retired (never
 * deleted), and the conflicts left alone. Only an `active`
 * credential syncs (409 `credential_not_active`).
 */
export async function syncTelephonyCredentialNumbers(id: string): Promise<TelephonyCredentialSyncNumbersResponse> {
  return saFetch<TelephonyCredentialSyncNumbersResponse>(`${SA_BASE}/telephony-credentials/${id}/sync-numbers`, {
    method: 'POST',
  });
}

// ── Inbound on a credential and its numbers (docs/inbound.md §8.1, IB6) ─────

/** The credential's inbound state (its inbound app on the carrier account) and its synced numbers' links. */
export async function getCredentialInbound(id: string): Promise<TelephonyCredentialInboundResponse> {
  return saFetch<TelephonyCredentialInboundResponse>(`${SA_BASE}/telephony-credentials/${id}/inbound`);
}

async function credentialInboundAction(id: string, action: 'enable' | 'disable'): Promise<TelephonyCredentialInboundResponse> {
  return saFetch<TelephonyCredentialInboundResponse>(`${SA_BASE}/telephony-credentials/${id}/inbound/${action}`, { method: 'POST' });
}

/** Make the inbound app on the tenant's carrier account. Only an active credential. */
export async function enableCredentialInbound(id: string): Promise<TelephonyCredentialInboundResponse> {
  return credentialInboundAction(id, 'enable');
}

/** Delete the inbound app. Refused while a number is linked (409 `inbound_numbers_linked`). */
export async function disableCredentialInbound(id: string): Promise<TelephonyCredentialInboundResponse> {
  return credentialInboundAction(id, 'disable');
}

/**
 * Give the inbound app this server's URLs now and a new token (the old one kept for a grace), and
 * put linked numbers found off it back on it; the answer says which (`repoint`).
 */
export async function repointCredentialInbound(id: string): Promise<TelephonyCredentialInboundRepointResponse> {
  return saFetch<TelephonyCredentialInboundRepointResponse>(`${SA_BASE}/telephony-credentials/${id}/inbound/repoint`, { method: 'POST' });
}

/** Ask the carrier whether the inbound app's URLs are still the stored ones. */
export async function checkCredentialInboundHealth(id: string): Promise<TelephonyCredentialInboundHealthResponse> {
  return saFetch<TelephonyCredentialInboundHealthResponse>(`${SA_BASE}/telephony-credentials/${id}/inbound/health`);
}

/** A number's inbound link, and why it cannot be linked now if it cannot. */
export async function getPhoneNumberInbound(id: string): Promise<PhoneNumberInboundResponse> {
  return saFetch<PhoneNumberInboundResponse>(`${SA_BASE}/phone-numbers/${id}/inbound`);
}

/** Put the number on its credential's inbound app (the app it was on is kept for Unlink). */
export async function linkPhoneNumberInbound(id: string): Promise<PhoneNumberInboundResponse> {
  return saFetch<PhoneNumberInboundResponse>(`${SA_BASE}/phone-numbers/${id}/inbound/link`, { method: 'POST' });
}

/** Put the number back on the app it was on; its account route stops answering it. */
export async function unlinkPhoneNumberInbound(id: string): Promise<PhoneNumberInboundResponse> {
  return saFetch<PhoneNumberInboundResponse>(`${SA_BASE}/phone-numbers/${id}/inbound/unlink`, { method: 'POST' });
}
