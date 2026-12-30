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

import { otherSealedKeyIds, startGossipSync } from '../../../src/bootstrap/voice.js';
import { getGossipTrunkSync } from '../../../src/telephony/gossip/gossip-trunk-sync.js';
import { setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';

const gossip = {
  baseUrl: 'http://edge.test', consumer: 'agency-test', token: 'edge-token-0123456789', callbackSecrets: ['s'.repeat(32)],
  webhookBaseUrl: 'https://srv.example.com/api/v1/webhooks/gossip', ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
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

it('the boot keyring check is told the keys of the trunk passwords and of the MagickVoice links', async () => {
  expect(await otherSealedKeyIds()).toEqual(['link-key', 'trunk-key']);
});
