// The SIP trunk sync in the voice bootstrap (docs/gossip.md GS1, GS8, GS13): nothing while the
// carrier is not configured, no start without Redis, and the sync installed otherwise.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge } from '@magick-comms/gossip-sdk/testing';

const listForSync = vi.hoisted(() => vi.fn(async () => []));
const trunkKeys = vi.hoisted(() => vi.fn(async () => ['trunk-key']));
vi.mock('@magick-agency/db/repositories/gossip-trunk.repository', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  gossipTrunkRepository: { listForSync, distinctKekIds: trunkKeys },
}));
vi.mock('../../../src/db/repositories/agency/integration-link.repository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  agencyIntegrationLinkRepository: { distinctKekIds: async () => ['link-key'] },
}));

const logged = vi.hoisted(() => [] as string[]);
vi.mock('@magick-agency/observability', async (importOriginal) => {
  const level = (...args: unknown[]) => { logged.push(args.map((a) => JSON.stringify(a)).join(' ')); };
  const logger = { info: level, warn: level, error: level, debug: level };
  return { ...(await importOriginal<typeof import('@magick-agency/observability')>()), logger, createChildLogger: () => logger };
});

import { otherSealedKeyIds, startGossipSync } from '../../../src/bootstrap/voice.js';
import { getGossipTrunkSync } from '../../../src/telephony/gossip/gossip-trunk-sync.js';
import { setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';

const gossip = {
  baseUrl: 'http://edge.test', consumer: 'agency-test', token: 'edge-token-0123456789', callbackSecrets: ['s'.repeat(32)],
  webhookBaseUrl: 'https://srv.example.com/api/v1/webhooks/gossip', ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
  recordingBucket: '', recordingRegion: '', recordingPrefix: '',
};
const ctx = (over: Partial<typeof gossip>, redis: unknown) =>
  ({ config: { telephony: { gossip: { ...gossip, ...over } }, telephonyCredentials: { keyring: '', activeKeyId: '' } }, redis }) as never;

afterEach(() => setGossipClientForTests(null));

describe('startGossipSync', () => {
  it('starts nothing while the carrier is not configured, with or without Redis', async () => {
    for (const redis of [null, {}]) {
      const stop = startGossipSync(ctx({ baseUrl: '', token: '' }, redis));
      expect(getGossipTrunkSync()).toBeNull();
      await stop();
    }
    expect(listForSync).not.toHaveBeenCalled();
  });

  it('stops the boot when it is configured without Redis, naming no secret', () => {
    expect(() => startGossipSync(ctx({}, null))).toThrow(/Redis/);
    expect(() => startGossipSync(ctx({}, null))).not.toThrow(new RegExp(gossip.token));
    expect(getGossipTrunkSync()).toBeNull();
  });

  it('syncs from the database until it is stopped', async () => {
    const edge = new FakeEdge({ consumer: gossip.consumer, token: gossip.token });
    setGossipClientForTests(new GossipClient({ baseUrl: gossip.baseUrl, token: gossip.token, fetch: edge.fetch }), gossip);
    const stop = startGossipSync(ctx({}, {}));
    await vi.waitFor(() => expect(getGossipTrunkSync()?.status().state).toBe('synced'));
    expect(listForSync).toHaveBeenCalled();
    await stop();
    expect(getGossipTrunkSync()).toBeNull();
  });
});

describe('the control address', () => {
  it.each([
    ['http://203.0.113.9:8080', true], ['http://edge.example.com', true], ['http://172.32.0.1', true], ['http://100.128.0.1', true], ['http://[2001:db8::1]', true],
    ['https://edge.example.com', false], ['http://10.0.1.20:8080', false], ['http://172.16.3.4', false], ['http://192.168.1.2', false], ['http://127.0.0.1:1', false],
    ['http://100.64.0.7', false], ['http://[fd00::1]:8080', false], ['http://[::1]', false], ['http://gossip:8080', false], ['http://gossip.prod.internal', false],
  ])('%s: warned of = %s, naming no secret', async (baseUrl, warned) => {
    logged.length = 0;
    setGossipClientForTests(new GossipClient({ baseUrl, token: gossip.token, fetch: (async () => { throw new TypeError('away'); }) as never }), { ...gossip, baseUrl });
    const stop = startGossipSync(ctx({ baseUrl }, {}));
    await stop();
    const lines = logged.filter((l) => l.includes('GOSSIP_BASE_URL is plain http'));
    expect(lines).toHaveLength(warned ? 1 : 0);
    expect(lines.join()).not.toContain(gossip.token);
  });
});

it('the boot keyring check is told the keys of the trunk passwords and of the MagickVoice links', async () => {
  expect(await otherSealedKeyIds()).toEqual(['link-key', 'trunk-key']);
});
