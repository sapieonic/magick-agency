/**
 * `AgencyIntegrationLinkRepository`: `agency_integration_links` (0078, docs/integrations.md §2), an
 * account's link to MagickVoice, with its sealed key and what MagickVoice said at the last check.
 *
 * ── What it guarantees ─────────────────────────────────────────────────────────
 *  - **Tenant and account in every statement**, reads and writes alike (MV13): a link of another
 *    tenant or account is a miss, never a row.
 *  - **One live link per account and provider**: the partial unique index
 *    `uq_agency_integration_links_live`; {@link insert} answers `already_connected` on it rather
 *    than throwing.
 *  - **Writes to a live link name the key version they read** (`expectedVersion`), so a check
 *    that started before a Replace key never writes its result over the new key's, and a Replace
 *    key that raced another is refused (`changed`).
 *  - **Disconnect erases the sealed key** in the same UPDATE that ends the link (MV12).
 *
 * It never sees the key in the clear: it stores and returns the sealer's blobs.
 */
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import type { AgencyIntegrationProvider, AgencyIntegrationLinkStatus } from '@magick-agency/contracts/api/agency/integrations';

type Db = Pick<PoolClient, 'query'>;

/** An `agency_integration_links` row, its sealed key as the sealer's blobs. */
export interface AgencyIntegrationLinkRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  provider: AgencyIntegrationProvider;
  status: AgencyIntegrationLinkStatus;
  external_integration_id: string;
  external_integration_name: string;
  external_account_id: string;
  external_account_name: string;
  external_tenant_id: string;
  external_tenant_name: string;
  external_key_id: string;
  key_prefix: string;
  key_version: number;
  key_ciphertext: Buffer | null;
  key_wrapped_dek: Buffer | null;
  key_kek_id: string | null;
  scopes: string[];
  capabilities: Record<string, boolean>;
  last_verified_at: Date | null;
  last_checked_at: Date;
  last_error_code: string | null;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
  disconnected_at: Date | null;
  disconnected_by: string | null;
}

/** What MagickVoice said about a key, as stored. */
export interface IntegrationLinkIdentityColumns {
  externalIntegrationId: string;
  externalIntegrationName: string;
  externalAccountId: string;
  externalAccountName: string;
  externalTenantId: string;
  externalTenantName: string;
  externalKeyId: string;
  keyPrefix: string;
  scopes: string[];
  capabilities: Record<string, boolean>;
}

export interface SealedKeyColumns {
  kekId: string;
  wrappedDek: Buffer;
  ciphertext: Buffer;
}

export interface IntegrationLinkInsert {
  /** Chosen by the caller: the seal binds it, so it exists before the row does. */
  id: string;
  tenantId: string;
  accountId: string;
  provider: AgencyIntegrationProvider;
  identity: IntegrationLinkIdentityColumns;
  sealed: SealedKeyColumns;
  userId: string;
  checkedAt: Date;
}

/** A link's place: the tenant, the account, the provider. */
export interface IntegrationLinkScope {
  tenantId: string;
  accountId: string;
  provider: AgencyIntegrationProvider;
}

export type IntegrationLinkInsertResult =
  | { ok: true; row: AgencyIntegrationLinkRecord }
  | { ok: false; reason: 'already_connected' };

export type IntegrationLinkWriteResult =
  | { ok: true; row: AgencyIntegrationLinkRecord }
  | { ok: false; reason: 'changed' };

/** The result of one check, to write onto the link it checked. */
export type IntegrationLinkCheck =
  | { ok: true; identity: IntegrationLinkIdentityColumns }
  | {
      ok: false;
      errorCode: string;
      /** True: MagickVoice refused (the link becomes `failed`); false: a passing failure (status kept). */
      final: boolean;
    };

const LIVE = `status <> 'disconnected'`;

const LIVE_SCOPE = `tenant_id = $1::uuid AND account_id = $2::uuid AND provider = $3 AND ${LIVE}`;

export class AgencyIntegrationLinkRepository {
  private db(client?: Db): Db {
    return client ?? getPool();
  }

  /** The account's live link (connected or failed), or null. */
  async findLive(scope: IntegrationLinkScope, client?: Db): Promise<AgencyIntegrationLinkRecord | null> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `SELECT * FROM agency_integration_links WHERE ${LIVE_SCOPE}`,
      [scope.tenantId, scope.accountId, scope.provider],
    );
    return rows[0] ?? null;
  }

  /** A new live link. Refused `already_connected` when the account has one (the partial unique index). */
  async insert(input: IntegrationLinkInsert, client?: Db): Promise<IntegrationLinkInsertResult> {
    const { identity: i, sealed: s } = input;
    try {
      const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
        `INSERT INTO agency_integration_links (
           id, tenant_id, account_id, provider, status,
           external_integration_id, external_integration_name, external_account_id, external_account_name,
           external_tenant_id, external_tenant_name, external_key_id, key_prefix, key_version,
           key_ciphertext, key_wrapped_dek, key_kek_id, scopes, capabilities,
           last_verified_at, last_checked_at, last_error_code, created_by, updated_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'connected',
           $5, $6, $7, $8, $9, $10, $11, $12, 1,
           $13, $14, $15, $16::jsonb, $17::jsonb,
           $18::timestamptz, $18::timestamptz, NULL, $19::uuid, $19::uuid)
         RETURNING *`,
        [
          input.id, input.tenantId, input.accountId, input.provider,
          i.externalIntegrationId, i.externalIntegrationName, i.externalAccountId, i.externalAccountName,
          i.externalTenantId, i.externalTenantName, i.externalKeyId, i.keyPrefix,
          s.ciphertext, s.wrappedDek, s.kekId, JSON.stringify(i.scopes), JSON.stringify(i.capabilities),
          input.checkedAt, input.userId,
        ],
      );
      return { ok: true, row: rows[0]! };
    } catch (err) {
      if (isUniqueViolation(err, 'uq_agency_integration_links_live')) return { ok: false, reason: 'already_connected' };
      throw err;
    }
  }

  /**
   * Writes a check's result onto the live link, if it still holds the key version that was
   * checked. A success makes it `connected` with what MagickVoice said; a final failure makes it
   * `failed`; a passing failure (MagickVoice unreachable or busy) keeps its status. Either
   * failure records its code. `changed` when the link was replaced or ended meanwhile.
   */
  async recordCheck(
    scope: IntegrationLinkScope & { linkId: string; expectedVersion: number; userId: string; checkedAt: Date },
    check: IntegrationLinkCheck,
    client?: Db,
  ): Promise<IntegrationLinkWriteResult> {
    const base = [scope.tenantId, scope.accountId, scope.provider, scope.linkId, scope.expectedVersion, scope.userId, scope.checkedAt];
    const where = `${LIVE_SCOPE} AND id = $4::uuid AND key_version = $5`;
    const { rows } = check.ok
      ? await this.db(client).query<AgencyIntegrationLinkRecord>(
          `UPDATE agency_integration_links
              SET status = 'connected', external_integration_name = $8, external_account_name = $9,
                  external_tenant_id = $10, external_tenant_name = $11, external_key_id = $12, key_prefix = $13,
                  scopes = $14::jsonb, capabilities = $15::jsonb,
                  last_verified_at = $7::timestamptz, last_checked_at = $7::timestamptz, last_error_code = NULL,
                  updated_by = $6::uuid, updated_at = now()
            WHERE ${where}
          RETURNING *`,
          [
            ...base,
            check.identity.externalIntegrationName, check.identity.externalAccountName,
            check.identity.externalTenantId, check.identity.externalTenantName, check.identity.externalKeyId,
            check.identity.keyPrefix, JSON.stringify(check.identity.scopes), JSON.stringify(check.identity.capabilities),
          ],
        )
      : await this.db(client).query<AgencyIntegrationLinkRecord>(
          `UPDATE agency_integration_links
              SET status = CASE WHEN $9::boolean THEN 'failed' ELSE status END,
                  last_checked_at = $7::timestamptz, last_error_code = $8,
                  updated_by = $6::uuid, updated_at = now()
            WHERE ${where}
          RETURNING *`,
          [...base, check.errorCode, check.final],
        );
    return rows[0] ? { ok: true, row: rows[0] } : { ok: false, reason: 'changed' };
  }

  /**
   * Replace key: the new key, sealed under `expectedVersion + 1`, and what MagickVoice said about
   * it; the link becomes `connected`. `changed` when the link no longer holds `expectedVersion`.
   */
  async replaceKey(
    scope: IntegrationLinkScope & { linkId: string; expectedVersion: number; userId: string; checkedAt: Date },
    identity: IntegrationLinkIdentityColumns,
    sealed: SealedKeyColumns,
    client?: Db,
  ): Promise<IntegrationLinkWriteResult> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `UPDATE agency_integration_links
          SET status = 'connected', key_version = key_version + 1,
              key_ciphertext = $8, key_wrapped_dek = $9, key_kek_id = $10,
              external_integration_name = $11, external_account_name = $12,
              external_tenant_id = $13, external_tenant_name = $14, external_key_id = $15, key_prefix = $16,
              scopes = $17::jsonb, capabilities = $18::jsonb,
              last_verified_at = $7::timestamptz, last_checked_at = $7::timestamptz, last_error_code = NULL,
              updated_by = $6::uuid, updated_at = now()
        WHERE ${LIVE_SCOPE} AND id = $4::uuid AND key_version = $5
      RETURNING *`,
      [
        scope.tenantId, scope.accountId, scope.provider, scope.linkId, scope.expectedVersion, scope.userId, scope.checkedAt,
        sealed.ciphertext, sealed.wrappedDek, sealed.kekId,
        identity.externalIntegrationName, identity.externalAccountName, identity.externalTenantId,
        identity.externalTenantName, identity.externalKeyId, identity.keyPrefix,
        JSON.stringify(identity.scopes), JSON.stringify(identity.capabilities),
      ],
    );
    return rows[0] ? { ok: true, row: rows[0] } : { ok: false, reason: 'changed' };
  }

  /**
   * Every master key id a live link's sealed key is wrapped under, once each (the boot keyring
   * check, MV5, beside the carrier secrets'). Every tenant's: the keyring is the server's. A
   * disconnected link holds no key (`ck_agency_integration_links_sealed`), so a key id is a live link's.
   */
  async distinctKekIds(client?: Db): Promise<string[]> {
    const { rows } = await this.db(client).query<{ kek_id: string }>(
      `SELECT DISTINCT key_kek_id AS kek_id FROM agency_integration_links
        WHERE key_kek_id IS NOT NULL
        ORDER BY kek_id`,
    );
    return rows.map((r) => r.kek_id);
  }

  /** Ends the account's live link and erases its sealed key. Null when there is none. */
  async disconnect(scope: IntegrationLinkScope & { userId: string }, client?: Db): Promise<AgencyIntegrationLinkRecord | null> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `UPDATE agency_integration_links
          SET status = 'disconnected', key_ciphertext = NULL, key_wrapped_dek = NULL, key_kek_id = NULL,
              disconnected_at = now(), disconnected_by = $4::uuid, updated_by = $4::uuid, updated_at = now()
        WHERE ${LIVE_SCOPE}
      RETURNING *`,
      [scope.tenantId, scope.accountId, scope.provider, scope.userId],
    );
    return rows[0] ?? null;
  }
}

export const agencyIntegrationLinkRepository = new AgencyIntegrationLinkRepository();
