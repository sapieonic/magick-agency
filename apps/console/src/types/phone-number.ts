/**
 * Only `TenantPhoneAssignment` lives here — the row `GET /phone-numbers` returns
 * and the campaign builder's caller-ID picker reads. The provider and inventory
 * shapes (`TelephonyProvider`, `PhoneNumber`) belong to super-admin.
 */

export interface TenantPhoneAssignment {
  id: string;
  phone_number: string;
  phone_number_id: string;
  provider_name: string;
  provider_display_name: string;
  /**
   * The tenant carrier credential the number was synced from (`GET /phone-numbers`
   * sends it), or null for the service's own account. Optional: older servers omit it.
   */
  telephony_credential_id?: string | null;
  label: string | null;
  /** The ORGANISATION's default number (`tenant_phone_assignments.is_default`). */
  is_default: boolean;
  /**
   * This number is the account's own default caller ID (AN8): New campaign fills it in.
   * Sent when the list is read for one account. Optional: older servers omit it.
   */
  account_default?: boolean;
  /** `all`: every account may use it; `accounts`: dedicated to some (AN4). Optional: older servers omit it. */
  used_by?: 'all' | 'accounts';
  max_concurrent_calls: number;
  capabilities: string[];
  region: string | null;
  account_tags?: Array<{
    account_id: string;
    account_name: string;
    is_default: boolean;
  }>;
  // There is no `is_byoc` flag: a number on the tenant's own carrier account is the one
  // with a non-null `telephony_credential_id`.
}
