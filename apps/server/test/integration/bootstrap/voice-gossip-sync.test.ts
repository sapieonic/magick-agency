// `startVoice` itself runs the SIP trunk sync and its stop function ends it (docs/gossip.md GS8), on
// real Postgres and Redis and a fake edge. What `startGossipSync` decides is the unit suite's.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge } from '@magick-comms/gossip-sdk/testing';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import { resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';
import { getGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { ipSettings } from '../../helpers/gossip-trunks.js';

const gossip = {
  ...config.telephony.gossip, baseUrl: 'http://edge.test', consumer: 'agency-test', token: 'edge-token-0123456789',
  callbackSecrets: ['s'.repeat(32)], webhookBaseUrl: 'https://srv.example.com/api/v1/webhooks/gossip',
};

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
  await truncateAll();
  await flushTestRedis();
  resetVoiceEngineForTests();
});
afterAll(async () => {
  setGossipClientForTests(null);
  resetVoiceEngineForTests();
  await closePool();
  await closeTestPool();
  await closeTestRedis();
});

it('startVoice pushes the stored trunks and takes callbacks; its stop function ends both', async () => {
  const admin = (await getTestPool().query<{ id: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ('root@example.test', 'x', 'Root') RETURNING id`)).rows[0]!.id;
  const trunk = await gossipTrunkRepository.create({
    id: randomUUID(), tenant_id: null, label: 'Main', enabled: true, config: { ...ipSettings() }, password: null, admin_id: admin,
  });
  const edge = new FakeEdge({ consumer: gossip.consumer, token: gossip.token });
  setGossipClientForTests(new GossipClient({ baseUrl: gossip.baseUrl, token: gossip.token, fetch: edge.fetch }), gossip);

  const stop = await startVoice({ config: { ...config, telephony: { ...config.telephony, gossip } }, pool: getPool(), redis: getTestRedis() } as never);
  const seam = getGossipSync();
  try {
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([trunk.id]));
    expect(seam!.handleCallback(edge.edgeStarted())).toBe(true);
  } finally {
    await stop();
  }
  expect(getGossipSync()).toBeNull();
  // Stopped, not only taken out: it takes no callback any more.
  expect(seam!.handleCallback(edge.edgeStarted())).toBe(false);
});
