import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const {
  automationRunOutcome, receiveIntegrationEvent, runIdOfKey,
} = await import('../../../../src/agency/integrations/integration-event-receiver.js');
const { signedDelivery } = await import('../../../../src/agency/integrations/fake-integration-transport.js');
type ReceiverDeps = import('../../../../src/agency/integrations/integration-event-receiver.js').ReceiverDeps;
type AgencyIntegrationLinkRecord = import('../../../../src/db/repositories/agency.repository.js').AgencyIntegrationLinkRecord;

/**
 * The receiver's order and answers over doubles (docs/integrations.md MV111–MV116): the link, the
 * secret, the signature (the previous secret in its grace, on a mismatch only), the account, the
 * de-dup, the apply and an early event. The same end to end on real Postgres:
 * `test/integration/api/integration-events-webhook.test.ts`.
 */

const LINK_ID = '0b7e1f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const SECRET = 'whsec_current_0000000000000000000';
const OLD = 'whsec_previous_000000000000000000';

const link = { id: LINK_ID, tenant_id: 't1', account_id: 'a1', external_account_id: 'acc_1' } as AgencyIntegrationLinkRecord;

const EVENT = {
  id: 'evt_1', type: 'message.delivered', version: 1, occurred_at: '2026-11-30T10:00:00.000Z', account_id: 'acc_1',
  idempotency_key: `run_${RUN_ID}`, data: { message_id: 'msg_1' },
};

function deps(over: Partial<ReceiverDeps> = {}) {
  const claimed = new Set<string>();
  const d = {
    findLink: vi.fn(async (id: string) => (id === LINK_ID ? link : null)),
    openSecrets: vi.fn(async () => ({ kind: 'secrets' as const, current: SECRET, previous: null as string | null })),
    transaction: vi.fn(async <T>(fn: (c: never) => Promise<T>) => fn({} as never)),
    claimEvent: vi.fn(async (_c: unknown, i: { eventId: string }) => {
      if (claimed.has(i.eventId)) return false;
      claimed.add(i.eventId);
      return true;
    }),
    setEventResult: vi.fn(async () => {}),
    applyMessageEvent: vi.fn(async () => 'applied' as const),
    applyAutomationRunEvent: vi.fn(async () => 'applied' as const),
    ...over,
  };
  return d;
}

const post = (d: ReturnType<typeof deps>, body: unknown = EVENT, secret: string | string[] = SECRET, linkId = LINK_ID) => {
  const delivery = signedDelivery(body, secret);
  return receiveIntegrationEvent(linkId, Buffer.from(delivery.rawBody), delivery.headers, d as unknown as ReceiverDeps);
};

describe('the receiver, in order (MV111)', () => {
  it('a good delivery applies the move on the run its key names, scoped to the link; 200', async () => {
    const d = deps();
    expect(await post(d)).toMatchObject({ status: 200, body: { received: true }, result: 'applied' });
    expect(d.applyMessageEvent).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 't1', accountId: 'a1', runId: RUN_ID, messageId: 'msg_1', status: 'delivered', reason: null, detail: null,
      occurredAt: EVENT.occurred_at,
    });
    expect(d.claimEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ linkId: LINK_ID, eventId: 'evt_1', tenantId: 't1', accountId: 'a1' }));
    expect(d.setEventResult).toHaveBeenCalledWith(expect.anything(), LINK_ID, 'evt_1', 'applied');
  });

  it('an unknown or malformed link id is a 404 with no detail, nothing opened', async () => {
    const d = deps();
    for (const id of ['0b7e1f2a-1c3d-4e5f-8a9b-000000000000', 'not-a-uuid']) {
      expect(await post(d, EVENT, SECRET, id)).toMatchObject({ status: 404, result: 'not_found', body: { error: 'Not Found' } });
    }
    expect(d.openSecrets).not.toHaveBeenCalled();
  });

  it('no secret saved: 401, the same body as a bad signature; a secret that will not open: 503', async () => {
    const none = deps({ openSecrets: vi.fn(async () => ({ kind: 'none' as const })) });
    const bad = deps();
    const a = await post(none);
    const b = await post(bad, EVENT, 'whsec_wrong_000000000000000000000');
    expect(a).toMatchObject({ status: 401, result: 'no_secret' });
    expect(b).toMatchObject({ status: 401, result: 'mismatch' });
    expect(a.body).toEqual(b.body);
    const unreadable = deps({ openSecrets: vi.fn(async () => ({ kind: 'unreadable' as const })) });
    expect(await post(unreadable)).toMatchObject({ status: 503, result: 'store_unavailable', retryAfterSeconds: 30 });
  });

  it('every signature failure answers one body: nothing says which check failed or how close it came', async () => {
    const d = deps();
    const good = signedDelivery(EVENT, SECRET);
    const bodies = new Set<string>();
    for (const [raw, headers] of [
      [good.rawBody.replace('msg_1', 'msg_2'), good.headers],
      [good.rawBody, { ...good.headers, 'x-magick-signature': 'garbage' }],
      [good.rawBody, {}],
      [good.rawBody, signedDelivery(EVENT, SECRET, { timestampSec: 1 }).headers],
    ] as const) {
      const a = await receiveIntegrationEvent(LINK_ID, Buffer.from(raw), headers, d as unknown as ReceiverDeps);
      expect(a.status).toBe(401);
      bodies.add(JSON.stringify(a.body));
    }
    expect(bodies.size).toBe(1);
    expect(d.claimEvent).not.toHaveBeenCalled();
  });

  it('the previous secret is tried in its grace, on a mismatch only; out of grace it is not offered', async () => {
    const inGrace = deps({ openSecrets: vi.fn(async () => ({ kind: 'secrets' as const, current: SECRET, previous: OLD })) });
    expect(await post(inGrace, EVENT, OLD)).toMatchObject({ status: 200, result: 'applied' });
    expect(await post(deps(), EVENT, OLD)).toMatchObject({ status: 401, result: 'mismatch' });
    // An expired delivery is never retried with the previous secret.
    const expired = signedDelivery(EVENT, OLD, { timestampSec: 1 });
    expect(await receiveIntegrationEvent(LINK_ID, Buffer.from(expired.rawBody), expired.headers, inGrace as unknown as ReceiverDeps))
      .toMatchObject({ status: 401, result: 'expired' });
  });

  it('signed but not an event: 400', async () => {
    const d = signedDelivery(null, SECRET, { rawBody: '{"hello":1}' });
    expect(await receiveIntegrationEvent(LINK_ID, Buffer.from(d.rawBody), d.headers, deps() as unknown as ReceiverDeps))
      .toMatchObject({ status: 400, result: 'invalid_payload' });
  });

  it("another MagickVoice account's event is refused 403 before anything is recorded", async () => {
    const d = deps();
    expect(await post(d, { ...EVENT, account_id: 'acc_other' })).toMatchObject({ status: 403, result: 'account_mismatch' });
    expect(d.claimEvent).not.toHaveBeenCalled();
    expect(d.applyMessageEvent).not.toHaveBeenCalled();
  });

  it('a second delivery of one event id is a 200 that applies nothing', async () => {
    const d = deps();
    await post(d);
    expect(await post(d)).toEqual(expect.objectContaining({ status: 200, body: { received: true, duplicate: true }, result: 'duplicate' }));
    expect(d.applyMessageEvent).toHaveBeenCalledTimes(1);
  });

  it("an event about no run of Agency's (another key shape) is 200, unknown_run, and claims no de-dup row (MV123 amended)", async () => {
    const d = deps();
    expect(await post(d, { ...EVENT, idempotency_key: 'someone-elses-key' })).toMatchObject({ status: 200, result: 'unknown_run' });
    expect(await post(d, { ...EVENT, id: 'evt_2', idempotency_key: null })).toMatchObject({ status: 200, result: 'unknown_run' });
    expect(d.applyMessageEvent).not.toHaveBeenCalled();
    expect(d.claimEvent).not.toHaveBeenCalled();
  });

  it('an event type this build does not know is 200, ignored, and claims no de-dup row (MV123 amended)', async () => {
    const d = deps();
    expect(await post(d, { ...EVENT, type: 'ai_session.ended', data: {} })).toMatchObject({ status: 200, result: 'ignored' });
    expect(d.claimEvent).not.toHaveBeenCalled();
  });

  it('an early event (the run not yet recorded sent) rolls back its claim and answers 503 with Retry-After', async () => {
    let rolledBack = false;
    const d = deps({
      applyMessageEvent: vi.fn(async () => 'not_ready' as const),
      transaction: (async <T>(fn: (c: never) => Promise<T>) => {
        try {
          return await fn({} as never);
        } catch (err) {
          rolledBack = true;
          throw err;
        }
      }) as unknown as ReceiverDeps['transaction'],
    });
    expect(await post(d)).toMatchObject({ status: 503, result: 'not_ready', retryAfterSeconds: 30 });
    expect(rolledBack).toBe(true);
    expect(d.setEventResult).not.toHaveBeenCalled();
  });

  it('a failed message takes its reason and the server\'s line; a run event goes to the automation run', async () => {
    const d = deps();
    await post(d, { ...EVENT, type: 'message.failed', data: { message_id: 'msg_1', failure: { code: 'recipient_unavailable' } } });
    expect(d.applyMessageEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      status: 'failed', reason: 'message_recipient_unavailable', detail: 'WhatsApp could not deliver it to this number',
    }));
    await post(d, {
      ...EVENT, id: 'evt_r', type: 'automation_run.finished',
      data: { id: 'mvrun_1', automation_id: 'auto_1', status: 'succeeded', error: null, finished_at: null },
    });
    expect(d.applyAutomationRunEvent).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 't1', accountId: 'a1', runId: RUN_ID, automationRunId: 'mvrun_1', status: 'delivered', reason: null, detail: null,
      occurredAt: EVENT.occurred_at,
      // An older MagickVoice reports no steps: nothing kept, no later look (MV169, MV170).
      steps: null, lateLookAt: null,
    });
  });

  it('a finish that carries its steps hands them on, with one later look when something was sent (MV169, MV170)', async () => {
    const d = deps();
    const step = { index: 0, step_id: 's', kind: 'send', channel: 'email', status: 'sent', error_code: null, blank: null, connection_name: 'Acme mail', template_name: 'Policy' };
    const finishedAt = new Date().toISOString();
    const finish = (id: string, status: string) => post(d, {
      ...EVENT, id, type: 'automation_run.finished',
      data: { id: 'mvrun_1', automation_id: 'auto_1', status: 'succeeded', error: null, finished_at: finishedAt, steps: [{ ...step, status }], waiting_until: null },
    });
    await finish('evt_s', 'sent');
    await finish('evt_f', 'failed');
    const [sent, failed] = vi.mocked(d.applyAutomationRunEvent).mock.calls.map((c) => c[1]);
    const { step_id: _id, ...kept } = step;
    expect(sent!.steps).toEqual([kept]);
    expect(sent!.lateLookAt!.getTime() - Date.parse(finishedAt)).toBe(15 * 60_000);
    expect(failed).toMatchObject({ steps: [{ status: 'failed' }], lateLookAt: null });
  });

  it('an apply that throws is a 503 (MagickVoice delivers again), never a 2xx', async () => {
    const d = deps({ applyMessageEvent: vi.fn(async () => { throw new Error('pg down'); }) });
    expect(await post(d)).toMatchObject({ status: 503, result: 'error' });
  });
});

describe('the mappings (MV116)', () => {
  const finished = (status: 'succeeded' | 'failed' | 'cancelled', error: { code: string; message: string } | null = null) => ({
    kind: 'automation_run' as const, type: 'automation_run.finished' as const, version: 1 as const, id: 'e', occurred_at: 'x', account_id: 'a',
    idempotency_key: null, data: { id: 'r', automation_id: 'a', status, error, finished_at: null },
  });

  it('succeeded is completed (delivered), failed automation_failed with its code, cancelled automation_cancelled', () => {
    expect(automationRunOutcome(finished('succeeded'))).toEqual({ status: 'delivered', reason: null, detail: null });
    expect(automationRunOutcome(finished('failed', { code: 'step_failed', message: 'secret stuff' })))
      .toEqual({ status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_failed)' });
    expect(automationRunOutcome(finished('failed', { code: 'has spaces and <html>', message: 'x' })).detail).toBe('The MagickVoice automation failed');
    expect(automationRunOutcome(finished('cancelled'))).toMatchObject({ status: 'cancelled', reason: 'automation_cancelled' });
  });

  it('a run MagickVoice ended cancelled because it did nothing says why: event_not_accepted, conditions_not_met (MV149)', () => {
    expect(automationRunOutcome(finished('cancelled', { code: 'event_not_accepted', message: 'MagickVoice text' }))).toEqual({
      status: 'cancelled', reason: 'automation_event_not_accepted', detail: "The MagickVoice automation does not listen for this rule's event, so it did nothing",
    });
    expect(automationRunOutcome(finished('cancelled', { code: 'conditions_not_met', message: 'MagickVoice text' }))).toEqual({
      status: 'cancelled', reason: 'automation_conditions_not_met', detail: "The MagickVoice automation's conditions did not match this run, so it did nothing",
    });
    for (const code of ['cancelled', 'automation_paused', 'automation_deleted', 'engine_error']) {
      expect(automationRunOutcome(finished('cancelled', { code, message: 'x' })), code).toMatchObject({ reason: 'automation_cancelled' });
    }
  });

  it("runIdOfKey reads Agency's run_<uuid> keys only", () => {
    expect(runIdOfKey(`run_${RUN_ID.toUpperCase()}`)).toBe(RUN_ID);
    expect(runIdOfKey('run_8f2c')).toBeNull();
    expect(runIdOfKey(RUN_ID)).toBeNull();
    expect(runIdOfKey(null)).toBeNull();
  });
});
