/*
 * The account's abandon clips (`docs/predictive.md` PR5, PR16; the wire is
 * `packages/contracts/src/api/agency/abandon-clips.ts`): the recordings a campaign may name in
 * `abandon_announcement_id`, played to a customer whose call the campaign abandons and by the
 * predictive `static_audio` no-agent action. Part of `proxy-agency-campaigns.routes.ts`; the
 * internal handlers are `../agency-campaigns/abandon-clips.ts`.
 *
 * ── Who ──────────────────────────────────────────────────────────────────────────
 * The list and the preview are `agency.campaigns.read` (viewer), as `GET /campaigns/:id` is: whoever
 * may read a campaign's settings may see the name of the clip it plays and hear it. The upload is
 * `agency.campaigns.write` (account admin), as the create and the PATCH that name a clip are. An
 * agent (below viewer) reaches none of them. Behind `agency_dialer_enabled` (the internal handler's
 * `gate`, `403 feature_disabled`; the upload checks it here too, before its body is read, so a
 * flag-off account has nothing decoded or stored), not behind the inbound flag. One account's work: no
 * `X-Account-Id` is `400 account_scope_required`, before anything is read or stored.
 *
 * ── Upload: the inbound recording's pipeline ──────────────────────────────────────
 * As `POST /inbound/clips` (`../proxy-agency-inbound/clips.ts`), in order: multipart in a sub-plugin
 * for this one route, the size limit the contract's (`AGENCY_ABANDON_CLIP_UPLOAD_LIMITS`, the
 * inbound one: over it 413 `inbound_clip_invalid`, `too_large`); the deployment has audio storage
 * (else 503 `inbound_clip_storage_unavailable`, before the body is read); the file read and decoded
 * whole (`prepareInboundRecording`; refused 400 `inbound_clip_invalid` with its `upload_reason`);
 * the object stored under a fresh key of this tenant and account (the inbound recordings' prefix:
 * the account has one store of recordings, which the inbound route editor lists too); the internal
 * handler records the file row and the announcement together. A record that cannot be written (the
 * name taken: 409 `abandon_clip_name_taken`; a fault) deletes the object again, best-effort.
 * Audited `agency_abandon_clip.uploaded` (the announcement's id, size and length).
 *
 * ── Preview ──────────────────────────────────────────────────────────────────────
 * `GET /abandon-clips/:id/audio`: the clip's bytes from the bucket, the inbound preview's headers
 * (`../helpers/audio-preview.ts`: never cached, never sniffed), no automatic HEAD, the whole file.
 * Another account's id, an inactive, unknown or malformed one, or an object gone from the bucket:
 * 404 `announcement_not_found`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AGENCY_ABANDON_CLIP_UPLOAD_LIMITS as LIMITS, type AgencyAbandonClipResponse } from '@magick-agency/contracts/api/agency/abandon-clips';
import { createChildLogger } from '@magick-agency/observability';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { deleteFile, getFileStream, isS3NotFound, isStorageConfigured, uploadFile } from '../../../storage/s3.js';
import { UUID_RE } from '../../../utils/uuid.js';
import {
  inboundRecordingKey,
  inboundRecordingRefusalMessage,
  inboundRecordingSlug,
  prepareInboundRecording,
} from '../../../agency/inbound/inbound-recordings.js';
import { callCore } from '../../core-dispatch.js';
import { sendRefusal } from '../helpers/refusal.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { dialerEnabled } from '../helpers/dialer-gate.js';
import { audioPreviewHeaders } from '../helpers/audio-preview.js';
import { inboundRefusalBody } from '../agency/inbound-answer.js';
import { sendClipNotFound, type AbandonClipAudioLocation } from '../agency-campaigns/abandon-clips.js';

const log = createChildLogger({ component: 'proxy-agency-abandon-clips' });

const ACCOUNT_MESSAGE = 'Abandon clips are one account’s. Send X-Account-Id.';

/** Remove an object nothing names any more; a failure is logged, never thrown. */
async function discardObject(key: string, why: string): Promise<void> {
  await deleteFile(key).catch((err: unknown) => log.warn({ err, key, why }, 'Could not delete an abandon clip object'));
}

function isClipAnswer(body: unknown): body is AgencyAbandonClipResponse {
  const clip = (body as { clip?: { id?: unknown } } | null)?.clip;
  return !!clip && typeof clip.id === 'string';
}

/** Registered by `proxyAgencyCampaignsRoutes` on its own instance, after its hooks. */
export async function registerAbandonClipRoutes(app: FastifyInstance): Promise<void> {

  /** GET /proxy/agency/abandon-clips — `{ clips, upload_available }`. */
  app.get('/abandon-clips', { preHandler: requirePermission('agency.campaigns.read') }, async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply, ACCOUNT_MESSAGE);
    if (!accountId) return reply;
    const result = await callCore({ method: 'GET', path: '/agency-campaigns/abandon-clips', tenantId: request.tenantId!, accountId });
    return reply.code(result.status).send(result.body);
  });

  await app.register(async function abandonClipUploadPlugin(sub) {
    // A child of the campaigns plugin: its session, tenant and path-param hooks apply already.
    await sub.register(import('@fastify/multipart'), {
      limits: { fileSize: LIMITS.max_bytes, files: 1, fields: 2, fieldSize: 1024 },
    });

    /** POST /proxy/agency/abandon-clips — 201 `{ clip }`. */
    sub.post('/abandon-clips', { preHandler: requirePermission('agency.campaigns.write') }, async (request, reply) => uploadClip(request, reply));
  });

  /** GET /proxy/agency/abandon-clips/:id/audio — one of the account's clips, for its preview. */
  app.get<{ Params: { id: string } }>('/abandon-clips/:id/audio', { preHandler: requirePermission('agency.campaigns.read'), exposeHeadRoute: false }, async (request, reply) => {
    if (!UUID_RE.test(request.params.id)) return sendClipNotFound(reply);
    const accountId = accountOrRefuse(request.accountId, reply, ACCOUNT_MESSAGE);
    if (!accountId) return reply;
    const result = await callCore({
      method: 'GET', path: `/agency-campaigns/abandon-clips/${request.params.id}/audio`, tenantId: request.tenantId!, accountId,
    });
    if (result.status !== 200) return reply.code(result.status).send(result.body);
    const where = result.body as Partial<AbandonClipAudioLocation> | null;
    if (!where || typeof where.s3_key !== 'string' || typeof where.content_type !== 'string') {
      log.error({ route: 'GET /abandon-clips/:id/audio' }, 'abandon clips: the internal handler answered without the clip’s location');
      return sendRefusal(reply, 502, 'core_response_unrecognised', 'The clip could not be read.');
    }
    if (!isStorageConfigured()) {
      log.error({ clipId: where.clip_id }, 'An abandon clip was asked for with no object storage configured');
      return reply.code(503).send({ error: 'Service Unavailable', message: 'Clips cannot be played right now.' });
    }
    let object: Awaited<ReturnType<typeof getFileStream>>;
    try {
      object = await getFileStream(where.s3_key);
    } catch (err) {
      if (isS3NotFound(err)) return sendClipNotFound(reply);
      log.error({ err, clipId: where.clip_id }, 'Could not read an abandon clip from storage');
      return reply.code(502).send({ error: 'Bad Gateway', message: 'The clip could not be read.' });
    }
    audioPreviewHeaders(reply, where.content_type, object.contentLength);
    return reply.send(object.body);
  });
}

async function uploadClip(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  // The object's key names the account: none, nothing is read or stored.
  const accountId = accountOrRefuse(request.accountId, reply, ACCOUNT_MESSAGE);
  if (!accountId) return reply;
  // The dialer flag before the body is read: an account without it has nothing decoded or stored
  // (the internal handler's `gate` would refuse only after both). The same 403 `feature_disabled`.
  if (!(await dialerEnabled(request, reply))) return reply;
  if (!isStorageConfigured()) {
    // A reviewed, fixed-shape 503 of ours: the error mask passes it, so the console reads its code.
    request.preserveReviewedUpstreamError = true;
    const { status, body } = inboundRefusalBody({ code: 'inbound_clip_storage_unavailable' });
    return reply.code(status).send(body);
  }
  const refuse = (reason: Parameters<typeof inboundRecordingRefusalMessage>[0]) => {
    const { status, body } = inboundRefusalBody({
      code: 'inbound_clip_invalid', upload_reason: reason, message: inboundRecordingRefusalMessage(reason),
    });
    return reply.code(status).send(body);
  };

  let file;
  let bytes: Buffer;
  try {
    file = await request.file();
    if (!file) return refuse('no_file');
    bytes = await file.toBuffer();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'FST_REQ_FILE_TOO_LARGE') return refuse('too_large');
    if (code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') return refuse('no_file');
    // A body cut off mid-part or over the parts limits: the caller's malformed upload, as the
    // inbound upload answers it. Anything with its own status keeps it.
    if (typeof (err as { statusCode?: unknown }).statusCode === 'number') throw err;
    log.warn({ err, tenantId: request.tenantId }, 'Abandon clip upload refused: malformed multipart body');
    return refuse('undecodable');
  }
  const nameField = file.fields['name'];
  const name = nameField && !Array.isArray(nameField) && nameField.type === 'field' && typeof nameField.value === 'string'
    ? nameField.value
    : undefined;

  const prepared = await prepareInboundRecording({ bytes, filename: file.filename, mimetype: file.mimetype, name });
  if (!prepared.ok) return refuse(prepared.reason);
  const rec = prepared.recording;

  const key = inboundRecordingKey(request.tenantId!, accountId, rec.ext);
  await uploadFile(key, rec.bytes, rec.contentType);
  let result;
  try {
    result = await callCore({
      method: 'POST', path: '/agency-campaigns/abandon-clips',
      body: {
        name: rec.name, slug: inboundRecordingSlug(rec.name), original_filename: rec.originalFilename,
        content_type: rec.contentType, size_bytes: rec.bytes.length, s3_key: key,
        duration_seconds: rec.durationSeconds, pcm_audio_hash: rec.pcmHash, pcm_sample_rate: rec.pcmSampleRate,
      },
      tenantId: request.tenantId!, accountId,
    });
  } catch (err) {
    await discardObject(key, 'record failed');
    throw err;
  }
  if (result.status >= 400) {
    await discardObject(key, 'record refused');
    return reply.code(result.status).send(result.body);
  }
  if (!isClipAnswer(result.body)) {
    await discardObject(key, 'record unrecognised');
    log.error({ route: 'POST /abandon-clips', status: result.status }, 'abandon clips: the internal handler answered without the clip');
    return sendRefusal(reply, 502, 'core_response_unrecognised', 'The clip could not be saved.');
  }
  const clip = result.body.clip;
  platformAuditLogger.log({
    tenant_id: request.tenantId!,
    account_id: accountId,
    ...requestAuditActor(request),
    action: 'agency_abandon_clip.uploaded',
    resource_type: 'agency_abandon_clip',
    resource_id: clip.id,
    details: { size_bytes: rec.bytes.length, duration_seconds: rec.durationSeconds },
  });
  return reply.code(201).send(result.body);
}
