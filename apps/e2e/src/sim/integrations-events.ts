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
 *
 * An automation added without a description answers as an older MagickVoice does, as every spec's did
 * before MV166; one given `source`, `inputs`, `steps`, `ready` and `problems` answers them, and its runs
 * say how each step went (MV169).
 */
import { createHmac } from 'node:crypto';
import type {
  IntegrationAutomationInput,
  IntegrationAutomationProblem,
  IntegrationAutomationRunStep,
  IntegrationAutomationStep,
} from '../../../server/src/agency/integrations/integration-transport.js';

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

/** MagickVoice's v1 automation is on or off: `active` or `paused`, nothing else (docs/integrations.md MV148). */
export type SimAutomationStatus = 'active' | 'paused';

/** An automation on `external.event`, in MagickVoice's shape: `event_names` and `sample_payload` null when it has none. */
export interface SimAutomation {
  id: string;
  name: string;
  status: SimAutomationStatus;
  event_names: string[] | null;
  sample_payload: Record<string, unknown> | null;
  updated_at: string;
  /** What it was made for: on the list too. This and all below absent from an older MagickVoice. */
  source?: string;
  /** What it does and needs, answered on the one automation's read only (MV166). */
  inputs?: IntegrationAutomationInput[];
  steps?: IntegrationAutomationStep[];
  ready?: boolean | null;
  problems?: IntegrationAutomationProblem[];
}
/** What a spec changes on one. */
export type SimAutomationChange = Partial<Omit<SimAutomation, 'id'>>;
/** The parts of an automation only `GET /automations/{id}` carries. */
export const SIM_AUTOMATION_DETAIL_KEYS = ['inputs', 'steps', 'ready', 'problems'] as const;
/** One step of a described automation as a spec writes it: only what differs from a plain send. */
export type SimStepInput = { kind: string } & Partial<Omit<IntegrationAutomationStep, 'kind' | 'index'>>;
/** A described automation, as a spec writes one: its steps in order, each filled in by the simulator. */
export type SimAutomationDescription = Partial<{
  source: string;
  inputs: IntegrationAutomationInput[];
  steps: SimStepInput[];
  ready: boolean | null;
  problems: IntegrationAutomationProblem[];
}>;
export type SimAutomationInput = { id: string; name: string } & Partial<{
  status: SimAutomationStatus;
  event_names: string[] | null;
  sample_payload: Record<string, unknown> | null;
  updated_at: string;
  /**
   * When it was made, which orders `GET /automations` (newest first). Not on the wire: MagickVoice's
   * v1 automation does not carry it. Unless said, each one added is made a second after the one before.
   */
  created_at: string;
}> & SimAutomationDescription;

/** A spec's steps, each with its place and what it left out: null, as MagickVoice answers it. */
export const simSteps = (steps: readonly SimStepInput[]): IntegrationAutomationStep[] =>
  steps.map((step, index) => ({
    step_id: `step_${index}`, depth: 0, label: null, arm: null, conditional: false, channel: null, connection: null,
    template: null, wait_seconds: null, reads: [], ...step, index,
  }));

/** A started run's steps: the automation's sends and webhooks, none reached yet. */
export const simRunSteps = (steps: readonly IntegrationAutomationStep[]): SimRunStep[] =>
  steps.filter((s) => s.kind === 'send' || s.kind === 'webhook').map((s) => ({
    index: s.index, step_id: s.step_id, kind: s.kind, channel: s.channel, status: 'pending', error_code: null, blank: null,
    connection_name: s.connection?.name ?? null, template_name: s.template?.name ?? null,
  }));

/** One step of a run and how it went (MV169). */
export type SimRunStep = IntegrationAutomationRunStep;
/** What a spec says of a run's step: its place, and what changed. */
export type SimRunStepChange = Partial<SimRunStep> & { index: number };

/**
 * The codes MagickVoice gives a run that ended `failed` or `cancelled` (`error.code`), a closed list,
 * each with the line it sends; `engine_error` when nothing more is known (MV149).
 */
export const SIM_RUN_ERROR_MESSAGES = {
  conditions_not_met: "The automation's conditions did not match this run, so it did nothing.",
  event_not_accepted: 'The automation does not listen for this event name, so it did nothing.',
  automation_paused: 'The automation was paused before this run finished.',
  automation_deleted: 'The automation was deleted before this run finished.',
  cancelled: 'A person stopped this run.',
  engine_error: 'The run could not continue. Quote the run id if you contact support.',
} as const;
export type SimRunErrorCode = keyof typeof SIM_RUN_ERROR_MESSAGES;
export const SIM_RUN_ERROR_CODES = Object.keys(SIM_RUN_ERROR_MESSAGES) as SimRunErrorCode[];

/** A start's body as MagickVoice checks it (MV150): the event name, the names and values, `data`'s size. */
export const SIM_EVENT_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
export const SIM_VARIABLE_NAME = /^[A-Za-z0-9_]{1,64}$/;
export const SIM_MAX_VARIABLES = 50;
export const SIM_MAX_VARIABLE_LENGTH = 2000;
export const SIM_MAX_DATA_BYTES = 16 * 1024;

export type SimRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const SIM_RUN_FINISHED: readonly SimRunStatus[] = ['succeeded', 'failed', 'cancelled'];

/** A run, in MagickVoice's shape (`POST /automations/{id}/runs`, `GET /automation-runs/{id}`). */
export interface SimAutomationRun {
  id: string;
  automation_id: string;
  status: SimRunStatus;
  /** Set when `failed` or `cancelled`, a code of {@link SIM_RUN_ERROR_CODES}; else null. */
  error: { code: SimRunErrorCode; message: string } | null;
  created_at: string;
  finished_at: string | null;
  /** How each send and webhook step went, on a run of a described automation; absent from an older MagickVoice. */
  steps?: SimRunStep[];
  waiting_until?: string | null;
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

/**
 * `{ data, has_more }` for a list; `cursor` is the offset of the next page (opaque to the caller).
 * MagickVoice's lists give 25 a page unless asked (at most 100).
 */
export function simPage<T>(items: readonly T[], query: Record<string, string>): { data: T[]; next_cursor: string | null; has_more: boolean } | null {
  const limit = query['limit'] === undefined ? 25 : Number(query['limit']);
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
