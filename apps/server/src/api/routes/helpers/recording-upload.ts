/*
 * The front half of a recording upload, shared by an inbound route's recording
 * (`POST /inbound/clips`) and a campaign's abandon clip (`POST /abandon-clips`): the deployment has
 * audio storage (else 503 `inbound_clip_storage_unavailable`, before the body is read), the one
 * multipart file read whole, its `name` field, and the file decoded (`prepareInboundRecording`).
 * Every refusal is 400/413 `inbound_clip_invalid` with its `upload_reason`.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { createChildLogger } from '@magick-agency/observability';
import {
  inboundRecordingRefusalMessage,
  prepareInboundRecording,
  type PreparedInboundRecording,
} from '../../../agency/inbound/inbound-recordings.js';
import { isStorageConfigured } from '../../../storage/s3.js';
import { inboundRefusalBody } from '../agency/inbound-answer.js';

/**
 * The uploaded recording, ready to store, or null once the refusal is sent. `what` names the
 * upload in the log line of a malformed body ("Inbound recording", "Abandon clip").
 */
export async function readUploadedRecording(
  request: FastifyRequest,
  reply: FastifyReply,
  log: ReturnType<typeof createChildLogger>,
  what: string,
): Promise<PreparedInboundRecording | null> {
  if (!isStorageConfigured()) {
    // A reviewed, fixed-shape 503 of ours: the error mask passes it, so the console reads its code.
    request.preserveReviewedUpstreamError = true;
    const { status, body } = inboundRefusalBody({ code: 'inbound_clip_storage_unavailable' });
    reply.code(status).send(body);
    return null;
  }
  const refuse = (reason: Parameters<typeof inboundRecordingRefusalMessage>[0]): null => {
    const { status, body } = inboundRefusalBody({
      code: 'inbound_clip_invalid', upload_reason: reason, message: inboundRecordingRefusalMessage(reason),
    });
    reply.code(status).send(body);
    return null;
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
    // A body cut off mid-part (busboy's `Unexpected end of form`) or over the parts limits: the
    // caller's malformed upload, as the roster upload answers it. Anything with its own status
    // keeps it.
    if (typeof (err as { statusCode?: unknown }).statusCode === 'number') throw err;
    log.warn({ err, tenantId: request.tenantId }, `${what} upload refused: malformed multipart body`);
    return refuse('undecodable');
  }
  const nameField = file.fields['name'];
  const name = nameField && !Array.isArray(nameField) && nameField.type === 'field' && typeof nameField.value === 'string'
    ? nameField.value
    : undefined;

  const prepared = await prepareInboundRecording({ bytes, filename: file.filename, mimetype: file.mimetype, name });
  if (!prepared.ok) return refuse(prepared.reason);
  return prepared.recording;
}
