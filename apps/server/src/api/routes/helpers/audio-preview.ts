/*
 * The headers of a recording's preview stream (an inbound route's recording, a campaign's abandon
 * clip): `Cache-Control: private, no-store` (the console fetches each into a blob URL when it is
 * played; nothing is left in a browser or proxy cache) and `X-Content-Type-Options: nosniff`.
 */
import type { FastifyReply } from 'fastify';

/** Set the preview's headers: never kept by a browser or a proxy, never sniffed as anything but its type. */
export function audioPreviewHeaders(reply: FastifyReply, contentType: string, length: number | undefined): void {
  // A recording is stored with an audio type of ours; anything else is served as bytes, never markup.
  reply.header('Content-Type', /^audio\/[a-z0-9.+-]+$/i.test(contentType) ? contentType : 'application/octet-stream');
  reply.header('Cache-Control', 'private, no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  if (length !== undefined) reply.header('Content-Length', String(length));
}
