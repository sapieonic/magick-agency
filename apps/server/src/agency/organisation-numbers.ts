import type {
  NumberAccountsErrorCode,
  NumberAccountsImpactResponse,
  NumberCampaignUse,
  OrganisationPhoneNumber,
  UpdateNumberAccountsBody,
} from '@magick-agency/contracts/api/agency/phone-numbers';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import {
  tenantPhoneAssignmentRepository,
  type NumberCampaignRow,
  type OrganisationNumberRow,
} from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { agencyInboundRouteRepository } from '../db/repositories/agency/inbound-route.repository.js';
import { invalidateDialableCallerIds } from './campaign-dialability.js';

/**
 * The organisation's phone numbers and which of its accounts may use each (docs/decisions.md
 * AN3–AN12). Super admins assign numbers to the organisation; an Organisation admin decides
 * here which accounts may call from each: every account (no tags) or only the ticked ones
 * (tags), with an account's default among them.
 *
 * An edit is one transaction. Locks are taken in one order: the route a move names (as an
 * attach takes it), the number's row `FOR UPDATE` (an attach holds it `FOR SHARE`, so the two
 * queue, AN11), the assignment row, then the accounts whose default it sets (AN8). The inbound
 * route on the number is then dealt with as the body says (never silently, AN11), the tags are
 * replaced, and the answer is read in the same transaction, so a retire committing just after
 * cannot leave it with nothing to answer. The dialable caller-ID cache is then cleared, so every
 * campaign's next dial follows the new set (AN5).
 */

export type NumberAccountsResult =
  | { ok: true; number: OrganisationPhoneNumber; before: string[]; after: string[]; inbound: { routeId: string; action: 'detach' | 'move'; toRouteId?: string } | null }
  | { ok: false; status: 400 | 404 | 409; code: NumberAccountsErrorCode | 'not_found'; details?: Record<string, unknown> };

/** Who may use the number after `body`: `null` is every account. */
function wantedAccounts(body: UpdateNumberAccountsBody): string[] | null {
  return body.used_by === 'all' ? null : body.accounts.map((a) => a.account_id);
}

/** Whether `accountId` keeps the number under `wanted` (null: every account). */
function keeps(wanted: readonly string[] | null, accountId: string): boolean {
  return wanted === null || wanted.includes(accountId);
}

function toCampaignUse(row: NumberCampaignRow): NumberCampaignUse {
  return {
    campaign_id: row.campaign_id,
    campaign_name: row.campaign_name,
    account_id: row.account_id,
    account_name: row.account_name,
    status: row.status,
  };
}

/** The campaigns' wire rows by their number, each number's in the order they came. */
function campaignsByNumber(campaigns: readonly NumberCampaignRow[]): Map<string, NumberCampaignUse[]> {
  const out = new Map<string, NumberCampaignUse[]>();
  for (const c of campaigns) {
    const list = out.get(c.phone_number);
    if (list) list.push(toCampaignUse(c));
    else out.set(c.phone_number, [toCampaignUse(c)]);
  }
  return out;
}

/** The wire row for one number, its campaigns (from {@link campaignsByNumber}) attached. */
function toOrganisationNumber(row: OrganisationNumberRow, byNumber: ReadonlyMap<string, NumberCampaignUse[]>): OrganisationPhoneNumber {
  return {
    assignment_id: row.assignment_id,
    phone_number_id: row.phone_number_id,
    phone_number: row.phone_number,
    label: row.label,
    provider_name: row.provider_name,
    telephony_credential_id: row.telephony_credential_id,
    // Dedicated by any tag, even when none of its tagged accounts is live any more (AN15): the
    // pickers and the dial count every tag, so it is never shown as shared.
    used_by: row.tagged ? 'accounts' : 'all',
    accounts: row.accounts,
    campaigns: byNumber.get(row.phone_number) ?? [],
    inbound_route: row.inbound_route,
    inbound_linked: row.inbound_linked,
  };
}

/** Every number of the organisation, as Settings › Phone numbers lists them (AN9). */
export async function listOrganisationNumbers(tenantId: string): Promise<OrganisationPhoneNumber[]> {
  const rows = await tenantPhoneAssignmentRepository.listOrganisationNumbers(tenantId);
  const campaigns = await tenantPhoneAssignmentRepository.campaignsUsingNumbers(tenantId, rows.map((r) => r.phone_number));
  const byNumber = campaignsByNumber(campaigns);
  return rows.map((row) => toOrganisationNumber(row, byNumber));
}

/**
 * What giving the number to `wanted` (null: every account) would take away (AN10): the
 * campaigns in accounts that lose it, the inbound route if its account loses it, and the
 * routes of accounts that keep it, to move the number to. Null when the organisation has no
 * such number.
 */
export async function numberAccountsImpact(
  tenantId: string,
  assignmentId: string,
  wanted: readonly string[] | null,
): Promise<NumberAccountsImpactResponse | null> {
  const [row] = await tenantPhoneAssignmentRepository.listOrganisationNumbers(tenantId, assignmentId);
  if (!row) return null;
  const campaigns = await tenantPhoneAssignmentRepository.campaignsUsingNumbers(tenantId, [row.phone_number]);
  const route = row.inbound_route && !keeps(wanted, row.inbound_route.account_id) ? row.inbound_route : null;
  const keepers = wanted ?? (await accountRepository.findByTenantId(tenantId)).map((a) => a.id);
  const moveTargets = route
    ? (await agencyInboundRouteRepository.liveRoutesOfAccounts(tenantId, keepers)).filter((r) => r.route_id !== route.route_id)
    : [];
  return {
    campaigns: campaigns.filter((c) => !keeps(wanted, c.account_id)).map(toCampaignUse),
    inbound_route: route,
    move_targets: moveTargets,
  };
}

/**
 * Change who may use the number (AN4, AN11). `tenantAccountIds` is the organisation's live
 * accounts (an account not among them is `account_not_found`).
 */
export async function updateNumberAccounts(input: {
  tenantId: string;
  assignmentId: string;
  body: UpdateNumberAccountsBody;
  tenantAccountIds: ReadonlySet<string>;
  userId: string | null;
}): Promise<NumberAccountsResult> {
  const { tenantId, assignmentId, body } = input;
  if (body.used_by === 'accounts') {
    if (body.accounts.length === 0) return { ok: false, status: 400, code: 'no_accounts' };
    if (body.accounts.some((a) => !input.tenantAccountIds.has(a.account_id))) {
      return { ok: false, status: 400, code: 'account_not_found' };
    }
  }
  const wanted = wantedAccounts(body);
  const tags = body.used_by === 'all' ? [] : body.accounts;

  const result = await withTransaction(async (client, tx): Promise<NumberAccountsResult> => {
    // The route a move names, locked first, as an attach locks its route before the number.
    const moveTo = body.inbound?.action === 'move' ? body.inbound.route_id : null;
    if (moveTo !== null) {
      await client.query(
        `SELECT 1 FROM agency_inbound_routes WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL FOR UPDATE`,
        [moveTo, tenantId],
      );
    }
    if (!await tenantPhoneAssignmentRepository.lockAssignmentNumber(client, tenantId, assignmentId)) {
      await tx.rollback();
      return { ok: false, status: 404, code: 'not_found' };
    }
    const locked = await tenantPhoneAssignmentRepository.lockAssignment(client, tenantId, assignmentId);
    if (!locked) {
      await tx.rollback();
      return { ok: false, status: 404, code: 'not_found' };
    }
    await tenantPhoneAssignmentRepository.lockAccountsForDefault(client, tags.filter((t) => t.is_default).map((t) => t.account_id));

    // The number's inbound route, read with the number's row held: an attach of it either
    // committed before (and is seen here) or waits for this save (AN11).
    const { rows: routes } = await client.query<{ route_id: string; route_name: string; account_id: string }>(
      `SELECT r.id AS route_id, r.name AS route_name, r.account_id
         FROM agency_inbound_route_numbers rn
         JOIN agency_inbound_routes r ON r.id = rn.route_id AND r.deleted_at IS NULL
        WHERE rn.phone_number_id = $1::uuid AND rn.detached_at IS NULL
        LIMIT 1`,
      [locked.phone_number_id],
    );
    const route = routes[0];
    const routeLoses = route !== undefined && !keeps(wanted, route.account_id);
    if (routeLoses && !body.inbound) {
      await tx.rollback();
      return {
        ok: false,
        status: 409,
        code: 'inbound_route_affected',
        details: { route_id: route.route_id, route_name: route.route_name, account_id: route.account_id },
      };
    }

    const { before, after } = await tenantPhoneAssignmentRepository.replaceAccountTags(client, assignmentId, tags, input.userId);

    let inbound: { routeId: string; action: 'detach' | 'move'; toRouteId?: string } | null = null;
    if (routeLoses && body.inbound) {
      await agencyInboundRouteRepository.detachNumberEverywhere(locked.phone_number_id, { client, detachedBy: input.userId });
      if (body.inbound.action === 'move') {
        const target = (await agencyInboundRouteRepository.liveRoutesOfAccounts(tenantId, wanted ?? [...input.tenantAccountIds]))
          .find((r) => r.route_id === moveTo);
        const attached = target
          ? await agencyInboundRouteRepository.attachInTransaction(client, {
            tenantId,
            accountId: target.account_id,
            routeId: target.route_id,
            phoneNumberId: locked.phone_number_id,
            attachedBy: input.userId,
          })
          : null;
        if (!attached?.ok) {
          await tx.rollback();
          return { ok: false, status: 400, code: 'move_target_invalid' };
        }
        inbound = { routeId: route.route_id, action: 'move', toRouteId: target!.route_id };
      } else {
        inbound = { routeId: route.route_id, action: 'detach' };
      }
    }

    // The answer, read in this transaction: the number's row is still held, so it is there.
    const [row] = await tenantPhoneAssignmentRepository.listOrganisationNumbers(tenantId, assignmentId, client);
    const campaigns = row ? await tenantPhoneAssignmentRepository.campaignsUsingNumbers(tenantId, [row.phone_number], client) : [];
    const number: OrganisationPhoneNumber = row
      ? toOrganisationNumber(row, campaignsByNumber(campaigns))
      : {
        assignment_id: assignmentId,
        phone_number_id: locked.phone_number_id,
        phone_number: locked.phone_number,
        label: null,
        provider_name: '',
        telephony_credential_id: null,
        used_by: after.length === 0 ? 'all' : 'accounts',
        accounts: [],
        campaigns: [],
        inbound_route: null,
        inbound_linked: false,
      };

    return {
      ok: true,
      number,
      before: before.map((t) => t.account_id),
      after: after.map((t) => t.account_id),
      inbound,
    };
  }, { pool: getPool() });

  if (!result.ok) return result;
  invalidateDialableCallerIds();
  return result;
}
