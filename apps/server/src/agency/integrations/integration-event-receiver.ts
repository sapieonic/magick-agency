/**
 * The webhook receiver for MagickVoice's signed events (docs/integrations.md MV111–MV116): what
 * `POST /api/v1/webhooks/<provider>/:linkId` does after the route has kept the raw body
 * (`api/routes/webhooks/integration-events.ts`). A function of plain data, so its order is pinned
 * by tests without the HTTP layer.
 *
 * In order, the first that fails decides (MV111):
 *  1. The live link the URL names (by id alone: the link names its tenant and account). Unknown,
 *     malformed or disconnected: `404` with no detail.
 *  2. Its signing secret (MV108). None saved: `401`, as a bad signature (nothing says which); one
 *     that will not open here: `503` (an operator's fix; MagickVoice delivers again).
 *  3. The signature (`verifyWebhook`, the adapter's mirror of `webhooks.verify`), with the current
 *     secret, then the previous one while its grace lasts (MV110), on `mismatch` only. Every failure
 *     is the same `401` body (never which check failed, nor how close it came); `invalid_payload`
 *     (signed, but not an event) is `400`.
 *  4. The envelope's `account_id` must be the link's MagickVoice account (`403`): a secret shared
 *     between two links can never move another account's runs.
 *  5. In one transaction: the event id claimed for the link (`agency_integration_events`, MV111); a
 *     duplicate is `200` and nothing more. Then applied (MV112, MV116): the run named by the
 *     event's `idempotency_key` (`run_<id>`), of the link's tenant and account and the event's
 *     action, its MagickVoice id matching when it has one, moved forward only by the status check's
 *     own rule (`movesForwardSql`). An event about no run of this account, or about a run no send
 *     was ever begun for, is `200` (logged, counted). A run never recorded sent whose send was begun
 *     (waiting again after an unclear try, its worker gone, or closed with no answer) has the send
 *     the event proves recorded at the event's status (MV113 amended). Only a run whose send is in
 *     flight (`sending` inside its lease: the event beat the worker's write) rolls the transaction
 *     back, claim included, and answers `503` with `Retry-After`, so MagickVoice delivers it again.
 * Never logs the body, the number it names, or a secret. Metrics: `agency_integration_events_total{type,result}`.
 */
import { createChildLogger } from '@magick-agency/observability';
import {
  trackIntegrationEvent,
  type IntegrationEventResultLabel,
  type IntegrationEventTypeLabel,
} from '@magick-agency/observability/metrics/agency';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import type { PoolClient } from 'pg';
import { UUID_RE } from '../../utils/uuid.js';
import { safeEmit } from '../../utils/safe-emit.js';
import {
  actionRunRepository,
  agencyIntegrationEventRepository,
  agencyIntegrationLinkRepository,
  type ActionRunEventResult,
  type AgencyIntegrationLinkRecord,
  type IntegrationEventResult,
} from '../../db/repositories/agency.repository.js';
import { MESSAGE_FAILURE_DETAIL, failureReasonOf } from './action-run-status.js';
import { IntegrationWebhookSignatureError, type IntegrationEvent } from './integration-transport.js';
import { verifyWebhook, type WebhookHeaders } from './magickvoice-fetch-transport.js';
import type { OpenedSigningSecrets } from './integration-link-service.js';

const log = createChildLogger({ component: 'integration-event-receiver' });

/** How long MagickVoice is asked to wait before it delivers an early event again (MV113). */
export const EARLY_EVENT_RETRY_AFTER_S = 30;

/** What the route answers. */
export interface ReceiverAnswer {
  status: 200 | 400 | 401 | 403 | 404 | 503;
  body: Record<string, unknown>;
  /** `Retry-After`, in seconds, on a 503. */
  retryAfterSeconds?: number;
  /** For the log and the tests. */
  result: IntegrationEventResultLabel;
}

type Tx = Pick<PoolClient, 'query'>;

export interface ReceiverDeps {
  findLink(linkId: string): Promise<AgencyIntegrationLinkRecord | null>;
  openSecrets(link: AgencyIntegrationLinkRecord): Promise<OpenedSigningSecrets>;
  transaction<T>(fn: (client: Tx) => Promise<T>): Promise<T>;
  claimEvent(client: Tx, input: Parameters<typeof agencyIntegrationEventRepository.record>[1]): Promise<boolean>;
  setEventResult(client: Tx, linkId: string, eventId: string, result: IntegrationEventResult): Promise<void>;
  applyMessageEvent: typeof actionRunRepository.applyMessageEvent;
  applyAutomationRunEvent: typeof actionRunRepository.applyAutomationRunEvent;
  nowMs?: () => number;
}

export function defaultReceiverDeps(openSecrets: ReceiverDeps['openSecrets']): ReceiverDeps {
  return {
    findLink: (linkId) => agencyIntegrationLinkRepository.findLiveById(linkId),
    openSecrets,
    ...defaultLinkEventDeps(),
  };
}

/** The statements one event's apply runs ({@link applyLinkEvent}), on the pool: the receiver's and the events sweep's. */
export function defaultLinkEventDeps(): LinkEventDeps {
  return {
    transaction: (fn) => withTransaction((client) => fn(client), { pool: getPool() }),
    claimEvent: (client, input) => agencyIntegrationEventRepository.record(client, input),
    setEventResult: (client, linkId, eventId, result) => agencyIntegrationEventRepository.setResult(client, linkId, eventId, result),
    applyMessageEvent: (client, input) => actionRunRepository.applyMessageEvent(client, input),
    applyAutomationRunEvent: (client, input) => actionRunRepository.applyAutomationRunEvent(client, input),
  };
}

const OK = { received: true } as const;
/** A delivery of an event id already claimed for the link (MV111 amended): still a 2xx, and it says so. */
const DUPLICATE = { received: true, duplicate: true } as const;
const NOT_FOUND = { error: 'Not Found', message: 'Not found.' } as const;
const UNAUTHORIZED = { error: 'Unauthorized', message: 'Invalid signature.' } as const;
const NOT_AN_EVENT = { error: 'Bad Request', message: 'Not an event.' } as const;
const FORBIDDEN = { error: 'Forbidden', message: 'This event is not for this link.' } as const;
const UNAVAILABLE = { error: 'Service Unavailable', message: 'Try again later.' } as const;

/** The run id a `run_<id>` key names, or null (not one of Agency's keys). */
export function runIdOfKey(key: string | null): string | null {
  if (key === null || !key.startsWith('run_')) return null;
  const id = key.slice(4);
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

const MESSAGE_STATUS = {
  'message.sent': 'sent',
  'message.delivered': 'delivered',
  'message.read': 'read',
  'message.failed': 'failed',
} as const;

/** A MagickVoice error code as a run's line may carry it: its own closed-looking shape only. */
const ERROR_CODE = /^[a-z0-9_.-]{1,64}$/i;

/**
 * What an `automation_run.finished` does to a `run_automation` run (MV116): `succeeded` is the
 * run's `delivered` (the console's "Completed": the run-log status list is unchanged, MV115);
 * `failed` is `failed` (`automation_failed`, the error's code in the server's line, never its
 * message); `cancelled` is `cancelled` (`automation_cancelled`).
 */
export function automationRunOutcome(event: Extract<IntegrationEvent, { kind: 'automation_run' }>): {
  status: 'delivered' | 'failed' | 'cancelled'; reason: string | null; detail: string | null;
} {
  return automationRunOutcomeOf(event.data.status, event.data.error?.code ?? null);
}

/** {@link automationRunOutcome} by MagickVoice's final status and error code: the event's, or a start answered already finished. */
export function automationRunOutcomeOf(status: 'succeeded' | 'failed' | 'cancelled', errorCode: string | null): {
  status: 'delivered' | 'failed' | 'cancelled'; reason: string | null; detail: string | null;
} {
  switch (status) {
    case 'succeeded': return { status: 'delivered', reason: null, detail: null };
    case 'cancelled': return { status: 'cancelled', reason: 'automation_cancelled', detail: 'The MagickVoice automation was cancelled on MagickVoice' };
    default: {
      const code = errorCode;
      return {
        status: 'failed', reason: 'automation_failed',
        detail: `The MagickVoice automation failed${code && ERROR_CODE.test(code) ? ` (${code})` : ''}`,
      };
    }
  }
}

function typeLabel(event: IntegrationEvent | null): IntegrationEventTypeLabel {
  if (event === null) return 'none';
  return event.kind === 'other' ? 'other' : event.type;
}

function answer(status: ReceiverAnswer['status'], body: Record<string, unknown>, result: IntegrationEventResultLabel, extra: Partial<ReceiverAnswer> = {}): ReceiverAnswer {
  return { status, body, result, ...extra };
}

class EarlyEvent extends Error {}

/** One delivery, as the module note orders it. Never throws: an unexpected failure is a 503. */
export async function receiveIntegrationEvent(
  linkId: string,
  rawBody: Buffer,
  headers: WebhookHeaders,
  deps: ReceiverDeps,
): Promise<ReceiverAnswer> {
  let event: IntegrationEvent | null = null;
  const done = (a: ReceiverAnswer): ReceiverAnswer => {
    safeEmit('integration-event-receiver', () => trackIntegrationEvent(typeLabel(event), a.result));
    const level = a.status >= 500 || a.status === 403 || a.status === 401 ? 'warn' : 'info';
    log[level]({ linkId: UUID_RE.test(linkId) ? linkId : null, eventId: event?.id ?? null, type: event?.type ?? null, result: a.result, status: a.status },
      'MagickVoice event delivery');
    return a;
  };
  try {
    if (!UUID_RE.test(linkId)) return done(answer(404, NOT_FOUND, 'not_found'));
    const link = await deps.findLink(linkId.toLowerCase());
    if (!link) return done(answer(404, NOT_FOUND, 'not_found'));

    const secrets = await deps.openSecrets(link);
    if (secrets.kind === 'none') return done(answer(401, UNAUTHORIZED, 'no_secret'));
    if (secrets.kind === 'unreadable') return done(answer(503, UNAVAILABLE, 'store_unavailable', { retryAfterSeconds: EARLY_EVENT_RETRY_AFTER_S }));

    const nowMs = deps.nowMs?.() ?? Date.now();
    try {
      try {
        event = verifyWebhook(rawBody, headers, secrets.current, { nowMs });
      } catch (err) {
        // MV110: the secret a Replace secret displaced, while its grace lasts, on a mismatch only.
        if (!(err instanceof IntegrationWebhookSignatureError) || err.reason !== 'mismatch' || secrets.previous === null) throw err;
        event = verifyWebhook(rawBody, headers, secrets.previous, { nowMs });
      }
    } catch (err) {
      if (!(err instanceof IntegrationWebhookSignatureError)) throw err;
      if (err.reason === 'invalid_payload') return done(answer(400, NOT_AN_EVENT, 'invalid_payload'));
      return done(answer(401, UNAUTHORIZED, err.reason));
    }

    const outcome = await applyLinkEvent(link, event, deps);
    if (outcome === 'account_mismatch') return done(answer(403, FORBIDDEN, 'account_mismatch'));
    if (outcome === 'not_ready') return done(answer(503, UNAVAILABLE, 'not_ready', { retryAfterSeconds: EARLY_EVENT_RETRY_AFTER_S }));
    return done(answer(200, outcome === 'duplicate' ? DUPLICATE : OK, outcome));
  } catch (err) {
    log.error({ err: err instanceof Error ? { name: err.name } : null, linkId: UUID_RE.test(linkId) ? linkId : null },
      'MagickVoice event delivery failed; MagickVoice delivers it again');
    return done(answer(503, UNAVAILABLE, 'error', { retryAfterSeconds: EARLY_EVENT_RETRY_AFTER_S }));
  }
}

/** What {@link applyLinkEvent} needs: the transaction and the statements (the receiver's deps, or the sweep's). */
export type LinkEventDeps = Pick<ReceiverDeps, 'transaction' | 'claimEvent' | 'setEventResult' | 'applyMessageEvent' | 'applyAutomationRunEvent'>;

/** What one verified event did for a link (MV111–MV116, MV123). */
export type LinkEventOutcome = IntegrationEventResult | 'duplicate' | 'not_ready' | 'account_mismatch';

/**
 * One verified event for one link, the one path a pushed event (the receiver) and a polled one (the
 * events sweep, MV123) both take: the envelope's `account_id` must be the link's MagickVoice account
 * (`account_mismatch`, nothing recorded); an event that cannot name a run of Agency's is judged
 * `ignored` (a type this build does not know) or `unknown_run` (no `run_<uuid>` key) with nothing
 * recorded (MV123 amended); then, in one transaction, the event id claimed for the link (`agency_integration_events`: a pushed and a polled copy of one event are one, whichever
 * comes first, and a second is `duplicate`), applied, and its result recorded. A run whose send is in
 * flight rolls the whole transaction back, the claim included, and answers `not_ready` (MV113): the
 * receiver says 503 and MagickVoice delivers it again; the sweep keeps its cursor before it. A
 * failure throws (nothing recorded).
 */
export async function applyLinkEvent(
  link: Pick<AgencyIntegrationLinkRecord, 'id' | 'tenant_id' | 'account_id' | 'external_account_id'>,
  event: IntegrationEvent,
  deps: LinkEventDeps,
): Promise<LinkEventOutcome> {
  if (event.account_id !== link.external_account_id) return 'account_mismatch';
  // MV123 amended: an event that cannot name a run of Agency's (a type this build does not know, or
  // a key that is not `run_<uuid>`) is judged before the claim and leaves no de-dup row: judging it
  // again on a redelivery or a re-read answers the same, and a MagickVoice account's other traffic
  // never grows the table.
  if (event.kind === 'other') return 'ignored';
  if (runIdOfKey(event.idempotency_key) === null) return 'unknown_run';
  try {
    return await deps.transaction(async (client) => {
      const first = await deps.claimEvent(client, {
        linkId: link.id, eventId: event.id, tenantId: link.tenant_id, accountId: link.account_id,
        eventType: event.type, result: 'ignored',
      });
      if (!first) return 'duplicate' as const;
      const applied = await apply(client, link, event, deps);
      if (applied === 'not_ready') throw new EarlyEvent();
      await deps.setEventResult(client, link.id, event.id, applied);
      return applied;
    });
  } catch (err) {
    if (err instanceof EarlyEvent) return 'not_ready';
    throw err;
  }
}

/** The event's move on the run it names (MV112, MV116), or why there is none. */
async function apply(
  client: Tx,
  link: Pick<AgencyIntegrationLinkRecord, 'tenant_id' | 'account_id'>,
  event: IntegrationEvent,
  deps: LinkEventDeps,
): Promise<IntegrationEventResult | 'not_ready'> {
  if (event.kind === 'other') return 'ignored';
  const runId = runIdOfKey(event.idempotency_key);
  if (runId === null) return 'unknown_run';
  const scope = { tenantId: link.tenant_id, accountId: link.account_id, runId };
  let moved: ActionRunEventResult;
  if (event.kind === 'message') {
    const status = MESSAGE_STATUS[event.type];
    const reason = status === 'failed' ? failureReasonOf(event.data.failure?.code) : null;
    moved = await deps.applyMessageEvent(client, {
      ...scope, messageId: event.data.message_id, status, reason,
      detail: reason ? MESSAGE_FAILURE_DETAIL[reason] : null, occurredAt: event.occurred_at,
    });
  } else {
    moved = await deps.applyAutomationRunEvent(client, {
      ...scope, automationRunId: event.data.id, ...automationRunOutcome(event), occurredAt: event.occurred_at,
    });
  }
  return moved;
}
