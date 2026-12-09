/*
 * The account's abandon clips, internal handlers (`docs/predictive.md` PR5, PR16), on the
 * internal handler instance under `/api/v1/agency-campaigns` (decision B16). Part of
 * `agency-campaigns.routes.ts`; the public routes are `../proxy-agency-campaigns/abandon-clips.ts`.
 *
 * A clip is an active audio announcement of the account over one of its audio files: what a
 * campaign's `abandon_announcement_id` names, checked by `abandonAnnouncementRejected` (`./guards.ts`)
 * on the create and the PATCH and resolved at dial time by `agency/abandon-clip.ts`.
 *
 *  - `GET /abandon-clips`: the account's clips, newest first, and whether this deployment can
 *    store an upload (`upload_available`).
 *  - `POST /abandon-clips`: record a recording the public layer has already checked, decoded and
 *    stored (the bytes never travel through `callCore`, which buffers JSON). The key must be one
 *    the public layer mints for THIS tenant and account (`isInboundRecordingKey`, the inbound
 *    recordings' prefix: one store of the account's recordings), so a request can never record
 *    another account's object as its own. The file row and the announcement are written in one
 *    transaction; a name taken is `abandon_clip_name_taken` (409), nothing written.
 *  - `GET /abandon-clips/:id/audio`: where one of the account's active clips is stored, for the
 *    public layer to stream (tenant AND account scoped: another account's id, an inactive or
 *    unknown one is `announcement_not_found`, the code the campaign PATCH answers for it).
 *
 * Behind `agency_dialer_enabled` (`gate`), as every campaign route that is not Stop or Pause.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  AGENCY_ABANDON_CLIPS_MAX,
  AGENCY_ABANDON_CLIP_ERROR_STATUS,
  AGENCY_ABANDON_CLIP_UPLOAD_LIMITS as LIMITS,
  type AgencyAbandonClipResponse,
  type AgencyAbandonClipsResponse,
} from '@magick-agency/contracts/api/agency/abandon-clips';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { getAccountId, getTenantId } from '../../middleware/auth.middleware.js';
import { agencyAbandonClipRepository } from '../../../db/repositories/agency.repository.js';
import { isInboundRecordingKey } from '../../../agency/inbound/inbound-recordings.js';
import { isStorageConfigured } from '../../../storage/s3.js';
import { UUID_RE } from '../../../utils/uuid.js';
import { sendRefusal } from '../helpers/refusal.js';
import { gate } from './guards.js';

/** Where a clip's bytes are, for the public layer's preview stream. */
export interface AbandonClipAudioLocation {
  clip_id: string;
  s3_key: string;
  content_type: string;
}

/** The 404 an unknown, inactive or other account's clip gets: the campaign guard's code and words. */
export function sendClipNotFound(reply: FastifyReply): FastifyReply {
  return sendRefusal(reply, 404, 'announcement_not_found', 'No abandon clip of this account has that id.');
}

/** What the public layer sends once the object is stored. */
const recordBody = z.object({
  name: z.string().trim().min(1).max(LIMITS.name_max),
  slug: z.string().min(1).max(255),
  original_filename: z.string().min(1).max(500),
  content_type: z.enum(['audio/wav', 'audio/mpeg', 'audio/ogg']),
  size_bytes: z.number().int().min(1).max(LIMITS.max_bytes),
  s3_key: z.string().min(1).max(1000),
  duration_seconds: z.number().positive().max(LIMITS.max_seconds),
  pcm_audio_hash: z.string().regex(/^[0-9a-f]{40}$/),
  pcm_sample_rate: z.number().int().positive(),
}).strict();

/** Registered by `agencyCampaignRoutes` on its own instance, after its `authMiddleware`. */
export async function registerAbandonClipRoutes(app: FastifyInstance): Promise<void> {
  // ── GET /abandon-clips — the account's clips ──────────────────────────────
  app.get('/abandon-clips', async (request, reply) => {
    if (!(await gate(request, reply))) return reply;
    const clips = await agencyAbandonClipRepository.listForAccount(getTenantId(request), getAccountId(request), AGENCY_ABANDON_CLIPS_MAX);
    const body: AgencyAbandonClipsResponse = { clips, upload_available: isStorageConfigured() };
    return reply.send(body);
  });

  // ── POST /abandon-clips — record a stored recording as a clip ─────────────
  app.post('/abandon-clips', async (request, reply) => {
    if (!(await gate(request, reply))) return reply;
    const tenantId = getTenantId(request);
    const accountId = getAccountId(request);
    const parsed = recordBody.safeParse(request.body);
    if (!parsed.success || !isInboundRecordingKey(parsed.data.s3_key, tenantId, accountId)) {
      // A contract violation between the two layers, never a user's mistake: the public layer
      // validated the file and minted the key.
      return sendRefusal(reply, 400, 'invalid_recording', 'The recording to record is invalid.');
    }
    const b = parsed.data;
    const out = await withTransaction(async (client, tx) => {
      const created = await agencyAbandonClipRepository.create(client, { tenant_id: tenantId, account_id: accountId, ...b });
      // The failed insert aborted the transaction: end it here, nothing it wrote stands.
      if (created.result === 'name_taken') await tx.rollback();
      return created;
    }, { pool: getPool() });
    if (out.result === 'name_taken') {
      return sendRefusal(
        reply, AGENCY_ABANDON_CLIP_ERROR_STATUS.abandon_clip_name_taken, 'abandon_clip_name_taken',
        'Another abandon clip or recording in this account already has that name.',
      );
    }
    const body: AgencyAbandonClipResponse = { clip: out.clip };
    return reply.code(201).send(body);
  });

  // ── GET /abandon-clips/:id/audio — where a clip is stored, for its preview ─
  app.get<{ Params: { id: string } }>('/abandon-clips/:id/audio', async (request, reply) => {
    if (!(await gate(request, reply))) return reply;
    const id = request.params.id;
    if (!UUID_RE.test(id)) return sendClipNotFound(reply);
    const row = await agencyAbandonClipRepository.findAudio(getTenantId(request), getAccountId(request), id.toLowerCase());
    if (!row) return sendClipNotFound(reply);
    const where: AbandonClipAudioLocation = { clip_id: row.clip_id, s3_key: row.s3_key, content_type: row.content_type };
    return reply.send(where);
  });
}
