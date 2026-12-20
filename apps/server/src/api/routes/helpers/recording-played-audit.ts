/*
 * The platform audit row for a supervisor or admin hearing a call's recording
 * (docs/security.md SEC83): `agency_call.recording_played`, written by each authenticated
 * route that serves a recording's bytes other than the agent's own (`my-recordings.ts` writes
 * `agency_call.recording_played_by_agent`). One row per request for the bytes, as the agent's:
 * the console fetches a recording once to play or save it, and a seek's range request is a
 * request too. Ids only: who (the actor), which call (the spine's id, and its campaign when it
 * has one), which kind of call and whether only part of it was sent (a 206); never a number, a
 * name or audio.
 */
import type { FastifyRequest } from 'fastify';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';

/** Which recording route served it, by the kind of call. */
export type PlayedRecordingKind =
  | { callType: 'dialler'; attemptId: string; campaignId: string }
  | { callType: 'inbound'; inboundCallId: string; campaignId: string }
  | { callType: 'soft_phone'; manualCallId: string };

/** Write the row once the bytes are going out (a 200 or 206); a refusal writes nothing. */
export function auditRecordingPlayed(request: FastifyRequest, status: number, kind: PlayedRecordingKind): void {
  if (status !== 200 && status !== 206) return;
  const resource = kind.callType === 'dialler'
    ? { resource_type: 'agency_attempt' as const, resource_id: kind.attemptId.toLowerCase(), campaign_id: kind.campaignId.toLowerCase() }
    : kind.callType === 'inbound'
      ? { resource_type: 'agency_inbound_call' as const, resource_id: kind.inboundCallId.toLowerCase(), campaign_id: kind.campaignId.toLowerCase() }
      : { resource_type: 'agency_manual_call' as const, resource_id: kind.manualCallId.toLowerCase() };
  platformAuditLogger.log({
    tenant_id: request.tenantId!,
    ...(request.accountId ? { account_id: request.accountId } : {}),
    ...requestAuditActor(request),
    action: 'agency_call.recording_played',
    ...resource,
    details: { call_type: kind.callType, partial: status === 206 },
  });
}
