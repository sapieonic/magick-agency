/** A free name for a campaign nobody named: a retry's default (docs/decisions.md CN5). */
import { getPool } from '@magick-agency/db';
import { CAMPAIGN_NAME_MAX } from '../../../agency/campaign-name.js';

/**
 * `base`, or `base (2)`, `base (3)`, … : the first that no campaign of the account has now, cut to
 * the column's width. A suggestion, not a hold: the write can still lose the name to another. One
 * more candidate than the account has campaigns, so one of them is always free.
 */
export async function freeCampaignName(tenantId: string, accountId: string, base: string): Promise<string> {
  const { rows } = await getPool().query<{ name: string }>(
    `WITH taken AS (
       SELECT agency_campaign_name_key(name) AS name_key FROM agency_campaigns
        WHERE tenant_id = $1::uuid AND account_id = $2::uuid AND archived_at IS NULL
     ),
     candidates AS (
       SELECT n, left($3::text, ${CAMPAIGN_NAME_MAX} - length(suffix)) || suffix AS name
         FROM generate_series(1, (SELECT COUNT(*) FROM taken) + 1) AS n,
              LATERAL (SELECT CASE WHEN n = 1 THEN '' ELSE ' (' || n || ')' END AS suffix) s
     )
     SELECT name FROM candidates
      WHERE agency_campaign_name_key(name) NOT IN (SELECT name_key FROM taken)
      ORDER BY n
      LIMIT 1`,
    [tenantId, accountId, base],
  );
  return rows[0]?.name ?? base;
}
