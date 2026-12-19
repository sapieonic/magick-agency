import net from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { closeTestRedis, flushTestRedis, getTestRedis, TEST_REDIS_URL } from '../../helpers/test-redis.js';
import { BridgeWsTokens } from '../../../src/core/bridge/ws-tokens.js';

/**
 * ─── THE CARRIER'S PER-CALL TOKENS WHILE REDIS IS DOWN (docs/security.md SEC96) ───
 *
 * Q6 used to accept every carrier token, right or wrong, whenever Redis was absent or
 * erroring: the call id was the only guard. Now the process that minted a token remembers
 * its digest, so with Redis gone the right token still passes (a live call is never
 * hard-failed by an outage) and a wrong one, or one for a call this process never minted,
 * is refused. Real Redis here: the token is stored while it answers, then the client
 * loses it; and a client that never reaches a Redis at all mints and verifies too.
 */

const PREFIX = 'ma-int:ws-token-down:';

/** A TCP port with nothing listening on it: a Redis that is down. */
async function deadPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Production-like options: commands fail fast rather than queue while disconnected. */
function client(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: () => null, lazyConnect: true });
}

describe('carrier tokens with Redis down (integration, real Redis)', () => {
  const opened: Redis[] = [];
  beforeEach(flushTestRedis);
  afterEach(() => {
    for (const c of opened.splice(0)) c.disconnect();
  });
  afterAll(closeTestRedis);

  it('Redis lost after the mint: the right token is accepted, a wrong, absent or cross-call one refused', async () => {
    const redis = client(TEST_REDIS_URL);
    opened.push(redis);
    await redis.connect();
    const tokens = new BridgeWsTokens(redis, PREFIX);
    await tokens.storeWsToken('call-1', 'provider-1', 600, 'provider');
    await tokens.storeWsToken('call-1', 'webhook-1', 600, 'webhook');
    await tokens.storeWsToken('call-2', 'webhook-2', 600, 'webhook');
    // Stored in the real Redis while it answered.
    expect(await getTestRedis().get(`${PREFIX}webrtc:ws-token:webhook:call-1`)).toBe('webhook-1');

    redis.disconnect();
    await expect(redis.get('anything')).rejects.toThrow();

    expect(await tokens.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(true);
    expect(await tokens.verifyWsToken('call-1', 'provider-1', 'provider')).toBe(true);
    expect(await tokens.verifyWsToken('call-1', 'webhook-X', 'webhook')).toBe(false);
    expect(await tokens.verifyWsToken('call-1', undefined, 'webhook')).toBe(false);
    expect(await tokens.verifyWsToken('call-1', 'webhook-1', 'provider')).toBe(false);
    expect(await tokens.verifyWsToken('call-1', 'webhook-2', 'webhook')).toBe(false);
    expect(await tokens.verifyWsToken('call-3', 'webhook-1', 'webhook')).toBe(false);

    // Teardown with Redis still down: the media token dies, the webhook token lives on for the grace.
    await tokens.clearWsToken('call-1');
    expect(await tokens.verifyWsToken('call-1', 'provider-1', 'provider')).toBe(false);
    expect(await tokens.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(true);
  });

  it('Redis down at the mint and still down: the right token is accepted, a wrong one refused', async () => {
    const redis = client(`redis://127.0.0.1:${await deadPort()}/1`);
    opened.push(redis);
    await redis.connect().catch(() => {});
    const tokens = new BridgeWsTokens(redis, PREFIX);
    await tokens.storeWsToken('call-1', 'webhook-1', 600, 'webhook');

    expect(await tokens.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(true);
    expect(await tokens.verifyWsToken('call-1', 'webhook-1x', 'webhook')).toBe(false);
    expect(await tokens.verifyWsToken('call-2', 'webhook-1', 'webhook')).toBe(false);
  });

  it('Redis down at the mint and back since: the token is still verified (from memory), a wrong one refused', async () => {
    const down = client(`redis://127.0.0.1:${await deadPort()}/1`);
    opened.push(down);
    await down.connect().catch(() => {});
    const minting = new BridgeWsTokens(down, PREFIX);
    await minting.storeWsToken('call-1', 'webhook-1', 600, 'webhook');
    // Nothing reached the real Redis.
    expect(await getTestRedis().exists(`${PREFIX}webrtc:ws-token:webhook:call-1`)).toBe(0);
    expect(await minting.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(true);
    expect(await minting.verifyWsToken('call-1', 'nope', 'webhook')).toBe(false);
  });

  it('another process (the primary\'s session-less bridge) verifies through Redis while it answers, and refuses once it is down', async () => {
    const mintRedis = client(TEST_REDIS_URL);
    const otherRedis = client(TEST_REDIS_URL);
    opened.push(mintRedis, otherRedis);
    await Promise.all([mintRedis.connect(), otherRedis.connect()]);
    await new BridgeWsTokens(mintRedis, PREFIX).storeWsToken('call-1', 'webhook-1', 600, 'webhook');
    const other = new BridgeWsTokens(otherRedis, PREFIX);
    expect(await other.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(true);
    expect(await other.verifyWsToken('call-1', 'webhook-X', 'webhook')).toBe(false);

    otherRedis.disconnect();
    // It never minted the token, so with no Redis it has nothing to match: refused, never waved through.
    expect(await other.verifyWsToken('call-1', 'webhook-1', 'webhook')).toBe(false);
  });
});
