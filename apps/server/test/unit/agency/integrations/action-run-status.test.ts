import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const {
  STATUS_CHECK_CEILING_MS,
  automationRunOutcomeOf,
  failureReasonOf,
  isStillTracked,
  movesForward,
  automationLookTooLate,
  lateLookAt,
  nextAutomationLook,
  nextCheckAt,
  nextFallbackCheckAt,
  runStatusOf,
  STATUS_CHECK_MAX_LOOKS,
  WAIT_LOOK_CEILING_MS,
  WAIT_LOOKS_MAX,
} = await import('../../../../src/agency/integrations/action-run-status.js');
const { ActionRunStatusCheck, LATE_LOOK_READS_SHARE, STATUS_CHECK_INTERVAL_MS, STATUS_CHECK_PER_ACCOUNT, nextLookAt } = await import('../../../../src/agency/integrations/action-run-status-check.js');
const { IntegrationTransportError } = await import('../../../../src/agency/integrations/integration-transport.js');
const { AGENCY_ACTION_RUN_REASONS } = await import('@magick-agency/contracts/api/agency/automation-runs');
const { INTEGRATION_MESSAGE_FAILURE_CODES } = await import('@magick-agency/contracts/api/agency/integrations');
type ClaimedStatusCheck = import('../../../../src/db/repositories/agency.repository.js').ClaimedStatusCheck;
type ActionRunStatusMove = import('../../../../src/db/repositories/agency.repository.js').ActionRunStatusMove;
type OpenedIntegrationKey = import('../../../../src/agency/integrations/integration-link-service.js').OpenedIntegrationKey;

/**
 * The messages' status (docs/integrations.md §8, MV70–MV74): MagickVoice's word as the run's
 * status, forward only, the backoff and the ceiling, and the status check over doubles. The same
 * on real Postgres: `test/integration/agency/action-run-status-check.test.ts`.
 */

describe('the run status of a message (MV70, MV71)', () => {
  it('queued and sent are the run\'s sent; delivered, read and failed their own; anything else nothing', () => {
    expect(['queued', 'sent', 'delivered', 'read', 'failed', 'bounced'].map(runStatusOf)).toEqual(['sent', 'sent', 'delivered', 'read', 'failed', null]);
  });

  it('a failure\'s code is message_<code>, a code off the list message_unknown, each a known run reason', () => {
    expect(failureReasonOf('recipient_unavailable')).toBe('message_recipient_unavailable');
    expect(failureReasonOf('brand_new')).toBe('message_unknown');
    expect(failureReasonOf(null)).toBe('message_unknown');
    for (const code of INTEGRATION_MESSAGE_FAILURE_CODES) expect(AGENCY_ACTION_RUN_REASONS).toContain(failureReasonOf(code));
  });
});

describe('never backwards (MV72)', () => {
  it('read beats delivered beats sent; failed only from sent; nothing out of read or failed', () => {
    expect(movesForward('sent', 'delivered')).toBe(true);
    expect(movesForward('sent', 'read')).toBe(true);
    expect(movesForward('delivered', 'read')).toBe(true);
    expect(movesForward('sent', 'failed')).toBe(true);
    expect(movesForward('delivered', 'sent')).toBe(false);
    expect(movesForward('read', 'delivered')).toBe(false);
    expect(movesForward('delivered', 'failed')).toBe(false);
    expect(movesForward('failed', 'read')).toBe(false);
    expect(movesForward('sent', 'sent')).toBe(false);
    expect([isStillTracked('sent'), isStillTracked('delivered'), isStillTracked('read'), isStillTracked('failed')]).toEqual([true, true, false, false]);
  });
});

describe('when to look again (MV73)', () => {
  const sent = 0;
  it('seven looks at most: about 1 and 5 minutes, 30 minutes, 3, 12 and 24 hours, and just before 48 hours (MV73, MV82)', () => {
    // Each look on time: the next is due when the schedule says, counted from the send.
    const looksFrom = (first: number): number[] => {
      let at = first;
      const looks = [at];
      for (;;) {
        const next = nextCheckAt(sent, at);
        if (next === null) break;
        at = next.getTime();
        looks.push(at);
      }
      return looks.map((ms) => Math.round(ms / 60_000));
    };
    expect(looksFrom(60_000)).toEqual([1, 5, 30, 180, 720, 1440, 2879]);
  });
  it('each look is timed from the send, so a later first look still ends just before 48 hours (MV99: a configured first look)', () => {
    const looksFrom = (first: number): number[] => {
      let at = first;
      const looks = [at];
      for (let next = nextCheckAt(sent, at); next !== null; next = nextCheckAt(sent, at)) {
        at = next.getTime();
        looks.push(at);
      }
      return looks.map((ms) => Math.round(ms / 60_000));
    };
    // AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS at its most (600): the checks still reach 47 h 59 min.
    expect(looksFrom(600_000)).toEqual([10, 30, 180, 720, 1440, 2879]);
    // A run moved to the full schedule after the fallback's 15-minute first look (events stopped flowing, MV126).
    expect(looksFrom(15 * 60_000)).toEqual([15, 30, 180, 720, 1440, 2879]);
  });
  it('a late look skips to the next mark; never past 48 hours after the send', () => {
    expect(nextCheckAt(sent, 2 * 3600_000)).toEqual(new Date(3 * 3600_000));
    expect(nextCheckAt(sent, 24 * 3600_000)).toEqual(new Date(172_740_000));
    expect(nextCheckAt(sent, 172_740_000 - 60_000)).toBeNull();
    expect(nextCheckAt(sent, STATUS_CHECK_CEILING_MS)).toBeNull();
  });
  it('an account at its full sending pace needs fewer reads a minute than the check allows (MV82)', () => {
    // 20 sends a minute (MV54) × at most 7 looks each, against 50 per 15 s pass.
    expect(20 * 7).toBeLessThan(50 * (60_000 / 15_000));
  });
});

describe('ActionRunStatusCheck over doubles (MV70–MV74)', () => {
  const NOW = 1_000_000_000;
  const claim = (over: Partial<ClaimedStatusCheck> = {}): ClaimedStatusCheck => ({
    id: 'r1', tenant_id: 't', account_id: 'a', external_id: 'msg_1', action_kind: 'whatsapp_template', status: 'sent', sent_at: new Date(NOW - 120_000), checks: 1, wait_looks: 0, waiting_until: null, ...over,
  });
  const message = (status: string, failure: { code: string; message: string } | null = null) => ({
    id: 'msg_1', connection_id: 'c', channel: 'whatsapp', to: '+919800000001', type: 'template', template: null, status, failure,
    created_at: '', updated_at: '', sent_at: null, delivered_at: status === 'delivered' || status === 'read' ? '2026-11-29T10:00:00.000Z' : null,
    read_at: status === 'read' ? '2026-11-29T10:05:00.000Z' : null, failed_at: null,
  });
  function setup(runs: ClaimedStatusCheck[], answer: () => Promise<unknown>, o: {
    enabled?: boolean; key?: OpenedIntegrationKey; written?: boolean; flowing?: () => Promise<boolean>; automationRun?: () => Promise<unknown>;
  } = {}) {
    const writes: Array<{ id: string; checks: number; move: ActionRunStatusMove }> = [];
    const repo = {
      claimStatusChecks: vi.fn(async () => runs),
      recordStatusCheck: vi.fn(async (id: string, checks: number, move: ActionRunStatusMove) => { writes.push({ id, checks, move }); return o.written ?? true; }),
      recordAutomationRunCheck: vi.fn(async (id: string, checks: number, look: unknown) => { looks.push({ id, checks, look }); return o.written ?? true; }),
    };
    const looks: Array<{ id: string; checks: number; look: unknown }> = [];
    const getMessage = vi.fn(async (_key: string, _id: string) => ({ data: await answer(), requestId: 'req_r' }));
    const getAutomationRun = vi.fn(async (_key: string, _id: string) => ({ data: await (o.automationRun ?? answer)(), requestId: 'req_a' }));
    const eventsFlowing = vi.fn(o.flowing ?? (async () => false));
    const transport = { me: vi.fn(), listConnections: vi.fn(), getConnection: vi.fn(), listTemplates: vi.fn(), getTemplate: vi.fn(), sendMessage: vi.fn(), getMessage, getAutomationRun };
    const check = new ActionRunStatusCheck({
      transport: transport as never, repo, now: () => NOW,
      resolveApiKey: async () => o.key ?? { kind: 'key', apiKey: 'k', keyRef: 'link_1:1' },
      isEnabled: async () => o.enabled ?? true,
      eventsFlowing,
    });
    return { check, repo, writes, looks, getMessage, getAutomationRun, eventsFlowing };
  }

  it('checks the accounts side by side, each account\'s runs in order: a slow read holds up only its own account', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const runs = [claim({ id: 'a1', external_id: 'slow' }), claim({ id: 'a2' }), claim({ id: 'b1', account_id: 'b' })];
    const { check, getMessage } = setup(runs, async () => message('sent'));
    getMessage.mockImplementation(async (_key: string, id: string) => {
      order.push(`start ${id}`);
      if (id === 'slow') await held;
      order.push(`end ${id}`);
      return { data: message('sent'), requestId: 'req_r' };
    });
    const pass = check.tick();
    await vi.waitFor(() => expect(order).toEqual(['start slow', 'start msg_1', 'end msg_1']));
    release();
    expect(await pass).toMatchObject({ unchanged: 3 });
    expect(order).toEqual(['start slow', 'start msg_1', 'end msg_1', 'end slow', 'start msg_1', 'end msg_1']);
  });

  it('claims a bounded batch with a per-account cap and a lease', async () => {
    const { check, repo } = setup([], async () => message('sent'));
    await check.tick();
    expect(repo.claimStatusChecks).toHaveBeenCalledWith(200, 50, 120_000);
  });

  it('a delivered message moves the run, its time kept, the next look at the schedule\'s next mark after the send', async () => {
    const { check, writes, getMessage } = setup([claim({ checks: 2 })], async () => message('delivered'));
    expect(await check.tick()).toMatchObject({ moved: 1 });
    expect(getMessage).toHaveBeenCalledWith('k', 'msg_1');
    expect(writes[0]).toEqual({ id: 'r1', checks: 2, move: {
      status: 'delivered', reason: null, detail: null,
      deliveredAt: new Date('2026-11-29T10:00:00.000Z'), readAt: null, nextCheckAt: new Date(NOW + 180_000), requestId: 'req_r',
    } });
  });

  it('read ends the checks; failed ends them with the failure\'s reason and the server\'s line', async () => {
    const read = setup([claim()], async () => message('read'));
    await read.check.tick();
    expect(read.writes[0]!.move).toMatchObject({ status: 'read', nextCheckAt: null, readAt: expect.any(Date) });
    const failed = setup([claim()], async () => message('failed', { code: 'outside_service_window', message: 'MagickVoice text' }));
    await failed.check.tick();
    expect(failed.writes[0]!.move).toMatchObject({ status: 'failed', reason: 'message_outside_service_window', nextCheckAt: null });
    expect(failed.writes[0]!.move.detail).not.toContain('MagickVoice text');
  });

  it('never backwards: a delivered run read as sent, or as failed, stays delivered and is looked at again', async () => {
    for (const word of ['sent', 'queued', 'failed', 'bounced']) {
      const { check, writes } = setup([claim({ status: 'delivered' })], async () => message(word));
      expect(await check.tick(), word).toMatchObject({ moved: 0, unchanged: 1 });
      expect(writes[0]!.move, word).toMatchObject({ status: 'delivered', reason: null, nextCheckAt: expect.any(Date) });
    }
  });

  it('past the ceiling nothing is asked: a sent run keeps sent with a note, a delivered one just stops', async () => {
    const old = new Date(NOW - STATUS_CHECK_CEILING_MS);
    const sent = setup([claim({ sent_at: old })], async () => message('delivered'));
    expect(await sent.check.tick()).toMatchObject({ stopped: 1 });
    expect(sent.getMessage).not.toHaveBeenCalled();
    expect(sent.writes[0]!.move).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', nextCheckAt: null });
    const delivered = setup([claim({ sent_at: old, status: 'delivered' })], async () => message('read'));
    await delivered.check.tick();
    expect(delivered.writes[0]!.move).toMatchObject({ status: 'delivered', reason: null, nextCheckAt: null });
  });

  it('the last look before the ceiling that finds it still sent stops with the note', async () => {
    const { check, writes } = setup([claim({ checks: 6, sent_at: new Date(NOW - STATUS_CHECK_CEILING_MS + 1_000) })], async () => message('sent'));
    expect(await check.tick()).toMatchObject({ stopped: 1 });
    expect(writes[0]!.move).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', nextCheckAt: null });
  });

  it('automations off, or a link that cannot be used now: held, nothing asked; no live link: stopped', async () => {
    const off = setup([claim()], async () => message('read'), { enabled: false });
    expect(await off.check.tick()).toMatchObject({ held: 1 });
    expect(off.getMessage).not.toHaveBeenCalled();
    expect(off.writes[0]!.move).toMatchObject({ status: 'sent', nextCheckAt: expect.any(Date) });
    const failedLink = setup([claim()], async () => message('read'), { key: { kind: 'link_failed' } });
    expect(await failedLink.check.tick()).toMatchObject({ held: 1 });
    const unlinked = setup([claim()], async () => message('read'), { key: { kind: 'not_linked' } });
    expect(await unlinked.check.tick()).toMatchObject({ stopped: 1 });
    expect(unlinked.writes[0]!.move).toMatchObject({ reason: 'delivery_status_unchecked', nextCheckAt: null });
  });

  it('MagickVoice not having the message stops the checks; any other failure looks again later', async () => {
    const gone = setup([claim()], async () => { throw new IntegrationTransportError({ code: 'not_found', message: 'x', status: 404, requestId: 'req_g', retryable: false }); });
    expect(await gone.check.tick()).toMatchObject({ stopped: 1 });
    expect(gone.writes[0]!.move).toMatchObject({ nextCheckAt: null, requestId: 'req_g' });
    const busy = setup([claim()], async () => { throw new IntegrationTransportError({ code: 'rate_limited', message: 'x', status: 429, requestId: 'req_429', retryable: true }); });
    expect(await busy.check.tick()).toMatchObject({ error: 1 });
    expect(busy.writes[0]!.move).toMatchObject({ status: 'sent', nextCheckAt: new Date(NOW + 180_000), requestId: 'req_429' });
  });

  it('a failed read keeps MagickVoice\'s request id (a 5xx, a 429; MV69); an error that is not the port\'s has none', async () => {
    const down = setup([claim()], async () => { throw new IntegrationTransportError({ code: 'service_unavailable', message: 'x', status: 503, requestId: 'req_503', retryable: true }); });
    expect(await down.check.tick()).toMatchObject({ error: 1 });
    expect(down.writes[0]!.move).toMatchObject({ status: 'sent', requestId: 'req_503' });
    const odd = setup([claim()], async () => { throw new Error('boom'); });
    expect(await odd.check.tick()).toMatchObject({ error: 1 });
    expect(odd.writes[0]!.move).toMatchObject({ status: 'sent', requestId: null });
  });

  it('a write refused by the fence is counted fenced; a pass never throws', async () => {
    const { check } = setup([claim()], async () => message('delivered'), { written: false });
    expect(await check.tick()).toMatchObject({ fenced: 1, moved: 0 });
    const broken = setup([], async () => message('sent'));
    broken.repo.claimStatusChecks.mockRejectedValueOnce(new Error('db down'));
    await expect(broken.check.tick()).resolves.toMatchObject({ claimed: 0 });
  });

describe('the status check as a fallback (MV125–MV127)', () => {
  const MIN = 60_000;
  it('the thinned schedule: about 15 minutes, 3 hours, 24 hours and just before 48 hours after the send, then none', () => {
    const looks: number[] = [];
    let next = nextFallbackCheckAt(0, 0);
    while (next !== null) {
      looks.push(next.getTime());
      next = nextFallbackCheckAt(0, next.getTime());
    }
    expect(looks.map((ms) => Math.round(ms / MIN))).toEqual([15, 180, 1440, 2879]);
    // A look late past a mark is not given that mark again; one a few seconds early is its mark's.
    expect(nextFallbackCheckAt(0, 200 * MIN)).toEqual(new Date(1440 * MIN));
    expect(nextFallbackCheckAt(0, 15 * MIN - 5_000)).toEqual(new Date(180 * MIN));
    expect(nextFallbackCheckAt(0, STATUS_CHECK_CEILING_MS - 2_000)).toBeNull();
  });

  it('the bound: the look that reaches the most looks is the last, whichever schedule', () => {
    expect(STATUS_CHECK_MAX_LOOKS).toBe(7);
    expect(nextLookAt({ checks: 6 }, 0, 0, 'full')).not.toBeNull();
    expect(nextLookAt({ checks: 7 }, 0, 0, 'full')).toBeNull();
    expect(nextLookAt({ checks: 7 }, 0, 0, 'fallback')).toBeNull();
    expect(nextLookAt({ checks: 1 }, 2 * MIN, 0, 'fallback')).toEqual(new Date(15 * MIN));
    expect(nextLookAt({ checks: 1 }, 2 * MIN, 0, 'full')).toEqual(new Date(5 * MIN));
  });

  const NOW = 1_000_000_000;
  const claim = (over: Partial<ClaimedStatusCheck> = {}): ClaimedStatusCheck => ({
    id: 'r1', tenant_id: 't', account_id: 'a', external_id: 'msg_1', action_kind: 'whatsapp_template', status: 'sent',
    sent_at: new Date(NOW - 2 * MIN), checks: 1, wait_looks: 0, waiting_until: null, ...over,
  });
  const sentMessage = { id: 'msg_1', status: 'sent', failure: null, delivered_at: null, read_at: null };

  it('events flowing for the account: a message still sent is looked at next on the thinned schedule; not flowing, the full one', async () => {
    const on = setup([claim(), claim({ id: 'r2' })], async () => sentMessage, { flowing: async () => true });
    await on.check.tick();
    expect(on.writes.map((w) => w.move.nextCheckAt)).toEqual([new Date(NOW + 13 * MIN), new Date(NOW + 13 * MIN)]);
    expect(on.eventsFlowing).toHaveBeenCalledTimes(1);
    const off = setup([claim()], async () => sentMessage, { flowing: async () => false });
    await off.check.tick();
    expect(off.writes[0]!.move.nextCheckAt).toEqual(new Date(NOW + 3 * MIN));
    // A read of the flow that fails is "not flowing": the poll looks more, never less.
    const broken = setup([claim()], async () => sentMessage, { flowing: async () => { throw new Error('db down'); } });
    await broken.check.tick();
    expect(broken.writes[0]!.move.nextCheckAt).toEqual(new Date(NOW + 3 * MIN));
  });

  it('the hard stop: a claim past the bound asks nothing and stops; the look that reaches it asks and stops with the note', async () => {
    const past = setup([claim({ checks: STATUS_CHECK_MAX_LOOKS + 1 })], async () => sentMessage);
    expect(await past.check.tick()).toMatchObject({ stopped: 1 });
    expect(past.getMessage).not.toHaveBeenCalled();
    expect(past.writes[0]!.move).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', nextCheckAt: null });
    const last = setup([claim({ checks: STATUS_CHECK_MAX_LOOKS })], async () => sentMessage, { flowing: async () => true });
    expect(await last.check.tick()).toMatchObject({ stopped: 1 });
    expect(last.getMessage).toHaveBeenCalledTimes(1);
    expect(last.writes[0]!.move).toMatchObject({ reason: 'delivery_status_unchecked', nextCheckAt: null });
  });

  const auto = (over: Partial<ClaimedStatusCheck> = {}) => claim({ action_kind: 'run_automation', external_id: 'mvrun_1', ...over });
  const runOf = (status: string, error: { code: string; message: string } | null = null) =>
    ({ id: 'mvrun_1', automation_id: 'auto_1', status, error, created_at: '', finished_at: null });

  it('a started automation is read with getAutomationRun: finished, its outcome as its event would write it', async () => {
    const cases = [
      ['succeeded', { status: 'delivered', reason: null }],
      ['failed', { status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_failed)' }],
      ['cancelled', { status: 'cancelled', reason: 'automation_cancelled' }],
    ] as const;
    for (const [status, want] of cases) {
      const t = setup([auto()], async () => { throw new Error('no message read'); }, { automationRun: async () => runOf(status, { code: 'step_failed', message: 'MagickVoice text' }) });
      expect(await t.check.tick(), status).toMatchObject({ moved: 1 });
      expect(t.getMessage).not.toHaveBeenCalled();
      expect(t.getAutomationRun).toHaveBeenCalledWith('k', 'mvrun_1');
      expect(t.looks[0]!.look, status).toMatchObject({ ...want, nextCheckAt: null, requestId: 'req_a' });
      expect(t.writes).toEqual([]);
    }
  });

  it('a started automation MagickVoice ended cancelled because it did nothing says why, by its code (MV149)', async () => {
    const cases = [
      ['event_not_accepted', 'automation_event_not_accepted', "The MagickVoice automation does not listen for this rule's event, so it did nothing"],
      ['conditions_not_met', 'automation_conditions_not_met', "The MagickVoice automation's conditions did not match this run, so it did nothing"],
      ['cancelled', 'automation_cancelled', 'The MagickVoice automation was cancelled on MagickVoice'],
      ['engine_error', 'automation_cancelled', 'The MagickVoice automation was cancelled on MagickVoice'],
    ] as const;
    for (const [code, reason, detail] of cases) {
      const t = setup([auto()], async () => { throw new Error('no message read'); }, { automationRun: async () => runOf('cancelled', { code, message: 'MagickVoice text' }) });
      expect(await t.check.tick(), code).toMatchObject({ moved: 1 });
      expect(t.looks[0]!.look, code).toMatchObject({ status: 'cancelled', reason, detail, nextCheckAt: null });
      expect(JSON.stringify(t.looks[0]!.look)).not.toContain('MagickVoice text');
    }
    // The same codes on a failed run are the failure's code, as before.
    expect(automationRunOutcomeOf('failed', 'event_not_accepted')).toMatchObject({ status: 'failed', reason: 'automation_failed' });
    expect(automationRunOutcomeOf('cancelled', null)).toMatchObject({ reason: 'automation_cancelled' });
  });

  it('a started automation still running is looked at again on the thinned schedule, flowing or not; at the end it stays Started, no note', async () => {
    const running = setup([auto()], async () => sentMessage, { automationRun: async () => runOf('running'), flowing: async () => false });
    expect(await running.check.tick()).toMatchObject({ unchanged: 1 });
    expect(running.looks[0]!.look).toMatchObject({ status: 'sent', reason: null, nextCheckAt: new Date(NOW + 13 * MIN) });
    expect(running.eventsFlowing).not.toHaveBeenCalled();
    const last = setup([auto({ checks: STATUS_CHECK_MAX_LOOKS })], async () => sentMessage, { automationRun: async () => runOf('queued') });
    expect(await last.check.tick()).toMatchObject({ stopped: 1 });
    expect(last.looks[0]!.look).toMatchObject({ status: 'sent', reason: null, nextCheckAt: null });
    const old = setup([auto({ sent_at: new Date(NOW - STATUS_CHECK_CEILING_MS) })], async () => sentMessage, { automationRun: async () => runOf('running') });
    expect(await old.check.tick()).toMatchObject({ stopped: 1 });
    expect(old.getAutomationRun).not.toHaveBeenCalled();
    expect(old.writes[0]!.move).toMatchObject({ status: 'sent', reason: null, detail: null, nextCheckAt: null });
  });

  it('a started automation MagickVoice does not have stops; another failure looks again later', async () => {
    const gone = setup([auto()], async () => sentMessage, { automationRun: async () => { throw new IntegrationTransportError({ code: 'not_found', message: 'x', status: 404, requestId: 'req_g', retryable: false }); } });
    expect(await gone.check.tick()).toMatchObject({ stopped: 1 });
    expect(gone.writes[0]!.move).toMatchObject({ status: 'sent', reason: null, nextCheckAt: null, requestId: 'req_g' });
    const busy = setup([auto()], async () => sentMessage, { automationRun: async () => { throw new IntegrationTransportError({ code: 'service_unavailable', message: 'x', status: 503, requestId: 'req_5', retryable: true }); } });
    expect(await busy.check.tick()).toMatchObject({ error: 1 });
    expect(busy.looks[0]!.look).toMatchObject({ status: 'sent', nextCheckAt: new Date(NOW + 13 * MIN), requestId: 'req_5' });
  });

  describe('a wait inside an automation (MV170)', () => {
    const DAY = 86_400_000;
    const at = (ms: number) => new Date(ms);
    const look = (checks: number, wait_looks: number, now: number, until: number | null) =>
      nextAutomationLook({ checks, wait_looks }, now, 0, until === null ? null : at(until));

    it('at a wait: just after it ends, past 48 hours, counted; at none: the thinned schedule, uncounted', () => {
      expect(look(1, 0, 15 * MIN, 5 * DAY)).toEqual({ at: at(5 * DAY + MIN), waitLooks: 1 });
      expect(look(1, 0, 15 * MIN, null)).toEqual({ at: at(180 * MIN), waitLooks: 0 });
      // A wait that has ended is none.
      expect(look(1, 0, 15 * MIN, 14 * MIN)).toEqual({ at: at(180 * MIN), waitLooks: 0 });
      expect(look(3, 0, STATUS_CHECK_CEILING_MS, null)).toEqual({ at: null, waitLooks: 0 });
    });

    it('a run that waited is still looked at past 48 hours: 15 minutes on, then an hour, four, sixteen, a day', () => {
      const waited = [1, 2, 3, 4, 5, 6, 7].map((used) => look(2, used, 5 * DAY, null));
      expect(waited.map((l) => (l.at!.getTime() - 5 * DAY) / MIN)).toEqual([15, 60, 240, 960, 1440, 1440, 1440]);
      expect(waited.map((l) => l.waitLooks)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    });

    it('at most eight such looks, none past 30 days from the start', () => {
      expect(WAIT_LOOKS_MAX).toBe(8);
      expect(look(9, 8, 5 * DAY, 6 * DAY)).toEqual({ at: null, waitLooks: 8 });
      expect(look(1, 0, 15 * MIN, WAIT_LOOK_CEILING_MS - MIN)).toEqual({ at: at(WAIT_LOOK_CEILING_MS), waitLooks: 1 });
      // A longer wait is not followed: the schedule's looks, then none (its event still finishes it).
      expect(look(1, 0, 15 * MIN, WAIT_LOOK_CEILING_MS)).toEqual({ at: at(180 * MIN), waitLooks: 0 });
      // The wait's looks do not use up the schedule's seven, nor the schedule's a wait's.
      expect(look(9, 3, 15 * MIN, null)).toMatchObject({ at: at(180 * MIN) });
      expect(look(10, 3, 15 * MIN, null)).toEqual({ at: at(15 * MIN + 240 * MIN), waitLooks: 4 });
      expect(automationLookTooLate({ checks: 7, wait_looks: 0 }, 0, 0)).toBe(false);
      expect(automationLookTooLate({ checks: 8, wait_looks: 0 }, 0, 0)).toBe(true);
      expect(automationLookTooLate({ checks: 8, wait_looks: 1 }, 5 * DAY, 0)).toBe(false);
      expect(automationLookTooLate({ checks: 2, wait_looks: 1 }, 31 * DAY, 0)).toBe(true);
    });

    const step = (index: number, over: Record<string, unknown> = {}) => ({
      index, step_id: `s${index}`, kind: 'send', channel: 'whatsapp_personal', status: 'pending', error_code: null, blank: null,
      connection_name: 'Sales phone', template_name: null, ...over,
    });
    const none = async () => { throw new Error('no message read'); };

    it('a look that finds it waiting keeps its steps and the wait, and looks again after it, however old the run', async () => {
      const until = new Date(NOW + 3 * DAY);
      const steps = [step(0, { status: 'sent' }), step(2, { status: 'waiting', channel: 'email' })];
      const t = setup([auto({ sent_at: at(NOW - 5 * DAY), checks: 4, wait_looks: 2 })], none,
        { automationRun: async () => ({ ...runOf('running'), steps, waiting_until: until.toISOString() }) });
      expect(await t.check.tick()).toMatchObject({ unchanged: 1 });
      expect(t.looks[0]!.look).toMatchObject({
        status: 'sent', nextCheckAt: new Date(until.getTime() + MIN),
        progress: { waitingUntil: until, waitLooks: 3, steps: [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }] },
      });
      // Only what the line reads is kept.
      expect(JSON.stringify(t.looks[0]!.look)).not.toContain('step_id');
    });

    it('a failed read, or the automations off, keeps the wait it knew and does not forget the steps', async () => {
      const waiting_until = new Date(NOW + DAY);
      for (const o of [{ automationRun: none }, { enabled: false }]) {
        const t = setup([auto({ waiting_until, wait_looks: 1 })], none, o);
        await t.check.tick();
        expect(t.looks[0]!.look).toMatchObject({ nextCheckAt: new Date(NOW + DAY + MIN), progress: { steps: null, waitingUntil: waiting_until, waitLooks: 2 } });
      }
    });

    describe('the early look at an automation known to wait (MV172)', () => {
      const early = (over: Partial<ClaimedStatusCheck> = {}) => auto({ sent_at: at(NOW - MIN), checks: 1, ...over });
      const running = { automationRun: async () => ({ ...runOf('running'), steps: [step(0, { status: 'sent' })], waiting_until: null }) };

      it('at its wait: the steps so far and the wait, then just after it, so no look is added', async () => {
        const until = new Date(NOW + 2 * DAY);
        const t = setup([early()], none, { automationRun: async () => ({ ...runOf('running'), steps: [step(0, { status: 'sent' })], waiting_until: until.toISOString() }) });
        await t.check.tick();
        expect(t.looks[0]!.look).toMatchObject({ nextCheckAt: new Date(until.getTime() + MIN), progress: { steps: [{ status: 'sent' }], waitingUntil: until, waitLooks: 1 } });
      });

      it('not at its wait yet: the schedule goes on at its 15 minutes', async () => {
        const t = setup([early()], none, running);
        await t.check.tick();
        expect(t.looks[0]!.look).toMatchObject({ nextCheckAt: new Date(NOW + 14 * MIN), progress: { waitLooks: 0 } });
      });

      it('120 starts a minute, every one with a wait, stay under the share an account\'s passes may reach', () => {
        const aPass = 120 / (60_000 / STATUS_CHECK_INTERVAL_MS);
        expect(aPass).toBe(30);
        expect(aPass).toBeLessThan(STATUS_CHECK_PER_ACCOUNT * LATE_LOOK_READS_SHARE);
      });

      it('near the account\'s read bound it is not asked and waits for the 15 minutes; the other looks are asked', async () => {
        const busy = Math.ceil(STATUS_CHECK_PER_ACCOUNT * LATE_LOOK_READS_SHARE);
        const others = [
          // The schedule's own look, one just after a wait, and a message's: nothing else makes them.
          auto({ id: 'due', external_id: 'mv_due', sent_at: at(NOW - 15 * MIN) }),
          early({ id: 'waited', external_id: 'mv_waited', waiting_until: at(NOW - MIN), wait_looks: 1 }),
          auto({ id: 'message', external_id: 'msg_x', action_kind: 'whatsapp_template', sent_at: at(NOW - MIN) }),
        ];
        const crowd = (n: number) => Array.from({ length: n }, (_, i) => auto({ id: `r${i}`, sent_at: at(NOW - 15 * MIN) }));
        const t = setup([early({ id: 'early', external_id: 'mv_early' }), ...others, ...crowd(busy - 4)], async () => message('sent'), running);
        await t.check.tick();
        const asked = t.getAutomationRun.mock.calls.map((c) => c[1]);
        expect(asked).not.toContain('mv_early');
        expect(asked).toEqual(expect.arrayContaining(['mv_due', 'mv_waited']));
        expect(t.getMessage).toHaveBeenCalledWith('k', 'msg_x');
        expect(t.looks.find((l) => l.id === 'early')!.look).toMatchObject({
          status: 'sent', nextCheckAt: new Date(NOW + 14 * MIN), progress: { steps: null, waitingUntil: null, waitLooks: 0 },
        });
        const room = setup([early({ id: 'early', external_id: 'mv_early' }), ...crowd(busy - 2)], none, running);
        await room.check.tick();
        expect(room.getAutomationRun.mock.calls.map((c) => c[1])).toContain('mv_early');
      });
    });

    it('one more look about 15 minutes after a finish that sent something; none when nothing was sent or no steps were reported', () => {
      const sent = [{ status: 'sent' }, { status: 'failed' }];
      expect(lateLookAt(sent, at(NOW), NOW, 'event')).toEqual(at(NOW + 15 * MIN));
      for (const steps of [null, undefined, [], [{ status: 'failed' }, { status: 'skipped' }]]) expect(lateLookAt(steps, at(NOW), NOW, 'event')).toBeNull();
      // A finish learned late: its event is a snapshot, looked at now; a read is what stands now, so no look.
      expect(lateLookAt(sent, at(NOW - DAY), NOW, 'event')).toEqual(at(NOW));
      expect(lateLookAt(sent, at(NOW - DAY), NOW, 'read')).toBeNull();
      expect(lateLookAt(sent, at(NOW - 5 * MIN), NOW, 'read')).toEqual(at(NOW + 10 * MIN));
      // A clock ahead of ours never puts it off.
      expect(lateLookAt(sent, at(NOW + DAY), NOW, 'event')).toEqual(at(NOW + 15 * MIN));
    });

    it('a look that finds it just finished asks for that one more look; the later look writes the steps and ends the checks', async () => {
      const finished = { ...runOf('succeeded'), finished_at: new Date(NOW).toISOString(), steps: [step(0, { status: 'sent' })], waiting_until: null };
      const first = setup([auto()], none, { automationRun: async () => finished });
      expect(await first.check.tick()).toMatchObject({ moved: 1 });
      expect(first.looks[0]!.look).toMatchObject({ status: 'delivered', nextCheckAt: new Date(NOW + 15 * MIN), progress: { steps: [{ status: 'sent' }], waitingUntil: null } });

      const refused = { ...finished, steps: [step(0, { status: 'failed', error_code: 'delivery_failed' })] };
      // However many looks came before, and however long ago it started.
      const later = setup([auto({ status: 'delivered', checks: 15, wait_looks: 8, sent_at: at(NOW - 29 * DAY) })], none, { automationRun: async () => refused });
      expect(await later.check.tick()).toMatchObject({ stopped: 1, moved: 0 });
      expect(later.looks[0]!.look).toMatchObject({ status: 'delivered', reason: null, nextCheckAt: null, progress: { steps: [{ status: 'failed', error_code: 'delivery_failed' }] } });
    });

    it('the later look is one: a failure ends it, its steps kept as they were', async () => {
      const t = setup([auto({ status: 'delivered' })], none, { automationRun: none });
      expect(await t.check.tick()).toMatchObject({ error: 1 });
      expect(t.looks[0]!.look).toMatchObject({ status: 'delivered', nextCheckAt: null, progress: { steps: null } });
    });

    it('the later look is dropped, nothing asked, when the account\'s reads are near their bound (MV82); another account\'s is not', async () => {
      const busy = Math.ceil(STATUS_CHECK_PER_ACCOUNT * LATE_LOOK_READS_SHARE);
      const lateLook = auto({ id: 'late', external_id: 'mv_late', status: 'delivered' });
      const crowd = (n: number) => Array.from({ length: n }, (_, i) => auto({ id: `r${i}` }));
      const other = auto({ id: 'late2', external_id: 'mv_other', status: 'delivered', account_id: 'b' });
      const t = setup([lateLook, ...crowd(busy - 1), other], none, { automationRun: async () => ({ ...runOf('running') }) });
      await t.check.tick();
      const asked = t.getAutomationRun.mock.calls.map((c) => c[1]);
      expect(asked).not.toContain('mv_late');
      expect(asked).toContain('mv_other');
      expect(t.looks.find((l) => l.id === 'late')!.look).toMatchObject({ status: 'delivered', nextCheckAt: null });
      const room = setup([lateLook, ...crowd(busy - 2)], none, { automationRun: async () => ({ ...runOf('running') }) });
      await room.check.tick();
      expect(room.getAutomationRun.mock.calls.map((c) => c[1])).toContain('mv_late');
    });
  });
});
});
