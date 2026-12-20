import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SEC29: an agent whose seat was removed stops working at once. Their station is ended as Leave
 * ends it (lease cleared, row left, Need help closed, station detached, an away phone told) and
 * its socket closed 4404 `access_removed`, but never while a call is in flight: then the end
 * waits and is looked at again. A media worker never ends a station it does not hold.
 */

const { auditLog } = vi.hoisted(() => ({ auditLog: vi.fn() }));
vi.mock('../../../src/audit/platform/audit-logger.js', () => ({ platformAuditLogger: { log: auditLog } }));
vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  StationSeatGuard,
  ACCESS_REMOVED_CLOSE_REASON,
  SIGNED_OUT_CLOSE_REASON,
  stationAccessGone,
} from '../../../src/agency/station-seat-guard.js';

const SESSION = {
  id: 'sess-1',
  tenant_id: 'tenant-1',
  account_id: 'acc-1',
  campaign_id: 'camp-1',
  agent_user_id: 'user-1',
  left_at: null,
  away_ring_since: null,
  station_device_id: null,
} as any;

function harness(opts: { socket?: boolean; endDetached?: boolean } = {}) {
  const socket = { close: vi.fn() };
  const inFlight = { attempt: false, redial: false, softphone: false, inbound: false };
  const runtime = {
    stations: {
      socketFor: vi.fn(() => (opts.socket === false ? undefined : socket)),
      stationPresence: vi.fn(async () => 'absent' as const),
      detach: vi.fn(async () => undefined),
      sessionEnded: vi.fn(),
    },
    agents: {
      get: vi.fn(async (): Promise<{ state: string; ring?: boolean } | null> => ({ state: 'available' })),
      clear: vi.fn(async () => undefined),
      inboundCallOf: vi.fn(async (): Promise<string | null> => null),
    },
    dialer: {
      hasLiveAttempt: vi.fn(() => inFlight.attempt),
      hasRedialInFlight: vi.fn(() => inFlight.redial),
    },
    softphone: { hasLiveCall: vi.fn(() => inFlight.softphone) },
    inbound: { findCallForSession: vi.fn(() => (inFlight.inbound ? { id: 'call' } : null)) },
    awayRing: { sendRingOff: vi.fn() },
    floorAssist: { endWithSession: vi.fn(async () => undefined) },
  };
  const repo = {
    findLiveForAgent: vi.fn(async () => SESSION),
    findByIdWithSeat: vi.fn(async () => ({ ...SESSION, seat_active: false })),
    leave: vi.fn(async () => undefined),
  };
  const guard = new StationSeatGuard(runtime as any, {
    endDetached: opts.endDetached ?? true,
    retryMs: 50,
    repo: repo as any,
  });
  return { guard, runtime, repo, socket, inFlight };
}

beforeEach(() => auditLog.mockClear());
afterEach(() => vi.useRealTimers());

describe('StationSeatGuard.recheckUser — after a membership was revoked', () => {
  it('ends the live session of an agent no seat reaches any more, as Leave ends it, and closes the station 4404', async () => {
    const { guard, runtime, repo, socket } = harness();

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('ended');

    expect(repo.findLiveForAgent).toHaveBeenCalledWith('tenant-1', 'user-1');
    expect(runtime.agents.clear).toHaveBeenCalledWith('sess-1');
    expect(repo.leave).toHaveBeenCalledWith('sess-1');
    expect(runtime.floorAssist.endWithSession).toHaveBeenCalledWith('sess-1');
    expect(runtime.stations.detach).toHaveBeenCalledWith('sess-1');
    expect(runtime.stations.sessionEnded).toHaveBeenCalledWith('sess-1');
    expect(socket.close).toHaveBeenCalledWith(4404, ACCESS_REMOVED_CLOSE_REASON);
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      tenant_id: 'tenant-1',
      actor_type: 'system',
      action: 'agency_session.left',
      resource_id: 'sess-1',
      details: expect.objectContaining({ reason: 'access_removed', agent_user_id: 'user-1' }),
    }));
    // The row is left before the socket closes, so the close handler finds a left session.
    expect(repo.leave.mock.invocationCallOrder[0]!).toBeLessThan(socket.close.mock.invocationCallOrder[0]!);
  });

  it('keeps a session another seat still reaches (an account seat beside the one removed)', async () => {
    const { guard, repo, socket } = harness();
    repo.findByIdWithSeat.mockResolvedValue({ ...SESSION, seat_active: true });

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('kept');
    expect(repo.leave).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('does nothing for an agent with no live session there', async () => {
    const { guard, repo } = harness();
    repo.findLiveForAgent.mockResolvedValue(null as any);

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('kept');
    expect(repo.findByIdWithSeat).not.toHaveBeenCalled();
  });

  it('never throws: a failed read keeps the station for the presence renewal to look at', async () => {
    const { guard, repo } = harness();
    repo.findLiveForAgent.mockRejectedValue(new Error('db down'));

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('kept');
  });

  it('a failed end is not thrown either', async () => {
    const { guard, repo } = harness();
    repo.leave.mockRejectedValue(new Error('db down'));

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('kept');
  });
});

describe('StationSeatGuard.seatGone — a live call finishes first', () => {
  for (const what of ['attempt', 'redial', 'softphone', 'inbound'] as const) {
    it(`defers the end while a ${what} is in flight, then ends once it is over`, async () => {
      vi.useFakeTimers();
      const { guard, repo, socket, inFlight } = harness();
      inFlight[what] = true;

      await expect(guard.seatGone(SESSION)).resolves.toBe('deferred');
      expect(repo.leave).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();

      // Still on the call at the next look: still deferred.
      await vi.advanceTimersByTimeAsync(60);
      expect(repo.leave).not.toHaveBeenCalled();

      inFlight[what] = false;
      await vi.advanceTimersByTimeAsync(60);
      expect(repo.leave).toHaveBeenCalledWith('sess-1');
      expect(socket.close).toHaveBeenCalledWith(4404, 'access_removed');
      guard.stop();
    });
  }

  for (const state of ['reserved', 'on_call'] as const) {
    it(`defers while the shared lease says ${state} (a media worker cannot see the inbound connector)`, async () => {
      vi.useFakeTimers();
      const { guard, runtime, repo } = harness();
      runtime.agents.get.mockResolvedValue({ state });

      await expect(guard.seatGone(SESSION)).resolves.toBe('deferred');
      runtime.agents.get.mockResolvedValue({ state: 'available' });
      await vi.advanceTimersByTimeAsync(60);
      expect(repo.leave).toHaveBeenCalledWith('sess-1');
      guard.stop();
    });
  }

  it('defers while the session holds an inbound call claim in the shared lease', async () => {
    const { guard, runtime, repo } = harness();
    runtime.agents.inboundCallOf.mockResolvedValue('inbound-1');

    await expect(guard.seatGone(SESSION)).resolves.toBe('deferred');
    expect(repo.leave).not.toHaveBeenCalled();
    guard.stop();
  });

  it('drops a deferred end when a seat reaches the session again meanwhile', async () => {
    vi.useFakeTimers();
    const { guard, repo, inFlight } = harness();
    inFlight.attempt = true;
    await guard.seatGone(SESSION);

    inFlight.attempt = false;
    repo.findByIdWithSeat.mockResolvedValue({ ...SESSION, seat_active: true });
    await vi.advanceTimersByTimeAsync(60);

    expect(repo.leave).not.toHaveBeenCalled();
    guard.stop();
  });

  it('stop() cancels a deferred end', async () => {
    vi.useFakeTimers();
    const { guard, repo, inFlight } = harness();
    inFlight.attempt = true;
    await guard.seatGone(SESSION);
    guard.stop();
    inFlight.attempt = false;
    await vi.advanceTimersByTimeAsync(200);

    expect(repo.leave).not.toHaveBeenCalled();
  });

  it('runs one end at a time per session', async () => {
    const { guard, repo } = harness();
    const [a, b] = await Promise.all([guard.seatGone(SESSION), guard.seatGone(SESSION)]);

    expect([a, b]).toEqual(['ended', 'ended']);
    expect(repo.leave).toHaveBeenCalledTimes(1);
  });

  it('tells an away phone its session is gone (ring_off, left)', async () => {
    const { guard, runtime } = harness();
    runtime.agents.get.mockResolvedValue({ state: 'break', ring: true });

    await guard.seatGone({ ...SESSION, station_device_id: 'dev-1' });

    expect(runtime.awayRing.sendRingOff).toHaveBeenCalledWith('user-1', 'dev-1', 'sess-1', 'left', null);
  });
});

describe('StationSeatGuard — a session with no station here', () => {
  it('a media worker (endDetached false) leaves it to the process that holds it', async () => {
    const { guard, repo } = harness({ socket: false, endDetached: false });

    await expect(guard.seatGone(SESSION)).resolves.toBe('kept');
    expect(repo.leave).not.toHaveBeenCalled();
  });

  it('one process ends it when no station is attached anywhere and nothing is in flight', async () => {
    const { guard, runtime, repo } = harness({ socket: false });
    runtime.agents.get.mockResolvedValue({ state: 'offline' });

    await expect(guard.seatGone(SESSION)).resolves.toBe('ended');
    expect(repo.leave).toHaveBeenCalledWith('sess-1');
  });

  it('keeps it while a station may be attached elsewhere (presence not absent)', async () => {
    const { guard, runtime, repo } = harness({ socket: false });
    runtime.stations.stationPresence.mockResolvedValue('unknown' as any);

    await expect(guard.seatGone(SESSION)).resolves.toBe('kept');
    expect(repo.leave).not.toHaveBeenCalled();
  });

  it('keeps it while its lease says a call or ring is under way', async () => {
    const { guard, runtime, repo } = harness({ socket: false });
    runtime.agents.get.mockResolvedValue({ state: 'reserved' });

    await expect(guard.seatGone(SESSION)).resolves.toBe('kept');
    expect(repo.leave).not.toHaveBeenCalled();
  });
});

/**
 * SEC34: "Sign out of all devices" ends the person's stations the same way: the row says
 * `signed_out` (their sign-ins were revoked at or after the session began), and the close and the
 * audit row say `signed_out`.
 */
describe('StationSeatGuard — signed out of every device (SEC34)', () => {
  it('reads why a session may not go on: the seat first, then the sign-out, and only explicit values', () => {
    expect(stationAccessGone({ seat_active: true, signed_out: false })).toBeNull();
    expect(stationAccessGone({ seat_active: true, signed_out: true })).toBe(SIGNED_OUT_CLOSE_REASON);
    expect(stationAccessGone({ seat_active: false, signed_out: true })).toBe(ACCESS_REMOVED_CLOSE_REASON);
    expect(stationAccessGone({ seat_active: false })).toBe(ACCESS_REMOVED_CLOSE_REASON);
    // A row read without the columns (the plain read, a double) is never ended.
    expect(stationAccessGone({})).toBeNull();
  });

  it('recheckUser ends a session whose agent was signed out though their seat stands, closing 4404 `signed_out`', async () => {
    const { guard, repo, socket } = harness();
    repo.findByIdWithSeat.mockResolvedValue({ ...SESSION, seat_active: true, signed_out: true });

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('ended');

    expect(repo.leave).toHaveBeenCalledWith('sess-1');
    expect(socket.close).toHaveBeenCalledWith(4404, 'signed_out');
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'agency_session.left', details: expect.objectContaining({ reason: 'signed_out' }),
    }));
  });

  it('keeps a session whose agent was not signed out and still holds a seat', async () => {
    const { guard, repo } = harness();
    repo.findByIdWithSeat.mockResolvedValue({ ...SESSION, seat_active: true, signed_out: false });

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('kept');
    expect(repo.leave).not.toHaveBeenCalled();
  });

  it('a live call finishes first, then the station ends `signed_out`', async () => {
    vi.useFakeTimers();
    const { guard, repo, socket, inFlight } = harness();
    repo.findByIdWithSeat.mockResolvedValue({ ...SESSION, seat_active: true, signed_out: true });
    inFlight.attempt = true;

    await expect(guard.recheckUser('tenant-1', 'user-1')).resolves.toBe('deferred');
    expect(repo.leave).not.toHaveBeenCalled();

    inFlight.attempt = false;
    await vi.advanceTimersByTimeAsync(60);
    expect(repo.leave).toHaveBeenCalledWith('sess-1');
    expect(socket.close).toHaveBeenCalledWith(4404, 'signed_out');
  });
});
