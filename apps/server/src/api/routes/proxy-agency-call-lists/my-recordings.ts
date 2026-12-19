/*
 * `GET /proxy/agency/my-recordings/:callType/:callId` — an AGENT plays a call's recording
 * (docs/decisions.md AV6, AV7). The only route that serves a recording below `agency.supervise`,
 * so every gate is here, judged in this order, and each answers on its own:
 *
 *  1. `agency.station.connect` (the agent's floor) and an account in scope (`X-Account-Id`);
 *     `:callType` one of `dialler`, `soft_phone`, `inbound` and `:callId` a UUID (else 404).
 *  2. The call is this tenant's and this account's (else 404 `call_not_found`, as unknown).
 *  3. It belongs to a campaign (a call with none has no policy to allow it: 403).
 *  4. The campaign's policy lets this agent play it (`mayPlayRecording`): `own`, they took the
 *     call; `all` ("All calls with this customer"), they took it or are staffed on the call's
 *     campaign now. Off, and a campaign that does not record its calls, allow nothing (403
 *     `recording_not_allowed`).
 *  5. The call asked for a recording (a soft-phone or inbound call's `recording_requested`; a
 *     dialler call's campaign records, checked in 4) (else 404 `no_recording`).
 *  6. The account allows recording (`allow_recording`; else 403 `capability_disabled`, as the
 *     supervisor's route answers).
 *  7. The media leg still exists (else 404 `call_purged` / `call_never_placed`), and holds a
 *     recording it asked for (a `recording_url`, and the leg's own `recording_requested` not
 *     false, as the proxy judges it, RC1; else 404 `no_recording`: a call never put through, or
 *     whose recording has not landed yet, has none).
 *  8. Its carrier's recordings can be streamed: a call on a carrier whose recordings are public
 *     files that the supervisor's route REDIRECTS to (CR12, `recordingRedirectsToCarrier`) is
 *     refused 404 `recording_unavailable`, since that redirect would hand the agent a lasting
 *     public link to the file (review fix 2026-12-18).
 *
 * Then one platform audit row (`agency_call.recording_played_by_agent`) and the bytes, streamed
 * through the authenticated proxy (`proxyCallRecording`): the carrier's URL never reaches an
 * agent and no signed link is minted (`webrtc-recordings.routes.ts`).
 *
 * A GET: the tenant-access write allow-list does not apply. Part of `proxy-agency-call-lists.routes.ts`.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { AGENCY_PRIOR_CALL_TYPES, type AgencyPriorCallType } from '@magick-agency/contracts/agency';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { agencyCampaignAgentRepository } from '@magick-agency/db/repositories/agency-campaign-agent.repository';
import { webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { createChildLogger } from '@magick-agency/observability';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { agencyAgentRecordingRepository, agencyCampaignRepository } from '../../../db/repositories/agency.repository.js';
import { mayPlayRecording, resolveAgentVisibility } from '../../../agency/visibility/policy.js';
import { DEFAULT_ALLOW_RECORDING } from '../../../settings/agency-account-settings.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { UUID_RE } from '../../../utils/uuid.js';
import { recordingRedirectsToCarrier } from '../../../utils/recording-url-resolver.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { sendRefusal } from '../helpers/refusal.js';

const log = createChildLogger({ component: 'proxy-agency-my-recordings' });

/** The refusals' words, for the console and the tests. */
export const MY_RECORDING_MESSAGES = {
  call_not_found: 'This call could not be found.',
  recording_not_allowed: 'Your supervisor has not allowed you to play this recording.',
  no_recording: 'This recording is not ready, or the call was not recorded.',
  capability_disabled: 'Recording is turned off for this account.',
  call_purged: 'This recording is no longer available.',
  call_never_placed: 'This call was not placed, so it has no recording.',
  recording_unavailable: 'This recording cannot be played here. Ask your supervisor.',
} as const;

type RefusalCode = keyof typeof MY_RECORDING_MESSAGES;

function refuse(reply: FastifyReply, status: 403 | 404, code: RefusalCode): FastifyReply {
  return sendRefusal(reply, status, code, MY_RECORDING_MESSAGES[code]);
}

const isCallType = (value: string): value is AgencyPriorCallType => (AGENCY_PRIOR_CALL_TYPES as readonly string[]).includes(value);

export async function registerMyRecordingRoute(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { callType: string; callId: string } }>(
    '/my-recordings/:callType/:callId',
    { preHandler: requirePermission('agency.station.connect') },
    async (request, reply) => {
      const tenantId = request.tenantId!;
      const userId = request.user!.id;
      const accountId = accountOrRefuse(request.accountId, reply);
      if (!accountId) return reply;
      const { callType, callId } = request.params;
      if (!isCallType(callType) || !UUID_RE.test(callId)) return refuse(reply, 404, 'call_not_found');

      // 2. The call, this tenant's and this account's.
      const call = await agencyAgentRecordingRepository.findCall(callType, callId.toLowerCase(), tenantId, accountId);
      if (!call) return refuse(reply, 404, 'call_not_found');
      // 3. Its campaign, whose policy decides.
      const campaign = call.campaign_id ? await agencyCampaignRepository.findById(call.campaign_id) : null;
      if (!campaign || campaign.tenant_id !== tenantId) return refuse(reply, 403, 'recording_not_allowed');
      // 4. The policy, for this agent.
      const policy = resolveAgentVisibility(campaign);
      const byMe = call.agent_user_id !== null && call.agent_user_id === userId;
      const staffed = policy.recordings === 'all' && !byMe
        ? await agencyCampaignAgentRepository.isActiveOnCampaign(tenantId, campaign.id, userId)
        : false;
      if (!mayPlayRecording(policy, { byMe, staffed })) return refuse(reply, 403, 'recording_not_allowed');
      // 5. The call asked for a recording (a dialler call's is its campaign's `record_calls`, in 4).
      if (call.recording_requested === false) return refuse(reply, 404, 'no_recording');
      // 6. The account allows recording. A failed read is a refusal (fail closed).
      const settings = await accountSettingsRepository.findByTenantAndAccount(tenantId, accountId).catch((err: unknown) => {
        log.error({ err, tenantId, accountId }, 'my-recordings: the account settings read failed; refusing');
        return undefined;
      });
      if (settings === undefined || (settings?.allow_recording ?? DEFAULT_ALLOW_RECORDING) !== true) {
        return refuse(reply, 403, 'capability_disabled');
      }
      // 7. The media leg.
      const media = call.webrtc_call_id
        ? await webrtcCallRepository.findByIdScoped(call.webrtc_call_id, tenantId, accountId, 'agency')
        : null;
      if (!media) return refuse(reply, 404, call.webrtc_call_id ? 'call_purged' : 'call_never_placed');
      // 7b. The leg holds no recording (a dial that rang out, was busy, or was never put through):
      // said as `no_recording`, not the proxy's codeless 404 (review fix 2026-12-19).
      // The leg's own flag too, as the proxy judges it (RC1): a leg that did not ask for a
      // recording has none, whatever its row holds. Refused here, before the audit row.
      if (!media.recording_url || media.recording_requested === false) return refuse(reply, 404, 'no_recording');
      // 8. Streamed only: never a redirect to the carrier's public file (CR12).
      if (recordingRedirectsToCarrier(media.provider, media.telephony_credential_id)) {
        return refuse(reply, 404, 'recording_unavailable');
      }

      platformAuditLogger.log({
        tenant_id: tenantId,
        account_id: accountId,
        campaign_id: campaign.id,
        ...requestAuditActor(request),
        action: 'agency_call.recording_played_by_agent',
        resource_type: 'agency_call',
        resource_id: media.id,
        details: { call_type: callType, call_id: callId.toLowerCase(), recordings: policy.recordings, own_call: byMe },
      });

      // Dynamic imports, as the other recording routes: keep the config-loading modules out of
      // this module's import graph. The call row's carrier decides the hosts and any credential.
      const { proxyCallRecording } = await import('../../../utils/recording-proxy.js');
      const { getRecordingAccessResolver } = await import('../../../telephony/recording-access.js');
      return proxyCallRecording(media, request, reply, await getRecordingAccessResolver());
    },
  );
}
