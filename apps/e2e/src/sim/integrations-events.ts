/**
 * MagickVoice's automations and events as the simulator's v1 API keeps them (`integrations.ts`,
 * docs/integrations.md §10–§12): an account's automations on the `external.event` trigger, the runs
 * started on them, the events MagickVoice emits (`message.*`, `automation_run.finished`) in its
 * envelope, the events list's stable cursor, and the signature MagickVoice puts on each delivery
 * to an integration's webhook.
 *
 * The signer is written here on its own, from the scheme alone (`X-Magick-Timestamp`,
 * `X-Magick-Signature: t=<ts>,v1=<hex HMAC-SHA256 of "<ts>.<rawBody>">`, `X-Magick-Delivery-Id`),
 * not taken from the server's verifier or its fake, so a fault in either shows against the other
 * (`test/integrations-events-sim.test.ts` checks it with the server's `verifyWebhook` and its
 * pinned vector).
 */
import { createHmac } from 'node:crypto';

/** The headers a delivery carries (lower case, as Node reads them). */
export const SIM_TIMESTAMP_HEADER = 'x-magick-timestamp';
export const SIM_SIGNATURE_HEADER = 'x-magick-signature';
export const SIM_DELIVERY_ID_HEADER = 'x-magick-delivery-id';

/**
 * The signature header for `rawBody` signed with `secret` at `timestampSec`:
 * `t=<ts>,v1=<64 hex>`, the HMAC-SHA256 of the exact bytes `<ts>.<rawBody>`.
 */
export function simSignature(rawBody: string, secret: string, timestampSec: number): string {
  const ts = String(timestampSec);
  const v1 = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), Buffer.from(rawBody, 'utf8')])).digest('hex');
  return `t=${ts},v1=${v1}`;
}

/** A delivery's headers, as MagickVoice sends them with `rawBody`. */
export function simDeliveryHeaders(rawBody: string, secret: string, timestampSec: number, deliveryId: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    [SIM_TIMESTAMP_HEADER]: String(timestampSec),
    [SIM_SIGNATURE_HEADER]: simSignature(rawBody, secret, timestampSec),
    [SIM_DELIVERY_ID_HEADER]: deliveryId,
  };
}

export type SimAutomationStatus = 'active' | 'paused' | 'draft';

/** An automation on `external.event`, in MagickVoice's shape. */
export interface SimAutomation {
  id: string;
  name: string;
  status: SimAutomationStatus;
  event_names?: string[];
  sample_payload?: Record<string, unknown>;
  updated_at: string;
}
export type SimAutomationInput = Partial<SimAutomation> & { id: string; name: string };

export type SimRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const SIM_RUN_FINISHED: readonly SimRunStatus[] = ['succeeded', 'failed', 'cancelled'];

/** A run, in MagickVoice's shape (`POST /automations/{id}/runs`, `GET /automation-runs/{id}`). */
export interface SimAutomationRun {
  id: string;
  automation_id: string;
  status: SimRunStatus;
  error: { code: string; message: string } | null;
  created_at: string;
  finished_at: string | null;
}

export type SimEventType = 'message.sent' | 'message.delivered' | 'message.read' | 'message.failed' | 'automation_run.finished';

/** An event in MagickVoice's envelope. */
export interface SimEvent {
  id: string;
  type: SimEventType;
  version: 1;
  occurred_at: string;
  account_id: string;
  /** The Idempotency-Key the message was sent with, or the run started with. */
  idempotency_key: string | null;
  data: Record<string, unknown>;
}

/** How a spec spoils a delivery: the body changed after signing, or signed with a secret that is not the integration's. */
export type SimTamper = 'body' | 'wrong_secret';

/** One POST to an integration's webhook, as the simulator made it and as it was answered. */
export interface SimDelivery {
  /** `X-Magick-Delivery-Id`: a replay keeps its original's. */
  deliveryId: string;
  /** The simulator's own number for this POST (a replay is another POST). */
  seq: number;
  eventId: string;
  eventType: SimEventType;
  keyPrefix: string;
  /** `signed` (as MagickVoice sends it), `replay` (an earlier POST's bytes and headers, verbatim), or a tamper. */
  kind: 'signed' | 'replay' | SimTamper;
  /** The server's answer: its status, or 0 when it could not be reached. */
  status: number;
  /** The server's answer body (at most 1 KiB). */
  answer: string;
}

/** `{ data, has_more }` for a list; `cursor` is the offset of the next page (opaque to the caller). */
export function simPage<T>(items: readonly T[], query: Record<string, string>): { data: T[]; next_cursor: string | null; has_more: boolean } | null {
  const limit = query['limit'] === undefined ? 20 : Number(query['limit']);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  let start = 0;
  if (query['cursor'] !== undefined) {
    const m = /^off_(\d{1,6})$/.exec(query['cursor']);
    if (!m) return null;
    start = Number(m[1]);
  }
  const data = items.slice(start, start + limit);
  const hasMore = start + limit < items.length;
  return { data: structuredClone(data) as T[], next_cursor: hasMore ? `off_${start + limit}` : null, has_more: hasMore };
}
