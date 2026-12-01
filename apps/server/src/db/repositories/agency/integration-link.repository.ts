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
 *  - **Disconnect erases the sealed key** in the same UPDATE that ends the link (MV12), and the
 *    signing secrets with it (0086, MV109).
 *  - **The signing secret (0086, MV108–MV110)** is sealed as the key is, under its own context;
 *    a save names the secret version it read (`expectedSecretVersion`), and a Replace secret keeps
 *    the displaced one, still accepted until `graceUntil`, in the same statement.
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
  /** The signing secret MagickVoice signs this link's events with (0086, MV108), sealed; all NULL when none. */
  webhook_secret_ciphertext: Buffer | null;
  webhook_secret_wrapped_dek: Buffer | null;
  webhook_secret_kek_id: string | null;
  webhook_secret_fingerprint: string | null;
  webhook_secret_set_at: Date | null;
  /** 0 before any secret; one more on every save. */
  webhook_secret_version: number;
  /** The secret a Replace secret displaced, accepted until `webhook_previous_secret_until` (MV110). */
  webhook_previous_secret_ciphertext: Buffer | null;
  webhook_previous_secret_wrapped_dek: Buffer | null;
  webhook_previous_secret_kek_id: string | null;
  webhook_previous_secret_version: number | null;
  webhook_previous_secret_until: Date | null;
  /** The events sweep's place (0088, MV121): MagickVoice's cursor, every event before it applied; NULL: none yet. */
  events_cursor?: string | null;
  /** When a sweep pass last took the link (to the millisecond): its order and its fence (MV121). */
  events_claimed_at?: Date | null;
  /** When a sweep pass last finished with MagickVoice answering, and why the last one did not (MV125). */
  events_polled_at?: Date | null;
  events_poll_error?: string | null;
  /** Passes in a row whose apply of one event threw (MV121 amended, MV157), and MagickVoice's Retry-After on the read (MV124 amended). */
  events_apply_failures?: number;
  /** The event those passes are of, and the events at this cursor gone past (0089, MV157). */
  events_apply_failed_event_id?: string | null;
  events_apply_passed_event_ids?: string[];
  events_retry_at?: Date | null;
}

/** A link an events sweep pass took (MV120, MV121): what it reads the events with, and its claim (the fence). */
export interface EventSweepLink {
  id: string;
  tenant_id: string;
  account_id: string;
  external_account_id: string;
  events_cursor: string | null;
  /** The claim's instant, to the millisecond: every write of this pass names it. */
  events_claimed_at: Date;
  /** Why the pass before did not catch up (`cursor_refused` asks a second refusal before a drop, MV122). */
  events_poll_error: string | null;
  /** Passes in a row whose apply of {@link events_apply_failed_event_id} threw (MV121 amended, MV157). */
  events_apply_failures: number;
  /** The event the failures in a row are of; null: none (MV157). */
  events_apply_failed_event_id: string | null;
  /** The events at this cursor the sweep has gone past, judged so again without a count (MV157). */
  events_apply_passed_event_ids: string[];
}

/** How a sweep pass over a link ended, beside its error ({@link AgencyIntegrationLinkRepository.finishEventSweep}). */
export interface EventSweepFinish {
  /** The event whose apply threw and stopped the pass (MV157). */
  failedEventId?: string;
  /** The events at the cursor gone past so far (MV157); absent, left as stored. */
  passedEventIds?: string[];
  appliedClean?: boolean;
  retryAfterSeconds?: number | null;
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

/** Every signing-secret column erased (Remove secret, Disconnect: MV109). */
const CLEAR_WEBHOOK_SECRETS = `webhook_secret_ciphertext = NULL, webhook_secret_wrapped_dek = NULL, webhook_secret_kek_id = NULL,
              webhook_secret_fingerprint = NULL, webhook_secret_set_at = NULL,
              webhook_previous_secret_ciphertext = NULL, webhook_previous_secret_wrapped_dek = NULL,
              webhook_previous_secret_kek_id = NULL, webhook_previous_secret_version = NULL, webhook_previous_secret_until = NULL`;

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

  /**
   * A live link by its id alone (the webhook receiver's, MV111: the URL names the link, and the
   * link names its tenant and account). Null when there is none, or it is disconnected.
   */
  async findLiveById(linkId: string, client?: Db): Promise<AgencyIntegrationLinkRecord | null> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `SELECT * FROM agency_integration_links WHERE id = $1::uuid AND ${LIVE}`,
      [linkId],
    );
    return rows[0] ?? null;
  }

  /**
   * Save the signing secret (MV108, MV110), if the link still holds `expectedSecretVersion`: the
   * new secret sealed under `expectedSecretVersion + 1`; a secret already there becomes the
   * previous one, accepted until `graceUntil`. `changed` when another save or a removal came first.
   */
  async setWebhookSecret(
    scope: IntegrationLinkScope & { linkId: string; expectedSecretVersion: number; userId: string },
    sealed: SealedKeyColumns,
    fingerprint: string,
    graceUntil: Date,
    client?: Db,
  ): Promise<IntegrationLinkWriteResult> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `UPDATE agency_integration_links
          SET webhook_previous_secret_ciphertext = webhook_secret_ciphertext,
              webhook_previous_secret_wrapped_dek = webhook_secret_wrapped_dek,
              webhook_previous_secret_kek_id = webhook_secret_kek_id,
              webhook_previous_secret_version = CASE WHEN webhook_secret_ciphertext IS NULL THEN NULL ELSE webhook_secret_version END,
              webhook_previous_secret_until = CASE WHEN webhook_secret_ciphertext IS NULL THEN NULL ELSE $10::timestamptz END,
              webhook_secret_ciphertext = $7, webhook_secret_wrapped_dek = $8, webhook_secret_kek_id = $9,
              webhook_secret_fingerprint = $11, webhook_secret_set_at = now(),
              webhook_secret_version = webhook_secret_version + 1,
              updated_by = $6::uuid, updated_at = now()
        WHERE ${LIVE_SCOPE} AND id = $4::uuid AND webhook_secret_version = $5
      RETURNING *`,
      [
        scope.tenantId, scope.accountId, scope.provider, scope.linkId, scope.expectedSecretVersion, scope.userId,
        sealed.ciphertext, sealed.wrappedDek, sealed.kekId, graceUntil, fingerprint,
      ],
    );
    return rows[0] ? { ok: true, row: rows[0] } : { ok: false, reason: 'changed' };
  }

  /**
   * Remove secret (MV109): the current and the previous secret erased. Null when the account has no
   * live link or no secret. The version is kept, so a later save seals under a version never used.
   */
  async clearWebhookSecret(scope: IntegrationLinkScope & { userId: string }, client?: Db): Promise<AgencyIntegrationLinkRecord | null> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `UPDATE agency_integration_links
          SET ${CLEAR_WEBHOOK_SECRETS}, updated_by = $4::uuid, updated_at = now()
        WHERE ${LIVE_SCOPE} AND webhook_secret_ciphertext IS NOT NULL
      RETURNING *`,
      [scope.tenantId, scope.accountId, scope.provider, scope.userId],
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
   * The signing secrets' master keys are counted too (0086, MV108): a secret that will not open
   * refuses every event.
   */
  async distinctKekIds(client?: Db): Promise<string[]> {
    const { rows } = await this.db(client).query<{ kek_id: string }>(
      `SELECT kek_id FROM (
         SELECT key_kek_id AS kek_id FROM agency_integration_links
         UNION SELECT webhook_secret_kek_id FROM agency_integration_links
         UNION SELECT webhook_previous_secret_kek_id FROM agency_integration_links
       ) k WHERE kek_id IS NOT NULL
       ORDER BY kek_id`,
    );
    return rows.map((r) => r.kek_id);
  }

  /**
   * The events sweep's claim (MV120, MV124): at most `limit` connected links not taken by a pass in
   * the last `leaseMs`, the one taken longest ago first (never taken first), so every link has its
   * turn; each stamped with the claim's instant (to the millisecond, so the `Date` read back is the
   * value stored), which fences the pass's writes. `SKIP LOCKED`: two claimers take disjoint links.
   */
  async claimEventSweeps(limit: number, leaseMs: number, client?: Db): Promise<EventSweepLink[]> {
    const { rows } = await this.db(client).query<EventSweepLink>(
      `WITH picked AS MATERIALIZED (
         SELECT id FROM agency_integration_links
          WHERE status = 'connected'
            AND (events_claimed_at IS NULL OR events_claimed_at < now() - make_interval(secs => $2::double precision / 1000))
            AND (events_retry_at IS NULL OR events_retry_at <= now())
          ORDER BY events_claimed_at NULLS FIRST, id
          LIMIT $1::int
          FOR UPDATE SKIP LOCKED)
       UPDATE agency_integration_links l
          SET events_claimed_at = date_trunc('milliseconds', now())
         FROM picked
        WHERE l.id = picked.id
       RETURNING l.id::text AS id, l.tenant_id::text AS tenant_id, l.account_id::text AS account_id,
                 l.external_account_id, l.events_cursor, l.events_claimed_at, l.events_poll_error, l.events_apply_failures,
                 l.events_apply_failed_event_id, l.events_apply_passed_event_ids`,
      [limit, leaseMs],
    );
    return rows;
  }

  /**
   * Moves the link's cursor from `from` to `to` (MV121), only under the pass's claim (`claimedAt`)
   * and only from the cursor the pass read: a pass whose claim another took, or whose cursor another
   * pass moved, writes nothing (false). `to` null: back to none (a cursor MagickVoice no longer had, MV122).
   * A move starts the apply failures again, and forgets the events gone past (MV121 amended, MV157):
   * they are of the page behind it.
   */
  async moveEventsCursor(linkId: string, claimedAt: Date, from: string | null, to: string | null, client?: Db): Promise<boolean> {
    const { rowCount } = await this.db(client).query(
      `UPDATE agency_integration_links SET events_cursor = $4, events_apply_failures = 0,
              events_apply_failed_event_id = NULL, events_apply_passed_event_ids = '{}'
        WHERE id = $1::uuid AND status = 'connected' AND events_claimed_at = $2::timestamptz
          AND events_cursor IS NOT DISTINCT FROM $3::text`,
      [linkId, claimedAt, from, to],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * The end of a pass over the link (MV125): `error` null, it caught up with MagickVoice
   * (`events_polled_at` now, the error cleared); else why not (`behind` included), the last time
   * kept. `failedEventId`: that event's apply threw and stopped the pass: one more in a row when the
   * failures counted are that event's, else 1 for it (MV121 amended, MV157). `passedEventIds`: the
   * events at the cursor gone past so far, written as given (MV157). `appliedClean`: the pass
   * applied at the cursor and nothing threw (a stall included), so the count starts again at 0.
   * `retryAfterSeconds`: MagickVoice's wait on a 429, the link not taken before it (MV124 amended).
   * Under the pass's claim only.
   */
  async finishEventSweep(
    linkId: string, claimedAt: Date, error: string | null,
    opts: EventSweepFinish = {}, client?: Db,
  ): Promise<boolean> {
    const { rowCount } = await this.db(client).query(
      `UPDATE agency_integration_links
          SET events_polled_at = CASE WHEN $3::varchar IS NULL THEN now() ELSE events_polled_at END,
              events_poll_error = $3::varchar,
              events_apply_failures = CASE
                WHEN $4::text IS NOT NULL THEN
                  CASE WHEN events_apply_failed_event_id = $4::text THEN LEAST(events_apply_failures + 1, 32000) ELSE 1 END
                WHEN $6::boolean THEN 0 ELSE events_apply_failures END,
              events_apply_failed_event_id = CASE WHEN $4::text IS NOT NULL THEN $4::text
                WHEN $6::boolean THEN NULL ELSE events_apply_failed_event_id END,
              events_apply_passed_event_ids = COALESCE($7::text[], events_apply_passed_event_ids),
              events_retry_at = CASE WHEN $5::double precision IS NULL THEN NULL ELSE now() + make_interval(secs => $5::double precision) END
        WHERE id = $1::uuid AND events_claimed_at = $2::timestamptz`,
      [linkId, claimedAt, error === null ? null : error.slice(0, 64), opts.failedEventId ?? null, opts.retryAfterSeconds ?? null,
        opts.appliedClean === true && opts.failedEventId === undefined, opts.passedEventIds ?? null],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Whether events are flowing for the account (MV125): its connected link's sweep caught up with
   * MagickVoice in the last `freshSeconds`, and its last pass did, or was only held back by
   * MagickVoice's rate limit (`rate_limited`, MV124 amended). False with no link.
   */
  async eventsFlowing(scope: IntegrationLinkScope, freshSeconds: number, client?: Db): Promise<boolean> {
    const { rows } = await this.db(client).query<{ flowing: boolean }>(
      `SELECT ((events_poll_error IS NULL OR events_poll_error = 'rate_limited')
               AND events_polled_at > now() - make_interval(secs => $4::double precision)) AS flowing
         FROM agency_integration_links
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND provider = $3 AND status = 'connected'`,
      [scope.tenantId, scope.accountId, scope.provider, freshSeconds],
    );
    return rows[0]?.flowing === true;
  }

  /** Ends the account's live link and erases its sealed key and signing secrets. Null when there is none. */
  async disconnect(scope: IntegrationLinkScope & { userId: string }, client?: Db): Promise<AgencyIntegrationLinkRecord | null> {
    const { rows } = await this.db(client).query<AgencyIntegrationLinkRecord>(
      `UPDATE agency_integration_links
          SET status = 'disconnected', key_ciphertext = NULL, key_wrapped_dek = NULL, key_kek_id = NULL,
              ${CLEAR_WEBHOOK_SECRETS},
              disconnected_at = now(), disconnected_by = $4::uuid, updated_by = $4::uuid, updated_at = now()
        WHERE ${LIVE_SCOPE}
      RETURNING *`,
      [scope.tenantId, scope.accountId, scope.provider, scope.userId],
    );
    return rows[0] ?? null;
  }
}

export const agencyIntegrationLinkRepository = new AgencyIntegrationLinkRepository();
