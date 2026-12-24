import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/** The worker's metrics, each made to throw while its name is in `faults` (MV36: a metric never costs a run). */
const metrics = vi.hoisted(() => ({ faults: new Set<string>(), sent: [] as string[], emitted: [] as string[] }));
vi.mock('@magick-agency/observability/metrics/agency', async (importOriginal) => {
  const real = await importOriginal<typeof import('@magick-agency/observability/metrics/agency')>();
  const faulty = <A extends unknown[]>(name: string, fn: (...args: A) => void) => (...args: A): void => {
    if (metrics.faults.has(name)) throw new Error(`${name} is broken`);
    metrics.emitted.push(name);
    fn(...args);
  };
  return {
    ...real,
    trackActionRunClaimed: faulty('claimed', real.trackActionRunClaimed),
    trackActionRunSent: faulty('sent', (action: Parameters<typeof real.trackActionRunSent>[0]) => {
      metrics.sent.push(action);
      real.trackActionRunSent(action);
    }),
    trackActionRunFailed: faulty('failed', real.trackActionRunFailed),
    trackActionRunRetried: faulty('retried', real.trackActionRunRetried),
    trackActionRunCancelled: faulty('cancelled', real.trackActionRunCancelled),
    trackActionRunSkipped: faulty('skipped', real.trackActionRunSkipped),
    trackActionRunDeferred: faulty('deferred', real.trackActionRunDeferred),
  };
});

const {
  ACTION_RUN_MAX_TRIES,
  ACTION_RUN_RETRY_AFTER_MAX_S,
  ACTION_RUN_RETRY_DELAYS_S,
  classifySendError,
  retryDelayMs,
} = await import('../../../../src/agency/integrations/action-run-backoff.js');
const {
  ACCEPTED_UNREAD_AUTOMATION_DETAIL, ACCEPTED_UNREAD_DETAIL, ActionRunWorker, EARLIER_SEND_MAY_HAVE_GONE, EARLIER_START_MAY_HAVE_GONE, KEY_ROTATED_DETAIL, closingDetail,
  automationNamesRefused, automationNamesRefusedDetail, sendMayHaveLanded, triesExhaustedDetail,
} = await import('../../../../src/agency/integrations/action-run-worker.js');
const { ACTION_RUN_SAFETY_DETAIL, actionRunSafetyLimits, contactCapDetail, unclearAfterStopDetail } = await import('../../../../src/agency/integrations/action-run-safety.js');
const { ACTION_RUN_LEASE_MS } = await import('../../../../src/db/repositories/agency/action-run-cancel-sql.js');
const { AGENCY_ACTION_RUN_DETAIL_MAX } = await import('@magick-agency/contracts/api/agency/automation-runs');
const { IntegrationTransportError } = await import('../../../../src/agency/integrations/integration-transport.js');
const { startAutomationWorker } = await import('../../../../src/bootstrap/agency.js');
type ClaimedActionRun = import('../../../../src/db/repositories/agency.repository.js').ClaimedActionRun;
type ActionRunWorkerRepo = import('../../../../src/agency/integrations/action-run-worker.js').ActionRunWorkerRepo;
type ActionRunSendSafety = import('../../../../src/agency/integrations/action-run-send-safety.js').ActionRunSendSafety;
type MagickVoiceErrorCode = import('../../../../src/agency/integrations/integration-transport.js').MagickVoiceErrorCode;
type OpenedIntegrationKey = import('../../../../src/agency/integrations/integration-link-service.js').OpenedIntegrationKey;

/**
 * The outbox worker's rules (docs/integrations.md §8, MV36–MV41) with a repository and a transport
 * double: the backoff schedule and its jitter, which failures are final, what each failure writes,
 * the fence, the gate and the key, the idempotency key on every try. The same paths on real
 * Postgres: `test/integration/agency/action-runs.test.ts`.
 */

const err = (status: number | null, code: MagickVoiceErrorCode, retryAfterSeconds: number | null = null) =>
  new IntegrationTransportError({ code, message: `${code}!`, status, retryable: status === null || status === 429 || (status ?? 0) >= 500, retryAfterSeconds });

describe('the backoff schedule (MV37)', () => {
  it('about six tries over about an hour: 1, 3, 7, 15 and 30 minutes, then none', () => {
    expect(ACTION_RUN_MAX_TRIES).toBe(6);
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(n, null, mid))).toEqual([60_000, 180_000, 420_000, 900_000, 1_800_000]);
    expect(retryDelayMs(6, null, mid)).toBeNull();
    expect(retryDelayMs(0, null, mid)).toBeNull();
    const total = ACTION_RUN_RETRY_DELAYS_S.reduce((a, b) => a + b, 0);
    expect(total / 60).toBeGreaterThan(50);
    expect(total / 60).toBeLessThan(65);
  });

  it('jitter is ±20%, never more', () => {
    for (let n = 1; n <= 5; n++) {
      const base = ACTION_RUN_RETRY_DELAYS_S[n - 1]! * 1000;
      expect(retryDelayMs(n, null, () => 0)).toBe(Math.round(base * 0.8));
      expect(retryDelayMs(n, null, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.2));
      expect(retryDelayMs(n, null, () => 0.999999)).toBeGreaterThan(Math.round(base * 1.19));
    }
  });

  it('a Retry-After is honoured when it is the longer, up to an hour', () => {
    expect(retryDelayMs(1, 600, () => 0.5)).toBe(600_000);
    expect(retryDelayMs(1, 10, () => 0.5)).toBe(60_000);
    expect(retryDelayMs(2, 86_400, () => 0.5)).toBe(ACTION_RUN_RETRY_AFTER_MAX_S * 1000);
    expect(retryDelayMs(1, -5, () => 0.5)).toBe(60_000);
    expect(retryDelayMs(6, 600, () => 0.5)).toBeNull();
  });

  it('follows a maxTries other than six: a longer schedule waits the last delay, a shorter one ends sooner', () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => retryDelayMs(n, null, mid, 8)))
      .toEqual([60_000, 180_000, 420_000, 900_000, 1_800_000, 1_800_000, 1_800_000]);
    expect(retryDelayMs(8, null, mid, 8)).toBeNull();
    expect(retryDelayMs(2, null, mid, 3)).toBe(180_000);
    expect(retryDelayMs(3, null, mid, 3)).toBeNull();
    expect(retryDelayMs(1, null, mid, 1)).toBeNull();
  });
});

describe('classifySendError: what is final (MV38)', () => {
  it.each([
    [err(400, 'invalid_request'), false, 'client_error'],
    [err(401, 'unauthenticated'), false, 'client_error'],
    // MV76: MagickVoice does not store a 402 for the key, so the same key sends after a top-up.
    [err(402, 'insufficient_credits'), true, 'insufficient_credits'],
    [err(403, 'permission_denied'), false, 'client_error'],
    [err(404, 'not_found'), false, 'client_error'],
    [err(409, 'idempotency_key_reused'), false, 'client_error'],
    [err(409, 'conflict'), true, 'conflict'],
    [err(422, 'validation_failed'), false, 'client_error'],
    [err(429, 'rate_limited', 30), true, 'rate_limited'],
    [err(500, 'internal_error'), true, 'server_error'],
    [err(503, 'service_unavailable'), true, 'server_error'],
    [err(null, 'connection_error'), true, 'network'],
    [err(null, 'timeout'), true, 'timeout'],
    [err(null, 'unexpected_response'), true, 'unexpected'],
    // MV96: a 2xx whose body could not be read is a send MagickVoice accepted: asked again under its key.
    [err(200, 'unexpected_response'), true, 'unexpected'],
    [new Error('adapter bug'), true, 'unexpected'],
    ['a string', true, 'unexpected'],
  ] as const)('%s → retryable %s, %s', (error, retryable, cls) => {
    expect(classifySendError(error)).toMatchObject({ retryable, class: cls });
  });

  it('the port\'s own flag is the base: a 4xx it marks retryable tries again, a 5xx it marks final does not', () => {
    const marked = new IntegrationTransportError({ code: 'validation_failed', message: 'x', status: 422, retryable: true });
    const final = new IntegrationTransportError({ code: 'internal_error', message: 'x', status: 502, retryable: false });
    expect(classifySendError(marked).retryable).toBe(true);
    expect(classifySendError(final).retryable).toBe(false);
  });

  it('agrees with the fetch adapter and the SDK: every code the SDK retries, the worker retries', () => {
    // Each code's status and retryable as `@magick-comms/sdk` marks it (MV16, MV38: `conflict`
    // retryable), as the fetch adapter raises it: a code the SDK marks retryable is tried again here.
    const sdk: Record<string, [number, boolean]> = {
      invalid_request: [400, false], unauthenticated: [401, false], insufficient_credits: [402, false],
      permission_denied: [403, false], capability_disabled: [403, false], not_found: [404, false],
      conflict: [409, true], idempotency_key_reused: [409, false], validation_failed: [422, false],
      rate_limited: [429, true], internal_error: [500, true], service_unavailable: [503, true],
    };
    for (const [code, [status, retryable]] of Object.entries(sdk)) {
      const e = new IntegrationTransportError({ code: code as MagickVoiceErrorCode, message: 'x', status, retryable });
      // MV76: the one difference, a 402 on a send (not stored by MagickVoice for its key).
      expect(classifySendError(e).retryable, code).toBe(code === 'insufficient_credits' ? true : retryable);
    }
  });

  it('409 conflict (the same request still in flight there) tries again, whatever the flag; a reused key never does', () => {
    const conflict = new IntegrationTransportError({ code: 'conflict', message: 'x', status: 409, retryable: false });
    const reused = new IntegrationTransportError({ code: 'idempotency_key_reused', message: 'x', status: 409, retryable: true });
    expect(classifySendError(conflict)).toMatchObject({ retryable: true, class: 'conflict' });
    expect(classifySendError(reused)).toMatchObject({ retryable: false, class: 'client_error' });
  });

  it('a paused automation\'s start is final, its reason automation_paused in the server\'s own line, never MagickVoice\'s message (MV148)', () => {
    const paused = new IntegrationTransportError({
      code: 'validation_failed', message: 'This automation is paused. Switch it on before starting a run.', status: 422, retryable: false,
      validationReason: 'automation_paused',
    });
    expect(classifySendError(paused)).toMatchObject({
      retryable: false, class: 'client_error', reason: 'automation_paused',
      detail: 'The MagickVoice automation is paused, so it was not started',
    });
  });

  it('keeps the code as the reason, the message as the detail, and the Retry-After', () => {
    expect(classifySendError(err(429, 'rate_limited', 42))).toEqual({
      retryable: true, class: 'rate_limited', reason: 'rate_limited', detail: 'rate_limited!', retryAfterSeconds: 42,
    });
  });
});

function claimed(over: Partial<ClaimedActionRun> = {}): ClaimedActionRun {
  const id = over.id ?? '11111111-1111-4111-8111-111111111111';
  return {
    id, tenant_id: 't1', account_id: 'a1', action_kind: 'whatsapp_template',
    payload: {
      kind: 'whatsapp_template', connectionId: 'conn_1', to: '+919800000001', templateName: 'payment_thanks', language: 'en',
      variables: { '1': 'Ravi' },
    },
    status: 'sending', reason: null, tries: 1, idempotency_key: `run_${id}`, key_ref: null, send_unclear: false, due_lag_seconds: 0.5, ...over,
  };
}

function repo(runs: ClaimedActionRun[], written = true) {
  const r = {
    claimDue: vi.fn(async () => runs),
    renewLease: vi.fn(async (_id: string, _tries: number, _keyRef: string, _afterStop?: { hours: number; detail: string }):
      Promise<'renewed' | 'fenced' | 'unclear_send_after_stop'> => (written ? 'renewed' : 'fenced')),
    cancelUnclearAfterStop: vi.fn(async (_hours: number, _detail: Record<'whatsapp_template' | 'run_automation', string>, _leaseMs: number) => 0),
    markSent: vi.fn(async () => written),
    bringFirstLookForward: vi.fn(async (_id: string, _at: Date) => written),
    scheduleRetry: vi.fn(async () => written),
    markFailed: vi.fn(async () => written),
    markCancelled: vi.fn(async () => written),
    markAcceptedUnread: vi.fn(async () => written),
    markSkipped: vi.fn(async () => written),
    defer: vi.fn(async () => written),
  } satisfies ActionRunWorkerRepo;
  return r;
}

/** The safety checks passing (their own tests: action-run-safety.test.ts, action-run-safety integration). */
const CLEAR: ActionRunSendSafety = { beforeSend: async () => ({ kind: 'clear' }) };

/** The account's key, as `openKey` answers it. */
const KEY: OpenedIntegrationKey = { kind: 'key', apiKey: 'k', keyRef: 'link_1:1' };

/** MagickVoice's answer to a send: the message `id`, as `status` (queued by default). */
function message(id: string, status = 'queued', failure: { code: string; message: string } | null = null) {
  return {
    id, connection_id: 'conn_1', channel: 'whatsapp', to: '+919800000001', type: 'template',
    template: { name: 'payment_thanks', language: 'en' }, status, failure,
    created_at: '2026-11-29T10:00:00.000Z', updated_at: '2026-11-29T10:00:00.000Z',
    sent_at: null, delivered_at: status === 'delivered' || status === 'read' ? '2026-11-29T10:00:01.000Z' : null,
    read_at: status === 'read' ? '2026-11-29T10:00:02.000Z' : null, failed_at: null,
  };
}

type Send = (key: string, req: unknown) => Promise<{ externalId: string; status?: string; failure?: { code: string; message: string } }>;

/** A port double whose `sendMessage` answers what `send` does as MagickVoice's message. */
function port(send: Send = async () => ({ externalId: 'x' })) {
  return {
    me: vi.fn(), listConnections: vi.fn(), getConnection: vi.fn(), listTemplates: vi.fn(), getTemplate: vi.fn(), getMessage: vi.fn(),
    listAutomations: vi.fn(), getAutomation: vi.fn(), runAutomation: vi.fn(), getAutomationRun: vi.fn(), listEvents: vi.fn(),
    sendMessage: vi.fn(async (key: string, req: unknown) => {
      const a = await send(key, req);
      return { data: message(a.externalId, a.status, a.failure ?? null), requestId: 'req_send_1', replayed: false };
    }),
  };
}

function worker(r: ActionRunWorkerRepo, send: Send, o: {
  key?: OpenedIntegrationKey; enabled?: boolean; maxTries?: number; safety?: ActionRunSendSafety; statusFirstCheckS?: number;
  eventsFlowing?: (tenantId: string, accountId: string) => Promise<boolean>;
  automationWaits?: { known: () => boolean | null; learn: () => Promise<boolean> };
} = {}) {
  const transport = port(send);
  const resolveApiKey = vi.fn(async (_tenantId: string, _accountId: string): Promise<OpenedIntegrationKey> => o.key ?? { kind: 'key', apiKey: 'mv_key', keyRef: 'link_1:1' });
  const isEnabled = vi.fn(async (_tenantId: string, _accountId: string) => o.enabled ?? true);
  const w = new ActionRunWorker({ safety: o.safety ?? CLEAR, transport, resolveApiKey, isEnabled, repo: r, random: () => 0.5, now: () => 1_000_000,
    ...(o.eventsFlowing ? { eventsFlowing: o.eventsFlowing } : {}), ...(o.automationWaits ? { automationWaits: o.automationWaits } : {}) },
    { ...(o.maxTries === undefined ? {} : { maxTries: o.maxTries }), ...(o.statusFirstCheckS === undefined ? {} : { statusFirstCheckS: o.statusFirstCheckS }) });
  return { w, transport, resolveApiKey, isEnabled };
}

describe('ActionRunWorker: the safety checks before the send (MV49–MV55)', () => {
  const RUN_ID = '11111111-1111-4111-8111-111111111111';
  const answer = (v: Awaited<ReturnType<ActionRunSendSafety['beforeSend']>>): ActionRunSendSafety & { beforeSend: ReturnType<typeof vi.fn> } =>
    ({ beforeSend: vi.fn(async () => v) });

  it('a skip is written skipped with its reason and line; no key is opened, nothing sent', async () => {
    const r = repo([claimed()]);
    const safety = answer({ kind: 'skip', reason: 'dnc_listed', detail: 'The number is on the do-not-call list' });
    const { w, transport, resolveApiKey } = worker(r, async () => ({ externalId: 'x' }), { safety });
    expect(await w.tick()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(r.markSkipped).toHaveBeenCalledWith(RUN_ID, 1, 'dnc_listed', 'The number is on the do-not-call list');
    expect(resolveApiKey).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(safety.beforeSend).toHaveBeenCalledWith(expect.objectContaining({ id: RUN_ID }), new Date(1_000_000));
  });

  it('the campaign stopped: cancelled campaign_stopped', async () => {
    const r = repo([claimed()]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { safety: answer({ kind: 'cancel', reason: 'campaign_stopped', detail: 'Campaign stopped' }) });
    expect(await w.tick()).toMatchObject({ cancelled: 1 });
    expect(r.markCancelled).toHaveBeenCalledWith(RUN_ID, 1, 'campaign_stopped', 'Campaign stopped');
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('acts on the verdict for a run whose last send is unclear too: the Stop is passed by the judge, never bypassed here (MV48)', async () => {
    // The judge passes such a run past the Stop and judges the rest (action-run-safety.test.ts); a
    // cancel it still gives is acted on, never overridden into a send with the other checks unread.
    const r = repo([claimed({ tries: 3, send_unclear: true, key_ref: 'link_1:1' })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'msg_replayed' }), { safety: answer({ kind: 'cancel', reason: 'campaign_stopped', detail: 'Campaign stopped' }) });
    expect(await w.tick()).toMatchObject({ sent: 0, cancelled: 1 });
    expect(r.markCancelled).toHaveBeenCalledWith(RUN_ID, 3, 'campaign_stopped', `Campaign stopped. ${EARLIER_SEND_MAY_HAVE_GONE}`);
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('a skip of a run whose last send is unclear: skipped, never resent, its line saying the earlier send may have gone through', async () => {
    const r = repo([claimed({ tries: 3, send_unclear: true, key_ref: 'link_1:1' })]);
    const safety = answer({ kind: 'skip', reason: 'dnc_listed', detail: 'The number is on the do-not-call list' });
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { safety });
    expect(await w.tick()).toMatchObject({ skipped: 1, sent: 0 });
    expect(r.markSkipped).toHaveBeenCalledWith(RUN_ID, 3, 'dnc_listed', 'The number is on the do-not-call list. An earlier try may already have sent this message.');
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it("closingDetail and MV98's line say an automation's start in its own words", () => {
    expect(closingDetail({ send_unclear: true, action_kind: 'run_automation' }, 'Campaign stopped'))
      .toBe(`Campaign stopped. ${EARLIER_START_MAY_HAVE_GONE}`);
    expect(EARLIER_START_MAY_HAVE_GONE).not.toMatch(/message/);
    expect(closingDetail({ send_unclear: true, action_kind: 'run_automation' }, unclearAfterStopDetail(168, 'run_automation')).length)
      .toBeLessThanOrEqual(AGENCY_ACTION_RUN_DETAIL_MAX);
  });

  it('an unclear start on a campaign stopped past the limit is renewed with an automation\'s line (MV98)', async () => {
    const r = repo([claimed({
      action_kind: 'run_automation', tries: 2, send_unclear: true, key_ref: 'link_1:1',
      payload: { kind: 'run_automation', automationId: 'auto_1', eventName: 'call.dispositioned', variables: {} },
    })]);
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    await w.tick();
    expect(r.renewLease).toHaveBeenCalledWith(expect.any(String), 2, 'link_1:1', expect.objectContaining({
      detail: expect.stringMatching(/^Campaign stopped and this automation's earlier start could not be confirmed within .* so it was not started again\. An earlier try may already have started this automation\.$/),
    }));
  });

  it('closingDetail: the line as it is for a definite run; for an unclear one, a sentence added, within the wire\'s cap', () => {
    expect(closingDetail({ send_unclear: false }, 'automations are switched off for this account')).toBe('automations are switched off for this account');
    expect(closingDetail({ send_unclear: true }, "The contact's calling hours have no next opening, so nothing was sent."))
      .toBe(`The contact's calling hours have no next opening, so nothing was sent. ${EARLIER_SEND_MAY_HAVE_GONE}`);
    for (const line of Object.values(ACTION_RUN_SAFETY_DETAIL)) {
      expect(closingDetail({ send_unclear: true }, line).length).toBeLessThanOrEqual(AGENCY_ACTION_RUN_DETAIL_MAX);
    }
    expect(closingDetail({ send_unclear: true }, contactCapDetail(720)).length).toBeLessThanOrEqual(AGENCY_ACTION_RUN_DETAIL_MAX);
  });

  it('a deferral puts the run back at its time, the try given back (the repository\'s defer)', async () => {
    const r = repo([claimed({ tries: 2 })]);
    const until = new Date('2026-11-30T03:30:00.000Z');
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), {
      safety: answer({ kind: 'defer', reason: 'outside_calling_hours', until, detail: "Waiting for the contact's calling hours to open" }),
    });
    expect(await w.tick()).toMatchObject({ deferred: 1, retried: 0 });
    expect(r.defer).toHaveBeenCalledWith(RUN_ID, 2, until, 'outside_calling_hours', "Waiting for the contact's calling hours to open");
    expect(r.scheduleRetry).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('the DNC list unreadable: back with the backoff (a try counted), failed on the last try; never sent', async () => {
    const retry = answer({ kind: 'retry', reason: 'dnc_unavailable', detail: 'x' });
    const r = repo([claimed({ tries: 1 })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { safety: retry });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(RUN_ID, 1, new Date(1_000_000 + 60_000), 'dnc_unavailable', 'x');
    const last = repo([claimed({ tries: 6 })]);
    expect(await worker(last, async () => ({ externalId: 'x' }), { safety: retry }).w.tick()).toMatchObject({ failed: 1 });
    expect(last.markFailed).toHaveBeenCalledWith(RUN_ID, 6, 'dnc_unavailable', 'x');
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('the claim is asked to keep the pace, read per pass; with none it keeps none (MV54)', async () => {
    const r = repo([]);
    let pace = { sendsPerMinute: 7, startsPerMinute: 70 };
    const w = new ActionRunWorker({
      safety: CLEAR, transport: port(), resolveApiKey: vi.fn(), isEnabled: vi.fn(), repo: r, paceLimit: () => pace,
    });
    await w.tick();
    pace = { sendsPerMinute: 3, startsPerMinute: 30 };
    await w.tick();
    expect(r.claimDue.mock.calls.map((c) => (c as unknown[])[2])).toEqual([
      { sendsPerMinute: 7, startsPerMinute: 70 }, { sendsPerMinute: 3, startsPerMinute: 30 },
    ]);
    const bare = repo([]);
    await worker(bare, async () => ({ externalId: 'x' })).w.tick();
    expect((bare.claimDue.mock.calls[0] as unknown[])[2]).toEqual({ sendsPerMinute: null, startsPerMinute: null });
  });

  it('asked after the gate: automations off cancel without a check', async () => {
    const r = repo([claimed()]);
    const safety = answer({ kind: 'clear' });
    const { w } = worker(r, async () => ({ externalId: 'x' }), { safety, enabled: false });
    expect(await w.tick()).toMatchObject({ cancelled: 1 });
    expect(safety.beforeSend).not.toHaveBeenCalled();
  });

  it('a check that throws is the worker\'s own failure: back with the backoff (internal)', async () => {
    const r = repo([claimed()]);
    const safety: ActionRunSendSafety = { beforeSend: async () => { throw new Error('read failed'); } };
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { safety });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(RUN_ID, 1, expect.any(Date), 'internal_error', 'read failed');
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });
});

describe('ActionRunWorker: one run (MV36–MV41)', () => {
  it('sends the payload as a message under the run\'s idempotency key and records MagickVoice\'s id (MV32, MV69, MV70)', async () => {
    const r = repo([claimed({ tries: 3 })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'run_mv_1' }));
    expect(await w.tick()).toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0, cancelled: 0, skipped: 0, deferred: 0, fenced: 0 });
    expect(transport.sendMessage).toHaveBeenCalledWith('mv_key', {
      idempotencyKey: 'run_11111111-1111-4111-8111-111111111111',
      connectionId: 'conn_1', to: '+919800000001',
      template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } },
    });
    // Queued at MagickVoice is the run's sent, followed by the status check a minute later.
    expect(r.markSent).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', 3, 'run_mv_1', {
      requestId: 'req_send_1', status: 'sent', nextCheckAt: new Date(1_000_000 + 60_000),
      deliveredAt: null, readAt: null,
    });
  });

  it('the first status check is due `statusFirstCheckS` after the send, as configured (MV99)', async () => {
    const r = repo([claimed()]);
    await worker(r, async () => ({ externalId: 'm1' }), { statusFirstCheckS: 5 }).w.tick();
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm1', expect.objectContaining({ nextCheckAt: new Date(1_000_000 + 5_000) }));
  });

  it('while events flow for the account the first look is the fallback\'s, 15 minutes on; not flowing, or a read that fails, the full schedule\'s (MV126)', async () => {
    const flowing = vi.fn(async () => true);
    const r = repo([claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })]);
    await worker(r, async () => ({ externalId: 'm1' }), { eventsFlowing: flowing }).w.tick();
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm1', expect.objectContaining({ nextCheckAt: new Date(1_000_000 + 900_000) }));
    expect(flowing).toHaveBeenCalledTimes(1);
    const off = repo([claimed()]);
    await worker(off, async () => ({ externalId: 'm1' }), { eventsFlowing: async () => false }).w.tick();
    expect(off.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm1', expect.objectContaining({ nextCheckAt: new Date(1_000_000 + 60_000) }));
    const broken = repo([claimed()]);
    await worker(broken, async () => ({ externalId: 'm1' }), { eventsFlowing: async () => { throw new Error('db down'); } }).w.tick();
    expect(broken.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm1', expect.objectContaining({ nextCheckAt: new Date(1_000_000 + 60_000) }));
  });

  it('a message MagickVoice answers delivered or read is the run\'s own status; read is not followed (MV70)', async () => {
    const r = repo([claimed()]);
    await worker(r, async () => ({ externalId: 'm1', status: 'delivered' })).w.tick();
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm1', expect.objectContaining({ status: 'delivered', nextCheckAt: expect.any(Date) }));
    const read = repo([claimed()]);
    await worker(read, async () => ({ externalId: 'm2', status: 'read' })).w.tick();
    expect(read.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm2', expect.objectContaining({ status: 'read', nextCheckAt: null }));
  });

  it('a message accepted as failed is failed with the failure\'s reason (MV71)', async () => {
    const r = repo([claimed()]);
    const { w } = worker(r, async () => ({ externalId: 'm1', status: 'failed', failure: { code: 'template_paused', message: 'x' } }));
    expect(await w.tick()).toMatchObject({ failed: 1, sent: 0 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'message_template_paused', 'WhatsApp has paused this template',
      { requestId: 'req_send_1', code: null, retryable: false, externalId: 'm1' });
  });

  it('a 4xx: failed at once, with the code and the message, the answer kept on the run (MV69)', async () => {
    const r = repo([claimed()]);
    const { w } = worker(r, async () => { throw err(422, 'validation_failed'); });
    expect(await w.tick()).toMatchObject({ failed: 1 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'validation_failed', 'validation_failed!', { requestId: null, code: 'validation_failed', retryable: false, unclear: false });
    expect(r.scheduleRetry).not.toHaveBeenCalled();
  });

  it('a 422 with details.reason: that reason, final, the server\'s own line naming the keys (MV68)', async () => {
    const r = repo([claimed()]);
    const refused = new IntegrationTransportError({
      code: 'validation_failed', message: 'MagickVoice text', status: 422, requestId: 'req_9', retryable: true,
      validationReason: 'missing_variables', variables: ['2', 'header.name'],
    });
    const { w } = worker(r, async () => { throw refused; });
    expect(await w.tick()).toMatchObject({ failed: 1, retried: 0 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'missing_variables',
      'The template needs values the rule does not give: 2, header.name', { requestId: 'req_9', code: 'validation_failed', retryable: false, unclear: false });
  });

  it('a 402 is tried again under the same key (MagickVoice does not store it), failed on the last try (MV76)', async () => {
    const r = repo([claimed()]);
    const { w } = worker(r, async () => { throw err(402, 'insufficient_credits'); });
    expect(await w.tick()).toMatchObject({ retried: 1, failed: 0 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), 'insufficient_credits', expect.any(String),
      { requestId: null, code: 'insufficient_credits', retryable: true, unclear: false });
    const last = repo([claimed({ tries: ACTION_RUN_MAX_TRIES })]);
    expect(await worker(last, async () => { throw err(402, 'insufficient_credits'); }).w.tick()).toMatchObject({ failed: 1 });
    expect(last.markFailed).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, 'insufficient_credits', expect.any(String), expect.anything());
  });

  it('every other stored 4xx is final: the key is spent and the payload is never changed under it (MV76)', () => {
    for (const [status, code] of [[400, 'invalid_request'], [401, 'unauthenticated'], [403, 'permission_denied'], [403, 'capability_disabled'], [404, 'not_found'], [422, 'validation_failed']] as const) {
      expect(classifySendError(err(status, code)).retryable, code).toBe(false);
    }
    expect(classifySendError(err(402, 'insufficient_credits'))).toMatchObject({ retryable: true, class: 'insufficient_credits' });
  });

  describe('a run_automation run (MV117, MV118)', () => {
    const DATA = { campaign_id: 'c1', campaign_name: 'Collections', attempt_id: 'att1', trigger: 'call.dispositioned' };
    const autoRun = (over: Partial<ClaimedActionRun> = {}) => claimed({
      action_kind: 'run_automation',
      payload: { kind: 'run_automation', automationId: 'auto_1', eventName: 'call.dispositioned', variables: { name: 'Ravi' }, data: DATA },
      ...over,
    });
    const started = (status = 'queued', error: { code: string; message: string } | null = null) => ({
      data: { id: 'mvrun_1', automation_id: 'auto_1', status, error, created_at: '2026-11-30T10:00:00.000Z', finished_at: null },
      requestId: 'req_run_1', replayed: false,
    });

    it('starts it under the run\'s key with the stored event name, variables and data; sent, MagickVoice\'s run id kept, followed on the fallback (MV127)', async () => {
      const run = autoRun();
      const r = repo([run]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      transport.runAutomation.mockResolvedValue(started());
      expect(await w.tick()).toMatchObject({ sent: 1, failed: 0 });
      expect(transport.runAutomation).toHaveBeenCalledWith('mv_key', {
        idempotencyKey: `run_${run.id}`, automationId: 'auto_1', eventName: 'call.dispositioned', variables: { name: 'Ravi' }, data: DATA,
      });
      expect(transport.sendMessage).not.toHaveBeenCalled();
      expect(r.renewLease).toHaveBeenCalledWith(run.id, 1, 'link_1:1', expect.objectContaining({ hours: expect.any(Number), detail: expect.any(String) }));
      expect(r.markSent).toHaveBeenCalledWith(run.id, 1, 'mvrun_1', { requestId: 'req_run_1', status: 'sent', nextCheckAt: new Date(1_000_000 + 900_000), deliveredAt: null, readAt: null,
        progress: { steps: null, waitingUntil: null, waitLooks: 0 } });
      expect(metrics.sent).toContain('run_automation');
    });

    it('a start whose answer says its steps keeps them; at a wait it is looked at just after it, already finished with a message sent once more (MV169, MV170)', async () => {
      const step = { index: 0, step_id: 's', kind: 'send', channel: 'email', status: 'sent', error_code: null, blank: null, connection_name: 'Acme mail', template_name: null };
      const accepted = async (over: Record<string, unknown>) => {
        const r = repo([autoRun()]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
        const answer = started('running');
        transport.runAutomation.mockResolvedValue({ ...answer, data: { ...answer.data, steps: [step], ...over } } as never);
        await w.tick();
        return (r.markSent.mock.calls[0] as unknown[])[3];
      };
      const until = new Date(1_000_000 + 5 * 86_400_000);
      expect(await accepted({ waiting_until: until.toISOString() })).toMatchObject({
        status: 'sent', nextCheckAt: new Date(until.getTime() + 60_000),
        progress: { steps: [{ index: 0, status: 'sent', channel: 'email' }], waitingUntil: until, waitLooks: 1 },
      });
      expect(await accepted({ status: 'succeeded', finished_at: new Date(1_000_000).toISOString() })).toMatchObject({
        status: 'delivered', nextCheckAt: new Date(1_000_000 + 900_000), progress: { steps: [{ status: 'sent' }], waitingUntil: null, waitLooks: 0 },
      });
    });

    describe('the first look at an automation with a wait (MV172)', () => {
      const EARLY = new Date(1_000_000 + 60_000);
      const minutes = (at: Date | null) => (at === null ? null : (at.getTime() - 1_000_000) / 60_000);
      const steps = (...indexes: number[]) => indexes.map((index) => ({ ...fakeStep, index }));
      const fakeStep = { step_id: null, kind: 'send', channel: 'email', status: 'pending', error_code: null, blank: null, connection_name: null, template_name: null };
      /** One start of an automation whose wait is `known`, or is learned as `learn` says. */
      async function start(known: boolean | null, over: Record<string, unknown> = {}, learn: () => Promise<boolean> = async () => true) {
        const waits = { known: vi.fn(() => known), learn: vi.fn(learn) };
        const r = repo([autoRun()]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { automationWaits: waits });
        const answer = started();
        transport.runAutomation.mockResolvedValue({ ...answer, data: { ...answer.data, steps: steps(0, 2), ...over } } as never);
        const summary = await w.tick();
        await new Promise((resolve) => setImmediate(resolve));
        return { r, waits, transport, summary, first: minutes(((r.markSent.mock.calls[0] as unknown[])[3] as { nextCheckAt: Date | null }).nextCheckAt) };
      }

      it('known to wait: a minute after the start; known not to: 15; neither is asked about', async () => {
        for (const [known, at] of [[true, 1], [false, 15]] as const) {
          const t = await start(known);
          expect(t.first).toBe(at);
          expect(t.waits.known).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'auto_1');
          expect(t.waits.learn).not.toHaveBeenCalled();
          expect(t.r.bringFirstLookForward).not.toHaveBeenCalled();
        }
      });

      it('at its wait, or finished, its own answer says when to look; nothing is asked', async () => {
        for (const known of [true, null]) {
          const waiting = await start(known, { waiting_until: new Date(1_000_000 + 120 * 60_000).toISOString() });
          expect([waiting.first, waiting.waits.learn.mock.calls.length]).toEqual([121, 0]);
          const finished = await start(known, { status: 'succeeded' });
          expect([finished.first, finished.waits.learn.mock.calls.length]).toEqual([null, 0]);
        }
      });

      it('not known: written with the 15 minutes, then learned, and the look brought forward when it waits', async () => {
        const t = await start(null);
        expect(t.first).toBe(15);
        expect(t.waits.learn).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(String), 'auto_1');
        expect(t.r.markSent.mock.invocationCallOrder[0]!).toBeLessThan(t.waits.learn.mock.invocationCallOrder[0]!);
        expect(t.r.bringFirstLookForward).toHaveBeenCalledExactlyOnceWith(autoRun().id, EARLY);
        const straight = await start(null, {}, async () => false);
        expect(straight.r.bringFirstLookForward).not.toHaveBeenCalled();
      });

      it('nothing between its steps, or none reported (an older MagickVoice): no wait to ask about', async () => {
        for (const over of [{ steps: steps(0) }, { steps: steps(0, 1) }, { steps: [] }, { steps: undefined }]) {
          const t = await start(null, over);
          expect([t.first, t.waits.learn.mock.calls.length]).toEqual([15, 0]);
        }
        // A wait before its only step.
        expect((await start(null, { steps: steps(1) })).waits.learn).toHaveBeenCalledTimes(1);
      });

      it('a read that never answers holds up neither the start nor the pass; one that fails keeps the 15 minutes', async () => {
        const hung = await start(null, {}, () => new Promise(() => {}));
        expect(hung.summary).toMatchObject({ sent: 1 });
        for (const learn of [async () => { throw new Error('no answer'); }, () => { throw new Error('no answer'); }]) {
          const t = await start(null, {}, learn);
          expect(t.summary).toMatchObject({ sent: 1 });
          expect(t.first).toBe(15);
          expect(t.r.bringFirstLookForward).not.toHaveBeenCalled();
        }
      });

      it('a start fenced off by another claim learns nothing', async () => {
        const waits = { known: () => null, learn: vi.fn(async () => true) };
        const r = repo([autoRun()]);
        r.markSent.mockResolvedValue(false);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { automationWaits: waits });
        const answer = started();
        transport.runAutomation.mockResolvedValue({ ...answer, data: { ...answer.data, steps: steps(0, 2) } } as never);
        await w.tick();
        expect(waits.learn).not.toHaveBeenCalled();
      });
    });

    it('a run answered already finished is written as its event would write it', async () => {
      for (const [status, expectWrite] of [['succeeded', 'markSent'], ['failed', 'markFailed'], ['cancelled', 'markCancelled']] as const) {
        const r = repo([autoRun()]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
        transport.runAutomation.mockResolvedValue(started(status, status === 'failed' ? { code: 'step_failed', message: 'x' } : null));
        await w.tick();
        expect(r[expectWrite], status).toHaveBeenCalled();
        if (status === 'succeeded') expect((r.markSent.mock.calls[0] as unknown[])[3]).toMatchObject({ status: 'delivered', nextCheckAt: null });
        if (status === 'failed') {
          expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'automation_failed', 'The MagickVoice automation failed (step_failed)',
            expect.objectContaining({ externalId: 'mvrun_1' }));
        }
        if (status === 'cancelled') expect(r.markCancelled).toHaveBeenCalledWith(expect.any(String), 1, 'automation_cancelled', expect.any(String), expect.anything());
      }
    });

    it('a rule holding a value name MagickVoice refuses (a stored dotted name) is skipped rule_invalid, naming it; MagickVoice is never called (MV150)', async () => {
      const r = repo([autoRun({ payload: { kind: 'run_automation', automationId: 'auto_1', eventName: 'call.dispositioned', variables: { name: 'Ravi', 'header.name': 'x' }, data: DATA } })]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      expect(await w.tick()).toMatchObject({ skipped: 1, sent: 0 });
      expect(transport.runAutomation).not.toHaveBeenCalled();
      expect(r.markSkipped).toHaveBeenCalledWith(expect.any(String), 1, 'rule_invalid',
        "MagickVoice takes value names of letters, numbers and _ only, so the automation was not started. Give the value a new name in the rule: 'header.name'");
      expect(JSON.stringify(r.markSkipped.mock.calls)).not.toContain('Ravi');
      expect(automationNamesRefused({ variables: { a_1: '', 'a.b': '', 'button.0.code': '', ['x'.repeat(65)]: '' } })).toEqual(['a.b', 'button.0.code', 'x'.repeat(65)]);
      expect(automationNamesRefusedDetail(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toContain("Give each value a new name in the rule: 'a', 'b', 'c' and 4 more");
    });

    it('the MV150 line stays within the run log\'s detail limit with five 64-character names, the instruction whole and before the names', () => {
      const names = Array.from({ length: 5 }, (_, i) => `${String(i)}.${'n'.repeat(62)}`);
      expect(names.every((n) => n.length === 64)).toBe(true);
      const line = automationNamesRefusedDetail(names);
      expect(line.length).toBeLessThanOrEqual(AGENCY_ACTION_RUN_DETAIL_MAX);
      const instruction = 'Give each value a new name in the rule';
      expect(line.slice(0, AGENCY_ACTION_RUN_DETAIL_MAX)).toContain(instruction);
      // Everything after the instruction is the names: each cut to 24 characters, three shown, the rest counted.
      expect(line.slice(line.indexOf(instruction) + instruction.length)).toBe(`: '0.${'n'.repeat(21)}…', '1.${'n'.repeat(21)}…', '2.${'n'.repeat(21)}…' and 2 more`);
    });

    it('a start answered already cancelled because the automation did nothing says why (MV149)', async () => {
      for (const [code, reason] of [['event_not_accepted', 'automation_event_not_accepted'], ['conditions_not_met', 'automation_conditions_not_met']] as const) {
        const r = repo([autoRun()]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
        transport.runAutomation.mockResolvedValue(started('cancelled', { code, message: 'MagickVoice text' }));
        await w.tick();
        expect(r.markCancelled, code).toHaveBeenCalledWith(expect.any(String), 1, reason, expect.stringContaining('so it did nothing'), expect.objectContaining({ externalId: 'mvrun_1' }));
      }
    });

    it('its failures are a send\'s: a 5xx tried again under the same key, a 422 final, a 404 final', async () => {
      const cases: Array<[InstanceType<typeof IntegrationTransportError>, 'retried' | 'failed', string]> = [
        [err(503, 'service_unavailable'), 'retried', 'service_unavailable'],
        [err(422, 'validation_failed'), 'failed', 'validation_failed'],
        [err(404, 'not_found'), 'failed', 'not_found'],
      ];
      for (const [e, outcome, reason] of cases) {
        const r = repo([autoRun()]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
        transport.runAutomation.mockRejectedValue(e);
        expect(await w.tick(), reason).toMatchObject({ [outcome]: 1 });
        const write = outcome === 'retried' ? r.scheduleRetry : r.markFailed;
        expect((write.mock.calls[0] as unknown[])[outcome === 'retried' ? 3 : 2], reason).toBe(reason);
      }
    });

    it('MV81 holds: a start whose last try was unclear is never made again under a replaced key', async () => {
      const r = repo([autoRun({ tries: 2, send_unclear: true, key_ref: 'link_1:1' })]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { key: { kind: 'key', apiKey: 'new_key', keyRef: 'link_1:2' } });
      expect(await w.tick()).toMatchObject({ failed: 1 });
      expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 2, 'key_rotated_after_unclear_send', KEY_ROTATED_DETAIL.run_automation);
      expect(KEY_ROTATED_DETAIL.run_automation).toContain("automation's start");
      expect(transport.runAutomation).not.toHaveBeenCalled();
    });

    it('a start claimed again before it is made is fenced: nothing started (the renewal\'s answer, MV36)', async () => {
      const r = repo([autoRun()], false);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      expect(await w.tick()).toMatchObject({ fenced: 1, sent: 0 });
      expect(transport.runAutomation).not.toHaveBeenCalled();
    });

    it('an unclear start on a campaign stopped past the limit is cancelled by the renewal: nothing started (MV98)', async () => {
      const r = repo([autoRun({ tries: 2, send_unclear: true, key_ref: 'link_1:1' })]);
      r.renewLease.mockResolvedValue('unclear_send_after_stop');
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      expect(await w.tick()).toMatchObject({ cancelled: 1, sent: 0 });
      expect(transport.runAutomation).not.toHaveBeenCalled();
    });

    it('a start accepted whose answer is never read says so in an automation\'s words (MV96)', async () => {
      const r = repo([autoRun({ tries: ACTION_RUN_MAX_TRIES })]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      transport.runAutomation.mockRejectedValue(new IntegrationTransportError({ code: 'unexpected_response', message: 'unreadable', status: 202, retryable: true, requestId: 'req_u' }));
      expect(await w.tick()).toMatchObject({ sent: 1, failed: 0 });
      expect(r.markAcceptedUnread).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, 'req_u', ACCEPTED_UNREAD_AUTOMATION_DETAIL);
      expect(ACCEPTED_UNREAD_AUTOMATION_DETAIL).not.toMatch(/message/);
    });

    it('a start answered failed at once is counted failed, not sent, as a message accepted and failed is', async () => {
      const r = repo([autoRun()]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      transport.runAutomation.mockResolvedValue(started('failed', { code: 'step_failed', message: 'x' }));
      metrics.sent.length = 0;
      metrics.emitted.length = 0;
      expect(await w.tick()).toMatchObject({ failed: 1, sent: 0 });
      expect(metrics.sent).not.toContain('run_automation');
      expect(metrics.emitted).toContain('failed');
    });

    it('a stored payload that is not a whole automation start is never started: rule_invalid', async () => {
      for (const payload of [
        { kind: 'run_automation', automationId: '', eventName: 'call.dispositioned', variables: {} },
        { kind: 'run_automation', automationId: 'a', eventName: 'call.dispositioned', variables: { x: ' ' } },
        { kind: 'run_automation', automationId: 'a', eventName: 'call.dispositioned', variables: {}, data: [1] },
        { kind: 'whatsapp_template' },
      ]) {
        const r = repo([autoRun({ payload })]);
        const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
        expect(await w.tick(), JSON.stringify(payload)).toMatchObject({ failed: 1 });
        expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'rule_invalid', expect.any(String));
        expect(transport.runAutomation).not.toHaveBeenCalled();
      }
    });
  });

  it('a stored payload that is not a whole WhatsApp message, or holds a blank value, is never sent (MV27)', async () => {
    for (const payload of [
      { kind: 'whatsapp_template', connectionId: 'c', to: '+919800000001', templateName: 't', language: 'en', variables: { '1': '  ' } },
      { kind: 'whatsapp_template', connectionId: 'c', to: '', templateName: 't', language: 'en', variables: {} },
      {},
    ]) {
      const r = repo([claimed({ payload })]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      expect(await w.tick(), JSON.stringify(payload)).toMatchObject({ failed: 1 });
      expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'rule_invalid', expect.any(String));
      expect(transport.sendMessage).not.toHaveBeenCalled();
    }
  });

  it.each([
    // MV81: a 5xx, no connection or a timeout leaves the send unclear (it may have landed); a 429 does not.
    [err(500, 'internal_error'), 60_000, true],
    [err(429, 'rate_limited', 300), 300_000, false],
    [err(null, 'connection_error'), 60_000, true],
    [err(null, 'timeout'), 60_000, true],
  ])('%s on the first try: back to pending after the backoff', async (error, delay, unclear) => {
    const r = repo([claimed()]);
    const { w } = worker(r, async () => { throw error; });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + delay), error.code, error.message,
      { requestId: null, code: error.code, retryable: true, unclear });
  });

  it('a send whose outcome was unclear is never made again under a replaced key (MV81)', async () => {
    const run = claimed({ tries: 2, send_unclear: true, key_ref: 'link_1:1' });
    const r = repo([run]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { key: { kind: 'key', apiKey: 'new_key', keyRef: 'link_1:2' } });
    expect(await w.tick()).toMatchObject({ failed: 1, sent: 0 });
    expect(r.markFailed).toHaveBeenCalledWith(run.id, 2, 'key_rotated_after_unclear_send',
      "The MagickVoice key was replaced while this message's send was unclear, so it was not sent again to avoid a duplicate");
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(r.renewLease).not.toHaveBeenCalled();
    // The same key: sent again under the same Idempotency-Key, which MagickVoice replays.
    const same = repo([claimed({ tries: 2, send_unclear: true, key_ref: 'link_1:1' })]);
    expect(await worker(same, async () => ({ externalId: 'x' })).w.tick()).toMatchObject({ sent: 1 });
    // A definite previous answer under the old key: the new key may send (nothing was sent before).
    const definite = repo([claimed({ tries: 2, send_unclear: false, key_ref: 'link_1:1' })]);
    expect(await worker(definite, async () => ({ externalId: 'x' }), { key: { kind: 'key', apiKey: 'new_key', keyRef: 'link_1:2' } }).w.tick()).toMatchObject({ sent: 1 });
    expect(definite.renewLease).toHaveBeenCalledWith(expect.any(String), 2, 'link_1:2', expect.anything());
  });

  it('which failures leave a send unclear (MV81, MV97)', () => {
    // MV97: a connection never made sent nothing; one whose fate is unknown may have.
    expect(sendMayHaveLanded(new IntegrationTransportError({ code: 'connection_error', message: 'x', retryable: true, requestSent: false }))).toBe(false);
    expect(sendMayHaveLanded(new IntegrationTransportError({ code: 'connection_error', message: 'x', retryable: true, requestSent: null }))).toBe(true);
    expect(sendMayHaveLanded(err(null, 'timeout'))).toBe(true);
    expect(sendMayHaveLanded(err(null, 'connection_error'))).toBe(true);
    expect(sendMayHaveLanded(err(503, 'service_unavailable'))).toBe(true);
    expect(sendMayHaveLanded(err(409, 'conflict'))).toBe(true);
    expect(sendMayHaveLanded(err(200, 'unexpected_response'))).toBe(true);
    for (const [status, code] of [[402, 'insufficient_credits'], [429, 'rate_limited'], [422, 'validation_failed'], [404, 'not_found'], [409, 'idempotency_key_reused'], [401, 'unauthenticated']] as const) {
      expect(sendMayHaveLanded(err(status, code)), code).toBe(false);
    }
  });

  it('a 2xx whose answer cannot be read is accepted: tried again under the same key, never failed (MV96)', async () => {
    const unread = new IntegrationTransportError({ code: 'unexpected_response', message: 'MagickVoice answered 201 with a body that is not a message', status: 201, requestId: 'req_u', retryable: true });
    const r = repo([claimed()]);
    const { w, transport } = worker(r, async () => { throw unread; });
    expect(await w.tick()).toMatchObject({ retried: 1, failed: 0 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), 'unexpected_response', unread.message,
      { requestId: 'req_u', code: 'unexpected_response', retryable: true, unclear: true });
    expect((transport.sendMessage.mock.calls[0]![1] as { idempotencyKey: string }).idempotencyKey).toBe('run_11111111-1111-4111-8111-111111111111');
    // Marked final by an adapter, it is still tried again: the decision is the worker's.
    expect(classifySendError(new IntegrationTransportError({ code: 'unexpected_response', message: 'x', status: 200, retryable: false })).retryable).toBe(true);
    // The replay on the next try reads, and the run is sent with its id.
    const next = repo([claimed({ tries: 2, send_unclear: true, key_ref: 'link_1:1' })]);
    expect(await worker(next, async () => ({ externalId: 'msg_replayed' })).w.tick()).toMatchObject({ sent: 1 });
    expect(next.markSent).toHaveBeenCalledWith(expect.any(String), 2, 'msg_replayed', expect.anything());
    // Unreadable on the last try too: sent, its id unknown, not followed; never failed.
    const last = repo([claimed({ tries: ACTION_RUN_MAX_TRIES })]);
    expect(await worker(last, async () => { throw unread; }).w.tick()).toMatchObject({ sent: 1, failed: 0 });
    expect(last.markAcceptedUnread).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, 'req_u', ACCEPTED_UNREAD_DETAIL);
    expect(last.markFailed).not.toHaveBeenCalled();
  });

  it('a retryable failure on the last try: failed, keeping its code', async () => {
    const r = repo([claimed({ tries: ACTION_RUN_MAX_TRIES })]);
    const { w } = worker(r, async () => { throw err(503, 'service_unavailable'); });
    expect(await w.tick()).toMatchObject({ failed: 1 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, 'service_unavailable', 'service_unavailable!', expect.objectContaining({ code: 'service_unavailable' }));
  });

  it('claimed again past the last try (its sender died mid-send): failed tries_exhausted without a send, never the reason it carries', async () => {
    for (const reason of ['timeout', 'outside_calling_hours', 'pace_limited', null]) {
      const r = repo([claimed({ tries: ACTION_RUN_MAX_TRIES + 1, reason, send_unclear: true })]);
      const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
      expect(await w.tick()).toMatchObject({ failed: 1 });
      expect(transport.sendMessage).not.toHaveBeenCalled();
      expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES + 1, 'tries_exhausted', triesExhaustedDetail(ACTION_RUN_MAX_TRIES));
    }
    expect(triesExhaustedDetail(6)).toBe('Its last send (6) did not finish, so it may or may not have gone through; it is not sent again');
  });

  it('automations off for a run whose last send is unclear: cancelled, its line saying the earlier send may have gone through', async () => {
    const r = repo([claimed({ send_unclear: true })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { enabled: false });
    expect(await w.tick()).toMatchObject({ cancelled: 1 });
    expect(r.markCancelled).toHaveBeenCalledWith(expect.any(String), 1, 'automations_disabled',
      'Automations are switched off for this account. An earlier try may already have sent this message.');
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('automations off for the tenant: cancelled, no key read, nothing sent', async () => {
    const r = repo([claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })]);
    const { w, transport, resolveApiKey, isEnabled } = worker(r, async () => ({ externalId: 'x' }), { enabled: false });
    expect(await w.tick()).toMatchObject({ cancelled: 2 });
    expect(r.markCancelled).toHaveBeenCalledWith(expect.any(String), 1, 'automations_disabled', expect.any(String));
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(resolveApiKey).not.toHaveBeenCalled();
    // Asked once per tenant in a pass.
    expect(isEnabled).toHaveBeenCalledTimes(1);
  });

  it('the gate is per tenant AND account: an account the flag is off for is cancelled, its neighbour sends', async () => {
    const off = claimed({ id: '22222222-2222-4222-8222-222222222222', account_id: 'acct-off' });
    const r = repo([claimed(), off]);
    const { w, transport, isEnabled } = worker(r, async () => ({ externalId: 'x' }));
    isEnabled.mockImplementation(async (_tenantId: string, accountId: string) => accountId !== 'acct-off');
    expect(await w.tick()).toMatchObject({ sent: 1, cancelled: 1 });
    expect(isEnabled).toHaveBeenCalledWith(off.tenant_id, 'acct-off');
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);
    expect(r.markCancelled).toHaveBeenCalledWith(off.id, 1, 'automations_disabled', expect.any(String));
  });

  it('no link for the account: failed at once, nothing sent (MV41)', async () => {
    const r = repo([claimed()]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { key: { kind: 'not_linked' } });
    expect(await w.tick()).toMatchObject({ failed: 1 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), 1, 'integration_not_linked', 'this account is not connected to MagickVoice');
    expect(r.scheduleRetry).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['link_failed', 'integration_link_failed', 'Settings › Integrations'],
    ['key_unreadable', 'integration_key_unreadable', 'could not be read'],
  ] as const)('%s: back to pending after the backoff, nothing sent (MV41)', async (kind, reason, words) => {
    const r = repo([claimed()]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { key: { kind } });
    expect(await w.tick()).toMatchObject({ retried: 1, failed: 0 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), reason, expect.stringContaining(words));
    expect(r.markFailed).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['link_failed', 'integration_link_failed'],
    ['key_unreadable', 'integration_key_unreadable'],
  ] as const)('%s on the last try: failed with its own reason, never integration_not_linked (MV41)', async (kind, reason) => {
    const r = repo([claimed({ tries: ACTION_RUN_MAX_TRIES })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }), { key: { kind } });
    expect(await w.tick()).toMatchObject({ failed: 1, retried: 0 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, reason, expect.any(String));
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('a run retried while its link is failed sends once the link is connected again (MV41)', async () => {
    const r = repo([claimed({ tries: 1 })]);
    const { w, transport, resolveApiKey } = worker(r, async () => ({ externalId: 'run_mv_9' }));
    resolveApiKey.mockResolvedValueOnce({ kind: 'link_failed' });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(transport.sendMessage).not.toHaveBeenCalled();
    // The admin fixes MagickVoice and re-checks the link: the next claim (try 2) sends.
    r.claimDue.mockResolvedValueOnce([claimed({ tries: 2 })]);
    expect(await w.tick()).toMatchObject({ sent: 1 });
    expect(transport.sendMessage).toHaveBeenCalledWith('mv_key', expect.objectContaining({ idempotencyKey: 'run_11111111-1111-4111-8111-111111111111' }));
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 2, 'run_mv_9', expect.objectContaining({ status: 'sent' }));
  });

  it('a worker given more tries than six keeps trying past the sixth (its maxTries, not the default)', async () => {
    const r = repo([claimed({ tries: 6 })]);
    const { w } = worker(r, async () => { throw err(503, 'service_unavailable'); }, { maxTries: 8 });
    expect(await w.tick()).toMatchObject({ retried: 1, failed: 0 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 6, new Date(1_000_000 + 1_800_000), 'service_unavailable', 'service_unavailable!', expect.anything());

    const last = repo([claimed({ tries: 8 })]);
    const { w: w2 } = worker(last, async () => { throw err(503, 'service_unavailable'); }, { maxTries: 8 });
    expect(await w2.tick()).toMatchObject({ retried: 0, failed: 1 });

    const short = repo([claimed({ tries: 2 })]);
    const { w: w3 } = worker(short, async () => { throw err(503, 'service_unavailable'); }, { maxTries: 2 });
    expect(await w3.tick()).toMatchObject({ retried: 0, failed: 1 });
  });

  it('a 409 conflict is tried again after the backoff (MV38)', async () => {
    const r = repo([claimed()]);
    const { w } = worker(r, async () => { throw err(409, 'conflict'); });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), 'conflict', 'conflict!', expect.anything());
  });

  it('renews the lease right before the send; a run claimed again meanwhile is not sent (MV36)', async () => {
    const r = repo([claimed({ tries: 2 })]);
    const order: string[] = [];
    r.renewLease.mockImplementation(async () => { order.push('renew'); return 'renewed'; });
    const { w } = worker(r, async () => { order.push('send'); return { externalId: 'x' }; });
    await w.tick();
    expect(order).toEqual(['renew', 'send']);
    expect(r.renewLease).toHaveBeenCalledWith(expect.any(String), 2, 'link_1:1', expect.anything());

    const lost = repo([claimed()]);
    lost.renewLease.mockResolvedValue('fenced');
    const { w: w2, transport } = worker(lost, async () => ({ externalId: 'x' }));
    expect(await w2.tick()).toMatchObject({ fenced: 1, sent: 0 });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('the renewal is MV98\'s last word: past the limit it cancels the run and nothing is sent', async () => {
    const run = claimed({ tries: 2, send_unclear: true, key_ref: 'link_1:1' });
    const r = repo([run]);
    r.renewLease.mockResolvedValue('unclear_send_after_stop');
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
    metrics.emitted.length = 0;
    expect(await w.tick()).toMatchObject({ cancelled: 1, sent: 0, fenced: 0 });
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(r.markSent).not.toHaveBeenCalled();
    // The limit and the whole line go with the renewal, so the statement can close the run itself.
    expect(r.renewLease).toHaveBeenCalledWith(run.id, 2, 'link_1:1', { hours: 24, detail: 'Campaign stopped and this message\'s earlier send could not be confirmed within 24 hours, so it was not sent again. An earlier try may already have sent this message.' });
    expect(metrics.emitted).toContain('cancelled');
  });

  it('a send past its deadline is a timeout, tried again; the pass does not hang on it', async () => {
    const r = repo([claimed()]);
    const transport = port(() => new Promise<never>(() => {}));
    const w = new ActionRunWorker(
      { safety: CLEAR, transport, resolveApiKey: async () => KEY, isEnabled: async () => true, repo: r, random: () => 0.5, now: () => 1_000_000 },
      { sendTimeoutMs: 20 },
    );
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), 'timeout', expect.stringContaining('20 ms'), expect.anything());
  });

  it.each([
    ['the gate', { isEnabled: async () => { throw new Error('flags down'); } }],
    ['the key', { resolveApiKey: async () => { throw new Error('vault down'); } }],
  ])('%s throwing puts the run back after the backoff, class internal, fenced (MV36)', async (_label, over) => {
    const r = repo([claimed()]);
    const transport = port();
    const w = new ActionRunWorker({
      safety: CLEAR, transport, resolveApiKey: async () => KEY, isEnabled: async () => true, repo: r, random: () => 0.5, now: () => 1_000_000, ...over,
    });
    expect(await w.tick()).toMatchObject({ retried: 1 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, new Date(1_000_000 + 60_000), 'internal_error', expect.any(String));
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('markSent throwing after a send puts the run back (the next try sends under the same key)', async () => {
    const r = repo([claimed()]);
    r.markSent.mockRejectedValueOnce(new Error('db gone'));
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    expect(await w.tick()).toMatchObject({ retried: 1, sent: 0 });
    expect(r.scheduleRetry).toHaveBeenCalledWith(expect.any(String), 1, expect.any(Date), 'internal_error', 'db gone');
  });

  it('an internal failure on the last try fails the run', async () => {
    const r = repo([claimed({ tries: ACTION_RUN_MAX_TRIES })]);
    const { w } = worker(r, async () => ({ externalId: 'x' }), {});
    r.renewLease.mockRejectedValueOnce(new Error('db gone'));
    expect(await w.tick()).toMatchObject({ failed: 1 });
    expect(r.markFailed).toHaveBeenCalledWith(expect.any(String), ACTION_RUN_MAX_TRIES, 'internal_error', 'db gone');
  });

  it('a gate that failed is asked again for the tenant\'s next run, not answered from the cache', async () => {
    const r = repo([claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })]);
    const isEnabled = vi.fn().mockRejectedValueOnce(new Error('flags down')).mockResolvedValue(true);
    const transport = port();
    const w = new ActionRunWorker({ safety: CLEAR, transport, resolveApiKey: async () => KEY, isEnabled, repo: r });
    expect(await w.tick()).toMatchObject({ retried: 1, sent: 1 });
    expect(isEnabled).toHaveBeenCalledTimes(2);
  });

  it('stop() waits at most its bound for a pass in flight', async () => {
    const r = repo([claimed()]);
    const transport = port(() => new Promise<never>(() => {}));
    const w = new ActionRunWorker(
      { safety: CLEAR, transport, resolveApiKey: async () => KEY, isEnabled: async () => true, repo: r },
      { sendTimeoutMs: 60_000, stopWaitMs: 30 },
    );
    void w.tick();
    await vi.waitFor(() => expect(transport.sendMessage).toHaveBeenCalled());
    const started = Date.now();
    await w.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('asks the safety checks for the whole batch once, and counts each send it made on (forPass, noteSent)', async () => {
    const runs = [claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })];
    const noteSent = vi.fn();
    const beforeSend = vi.fn(async () => ({ kind: 'clear' as const }));
    const forPass = vi.fn(async () => ({ beforeSend, noteSent }));
    const r = repo(runs);
    const { w } = worker(r, async () => ({ externalId: 'x' }), { safety: { beforeSend: async () => { throw new Error('not per run'); }, forPass } });
    expect(await w.tick()).toMatchObject({ sent: 2 });
    expect(forPass).toHaveBeenCalledTimes(1);
    expect(forPass).toHaveBeenCalledWith(runs);
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(noteSent).toHaveBeenCalledTimes(2);
  });

  it('sends the accounts side by side and each account\'s runs in order: a slow account holds up only its own', async () => {
    const slowA1 = claimed({ id: 'a1a1a1a1-0000-4000-8000-000000000001' });
    const nextA1 = claimed({ id: 'a1a1a1a1-0000-4000-8000-000000000002' });
    const a2 = claimed({ id: 'a2a2a2a2-0000-4000-8000-000000000001', account_id: 'a2' });
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const r = repo([slowA1, nextA1, a2]);
    const { w } = worker(r, async (_key, req) => {
      const id = (req as { idempotencyKey: string }).idempotencyKey.slice(4);
      order.push(`start ${id}`);
      if (id === slowA1.id) await held;
      order.push(`end ${id}`);
      return { externalId: id };
    });
    const pass = w.tick();
    await vi.waitFor(() => expect(order).toContain(`end ${a2.id}`));
    // The other account sent while the first's send was held; the first's next run waited for it.
    expect(order).not.toContain(`start ${nextA1.id}`);
    release();
    expect(await pass).toMatchObject({ sent: 3 });
    expect(order.indexOf(`end ${slowA1.id}`)).toBeLessThan(order.indexOf(`start ${nextA1.id}`));
  });

  it('a write refused by the fence is counted, never retried', async () => {
    const r = repo([claimed()], false);
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    expect(await w.tick()).toMatchObject({ sent: 0, fenced: 1 });
  });

  it('a claim that fails, or a run that throws, never throws out of the pass', async () => {
    const broken = repo([]);
    broken.claimDue.mockRejectedValueOnce(new Error('db down'));
    expect(await worker(broken, async () => ({ externalId: 'x' })).w.tick()).toMatchObject({ claimed: 0 });
    const r = repo([claimed()]);
    r.markSent.mockRejectedValueOnce(new Error('db gone'));
    r.scheduleRetry.mockRejectedValueOnce(new Error('still gone'));
    // Neither write lands: the pass still answers, and the lease is the last resort.
    expect(await worker(r, async () => ({ externalId: 'x' })).w.tick()).toMatchObject({ claimed: 1, sent: 0, fenced: 1 });
  });

  it('one pass at a time: a tick while one runs is answered by it', async () => {
    let release!: () => void;
    const r = repo([claimed()]);
    const { w } = worker(r, () => new Promise((resolve) => { release = () => resolve({ externalId: 'x' }); }));
    const a = w.tick();
    const b = w.tick();
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    expect(await a).toBe(await b);
    expect(r.claimDue).toHaveBeenCalledTimes(1);
  });
});

describe('ActionRunWorker: a metric that throws (MV36)', () => {
  afterEach(() => { metrics.faults.clear(); metrics.sent.length = 0; });

  it('a claim metric that throws does not reject the pass, and every run claimed is still handled', async () => {
    metrics.faults.add('claimed');
    const r = repo([claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })]);
    const { w, transport } = worker(r, async () => ({ externalId: 'x' }));
    await expect(w.tick()).resolves.toEqual({ claimed: 2, sent: 2, retried: 0, failed: 0, cancelled: 0, skipped: 0, deferred: 0, fenced: 0 });
    expect(transport.sendMessage).toHaveBeenCalledTimes(2);
    expect(r.markSent).toHaveBeenCalledTimes(2);
  });

  it('a sent metric that throws leaves an accepted run sent: no retry, no second send', async () => {
    metrics.faults.add('sent');
    const r = repo([claimed()]);
    const { w, transport } = worker(r, async () => ({ externalId: 'run_mv_1' }));
    expect(await w.tick()).toMatchObject({ sent: 1, retried: 0, failed: 0 });
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'run_mv_1', expect.anything());
    expect(r.scheduleRetry).not.toHaveBeenCalled();
    expect(r.markFailed).not.toHaveBeenCalled();
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('the sent metric counts only a run whose markSent landed', async () => {
    const r = repo([claimed(), claimed({ id: '22222222-2222-4222-8222-222222222222' })]);
    r.markSent.mockResolvedValueOnce(false);
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    expect(await w.tick()).toMatchObject({ sent: 1, fenced: 1 });
    expect(metrics.sent).toEqual(['whatsapp_template']);
  });

  it.each([
    ['failed', () => { throw err(422, 'validation_failed'); }, { failed: 1 }],
    ['retried', () => { throw err(503, 'service_unavailable'); }, { retried: 1 }],
  ] as const)('a %s metric that throws does not change the run\'s outcome', async (name, send, outcome) => {
    metrics.faults.add(name);
    const r = repo([claimed()]);
    const { w } = worker(r, async () => send());
    await expect(w.tick()).resolves.toMatchObject(outcome);
    // The send's own failure is written, not an internal retry over it.
    expect(r.scheduleRetry).not.toHaveBeenCalledWith(expect.any(String), expect.any(Number), expect.any(Date), 'internal_error', expect.anything());
    expect(r.scheduleRetry).not.toHaveBeenCalledWith(expect.any(String), expect.any(Number), expect.any(Date), 'internal_error', expect.anything(), expect.anything());
  });

  it.each([
    ['skipped', { kind: 'skip', reason: 'dnc_listed', detail: 'x' }],
    ['cancelled', { kind: 'cancel', reason: 'campaign_stopped', detail: 'x' }],
    ['deferred', { kind: 'defer', reason: 'outside_calling_hours', until: new Date(2_000_000), detail: 'x' }],
  ] as const)('a %s write refused by the fence counts no metric; one that lands counts one', async (name, verdict) => {
    metrics.emitted.length = 0;
    const safety: ActionRunSendSafety = { beforeSend: async () => verdict as never };
    await worker(repo([claimed()], false), async () => ({ externalId: 'x' }), { safety }).w.tick();
    expect(metrics.emitted.filter((m) => m === name)).toEqual([]);
    await worker(repo([claimed()]), async () => ({ externalId: 'x' }), { safety }).w.tick();
    expect(metrics.emitted.filter((m) => m === name)).toEqual([name]);
  });

  it.each([
    ['accepted then failed', claimed(), async () => ({ externalId: 'm', status: 'failed', failure: { code: 'recipient_unavailable', message: 'x' } }), 'failed'],
    ['a final 4xx', claimed(), async () => { throw err(404, 'not_found'); }, 'failed'],
    ['a retry', claimed(), async () => { throw err(503, 'service_unavailable'); }, 'retried'],
  ] as const)('%s: no metric while the write is fenced', async (_what, run, send, name) => {
    metrics.emitted.length = 0;
    await worker(repo([run], false), send as Send).w.tick();
    expect(metrics.emitted.filter((m) => m === name)).toEqual([]);
  });

  it('a cancelled metric that throws still cancels the run', async () => {
    metrics.faults.add('cancelled');
    const r = repo([claimed()]);
    const { w } = worker(r, async () => ({ externalId: 'x' }), { enabled: false });
    await expect(w.tick()).resolves.toMatchObject({ cancelled: 1 });
    expect(r.markCancelled).toHaveBeenCalledWith(expect.any(String), 1, 'automations_disabled', expect.any(String));
  });
});

describe('ActionRunWorker: the unclear sends after a Stop (MV98)', () => {
  it('every pass first closes the waiting unclear sends past the limit, with the whole line, and counts them', async () => {
    const r = repo([]);
    r.cancelUnclearAfterStop.mockResolvedValue(2);
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    metrics.emitted.length = 0;
    // Not claimed, so not in the pass's summary; counted on the cancelled metric.
    expect(await w.tick()).toEqual({ claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0, skipped: 0, deferred: 0, fenced: 0 });
    expect(r.cancelUnclearAfterStop).toHaveBeenCalledWith(24, {
      whatsapp_template: 'Campaign stopped and this message\'s earlier send could not be confirmed within 24 hours, so it was not sent again. An earlier try may already have sent this message.',
      run_automation: 'Campaign stopped and this automation\'s earlier start could not be confirmed within 24 hours, so it was not started again. An earlier try may already have started this automation.',
    }, ACTION_RUN_LEASE_MS);
    expect(r.cancelUnclearAfterStop.mock.invocationCallOrder[0]!).toBeLessThan(r.claimDue.mock.invocationCallOrder[0]!);
    expect(metrics.emitted).toContain('cancelled');
  });

  it('the limit is the worker\'s option when given (a test\'s), and the line says it; the lease is the worker\'s own', async () => {
    const r = repo([]);
    await new ActionRunWorker({ safety: CLEAR, transport: port(), resolveApiKey: vi.fn(), isEnabled: vi.fn(), repo: r }, { unclearAfterStopHours: 1 }).tick();
    expect(r.cancelUnclearAfterStop).toHaveBeenCalledWith(1, expect.objectContaining({
      whatsapp_template: expect.stringMatching(/^Campaign stopped and this message's earlier send could not be confirmed within an hour, so it was not sent again\. /),
    }), ACTION_RUN_LEASE_MS);
  });

  it('a sweep that throws does not stop the pass', async () => {
    const r = repo([claimed()]);
    r.cancelUnclearAfterStop.mockRejectedValue(new Error('db gone'));
    const { w } = worker(r, async () => ({ externalId: 'x' }));
    expect(await w.tick()).toMatchObject({ claimed: 1, sent: 1 });
  });
});

describe('startAutomationWorker (bootstrap)', () => {
  it('without its injections it starts nothing', async () => {
    const stop = startAutomationWorker(null);
    await expect(stop()).resolves.toBeUndefined();
  });

  it('the events sweep is started with them, and not with eventsSweepSeconds 0 (MV128)', async () => {
    const { IntegrationEventSweep } = await import('../../../../src/agency/integrations/integration-event-sweep.js');
    const start = vi.spyOn(IntegrationEventSweep.prototype, 'start');
    try {
      const deps = () => ({ safety: CLEAR, transport: port(), resolveApiKey: vi.fn(), isEnabled: vi.fn(), repo: repo([]) });
      await startAutomationWorker(deps(), null, { statusFirstCheckSeconds: 60, eventsSweepSeconds: 0 })();
      expect(start).not.toHaveBeenCalled();
      await startAutomationWorker(deps(), null, { statusFirstCheckSeconds: 60, eventsSweepSeconds: 60 })();
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore();
    }
  });

  it('with them it runs a pass now and stops cleanly', async () => {
    const r = repo([]);
    const stop = startAutomationWorker({ safety: CLEAR, transport: port(), resolveApiKey: vi.fn(), isEnabled: vi.fn(), repo: r });
    await vi.waitFor(() => expect(r.claimDue).toHaveBeenCalled());
    await stop();
  });

  it('starts one worker per kind of run (MV164): a start that never answers holds up no message', async () => {
    const due = (kind: 'whatsapp_template' | 'run_automation') => claimed({ id: kind, action_kind: kind, payload: kind === 'run_automation'
      ? { kind, automationId: 'aut_1', eventName: 'call.finished', variables: {}, data: {} } : claimed().payload });
    const r = repo([]);
    r.claimDue.mockImplementation((async (_limit: number, _lease: number, o: { actionKind: 'whatsapp_template' | 'run_automation' }) => [due(o.actionKind)]) as never);
    const transport = port(async () => ({ externalId: 'm_1' }));
    transport.runAutomation = vi.fn(() => new Promise<never>(() => { /* never answers */ }));
    vi.useFakeTimers();
    try {
      startAutomationWorker({
        safety: CLEAR, transport, resolveApiKey: async () => ({ kind: 'key', apiKey: 'mv_key', keyRef: 'link_1:1' }), isEnabled: async () => true, repo: r,
        paceLimit: () => ({ sendsPerMinute: 20, startsPerMinute: 480 }),
      }, null, { statusFirstCheckSeconds: 60, eventsSweepSeconds: 0 });
      await vi.advanceTimersByTimeAsync(15_100);
      const claims = (kind: string) => r.claimDue.mock.calls.filter((c) => (c as unknown as [number, number, { actionKind: string }])[2].actionKind === kind);
      expect(transport.runAutomation).toHaveBeenCalledTimes(1);
      expect(claims('run_automation')).toHaveLength(1);
      expect(transport.sendMessage).toHaveBeenCalledTimes(4);
      // The starts' pass: up to 100 in all, 40 of one account (480 a minute, a pass every 5 seconds).
      expect(claims('run_automation')[0]).toEqual([100, ACTION_RUN_LEASE_MS, { sendsPerMinute: 20, startsPerMinute: 480, actionKind: 'run_automation', perAccount: 40 }]);
      expect(claims('whatsapp_template')[0]).toEqual([25, ACTION_RUN_LEASE_MS, { sendsPerMinute: 20, startsPerMinute: 480, actionKind: 'whatsapp_template' }]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('hands the configured first status check to the worker (MV99)', async () => {
    const r = repo([claimed()]);
    const transport = port(async () => ({ externalId: 'm_boot' }));
    const stop = startAutomationWorker(
      { safety: CLEAR, transport, resolveApiKey: async () => ({ kind: 'key', apiKey: 'mv_key', keyRef: 'link_1:1' }), isEnabled: async () => true, repo: r, now: () => 1_000_000 },
      null, { statusFirstCheckSeconds: 17 },
    );
    await vi.waitFor(() => expect(r.markSent).toHaveBeenCalled());
    await stop();
    expect(r.markSent).toHaveBeenCalledWith(expect.any(String), 1, 'm_boot', expect.objectContaining({ nextCheckAt: new Date(1_000_000 + 17_000) }));
    // MV98: the sweep and the renewal read the limit the send's judge reads (one key, one source).
    const hours = actionRunSafetyLimits().unclearAfterStopHours;
    expect(r.cancelUnclearAfterStop).toHaveBeenCalledWith(hours, expect.objectContaining({ whatsapp_template: expect.stringContaining(`within ${hours} hours`) }), ACTION_RUN_LEASE_MS);
    expect(r.renewLease).toHaveBeenCalledWith(expect.any(String), 1, 'link_1:1', expect.objectContaining({ hours }));
  });
});
