import { API_BASE } from '../config';
import { ApiError, apiFetch } from './client';
import { buildAuthHeaders } from './authHeaders';
import { captureApiError } from './error-analytics';
import { fetchAudioBlobUrl, type BlobAudio } from './blobAudio';
import { NETWORK_ERROR_MESSAGE } from './errorFamily';
import { errorCode, errorStatus } from '../utils/agencyErrors';
import {
  AGENCY_ABANDON_CLIP_UPLOAD_LIMITS,
  type AgencyAbandonClip,
  type AgencyAbandonClipInvalidReason,
  type AgencyAbandonClipRefusalCode,
  type AgencyAbandonClipResponse,
  type AgencyAbandonClipsResponse,
} from '@magick-agency/contracts/api/agency/abandon-clips';

/**
 * The account's abandon clips (`docs/predictive.md` PR16): the recordings a campaign may name in
 * `abandon_announcement_id`, played to a customer when the campaign abandons their call and by the
 * predictive `static_audio` action.
 *
 *   GET  /proxy/agency/abandon-clips              → { clips, upload_available }   (viewer and up)
 *   POST /proxy/agency/abandon-clips              multipart (`name`, then `file`) → 201 { clip } (account admin)
 *   GET  /proxy/agency/abandon-clips/:id/audio    → the clip's bytes, for a preview (viewer and up)
 *
 * The list throws (`ApiError`), as a read does; the upload resolves to a result, never a throw: a
 * refusal is something the supervisor acts on (another file, another name), and it comes with the
 * words to show (AS15: the server's `message` is fallback copy, never shown for a code we know).
 */

const CLIPS = `${API_BASE}/proxy/agency/abandon-clips`;

/** The limits a file is checked against before it is sent (the server checks them again). */
export const ABANDON_CLIP_LIMITS = AGENCY_ABANDON_CLIP_UPLOAD_LIMITS;

/** The file input's `accept`: the types a clip may be. */
export const ABANDON_CLIP_ACCEPT = AGENCY_ABANDON_CLIP_UPLOAD_LIMITS.extensions.join(',');

const MAX_MB = AGENCY_ABANDON_CLIP_UPLOAD_LIMITS.max_bytes / (1024 * 1024);

/** Why an upload was refused, in the console's words. */
export const ABANDON_CLIP_UPLOAD_REFUSAL_COPY: Readonly<Record<AgencyAbandonClipInvalidReason, string>> = {
  no_file: 'Choose a file to upload.',
  unsupported_type: 'Upload a WAV, MP3 or OGG file.',
  too_large: `This file is too large. A clip can be up to ${MAX_MB} MB.`,
  too_long: `This recording is too long. A clip can be up to ${AGENCY_ABANDON_CLIP_UPLOAD_LIMITS.max_seconds / 60} minutes.`,
  empty: 'This file has no audio in it, or it’s too short to be a clip.',
  undecodable: 'This file couldn’t be read as audio. It may be damaged, or not the type its name says.',
  name_invalid: `Give the clip a name of up to ${AGENCY_ABANDON_CLIP_UPLOAD_LIMITS.name_max} characters.`,
};

/** Each refusal code's words, where the code alone says it. */
export const ABANDON_CLIP_REFUSAL_COPY: Readonly<Record<AgencyAbandonClipRefusalCode, string>> = {
  abandon_clip_name_taken: 'Another clip or recording in this account already has that name. Choose another name.',
  announcement_not_found: 'This clip no longer exists. Choose another.',
  inbound_clip_invalid: 'This file can’t be used as a clip.',
  inbound_clip_storage_unavailable: 'Clips can’t be uploaded here yet: this service has no audio storage set up. Contact support.',
};

const CODES: ReadonlySet<string> = new Set(Object.keys(ABANDON_CLIP_REFUSAL_COPY));
const UPLOAD_REASONS: ReadonlySet<string> = new Set(Object.keys(ABANDON_CLIP_UPLOAD_REFUSAL_COPY));

/** An upload refused: what the server said, and the words to show for it. */
export interface AbandonClipRefusal {
  /** A contract code, `feature_disabled` (the dialler is off for the account), or `unknown`. */
  code: AgencyAbandonClipRefusalCode | 'feature_disabled' | 'unknown';
  /** The HTTP status; null when there was no answer at all. */
  status: number | null;
  /** `inbound_clip_invalid`: why the file was refused (a bare 413 reads as `too_large`). */
  uploadReason: AgencyAbandonClipInvalidReason | null;
  /** The words to show. */
  message: string;
}

export type AbandonClipResult<T> = { ok: true; value: T } | { ok: false; refusal: AbandonClipRefusal };

/** Read what an upload threw into an {@link AbandonClipRefusal}. */
export function abandonClipRefusal(err: unknown): AbandonClipRefusal {
  const status = errorStatus(err);
  if (status === null) {
    return { code: 'unknown', status: null, uploadReason: null, message: NETWORK_ERROR_MESSAGE };
  }
  const raw = (err as { details?: unknown }).details;
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const code = errorCode(err);
  const reason = body['upload_reason'];
  // The 413 the size limit itself may answer (Fastify's, or nginx's page) carries no code of ours.
  const uploadReason: AgencyAbandonClipInvalidReason | null = typeof reason === 'string' && UPLOAD_REASONS.has(reason)
    ? (reason as AgencyAbandonClipInvalidReason)
    : status === 413 ? 'too_large' : null;
  if (uploadReason) {
    return { code: 'inbound_clip_invalid', status, uploadReason, message: ABANDON_CLIP_UPLOAD_REFUSAL_COPY[uploadReason] };
  }
  if (code !== null && CODES.has(code)) {
    const known = code as AgencyAbandonClipRefusalCode;
    return { code: known, status, uploadReason: null, message: ABANDON_CLIP_REFUSAL_COPY[known] };
  }
  if (code === 'feature_disabled') {
    return { code, status, uploadReason: null, message: 'The dialler isn’t turned on for this account.' };
  }
  if (status === 403) {
    return { code: 'unknown', status, uploadReason: null, message: 'You don’t have permission to add clips. Ask an account admin.' };
  }
  const fallback = err instanceof Error && err.message ? err.message : 'The clip couldn’t be uploaded. Try again in a moment.';
  return { code: 'unknown', status, uploadReason: null, message: fallback };
}

/** The account's active abandon clips, newest first, and whether a clip can be uploaded here. Throws `ApiError`. */
export async function listAbandonClips(tenantId?: string, accountId?: string): Promise<AgencyAbandonClipsResponse> {
  return apiFetch<AgencyAbandonClipsResponse>(CLIPS, {}, tenantId, accountId);
}

/**
 * Upload one clip. Multipart, so it uses `fetch` with the shared auth headers (`apiFetch` would set
 * a JSON content type and break the boundary). The name goes before the file: the server reads the
 * fields that precede it; with no name the server names the clip from the file.
 */
export async function uploadAbandonClip(
  file: File,
  name: string,
  tenantId?: string,
  accountId?: string,
): Promise<AbandonClipResult<AgencyAbandonClip>> {
  // Said before the bytes are sent: the server would refuse it anyway, after the whole upload.
  if (file.size > AGENCY_ABANDON_CLIP_UPLOAD_LIMITS.max_bytes) {
    return {
      ok: false,
      refusal: { code: 'inbound_clip_invalid', status: null, uploadReason: 'too_large', message: ABANDON_CLIP_UPLOAD_REFUSAL_COPY.too_large },
    };
  }
  const form = new FormData();
  if (name.trim()) form.append('name', name.trim());
  form.append('file', file);
  try {
    const headers = await buildAuthHeaders(tenantId, accountId);
    const res = await fetch(CLIPS, { method: 'POST', headers, body: form });
    if (!res.ok) {
      let details: unknown;
      try {
        details = await res.json();
      } catch {
        details = undefined;
      }
      captureApiError(CLIPS, res);
      throw new ApiError(res.status, details, res.headers.get('x-request-id') ?? undefined);
    }
    const body = (await res.json()) as AgencyAbandonClipResponse;
    return { ok: true, value: body.clip };
  } catch (err) {
    return { ok: false, refusal: abandonClipRefusal(err) };
  }
}

// ─── Preview ────────────────────────────────────────────────────────────────

export const ABANDON_CLIP_GONE_COPY = 'This clip no longer exists. Someone may have removed it.';
export const ABANDON_CLIP_FAILED_COPY = 'We couldn’t load the clip. Try again in a moment.';

/** The preview's path: always our own API, the id encoded. */
export function abandonClipAudioUrl(clipId: string): string {
  return `${CLIPS}/${encodeURIComponent(clipId)}/audio`;
}

/**
 * A clip as a blob URL for an `<audio>` element: the route needs the console's bearer token, which
 * an `<audio src>` cannot send. The caller revokes the URL when it is done with it. Never throws.
 */
export async function fetchAbandonClipBlobUrl(clipId: string, tenantId: string, accountId?: string): Promise<BlobAudio> {
  return fetchAudioBlobUrl(abandonClipAudioUrl(clipId), tenantId, accountId, {
    gone: ABANDON_CLIP_GONE_COPY, failed: ABANDON_CLIP_FAILED_COPY,
  });
}
