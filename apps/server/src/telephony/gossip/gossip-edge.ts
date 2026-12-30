// This process's connection to the GosSIP edge (docs/gossip.md): the one `GossipClient`, and the
// Redis client the callback stores use. Built on first use, from env only (GS1); both the trunk
// sync (main process) and the dial (whichever process places it) take the client from here, so
// each process learns the edge's boot id from every answer it gets.
import { Redis } from 'ioredis';
import { GossipClient, RedisEventStore, RedisNonceStore, type EventStore, type NonceStore } from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import type { AppConfig } from '../../config/index.js';

const log = createChildLogger({ component: 'gossip-edge' });

/** `telephony_providers.name`, `agency_calls.provider`, the carrier's name everywhere. */
export const GOSSIP_PROVIDER = 'gossip';

/**
 * How long a dial waits for the edge's answer, and then how long the SDK asks what became of a
 * dial whose answer was lost. Together under the 15 s a soft phone's request may take between
 * processes (`core.inject`, docs/gossip.md §5), or the agent would see an error for a call that
 * may still go out.
 */
export const GOSSIP_DIAL_TIMEOUT_MS = 6_000;
export const GOSSIP_DIAL_RECOVER_MS = 5_000;

type GossipConfig = AppConfig['telephony']['gossip'];

/** Whether this deployment has an account on the edge (GS1). Config refuses a part of one. */
export function gossipConfigured(telephony: Partial<AppConfig['telephony']>): boolean {
  return (telephony.gossip?.baseUrl ?? '') !== '' && (telephony.gossip?.token ?? '') !== '';
}

let client: { key: string; client: GossipClient } | null = null;

/** The process's client for the configured edge. Throws when none is configured. */
export function gossipClient(cfg: GossipConfig): GossipClient {
  if (cfg.baseUrl === '' || cfg.token === '') throw new Error('GosSIP is not configured (GOSSIP_BASE_URL, GOSSIP_TOKEN)');
  const key = `${cfg.baseUrl}\n${cfg.token}`;
  if (client?.key !== key) {
    client = {
      key,
      client: new GossipClient({ baseUrl: cfg.baseUrl, token: cfg.token, dialTimeoutMs: GOSSIP_DIAL_TIMEOUT_MS }),
    };
  }
  return client.client;
}

/** Tests only: use this client (a fake edge's), or forget the one in use (null). */
export function setGossipClientForTests(next: GossipClient | null, cfg?: GossipConfig): void {
  client = next && cfg ? { key: `${cfg.baseUrl}\n${cfg.token}`, client: next } : null;
}

/** What `verifyRequest` and `handleOnce` keep between requests, shared by every process. */
export interface GossipCallbackStores {
  nonces: NonceStore;
  events: EventStore;
  close(): Promise<void>;
}

/**
 * The callback stores, on a Redis client of their own (docs/gossip.md GS13): it fails fast, so a
 * Redis that is away becomes a 503 the edge retries, and it never gives up reconnecting.
 */
export function createGossipCallbackStores(redisUrl: string, keyPrefix = ''): GossipCallbackStores {
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    commandTimeout: 1_000,
    connectTimeout: 1_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
  redis.on('error', (err) => log.warn({ err }, 'GosSIP callback store Redis error'));
  return {
    nonces: new RedisNonceStore(redis, { prefix: `${keyPrefix}gossip:nonce:` }),
    events: new RedisEventStore(redis, { prefix: `${keyPrefix}gossip:event:` }),
    close: async () => { redis.disconnect(); },
  };
}
