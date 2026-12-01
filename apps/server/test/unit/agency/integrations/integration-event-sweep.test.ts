import { describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => ({ lines: [] as unknown[] }));
vi.mock('@magick-agency/observability', async (importOriginal) => {
  const keep = (level: string) => (...args: unknown[]) => { logged.lines.push([level, ...args]); };
  return {
    ...(await importOriginal<typeof import('@magick-agency/observability')>()),
    createChildLogger: () => ({ info: keep('info'), warn: keep('warn'), error: keep('error'), debug: keep('debug') }),
  };
});

const { IntegrationEventSweep, cursorGone, eventsFreshSeconds } = await import('../../../../src/agency/integrations/integration-event-sweep.js');
const { FakeIntegrationTransport, fakeTransportError } = await import('../../../../src/agency/integrations/fake-integration-transport.js');
const { IntegrationTransportError } = await import('../../../../src/agency/integrations/integration-transport.js');
type EventSweepLink = import('../../../../src/db/repositories/agency.repository.js').EventSweepLink;
type EventSweepFinish = import('../../../../src/db/repositories/agency.repository.js').EventSweepFinish;
type OpenedIntegrationKey = import('../../../../src/agency/integrations/integration-link-service.js').OpenedIntegrationKey;
type LinkEventDeps = import('../../../../src/agency/integrations/integration-event-receiver.js').LinkEventDeps;
type Fake = InstanceType<typeof FakeIntegrationTransport>;

/**
 * The events sweep over doubles (docs/integrations.md MV120–MV124): the fake's events pages, a link
 * repository double holding the cursor, and the receiver's apply with statement doubles (the event
 * id claimed once per link, each run's answer scripted). The cursor moves only past a page whose
 * every event was judged, never past one about a send in flight or a failed apply; a cursor
 * MagickVoice no longer has is dropped and counted; a link held, refused or fenced keeps its
 * cursor; nothing secret is logged. On real Postgres: `test/integration/api/integration-event-sweep.test.ts`.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const LINK = '0b1c2d3e-0000-4000-8000-000000000001';
const RUN = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLAIMED = new Date('2026-11-30T10:00:00.000Z');

/** `n` finished automation runs on the fake, each one event naming run `n`'s key. */
async function events(fake: Fake, from: number, count: number) {
  for (let n = from; n < from + count; n++) {
    const { data } = await fake.runAutomation(KEY, {
      idempotencyKey: `run_${RUN(n)}`, automationId: 'auto_1', eventName: 'call.dispositioned', variables: {}, data: {},
    });
    fake.finishRun(data.id, 'succeeded');
  }
}

function setup(o: {
  cursor?: string | null; enabled?: boolean; key?: OpenedIntegrationKey; maxPages?: number; pageSize?: number;
  /** A run's answer to its event, by run number: 'applied' by default. */
  answer?: (runNumber: number) => 'applied' | 'unchanged' | 'unknown_run' | 'not_ready' | 'throw';
  moveRefused?: boolean;
} = {}) {
  const fake = new FakeIntegrationTransport();
  const link: EventSweepLink = {
    id: LINK, tenant_id: 't1', account_id: 'a1', external_account_id: 'acc_fake_1', events_cursor: o.cursor ?? null, events_claimed_at: CLAIMED,
    events_poll_error: null, events_apply_failures: 0, events_apply_failed_event_id: null, events_apply_passed_event_ids: [],
  };
  const state = {
    cursor: link.events_cursor, finished: [] as Array<string | null>, claims: 0, error: null as string | null, failures: 0,
    failedEvent: null as string | null, passed: [] as string[],
    retryAfter: [] as Array<number | null | undefined>,
  };
  const repo = {
    claimEventSweeps: vi.fn(async (_limit: number, _leaseMs: number) => {
      state.claims += 1;
      return [{
        ...link, events_cursor: state.cursor, events_poll_error: state.error, events_apply_failures: state.failures,
        events_apply_failed_event_id: state.failedEvent, events_apply_passed_event_ids: [...state.passed],
      }];
    }),
    moveEventsCursor: vi.fn(async (_id: string, _at: Date, from: string | null, to: string | null) => {
      if (o.moveRefused || from !== state.cursor) return false;
      state.cursor = to;
      state.failures = 0;
      state.failedEvent = null;
      state.passed = [];
      return true;
    }),
    finishEventSweep: vi.fn(async (_id: string, _at: Date, error: string | null, opts: EventSweepFinish = {}) => {
      state.finished.push(error);
      state.error = error;
      // As the repository's statement: the count is one event's (MV157).
      if (opts.failedEventId !== undefined) {
        state.failures = state.failedEvent === opts.failedEventId ? state.failures + 1 : 1;
        state.failedEvent = opts.failedEventId;
      } else if (opts.appliedClean) {
        state.failures = 0;
        state.failedEvent = null;
      }
      if (opts.passedEventIds) state.passed = [...opts.passedEventIds];
      state.retryAfter.push(opts.retryAfterSeconds);
      return true;
    }),
  };
  const seen = new Set<string>();
  const applied: string[] = [];
  const runNumber = (runId: string) => Number(runId.slice(-12));
  const eventDeps: LinkEventDeps = {
    // A rolled-back transaction forgets its claim, as Postgres would.
    transaction: async (fn) => {
      const before = new Set(seen);
      try { return await fn({ query: vi.fn() } as never); } catch (err) { seen.clear(); for (const id of before) seen.add(id); throw err; }
    },
    claimEvent: async (_c, input) => { if (seen.has(input.eventId)) return false; seen.add(input.eventId); return true; },
    setEventResult: async () => {},
    applyMessageEvent: async () => 'applied',
    applyAutomationRunEvent: async (_c, input) => {
      const answer = o.answer?.(runNumber(input.runId)) ?? 'applied';
      if (answer === 'throw') throw new Error('pg down');
      if (answer === 'applied') applied.push(input.runId);
      return answer;
    },
  };
  const isEnabled = vi.fn(async () => o.enabled ?? true);
  const resolveApiKey = vi.fn(async (): Promise<OpenedIntegrationKey> => o.key ?? { kind: 'key', apiKey: KEY, keyRef: `${LINK}:1` });
  const sweep = new IntegrationEventSweep(
    { transport: fake, resolveApiKey, isEnabled, repo, events: eventDeps },
    { maxPages: o.maxPages ?? 10, pageSize: o.pageSize ?? 2 },
  );
  const reads = () => fake.calls.filter((c) => c.method === 'listEvents').map((c) => c.query);
  return { fake, sweep, repo, state, applied, seen, reads, isEnabled, resolveApiKey };
}

describe('the events sweep: paging and the cursor (MV120, MV121)', () => {
  it('pages until MagickVoice has no more, each event applied once in order, the cursor moved page by page', async () => {
    const t = setup();
    await events(t.fake, 1, 5);
    const summary = await t.sweep.tick();
    expect(summary).toMatchObject({ claimed: 1, events: 5, caught_up: 1 });
    expect(t.applied).toEqual([1, 2, 3, 4, 5].map(RUN));
    expect(t.reads()).toEqual([{ limit: 2 }, { after: 'evt_fake_2', limit: 2 }, { after: 'evt_fake_4', limit: 2 }]);
    expect(t.repo.moveEventsCursor.mock.calls.map((c) => [c[2], c[3]])).toEqual([[null, 'evt_fake_2'], ['evt_fake_2', 'evt_fake_4'], ['evt_fake_4', 'evt_fake_5']]);
    expect(t.state).toMatchObject({ cursor: 'evt_fake_5', finished: [null] });
    // Every write names the pass's claim.
    for (const call of [...t.repo.moveEventsCursor.mock.calls, ...t.repo.finishEventSweep.mock.calls]) expect(call[1]).toBe(CLAIMED);
  });

  it('the next pass reads after the stored cursor: only the new events', async () => {
    const t = setup();
    await events(t.fake, 1, 3);
    await t.sweep.tick();
    await events(t.fake, 4, 1);
    expect(await t.sweep.tick()).toMatchObject({ events: 1, caught_up: 1 });
    expect(t.reads().at(-1)).toEqual({ after: 'evt_fake_3', limit: 2 });
    expect(t.applied).toHaveLength(4);
  });

  it('stops at the pass\'s page bound with the cursor at the last page read, written behind (not caught up); the next pass goes on', async () => {
    const t = setup({ maxPages: 2, pageSize: 1 });
    await events(t.fake, 1, 5);
    expect(await t.sweep.tick()).toMatchObject({ events: 2, bounded: 1 });
    expect(t.state.cursor).toBe('evt_fake_2');
    expect(t.state.finished).toEqual(['behind']);
    expect(await t.sweep.tick()).toMatchObject({ events: 2, bounded: 1 });
    expect(await t.sweep.tick()).toMatchObject({ events: 1, caught_up: 1 });
    expect(t.applied).toEqual([1, 2, 3, 4, 5].map(RUN));
    expect(t.state.finished).toEqual(['behind', 'behind', null]);
  });

  it('an event about a send in flight: the rest of its page applied, the cursor kept before the page; applied the next pass, the others duplicates', async () => {
    let inFlight = true;
    const t = setup({ answer: (n) => (n === 3 && inFlight ? 'not_ready' : 'applied') });
    await events(t.fake, 1, 4);
    expect(await t.sweep.tick()).toMatchObject({ events: 4, stalled: 1 });
    expect(t.state.cursor).toBe('evt_fake_2');
    expect(t.applied).toEqual([1, 2, 4].map(RUN));
    expect(t.seen.has('evt_fake_3')).toBe(false);
    inFlight = false;
    expect(await t.sweep.tick()).toMatchObject({ events: 2, caught_up: 1 });
    expect(t.applied).toEqual([1, 2, 4, 3].map(RUN));
    expect(t.state.cursor).toBe('evt_fake_4');
  });

  it('an apply that throws stops the link with the cursor before its page and the failure counted; the next pass applies it, the count started again', async () => {
    let broken = true;
    const t = setup({ answer: (n) => (n === 2 && broken ? 'throw' : 'applied') });
    await events(t.fake, 1, 3);
    expect(await t.sweep.tick()).toMatchObject({ error: 1 });
    expect(t.state).toMatchObject({ cursor: null, finished: ['apply_failed'], failures: 1 });
    broken = false;
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1 });
    expect(t.applied).toEqual([1, 2, 3].map(RUN));
    expect(t.state).toMatchObject({ cursor: 'evt_fake_3', failures: 0 });
  });

  it('an event whose apply throws on every pass holds the cursor for five passes, then is gone past (unapplied) and the link goes on', async () => {
    const t = setup({ answer: (n) => (n === 2 ? 'throw' : 'applied') });
    await events(t.fake, 1, 4);
    for (let pass = 1; pass <= 5; pass++) {
      expect(await t.sweep.tick(), `pass ${pass}`).toMatchObject({ error: 1 });
      expect(t.state.cursor, `pass ${pass}`).toBeNull();
    }
    expect(t.state.failures).toBe(5);
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1 });
    expect(t.state).toMatchObject({ cursor: 'evt_fake_4', failures: 0 });
    expect(t.applied).toEqual([1, 3, 4].map(RUN));
    expect(JSON.stringify(logged.lines)).toContain('gone past, its run left to the status check');
  });

  it('only the event that built up the count is gone past: others that throw on that pass stop it and keep the cursor before them (MV157)', async () => {
    let fault = false;
    const t = setup({ pageSize: 10, answer: (n) => (n === 2 || (fault && n >= 3) ? 'throw' : 'applied') });
    await events(t.fake, 1, 5);
    for (let pass = 1; pass <= 5; pass++) expect(await t.sweep.tick(), `pass ${pass}`).toMatchObject({ error: 1 });
    expect(t.state).toMatchObject({ failures: 5, failedEvent: 'evt_fake_2', cursor: null });
    // Pass 6: the database still times out, so every event after the stuck one throws too.
    fault = true;
    expect(await t.sweep.tick()).toMatchObject({ error: 1 });
    expect(t.state).toMatchObject({ cursor: null, failures: 1, failedEvent: 'evt_fake_3', passed: ['evt_fake_2'] });
    expect(t.applied).toEqual([RUN(1)]);
    // The fault clears: the stuck one is gone past uncounted, the others apply, the cursor moves on.
    fault = false;
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1 });
    expect(t.applied).toEqual([1, 3, 4, 5].map(RUN));
    expect(t.state).toMatchObject({ cursor: 'evt_fake_5', failures: 0, failedEvent: null, passed: [] });
  });

  it('an entry MagickVoice sends that this build cannot read is judged unreadable and gone past, never holding the cursor', async () => {
    const t = setup();
    await events(t.fake, 1, 2);
    const listEvents = t.fake.listEvents.bind(t.fake);
    t.fake.listEvents = async (key, query) => ({ ...(await listEvents(key, query)), unreadable: [{ id: 'evt_odd' }, { id: null }] });
    expect(await t.sweep.tick()).toMatchObject({ events: 4, caught_up: 1 });
    expect(t.state.cursor).toBe('evt_fake_2');
    expect(t.applied).toEqual([1, 2].map(RUN));
  });

  it('a page that says there is more but gives no new cursor is an error (no_cursor), never caught up', async () => {
    const t = setup();
    await events(t.fake, 1, 2);
    t.fake.listEvents = async () => ({ data: [], unreadable: [], next_cursor: null, has_more: true, requestId: 'req' });
    expect(await t.sweep.tick()).toMatchObject({ error: 1, caught_up: 0 });
    expect(t.state.finished).toEqual(['no_cursor']);
  });

  it('a cursor write refused (another pass moved it, or took the link) is fenced: nothing more read', async () => {
    const t = setup({ moveRefused: true });
    await events(t.fake, 1, 5);
    expect(await t.sweep.tick()).toMatchObject({ fenced: 1 });
    expect(t.reads()).toHaveLength(1);
    expect(t.state.finished).toEqual([]);
  });

  it('nothing new: one read, caught up, the cursor where it was', async () => {
    const t = setup();
    await events(t.fake, 1, 2);
    await t.sweep.tick();
    expect(await t.sweep.tick()).toMatchObject({ events: 0, caught_up: 1 });
    expect(t.state.cursor).toBe('evt_fake_2');
  });
});

describe('a cursor MagickVoice no longer has (MV122)', () => {
  it('is dropped on the second refusal in a row, logged and counted: the next pass reads from the oldest event MagickVoice keeps', async () => {
    const t = setup();
    await events(t.fake, 1, 2);
    await t.sweep.tick();
    t.fake.expireEvents();
    await events(t.fake, 3, 1);
    // MagickVoice serves an aged-out cursor's later events (MV152); a refusal of it is scripted.
    t.fake.failNext('invalid_request', 'listEvents');
    t.fake.failNext('invalid_request', 'listEvents');
    expect(await t.sweep.tick()).toMatchObject({ error: 1, cursor_expired: 0 });
    expect(t.state).toMatchObject({ cursor: 'evt_fake_2', finished: [null, 'cursor_refused'] });
    expect(await t.sweep.tick()).toMatchObject({ cursor_expired: 1 });
    expect(t.state).toMatchObject({ cursor: null, finished: [null, 'cursor_refused', 'cursor_expired'] });
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1, events: 1 });
    expect(t.reads().at(-1)).toEqual({ limit: 2 });
    expect(t.applied).toEqual([1, 2, 3].map(RUN));
  });

  it('MagickVoice\'s own answer to an aged-out cursor: the events after it, read and applied; nothing refused, nothing dropped (MV152)', async () => {
    const t = setup();
    await events(t.fake, 1, 2);
    await t.sweep.tick();
    expect(t.state.cursor).toBe('evt_fake_2');
    t.fake.expireEvents();
    await events(t.fake, 3, 2);
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1, events: 2, error: 0, cursor_expired: 0 });
    expect(t.state).toMatchObject({ cursor: 'evt_fake_4', finished: [null, null] });
    expect(t.reads().at(-1)).toEqual({ after: 'evt_fake_2', limit: 2 });
    expect(t.applied).toEqual([1, 2, 3, 4].map(RUN));
  });

  it('one refusal, then a good read: the cursor is kept', async () => {
    const t = setup({ cursor: 'evt_fake_1' });
    await events(t.fake, 1, 2);
    t.fake.failNext(fakeTransportError('invalid_request'), 'listEvents');
    expect(await t.sweep.tick()).toMatchObject({ error: 1 });
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1 });
    expect(t.state).toMatchObject({ cursor: 'evt_fake_2', finished: ['cursor_refused', null] });
  });

  it('a 410 drops it at once', async () => {
    const t = setup({ cursor: 'evt_fake_1' });
    t.fake.failNext(new IntegrationTransportError({ code: 'unexpected_response', message: 'gone', status: 410, retryable: false }), 'listEvents');
    expect(await t.sweep.tick()).toMatchObject({ cursor_expired: 1 });
    expect(t.state.cursor).toBeNull();
  });

  it('only a read with a cursor: the same refusals with none are errors, the cursor untouched', async () => {
    const t = setup();
    t.fake.failNext(fakeTransportError('invalid_request'), 'listEvents');
    expect(await t.sweep.tick()).toMatchObject({ error: 1, cursor_expired: 0 });
    expect(t.state.finished).toEqual(['invalid_request']);
  });

  it('which refusals mean the cursor is gone', () => {
    for (const code of ['invalid_request', 'not_found', 'validation_failed'] as const) expect(cursorGone(fakeTransportError(code)), code).toBe(true);
    expect(cursorGone(new IntegrationTransportError({ code: 'unexpected_response', message: 'gone', status: 410, retryable: false }))).toBe(true);
    for (const code of ['rate_limited', 'service_unavailable', 'unauthenticated', 'permission_denied', 'timeout'] as const) expect(cursorGone(fakeTransportError(code)), code).toBe(false);
    expect(cursorGone(new Error('x'))).toBe(false);
  });
});

describe('held, refused, fair, quiet (MV120, MV124)', () => {
  it('the automations off, a failed link or a key that will not open: held, nothing asked, the reason written, the cursor kept', async () => {
    for (const [o, reason] of [
      [{ enabled: false }, 'automations_disabled'],
      [{ key: { kind: 'link_failed' } }, 'link_failed'],
      [{ key: { kind: 'key_unreadable' } }, 'key_unreadable'],
    ] as const) {
      const t = setup({ ...o, cursor: 'evt_fake_9' });
      expect(await t.sweep.tick(), reason).toMatchObject({ held: 1 });
      expect(t.reads(), reason).toEqual([]);
      expect(t.state, reason).toMatchObject({ cursor: 'evt_fake_9', finished: [reason] });
    }
  });

  it('a key of another link than the one claimed (a Disconnect, then a Connect) is not read with; the link is written not linked', async () => {
    const t = setup({ key: { kind: 'key', apiKey: KEY, keyRef: '99999999-0000-4000-8000-000000000009:1' } });
    expect(await t.sweep.tick()).toMatchObject({ held: 1 });
    expect(t.reads()).toEqual([]);
    expect(t.state.finished).toEqual(['not_linked']);
  });

  it('a 429 keeps the link until MagickVoice\'s Retry-After, at most an hour', async () => {
    const t = setup();
    t.fake.failNext(fakeTransportError('rate_limited', { retryAfterSeconds: 30 }), 'listEvents');
    await t.sweep.tick();
    t.fake.failNext(fakeTransportError('rate_limited', { retryAfterSeconds: 86_400 }), 'listEvents');
    await t.sweep.tick();
    t.fake.failNext(fakeTransportError('service_unavailable'), 'listEvents');
    await t.sweep.tick();
    expect(t.state.retryAfter).toEqual([30, 3600, null]);
    expect(t.state.finished).toEqual(['rate_limited', 'rate_limited', 'service_unavailable']);
  });

  it('MagickVoice refusing the read (429, 5xx, a scope it lacks): an error with its code, the cursor kept, the next pass reads again', async () => {
    const t = setup({ cursor: null });
    await events(t.fake, 1, 1);
    t.fake.failNext(fakeTransportError('rate_limited'), 'listEvents');
    expect(await t.sweep.tick()).toMatchObject({ error: 1 });
    expect(t.state).toMatchObject({ cursor: null, finished: ['rate_limited'] });
    expect(await t.sweep.tick()).toMatchObject({ caught_up: 1, events: 1 });
  });

  it('claims a bounded number of links, each at most once an interval', async () => {
    const t = setup();
    await t.sweep.tick();
    expect(t.repo.claimEventSweeps).toHaveBeenCalledWith(100, 59_000);
  });

  it('a claim that fails is a pass that does nothing; a pass never throws', async () => {
    const t = setup();
    t.repo.claimEventSweeps.mockRejectedValueOnce(new Error('db down'));
    await expect(t.sweep.tick()).resolves.toMatchObject({ claimed: 0 });
  });

  it('never logs the key, a cursor or an event body', async () => {
    logged.lines = [];
    const t = setup({ answer: (n) => (n === 2 ? 'not_ready' : 'applied') });
    await events(t.fake, 1, 3);
    await t.sweep.tick();
    t.fake.expireEvents();
    t.state.cursor = 'evt_fake_3';
    t.fake.failNext('invalid_request', 'listEvents');
    await t.sweep.tick();
    const text = JSON.stringify(logged.lines);
    expect(logged.lines.length).toBeGreaterThan(0);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('evt_fake_3');
    expect(text).not.toContain('run_');
  });

  it('events count as flowing for three passes after a good one, at least three minutes', () => {
    expect(eventsFreshSeconds(60)).toBe(180);
    expect(eventsFreshSeconds(10)).toBe(180);
    expect(eventsFreshSeconds(300)).toBe(900);
  });
});
