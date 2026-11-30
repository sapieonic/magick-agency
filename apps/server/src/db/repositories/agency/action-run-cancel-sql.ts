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
 * A run's claim (`claimed_at`) older than its lease, `param` the lease in milliseconds: no send is in
 * flight (its worker died, MV36). `alias` the table's, with its dot. The claim, the Stop's cancel,
 * MV98's sweep and the receiver all read a lease by this one definition.
 */
export const leaseLapsedSql = (alias: string, param: string): string =>
  `${alias}claimed_at < now() - make_interval(secs => ${param}::double precision / 1000)`;

/** A run's claim still inside its lease: {@link leaseLapsedSql}'s complement for a claimed row. */
export const leaseHeldSql = (alias: string, param: string): string =>
  `${alias}claimed_at >= now() - make_interval(secs => ${param}::double precision / 1000)`;

/**
 * Cancel the campaign's call runs still waiting (`campaign_stopped`, "Campaign stopped"): `pending`,
 * and `sending` whose lease lapsed (its worker died; no send is in flight, MV36); never a `sending`
 * run inside its lease (mid-send). A run whose last send is unclear (`send_unclear`: it may have
 * landed) is left to the worker (MV48, amended): it sends it again under the same key, which
 * MagickVoice answers with the original message when it did land, so a delivered message is never
 * logged "cancelled", until MV98's limit after the Stop, past which the worker's sweep and its send's
 * checks cancel it (`unclear_send_after_stop`, `action-run.repository.ts`). A campaign trigger's run
 * is left alone: it is about the transition itself.
 * Answers how many were cancelled.
 */
export async function cancelWaitingRunsForCampaign(db: Pick<PoolClient, 'query'>, campaignId: string): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE agency_action_runs
        SET status = 'cancelled', reason = 'campaign_stopped', detail = 'Campaign stopped',
            finished_at = now(), updated_at = now()
      WHERE campaign_id = $1::uuid AND attempt_id IS NOT NULL AND NOT send_unclear
        AND (status = 'pending'
             OR (status = 'sending' AND ${leaseLapsedSql('', '$2')}))`,
    [campaignId, ACTION_RUN_LEASE_MS],
  );
  return rowCount ?? 0;
}
