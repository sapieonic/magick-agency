import type pg from 'pg';

/**
 * The error a DELETE refused by an `ON DELETE RESTRICT` foreign key raises on the server `pool`
 * talks to: `23001` (restrict_violation) from Postgres 18, `23503` (foreign_key_violation)
 * before it. From 18 that tells a RESTRICT key from a NO ACTION one, which stays `23503` on every
 * major; on 16 and 17 the two cannot be told apart. The dev stack and CI run 19, and production's
 * Supabase project picks its own major. A missing parent on INSERT is `23503` on every major:
 * assert that code as it is.
 */
export async function restrictDeleteRefused(pool: pg.Pool): Promise<{ code: string }> {
  const { rows } = await pool.query<{ server_version_num: string }>('SHOW server_version_num');
  return { code: Number(rows[0]!.server_version_num) >= 180000 ? '23001' : '23503' };
}
