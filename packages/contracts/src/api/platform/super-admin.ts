/**
 * The super-admin console's wire shapes.
 *
 * A separate login (its own JWT and `super_admins` table, never Firebase), and a
 * deliberately narrow surface: tenants, users, phone numbers (on the service's own
 * carrier accounts and on tenants' own, docs/carriers.md), the telephony providers' read with
 * their capabilities, per-account concurrency limits, per-account settings
 * (`./settings`), feature-flag overrides, the super-admin list and login, the
 * super-admin audit trail, and read-only usage counts (`./super-admin-usage`).
 * Left out: credits, telephony provider writes, SIP, bulk dispatch, dispatch lanes.
 *
 * Shapes marked **NEW** are specific to Magick Agency.
 */

import type { Membership, Tenant } from './auth';
import type { InviteEmailResult } from './team';
import type { Role } from '../../rbac';
import type { TelephonyNumberSource } from './super-admin-telephony-credentials';
import type { AllListed } from '../../primitives';
import type { StoredTenantAccessLevel, TenantAccessLevel, TenantAccessReason } from './tenant-access';

// ─── Super-admins and login ─────────────────────────────────────────────────

export interface SuperAdmin {
  id: string;
  email: string;
  name: string;
  status: 'active' | 'inactive';
  is_system: boolean;
  /** Two-step sign-in set up (docs/security.md SEC40). False: set up at the next sign-in. */
  mfa_enabled: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * `POST /super-admin/login`, the first step (docs/security.md SEC44): a right password earns a
 * five-minute challenge, never a session. `mfa` says what the second step is: `verify` (send a
 * code or a recovery code) or `enrol` (set up an authenticator first). Every failure is the one
 * 401 `{ error: 'Unauthorized', message: 'Invalid credentials' }`; a locked address is 429
 * `sign_in_locked`; no lockout store is 503.
 */
export interface SuperAdminLoginResponse {
  mfa: 'verify' | 'enrol';
  challenge_token: string;
  /** Seconds the challenge lasts. */
  expires_in: number;
}

/** `POST /super-admin/login` — `superAdminLoginSchema`. Rate-limited 5/min. */
export interface SuperAdminLoginBody {
  email: string;
  password: string;
}

/** `POST /super-admin/login/mfa/enrol` (SEC40). */
export interface SuperAdminMfaEnrolStartBody {
  challenge_token: string;
}

/** The new secret, shown once: the `otpauth://` URI (for a QR code) and the base32 secret to type. */
export interface SuperAdminMfaEnrolStartResponse {
  secret: string;
  otpauth_uri: string;
}

/** `POST /super-admin/login/mfa/enrol/confirm` (SEC40): the first six-digit code. */
export interface SuperAdminMfaEnrolConfirmBody {
  challenge_token: string;
  code: string;
}

/** `POST /super-admin/login/mfa/verify` (SEC41, SEC43): exactly one of `code` and `recovery_code`. */
export interface SuperAdminMfaVerifyBody {
  challenge_token: string;
  code?: string;
  recovery_code?: string;
}

/** A signed-in session (SEC47, SEC48): one hour, refreshed by the console while in use. */
export interface SuperAdminSessionResponse {
  token: string;
  /** Seconds the token lasts. */
  expires_in: number;
  admin: Pick<SuperAdmin, 'id' | 'email' | 'name'>;
}

/** The enrolment's session, with the ten recovery codes, shown this once. */
export interface SuperAdminMfaEnrolConfirmResponse extends SuperAdminSessionResponse {
  recovery_codes: string[];
}

/** The verify step's session; after a recovery code, how many are left. */
export interface SuperAdminMfaVerifyResponse extends SuperAdminSessionResponse {
  recovery_codes_left?: number;
}

/** `POST /super-admin/session/refresh` (SEC48): a fresh token, never past 12 hours from the sign-in. */
export interface SuperAdminSessionRefreshResponse {
  token: string;
  expires_in: number;
}

/** `PUT /super-admin/change-password`: this session continues on the new token; every other one ends (SEC47). */
export interface SuperAdminChangePasswordResponse {
  success: true;
  token: string;
  expires_in: number;
}

/** `POST /super-admin/admins/:id/mfa/reset` (SEC46): the acting admin's own password. */
export interface ResetSuperAdminMfaBody {
  admin_password: string;
}

/** `POST /super-admin/admins` — `createSuperAdminSchema` (password ≥ 12, name 1..100). */
export interface CreateSuperAdminBody {
  email: string;
  password: string;
  name: string;
}

/** `GET /super-admin/admins`. */
export interface SuperAdminListResponse {
  admins: SuperAdmin[];
}

// ─── Tenants ────────────────────────────────────────────────────────────────

/**
 * There is no `credit_balance` / `credit_reserved`: v1 has no credits.
 */
export interface SuperAdminTenant {
  id: string;
  name: string;
  slug: string;
  status: string;
  settings: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  member_count: number;
  /** The tenant's access level (docs/tenant-access.md): `active` when it has no `tenant_access` row. */
  access_level: TenantAccessLevel;
}

export interface SuperAdminTenantMember {
  id: string;
  user_id: string;
  tenant_id: string;
  role: string;
  status: string;
  email: string;
  phone_number: string;
  display_name: string | null;
  avatar_url: string | null;
  user_status: string;
  created_at: string;
}

/**
 * `GET /super-admin/tenants/:id`.
 *
 * There is no `credits` block or credit-cache drift read: v1 has no credit ledger.
 */
export interface SuperAdminTenantDetail {
  tenant: SuperAdminTenant;
  members: SuperAdminTenantMember[];
}

/** `GET /super-admin/tenants`. */
export interface SuperAdminTenantsResponse {
  tenants: SuperAdminTenant[];
}

// ─── Tenant access (docs/tenant-access.md) ──────────────────────────────────

/**
 * `GET /super-admin/tenants/:id/access`, and the `access` of the set and restore answers: the whole
 * row, the internal note and who set it included (super-admins only, TA13). `level` is `active`
 * and every other field null when the tenant has no row.
 */
export interface SuperAdminTenantAccess {
  tenant_id: string;
  level: TenantAccessLevel;
  reason: TenantAccessReason | null;
  message: string | null;
  /** Null: agents see the standard line (`TENANT_ACCESS_STANDARD_AGENT_MESSAGE`). */
  agent_message: string | null;
  internal_note: string | null;
  /** ISO: when the current level began. */
  since: string | null;
  /** The super-admin who last set it; null when active, or when that super-admin was deleted. */
  set_by: { id: string; email: string } | null;
  updated_at: string | null;
}

/**
 * `PUT /super-admin/tenants/:id/access`: put the account on hold, or change the hold's text while
 * it is on hold (`since` is kept, TA11). Text is trimmed. `message` 1..`TENANT_ACCESS_MESSAGE_MAX`;
 * `agent_message` null (the standard line) or 1..`TENANT_ACCESS_AGENT_MESSAGE_MAX`; `internal_note`
 * null or up to `TENANT_ACCESS_INTERNAL_NOTE_MAX` (an empty note is null). A bad body is
 * `400 { error: 'Bad Request', details }`; an unknown tenant `404`.
 */
export interface SetTenantAccessBody {
  level: StoredTenantAccessLevel;
  reason: TenantAccessReason;
  message: string;
  agent_message: string | null;
  internal_note: string | null;
}

/** The 200 of the PUT. `campaigns_paused`: the running campaigns paused by this change (TA7), ids. */
export interface SetTenantAccessResponse {
  access: SuperAdminTenantAccess;
  campaigns_paused: string[];
}

/** `POST /super-admin/tenants/:id/access/restore`: the note goes on the super-admin audit row only. */
export interface RestoreTenantAccessBody {
  internal_note: string | null;
}

/** The 200 of the restore: `access.level` is `active`. Nothing is resumed (TA7). */
export interface RestoreTenantAccessResponse {
  access: SuperAdminTenantAccess;
}

/** `GET /super-admin/tenants/:id/access/impact`: what a hold would touch now, for the form's preview. */
export interface SuperAdminTenantAccessImpact {
  running_campaigns: number;
  calls_in_progress: number;
  agents_online: number;
  inbound_numbers: number;
}

// ─── Dialling policy (docs/security.md §1.2, SEC19) ──────────────────────────

/** A tenant's three dialling limits: the calling ceiling (SEC10), the countries (SEC14), the most abandonment (SEC17). */
export interface SuperAdminDiallingPolicyValues {
  /** `HH:MM` in the customer's local time; `end` may be `24:00`. */
  calling_ceiling: { start: string; end: string };
  /**
   * Country calling codes (`91`, `44`), digits only, where `1` is the US and Canada; another NANP
   * country or territory is named by `1-` and its area code (`1-876`, {@link NANP_SEPARATE_AREA_CODES},
   * SEC14a). `*` (any) only from a non-production default.
   */
  allowed_calling_codes: string[] | '*';
  /** Percent, above 0 and at most 100. */
  max_abandonment_ceiling_pct: number;
}

/**
 * `GET /super-admin/tenants/:id/dialling-policy`, and the 200 of the PUT. `effective` is what the
 * tenant dials under; `platform` the defaults; `overrides` what this tenant's row sets (null: the
 * platform's). `dialled_calling_codes`: the non-home countries the tenant has called (SEC16).
 */
export interface SuperAdminTenantDiallingPolicy {
  tenant_id: string;
  effective: SuperAdminDiallingPolicyValues;
  platform: SuperAdminDiallingPolicyValues;
  overrides: {
    calling_ceiling: { start: string; end: string } | null;
    allowed_calling_codes: string[] | null;
    max_abandonment_ceiling_pct: number | null;
  };
  dialled_calling_codes: string[];
  /**
   * The outer limit a tenant's ceiling may be set to (SEC19a, `AGENCY_ABSOLUTE_CALLING_BOUND`):
   * 08:00 to 21:00. A ceiling may be narrower or wider than `platform`'s, never outside this.
   */
  calling_ceiling_bound: { start: string; end: string };
  /** ISO; null when the tenant has no row (every value the platform's). */
  updated_at: string | null;
}

/**
 * `PUT /super-admin/tenants/:id/dialling-policy` (SEC19). A key left out is unchanged; `null` puts
 * it back to the platform's. At least one key. `calling_ceiling`: `HH:MM`, start before end,
 * inside `calling_ceiling_bound` (08:00 to 21:00, SEC19a): narrower or wider than the platform's
 * 8 AM–7 PM, never past the bound. `allowed_calling_codes`: 1 to 50
 * distinct codes, none in the blocked ranges (SEC15); `1-876` names a NANP area outside the US and
 * Canada (SEC14a). `max_abandonment_ceiling_pct`: above 0, at
 * most 100. `reason` (1..500) goes on the super-admin audit row with the values before and after.
 * A bad body is `400 { error: 'Bad Request', details }`; an unknown tenant `404`.
 */
export interface UpdateTenantDiallingPolicyBody {
  calling_ceiling?: { start: string; end: string } | null;
  allowed_calling_codes?: string[] | null;
  max_abandonment_ceiling_pct?: number | null;
  reason: string;
}

/** The longest `reason` a dialling-policy change takes. */
export const DIALLING_POLICY_REASON_MAX = 500;
/** The most country codes an allow-list holds. */
export const DIALLING_POLICY_MAX_CALLING_CODES = 50;

/**
 * NANP area codes outside the US and Canada (docs/security.md SEC14a). `1` in an allow-list is the
 * US and Canada only: a number on one of these is its own destination, listed as `1-` and the area
 * code (`1-876` Jamaica). Source: NANPA's NANP area codes by country and territory, cross-checked
 * against the ITU-T E.164 list (2026); the server's `dialling-policy/destinations.ts` names each.
 */
export const NANP_SEPARATE_AREA_CODES = [
  '242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658', '664', '670', '671',
  '684', '721', '758', '767', '784', '787', '809', '829', '849', '868', '869', '876', '939',
] as const;

/** `POST /super-admin/tenants` — `createTenantSchema` (name 1..200, owner_name 1..100). */
export interface CreateTenantBody {
  name: string;
  owner_email: string;
  owner_name?: string;
}

/**
 * The 201 body.
 *
 * The body is `{ tenant, owner_email, invite_email }`. There is no per-tenant
 * internal-handler API key and no pooled number: creation writes the tenant, its
 * owner's `tenant_owner` membership (on a `pending_` stub for an unknown address)
 * and the owner's invitation. `tenant` is the raw tenant row — typed `Tenant`, not
 * `SuperAdminTenant`, which it is not (no `member_count`).
 */
export interface CreateTenantResponse {
  tenant: Tenant;
  owner_email: string;
  /** Whether the owner's invitation was emailed. See {@link AddUserToTenantResponse}. */
  invite_email?: InviteEmailResult;
}

// ─── Users and memberships ──────────────────────────────────────────────────

export interface SuperAdminUser {
  id: string;
  email: string;
  phone_number: string;
  display_name: string | null;
  avatar_url: string | null;
  status: string;
  firebase_uid: string;
  is_pending: boolean;
  created_at: string;
  updated_at: string;
  memberships: Array<{
    tenant_id: string;
    tenant_name: string;
    role: string;
    membership_status: string;
  }>;
}

/** `GET /super-admin/users`. */
export interface SuperAdminUsersResponse {
  users: SuperAdminUser[];
}

/**
 * `POST /super-admin/tenants/:id/users` — `addUserToTenantSchema`.
 *
 * `account_id` is optional: a user can be added to a tenant **or account** with a
 * role. Absent ⇒ tenant-wide. The write
 * creates a `pending_` stub plus membership and sends an invite; the person is
 * later matched by session path 2 (verified email) or by claiming the invite.
 */
export interface AddUserToTenantBody {
  email: string;
  role: Role;
  name?: string;
  account_id?: string;
}

/** The 201 body. */
export interface AddUserToTenantResponse {
  membership: Membership;
  /**
   * Whether the invitee was emailed — the shape `POST /users/invite` answers, so
   * a `sent: false` carries the reason (`not_configured`, `failed`).
   *
   * Optional because a server that predates it answers without it, and the UI has
   * to say something true then: that the person was added, and nothing about mail.
   *
   * There is no `sign_in_url` beside it, unlike `POST /users/invite`, on purpose:
   * the link is a single-use credential for a membership in somebody else's
   * workspace, and the super-admin UI has no hand-off that needs it.
   */
  invite_email?: InviteEmailResult;
}

/**
 * **NEW** — `PUT /super-admin/tenants/:id/memberships/:membershipId/role`.
 * Super-admins can also change roles (the tenant-side `PUT /users/:id/role`
 * floors at `user.update_role`).
 */
export interface ChangeMembershipRoleBody {
  role: Role;
  /** Recorded on the super-admin audit row. */
  reason?: string;
}

export interface ChangeMembershipRoleResponse {
  membership: Membership;
}

/**
 * **NEW** — `DELETE /super-admin/tenants/:id/memberships/:membershipId`.
 * Super-admins can also revoke memberships; offboarding closes the person's
 * campaign staffing in the same place.
 */
export interface RevokeMembershipResponse {
  /** The row after the write; `status` is `'revoked'`. */
  membership: Membership;
  /** Campaign assignments closed by the same write. */
  staffing_closed: number;
}

// ─── Super-admin audit ──────────────────────────────────────────────────────

export interface SuperAdminAuditEntry {
  id: string;
  admin_id: string;
  admin_email: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

export interface SuperAdminAuditListParams {
  limit?: number;
  offset?: number;
  actor?: string;
  action?: string;
  resource_type?: string;
  resource_id?: string;
  q?: string;
  from?: string;
  to?: string;
}

export interface SuperAdminAuditListResponse {
  entries: SuperAdminAuditEntry[];
  total: number;
  actions: string[];
}

// ─── Telephony providers (read-only) ────────────────────────────────────────

/**
 * A carrier row (`GET /super-admin/telephony-providers`), with what its catalogue entry
 * declares (docs/carriers.md CR1, CR6, CR11). The rows are seeded by migrations; there are no
 * provider writes.
 */
export interface TelephonyProvider {
  id: string;
  /** The provider name, as rows and campaigns carry it. UI copy names it by its alias, never raw. */
  name: string;
  display_name: string;
  status: 'active' | 'inactive';
  /** Takes tenants' own carrier accounts (credentials). The same as `tenant_accounts`; kept for older consoles. */
  takes_tenant_credentials: boolean;
  /** Has the service's own account: a number added with no credential is on it. */
  service_account: boolean;
  /** Takes tenants' own carrier accounts: a number may be pinned to one of its credentials. */
  tenant_accounts: boolean;
  /**
   * Where its tenant-account numbers come from: `sync` (a credential's "Sync numbers"; never
   * added by hand), `manual` (added by hand, pinned to a credential), or null when it takes
   * no tenant accounts.
   */
  number_source: TelephonyNumberSource | null;
  /** Whether a tenant account on it takes inbound calls (CR11). */
  supports_inbound: boolean;
  /** True on the one carrier whose numbers each go out on a SIP trunk (docs/gossip.md GS2): "Add number" asks which. Absent on the others. */
  needs_trunk?: true;
  created_at: string;
  updated_at: string;
}

/** `GET /super-admin/telephony-providers?status=`. */
export interface TelephonyProvidersResponse {
  providers: TelephonyProvider[];
}

// ─── Phone numbers ──────────────────────────────────────────────────────────
//
// Campaign `caller_ids` are validated against this inventory when a campaign is
// saved.

/**
 * There is no `pool_eligible` flag: Magick Agency has no signup pool and no
 * pooled number. `provider_*` names the row's carrier.
 */
export interface PhoneNumber {
  id: string;
  phone_number: string;
  provider_id: string;
  provider_name: string;
  provider_display_name: string;
  label: string | null;
  capabilities: string[];
  region: string | null;
  max_concurrent_calls: number;
  status: 'active' | 'retired' | 'deleted';
  notes: string | null;
  /**
   * The tenant carrier credential the number is pinned to (BYOC, B18): synced from it, or
   * added by hand onto it (CR6); null for a number on the service's own account. Never
   * changes after the number is created. Optional: older servers do not send it.
   */
  telephony_credential_id?: string | null;
  /**
   * The SIP trunk the number goes out on (docs/gossip.md GS2): set on every number of that carrier
   * that is not deleted, null on every other. Optional: older servers do not send it.
   */
  gossip_trunk_id?: string | null;
  /**
   * When a super-admin linked the number to its credential's inbound Application
   * (`./super-admin-inbound`); null when not linked. Optional: older servers do not send it.
   */
  inbound_linked_at?: string | null;
  /** The carrier app the number pointed at before it was linked, restored by Unlink. */
  inbound_previous_app_id?: string | null;
  /**
   * The list only (`GET /super-admin/phone-numbers`): the account inbound route answering the
   * number now; null when none does (a linked number with none answers callers with the closed
   * message). Optional: older servers do not send it.
   */
  inbound_route_name?: string | null;
  created_at: string;
  updated_at: string;
  assignment_count?: number;
  /**
   * The list only: "Used by" (docs/decisions.md AN13), per organisation the number is
   * assigned to: every account (`used_by: 'all'`) or the accounts it is dedicated to, with
   * each account's default. Optional: older servers do not send it.
   */
  used_by?: Array<{
    tenant_id: string;
    tenant_name: string;
    used_by: 'all' | 'accounts';
    accounts: Array<{ account_id: string; account_name: string; is_default: boolean }>;
  }>;
}

/**
 * There is no `is_byoc`: a number on a tenant's own carrier account (B18) is the one
 * with a non-null `telephony_credential_id`.
 */
export interface TenantPhoneAssignment {
  id: string;
  phone_number: string;
  phone_number_id: string;
  provider_name: string;
  provider_display_name: string;
  /**
   * The tenant carrier credential the number is pinned to (synced or added by hand), or null
   * for the service's own account: a call from this number dials on that account. Optional:
   * older servers do not send it.
   */
  telephony_credential_id?: string | null;
  label: string | null;
  is_default: boolean;
  max_concurrent_calls: number;
  capabilities: string[];
  region: string | null;
  account_tags?: Array<{
    account_id: string;
    account_name: string;
    is_default: boolean;
  }>;
}

/** `GET /super-admin/phone-numbers?status=`. */
export interface PhoneNumbersResponse {
  phone_numbers: PhoneNumber[];
}

/** `GET /super-admin/phone-numbers/:id`. */
export interface PhoneNumberDetailResponse {
  phone_number: PhoneNumber;
  assignments: Array<{ tenant_id: string; tenant_name: string; is_default: boolean; assigned_at: string }>;
}

/**
 * `POST /super-admin/phone-numbers`. Refusals (docs/carriers.md CR6): 400 when the carrier
 * does not take the account mode asked for (no credential on a carrier without a service
 * account; a credential on a carrier without tenant accounts, or whose numbers are synced,
 * `number_source: 'sync'`), 404 `telephony_credential_not_found` (no such credential, or one
 * on another carrier), 409 `telephony_credential_not_active`, 409 when the number exists.
 */
export interface CreatePhoneNumberBody {
  phone_number: string;
  provider_id: string;
  label?: string;
  region?: string;
  max_concurrent_calls: number;
  capabilities?: string[];
  /**
   * Pin the number to this tenant credential (a carrier with `number_source: 'manual'`): it is
   * created on that tenant's own carrier account and assigned, untagged, to the credential's
   * tenant in the same write. Omitted or null: the service's own account.
   */
  telephony_credential_id?: string | null;
  /**
   * The trunk the number goes out on: needed on a carrier with `needs_trunk`, refused on every
   * other (`GossipTrunkErrorCode` in `./super-admin-gossip-trunks`).
   */
  gossip_trunk_id?: string | null;
}

/**
 * `PUT /super-admin/phone-numbers/:id`.
 */
export interface UpdatePhoneNumberBody {
  label?: string;
  notes?: string;
  max_concurrent_calls?: number;
}

/**
 * `POST /super-admin/phone-numbers/:id/pin` (docs/carriers.md CR6): move a number on the
 * service's own carrier account onto a tenant's own account of the same carrier, pinning it to
 * that tenant's credential and assigning it, untagged, to the credential's tenant. One way:
 * nothing unpins a number. Only on a carrier whose tenant-account numbers are added by hand
 * (`number_source: 'manual'`, VoiceLink): a synced carrier's numbers come from the sync.
 */
export interface PinPhoneNumberBody {
  telephony_credential_id: string;
}

/** `POST /super-admin/phone-numbers/:id/pin`, 200. */
export interface PinPhoneNumberResponse {
  phone_number: PhoneNumber;
  /** The credential's tenant, which the number is now assigned to. */
  tenant_id: string;
}

/**
 * Why `POST /super-admin/phone-numbers/:id/pin` refused (`code` on the error body; nothing was
 * changed). A malformed id or body is a plain 400 with no code.
 * - `phone_number_not_found` (404): no such number.
 * - `phone_number_not_active` (409): the number is retired or deleted.
 * - `phone_number_already_pinned` (409): it is on a tenant's carrier account already; a pin
 *   never changes.
 * - `carrier_numbers_not_pinned_by_hand` (409): its carrier takes no numbers by hand on tenant
 *   accounts (no tenant accounts, or numbers that come from a sync).
 * - `telephony_credential_not_found` (404): no such credential, or one on another carrier.
 * - `telephony_credential_not_active` (409): the credential is disabled, invalid or revoked.
 * - `phone_number_assigned_elsewhere` (409): assigned to tenants other than the credential's
 *   (`tenant_count`); unassign it from them first.
 * - `phone_number_in_use` (409): campaigns on the service's own account that are not finished
 *   use it as a caller ID (`campaigns_total`, the first five in `campaigns`); remove it from them
 *   or stop them first.
 */
export type PinPhoneNumberErrorCode =
  | 'phone_number_not_found'
  | 'phone_number_not_active'
  | 'phone_number_already_pinned'
  | 'carrier_numbers_not_pinned_by_hand'
  | 'telephony_credential_not_found'
  | 'telephony_credential_not_active'
  | 'phone_number_assigned_elsewhere'
  | 'phone_number_in_use';

/** Runtime list of {@link PinPhoneNumberErrorCode}, in declaration order. */
export const PIN_PHONE_NUMBER_ERROR_CODES = [
  'phone_number_not_found',
  'phone_number_not_active',
  'phone_number_already_pinned',
  'carrier_numbers_not_pinned_by_hand',
  'telephony_credential_not_found',
  'telephony_credential_not_active',
  'phone_number_assigned_elsewhere',
  'phone_number_in_use',
] as const satisfies readonly PinPhoneNumberErrorCode[];

const _allPinPhoneNumberErrorCodesListed: AllListed<PinPhoneNumberErrorCode, typeof PIN_PHONE_NUMBER_ERROR_CODES> = true;
void _allPinPhoneNumberErrorCodesListed;

/** A service-account campaign that holds the number (`phone_number_in_use`). */
export interface PinPhoneNumberCampaign {
  campaign_id: string;
  campaign_name: string;
  status: 'draft' | 'running' | 'paused' | 'stopping';
  tenant_name: string;
  /** Null when the account was removed. */
  account_name: string | null;
}

/** The error body of `POST /super-admin/phone-numbers/:id/pin`. `message` is ready to show. */
export interface PinPhoneNumberError {
  error: string;
  code: PinPhoneNumberErrorCode;
  message: string;
  /** `phone_number_not_active`, `telephony_credential_not_active`: the status it has. */
  status?: string;
  /** `phone_number_assigned_elsewhere`: how many other tenants it is assigned to. */
  tenant_count?: number;
  /** `phone_number_in_use`: how many campaigns hold it, and the first five. */
  campaigns_total?: number;
  campaigns?: PinPhoneNumberCampaign[];
}

/** `POST /super-admin/phone-numbers/:id/assign`. */
export interface AssignPhoneNumberBody {
  tenant_id: string;
  is_default?: boolean;
}

/** `GET /super-admin/tenants/:id/phone-numbers`. */
export interface TenantPhoneNumbersResponse {
  phone_numbers: TenantPhoneAssignment[];
}

// ─── Customer data retention (docs/security.md §6, SEC100, SEC111) ──────────

/** The longest retention period a tenant may be given, in days (`ck_tenant_data_retention_days`). */
export const DATA_RETENTION_MAX_DAYS = 3650;

/**
 * `GET /super-admin/tenants/:id/retention`, and the 200 of the PUT: how long the tenant's customer
 * data (calls, roster rows, recordings, analyses, …) is kept before the daily purge deletes it.
 */
export interface SuperAdminTenantRetention {
  tenant_id: string;
  /** The tenant's own period, set by a super-admin; null when it follows the deployment's. */
  retention_days: number | null;
  /** The deployment's period (`AGENCY_RETENTION_DAYS`, default 180). */
  deployment_days: number;
  /** What the purge uses for this tenant: its own period, else the deployment's, never under `min_days` (SEC100a). */
  effective_days: number;
  /** The shortest period a super-admin may set (`RETENTION_MIN_DAYS`). */
  min_days: number;
  /** The longest ({@link DATA_RETENTION_MAX_DAYS}). */
  max_days: number;
  /** ISO: when the tenant's own period was last set; null with none. */
  updated_at: string | null;
  /** Who set it; null with none, or when that super-admin was deleted. */
  updated_by: { id: string; email: string } | null;
}

/**
 * `PUT /super-admin/tenants/:id/retention`: a period in whole days, `min_days`..`max_days`, or null
 * to follow the deployment's again. A shorter period deletes more at the next daily run. A bad body
 * is `400 { error: 'Bad Request', details }`; an unknown tenant `404`.
 */
export interface SetTenantRetentionBody {
  retention_days: number | null;
}

// ─── Per-account concurrency limits ─────────────────────────────────────────
//
// Agency is both system of record and enforcer of concurrency allocations, and
// the guard keeps its global, account and provider scopes.

export type ConcurrencyAllocationMode = 'legacy_total' | 'provider_breakdown';

export interface ProviderConcurrencyAllocation {
  provider: string;
  max_concurrent_calls: number;
}

export interface AccountConcurrencyAllocation {
  tenant_id: string;
  account_id: string;
  mode: ConcurrencyAllocationMode;
  version: number;
  total_concurrency: number;
  providers: ProviderConcurrencyAllocation[];
}

export interface AccountConcurrencyUtilization {
  mode: ConcurrencyAllocationMode;
  version: number;
  status: 'available' | 'unavailable';
  observed_at: string;
  total: { allocated: number; in_use: number | null; available: number | null };
  providers: Array<ProviderConcurrencyAllocation & {
    allocated: number;
    in_use: number | null;
    available: number | null;
    over_limit: number | null;
    saturated: boolean | null;
    draining: boolean;
  }>;
}

/**
 * `GET /super-admin/tenants/:id/accounts/:accountId/concurrency`.
 *
 * There is no provider catalog, no purchased-quantity `entitlements` and no
 * `synchronization` status: there is one carrier, no billing, and no second
 * service to sync to.
 */
export interface AccountConcurrencyDetail {
  allocation: AccountConcurrencyAllocation;
  utilization: AccountConcurrencyUtilization | null;
}

/** `GET /super-admin/tenants/:id/accounts` row. */
export interface TenantAccountWithConcurrency {
  id: string;
  name: string;
  slug: string;
  status: string;
  max_concurrent_calls: number | null;
  concurrency_status?: 'available' | 'unavailable';
  concurrency?: AccountConcurrencyAllocation;
}

/**
 * `PUT /super-admin/tenants/:id/accounts/:accountId/concurrency` — the public API layer's two
 * accepted bodies: the legacy flat total
 * (1..1000), or the versioned allocation (`legacy_total` / `provider_breakdown`,
 * optimistic-lock `version`, `change_reason` 3..1000 chars).
 *
 * `force_migration` (the legacy→breakdown migration switch) is a candidate for
 * deletion with the provider breakdown if agency settles on one carrier for good.
 */
export type UpdateAccountConcurrencyBody =
  | { max_concurrent_calls: number }
  | { mode: 'legacy_total'; version: number; max_concurrent_calls: number; change_reason: string }
  | {
      mode: 'provider_breakdown';
      version: number;
      providers: ProviderConcurrencyAllocation[];
      change_reason: string;
      force_migration?: boolean;
    };

// ── Feature flags ────────────────────────────────────────

export type FlagScopeType = 'global' | 'tenant' | 'account';
export type FlagValueType = 'boolean' | 'number' | 'string' | 'json';

/**
 * The public API layer's handling policy for a flag that needs more than a toggle
 * (the flag-policies registry). Present only on the
 * few flags that have one — today `ai_turn_transcript_logging`. The public API layer also
 * ENFORCES it (bulk refused, enable without a reason refused); the UI reads it
 * so the warning and the missing bulk affordance come from data, not a second
 * hand-kept list. Absent from an older public API layer: render the flag as ordinary.
 */
export interface FeatureFlagPolicy {
  /** Operator-facing warning shown next to every control for the flag. */
  warning: string;
  /** False ⇒ never offer the flag in a cross-tenant bulk rollout. */
  bulk_allowed: boolean;
  /** True ⇒ switching it ON needs a reason (the UI already asks for one on every override). */
  reason_required_to_enable: boolean;
}

/** One entry in the registry catalog (GET /super-admin/feature-flags). */
export interface FeatureFlagCatalogEntry {
  key: string;
  type: FlagValueType;
  default: unknown;
  env_default: unknown;
  scopes: FlagScopeType[];
  client_exposed: boolean;
  owner: string;
  description: string;
  global_override: unknown;
  /** Added by the public API layer for flags with a handling policy; absent otherwise. */
  policy?: FeatureFlagPolicy;
}

export interface FeatureFlagCatalogResponse {
  flags: FeatureFlagCatalogEntry[];
}

/** A persisted override row. */
export interface FeatureFlagOverride {
  id: string;
  flag_key: string;
  scope_type: FlagScopeType;
  tenant_id: string | null;
  account_id: string | null;
  value: unknown;
  reason: string | null;
  expires_at: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Which layer a resolved value came from (the server's /resolve `source`). */
export type FlagResolutionSource = 'account' | 'tenant' | 'global' | 'env' | 'default' | 'rollout';

/** Effective resolution for a tenant/account (GET …/feature-flags/resolve). */
export interface FeatureFlagResolveResponse {
  tenant_id: string;
  account_id: string | null;
  effective: Record<string, unknown>;
  /** Per-flag winning layer, so the UI can attribute the inherited default precisely. */
  source: Record<string, FlagResolutionSource>;
  defaults: Record<string, unknown>;
  overrides: FeatureFlagOverride[];
}

export interface UpsertFlagOverrideBody {
  scope_type: FlagScopeType;
  tenant_id?: string;
  account_id?: string;
  value: unknown;
  reason?: string | null;
  expires_at?: string | null;
}

export interface DeleteFlagOverrideBody {
  scope_type: FlagScopeType;
  tenant_id?: string;
  account_id?: string;
}

export interface BulkFlagOverrideResult {
  applied: string[];
  failed: Array<{ tenant_id: string; error: string }>;
}
