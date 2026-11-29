/**
 * The campaign's Stop cancelling its waiting automation runs (docs/integrations.md MV48): one
 * statement, shared by the run log's repository (`action-run.repository.ts`) and the campaign's
 * status change (`campaign.repository.ts`, `transitionStatus`), which runs it on its own
 * transaction. A leaf module, as `contact-unclaim-sql.ts` is: a repository file never imports a
 * sibling repository.
 */
import type { PoolClient } from 'pg';

/**
 * How long a claim holds a run (MV36). A send is bounded well under it (the worker's send deadline);
 * past it, the run is claimed again and sent again under the same idempotency key. Here because the
 * Stop reads it too (a `sending` run whose lease lapsed has no send in flight, so Stop may cancel
 * it); the repository and the worker re-export it.
 */
export const ACTION_RUN_LEASE_MS = 2 * 60_000;

/**
 * Cancel the campaign's call runs still waiting (`campaign_stopped`, "Campaign stopped"): `pending`,
 * and `sending` whose lease lapsed (its worker died; no send is in flight, MV36); never a `sending`
 * run inside its lease (mid-send). A campaign trigger's run is left alone: it is about the transition
 * itself. Answers how many were cancelled.
 */
export async function cancelWaitingRunsForCampaign(db: Pick<PoolClient, 'query'>, campaignId: string): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE agency_action_runs
        SET status = 'cancelled', reason = 'campaign_stopped', detail = 'Campaign stopped',
            finished_at = now(), updated_at = now()
      WHERE campaign_id = $1::uuid AND attempt_id IS NOT NULL
        AND (status = 'pending'
             OR (status = 'sending' AND claimed_at < now() - make_interval(secs => $2::double precision / 1000)))`,
    [campaignId, ACTION_RUN_LEASE_MS],
  );
  return rowCount ?? 0;
}
