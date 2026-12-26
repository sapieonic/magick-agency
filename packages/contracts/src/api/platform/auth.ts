/**
 * Identity, tenancy and the session payload.
 */

import type { Role } from '../../rbac';
import type { AgencyAccountSettingsMap } from './settings';
import type { AllListed } from '../../primitives';
import type { TenantAccessView } from './tenant-access';

// `Role` is declared once, in `../../rbac`, and re-exported so this file's
// consumers can import it from here.
export type { Role } from '../../rbac';

export interface User {
  id: string;
  firebase_uid: string;
  /**
   * `null` for a person who signs in with a mobile number only
   * (docs/mobile-number-sign-in.md MN2). Never a made-up address. Name a person on screen with
   * `personLabel` (`@magick-agency/domain/sign-in-number`), which falls back to the number's ending.
   */
  email: string | null;
  /**
   * The mobile number this person signs in with, E.164, or `null` for a person who signs in with an
   * email address. Not the older `phone_number` column, which nobody ever proved. A server older
   * than the field sends none: read absent as `null`.
   */
  phone_e164?: string | null;
  display_name: string | null;
  avatar_url: string | null;
  status: 'active' | 'inactive' | 'deleted';
  created_at: string;
  updated_at: string;
}

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  settings: Record<string, unknown>;
  status: 'active' | 'suspended' | 'deleted';
  created_at: string;
  updated_at: string;
}

export interface Account {
  id: string;
  tenant_id: string;
  name: string;
  slug: string;
  settings: Record<string, unknown>;
  status: 'active' | 'suspended' | 'deleted';
  created_at: string;
  updated_at: string;
}

/**
 * An account as the **tenant switcher** knows it, which is not always a whole
 * `Account`.
 *
 * `GET /accounts` returns full rows and floors at `account.read` (`viewer`, 10).
 * The Agency Dialer's `agent` role is deliberately 5, below that floor, so an
 * agent 403s and falls back to `GET /accounts/mine` — which answers `{id, name,
 * tenant_id}` and deliberately nothing more, because it skips the permission
 * check and must not become a way to read a tenant's account configuration
 * without one.
 *
 * Modelled as "the three fields always, the rest maybe" rather than as two
 * unrelated types: every consumer that only needs to name and select an account
 * (`AccountSwitcher`, `AgencyLayout`) is unaffected, while the one screen that
 * reads `slug` is forced by the compiler to admit it may not have it.
 */
export type TenantAccount = Pick<Account, 'id' | 'name' | 'tenant_id'> &
  Partial<Omit<Account, 'id' | 'name' | 'tenant_id'>>;

// There are no tenant-level service settings (AI pipelines, carrier choice, a
// tenant-level recording default): recording is per account (`./settings`).

/**
 * `GET /accounts` (floor `account.read`).
 */
export interface AccountsListResponse {
  accounts: Account[];
}

/** The longest account name either create route accepts (after trimming). */
export const ACCOUNT_NAME_MAX_LENGTH = 100;

/**
 * `POST /accounts` (floor `account.create`, a tenant-wide membership) and
 * `POST /super-admin/tenants/:id/accounts`: the same body on both.
 *
 * `name` is trimmed, then must be 1..{@link ACCOUNT_NAME_MAX_LENGTH} characters with
 * no control or invisible format characters, and unlike every other live account's name
 * in the tenant, ignoring case, repeated or surrounding spaces and Unicode compatibility
 * forms (decision AA2). The slug is the server's: derived from the name, made unique in
 * the tenant (AA3).
 *
 * An account a tenant admin creates starts at zero concurrent calls until a super admin
 * sets its limit; one a super admin creates takes the platform default (AA4).
 */
export interface CreateAccountBody {
  name: string;
}

/** The 201 body of both create routes: the new account row. */
export interface CreateAccountResponse {
  account: Account;
}

/**
 * The `code` of a refused create, in `{ error, code, message }`:
 *  - `account_name_taken` (409): a live account in the tenant already has this
 *    name, ignoring case, repeated or surrounding spaces and Unicode compatibility
 *    forms (decision AA2);
 *  - `tenant_wide_membership_required` (403, `POST /accounts` only): the caller's
 *    `tenant_admin` (or owner) seat is scoped to one account, so the account it
 *    made would be one it cannot open.
 */
export const CREATE_ACCOUNT_ERROR_CODES = [
  'account_name_taken',
  'tenant_wide_membership_required',
] as const;
export type CreateAccountErrorCode = (typeof CREATE_ACCOUNT_ERROR_CODES)[number];

/**
 * `PUT /accounts/:id` (floor `account.update`, a tenant-wide membership): rename one of
 * the caller's tenant's accounts (decision AX1). The same name rules as a create (AA2):
 * trimmed, 1..{@link ACCOUNT_NAME_MAX_LENGTH} characters, unlike every OTHER live
 * account's name in the tenant. Renaming an account to its own name (in another case)
 * is allowed. Reports already generated keep the name they were made with (AX2).
 */
export interface RenameAccountBody {
  name: string;
}

/** The 200 body: the renamed account row. */
export interface RenameAccountResponse {
  account: Account;
}

/**
 * The `code` of a refused rename, in `{ error, code, message }`: the create's two
 * codes, with the same meanings. A missing or deleted account is a plain 404.
 */
export type RenameAccountErrorCode = CreateAccountErrorCode;

/**
 * `GET /accounts/mine`. Authentication
 * only, NO permission check, membership-scoped (every account in the tenant for
 * a tenant-wide membership), three fields per row, refused for a platform API
 * key. This is what an `agent` (level 5, below `account.read`) bootstraps from.
 */
export interface MyAccountsResponse {
  accounts: Array<Pick<Account, 'id' | 'name' | 'tenant_id'>>;
}

// `agent` is the Agency Dialer role. It sits BELOW `viewer` in ROLE_LEVELS
// so it grants nothing that predates the agency feature. See `ROLE_HIERARCHY` in
// `../../rbac`, the one place the levels are declared.

export interface Membership {
  id: string;
  user_id: string;
  tenant_id: string;
  account_id: string | null;
  role: Role;
  status: 'active' | 'inactive' | 'revoked';
  /**
   * When the seat was paused because the person had not signed in with their mobile number for a
   * long time (docs/mobile-number-sign-in.md MN12); `status` is then `inactive`. `null` or absent
   * otherwise.
   */
  paused_at?: string | null;
  invited_by: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * `POST /auth/session` (paths 1–3) and `POST /invites/:token/claim` — the same
 * body, byte-identical, so the console uses one type for both.
 *
 *   1. `settings: AgencyAccountSettingsMap` carries the per-account settings of
 *      every account the memberships reach, keyed by account id.
 *   2. `is_new` is the literal `false`. A brand-new user (no tenant, no
 *      membership) is REFUSED with 403 `no_membership`, so an `is_new: true`
 *      body cannot occur.
 *   3. There is no `needs_phone` or `default_account`: both belong to the
 *      self-signup path, which does not exist.
 *   4. `access` (docs/tenant-access.md TA14): a {@link TenantAccessView} for every
 *      tenant the user belongs to whose account is on hold, keyed by tenant id, each in
 *      the user's audience for that tenant (TA13); `{}` when every one is active. The
 *      invite claim answers the same body, so it carries it too.
 */
export interface SessionResponse {
  user: User;
  tenants: Tenant[];
  memberships: Membership[];
  is_new: false;
  settings: AgencyAccountSettingsMap;
  access: Record<string, TenantAccessView>;
  /**
   * `true` when the person holds no active seat and at least one of theirs is paused because their
   * mobile number was not used to sign in for a long time (docs/mobile-number-sign-in.md MN12).
   * Says nothing about which organisation: the number may belong to somebody else by now. Absent
   * otherwise.
   */
  access_paused?: true;
}

/**
 * `GET /auth/me`. Carries `settings` and `access`, as on {@link SessionResponse}.
 */
export interface MeResponse {
  user: User;
  tenants: Tenant[];
  memberships: Membership[];
  settings: AgencyAccountSettingsMap;
  access: Record<string, TenantAccessView>;
  /** As on {@link SessionResponse}. */
  access_paused?: true;
}

/** `POST /auth/session` request — the public API layer `auth.validator.ts` (`sessionRequestSchema`). */
export interface SessionRequest {
  id_token: string;
  /**
   * The public API layer accepts an optional `phone_number` (min 10) and writes
   * it on path 1 over the `'0000000000'` placeholder. Candidate deletion if
   * agency drops `users.phone_number`.
   */
  phone_number?: string;
  /**
   * The person accepted the invitations a `invite_pending` refusal named
   * (docs/mobile-number-sign-in.md MN6). Read only on a mobile number sign-in that is not bound to
   * anybody yet; ignored everywhere else.
   */
  accept_invitations?: true;
}

/**
 * Why `POST /auth/session` refused to sign someone in.
 *
 * - `email_unverified`
 *   (`EMAIL_UNVERIFIED_CODE`): an unverified token on a UID miss. Path 1 (the uid
 *   is already bound) deliberately admits an unverified user; nothing else does.
 * - `no_membership` — NEW: path 4, a verified identity agency has no
 *   user, stub or invite for. Agency has no self-serve sign-up.
 * - `invite_expired` (docs/mobile-number-sign-in.md MN6): the sign-in proved a mobile number that
 *   was invited, but no invitation to it is still open. The remedy is a new invitation. Sent only
 *   to somebody who proved the number, so it tells nobody else that the number was invited.
 * - `invite_pending` (MN6): the sign-in proved an invited mobile number and at least one invitation
 *   is open. Nothing is bound yet: the body names who invited them ({@link SessionRefusal.invitations}),
 *   the client asks, and on Accept sends the same request again with `accept_invitations: true`.
 */
export type SessionRefusalCode = 'email_unverified' | 'no_membership' | 'invite_expired' | 'invite_pending';

export const SESSION_REFUSAL_CODES = [
  'email_unverified',
  'no_membership',
  'invite_expired',
  'invite_pending',
] as const satisfies readonly SessionRefusalCode[];

const _allSessionRefusalCodesListed: AllListed<
  SessionRefusalCode,
  typeof SESSION_REFUSAL_CODES
> = true;
void _allSessionRefusalCodesListed;

/** The 403 body. Shape follows the public API layer's. */
export interface SessionRefusal {
  error: 'Forbidden';
  code: SessionRefusalCode;
  message: string;
  /** On `invite_pending` only: the open invitations to the proved number, newest first. */
  invitations?: PendingPhoneInvitation[];
}

/** One open invitation to the mobile number a sign-in just proved (MN6). */
export interface PendingPhoneInvitation {
  /** Null when the organisation cannot be named; the client then drops the clause. */
  tenant_name: string | null;
  inviter_name: string | null;
  role: Role;
}

/**
 * Why a signed-in request was refused 401 by the server's own session rules (docs/security.md
 * SEC21–SEC24), on the body's `code`:
 * - `session_revoked`: the person was signed out everywhere (by themselves or an admin), removed
 *   from their last seat or deactivated after this sign-in began;
 * - `session_too_old`: the sign-in began longer ago than the server's maximum session age, or its
 *   code is too old to join with (docs/mobile-number-sign-in.md MN18);
 * - `phone_sign_in_required`: the person signs in with their mobile number only, and this sign-in
 *   was made in another way (MN18);
 * - `email_sign_in_required`: the person has a proved email address, and this sign-in was made with
 *   a mobile number (MN18).
 * Every other 401 has no `code`. A client treats all of them as "sign in again"; the code only
 * chooses the words.
 */
export type SessionEndedCode =
  | 'session_revoked'
  | 'session_too_old'
  | 'phone_sign_in_required'
  | 'email_sign_in_required';

export const SESSION_ENDED_CODES = [
  'session_revoked',
  'session_too_old',
  'phone_sign_in_required',
  'email_sign_in_required',
] as const satisfies readonly SessionEndedCode[];

const _allSessionEndedCodesListed: AllListed<
  SessionEndedCode,
  typeof SESSION_ENDED_CODES
> = true;
void _allSessionEndedCodesListed;

/** The 401 body of a sign-in the session rules ended. */
export interface SessionEnded {
  error: 'Unauthorized';
  code: SessionEndedCode;
  message: string;
}

/**
 * `POST /auth/sign-out-everywhere` (the person themselves) and
 * `POST /users/:id/sign-out-everywhere` (an admin who manages them): every sign-in that began at or
 * before `signed_out_at` is refused from now on (`session_revoked`), this one included.
 */
export interface SignOutEverywhereResponse {
  /** ISO-8601. */
  signed_out_at: string;
}

/**
 * The 403 `code` of `POST /users/:id/sign-out-everywhere` when the person also holds a seat the
 * caller does not manage: in another organisation, or (an account-scoped caller) in another
 * account of this one (docs/security.md SEC22a). A sign-out reaches every organisation, so an
 * admin may end only the sign-ins of someone whose every seat they manage. The person can still
 * sign themselves out of all devices (`POST /auth/sign-out-everywhere`).
 */
export const SIGN_OUT_SEATS_OUTSIDE_REACH = 'seats_outside_reach' as const;

export interface TenantMember {
  membership: Membership;
  user: User;
}
