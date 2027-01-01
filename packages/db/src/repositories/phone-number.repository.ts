import type { PoolClient } from 'pg';
import { getPool } from '../connection.js';
import { withTransaction } from '../utils/transaction.js';
import { LIVE_CAMPAIGN } from './live-campaign.js';
import { digitsMatchSql, digitsSql } from './phone-digits.js';
import type {
  PhoneNumberRecord,
  CreatePhoneNumberInput,
  UpdatePhoneNumberInput,
  SyncedNumberInput,
  NumberSyncResult,
  CampaignHoldingInactiveNumbers,
  ClearedInboundLink,
  PhoneNumberInboundLinkRecord,
  UnroutedMissedSummary,
  CreatePinnedPhoneNumberResult,
  PinPhoneNumberResult,
  CampaignHoldingCallerId,
} from '../models/phone-number.model.js';

/**
 * The inbound link read (`PhoneNumberInboundLinkRecord`): the number, its credential, whether it
 * is assigned to that credential's tenant, and the live route answering it. `pn` is the number.
 */
const INBOUND_LINK_SELECT = `
  SELECT pn.id AS phone_number_id, pn.phone_number, pn.status, tp.name AS provider_name, pn.telephony_credential_id,
         pn.inbound_linked_at, pn.inbound_previous_app_id,
         c.label AS credential_label, c.status AS credential_status, c.tenant_id AS credential_tenant_id,
         c.inbound_app_id AS credential_app_id,
         (c.id IS NOT NULL AND EXISTS (
           SELECT 1 FROM tenant_phone_assignments tpa
            WHERE tpa.phone_number_id = pn.id AND tpa.tenant_id = c.tenant_id)) AS assigned,
         r.id AS route_id, r.name AS route_name, r.account_id AS route_account_id
    FROM phone_numbers pn
    JOIN telephony_providers tp ON tp.id = pn.provider_id
    LEFT JOIN telephony_credentials c ON c.id = pn.telephony_credential_id
    LEFT JOIN agency_inbound_route_numbers rn ON rn.phone_number_id = pn.id AND rn.detached_at IS NULL
    LEFT JOIN agency_inbound_routes r ON r.id = rn.route_id`;

/**
 * Assign the active numbers pinned to `credentialId` to the credential's tenant, untagged, so
 * every account of the tenant may dial from them (B20, PL5). `phoneNumberIds` narrows it to those
 * numbers (a number added by hand, CR6); null: every one of the credential's (a sync). Existing
 * assignments, with their account tags and default, are left as they are. Runs in the caller's
 * transaction, which holds the credential row.
 */
async function assignPinnedToCredentialTenant(
  client: PoolClient,
  tenantId: string,
  credentialId: string,
  adminId: string | null,
  phoneNumberIds: readonly string[] | null,
): Promise<void> {
  await client.query(
    `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id, is_default, assigned_by)
     SELECT $1::uuid, pn.id, false, $3::uuid
       FROM phone_numbers pn
      WHERE pn.telephony_credential_id = $2::uuid AND pn.status = 'active'
        AND ($4::uuid[] IS NULL OR pn.id = ANY($4::uuid[]))
     ON CONFLICT (tenant_id, phone_number_id) DO NOTHING`,
    [tenantId, credentialId, adminId, phoneNumberIds === null ? null : [...phoneNumberIds]],
  );
}

/**
 * A number and its SIP trunk do not go together (docs/gossip.md GS2): `trunk_required`, a `gossip`
 * number without one (a deleted number has let go of its trunk, so it comes back only with one, `GossipTrunkRepository.moveNumber`);
 * `trunk_not_allowed`, a trunk on another carrier's number; `trunk_not_found`, no such trunk.
 */
export class PhoneNumberTrunkError extends Error {
  constructor(readonly reason: 'trunk_required' | 'trunk_not_allowed' | 'trunk_not_found') {
    super(`Phone number refused: ${reason}`);
    this.name = 'PhoneNumberTrunkError';
  }
}

export class PhoneNumberRepository {
  async findAll(filters?: { provider_id?: string; status?: string; region?: string }): Promise<PhoneNumberRecord[]> {
    const pool = getPool();
    const whereClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (filters?.provider_id) {
      whereClauses.push(`pn.provider_id = $${paramIndex++}`);
      values.push(filters.provider_id);
    }
    if (filters?.status) {
      whereClauses.push(`pn.status = $${paramIndex++}`);
      values.push(filters.status);
    } else {
      // Exclude deleted by default unless explicitly requested
      whereClauses.push(`pn.status != 'deleted'`);
    }
    if (filters?.region) {
      whereClauses.push(`pn.region = $${paramIndex++}`);
      values.push(filters.region);
    }

    const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    // `inbound_route_name`: the account route answering a linked number now (its one live
    // `agency_inbound_route_numbers` row, `uq_agency_inbound_route_numbers_active`), so the list
    // can say which linked numbers no route answers yet (their callers hear the closed message).
    const result = await pool.query<PhoneNumberRecord>(
      `SELECT pn.*, tp.name AS provider_name, tp.display_name AS provider_display_name,
              (SELECT r.name FROM agency_inbound_route_numbers rn
                 JOIN agency_inbound_routes r ON r.id = rn.route_id
                WHERE rn.phone_number_id = pn.id AND rn.detached_at IS NULL) AS inbound_route_name
       FROM phone_numbers pn
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       ${whereClause}
       ORDER BY pn.phone_number`,
      values,
    );
    return result.rows;
  }

  async findById(id: string): Promise<PhoneNumberRecord | null> {
    const pool = getPool();
    const result = await pool.query<PhoneNumberRecord>(
      `SELECT pn.*, tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM phone_numbers pn
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE pn.id = $1`,
      [id],
    );
    return result.rows[0] || null;
  }

  async findByPhoneNumber(phoneNumber: string): Promise<PhoneNumberRecord | null> {
    const pool = getPool();
    const result = await pool.query<PhoneNumberRecord>(
      `SELECT pn.*, tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM phone_numbers pn
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       WHERE pn.phone_number = $1`,
      [phoneNumber],
    );
    return result.rows[0] || null;
  }

  /**
   * Make the inventory match the numbers a tenant credential's carrier account lists
   * (BYOC, B18; 0019), in one transaction:
   *
   *  - a listed number not in the inventory is inserted on the credential's provider,
   *    pinned to the credential (`telephony_credential_id`), and assigned to the
   *    credential's tenant with no account tag, so every account of the tenant may
   *    dial from it (B20: a credential serves every account of its tenant);
   *  - a listed number already pinned to this credential is reactivated if it was
   *    retired, and assigned to the tenant if it is not (a `deleted` one is left alone);
   *  - a listed number pinned to a REVOKED credential of the same tenant, provider and
   *    carrier account (`account_ref`, Plivo's auth ID) is taken over: re-pinned to this
   *    credential and made `active` (`taken_over`). That is the same account registered
   *    again after its old registration was revoked; without it the account's numbers could
   *    never be synced again. A `deleted` one is left alone;
   *  - a listed number already in the inventory on any other credential (another tenant's,
   *    another account's, or one disabled or invalid rather than revoked), or on the
   *    service's own account (NULL), is refused as a conflict, never taken over;
   *  - this credential's numbers the account no longer lists are retired, never deleted:
   *    calls and campaigns name them, and the carrier may list them again.
   *
   * The credential row is locked first (`FOR NO KEY UPDATE`): two syncs of one
   * credential run one after the other, and a disable or revoke waits for the sync (or
   * the sync, finding the credential no longer `active`, writes nothing and returns
   * null). The provider is read off the credential in SQL, so a synced number cannot
   * name a different carrier from the credential it is pinned to.
   *
   * `listed` must be the account's COMPLETE list: anything missing from it is retired.
   */
  async syncForCredential(
    credentialId: string,
    listed: readonly SyncedNumberInput[],
    adminId: string | null,
  ): Promise<NumberSyncResult | null> {
    return withTransaction(async (client, tx) => {
      const cred = await client.query<{ tenant_id: string; provider: string; account_ref: string; provider_id: string }>(
        `SELECT c.tenant_id, c.provider, c.account_ref, p.id AS provider_id
           FROM telephony_credentials c
           JOIN telephony_providers p ON p.name = c.provider
          WHERE c.id = $1 AND c.status = 'active'
            FOR NO KEY UPDATE OF c`,
        [credentialId],
      );
      const row = cred.rows[0];
      if (!row) {
        await tx.rollback();
        return null;
      }
      const numbers = [...new Set(listed.map((n) => n.phone_number))];
      const labels = new Map(listed.map((n) => [n.phone_number, n.label]));

      // With the credential each number is pinned to, to tell a revoked registration of
      // this same carrier account (taken over) from anyone else's (a conflict). Revoked is
      // terminal, so the owner's row needs no lock. Locked in `id` order, the order a campaign
      // write takes them `FOR SHARE` in (`lockPinnedAmong`, CR9), so the two cannot deadlock.
      const existing = await client.query<{
        id: string; phone_number: string; status: PhoneNumberRecord['status']; telephony_credential_id: string | null;
        provider_id: string; owner_status: string | null; owner_tenant_id: string | null; owner_provider: string | null; owner_account_ref: string | null;
      }>(
        `SELECT pn.id, pn.phone_number, pn.status, pn.telephony_credential_id, pn.provider_id,
                oc.status AS owner_status, oc.tenant_id AS owner_tenant_id,
                oc.provider AS owner_provider, oc.account_ref AS owner_account_ref
           FROM phone_numbers pn
           LEFT JOIN telephony_credentials oc ON oc.id = pn.telephony_credential_id
          WHERE pn.phone_number = ANY($1::varchar[]) OR pn.telephony_credential_id = $2::uuid
          ORDER BY pn.id
            FOR UPDATE OF pn`,
        [numbers, credentialId],
      );
      /** Pinned to a revoked registration of this same carrier account, of this tenant. */
      const sameAccountRevoked = (r: (typeof existing.rows)[number]): boolean =>
        r.owner_status === 'revoked' && r.owner_tenant_id === row.tenant_id && r.owner_provider === row.provider
        && r.owner_account_ref === row.account_ref && r.provider_id === row.provider_id;
      const byNumber = new Map(existing.rows.map((r) => [r.phone_number, r]));
      const listedSet = new Set(numbers);

      const result: NumberSyncResult = { added: [], reactivated: [], taken_over: [], unchanged: [], retired: [], conflicts: [], active: 0 };
      const toInsert: string[] = [];
      const toReactivate: string[] = [];
      const toTakeOver: string[] = [];
      for (const number of numbers) {
        const found = byNumber.get(number);
        if (!found) toInsert.push(number);
        else if (found.telephony_credential_id !== credentialId) {
          if (!sameAccountRevoked(found)) result.conflicts.push({ phone_number: number, reason: 'registered_elsewhere' });
          else if (found.status === 'deleted') result.conflicts.push({ phone_number: number, reason: 'deleted' });
          else toTakeOver.push(found.id);
        } else if (found.status === 'deleted') result.conflicts.push({ phone_number: number, reason: 'deleted' });
        else if (found.status === 'retired') toReactivate.push(found.id);
        else result.unchanged.push(number);
      }
      const toRetire = existing.rows.filter(
        (r) => r.telephony_credential_id === credentialId && r.status === 'active' && !listedSet.has(r.phone_number),
      );

      if (toInsert.length > 0) {
        // ON CONFLICT DO NOTHING: a number inserted by someone else since the read above
        // (a super-admin's manual create, another credential's sync) is that writer's,
        // and is reported as a conflict rather than overwritten.
        const inserted = await client.query<{ phone_number: string }>(
          `INSERT INTO phone_numbers
             (phone_number, provider_id, label, capabilities, created_by, telephony_credential_id)
           SELECT n.phone_number, $2::uuid, n.label, '{voice}', $3::uuid, $4::uuid
             FROM unnest($1::varchar[], $5::varchar[]) AS n(phone_number, label)
           ON CONFLICT (phone_number) DO NOTHING
           RETURNING phone_number`,
          [toInsert, row.provider_id, adminId, credentialId, toInsert.map((n) => labels.get(n) ?? null)],
        );
        const done = new Set(inserted.rows.map((r) => r.phone_number));
        for (const number of toInsert) {
          if (done.has(number)) result.added.push(number);
          else result.conflicts.push({ phone_number: number, reason: 'registered_elsewhere' });
        }
      }
      if (toReactivate.length > 0) {
        const back = await client.query<{ phone_number: string }>(
          `UPDATE phone_numbers SET status = 'active'
            WHERE id = ANY($1::uuid[]) AND telephony_credential_id = $2::uuid AND status = 'retired'
            RETURNING phone_number`,
          [toReactivate, credentialId],
        );
        result.reactivated.push(...back.rows.map((r) => r.phone_number));
      }
      if (toTakeOver.length > 0) {
        // The same conditions as `sameAccountRevoked`, in the write itself. Calls and their
        // recordings stay on the old credential (`agency_calls.telephony_credential_id` is
        // pinned at dial time and never moved); only the number changes hands.
        const moved = await client.query<{ phone_number: string }>(
          `UPDATE phone_numbers pn
              SET telephony_credential_id = $2::uuid, status = 'active'
             FROM telephony_credentials oc
            WHERE pn.id = ANY($1::uuid[])
              AND oc.id = pn.telephony_credential_id
              AND oc.status = 'revoked' AND oc.tenant_id = $3::uuid
              AND oc.provider = $4::varchar AND oc.account_ref = $5::varchar
              AND pn.provider_id = $6::uuid AND pn.status <> 'deleted'
            RETURNING pn.phone_number`,
          [toTakeOver, credentialId, row.tenant_id, row.provider, row.account_ref, row.provider_id],
        );
        result.taken_over.push(...moved.rows.map((r) => r.phone_number));
      }
      if (toRetire.length > 0) {
        const gone = await client.query<{ phone_number: string }>(
          `UPDATE phone_numbers SET status = 'retired'
            WHERE id = ANY($1::uuid[]) AND telephony_credential_id = $2::uuid AND status = 'active'
            RETURNING phone_number`,
          [toRetire.map((r) => r.id), credentialId],
        );
        result.retired.push(...gone.rows.map((r) => r.phone_number));
      }

      // Every listed number now pinned to this credential is assigned to its tenant.
      // Existing assignments (and their account tags and default) are left as they are.
      await assignPinnedToCredentialTenant(client, row.tenant_id, credentialId, adminId, null);
      const count = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM phone_numbers WHERE telephony_credential_id = $1 AND status = 'active'`,
        [credentialId],
      );
      result.active = count.rows[0]!.n;
      for (const list of [result.added, result.reactivated, result.taken_over, result.unchanged, result.retired]) list.sort();
      result.conflicts.sort((a, b) => a.phone_number.localeCompare(b.phone_number));
      return result;
    }, { pool: getPool() });
  }

  /**
   * The live campaigns (draft, running, paused, stopping) pinned to `credentialId` whose
   * caller IDs still name one of its numbers that is not `active` (a sync or a
   * super-admin retired it, or it was deleted). The dial skips such a number (PL13); this
   * is the list an operator tells the tenant about. Ordered by account, then campaign.
   */
  async findCampaignsHoldingInactiveNumbers(credentialId: string): Promise<CampaignHoldingInactiveNumbers[]> {
    const pool = getPool();
    const result = await pool.query<CampaignHoldingInactiveNumbers>(
      `WITH inactive AS (
         SELECT phone_number FROM phone_numbers
          WHERE telephony_credential_id = $1::uuid AND status <> 'active'
       )
       SELECT c.id AS campaign_id, c.name AS campaign_name, c.account_id, a.name AS account_name, c.status,
              ARRAY(SELECT n FROM unnest(c.caller_ids) AS n WHERE n IN (SELECT phone_number FROM inactive) ORDER BY n) AS caller_ids
         FROM agency_campaigns c
         JOIN accounts a ON a.id = c.account_id
        WHERE c.telephony_credential_id = $1::uuid
          AND c.status IN ${LIVE_CAMPAIGN}
          AND c.caller_ids && ARRAY(SELECT phone_number::text FROM inactive)
        ORDER BY a.name, c.name, c.id`,
      [credentialId],
    );
    return result.rows;
  }

  // There is no `findPlatformOwned`: its one use was refusing to register a
  // platform DID as a tenant's BYOC number. A tenant's own-carrier numbers come from
  // `syncForCredential` on a carrier whose numbers are synced, or from `createPinned` on a
  // carrier whose numbers are added by hand (CR6).

  /**
   * Which of `phoneNumbers` are pinned to a tenant credential (`telephony_credential_id` set),
   * whatever their status or tenant: numbers of an organisation's own carrier account, which a
   * campaign on the service's own account may not take as caller IDs (CR9). Matched by digits
   * and answered in the caller's own spelling (AN15), so "919876543210" is pinned when
   * "+919876543210" is.
   */
  async findPinnedAmong(phoneNumbers: readonly string[]): Promise<string[]> {
    return (await this.findPinnedTenantsAmong(phoneNumbers)).map((r) => r.phone_number).filter((n, i, all) => all.indexOf(n) === i);
  }

  /**
   * {@link findPinnedAmong} with the tenant of each pinned number's credential: whether a number
   * a campaign may not dial is on the organisation's own carrier account or another's (AN7).
   */
  async findPinnedTenantsAmong(phoneNumbers: readonly string[]): Promise<Array<{ phone_number: string; tenant_id: string }>> {
    if (phoneNumbers.length === 0) return [];
    const result = await getPool().query<{ phone_number: string; tenant_id: string }>(
      `SELECT DISTINCT n.num AS phone_number, c.tenant_id
         FROM unnest($1::varchar[]) AS n(num)
         JOIN phone_numbers pn ON ${digitsMatchSql('pn.phone_number', 'n.num')}
         JOIN telephony_credentials c ON c.id = pn.telephony_credential_id
        ORDER BY n.num, c.tenant_id`,
      [[...new Set(phoneNumbers)]],
    );
    return result.rows;
  }

  /**
   * {@link findPinnedAmong} inside the caller's transaction, holding every row of `phoneNumbers`
   * (pinned or not) `FOR SHARE` until it ends: what a campaign write on the service's own account
   * runs before its INSERT or UPDATE (CR9), so a move onto a tenant's account
   * ({@link pinToCredential}, which holds the number's row `FOR UPDATE`) cannot commit beside it.
   * Either the move committed first and this sees the number pinned, or the move waits for the
   * write and then sees the campaign holding it (`in_use`). The rows are locked in `id` order, the
   * order a sync locks them in, so two writers over the same numbers cannot deadlock. A number not
   * in the inventory locks nothing (a service caller ID need not be one). Under REPEATABLE READ a
   * move that commits while this waits is a `40001`: the caller runs its transaction again.
   */
  async lockPinnedAmong(client: PoolClient, phoneNumbers: readonly string[]): Promise<string[]> {
    if (phoneNumbers.length === 0) return [];
    // Every row with a judged number's digits (AN15), held in `id` order; answered in the
    // caller's own spelling of each number that matched a pinned row.
    const wanted = [...new Set(phoneNumbers)];
    const result = await client.query<{ digits: string; telephony_credential_id: string | null }>(
      `SELECT ${digitsSql('phone_number')} AS digits, telephony_credential_id FROM phone_numbers
        WHERE ${digitsSql('phone_number')} = ANY(ARRAY(SELECT ${digitsSql('x')} FROM unnest($1::varchar[]) AS u(x) WHERE ${digitsSql('x')} <> ''))
        ORDER BY id
          FOR SHARE`,
      [wanted],
    );
    const pinnedDigits = new Set(result.rows.filter((r) => r.telephony_credential_id !== null).map((r) => r.digits));
    return wanted.filter((n) => pinnedDigits.has(n.replace(/[^0-9]/g, ''))).sort();
  }

  /**
   * Add a number by hand, pinned to tenant credential `credentialId` (CR6: a carrier whose
   * tenant-account numbers the carrier cannot list), and assign it untagged to the credential's
   * tenant in the same transaction, exactly as a sync assigns the numbers it adds (PL5,
   * {@link assignPinnedToCredentialTenant}). The credential row is locked first (`FOR NO KEY
   * UPDATE`, as a sync locks it), so a disable or revoke waits for the insert, or the insert sees
   * the credential no longer `active` and writes nothing. Refused, with nothing written, when:
   *  - `credential_not_found`: no such credential, or one on another carrier than `provider_id`;
   *  - `credential_not_active`: the credential is not `active` (`status` says what it is);
   *  - `duplicate`: the number is already in the inventory (the unique index, read in the insert).
   * Whether the carrier takes numbers by hand at all is the caller's rule (the catalogue).
   */
  async createPinned(
    input: CreatePhoneNumberInput,
    credentialId: string,
  ): Promise<CreatePinnedPhoneNumberResult> {
    return withTransaction(async (client, tx) => {
      const cred = await client.query<{ tenant_id: string; status: string; provider_id: string }>(
        `SELECT c.tenant_id, c.status, p.id AS provider_id
           FROM telephony_credentials c
           JOIN telephony_providers p ON p.name = c.provider
          WHERE c.id = $1::uuid
            FOR NO KEY UPDATE OF c`,
        [credentialId],
      );
      const row = cred.rows[0];
      let refusal: CreatePinnedPhoneNumberResult | null = null;
      if (!row || row.provider_id !== input.provider_id) refusal = { ok: false, reason: 'credential_not_found' };
      else if (row.status !== 'active') refusal = { ok: false, reason: 'credential_not_active', status: row.status };
      if (refusal) {
        await tx.rollback();
        return refusal;
      }
      const inserted = await client.query<PhoneNumberRecord>(
        `INSERT INTO phone_numbers
           (phone_number, provider_id, label, capabilities, region, max_concurrent_calls, notes, created_by, telephony_credential_id)
         VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::uuid, $9::uuid)
         ON CONFLICT (phone_number) DO NOTHING
         RETURNING *`,
        [
          input.phone_number,
          input.provider_id,
          input.label || null,
          input.capabilities || [],
          input.region || null,
          input.max_concurrent_calls,
          input.notes || null,
          input.created_by || null,
          credentialId,
        ],
      );
      const phoneNumber = inserted.rows[0];
      if (!phoneNumber) {
        await tx.rollback();
        return { ok: false, reason: 'duplicate' };
      }
      await assignPinnedToCredentialTenant(client, row!.tenant_id, credentialId, input.created_by ?? null, [phoneNumber.id]);
      return { ok: true, phoneNumber, tenantId: row!.tenant_id };
    }, { pool: getPool() });
  }

  /**
   * Move a number on the service's own carrier account onto a tenant's own account of the same
   * carrier: pin it to tenant credential `credentialId` and assign it untagged to the
   * credential's tenant (PL5, {@link assignPinnedToCredentialTenant}), in one transaction. One way
   * only: nothing unpins a number (CR6). Whether the carrier takes numbers by hand on tenant
   * accounts is the caller's rule (the catalogue), as for {@link createPinned}.
   *
   * Locks the credential row first (`FOR NO KEY UPDATE`), then the number's (`FOR UPDATE`): the
   * order `createPinned` and `syncForCredential` take them in, so none of the three can deadlock
   * another. A disable or revoke of the credential waits for the pin, or the pin sees the
   * credential no longer `active`; an assignment of the number (`tenantPhoneAssignmentRepository
   * .assign`, which takes the number's row `FOR SHARE` first) waits for the pin and then sees it
   * pinned, or the pin waits for the assignment and sees it. A campaign write on the service's own
   * account takes the number's row `FOR SHARE` before it writes ({@link lockPinnedAmong}, CR9), so
   * it waits for the pin and refuses the now-pinned number, or the pin waits for it and its
   * `in_use` read sees the campaign. Refused, with nothing written, when:
   *  - `phone_number_not_found`: no such number;
   *  - `phone_number_not_active`: the number is retired or deleted (`status` says which);
   *  - `already_pinned`: it is pinned to a credential already (this one or another);
   *  - `credential_not_found`: no such credential, or one on another carrier than the number's;
   *  - `credential_not_active`: the credential is not `active` (`status` says what it is);
   *  - `assigned_elsewhere`: it is assigned to a tenant other than the credential's
   *    (`tenantCount` of them): unassigning is a separate action;
   *  - `in_use`: a campaign on the service's own account that is not finished (draft, running,
   *    paused, stopping: the statuses a credential's revoke is refused for) holds it as a caller
   *    ID; it would dial the tenant's number on the service's account (CR9). `total` of them, the
   *    first `campaignsNamed` in `campaigns`.
   */
  async pinToCredential(
    phoneNumberId: string,
    credentialId: string,
    adminId: string | null,
    opts: { campaignsNamed?: number } = {},
  ): Promise<PinPhoneNumberResult> {
    return withTransaction(async (client, tx) => {
      const refuse = async (result: PinPhoneNumberResult): Promise<PinPhoneNumberResult> => {
        await tx.rollback();
        return result;
      };
      const cred = await client.query<{ tenant_id: string; status: string; provider_id: string }>(
        `SELECT c.tenant_id, c.status, p.id AS provider_id
           FROM telephony_credentials c
           JOIN telephony_providers p ON p.name = c.provider
          WHERE c.id = $1::uuid
            FOR NO KEY UPDATE OF c`,
        [credentialId],
      );
      const number = await client.query<{ phone_number: string; provider_id: string; status: string; telephony_credential_id: string | null }>(
        `SELECT phone_number, provider_id, status, telephony_credential_id
           FROM phone_numbers WHERE id = $1::uuid
            FOR UPDATE`,
        [phoneNumberId],
      );
      const n = number.rows[0];
      if (!n) return refuse({ ok: false, reason: 'phone_number_not_found' });
      if (n.status !== 'active') return refuse({ ok: false, reason: 'phone_number_not_active', status: n.status });
      if (n.telephony_credential_id !== null) return refuse({ ok: false, reason: 'already_pinned' });
      const c = cred.rows[0];
      if (!c || c.provider_id !== n.provider_id) return refuse({ ok: false, reason: 'credential_not_found' });
      if (c.status !== 'active') return refuse({ ok: false, reason: 'credential_not_active', status: c.status });

      const others = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM tenant_phone_assignments
          WHERE phone_number_id = $1::uuid AND tenant_id <> $2::uuid`,
        [phoneNumberId, c.tenant_id],
      );
      const tenantCount = others.rows[0]!.n;
      if (tenantCount > 0) return refuse({ ok: false, reason: 'assigned_elsewhere', tenantCount });

      const holding = await client.query<CampaignHoldingCallerId & { total: number }>(
        `SELECT c.id AS campaign_id, c.name AS campaign_name, c.status, t.name AS tenant_name, a.name AS account_name,
                count(*) OVER ()::int AS total
           FROM agency_campaigns c
           JOIN tenants t ON t.id = c.tenant_id
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.telephony_credential_id IS NULL
            AND c.status IN ${LIVE_CAMPAIGN}
            AND $1::text = ANY(c.caller_ids)
          ORDER BY CASE c.status WHEN 'running' THEN 0 WHEN 'stopping' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
                   t.name, a.name NULLS LAST, c.name, c.id
          LIMIT $2`,
        [n.phone_number, Math.max(1, opts.campaignsNamed ?? 5)],
      );
      if (holding.rows.length > 0) {
        return refuse({
          ok: false, reason: 'in_use', total: holding.rows[0]!.total,
          campaigns: holding.rows.map(({ total: _total, ...row }) => row),
        });
      }

      // The row is locked and was read unpinned and active above, so this lands.
      const pinned = await client.query<PhoneNumberRecord>(
        `WITH moved AS (
           UPDATE phone_numbers SET telephony_credential_id = $2::uuid
            WHERE id = $1::uuid AND telephony_credential_id IS NULL AND status = 'active'
            RETURNING *
         )
         SELECT moved.*, tp.name AS provider_name, tp.display_name AS provider_display_name
           FROM moved JOIN telephony_providers tp ON tp.id = moved.provider_id`,
        [phoneNumberId, credentialId],
      );
      await assignPinnedToCredentialTenant(client, c.tenant_id, credentialId, adminId, [phoneNumberId]);
      return { ok: true, phoneNumber: pinned.rows[0]!, tenantId: c.tenant_id };
    }, { pool: getPool() });
  }

  /**
   * Add a number on the service's own carrier account. A `gossip` number needs a trunk and no other
   * number takes one (GS2): judged in the INSERT, for every caller ({@link PhoneNumberTrunkError}).
   * The trunk's FK holds it against a delete running beside this.
   */
  async create(input: CreatePhoneNumberInput): Promise<PhoneNumberRecord> {
    const pool = getPool();
    const trunkId = input.gossip_trunk_id ?? null;
    try {
      const result = await pool.query<PhoneNumberRecord>(
        `INSERT INTO phone_numbers (phone_number, provider_id, label, capabilities, region, max_concurrent_calls, notes, created_by, pool_eligible, gossip_trunk_id)
         SELECT $1::varchar, $2::uuid, $3::varchar, $4::text[], $5::varchar, $6::int, $7::text, $8::uuid, $9::boolean, $10::uuid
          WHERE EXISTS (SELECT 1 FROM telephony_providers WHERE id = $2::uuid AND name = 'gossip') = ($10::uuid IS NOT NULL)
         RETURNING *`,
        [
          input.phone_number,
          input.provider_id,
          input.label || null,
          input.capabilities || [],
          input.region || null,
          input.max_concurrent_calls,
          input.notes || null,
          input.created_by || null,
          input.pool_eligible ?? false,
          trunkId,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new PhoneNumberTrunkError(trunkId === null ? 'trunk_required' : 'trunk_not_allowed');
      return row;
    } catch (err) {
      if ((err as { constraint?: string }).constraint === 'phone_numbers_gossip_trunk_id_fkey') throw new PhoneNumberTrunkError('trunk_not_found');
      throw err;
    }
  }

  async update(id: string, input: UpdatePhoneNumberInput): Promise<PhoneNumberRecord | null> {
    const pool = getPool();
    const setClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (input.label !== undefined) {
      setClauses.push(`label = $${paramIndex++}`);
      values.push(input.label);
    }
    if (input.notes !== undefined) {
      setClauses.push(`notes = $${paramIndex++}`);
      values.push(input.notes);
    }
    // GS2: a deleted number lets go of its trunk, and comes back only with one (`GossipTrunkRepository.moveNumber`).
    let trunkRule = '';
    if (input.status !== undefined) {
      setClauses.push(`status = $${paramIndex++}`);
      values.push(input.status);
      if (input.status === 'deleted') setClauses.push('gossip_trunk_id = NULL');
      else trunkRule = ` AND (gossip_trunk_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM telephony_providers tp WHERE tp.id = provider_id AND tp.name = 'gossip'))`;
    }
    if (input.max_concurrent_calls !== undefined) {
      setClauses.push(`max_concurrent_calls = $${paramIndex++}`);
      values.push(input.max_concurrent_calls);
    }
    if (input.pool_eligible !== undefined) {
      setClauses.push(`pool_eligible = $${paramIndex++}`);
      values.push(input.pool_eligible);
    }

    if (setClauses.length === 0) return this.findById(id);

    values.push(id);
    const result = await pool.query<PhoneNumberRecord>(
      `UPDATE phone_numbers SET ${setClauses.join(', ')} WHERE id = $${paramIndex}${trunkRule} RETURNING *`,
      values,
    );
    if (!result.rows[0] && trunkRule !== '' && await this.findById(id)) throw new PhoneNumberTrunkError('trunk_required');
    return result.rows[0] || null;
  }

  async retire(id: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE phone_numbers SET status = 'retired' WHERE id = $1 AND status = 'active'`,
      [id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async reactivate(id: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE phone_numbers SET status = 'active' WHERE id = $1 AND status = 'retired'`,
      [id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async softDelete(id: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE phone_numbers SET status = 'deleted', gossip_trunk_id = NULL WHERE id = $1 AND status = 'retired'`,
      [id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async countAssignments(id: string): Promise<number> {
    const pool = getPool();
    const result = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::int AS count FROM tenant_phone_assignments WHERE phone_number_id = $1`,
      [id],
    );
    return parseInt(result.rows[0]?.count ?? '0', 10);
  }

  /**
   * It has NO caller today: self-serve signup refuses and super-admin tenant
   * create assigns no number. Kept, with
   * the `pool_eligible` column and its real-Postgres tests, because the column is
   * in the schema; a candidate deletion with that column.
   *
   * Pick the least-assigned number from the *signup pool* — i.e. numbers a super
   * admin has explicitly flagged `pool_eligible = true`. Used to auto-assign a
   * default number to brand-new tenants at signup. Numbers that are not
   * pool-eligible (the default) are dedicated and are deliberately excluded here
   * so they can never be handed to an unverified signup.
   */
  async findLeastAssigned(): Promise<PhoneNumberRecord | null> {
    const pool = getPool();
    const result = await pool.query<PhoneNumberRecord>(
      `SELECT pn.*, tp.name AS provider_name, tp.display_name AS provider_display_name
       FROM phone_numbers pn
       JOIN telephony_providers tp ON tp.id = pn.provider_id
       LEFT JOIN tenant_phone_assignments tpa ON tpa.phone_number_id = pn.id
       WHERE pn.status = 'active' AND pn.pool_eligible = true
       GROUP BY pn.id, tp.name, tp.display_name
       ORDER BY COUNT(tpa.id) ASC
       LIMIT 1`,
    );
    return result.rows[0] || null;
  }
  // ── Inbound links (0024; docs/inbound.md §8.1, §8.2) ───────────────────────────
  // A link is `inbound_linked_at` (+ the app the number pointed at before, restored by Unlink).
  // Only a super-admin links (IB6); the writes run inside the caller's transaction, which also
  // holds the carrier call that the write records, so a carrier refusal rolls the write back.

  /** A number's inbound link and what Link checks; null when there is no such number. */
  async findInboundLink(phoneNumberId: string): Promise<PhoneNumberInboundLinkRecord | null> {
    const result = await getPool().query<PhoneNumberInboundLinkRecord>(
      `${INBOUND_LINK_SELECT} WHERE pn.id = $1::uuid`,
      [phoneNumberId],
    );
    return result.rows[0] ?? null;
  }

  /** The credential's numbers that are not deleted, with their inbound links, by number. */
  async listInboundForCredential(credentialId: string): Promise<PhoneNumberInboundLinkRecord[]> {
    const result = await getPool().query<PhoneNumberInboundLinkRecord>(
      `${INBOUND_LINK_SELECT}
        WHERE pn.telephony_credential_id = $1::uuid AND pn.status <> 'deleted'
        ORDER BY pn.phone_number`,
      [credentialId],
    );
    return result.rows;
  }

  /**
   * The tenant-default Missed rows of a number (docs/inbound.md §8.3, §8.4): calls to it that
   * reached no account (no route answers it and the caller matched no contact), still `open`.
   * No console screen lists them (the Missed list is an account's), so the super-admin's number
   * page shows how many there are and the latest. `tenantId` is the number's credential's tenant.
   * Served by `idx_agency_inbound_calls_missed` (`tenant_id, account_id IS NULL,
   * follow_up_status`), the number filtered inside one tenant's unaccounted rows.
   */
  async findUnroutedMissed(tenantId: string, phoneNumberId: string): Promise<UnroutedMissedSummary> {
    const result = await getPool().query<UnroutedMissedSummary>(
      `SELECT count(*)::int AS open_count,
              (array_agg(c.arrived_at ORDER BY c.arrived_at DESC, c.id DESC))[1] AS latest_arrived_at,
              (array_agg(c.from_e164  ORDER BY c.arrived_at DESC, c.id DESC))[1] AS latest_from_e164
         FROM agency_inbound_calls c
        WHERE c.tenant_id = $1::uuid AND c.account_id IS NULL
          AND c.follow_up_status = 'open' AND c.phone_number_id = $2::uuid`,
      [tenantId, phoneNumberId],
    );
    return result.rows[0] ?? { open_count: 0, latest_arrived_at: null, latest_from_e164: null };
  }

  /**
   * Link a number to its credential's inbound Application `appId`, remembering `previousAppId`
   * (the app the carrier had it on; NULL: none). Run inside the caller's transaction (`client`):
   * the credential row is taken `FOR SHARE` first, so a disable or Re-point (`FOR UPDATE`,
   * `lockInbound`) cannot interleave, and the caller commits only once the carrier has the
   * number on the Application. Lands only when: the credential is `active` with Application
   * `appId`; the number is synced from it, `active`, assigned to its tenant, and not linked yet.
   * Null otherwise: the caller re-reads to say why.
   */
  async linkInbound(
    input: { phoneNumberId: string; credentialId: string; appId: string; previousAppId: string | null },
    client: PoolClient,
  ): Promise<PhoneNumberRecord | null> {
    const cred = await client.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM telephony_credentials
        WHERE id = $1::uuid AND status = 'active' AND inbound_app_id = $2::varchar
          FOR SHARE`,
      [input.credentialId, input.appId],
    );
    const tenantId = cred.rows[0]?.tenant_id;
    if (!tenantId) return null;
    const result = await client.query<PhoneNumberRecord>(
      `UPDATE phone_numbers pn
          SET inbound_linked_at = now(), inbound_previous_app_id = $3::varchar
        WHERE pn.id = $1::uuid AND pn.telephony_credential_id = $2::uuid
          AND pn.status = 'active' AND pn.inbound_linked_at IS NULL
          AND EXISTS (SELECT 1 FROM tenant_phone_assignments tpa
                       WHERE tpa.phone_number_id = pn.id AND tpa.tenant_id = $4::uuid)
        RETURNING pn.*`,
      [input.phoneNumberId, input.credentialId, input.previousAppId, tenantId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Clear a number's inbound link and return it as it was (the app to restore on the carrier);
   * null when it was not linked. The row is locked, so of two concurrent clears one gets the
   * link and the other null. With `client` it runs in the caller's transaction (the §8.2
   * cascade detaches the number's route in the same one).
   */
  async clearInboundLink(phoneNumberId: string, opts: { client?: PoolClient } = {}): Promise<ClearedInboundLink | null> {
    const result = await (opts.client ?? getPool()).query<ClearedInboundLink>(
      `WITH old AS MATERIALIZED (
         SELECT id, phone_number, status, telephony_credential_id, inbound_linked_at, inbound_previous_app_id
           FROM phone_numbers
          WHERE id = $1::uuid AND inbound_linked_at IS NOT NULL
            FOR UPDATE
       )
       UPDATE phone_numbers pn
          SET inbound_linked_at = NULL, inbound_previous_app_id = NULL
         FROM old
        WHERE pn.id = old.id
        RETURNING old.id AS phone_number_id, old.phone_number, old.status, old.telephony_credential_id,
                  old.inbound_linked_at, old.inbound_previous_app_id`,
      [phoneNumberId],
    );
    return result.rows[0] ?? null;
  }
}

export const phoneNumberRepository = new PhoneNumberRepository();
