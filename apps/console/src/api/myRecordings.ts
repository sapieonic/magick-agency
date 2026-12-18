import { API_BASE } from '../config';
import { signalTenantAccess } from './client';
import { buildAuthHeaders } from './authHeaders';
import { captureApiError } from './error-analytics';
import type { BlobAudio } from './blobAudio';

/** A call's type, as the agent's recording route names it (`AgencyPriorCallType`). */
export type MyRecordingCallType = 'dialler' | 'soft_phone' | 'inbound';

/** What the player says when the recording cannot be played. */
export const MY_RECORDING_COPY = {
  notAllowed: 'Your supervisor has not allowed you to play this recording.',
  recordingOff: 'Recording is turned off for this account.',
  gone: 'This recording is no longer available.',
  notRecorded: 'This call was not recorded.',
  neverPlaced: 'This call was not placed, so it has no recording.',
  cannotPlayHere: 'This recording cannot be played here. Ask your supervisor.',
  failed: 'The recording could not be loaded. Try again.',
} as const;

/** The path of a call's recording for its agent. */
export function myRecordingPath(callType: MyRecordingCallType, callId: string): string {
  return `${API_BASE}/proxy/agency/my-recordings/${callType}/${encodeURIComponent(callId)}`;
}

/**
 * A call's recording, as an agent may play it (What agents can see, AV6):
 *
 *   GET /proxy/agency/my-recordings/:callType/:callId → audio bytes
 *
 * The server judges every time: the campaign's "Play recordings" setting, whether this agent took
 * the call or is on its campaign, whether the call was recorded and whether the account allows
 * recording. The answer is a blob URL the caller revokes when done, or the words that say why it
 * cannot play. Never throws.
 */
export async function fetchMyRecording(
  callType: MyRecordingCallType,
  callId: string,
  tenantId: string,
  accountId: string | undefined,
): Promise<BlobAudio> {
  const url = myRecordingPath(callType, callId);
  try {
    const headers = await buildAuthHeaders(tenantId, accountId);
    const res = await fetch(url, { headers });
    signalTenantAccess(res, tenantId);
    if (!res.ok) {
      captureApiError(url, res);
      let code: unknown;
      try {
        code = ((await res.json()) as { code?: unknown } | null)?.code;
      } catch {
        code = undefined;
      }
      if (code === 'recording_not_allowed') return { status: 'unavailable', message: MY_RECORDING_COPY.notAllowed };
      if (code === 'capability_disabled') return { status: 'unavailable', message: MY_RECORDING_COPY.recordingOff };
      if (code === 'no_recording') return { status: 'unavailable', message: MY_RECORDING_COPY.notRecorded };
      if (code === 'call_never_placed') return { status: 'unavailable', message: MY_RECORDING_COPY.neverPlaced };
      if (code === 'recording_unavailable') return { status: 'unavailable', message: MY_RECORDING_COPY.cannotPlayHere };
      return { status: 'unavailable', message: res.status === 404 ? MY_RECORDING_COPY.gone : MY_RECORDING_COPY.failed };
    }
    const blob = await res.blob();
    return { status: 'ready', url: URL.createObjectURL(blob) };
  } catch {
    return { status: 'unavailable', message: MY_RECORDING_COPY.failed };
  }
}
