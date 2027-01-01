/** A free name for a retry nobody named (docs/decisions.md CN5). */
import { getPool } from '@magick-agency/db';
import { CAMPAIGN_NAME_MAX, defaultRetryName, retryEnding } from '../../../agency/campaign-name.js';
import { withoutInvisibleCharacters } from '../../../utils/name-key.js';

interface RetryParent { tenant_id: string; account_id: string; name: string }

/**
 * `defaultRetryName`, or the same with ` (2)`, ` (3)`, … : the first that no campaign of the account
 * has now, the parent's name clipped to make room. A suggestion, not a hold: the write can still
 * lose the name to another. One more candidate than the account has campaigns, so one is always free.
 */
export async function freeRetryName(parent: RetryParent, generation: number): Promise<string> {
  const { rows } = await getPool().query<{ name: string }>(
    `WITH taken AS (
       SELECT agency_campaign_name_key(name) AS name_key FROM agency_campaigns
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND archived_at IS NULL
     ),
     candidates AS (
       SELECT n, left($3::text, ${CAMPAIGN_NAME_MAX} - length(ending)) || ending AS name
         FROM generate_series(1, (SELECT COUNT(*) FROM taken) + 1) AS n,
              LATERAL (SELECT $4::text || CASE WHEN n = 1 THEN '' ELSE ' (' || n || ')' END AS ending) s
     )
     SELECT name FROM candidates
      WHERE agency_campaign_name_key(name) NOT IN (SELECT name_key FROM taken)
      ORDER BY n
      LIMIT 1`,
    [parent.tenant_id, parent.account_id, withoutInvisibleCharacters(parent.name), retryEnding(generation)],
  );
  return rows[0]?.name ?? defaultRetryName(parent.name, generation);
}
