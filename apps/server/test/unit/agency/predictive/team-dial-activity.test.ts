import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { TeamDialActivity, TEAM_DIAL_ACTIVITY_INTERVAL_MS } = await import('../../../../src/agency/predictive/team-dial-activity.js');
const { failedBatchRead } = await import('../../../../src/agency/agent-state-machine.js');

/*
 * The team's dial activity (AS21) on fake timers: when it checks, what it sends, to whom. The
 * same rules on real Postgres and Redis through the dialer: `test/integration/agency/pooled-dialing.test.ts`.
 */

interface World {
  ringing: Map<string, number>;
  /** sessionId → campaignId. */
  stations: Map<string, string>;
  /** sessionId → agent state. */
  states: Map<string, string>;
  sent: Array<{ sessionId: string; frame: Record<string, unknown> }>;
  readFails: boolean;
  activity: InstanceType<typeof TeamDialActivity>;
}

function world(): World {
  const w = {
    ringing: new Map<string, number>(),
    stations: new Map<string, string>(),
    states: new Map<string, string>(),
    sent: [] as World['sent'],
    readFails: false,
  } as World;
  w.activity = new TeamDialActivity({
    ringing: (c) => w.ringing.get(c) ?? 0,
    stations: {
      sessionIdsForCampaign: (c) => [...w.stations].filter(([, cid]) => cid === c).map(([id]) => id),
      get: (id) => (w.stations.has(id) ? { campaignId: w.stations.get(id)! } as never : undefined),
      send: (sessionId, frame) => { w.sent.push({ sessionId, frame: frame as never }); return true; },
    },
    agents: {
      getMany: async (ids) => (w.readFails
        ? failedBatchRead(ids.length)
        : ids.map((id) => (w.states.has(id) ? { state: w.states.get(id) } as never : null))),
    },
  });
  return w;
}

/** Run due timers and the sends they start (a resolved promise per send). */
async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

let w: World;
beforeEach(() => {
  vi.useFakeTimers();
  w = world();
  w.stations.set('s1', 'c1');
  w.stations.set('s2', 'c1');
  w.stations.set('s3', 'c1');
  w.stations.set('other', 'c2');
  w.states.set('s1', 'available');
  w.states.set('s2', 'on_call');
  w.states.set('s3', 'available');
  w.states.set('other', 'available');
});
afterEach(() => {
  w.activity.stop();
  vi.useRealTimers();
});

describe('team dial activity (AS21)', () => {
  it('a dial placed: `ringing: true` at once to the campaign\'s available agents only, never to one on a call or another campaign', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    expect(w.sent).toEqual([]);
    await tick(0);
    expect(w.sent).toEqual([
      { sessionId: 's1', frame: { event: 'team_dial_activity', campaign_id: 'c1', ringing: true } },
      { sessionId: 's3', frame: { event: 'team_dial_activity', campaign_id: 'c1', ringing: true } },
    ]);
    expect(w.activity.stateFor('c1')).toEqual({ ringing: true });
    expect(w.activity.stateFor('c2')).toEqual({ ringing: false });
  });

  it('sends only on a change, and checks at most once a second while something rings', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    expect(w.sent).toHaveLength(2);
    // More dials, more counted: still ringing, nothing to say.
    w.ringing.set('c1', 3);
    w.activity.noteRinging('c1');
    w.activity.noteRinging('c1');
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS * 3);
    expect(w.sent).toHaveLength(2);
    // Everything answered or ended: `false` at the next second's check, not before.
    w.ringing.set('c1', 0);
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS - 1);
    expect(w.sent).toHaveLength(2);
    await tick(1);
    expect(w.sent.slice(2).map((s) => s.frame['ringing'])).toEqual([false, false]);
    // Quiet: no poll runs while nothing rings.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces: a dial placed under a second after the last frame waits for the second; one that ended by then sends nothing', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    w.ringing.set('c1', 0);
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS);
    expect(w.sent.map((s) => s.frame['ringing'])).toEqual([true, true, false, false]);
    // 200 ms later a dial rings and ends inside the same second: nothing at all.
    await tick(200);
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(300);
    w.ringing.set('c1', 0);
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS);
    expect(w.sent).toHaveLength(4);
    // The last frame went out over a second ago: the next dial is said at once.
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    expect(w.sent.slice(4).map((s) => s.frame['ringing'])).toEqual([true, true]);
  });

  it('a dial placed under a second after a frame is said when the second is up, not before', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    w.ringing.set('c1', 0);
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS);
    expect(w.sent).toHaveLength(4);
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS - 1);
    expect(w.sent).toHaveLength(4);
    await tick(1);
    expect(w.sent.slice(4).map((s) => s.frame['ringing'])).toEqual([true, true]);
  });

  it('an agent entering `available` is told the campaign\'s last value; nothing for a campaign that never rang here', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    w.sent.length = 0;
    w.activity.onAgentAvailable('s2');
    expect(w.sent).toEqual([{ sessionId: 's2', frame: { event: 'team_dial_activity', campaign_id: 'c1', ringing: true } }]);
    w.activity.onAgentAvailable('other');
    w.activity.onAgentAvailable('gone');
    expect(w.sent).toHaveLength(1);
  });

  it('a failed read of the agents\' states sends to every station of the campaign', async () => {
    w.readFails = true;
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    expect(w.sent.map((s) => s.sessionId)).toEqual(['s1', 's2', 's3']);
  });

  it('a campaign forgotten while said to be ringing (paused, made power) is sent one closing `false`, to every station, then nothing more', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    w.activity.noteRinging('c2');
    await tick(0);
    w.sent.length = 0;
    // Pacing gives the campaign up (a pause) while its pooled dial still rings.
    w.activity.forget('c1');
    // At once, with no state read: the agent on a call holds the `true` too.
    expect(w.sent).toEqual(['s1', 's2', 's3'].map((sessionId) => (
      { sessionId, frame: { event: 'team_dial_activity', campaign_id: 'c1', ringing: false } }
    )));
    w.sent.length = 0;
    // Its poll is gone: the end of its ringing sends nothing more.
    w.ringing.set('c1', 0);
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS * 3);
    expect(w.sent.filter((s) => s.frame['campaign_id'] === 'c1')).toEqual([]);
    w.activity.onAgentAvailable('s1');
    expect(w.sent.filter((s) => s.frame['campaign_id'] === 'c1')).toEqual([]);
    expect(w.activity.stateFor('c1')).toEqual({ ringing: false });
    // Forgotten twice (pause, then a switch to power): nothing the second time.
    w.activity.forget('c1');
    expect(w.sent).toEqual([]);
    // Another campaign is untouched; one never said to be ringing is forgotten in silence.
    w.activity.onAgentAvailable('other');
    expect(w.sent.at(-1)).toEqual({ sessionId: 'other', frame: { event: 'team_dial_activity', campaign_id: 'c2', ringing: false } });
    w.sent.length = 0;
    w.activity.forget('c2');
    w.activity.forget('never-seen');
    expect(w.sent).toEqual([]);
  });

  it('a send of `true` still reading the states when the campaign is forgotten does not land after the closing `false`', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const real = w.activity;
    real.stop();
    w.activity = new TeamDialActivity({
      ringing: (c) => w.ringing.get(c) ?? 0,
      stations: {
        sessionIdsForCampaign: (c) => [...w.stations].filter(([, cid]) => cid === c).map(([id]) => id),
        get: () => undefined,
        send: (sessionId, frame) => { w.sent.push({ sessionId, frame: frame as never }); return true; },
      },
      agents: { getMany: async (ids) => { await gate; return ids.map(() => ({ state: 'available' }) as never); } },
    });
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    await tick(0);
    expect(w.sent).toEqual([]);
    w.activity.forget('c1');
    release();
    await tick(0);
    expect(w.sent.map((s) => s.frame['ringing'])).toEqual([false, false, false]);
  });

  it('stop clears its timers and sends nothing after', async () => {
    w.ringing.set('c1', 1);
    w.activity.noteRinging('c1');
    w.activity.stop();
    await tick(TEAM_DIAL_ACTIVITY_INTERVAL_MS * 2);
    expect(w.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
