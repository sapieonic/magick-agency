// Which trunk a call goes out on, read from the database at the dial (docs/gossip.md GS4). Asked by
// our call id alone, so whatever the caller passed or a cache said, the tenant and the caller ID
// are the call row's own, and one tenant's call cannot leave on another's trunk.
import { getPool } from '@magick-agency/db';
import { digitsMatchSql, digitsSql } from '@magick-agency/db/repositories/phone-digits';
import { GOSSIP_PROVIDER } from './gossip-edge.js';

export interface GossipDialTrunk {
  /** `gossip_trunks.id`, which is also the trunk's id at the edge. */
  trunkId: string;
  /** The call's caller ID, digits only. */
  callerIdDigits: string;
}

/**
 * The trunk of `callId`'s caller ID: an active number on this carrier's service account, assigned
 * to the call's tenant, on an enabled trunk that is shared or that tenant's own. Null when there
 * is none: the call may not be placed. Read from the primary; throws when it cannot be read.
 */
export async function findGossipDialTrunk(callId: string): Promise<GossipDialTrunk | null> {
  const { rows } = await getPool().query<{ trunk_id: string; caller_id: string }>(
    `SELECT t.id AS trunk_id, ${digitsSql('c.caller_id')} AS caller_id
       FROM agency_calls c
       JOIN phone_numbers pn ON ${digitsMatchSql('pn.phone_number', 'c.caller_id')}
       JOIN telephony_providers tp ON tp.id = pn.provider_id AND tp.name = $2
       JOIN tenant_phone_assignments tpa ON tpa.phone_number_id = pn.id AND tpa.tenant_id = c.tenant_id
       JOIN gossip_trunks t ON t.id = pn.gossip_trunk_id
      WHERE c.id = $1::uuid
        AND c.provider = $2
        AND c.telephony_credential_id IS NULL
        AND pn.status = 'active'
        AND pn.telephony_credential_id IS NULL
        AND t.enabled
        AND (t.tenant_id IS NULL OR t.tenant_id = c.tenant_id)
      ORDER BY pn.created_at, pn.id
      LIMIT 1`,
    [callId, GOSSIP_PROVIDER],
  );
  const row = rows[0];
  return row ? { trunkId: row.trunk_id, callerIdDigits: row.caller_id } : null;
}
