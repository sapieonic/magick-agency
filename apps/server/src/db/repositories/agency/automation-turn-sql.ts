/**
 * A contact's turn of an automation rule that runs once per contact, or once in so many hours
 * (`agency_automation_turns`, 0125; docs/integrations.md MV162, MV163). A leaf module, as
 * `action-run-cancel-sql.ts` is: the enqueue's statements (`action-run.repository.ts`) and the run
 * log's purge (`maintenance/retention-purge.ts`) share one definition of a turn given back.
 */
import type { PoolClient } from 'pg';
import { automationDidNothingSql } from './automation-steps-sql.js';

type Queryable = Pick<PoolClient, 'query'>;

/**
 * MV163: whether the run (`alias`, with its dot) gave its contact's turn back, read off the run, so
 * no write that ends a run has to remember it. Given back:
 *  - it ended here before MagickVoice accepted it: skipped, cancelled, or failed;
 *  - MagickVoice took it and the automation chose to do nothing: its conditions did not match, or
 *    it does not listen for the event;
 *  - it finished there and certainly did nothing for the customer ({@link automationDidNothingSql}).
 * Kept: any other run MagickVoice accepted, and a run whose last start is unclear (`send_unclear`),
 * which may have reached the customer.
 */
export const turnGivenBackSql = (alias: string): string =>
  `(NOT ${alias}send_unclear
     AND ((${alias}status IN ('skipped', 'failed', 'cancelled') AND ${alias}sent_at IS NULL AND ${alias}external_id IS NULL)
          OR (${alias}status = 'cancelled' AND ${alias}reason IN ('automation_conditions_not_met', 'automation_event_not_accepted'))
          OR ${automationDidNothingSql(alias)}))`;

/**
 * Take the turn for `$6`, or answer no row. One statement: the insert, or, on a turn already there,
 * the update that moves it to this run only when its holder gave it back or (`$7` hours, a rule that
 * runs once in so many hours) started that long ago and is not still waiting to start. A holder that
 * is gone kept its turn (the purge took a given-back one with it). Two transactions meet on the key:
 * the second waits for the first, and a holder its snapshot cannot see yet reads as holding.
 */
const TAKE_TURN_SQL = `INSERT INTO agency_automation_turns AS t (contact_id, rule_id, campaign_id, tenant_id, account_id, run_id)
  VALUES ($1::uuid, $2::varchar, $3::uuid, $4::uuid, $5::uuid, $6::uuid)
  ON CONFLICT (contact_id, rule_id) DO UPDATE SET run_id = EXCLUDED.run_id, used_at = now()
   WHERE EXISTS (SELECT 1 FROM agency_action_runs h WHERE h.id = t.run_id AND ${turnGivenBackSql('h.')})
      OR ($7::int IS NOT NULL
          AND COALESCE((SELECT h.sent_at FROM agency_action_runs h WHERE h.id = t.run_id), t.used_at) <= now() - make_interval(hours => $7::int)
          AND NOT EXISTS (SELECT 1 FROM agency_action_runs h WHERE h.id = t.run_id AND h.status IN ('pending', 'sending')))
  RETURNING t.run_id`;

/**
 * A run that found the turn held, written `skipped` with the line for people: the earlier run is
 * still waiting (to start, or for MagickVoice to finish it, `next_check_at`), or it already ran. A
 * statement of its own, so it sees the holder the insert waited for.
 */
const SKIP_HELD_SQL = `UPDATE agency_action_runs r
    SET status = 'skipped', reason = 'already_ran_for_contact', payload = '{}'::jsonb, finished_at = now(), updated_at = now(),
        detail = CASE WHEN EXISTS (
          SELECT 1 FROM agency_automation_turns t JOIN agency_action_runs h ON h.id = t.run_id
           WHERE t.contact_id = $2::uuid AND t.rule_id = r.rule_id
             AND (h.status IN ('pending', 'sending') OR (h.status = 'sent' AND h.next_check_at IS NOT NULL)))
          THEN $3::varchar ELSE $4::varchar END
  WHERE r.id = $1::uuid`;

/** The lines of a run whose contact's turn is held (MV162). */
export const ALREADY_WAITING_DETAIL = 'Already waiting to run for this contact';
export const ALREADY_RAN_DETAIL = 'Already ran for this contact';

/** A run just inserted that needs its contact's turn. */
export interface TurnRequest {
  runId: string;
  ruleId: string;
  contactId: string;
  campaignId: string;
  tenantId: string;
  accountId: string;
  /** Null: once per contact. */
  hours: number | null;
}

/**
 * Take the turns of the runs `asked`, on the transaction that inserted them, and write `skipped` each
 * run whose turn is held. Answers those runs' ids.
 *
 * The contact's row is locked first (`FOR KEY SHARE`, what the table's foreign key takes): a
 * transaction that already holds the contact and wants the turn must never wait for one that holds
 * the turn and wants the contact. The turns are taken in the rules' order by id, so two calls of one
 * contact take them in the same order.
 */
export async function takeTurns(client: Queryable, asked: readonly TurnRequest[]): Promise<Set<string>> {
  const held = new Set<string>();
  for (const contactId of [...new Set(asked.map((a) => a.contactId))].sort()) {
    await client.query('SELECT 1 FROM agency_contacts WHERE id = $1::uuid FOR KEY SHARE', [contactId]);
  }
  const ordered = [...asked].sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
  for (const a of ordered) {
    const { rows } = await client.query(TAKE_TURN_SQL, [a.contactId, a.ruleId, a.campaignId, a.tenantId, a.accountId, a.runId, a.hours]);
    if (rows.length > 0) continue;
    await client.query(SKIP_HELD_SQL, [a.runId, a.contactId, ALREADY_WAITING_DETAIL, ALREADY_RAN_DETAIL]);
    held.add(a.runId);
  }
  return held;
}
