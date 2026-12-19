import { API_BASE } from '../config';
import { fetchAudioBlobUrl, type BlobAudio } from './blobAudio';

/** A call's type, as the agent's recording route names it (`AgencyPriorCallType`). */
export type MyRecordingCallType = 'dialler' | 'soft_phone' | 'inbound';

/** What the player says when the recording cannot be played. */
export const MY_RECORDING_COPY = {
  notAllowed: 'Your supervisor has not allowed you to play this recording.',
  recordingOff: 'Recording is turned off for this account.',
  gone: 'This recording is no longer available.',
  notRecorded: 'This recording is not ready, or the call was not recorded.',
  neverPlaced: 'This call was not placed, so it has no recording.',
  cannotPlayHere: 'This recording cannot be played here. Ask your supervisor.',
  failed: 'The recording could not be loaded. Try again.',
} as const;

/** The route's refusal codes, each in its own words. */
const MY_RECORDING_REFUSAL_COPY: Readonly<Record<string, string>> = {
  recording_not_allowed: MY_RECORDING_COPY.notAllowed,
  call_purged: MY_RECORDING_COPY.gone,
  call_not_found: MY_RECORDING_COPY.gone,
  capability_disabled: MY_RECORDING_COPY.recordingOff,
  no_recording: MY_RECORDING_COPY.notRecorded,
  call_never_placed: MY_RECORDING_COPY.neverPlaced,
  recording_unavailable: MY_RECORDING_COPY.cannotPlayHere,
};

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
export function fetchMyRecording(
  callType: MyRecordingCallType,
  callId: string,
  tenantId: string,
  accountId: string | undefined,
): Promise<BlobAudio> {
  return fetchAudioBlobUrl(myRecordingPath(callType, callId), tenantId, accountId, {
    // A 404 with no code of ours is the recording proxy's "no recording for this call" (an older
    // server, before the route said `no_recording` itself): "not recorded". A purged one says so by its code.
    gone: MY_RECORDING_COPY.notRecorded,
    failed: MY_RECORDING_COPY.failed,
    byCode: MY_RECORDING_REFUSAL_COPY,
  });
}
