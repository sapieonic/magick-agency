/**
 * **NEW.** Super-admin management of per-tenant carrier credentials (bring-your-own-
 * carrier; decisions B18–B22). Only super-admins manage them; tenants never see the
 * secret, and neither does the super-admin after saving it: the secret is write-only,
 * and every read carries a four-character hint instead.
 *
 * Routes (all under `/super-admin`, super-admin JWT):
 *  - `GET    /telephony-credential-providers`            → `TelephonyCredentialProvidersResponse`
 *  - `GET    /telephony-credentials?tenant_id&provider&include_revoked` → `TelephonyCredentialsResponse`
 *  - `GET    /telephony-credentials/:id`                 → `TelephonyCredentialDetailResponse`
 *  - `POST   /telephony-credentials`                     `CreateTelephonyCredentialBody` → 201 `TelephonyCredentialResponse`
 *  - `PATCH  /telephony-credentials/:id`                 `UpdateTelephonyCredentialBody` → `TelephonyCredentialResponse`
 *  - `PATCH  /telephony-credentials/:id/concurrency`     `SetTelephonyCredentialConcurrencyBody` → `TelephonyCredentialResponse`
 *  - `PUT    /telephony-credentials/:id/secret`          `RotateTelephonyCredentialSecretBody` → `TelephonyCredentialResponse`
 *  - `POST   /telephony-credentials/:id/verify`          → `TelephonyCredentialResponse`
 *  - `POST   /telephony-credentials/:id/disable`         → `TelephonyCredentialResponse`
 *  - `POST   /telephony-credentials/:id/enable`          → `TelephonyCredentialResponse`
 *  - `POST   /telephony-credentials/:id/revoke`          → `TelephonyCredentialResponse`
 *  - `POST   /telephony-credentials/:id/sync-numbers`    → `TelephonyCredentialSyncNumbersResponse`
 *
 * Number sync: the carrier account's voice numbers become the tenant's numbers. Each is
 * added to the phone inventory pinned to the credential and assigned to the
 * credential's tenant with no account tag, so every account of the tenant may use it as
 * a caller ID (a credential serves every account of its tenant, B20); a super-admin may
 * still narrow one to some accounts with the existing account tags. A number already in
 * the inventory on another credential or on the service's own account is reported as a
 * conflict and left alone; the credential's numbers the account no longer lists are
 * retired, never deleted. Only an `active` credential syncs.
 *
 * Concurrency (docs/carriers.md CR13): a credential may carry its own cap,
 * `max_concurrent_calls`: at most that many live calls on the carrier account at once,
 * across every account of the tenant (a credential serves them all, B20). It is in addition
 * to the global, account and per-account carrier limits, never instead of them. Null is no
 * cap of its own. Lowering it below the calls live now ends none of them; new calls wait
 * until enough have ended.
 *
 * Errors are `{ error: TelephonyCredentialErrorCode, message, details? }`; `details`
 * lists field paths and messages, never submitted values.
 */

import type { AllListed } from '../../primitives';

export type TelephonyCredentialStatus = 'active' | 'disabled' | 'invalid' | 'revoked';

/** A credential as every read returns it. No secret material. */
export interface TelephonyCredential {
  id: string;
  tenant_id: string;
  provider: string;
  label: string;
  status: TelephonyCredentialStatus;
  /** The carrier's public account id (Plivo: auth_id; Twilio: the Account SID). */
  account_ref: string;
  public_config: Record<string, unknown>;
  secret_version: number;
  /** Last four characters of the current secret; null once shredded. */
  secret_hint: string | null;
  verified_at: string | null;
  last_error: string | null;
  /**
   * The carrier account's own concurrency cap (CR13): at most this many live calls on it at
   * once, across every account of the tenant. Null: no cap of its own.
   */
  max_concurrent_calls: number | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
  shredded_at: string | null;
}

export interface TelephonyCredentialUsage {
  /** Live (draft, running, paused, stopping) campaigns pinned to the credential. While any exist it cannot be revoked. */
  campaigns: number;
  /** Calls still in flight on it. */
  in_flight_calls: number;
  /**
   * The live calls its own cap counts now (CR13), read from the admission's counter. Null when
   * it has no cap of its own (nothing is counted) or the count could not be read.
   */
  concurrent_calls_in_use: number | null;
}

/** One field of a provider's credential form. */
export interface TelephonyCredentialField {
  key: string;
  label: string;
  /** True for the secret part: rendered as a password input, never echoed back. */
  secret: boolean;
  help?: string;
}

/**
 * Where a tenant-account carrier's numbers come from (docs/carriers.md CR6): `sync`, its
 * credential's "Sync numbers" reads them from the carrier account (the carrier lists them);
 * `manual`, a super-admin adds each by hand, pinned to the credential
 * (`POST /super-admin/phone-numbers` with `telephony_credential_id`).
 */
export type TelephonyNumberSource = 'sync' | 'manual';

/** A carrier that accepts tenant credentials, and the fields its form needs. */
export interface TelephonyCredentialProvider {
  provider: string;
  display_name: string;
  fields: TelephonyCredentialField[];
  /** How its credentials' numbers reach the inventory: show "Sync numbers" only for `sync`. */
  number_source: TelephonyNumberSource;
  /** Whether its credentials take inbound calls: show the inbound controls only when true (CR11). */
  supports_inbound: boolean;
}

export interface TelephonyCredentialProvidersResponse {
  providers: TelephonyCredentialProvider[];
  /** False when the server has no credential keyring: every write is refused. */
  store_available: boolean;
}

export interface TelephonyCredentialsResponse {
  credentials: TelephonyCredential[];
  /**
   * The live calls each capped credential's own cap counts now (CR13), by credential id. A
   * credential with no cap of its own is absent, and so is every one when the count could not
   * be read (best effort).
   */
  concurrent_calls_in_use: Record<string, number>;
}

export interface TelephonyCredentialResponse {
  credential: TelephonyCredential;
}

export interface TelephonyCredentialDetailResponse {
  credential: TelephonyCredential;
  usage: TelephonyCredentialUsage;
}

export interface CreateTelephonyCredentialBody {
  tenant_id: string;
  provider: string;
  label: string;
  /** Every field of the provider's form, public and secret, keyed by `field.key`. */
  fields: Record<string, string>;
  /** CR13: the carrier account's own concurrency cap, 1 to 1000; absent or null is none. */
  max_concurrent_calls?: number | null;
}

export interface UpdateTelephonyCredentialBody {
  label: string;
}

/** Set (1 to 1000) or clear (null) a credential's own concurrency cap (CR13). Audited. */
export interface SetTelephonyCredentialConcurrencyBody {
  max_concurrent_calls: number | null;
}

/** The largest cap a credential may carry (the account limits' bound). */
export const TELEPHONY_CREDENTIAL_MAX_CONCURRENT_CALLS = 1000;

export interface RotateTelephonyCredentialSecretBody {
  /** The provider's secret fields only, keyed by `field.key`. */
  fields: Record<string, string>;
  /** The `secret_version` the form was opened at; a concurrent rotation answers 409. */
  expected_version: number;
}

/** Why a number the carrier listed was not taken into the inventory at all. */
export type TelephonyNumberSyncSkipReason =
  /** The carrier says the number cannot carry voice calls. */
  | 'not_voice'
  /** Not a phone number once normalised to E.164. */
  | 'invalid_number'
  /**
   * On the carrier's list, but another account's: a main account lists the numbers it
   * has transferred to its subaccounts. Never claimed by this credential.
   */
  | 'other_account';

/** Why a listed voice number was not taken into this credential's inventory. */
export type TelephonyNumberSyncConflictReason =
  /**
   * Already in the inventory on another credential, or on the service's own account. Never
   * taken over, except from a revoked registration of the same carrier account of the same
   * tenant (`taken_over`).
   */
  | 'registered_elsewhere'
  /** This credential's number (or such a revoked registration's), deleted by a super-admin: a sync does not bring it back. */
  | 'deleted';

/** What one sync did. Numbers are E.164 (`+…`); `skipped` echoes the carrier's spelling. */
export interface TelephonyCredentialNumberSync {
  /** Numbers the carrier listed on the account, voice or not. */
  listed: number;
  added: string[];
  /** The credential's numbers that had been retired and are on the account again. */
  reactivated: string[];
  /**
   * Numbers that were pinned to a REVOKED credential of the same tenant and carrier account
   * (the account registered again): now this credential's, and active. Calls placed on the
   * old credential, and their recordings, stay on it.
   */
  taken_over: string[];
  unchanged: string[];
  /** The credential's numbers no longer on the account: retired, never deleted. */
  retired: string[];
  skipped: Array<{ number: string; reason: TelephonyNumberSyncSkipReason }>;
  conflicts: Array<{ phone_number: string; reason: TelephonyNumberSyncConflictReason }>;
  /** The credential's active numbers after the sync: what its campaigns may use as caller IDs. */
  active_numbers: number;
  /**
   * Live campaigns (draft, running, paused, stopping) on this credential whose caller IDs
   * still name one of its numbers that is no longer active. Such a number is never
   * dialled (decision PL13), so the operator can tell the tenant to replace it.
   */
  campaigns_holding_retired: TelephonyCredentialSyncCampaign[];
}

/** A campaign still naming retired numbers of the synced credential (`campaigns_holding_retired`). */
export interface TelephonyCredentialSyncCampaign {
  campaign_id: string;
  campaign_name: string;
  account_id: string;
  account_name: string;
  status: string;
  /** Its caller IDs that are the credential's numbers and not active, sorted. */
  retired_caller_ids: string[];
}

export interface TelephonyCredentialSyncNumbersResponse {
  credential: TelephonyCredential;
  sync: TelephonyCredentialNumberSync;
}

/**
 * Why a credential route refused.
 *
 * - `credential_store_unavailable` (503): the server has no credential keyring. Retry
 *   once it is configured.
 * - `secret_unavailable` (409): the store is configured, but this credential's stored
 *   secret cannot be used: shredded, missing, or sealed under a master key the keyring
 *   no longer holds. Retrying does not help; rotate the secret or restore the key.
 * - `version_conflict` (409): the credential changed (a rotation, or a status change)
 *   while the request was in flight. Re-read it and try again.
 * - `credential_not_active` (409): numbers are synced only from an `active` credential.
 * - `too_many_numbers` (422): the account lists more numbers than one sync reads, so the
 *   list is incomplete and nothing was changed (a partial list would retire numbers that
 *   are still on the account).
 *
 * Inbound (`./super-admin-inbound`, docs/inbound.md §8):
 * - `inbound_enabled` (409): inbound is enabled on the credential. A revoke is refused
 *   until inbound is disabled (every number unlinked first); an Enable is refused as a
 *   repeat.
 * - `inbound_not_enabled` (409): the action needs inbound enabled on the credential.
 * - `inbound_numbers_linked` (409): Disable inbound is refused while any of the
 *   credential's numbers is linked; unlink them first.
 * - `inbound_previous_token_in_use` (409): Re-point is refused while a call answered before
 *   the last Re-point is still live on the credential: its hangup still needs the token that
 *   Re-point replaced, which a second Re-point would drop. Try again once it has ended (at most
 *   the longest call, about four hours, after that Re-point).
 * - `inbound_unconfigured` (503): the server has no public base for the carrier's callbacks
 *   (`PLIVO_WEBHOOK_BASE_URL`, `TWILIO_WEBHOOK_BASE_URL`), so it cannot give the carrier inbound
 *   URLs.
 * - `phone_number_not_found` (404): no such phone number.
 * - `phone_number_not_linkable` (409): the number cannot be linked (not synced from a
 *   credential, not active, not assigned to the credential's tenant, the credential not
 *   active, or inbound not enabled on it); the message says which.
 * - `phone_number_not_linked` (409): Unlink on a number that is not linked.
 * - `carrier_number_missing` (409): the carrier account does not have the number (it was
 *   released there); sync the credential's numbers.
 * - `carrier_refused` (422): the carrier answered the request with a refusal that is not
 *   about the credential (HTTP 400, 404 on an Application, ...); nothing was changed.
 * - `inbound_not_supported` (409): the credential's (or the number's) carrier does not take
 *   inbound calls here (`supports_inbound: false`, CR11); every inbound action is refused,
 *   Link included, and nothing was changed.
 */
export type TelephonyCredentialErrorCode =
  | 'credential_store_unavailable'
  | 'secret_unavailable'
  | 'unknown_provider'
  | 'invalid_input'
  | 'tenant_not_found'
  | 'not_found'
  | 'duplicate_account'
  | 'duplicate_label'
  | 'carrier_rejected'
  | 'carrier_unreachable'
  | 'version_conflict'
  | 'invalid_transition'
  | 'in_use'
  | 'credential_not_active'
  | 'too_many_numbers'
  | 'inbound_enabled'
  | 'inbound_not_enabled'
  | 'inbound_numbers_linked'
  | 'inbound_previous_token_in_use'
  | 'inbound_unconfigured'
  | 'phone_number_not_found'
  | 'phone_number_not_linkable'
  | 'phone_number_not_linked'
  | 'carrier_number_missing'
  | 'carrier_refused'
  /** The account ref is one this deployment reserves: the service's own account on that carrier (create, rotate). */
  | 'account_ref_reserved'
  | 'inbound_not_supported';

/** Runtime list of {@link TelephonyCredentialErrorCode}, in declaration order. */
export const TELEPHONY_CREDENTIAL_ERROR_CODES = [
  'credential_store_unavailable',
  'secret_unavailable',
  'unknown_provider',
  'invalid_input',
  'tenant_not_found',
  'not_found',
  'duplicate_account',
  'duplicate_label',
  'carrier_rejected',
  'carrier_unreachable',
  'version_conflict',
  'invalid_transition',
  'in_use',
  'credential_not_active',
  'too_many_numbers',
  'inbound_enabled',
  'inbound_not_enabled',
  'inbound_numbers_linked',
  'inbound_previous_token_in_use',
  'inbound_unconfigured',
  'phone_number_not_found',
  'phone_number_not_linkable',
  'phone_number_not_linked',
  'carrier_number_missing',
  'carrier_refused',
  'account_ref_reserved',
  'inbound_not_supported',
] as const satisfies readonly TelephonyCredentialErrorCode[];

const _allTelephonyCredentialErrorCodesListed: AllListed<
  TelephonyCredentialErrorCode,
  typeof TELEPHONY_CREDENTIAL_ERROR_CODES
> = true;
void _allTelephonyCredentialErrorCodesListed;

export interface TelephonyCredentialError {
  error: TelephonyCredentialErrorCode;
  message: string;
  details?: Array<{ path: string; message: string }>;
}
