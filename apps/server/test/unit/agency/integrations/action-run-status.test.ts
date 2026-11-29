import { describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const {
  STATUS_CHECK_CEILING_MS,
  failureReasonOf,
  isStillTracked,
  movesForward,
  nextCheckAt,
  runStatusOf,
} = await import('../../../../src/agency/integrations/action-run-status.js');
const { ActionRunStatusCheck } = await import('../../../../src/agency/integrations/action-run-status-check.js');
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
    let at = 60_000;
    const looks = [at];
    for (let n = 1; ; n++) {
      const next = nextCheckAt(n, sent, at);
      if (next === null) break;
      at = next.getTime();
      looks.push(at);
    }
    expect(looks.map((ms) => Math.round(ms / 60_000))).toEqual([1, 5, 30, 180, 720, 1440, 2879]);
  });
  it('never past 48 hours after the send', () => {
    expect(nextCheckAt(6, sent, STATUS_CHECK_CEILING_MS - 86_340_000)).toEqual(new Date(STATUS_CHECK_CEILING_MS));
    expect(nextCheckAt(6, sent, STATUS_CHECK_CEILING_MS - 86_339_000)).toBeNull();
    expect(nextCheckAt(7, sent, 1_000)).toEqual(new Date(86_401_000));
  });
  it('an account at its full sending pace needs fewer reads a minute than the check allows (MV82)', () => {
    // 20 sends a minute (MV54) × at most 7 looks each, against 50 per 15 s pass.
    expect(20 * 7).toBeLessThan(50 * (60_000 / 15_000));
  });
});

describe('ActionRunStatusCheck over doubles (MV70–MV74)', () => {
  const NOW = 1_000_000_000;
  const claim = (over: Partial<ClaimedStatusCheck> = {}): ClaimedStatusCheck => ({
    id: 'r1', tenant_id: 't', account_id: 'a', external_id: 'msg_1', status: 'sent', sent_at: new Date(NOW - 120_000), checks: 1, ...over,
  });
  const message = (status: string, failure: { code: string; message: string } | null = null) => ({
    id: 'msg_1', connection_id: 'c', channel: 'whatsapp', to: '+919800000001', type: 'template', template: null, status, failure,
    created_at: '', updated_at: '', sent_at: null, delivered_at: status === 'delivered' || status === 'read' ? '2026-11-29T10:00:00.000Z' : null,
    read_at: status === 'read' ? '2026-11-29T10:05:00.000Z' : null, failed_at: null,
  });
  function setup(runs: ClaimedStatusCheck[], answer: () => Promise<unknown>, o: { enabled?: boolean; key?: OpenedIntegrationKey; written?: boolean } = {}) {
    const writes: Array<{ id: string; checks: number; move: ActionRunStatusMove }> = [];
    const repo = {
      claimStatusChecks: vi.fn(async () => runs),
      recordStatusCheck: vi.fn(async (id: string, checks: number, move: ActionRunStatusMove) => { writes.push({ id, checks, move }); return o.written ?? true; }),
    };
    const retrieveMessage = vi.fn(async (_key: string, _id: string) => ({ data: await answer(), requestId: 'req_r' }));
    const transport = { me: vi.fn(), listConnections: vi.fn(), getConnection: vi.fn(), listTemplates: vi.fn(), getTemplate: vi.fn(), sendMessage: vi.fn(), retrieveMessage };
    const check = new ActionRunStatusCheck({
      transport: transport as never, repo, now: () => NOW,
      resolveApiKey: async () => o.key ?? { kind: 'key', apiKey: 'k', keyRef: 'link_1:1' },
      isEnabled: async () => o.enabled ?? true,
    });
    return { check, repo, writes, retrieveMessage };
  }

  it('checks the accounts side by side, each account\'s runs in order: a slow read holds up only its own account', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const runs = [claim({ id: 'a1', external_id: 'slow' }), claim({ id: 'a2' }), claim({ id: 'b1', account_id: 'b' })];
    const { check, retrieveMessage } = setup(runs, async () => message('sent'));
    retrieveMessage.mockImplementation(async (_key: string, id: string) => {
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

  it('a delivered message moves the run, its time kept, the next look after the backoff', async () => {
    const { check, writes, retrieveMessage } = setup([claim({ checks: 2 })], async () => message('delivered'));
    expect(await check.tick()).toMatchObject({ moved: 1 });
    expect(retrieveMessage).toHaveBeenCalledWith('k', 'msg_1');
    expect(writes[0]).toEqual({ id: 'r1', checks: 2, move: {
      status: 'delivered', reason: null, detail: null,
      deliveredAt: new Date('2026-11-29T10:00:00.000Z'), readAt: null, nextCheckAt: new Date(NOW + 1_500_000), requestId: 'req_r',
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
    expect(sent.retrieveMessage).not.toHaveBeenCalled();
    expect(sent.writes[0]!.move).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', nextCheckAt: null });
    const delivered = setup([claim({ sent_at: old, status: 'delivered' })], async () => message('read'));
    await delivered.check.tick();
    expect(delivered.writes[0]!.move).toMatchObject({ status: 'delivered', reason: null, nextCheckAt: null });
  });

  it('the last look before the ceiling that finds it still sent stops with the note', async () => {
    const { check, writes } = setup([claim({ checks: 40, sent_at: new Date(NOW - STATUS_CHECK_CEILING_MS + 1_000) })], async () => message('sent'));
    expect(await check.tick()).toMatchObject({ stopped: 1 });
    expect(writes[0]!.move).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', nextCheckAt: null });
  });

  it('automations off, or a link that cannot be used now: held, nothing asked; no live link: stopped', async () => {
    const off = setup([claim()], async () => message('read'), { enabled: false });
    expect(await off.check.tick()).toMatchObject({ held: 1 });
    expect(off.retrieveMessage).not.toHaveBeenCalled();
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
    expect(busy.writes[0]!.move).toMatchObject({ status: 'sent', nextCheckAt: new Date(NOW + 240_000), requestId: 'req_429' });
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
});
