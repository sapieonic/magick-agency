import { getPool } from '../connection.js';
import { digitsMatchSql, digitsSql } from './phone-digits.js';
import { withTransaction } from '../utils/transaction.js';
import type { PhoneNumberRecord } from '../models/phone-number.model.js';
import type {
  CreateGossipTrunkInput,
  DeleteGossipTrunkResult,
  GossipTrunkChange,
  GossipTrunkRecord,
  GossipTrunkSyncRecord,
  MoveNumberToTrunkResult,
  UpdateGossipTrunkResult,
} from '../models/gossip-trunk.model.js';

/*
 * The SIP trunks of the `gossip` carrier and which of them a number is on (0128, docs/gossip.md
 * GS2–GS8).
 *
 * Two rules hold for every caller, whichever writes race:
 *  - A number on this carrier has a trunk until it is deleted; no other number ever has one.
 *    `phoneNumberRepository.create` writes the trunk in the INSERT and `update`/`softDelete` let go
 *    of it, each judging the row it writes. The FK holds the trunk (`FOR KEY SHARE`), so a
 *    `delete` here, which takes the trunk `FOR UPDATE`, waits for a number being added and then
 *    counts it, or the number finds the trunk gone.
 *  - A reserved trunk's numbers are assigned to its tenant only (GS3). `moveNumber` holds the
 *    number `FOR UPDATE` while it reads the assignments; `tenantPhoneAssignmentRepository.assign`
 *    holds it `FOR SHARE` while it reads the trunk. One waits for the other. The trunk's tenant
 *    never changes (a trigger), so it needs no lock.
 *
 * Locks are taken trunk first, then number, so none of these can deadlock another.
 * No password reaches SQL unsealed, and only `listForSync` reads the sealed one.
 */

/** The unique index on the label, by name (`isUniqueViolation`). */
export const GOSSIP_TRUNK_LABEL_UNIQUE = 'uq_gossip_trunks_label';

const SELECT = `
  SELECT t.id, t.tenant_id, tn.name AS tenant_name, COALESCE(tn.status = 'deleted', false) AS tenant_deleted, t.label, t.enabled, t.config,
         t.password_ciphertext IS NOT NULL AS password_set, t.password_version,
         (SELECT count(*)::int FROM phone_numbers pn WHERE pn.gossip_trunk_id = t.id AND pn.status <> 'deleted') AS number_count,
         t.created_by, t.updated_by, t.created_at, t.updated_at
    FROM gossip_trunks t
    LEFT JOIN tenants tn ON tn.id = t.tenant_id`;

export class GossipTrunkRepository {
  /** Every trunk, by label. */
  async list(): Promise<GossipTrunkRecord[]> {
    return (await getPool().query<GossipTrunkRecord>(`${SELECT} ORDER BY lower(t.label)`)).rows;
  }

  async findById(id: string): Promise<GossipTrunkRecord | null> {
    return (await getPool().query<GossipTrunkRecord>(`${SELECT} WHERE t.id = $1::uuid`, [id])).rows[0] ?? null;
  }

  /**
   * The enabled trunks with their sealed passwords: what the edge should have. Not one reserved for
   * a deleted tenant: nobody can call on it, and it need not stay logged in. A failed read
   * throws; the sync must never take a partial list for the whole (GS8).
   */
  async listForSync(): Promise<GossipTrunkSyncRecord[]> {
    const result = await getPool().query<{
      id: string; tenant_id: string | null; config: Record<string, unknown>; password_version: number;
      password_ciphertext: Buffer | null; password_wrapped_dek: Buffer | null; password_kek_id: string | null;
    }>(
      `SELECT t.id, t.tenant_id, t.config, t.password_version, t.password_ciphertext, t.password_wrapped_dek, t.password_kek_id
         FROM gossip_trunks t LEFT JOIN tenants tn ON tn.id = t.tenant_id
        WHERE t.enabled AND tn.status IS DISTINCT FROM 'deleted' ORDER BY t.id`,
    );
    return result.rows.map((r) => ({
      id: r.id,
      tenant_id: r.tenant_id,
      config: r.config,
      password_version: r.password_version,
      sealed: r.password_ciphertext && r.password_wrapped_dek && r.password_kek_id
        ? { ciphertext: r.password_ciphertext, wrappedDek: r.password_wrapped_dek, kekId: r.password_kek_id }
        : null,
    }));
  }

  /** The trunks `callerIds` are on, each with how many calls it takes at once and which of them it has. */
  async linesOf(callerIds: readonly string[]): Promise<Array<{ trunkId: string; limit: number; callerIds: string[] }>> {
    const { rows } = await getPool().query<{ id: string; max_channels: number; caller_ids: string[] }>(
      `SELECT t.id, (t.config->>'max_channels')::int AS max_channels, array_agg(DISTINCT given) AS caller_ids
         FROM unnest($1::text[]) AS given
         JOIN phone_numbers pn ON ${digitsMatchSql('pn.phone_number', 'given')} AND pn.status = 'active'
         JOIN gossip_trunks t ON t.id = pn.gossip_trunk_id
        WHERE t.config->>'max_channels' IS NOT NULL
        GROUP BY t.id ORDER BY t.id`,
      [callerIds],
    );
    return rows.map((row) => ({ trunkId: row.id, limit: row.max_channels, callerIds: row.caller_ids }));
  }

  /** Whether any of `callerIds` is an active number on a trunk that is on and that the tenant may use. */
  async anyOnUsableTrunk(tenantId: string, callerIds: readonly string[]): Promise<boolean> {
    const { rows } = await getPool().query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM unnest($2::text[]) AS given
           JOIN phone_numbers pn ON ${digitsMatchSql('pn.phone_number', 'given')} AND pn.status = 'active'
           JOIN gossip_trunks t ON t.id = pn.gossip_trunk_id
          WHERE t.enabled AND (t.tenant_id IS NULL OR t.tenant_id = $1::uuid)) AS ok`,
      [tenantId, callerIds],
    );
    return rows[0]!.ok;
  }

  /** The calls live on a trunk now, every tenant's: campaign dials and soft-phone calls, by the number each goes out on. */
  async liveCalls(trunkId: string): Promise<number> {
    const live = (table: string): string =>
      `(SELECT count(*) FROM ${table} c WHERE c.state <> 'ended' AND ${digitsSql('c.caller_id')} IN (SELECT digits FROM numbers))`;
    const { rows } = await getPool().query<{ n: number }>(
      `WITH numbers AS (SELECT ${digitsSql('phone_number')} AS digits FROM phone_numbers
                         WHERE gossip_trunk_id = $1::uuid AND status <> 'deleted')
       SELECT (${live('agency_call_attempts')} + ${live('agency_manual_calls')})::int AS n`,
      [trunkId],
    );
    return rows[0]!.n;
  }

  /** The master key ids trunk passwords are sealed under, for the boot keyring check. */
  async distinctKekIds(): Promise<string[]> {
    const result = await getPool().query<{ kek_id: string }>(
      `SELECT DISTINCT password_kek_id AS kek_id FROM gossip_trunks WHERE password_kek_id IS NOT NULL ORDER BY 1`,
    );
    return result.rows.map((r) => r.kek_id);
  }

  /** Throws the label's unique violation and the tenant's FK violation as they are. */
  async create(input: CreateGossipTrunkInput): Promise<GossipTrunkRecord> {
    await getPool().query(
      `INSERT INTO gossip_trunks
         (id, tenant_id, label, enabled, config, password_ciphertext, password_wrapped_dek, password_kek_id, password_version, created_by, updated_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::uuid, $10::uuid)`,
      [
        input.id, input.tenant_id, input.label, input.enabled, JSON.stringify(input.config),
        input.password?.ciphertext ?? null, input.password?.wrappedDek ?? null, input.password?.kekId ?? null,
        input.password ? 1 : 0, input.admin_id,
      ],
    );
    return (await this.findById(input.id))!;
  }

  /**
   * Edit a trunk. `decide` sees the row as it stands with the row locked and answers what to write
   * or why not, so a rule that compares old and new (a kept password and a new host, GS6) cannot
   * be passed by two edits at once. Whatever it throws rolls back.
   */
  async update<R>(
    id: string,
    adminId: string,
    decide: (current: GossipTrunkRecord) => Promise<{ write: GossipTrunkChange } | { refuse: R }>,
  ): Promise<UpdateGossipTrunkResult<R>> {
    return withTransaction<UpdateGossipTrunkResult<R>>(async (client, tx) => {
      await client.query(`SELECT 1 FROM gossip_trunks WHERE id = $1::uuid FOR NO KEY UPDATE`, [id]);
      const current = (await client.query<GossipTrunkRecord>(`${SELECT} WHERE t.id = $1::uuid`, [id])).rows[0];
      if (!current) {
        await tx.rollback();
        return { ok: false, reason: 'trunk_not_found' };
      }
      const decided = await decide(current);
      if ('refuse' in decided) {
        await tx.rollback();
        return { ok: false, reason: 'refused', refusal: decided.refuse };
      }
      const w = decided.write;
      const sets = ['updated_by = $2::uuid', 'updated_at = now()'];
      const values: unknown[] = [id, adminId];
      const set = (column: string, value: unknown, cast = '') => { values.push(value); sets.push(`${column} = $${values.length}${cast}`); };
      if (w.label !== undefined) set('label', w.label);
      if (w.enabled !== undefined) set('enabled', w.enabled);
      if (w.config !== undefined) set('config', JSON.stringify(w.config), '::jsonb');
      if (w.password !== undefined) {
        set('password_ciphertext', w.password?.ciphertext ?? null);
        set('password_wrapped_dek', w.password?.wrappedDek ?? null);
        set('password_kek_id', w.password?.kekId ?? null);
        if (w.password) sets.push('password_version = password_version + 1');
      }
      await client.query(`UPDATE gossip_trunks SET ${sets.join(', ')} WHERE id = $1::uuid`, values);
      const trunk = (await client.query<GossipTrunkRecord>(`${SELECT} WHERE t.id = $1::uuid`, [id])).rows[0]!;
      return { ok: true, trunk };
    }, { pool: getPool() });
  }

  /** Delete a trunk no number is on (GS7). */
  async delete(id: string): Promise<DeleteGossipTrunkResult> {
    return withTransaction<DeleteGossipTrunkResult>(async (client, tx) => {
      // In a statement of its own: the count below must see a number whose write this waited for.
      await client.query(`SELECT 1 FROM gossip_trunks WHERE id = $1::uuid FOR UPDATE`, [id]);
      const trunk = (await client.query<GossipTrunkRecord>(`${SELECT} WHERE t.id = $1::uuid`, [id])).rows[0];
      if (!trunk || trunk.number_count > 0) {
        await tx.rollback();
        return trunk
          ? { ok: false, reason: 'trunk_in_use', numberCount: trunk.number_count }
          : { ok: false, reason: 'trunk_not_found' };
      }
      await client.query(`DELETE FROM gossip_trunks WHERE id = $1::uuid`, [id]);
      return { ok: true, trunk };
    }, { pool: getPool() });
  }

  /**
   * Put a number of this carrier on another trunk (GS2). Calls already up stay on the old one. With
   * `restore`, a deleted number too, which is then active again: it has no trunk to come back on.
   */
  async moveNumber(phoneNumberId: string, trunkId: string, opts: { restore?: boolean } = {}): Promise<MoveNumberToTrunkResult> {
    return withTransaction<MoveNumberToTrunkResult>(async (client, tx) => {
      const refuse = async (reason: Extract<MoveNumberToTrunkResult, { ok: false }>['reason']): Promise<MoveNumberToTrunkResult> => {
        await tx.rollback();
        return { ok: false, reason };
      };
      const trunk = (await client.query<{ tenant_id: string | null }>(
        `SELECT tenant_id FROM gossip_trunks WHERE id = $1::uuid FOR KEY SHARE`,
        [trunkId],
      )).rows[0];
      const number = (await client.query<{ status: string; gossip_trunk_id: string | null; provider_name: string }>(
        `SELECT pn.status, pn.gossip_trunk_id, tp.name AS provider_name
           FROM phone_numbers pn JOIN telephony_providers tp ON tp.id = pn.provider_id
          WHERE pn.id = $1::uuid
            FOR UPDATE OF pn`,
        [phoneNumberId],
      )).rows[0];
      if (!number) return refuse('phone_number_not_found');
      if (number.provider_name !== 'gossip') return refuse('trunk_not_allowed');
      const restored = number.status === 'deleted';
      if (restored && !opts.restore) return refuse('phone_number_deleted');
      if (!trunk) return refuse('trunk_not_found');
      if (trunk.tenant_id !== null) {
        const others = await client.query(
          `SELECT 1 FROM tenant_phone_assignments WHERE phone_number_id = $1::uuid AND tenant_id <> $2::uuid LIMIT 1`,
          [phoneNumberId, trunk.tenant_id],
        );
        if (others.rows.length > 0) return refuse('trunk_reserved');
      }
      const moved = await client.query<PhoneNumberRecord>(
        `WITH moved AS (UPDATE phone_numbers SET gossip_trunk_id = $2::uuid, status = CASE WHEN $3::boolean THEN 'active' ELSE status END WHERE id = $1::uuid RETURNING *)
         SELECT moved.*, tp.name AS provider_name, tp.display_name AS provider_display_name
           FROM moved JOIN telephony_providers tp ON tp.id = moved.provider_id`,
        [phoneNumberId, trunkId, restored],
      );
      return { ok: true, phoneNumber: moved.rows[0]!, previousTrunkId: number.gossip_trunk_id, restored };
    }, { pool: getPool() });
  }
}

export const gossipTrunkRepository = new GossipTrunkRepository();
