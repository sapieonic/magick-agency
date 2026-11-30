/**
 * `agency_integration_events` (0087, docs/integrations.md MV111–MV114): the events MagickVoice
 * delivered to a link's webhook receiver, one row per event id, the receiver's de-dup.
 *
 * The receiver records an event (`record`) on its own transaction before it applies it, and
 * writes what it did (`setResult`) on the same one, so the row exists if and only if the event was
 * applied (or judged): a delivery whose transaction rolls back (an early event, MV113) leaves no row
 * and is applied when MagickVoice delivers it again. Never the body: it names the customer's number.
 */
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';

type Db = Pick<PoolClient, 'query'>;

/** What the receiver did with an event it accepted (the column's CHECK). */
export type IntegrationEventResult = 'applied' | 'unchanged' | 'unknown_run' | 'ignored';

export class AgencyIntegrationEventRepository {
  /**
   * Claims event `eventId` for `linkId` (MV111): true when this delivery is the first, false when the
   * event was seen before (a redelivery). The row is written with `result` and corrected by
   * {@link setResult} on the same transaction.
   */
  async record(client: Db, input: {
    linkId: string; eventId: string; tenantId: string; accountId: string; eventType: string; result: IntegrationEventResult;
  }): Promise<boolean> {
    const { rowCount } = await client.query(
      `INSERT INTO agency_integration_events (link_id, event_id, tenant_id, account_id, event_type, result)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6)
       ON CONFLICT (link_id, event_id) DO NOTHING`,
      [input.linkId, input.eventId, input.tenantId, input.accountId, input.eventType.slice(0, 64), input.result],
    );
    return (rowCount ?? 0) > 0;
  }

  async setResult(client: Db, linkId: string, eventId: string, result: IntegrationEventResult): Promise<void> {
    await client.query(
      'UPDATE agency_integration_events SET result = $3 WHERE link_id = $1::uuid AND event_id = $2',
      [linkId, eventId, result],
    );
  }

  /** Tests and support: one event's row, or null. */
  async find(linkId: string, eventId: string, client?: Db): Promise<{ event_type: string; result: IntegrationEventResult; received_at: Date } | null> {
    const { rows } = await (client ?? getPool()).query<{ event_type: string; result: IntegrationEventResult; received_at: Date }>(
      'SELECT event_type, result, received_at FROM agency_integration_events WHERE link_id = $1::uuid AND event_id = $2',
      [linkId, eventId],
    );
    return rows[0] ?? null;
  }
}

export const agencyIntegrationEventRepository = new AgencyIntegrationEventRepository();
