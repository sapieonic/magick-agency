import { apiFetch } from './client';
import { ENDPOINTS } from '../config';
import type { TenantPhoneAssignment } from '../types/phone-number';
import type {
  NumberAccountsImpactResponse,
  OrganisationPhoneNumbersResponse,
  UpdateNumberAccountsBody,
  UpdateNumberAccountsResponse,
} from '@magick-agency/contracts/api/agency/phone-numbers';

/**
 * The numbers the account in view may call from (`GET /phone-numbers`). Always sent with the
 * account (`X-Account-Id`): the server leaves out numbers dedicated to other accounts (AN5), so
 * every caller-ID picker reads this one account-scoped list.
 */
export async function listMyPhoneNumbers(tenantId: string, accountId?: string): Promise<TenantPhoneAssignment[]> {
  const res = await apiFetch<{ phone_numbers: TenantPhoneAssignment[] }>(
    ENDPOINTS.phoneNumbers.base, {}, tenantId, accountId
  );
  return res.phone_numbers;
}

/*
  Settings › Phone numbers (docs/decisions.md AN3): which of the organisation's accounts may use
  each of its numbers. Organisation-wide, so sent WITHOUT `X-Account-Id`: the server judges the
  caller's organisation-wide seat (`agency.phone_numbers.manage`), not a seat in the account in view.
*/
const ORGANISATION = `${ENDPOINTS.phoneNumbers.base}/organisation`;

/** `GET /phone-numbers/organisation`: every number of the organisation, with who may use it. */
export async function listOrganisationPhoneNumbers(tenantId: string): Promise<OrganisationPhoneNumbersResponse> {
  return apiFetch<OrganisationPhoneNumbersResponse>(ORGANISATION, {}, tenantId);
}

/**
 * `GET /phone-numbers/organisation/:assignmentId/impact?accounts=…`: what a save would take away
 * (AN10). `accounts` null asks about "All accounts" (the parameter is left out).
 */
export async function getNumberAccountsImpact(
  tenantId: string,
  assignmentId: string,
  accounts: readonly string[] | null,
): Promise<NumberAccountsImpactResponse> {
  const query = accounts === null ? '' : `?accounts=${accounts.map(encodeURIComponent).join(',')}`;
  return apiFetch<NumberAccountsImpactResponse>(
    `${ORGANISATION}/${encodeURIComponent(assignmentId)}/impact${query}`, {}, tenantId,
  );
}

/** `PUT /phone-numbers/organisation/:assignmentId/accounts`: who may call from the number. */
export async function updateNumberAccounts(
  tenantId: string,
  assignmentId: string,
  body: UpdateNumberAccountsBody,
): Promise<UpdateNumberAccountsResponse> {
  return apiFetch<UpdateNumberAccountsResponse>(
    `${ORGANISATION}/${encodeURIComponent(assignmentId)}/accounts`,
    { method: 'PUT', body: JSON.stringify(body) },
    tenantId,
  );
}

// There are no tag/untag or inbound-configuration calls (`tagPhoneNumber`,
// `untagPhoneNumber`, `listInboundConfig`, `putInboundConfig`,
// `deleteInboundConfig`, `checkInboundConflict`): that is AI-platform number
// management, with no console caller in agency.
