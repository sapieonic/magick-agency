import type { PoolClient } from 'pg';
import { getPool } from '../connection.js';
import { withTransaction } from '../utils/transaction.js';
import { LIVE_CAMPAIGN } from './live-campaign.js';
import { digitsSql } from './phone-digits.js';
import type {
  TenantPhoneAssignmentRecord,
  PhoneAccountTagRecord,
} from '../models/tenant-phone-assignment.model.js';

/**
 * Where a caller ID stands for a campaign on the service's own carrier account in one account
 * (docs/decisions.md AN5, AN6):
 *  - `available`: one of the organisation's active, unpinned numbers, shared or dedicated to
 *    this account;
 *  - `other_accounts`: one of the organisation's numbers, dedicated to other accounts only;
 *  - `not_in_inventory`: not one of the organisation's active numbers on the service's carrier
 *    account of the campaign's carrier (not assigned to it, retired, pinned to a carrier account
 *    of an organisation, or on another carrier: a number on VoiceLink's service account is not
 *    dialled by a campaign on Twilio's).
 */
export type ServiceNumberStanding = 'available' | 'other_accounts' | 'not_in_inventory';

/** One row of {@link TenantPhoneAssignmentRepository.listOrganisationNumbers}. */
export interface OrganisationNumberRow {
  assignment_id: string;
  phone_number_id: string;
  phone_number: string;
  label: string | null;
  provider_name: string;
  telephony_credential_id: string | null;
  inbound_linked: boolean;
  /** Any account tag at all: dedicated, even when none of its tagged accounts is live (AN15). */
  tagged: boolean;
  /** The live accounts it is dedicated to (a deleted account's tag is left out). */
  accounts: Array<{ account_id: string; account_name: string; is_default: boolean }>;
  inbound_route: { route_id: string; route_name: string; account_id: string; account_name: string } | null;
}

/** A live campaign holding one of the numbers as a caller ID. */
export interface NumberCampaignRow {
  phone_number: string;
  campaign_id: string;
  campaign_name: string;
  account_id: string;
  account_name: string;
  status: string;
}

/**
 * The tags SQL of one assignment row aliased `tpa`, as JSON: its live accounts only. A tag on a
 * deleted account (`accounts.status = 'deleted'`) is not shown as one the number serves; the
 * number still counts as dedicated ({@link TAGGED_SQL}), because the tag rule the pickers and the
 * dial read counts every tag (AN15).
 */
const TAGS_JSON = `COALESCE((
  SELECT json_agg(json_build_object('account_id', pat.account_id, 'account_name', a.name, 'is_default', pat.is_default)
                  ORDER BY a.created_at, a.id)
    FROM phone_account_tags pat JOIN accounts a ON a.id = pat.account_id
   WHERE pat.assignment_id = tpa.id AND a.status <> 'deleted'
), '[]'::json)`;

/** Whether the assignment `tpa` has any tag at all: dedicated, even when no tagged account is live. */
const TAGGED_SQL = `EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id)`;


/**
 * The number is pinned to a tenant's own carrier account (`phone_numbers.telephony_credential_id`,
 * decisions B18, PL5, CR7: synced from it or added by hand onto it) and the assignment names
 * another tenant. Such a number belongs to its credential's tenant: assigned elsewhere, another
 * tenant's calls would present a number billed to, and dialled on, someone else's account. Keyed
 * on the credential, never the carrier.
 */
export class PhoneNumberOtherTenantError extends Error {
  readonly code = 'phone_number_other_tenant';
  constructor(readonly phoneNumberId: string, readonly tenantId: string) {
    super(`Phone number ${phoneNumberId} is on another tenant's carrier account; it cannot be assigned to tenant ${tenantId}`);
    this.name = 'PhoneNumberOtherTenantError';
  }
}

export class TenantPhoneAssignmentRepository {
  /**
   * Assign a number to a tenant. A number pinned to a tenant credential (synced, or added by
   * hand, CR7) is assignable only to that credential's tenant (PL5): checked IN the insert (`INSERT … SELECT … WHERE`), so
   * every caller is held to it, not only the super-admin route, and nothing can slip in
   * between a check and the write. Throws {@link PhoneNumberOtherTenantError} when it does
   * not hold; a number or tenant that does not exist is the FK's `23503`, a repeat the
   * unique index's `23505`, as before.
   */
  async assign(
    tenantId: string,
    phoneNumberId: string,
    isDefault: boolean,
    assignedBy?: string,
  ): Promise<TenantPhoneAssignmentRecord> {
    // The number's row is taken `FOR SHARE` first, in a statement of its own, so the insert's
    // check reads the pin as it stands once any pin in flight (`phoneNumberRepository
    // .pinToCredential`, which holds the row `FOR UPDATE`) has committed. In one statement the
    // check would read the snapshot from before the pin and assign a number just pinned to
    // another tenant's credential.
    const row = await withTransaction(async (client) => {
      await client.query(`SELECT 1 FROM phone_numbers WHERE id = $1::uuid FOR SHARE`, [phoneNumberId]);
      const result = await client.query<TenantPhoneAssignmentRecord>(
        `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id, is_default, assigned_by)
         SELECT $1::uuid, $2::uuid, $3, $4
          WHERE NOT EXISTS (
            SELECT 1
              FROM phone_numbers pn
              JOIN telephony_credentials tc ON tc.id = pn.telephony_credential_id
             WHERE pn.id = $2::uuid AND tc.tenant_id <> $1::uuid
          )
         RETURNING *`,
        [tenantId, phoneNumberId, isDefault, assignedBy || null],
      );
      return result.rows[0];
    }, { pool: getPool() });
    if (!row) throw new PhoneNumberOtherTenantError(phoneNumberId, tenantId);
    return row;
  }

  async findById(assignmentId: string): Promise<TenantPhoneAssignmentRecord | null> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord>(
      `SELECT tpa.*, pn.phone_number, pn.label, pn.max_concurrent_calls, pn.capabilities, pn.region, pn.telephony_credential_id,
              tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM tenant_phone_assignments tpa
       JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE tpa.id = $1`,
      [assignmentId],
    );
    return result.rows[0] || null;
  }

  async unassign(tenantId: string, phoneNumberId: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `DELETE FROM tenant_phone_assignments WHERE tenant_id = $1 AND phone_number_id = $2`,
      [tenantId, phoneNumberId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async findByTenantId(tenantId: string): Promise<TenantPhoneAssignmentRecord[]> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord>(
      `SELECT tpa.*, pn.phone_number, pn.label, pn.max_concurrent_calls, pn.capabilities, pn.region, pn.telephony_credential_id,
              tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM tenant_phone_assignments tpa
       JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE tpa.tenant_id = $1 AND pn.status = 'active'
       ORDER BY tpa.is_default DESC, pn.phone_number ASC`,
      [tenantId],
    );
    return result.rows;
  }

  async findByPhoneNumberId(phoneNumberId: string): Promise<(TenantPhoneAssignmentRecord & { tenant_name?: string })[]> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord & { tenant_name?: string }>(
      `SELECT tpa.*, t.name AS tenant_name
       FROM tenant_phone_assignments tpa
       JOIN tenants t ON t.id = tpa.tenant_id
       WHERE tpa.phone_number_id = $1`,
      [phoneNumberId],
    );
    return result.rows;
  }

  async findByTenantAndPhoneString(
    tenantId: string,
    phoneNumber: string,
  ): Promise<TenantPhoneAssignmentRecord | null> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord>(
      `SELECT tpa.*, pn.phone_number, pn.max_concurrent_calls, pn.telephony_credential_id,
              tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM tenant_phone_assignments tpa
       JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE tpa.tenant_id = $1 AND pn.phone_number = $2 AND pn.status = 'active'`,
      [tenantId, phoneNumber],
    );
    return result.rows[0] || null;
  }

  async findDefaultForTenant(tenantId: string): Promise<TenantPhoneAssignmentRecord | null> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord>(
      `SELECT tpa.*, pn.phone_number, pn.label, pn.max_concurrent_calls, pn.capabilities, pn.region, pn.telephony_credential_id,
              tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM tenant_phone_assignments tpa
       JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE tpa.tenant_id = $1 AND tpa.is_default = true AND pn.status = 'active'`,
      [tenantId],
    );
    return result.rows[0] || null;
  }

  async setDefault(tenantId: string, assignmentId: string): Promise<boolean> {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE tenant_phone_assignments SET is_default = false WHERE tenant_id = $1`,
        [tenantId],
      );
      const result = await client.query(
        `UPDATE tenant_phone_assignments SET is_default = true WHERE id = $1 AND tenant_id = $2`,
        [assignmentId, tenantId],
      );
      await client.query('COMMIT');
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async tagToAccount(
    assignmentId: string,
    accountId: string,
    isDefault: boolean,
    taggedBy?: string,
  ): Promise<PhoneAccountTagRecord> {
    const pool = getPool();
    const result = await pool.query<PhoneAccountTagRecord>(
      `INSERT INTO phone_account_tags (assignment_id, account_id, is_default, tagged_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [assignmentId, accountId, isDefault, taggedBy || null],
    );
    return result.rows[0]!;
  }

  async untagFromAccount(assignmentId: string, accountId: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `DELETE FROM phone_account_tags WHERE assignment_id = $1 AND account_id = $2`,
      [assignmentId, accountId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async findTagsForAssignment(assignmentId: string): Promise<PhoneAccountTagRecord[]> {
    const pool = getPool();
    const result = await pool.query<PhoneAccountTagRecord>(
      `SELECT pat.*, a.name AS account_name
       FROM phone_account_tags pat
       JOIN accounts a ON a.id = pat.account_id
       WHERE pat.assignment_id = $1`,
      [assignmentId],
    );
    return result.rows;
  }

  /**
   * The numbers an account may dial from: active numbers assigned to its tenant, untagged
   * or tagged to it, default first. A number synced from a tenant credential is offered
   * only while that credential is `active` (B20): a disabled, invalid or revoked
   * credential cannot dial, so its numbers are neither caller IDs (the soft phone's
   * bootstrap, default and untagged choice, the console's list) nor a route the
   * super-admin concurrency check may count.
   */
  async findAvailableForAccount(
    tenantId: string,
    accountId: string,
  ): Promise<(TenantPhoneAssignmentRecord & { assignment_id: string; account_default?: boolean; used_by?: 'all' | 'accounts' })[]> {
    const pool = getPool();
    const result = await pool.query<TenantPhoneAssignmentRecord & { assignment_id: string; account_default: boolean; used_by: 'all' | 'accounts' }>(
      `SELECT pn.phone_number, pn.label, pn.max_concurrent_calls, pn.capabilities, pn.region, pn.telephony_credential_id,
              tp.name AS provider_name, tp.display_name AS provider_display_name,
              tpa.id AS assignment_id, tpa.is_default,
              EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id AND pat.account_id = $2 AND pat.is_default) AS account_default,
              CASE WHEN EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id) THEN 'accounts' ELSE 'all' END AS used_by
       FROM tenant_phone_assignments tpa
       JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE tpa.tenant_id = $1 AND pn.status = 'active'
         AND (
           pn.telephony_credential_id IS NULL
           OR EXISTS (SELECT 1 FROM telephony_credentials tc WHERE tc.id = pn.telephony_credential_id AND tc.status = 'active')
         )
         AND (
           NOT EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id)
           OR EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id AND pat.account_id = $2)
         )
       ORDER BY account_default DESC, tpa.is_default DESC, pn.phone_number ASC`,
      [tenantId, accountId],
    );
    return result.rows;
  }

  /**
   * Which of `phoneNumbers` an account may dial from on tenant credential
   * `credentialId`: active numbers synced to that credential (0019), assigned to the
   * tenant and available to the account (the `findAvailableForAccount` rule). A
   * campaign pinned to the credential may name only these as caller IDs.
   */
  async findCredentialNumbersForAccount(
    tenantId: string,
    accountId: string,
    credentialId: string,
    phoneNumbers: readonly string[],
  ): Promise<string[]> {
    if (phoneNumbers.length === 0) return [];
    // Matched by digits (AN15), answered in the caller's own spelling of each number. A number
    // is allowed only when every inventory row with its digits allows it: a formatting variant
    // of a number the account may not use is never let through by another row.
    const pool = getPool();
    const result = await pool.query<{ phone_number: string }>(
      `SELECT n.num AS phone_number
         FROM unnest($4::varchar[]) AS n(num)
         JOIN phone_numbers pn ON ${digitsSql('pn.phone_number')} = ${digitsSql('n.num')} AND ${digitsSql('n.num')} <> ''
         LEFT JOIN tenant_phone_assignments tpa ON tpa.phone_number_id = pn.id AND tpa.tenant_id = $1
        GROUP BY n.num
       HAVING bool_and(
                tpa.id IS NOT NULL AND pn.telephony_credential_id = $3 AND pn.status = 'active'
                AND (
                  NOT EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id)
                  OR EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id AND pat.account_id = $2)
                )
              )`,
      [tenantId, accountId, credentialId, [...new Set(phoneNumbers)]],
    );
    return result.rows.map((r) => r.phone_number);
  }

  /**
   * Which of `phoneNumbers` are on carrier account `credentialId` at all: a number pinned to it
   * (synced, or added by hand, CR6), whatever its status or assignment. Matched by digits and
   * answered in the caller's own spelling (AN15). The standing read (AN7) tells a number the
   * account may no longer dial from it (`retired`: retired, unassigned or untagged since) from
   * one that was never the organisation's number on that carrier account (`not_in_inventory`).
   */
  async credentialNumbersAmong(credentialId: string, phoneNumbers: readonly string[]): Promise<string[]> {
    if (phoneNumbers.length === 0) return [];
    const { rows } = await getPool().query<{ phone_number: string }>(
      `SELECT DISTINCT n.num AS phone_number
         FROM unnest($2::varchar[]) AS n(num)
         JOIN phone_numbers pn ON ${digitsSql('pn.phone_number')} = ${digitsSql('n.num')} AND ${digitsSql('n.num')} <> ''
        WHERE pn.telephony_credential_id = $1::uuid`,
      [credentialId, [...new Set(phoneNumbers)]],
    );
    return rows.map((r) => r.phone_number);
  }

  /**
   * Where each of `phoneNumbers` stands for a service-account campaign of `accountId` on carrier
   * `provider` (the campaign's `telephony_provider`, a `telephony_providers.name`, compared
   * ignoring case) ({@link ServiceNumberStanding}). One statement; numbers not found are
   * `not_in_inventory`, and so is a number of the organisation on another carrier (AN2: the
   * carrier would refuse it, or present a number it does not hold). A number dedicated to other
   * accounts is `other_accounts` on any carrier (AN5). Matched by digits (AN15): when several
   * inventory rows share a number's digits, the strictest answer wins (dedicated to other
   * accounts, then available, then not in the inventory), so a formatting variant of a dedicated
   * number is `other_accounts`, never `not_in_inventory`.
   */
  async serviceNumberStanding(
    tenantId: string,
    accountId: string,
    provider: string,
    phoneNumbers: readonly string[],
    db: Pick<PoolClient, 'query'> = getPool(),
  ): Promise<Map<string, ServiceNumberStanding>> {
    const out = new Map<string, ServiceNumberStanding>();
    if (phoneNumbers.length === 0) return out;
    const { rows } = await db.query<{ phone_number: string; rank: number }>(
      `SELECT n.num AS phone_number,
              MAX(CASE
                    WHEN tpa.id IS NULL THEN 0
                    WHEN EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id)
                     AND NOT EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id AND pat.account_id = $2::uuid)
                      THEN 2
                    WHEN pn.status <> 'active' OR pn.telephony_credential_id IS NOT NULL THEN 0
                    WHEN NOT EXISTS (SELECT 1 FROM telephony_providers tp WHERE tp.id = pn.provider_id AND lower(tp.name) = lower($4::text)) THEN 0
                    ELSE 1
                  END)::int AS rank
         FROM unnest($3::varchar[]) AS n(num)
         LEFT JOIN phone_numbers pn ON ${digitsSql('pn.phone_number')} = ${digitsSql('n.num')} AND ${digitsSql('n.num')} <> ''
         LEFT JOIN tenant_phone_assignments tpa ON tpa.phone_number_id = pn.id AND tpa.tenant_id = $1::uuid
        GROUP BY n.num`,
      [tenantId, accountId, [...new Set(phoneNumbers)], provider],
    );
    const standing: Record<number, ServiceNumberStanding> = { 0: 'not_in_inventory', 1: 'available', 2: 'other_accounts' };
    for (const row of rows) out.set(row.phone_number, standing[row.rank] ?? 'not_in_inventory');
    return out;
  }

  /**
   * Which of `phoneNumbers` are the organisation's numbers dedicated to other accounts only:
   * never dialled by, nor offered to, `accountId` (AN5), on any carrier account. Matched by
   * digits and answered in the caller's own spelling (AN15).
   */
  async dedicatedElsewhere(
    tenantId: string,
    accountId: string,
    phoneNumbers: readonly string[],
  ): Promise<string[]> {
    if (phoneNumbers.length === 0) return [];
    const { rows } = await getPool().query<{ phone_number: string }>(
      `SELECT DISTINCT n.num AS phone_number
         FROM unnest($3::varchar[]) AS n(num)
         JOIN phone_numbers pn ON ${digitsSql('pn.phone_number')} = ${digitsSql('n.num')} AND ${digitsSql('n.num')} <> ''
         JOIN tenant_phone_assignments tpa ON tpa.phone_number_id = pn.id AND tpa.tenant_id = $1::uuid
        WHERE EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id)
          AND NOT EXISTS (SELECT 1 FROM phone_account_tags pat WHERE pat.assignment_id = tpa.id AND pat.account_id = $2::uuid)`,
      [tenantId, accountId, [...new Set(phoneNumbers)]],
    );
    return rows.map((r) => r.phone_number);
  }

  /**
   * Every number assigned to the organisation, with the accounts it is dedicated to (none:
   * every account) and the live inbound route answering it (AN9). Oldest account first in
   * each number's list; numbers in order.
   */
  async listOrganisationNumbers(
    tenantId: string,
    assignmentId?: string,
    db: Pick<PoolClient, 'query'> = getPool(),
  ): Promise<OrganisationNumberRow[]> {
    const { rows } = await db.query<OrganisationNumberRow>(
      `SELECT tpa.id AS assignment_id, pn.id AS phone_number_id, pn.phone_number, pn.label,
              tp.name AS provider_name, pn.telephony_credential_id,
              pn.inbound_linked_at IS NOT NULL AS inbound_linked,
              ${TAGGED_SQL} AS tagged,
              ${TAGS_JSON} AS accounts,
              (SELECT json_build_object('route_id', r.id, 'route_name', r.name, 'account_id', r.account_id, 'account_name', a.name)
                 FROM agency_inbound_route_numbers rn
                 JOIN agency_inbound_routes r ON r.id = rn.route_id AND r.deleted_at IS NULL
                 JOIN accounts a ON a.id = r.account_id
                WHERE rn.phone_number_id = pn.id AND rn.detached_at IS NULL
                LIMIT 1) AS inbound_route
         FROM tenant_phone_assignments tpa
         JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
         JOIN telephony_providers tp ON tp.id = pn.provider_id
        WHERE tpa.tenant_id = $1::uuid AND pn.status = 'active'
          AND ($2::uuid IS NULL OR tpa.id = $2::uuid)
        ORDER BY pn.phone_number`,
      [tenantId, assignmentId ?? null],
    );
    return rows;
  }

  /**
   * The organisation's live campaigns (draft to stopping) holding any of `phoneNumbers` as a
   * caller ID, in their pool or as an agent's dedicated caller ID (0018), by number. Matched by
   * digits, as the dial matches it (AN15): a campaign storing "919876543210" or
   * "+91 98765 43210" holds "+919876543210" and is named; each row's `phone_number` is the number
   * asked about, so the caller groups the rows by its own spelling.
   */
  async campaignsUsingNumbers(
    tenantId: string,
    phoneNumbers: readonly string[],
    db: Pick<PoolClient, 'query'> = getPool(),
  ): Promise<NumberCampaignRow[]> {
    if (phoneNumbers.length === 0) return [];
    const { rows } = await db.query<NumberCampaignRow>(
      `SELECT DISTINCT n.num AS phone_number, c.id AS campaign_id, c.name AS campaign_name,
              c.account_id, a.name AS account_name, c.status
         FROM unnest($2::varchar[]) AS n(num)
         JOIN agency_campaigns c ON c.tenant_id = $1::uuid AND c.status IN ${LIVE_CAMPAIGN}
         JOIN accounts a ON a.id = c.account_id
        WHERE ${digitsSql('n.num')} <> ''
          AND (EXISTS (SELECT 1 FROM unnest(c.caller_ids) AS cid(num) WHERE ${digitsSql('cid.num')} = ${digitsSql('n.num')})
               OR EXISTS (SELECT 1 FROM agency_campaign_agent_caller_ids d
                           WHERE d.campaign_id = c.id AND ${digitsSql('d.caller_id')} = ${digitsSql('n.num')}))
        ORDER BY a.name, c.name`,
      [tenantId, [...new Set(phoneNumbers)]],
    );
    return rows;
  }

  /**
   * Lock the number's own row (`phone_numbers`) `FOR UPDATE` in the caller's transaction, ahead of
   * the assignment (the order an assign takes them in: the number first). An inbound attach holds
   * the number's row `FOR SHARE` while it checks and writes (`attachLocked`), so an edit of the
   * number's accounts and an attach of it queue: the edit reads the route only once an attach has
   * committed, and an attach reads the tags only once the edit has (AN11). Null when the
   * organisation has no such assignment.
   */
  async lockAssignmentNumber(
    client: Pick<PoolClient, 'query'>,
    tenantId: string,
    assignmentId: string,
  ): Promise<{ phone_number_id: string } | null> {
    const { rows } = await client.query<{ phone_number_id: string }>(
      `SELECT pn.id AS phone_number_id
         FROM phone_numbers pn
        WHERE pn.id = (SELECT tpa.phone_number_id FROM tenant_phone_assignments tpa WHERE tpa.id = $1::uuid AND tpa.tenant_id = $2::uuid)
          FOR UPDATE`,
      [assignmentId, tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * Lock the accounts whose default a save sets, `FOR NO KEY UPDATE` in id order, before any tag
   * row is touched: two saves making one account's default two different numbers queue, and the
   * second clears the first's default instead of colliding with it on `idx_phone_account_default`
   * (23505) or deadlocking (AN8).
   */
  async lockAccountsForDefault(client: Pick<PoolClient, 'query'>, accountIds: readonly string[]): Promise<void> {
    if (accountIds.length === 0) return;
    await client.query(
      `SELECT 1 FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`,
      [[...new Set(accountIds)]],
    );
  }

  /**
   * Lock the organisation's assignment row `FOR UPDATE` in the caller's transaction, so two
   * edits of one number's accounts queue. Null when the organisation has no such assignment.
   */
  async lockAssignment(
    client: Pick<PoolClient, 'query'>,
    tenantId: string,
    assignmentId: string,
  ): Promise<{ id: string; phone_number_id: string; phone_number: string } | null> {
    const { rows } = await client.query<{ id: string; phone_number_id: string; phone_number: string }>(
      `SELECT tpa.id, tpa.phone_number_id, pn.phone_number
         FROM tenant_phone_assignments tpa
         JOIN phone_numbers pn ON pn.id = tpa.phone_number_id
        WHERE tpa.id = $1::uuid AND tpa.tenant_id = $2::uuid AND pn.status = 'active'
          FOR UPDATE OF tpa`,
      [assignmentId, tenantId],
    );
    return rows[0] ?? null;
  }

  /**
   * Make `tags` the number's whole set of account tags, in the caller's transaction (AN4): an
   * empty set is "every account". An account default (`is_default`) clears that account's
   * default on any other number first, so an account keeps at most one
   * (`idx_phone_account_default`). Returns the tags before and after.
   */
  async replaceAccountTags(
    client: Pick<PoolClient, 'query'>,
    assignmentId: string,
    tags: ReadonlyArray<{ account_id: string; is_default: boolean }>,
    taggedBy: string | null,
  ): Promise<{ before: Array<{ account_id: string; is_default: boolean }>; after: Array<{ account_id: string; is_default: boolean }> }> {
    const { rows: before } = await client.query<{ account_id: string; is_default: boolean }>(
      `SELECT account_id, is_default FROM phone_account_tags WHERE assignment_id = $1::uuid ORDER BY account_id`,
      [assignmentId],
    );
    const keep = tags.map((t) => t.account_id);
    await client.query(
      `DELETE FROM phone_account_tags WHERE assignment_id = $1::uuid AND NOT (account_id = ANY($2::uuid[]))`,
      [assignmentId, keep],
    );
    for (const tag of tags) {
      if (tag.is_default) {
        await client.query(
          `UPDATE phone_account_tags SET is_default = false
            WHERE account_id = $1::uuid AND is_default AND assignment_id <> $2::uuid`,
          [tag.account_id, assignmentId],
        );
      }
      await client.query(
        `INSERT INTO phone_account_tags (assignment_id, account_id, is_default, tagged_by)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid)
         ON CONFLICT (assignment_id, account_id) DO UPDATE SET is_default = EXCLUDED.is_default`,
        [assignmentId, tag.account_id, tag.is_default, taggedBy],
      );
    }
    const { rows: after } = await client.query<{ account_id: string; is_default: boolean }>(
      `SELECT account_id, is_default FROM phone_account_tags WHERE assignment_id = $1::uuid ORDER BY account_id`,
      [assignmentId],
    );
    return { before, after };
  }

  /**
   * "Used by" for super-admin's numbers list (AN13): for each of `phoneNumberIds`, every
   * organisation it is assigned to, with its account tags.
   */
  async usedByForNumbers(phoneNumberIds: readonly string[]): Promise<Array<{
    phone_number_id: string;
    tenant_id: string;
    tenant_name: string;
    tagged: boolean;
    accounts: Array<{ account_id: string; account_name: string; is_default: boolean }>;
  }>> {
    if (phoneNumberIds.length === 0) return [];
    const { rows } = await getPool().query(
      `SELECT tpa.phone_number_id, tpa.tenant_id, t.name AS tenant_name, ${TAGGED_SQL} AS tagged, ${TAGS_JSON} AS accounts
         FROM tenant_phone_assignments tpa
         JOIN tenants t ON t.id = tpa.tenant_id
        WHERE tpa.phone_number_id = ANY($1::uuid[])
        ORDER BY t.name`,
      [[...phoneNumberIds]],
    );
    return rows;
  }

  async setAccountDefault(
    assignmentId: string,
    accountId: string,
    taggedBy?: string,
  ): Promise<PhoneAccountTagRecord> {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Clear existing default for this account
      await client.query(
        `UPDATE phone_account_tags SET is_default = false WHERE account_id = $1 AND is_default = true`,
        [accountId],
      );
      // Upsert tag with is_default = true
      const result = await client.query<PhoneAccountTagRecord>(
        `INSERT INTO phone_account_tags (assignment_id, account_id, is_default, tagged_by)
         VALUES ($1, $2, true, $3)
         ON CONFLICT (assignment_id, account_id)
         DO UPDATE SET is_default = true
         RETURNING *`,
        [assignmentId, accountId, taggedBy || null],
      );
      await client.query('COMMIT');
      return result.rows[0]!;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async isPhoneAccessibleToAccount(assignmentId: string, accountId: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query<{ accessible: boolean }>(
      `SELECT CASE
         WHEN NOT EXISTS (SELECT 1 FROM phone_account_tags WHERE assignment_id = $1) THEN true
         WHEN EXISTS (SELECT 1 FROM phone_account_tags WHERE assignment_id = $1 AND account_id = $2) THEN true
         ELSE false
       END AS accessible`,
      [assignmentId, accountId],
    );
    return result.rows[0]?.accessible ?? false;
  }
}

export const tenantPhoneAssignmentRepository = new TenantPhoneAssignmentRepository();
