// The trunk sync (docs/gossip.md GS8) against the SDK's fake edge: what reaches the edge, what the
// page is told of each trunk, and what happens when the edge restarts, is down, refuses, or the
// database or a password cannot be read. The rows are in memory here; the repository's own suite
// covers the SQL.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge } from '@magick-comms/gossip-sdk/testing';
import type { GossipTrunkSyncRecord } from '@magick-agency/db/models/gossip-trunk.model';

const metrics = vi.hoisted(() => ({ failure: vi.fn(), prime: vi.fn(), provider: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/voice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability/metrics/voice')>()),
  trackGossipTrunkSyncFailure: metrics.failure,
  primeGossipTrunkSync: metrics.prime,
  setGossipTrunkSyncProvider: metrics.provider,
}));
const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock('@magick-agency/observability', async (importOriginal) => {
  const level = (...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Object ? Object.values(a).map(String) : a))); };
  return { ...(await importOriginal<object>()), createChildLogger: () => ({ info: level, warn: level, error: level, debug: level }) };
});

import { GossipTrunkSync, getGossipTrunkSync, startGossipTrunkSync } from '../../../../src/telephony/gossip/gossip-trunk-sync.js';
import { getGossipSync } from '../../../../src/telephony/gossip/gossip-sync-seam.js';
import { trunkSealContext } from '../../../../src/telephony/gossip/gossip-trunk-seal.js';
import { GOSSIP_PROVIDER } from '../../../../src/telephony/gossip/gossip-edge.js';
import type { CredentialSealer } from '../../../../src/telephony/credentials/credential-sealer.js';
import { digestSettings, ipSettings, testSealer } from '../../../helpers/gossip-trunks.js';

const CONSUMER = 'agency-test';
const TOKEN = 'edge-token-0123456789';
const PASSWORD = 'pa55-word';
// Waits short enough for a test and long enough that nothing here passes by a retry alone.
const timing = { retryBaseMs: 20, retryMaxMs: 40, authRetryMs: 40, checkIntervalMs: 60_000, hintGapMs: 50 };
/** The SDK leaves a second between runs its own timer starts. */
const SDK_GAP = { timeout: 4_000 };

let edge: FakeEdge;
let rows: GossipTrunkSyncRecord[];
let sealer: CredentialSealer;
let sync: GossipTrunkSync;
let listForSync: ReturnType<typeof vi.fn<() => Promise<GossipTrunkSyncRecord[]>>>;

const clientOf = (e: FakeEdge, token = TOKEN) => new GossipClient({ baseUrl: 'http://edge.test', token, fetch: e.fetch });
const make = (over: { client?: GossipClient; consumer?: string; sealer?: CredentialSealer | null } = {}) =>
  new GossipTrunkSync({ client: clientOf(edge), consumer: CONSUMER, repo: { listForSync }, sealer, timing, ...over });

const ipTrunk = (over: Partial<GossipTrunkSyncRecord> = {}): GossipTrunkSyncRecord =>
  ({ id: randomUUID(), tenant_id: null, config: { ...ipSettings() }, password_version: 0, sealed: null, ...over });
async function digestTrunk(password = PASSWORD, by = sealer): Promise<GossipTrunkSyncRecord> {
  const id = randomUUID();
  return { id, tenant_id: null, config: { ...digestSettings() }, password_version: 1, sealed: await by.seal({ password }, trunkSealContext(id, null, 1)) };
}
const state = (id: string) => sync.itemStatus(id, sync.status()).sync;

beforeEach(() => {
  edge = new FakeEdge({ consumer: CONSUMER, token: TOKEN });
  rows = [];
  sealer = testSealer();
  listForSync = vi.fn(async () => structuredClone(rows));
  logged.length = 0;
  vi.clearAllMocks();
});
afterEach(async () => { await sync?.stop(); });

describe('GossipTrunkSync', () => {
  it('seals under the carrier`s own name', () => {
    expect(trunkSealContext('t', null, 3)).toEqual({ provider: GOSSIP_PROVIDER, credentialId: 't', tenantId: 'shared', secretVersion: 3 });
    expect(trunkSealContext('t', 'ten', 3).tenantId).toBe('ten');
  });

  it('pushes every trunk at the start, with the opened password, and logs none', async () => {
    const a = await digestTrunk();
    const b = ipTrunk();
    rows = [a, b];
    sync = make();
    expect(state(a.id)).toBe('pending');
    sync.start();
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([a.id, b.id].sort()));
    expect(edge.trunkConfig(a.id)).toMatchObject({ host: 'sip.example.com', auth: { mode: 'digest', username: 'agency', password: PASSWORD } });
    await vi.waitFor(() => expect([state(a.id), state(b.id)]).toEqual(['synced', 'synced']));
    expect(JSON.stringify(logged)).not.toContain(PASSWORD);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
    expect(edge.numbers).toEqual({});
  });

  it('takes the last trunk off the edge when it is disabled', async () => {
    rows = [ipTrunk()];
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(edge.trunkIds).toHaveLength(1));
    const { id } = rows[0]!;
    rows = [];
    sync.trunkChanged(id);
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([]));
  });

  it('a read that fails removes nothing, and is tried again', async () => {
    rows = [ipTrunk()];
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(edge.trunkIds).toHaveLength(1));
    listForSync.mockRejectedValueOnce(new Error('database away'));
    sync.trunkChanged(rows[0]!.id);
    await vi.waitFor(() => expect(metrics.failure).toHaveBeenCalledWith('source'));
    expect(edge.trunkIds).toHaveLength(1);
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
  });

  it('an unreadable password holds that trunk as it is and pushes the others', async () => {
    const held = await digestTrunk();
    rows = [held];
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([held.id]));
    const other = ipTrunk();
    // Sealed to another trunk: moved by hand in the database, or a lost key.
    held.sealed = (await digestTrunk()).sealed;
    held.config = { ...digestSettings({ host: 'changed.example.com' }) };
    rows = [held, other];
    sync.trunkChanged(other.id);
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([held.id, other.id].sort()));
    expect(edge.trunkConfig(held.id)?.host).toBe('sip.example.com');
    await vi.waitFor(() => expect([state(held.id), state(other.id)]).toEqual(['password_unreadable', 'synced']));
  });

  it('without a key, or with a digest trunk that has no password, the same', async () => {
    const a = await digestTrunk();
    const b: GossipTrunkSyncRecord = { ...(await digestTrunk()), sealed: null };
    rows = [a, b];
    sync = make({ sealer: null });
    sync.start();
    await vi.waitFor(() => expect([state(a.id), state(b.id)]).toEqual(['password_unreadable', 'password_unreadable']));
    expect(edge.trunkIds).toEqual([]);
  });

  it('a key service that cannot be reached fails the run, which is tried again soon', async () => {
    rows = [await digestTrunk()];
    const { id } = rows[0]!;
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(state(id)).toBe('synced'));
    // The edge restarts while KMS throttles: held back, the trunk would be gone until the next check.
    const throttled = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const open = vi.spyOn(sealer, 'open').mockRejectedValue(throttled);
    edge.restart();
    sync.handleCallback(edge.edgeStarted());
    await vi.waitFor(() => expect(sync.status()).toMatchObject({ state: 'failing', lastOutcome: 'source_error' }));
    expect(metrics.failure).toHaveBeenCalledWith('source');
    expect(state(id)).not.toBe('password_unreadable');
    expect(edge.trunkIds).toEqual([]);
    open.mockRestore();
    await vi.waitFor(() => expect(edge.trunkConfig(id)).toMatchObject({ auth: { password: PASSWORD } }), SDK_GAP);
  });

  it('tells a callback whether it was taken: not before the start, nor after the stop', async () => {
    sync = make();
    expect(sync.handleCallback(edge.edgeStarted())).toBe(false);
    sync.start();
    expect(sync.handleCallback(edge.edgeStarted())).toBe(true);
    await sync.stop();
    expect(sync.handleCallback(edge.edgeStarted())).toBe(false);
  });

  // Only the SDK's own checks count, four in a row, and a second is their least gap.
  it('says so when another deployment uses the same account: each keeps removing the other`s trunks', { timeout: 20_000 }, async () => {
    const checks = { ...timing, checkIntervalMs: 1_000 };
    rows = [ipTrunk()];
    const stop = startGossipTrunkSync({ client: clientOf(edge), consumer: CONSUMER, repo: { listForSync }, sealer, timing: checks });
    sync = getGossipTrunkSync()!;
    const read = metrics.provider.mock.calls[0]![0] as () => { failing: boolean; contested: boolean };
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
    expect(read().contested).toBe(false);
    const theirRows = [ipTrunk()];
    const theirs = new GossipTrunkSync({ client: clientOf(edge), consumer: CONSUMER, repo: { listForSync: async () => structuredClone(theirRows) }, sealer, timing: checks });
    theirs.start();
    try {
      // Every run completes, so `failing` never says it.
      await vi.waitFor(() => expect(read()).toMatchObject({ contested: true, failing: false }), { timeout: 15_000 });
      expect(sync.status()).toMatchObject({ contested: true, state: 'degraded', lastOutcome: 'complete' });
      expect(metrics.failure).toHaveBeenCalledWith('conflict');
    } finally {
      await theirs.stop();
      await stop();
    }
  });

  it('pushes again after the edge restarted and said so', async () => {
    rows = [ipTrunk(), ipTrunk()];
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(edge.trunkIds).toHaveLength(2));
    edge.restart();
    expect(edge.trunkIds).toEqual([]);
    sync.handleCallback(edge.edgeStarted());
    await vi.waitFor(() => expect(edge.trunkIds).toHaveLength(2));
  });

  it('starts while the edge is down, says so, and pushes once it is back', async () => {
    rows = [ipTrunk()];
    edge.down();
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(sync.status()).toMatchObject({ state: 'failing', lastOutcome: 'unreachable' }));
    expect(metrics.failure).toHaveBeenCalledWith('edge');
    expect(state(rows[0]!.id)).toBe('pending');
    edge.up();
    await vi.waitFor(() => expect(state(rows[0]!.id)).toBe('synced'), SDK_GAP);
    expect(edge.trunkIds).toHaveLength(1);
  });

  it('an edit made while a push is on its way is pushed too, and pending until then', async () => {
    const t = ipTrunk();
    rows = [t];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The first read is answered late, with the row as it was before the edit.
    const before = structuredClone(rows);
    listForSync.mockImplementationOnce(async () => { await held; return before; });
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(listForSync).toHaveBeenCalled());
    t.config = { ...ipSettings({ port: 5080 }) };
    sync.trunkChanged(t.id);
    expect(state(t.id)).toBe('pending');
    release();
    await vi.waitFor(() => expect(edge.trunkConfig(t.id)?.port).toBe(5080));
    await vi.waitFor(() => expect(state(t.id)).toBe('synced'));
  });

  it('an edit the edge was down for stays pending until a run that has read it completes', async () => {
    rows = [ipTrunk()];
    sync = make();
    sync.start();
    const { id } = rows[0]!;
    await vi.waitFor(() => expect(state(id)).toBe('synced'));
    edge.down();
    rows[0]!.config = { ...ipSettings({ port: 5090 }) };
    sync.trunkChanged(id);
    await vi.waitFor(() => expect(sync.status().state).toBe('failing'));
    expect(state(id)).toBe('pending');
    edge.up();
    await vi.waitFor(() => expect(state(id)).toBe('synced'), SDK_GAP);
    expect(edge.trunkConfig(id)?.port).toBe(5090);
  });

  it('says what the edge refused, by its code and field', async () => {
    rows = [ipTrunk({ config: { ...ipSettings({ port: 0 }) } })];
    sync = make();
    sync.start();
    const { id } = rows[0]!;
    await vi.waitFor(() => expect(sync.itemStatus(id, sync.status())).toMatchObject({ sync: 'refused', code: expect.any(String), field: expect.stringContaining('port') }));
    expect(sync.status().state).toBe('degraded');
  });

  it('writes nothing with a wrong token, or with another deployment`s', async () => {
    rows = [ipTrunk()];
    sync = make({ client: clientOf(edge, 'wrong-token-0123456789') });
    sync.start();
    await vi.waitFor(() => expect(sync.status()).toMatchObject({ state: 'failing', lastOutcome: 'unauthorized' }));
    expect(metrics.failure).toHaveBeenCalledWith('auth');
    await sync.stop();

    const theirs = ipTrunk().id;
    edge.setTrunk(theirs, ipSettings() as never);
    sync = make({ consumer: 'agency-prod' });
    sync.start();
    await vi.waitFor(() => expect(sync.status()).toMatchObject({ lastOutcome: 'wrong_consumer' }));
    expect(metrics.failure).toHaveBeenCalledWith('consumer');
    expect(edge.trunkIds).toEqual([theirs]);
  });

  it('"Send again" sends every trunk, changed or not', async () => {
    rows = [ipTrunk(), ipTrunk()];
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
    expect(await sync.sendAgain()).toMatchObject({ outcome: 'complete', pushed: 2, problems: 0 });
  });

  it('many hints from dials make one run now and one after the gap', async () => {
    sync = make();
    sync.start();
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
    const reads = listForSync.mock.calls.length;
    for (let i = 0; i < 20; i++) sync.requestSync('dial');
    await vi.waitFor(() => expect(listForSync.mock.calls.length).toBeGreaterThan(reads));
    const afterFirst = listForSync.mock.calls.length;
    for (let i = 0; i < 20; i++) sync.requestSync('dial');
    expect(listForSync.mock.calls.length).toBe(afterFirst);
    await vi.waitFor(() => expect(listForSync.mock.calls.length).toBeGreaterThan(afterFirst));
    // A run reads once or twice; forty hints made two runs.
    expect(listForSync.mock.calls.length - reads).toBeLessThanOrEqual(4);
  });

  it('is installed while it runs, and gone, gauges too, once stopped', async () => {
    const stop = startGossipTrunkSync({ client: clientOf(edge), consumer: CONSUMER, repo: { listForSync }, sealer, timing });
    sync = getGossipTrunkSync()!;
    expect(getGossipSync()).toBe(sync);
    expect(metrics.prime).toHaveBeenCalledTimes(1);
    const read = metrics.provider.mock.calls[0]![0] as () => { failing: boolean; contested: boolean; problems: number };
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
    expect(read()).toEqual({ failing: false, contested: false, problems: 0 });
    edge.down();
    void sync.sendAgain();
    await vi.waitFor(() => expect(read().failing).toBe(true));
    await stop();
    expect(getGossipTrunkSync()).toBeNull();
    expect(getGossipSync()).toBeNull();
    expect(metrics.provider).toHaveBeenLastCalledWith(null);
    expect(sync.status().state).toBe('stopped');
  });
});
