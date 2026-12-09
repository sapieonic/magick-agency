/**
 * The account's abandon clips: the recordings a campaign may play to a customer when it abandons
 * a call (no agent joined within the grace), and that the predictive `static_audio` no-agent action
 * plays (`docs/predictive.md` PD2, PR5, PR16). A clip is an active audio announcement of the
 * account (`announcements`, type `audio`, over an `audio_files` row); a campaign names one in
 * `AgencyCampaign.abandon_announcement_id`. The console's paths:
 *
 *  - `GET  /proxy/agency/abandon-clips`             `agency.campaigns.read` → {@link AgencyAbandonClipsResponse}
 *  - `POST /proxy/agency/abandon-clips`             `agency.campaigns.write`, `multipart/form-data` (`name`, then
 *    `file`) → 201 {@link AgencyAbandonClipResponse}; the file is checked as an inbound recording is
 *    ({@link AGENCY_ABANDON_CLIP_UPLOAD_LIMITS}: `inbound_clip_invalid` with its `upload_reason`, 413 for the size;
 *    `inbound_clip_storage_unavailable`), the name unique (`abandon_clip_name_taken`); audited
 *    `agency_abandon_clip.uploaded`
 *  - `GET  /proxy/agency/abandon-clips/:id/audio`   `agency.campaigns.read` → the clip's bytes, as stored (its audio
 *    type), for a preview; the account's own active clip (`announcement_not_found` otherwise);
 *    `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`
 *
 * All three are behind `agency_dialer_enabled` (`403 feature_disabled`), as the campaign routes are,
 * and need an account (`400 account_scope_required`). An agent reaches none of them. Ids only on the
 * wire: never a storage key.
 */

import type { AgencyAbandonClipErrorCode } from '../../errors';
import {
  AGENCY_INBOUND_CLIP_UPLOAD_LIMITS,
  type AgencyInboundClipInvalidReason,
} from './inbound';

export type { AgencyAbandonClipErrorCode } from '../../errors';
export { AGENCY_ABANDON_CLIP_ERROR_CODES, AGENCY_ABANDON_CLIP_ERROR_STATUS } from '../../errors';

/** One of the account's abandon clips, as a campaign's picker offers it. */
export interface AgencyAbandonClip {
  /** The announcement's id: what `abandon_announcement_id` takes. */
  id: string;
  name: string;
  /** The recording's length in seconds; null for a recording whose length was never read. */
  duration_seconds: number | null;
  /** When it was added (ISO-8601). */
  created_at: string;
}

/** `GET /abandon-clips`: the account's active abandon clips, newest first. */
export interface AgencyAbandonClipsResponse {
  /** Newest first; at most {@link AGENCY_ABANDON_CLIPS_MAX}. */
  clips: AgencyAbandonClip[];
  /** Clips can be uploaded here (the deployment has audio storage). False: `inbound_clip_storage_unavailable`. */
  upload_available: boolean;
}

/** How many clips `GET /abandon-clips` lists. */
export const AGENCY_ABANDON_CLIPS_MAX = 200;

/** `POST /abandon-clips` → 201. */
export interface AgencyAbandonClipResponse {
  clip: AgencyAbandonClip;
}

/**
 * What `POST /abandon-clips` takes: the inbound recording's limits, the same object (one decoder,
 * one size, one name length). An optional `name` field sent BEFORE the file, else the file's name
 * without its extension.
 */
export const AGENCY_ABANDON_CLIP_UPLOAD_LIMITS = AGENCY_INBOUND_CLIP_UPLOAD_LIMITS;

/** Why an upload was refused (`inbound_clip_invalid`'s `upload_reason`): the inbound recording's reasons. */
export type AgencyAbandonClipInvalidReason = AgencyInboundClipInvalidReason;

/** Every code an abandon clip route answers (statuses in `errors.ts` §3, §6, §13). */
export type AgencyAbandonClipRefusalCode =
  | AgencyAbandonClipErrorCode
  | 'announcement_not_found'
  | 'inbound_clip_invalid'
  | 'inbound_clip_storage_unavailable';

/** A refusal from an abandon clip route. */
export interface AgencyAbandonClipErrorResponse {
  /** The HTTP reason (`Bad Request`, `Conflict`, …). */
  error: string;
  code: AgencyAbandonClipRefusalCode;
  /** English fallback copy; the console words each code itself. */
  message: string;
  /** `inbound_clip_invalid`: why the upload was refused. */
  upload_reason?: AgencyAbandonClipInvalidReason;
}
