import type { PoolClient } from 'pg';
import { getPool } from '../connection.js';
import { withTransaction } from '../utils/transaction.js';
import type {
  SuperAdminRecord,
  CreateSuperAdminInput,
  SafeSuperAdminRecord,
  SuperAdminSessionRecord,
  SuperAdminMfaState,
} from '../models/super-admin.model.js';

const SAFE_COLUMNS = 'id, email, name, status, is_system, (mfa_enabled_at IS NOT NULL) AS mfa_enabled, created_at, updated_at';
/** Never `SELECT *`: the sealed MFA columns are read only by {@link SuperAdminRepository.getMfaState}. */
const HASH_COLUMNS = `${SAFE_COLUMNS}, password_hash, token_version`;

/**
 * Super-admin accounts. Every write that must end the admin's sessions bumps `token_version` in
 * the same statement (docs/security.md SEC47): a password change or reset, a deactivation, a
 * sign-out, an MFA enrolment or reset.
 */
export class SuperAdminRepository {
  async findByEmail(email: string): Promise<SuperAdminRecord | null> {
    const pool = getPool();
    const result = await pool.query<SuperAdminRecord>(
      `SELECT ${HASH_COLUMNS} FROM super_admins WHERE email = $1`,
      [email],
    );
    return result.rows[0] || null;
  }

  async findById(id: string): Promise<SafeSuperAdminRecord | null> {
    const pool = getPool();
    const result = await pool.query<SafeSuperAdminRecord>(
      `SELECT ${SAFE_COLUMNS} FROM super_admins WHERE id = $1`,
      [id],
    );
    return result.rows[0] || null;
  }

  /** The safe record and the token version, for the session middleware (SEC47). */
  async findSessionById(id: string): Promise<SuperAdminSessionRecord | null> {
    const pool = getPool();
    const result = await pool.query<SuperAdminSessionRecord>(
      `SELECT ${SAFE_COLUMNS}, token_version FROM super_admins WHERE id = $1`,
      [id],
    );
    return result.rows[0] || null;
  }

  async create(input: CreateSuperAdminInput): Promise<SafeSuperAdminRecord> {
    const pool = getPool();
    const result = await pool.query<SafeSuperAdminRecord>(
      `INSERT INTO super_admins (email, password_hash, name)
       VALUES ($1, $2, $3)
       RETURNING ${SAFE_COLUMNS}`,
      [input.email, input.password_hash, input.name],
    );
    return result.rows[0]!;
  }

  async findByIdWithHash(id: string): Promise<SuperAdminRecord | null> {
    const pool = getPool();
    const result = await pool.query<SuperAdminRecord>(
      `SELECT ${HASH_COLUMNS} FROM super_admins WHERE id = $1`,
      [id],
    );
    return result.rows[0] || null;
  }

  /** Sets the hash and ends every session (SEC47). Returns the new token version, null if no row. */
  async updatePasswordHash(id: string, passwordHash: string): Promise<number | null> {
    const pool = getPool();
    const result = await pool.query<{ token_version: number }>(
      `UPDATE super_admins
          SET password_hash = $1, token_version = token_version + 1, updated_at = NOW()
        WHERE id = $2
        RETURNING token_version`,
      [passwordHash, id],
    );
    return result.rows[0]?.token_version ?? null;
  }

  /** Deactivates and ends every session (SEC47). */
  async deactivate(id: string): Promise<void> {
    const pool = getPool();
    await pool.query(
      `UPDATE super_admins
          SET status = 'inactive', token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1`,
      [id],
    );
  }

  async reactivate(id: string): Promise<SafeSuperAdminRecord | null> {
    const pool = getPool();
    const result = await pool.query<SafeSuperAdminRecord>(
      `UPDATE super_admins
          SET status = 'active', updated_at = NOW()
        WHERE id = $1 AND status = 'inactive'
        RETURNING ${SAFE_COLUMNS}`,
      [id],
    );
    return result.rows[0] || null;
  }

  async findAll(): Promise<SafeSuperAdminRecord[]> {
    const pool = getPool();
    const result = await pool.query<SafeSuperAdminRecord>(
      `SELECT ${SAFE_COLUMNS} FROM super_admins ORDER BY created_at ASC`,
    );
    return result.rows;
  }

  /**
   * Ends every session the admin holds (sign-out, SEC47), only while `token_version` is still
   * `expected`: a sign-out with an already revoked token changes nothing. Returns whether it moved.
   */
  async bumpTokenVersion(id: string, expected: number): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE super_admins SET token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1 AND token_version = $2`,
      [id, expected],
    );
    return result.rowCount === 1;
  }

  // ── Two-step sign-in (SEC40–SEC46) ─────────────────────────────────────────

  async getMfaState(id: string): Promise<SuperAdminMfaState | null> {
    const pool = getPool();
    const result = await pool.query<{
      mfa_kek_id: string | null; mfa_wrapped_dek: Buffer | null; mfa_secret_ciphertext: Buffer | null;
      mfa_secret_version: number; mfa_enabled_at: Date | null; mfa_last_used_step: string | null;
    }>(
      `SELECT mfa_kek_id, mfa_wrapped_dek, mfa_secret_ciphertext, mfa_secret_version, mfa_enabled_at, mfa_last_used_step
         FROM super_admins WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      sealed: row.mfa_kek_id && row.mfa_wrapped_dek && row.mfa_secret_ciphertext
        ? { kek_id: row.mfa_kek_id, wrapped_dek: row.mfa_wrapped_dek, ciphertext: row.mfa_secret_ciphertext }
        : null,
      secret_version: row.mfa_secret_version,
      enabled_at: row.mfa_enabled_at,
      // BIGINT reads as a string; a time step (unix seconds / 30) is far inside 2^53.
      last_used_step: row.mfa_last_used_step === null ? null : Number(row.mfa_last_used_step),
    };
  }

  /**
   * Stores a new, not yet confirmed secret sealed under `newVersion`, only while the admin is not
   * enrolled and the secret version is still `newVersion - 1` (the version it was sealed against).
   * Returns false when either moved: the caller seals again or refuses.
   */
  async storePendingMfaSecret(
    id: string,
    sealed: { kek_id: string; wrapped_dek: Buffer; ciphertext: Buffer },
    newVersion: number,
  ): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE super_admins
          SET mfa_kek_id = $2, mfa_wrapped_dek = $3, mfa_secret_ciphertext = $4,
              mfa_secret_version = $5, updated_at = NOW()
        WHERE id = $1 AND mfa_enabled_at IS NULL AND mfa_secret_version = $5 - 1`,
      [id, sealed.kek_id, sealed.wrapped_dek, sealed.ciphertext, newVersion],
    );
    return result.rowCount === 1;
  }

  /**
   * Confirms the pending secret sealed under `secretVersion` with a code of time step `step`, in one
   * transaction: enabled, the step recorded as used, the token version bumped, and the recovery
   * codes replaced by `recoveryCodeHashes`. Returns the new token version, or null when the
   * enrolment moved (already confirmed, re-sealed, or the step was already used): nothing is
   * written then. `client` joins the caller's transaction, so the sign-in's audit row commits with
   * the enrolment (SEC105).
   */
  async confirmMfa(
    id: string, secretVersion: number, step: number, recoveryCodeHashes: readonly string[], client?: PoolClient,
  ): Promise<number | null> {
    return withTransaction(async (client, tx) => {
      const updated = await client.query<{ token_version: number }>(
        `UPDATE super_admins
            SET mfa_enabled_at = NOW(), mfa_last_used_step = $3,
                token_version = token_version + 1, updated_at = NOW()
          WHERE id = $1 AND mfa_enabled_at IS NULL AND mfa_secret_version = $2
            AND mfa_secret_ciphertext IS NOT NULL
            AND (mfa_last_used_step IS NULL OR mfa_last_used_step < $3)
          RETURNING token_version`,
        [id, secretVersion, step],
      );
      if (updated.rowCount !== 1) {
        await tx.rollback();
        return null;
      }
      await client.query(`DELETE FROM super_admin_recovery_codes WHERE admin_id = $1`, [id]);
      await client.query(
        `INSERT INTO super_admin_recovery_codes (admin_id, code_hash)
         SELECT $1, unnest($2::text[])`,
        [id, recoveryCodeHashes],
      );
      return updated.rows[0]!.token_version;
    }, { pool: getPool(), client });
  }

  /**
   * Records `step` as the last TOTP step used, only when it is later than the one recorded and the
   * admin is enrolled: an atomic replay guard (SEC41). False = a replay, or not enrolled. `client`
   * joins the caller's transaction (the sign-in's audit row, SEC105).
   */
  async acceptTotpStep(id: string, step: number, client?: Pick<PoolClient, 'query'>): Promise<boolean> {
    const result = await (client ?? getPool()).query(
      `UPDATE super_admins SET mfa_last_used_step = $2
        WHERE id = $1 AND mfa_enabled_at IS NOT NULL
          AND (mfa_last_used_step IS NULL OR mfa_last_used_step < $2)`,
      [id, step],
    );
    return result.rowCount === 1;
  }

  /**
   * Spends one recovery code (SEC43): marks the unused row with this hash used. Returns how many
   * unused codes remain, or null when no unused code matched. `client` joins the caller's
   * transaction (the sign-in's audit row, SEC105).
   */
  async useRecoveryCode(id: string, codeHash: string, client?: Pick<PoolClient, 'query'>): Promise<number | null> {
    const result = await (client ?? getPool()).query<{ remaining: number }>(
      `WITH spent AS (
         UPDATE super_admin_recovery_codes SET used_at = NOW()
          WHERE admin_id = $1 AND code_hash = $2 AND used_at IS NULL
            AND EXISTS (SELECT 1 FROM super_admins WHERE id = $1 AND mfa_enabled_at IS NOT NULL)
          RETURNING id
       )
       SELECT (SELECT count(*)::int FROM super_admin_recovery_codes
                WHERE admin_id = $1 AND used_at IS NULL AND id NOT IN (SELECT id FROM spent)) AS remaining
        WHERE EXISTS (SELECT 1 FROM spent)`,
      [id, codeHash],
    );
    return result.rows[0]?.remaining ?? null;
  }

  /**
   * The break-glass reset (SEC46): the secret, the enrolment and every recovery code go, and every
   * session ends. The admin enrols again at the next sign-in. Returns false when there is no row.
   */
  async resetMfa(id: string): Promise<boolean> {
    return withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE super_admins
            SET mfa_kek_id = NULL, mfa_wrapped_dek = NULL, mfa_secret_ciphertext = NULL,
                mfa_enabled_at = NULL, mfa_last_used_step = NULL,
                token_version = token_version + 1, updated_at = NOW()
          WHERE id = $1`,
        [id],
      );
      await client.query(`DELETE FROM super_admin_recovery_codes WHERE admin_id = $1`, [id]);
      return updated.rowCount === 1;
    }, { pool: getPool() });
  }
}

export const superAdminRepository = new SuperAdminRepository();
