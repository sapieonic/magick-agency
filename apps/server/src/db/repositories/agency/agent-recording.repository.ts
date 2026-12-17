/**
 * What agents can see AV6: the one read the agent's recording route judges a call by. A call of
 * one of three types, scoped to the tenant and account in the statement itself (another account's
 * id is a miss): its campaign, who took it, whether it asked for a recording, and its media leg.
 */
import { getPool } from '@magick-agency/db';
import type { AgencyPriorCallType } from '@magick-agency/contracts/agency';

/** A call as the agent's recording route judges it. */
export interface AgentRecordingCall {
  /** The campaign the call belongs to (an inbound call's filing); null: none. */
  campaign_id: string | null;
  /** The agent who took it (the attempt's session's agent, the soft phone's caller, who answered). */
  agent_user_id: string | null;
  /**
   * Whether the call asked for a recording: a soft-phone or inbound call's `recording_requested`;
   * null for a dialler attempt, which keeps no flag of its own (its campaign's `record_calls` is
   * the route's answer, as customer history reads it).
   */
  recording_requested: boolean | null;
  /** The media leg (`agency_calls.id`); null when none was placed. */
  webrtc_call_id: string | null;
}

const SQL: Record<AgencyPriorCallType, string> = {
  dialler: `
    SELECT a.campaign_id, s.agent_user_id, NULL::boolean AS recording_requested, a.webrtc_call_id
      FROM agency_call_attempts a
      LEFT JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
     WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid AND a.account_id = $3::uuid`,
  soft_phone: `
    SELECT m.campaign_id, m.agent_user_id, m.recording_requested, m.webrtc_call_id
      FROM agency_manual_calls m
     WHERE m.id = $1::uuid AND m.tenant_id = $2::uuid AND m.account_id = $3::uuid`,
  inbound: `
    SELECT i.campaign_id, i.answered_by_user_id AS agent_user_id, i.recording_requested, i.webrtc_call_id
      FROM agency_inbound_calls i
     WHERE i.id = $1::uuid AND i.tenant_id = $2::uuid AND i.account_id = $3::uuid`,
};

export class AgencyAgentRecordingRepository {
  /** The call, or null (none, another tenant's or account's). The caller validates `id` as a UUID first. */
  async findCall(type: AgencyPriorCallType, id: string, tenantId: string, accountId: string): Promise<AgentRecordingCall | null> {
    const { rows } = await getPool().query<AgentRecordingCall>(SQL[type], [id, tenantId, accountId]);
    return rows[0] ?? null;
  }
}

export const agencyAgentRecordingRepository = new AgencyAgentRecordingRepository();
