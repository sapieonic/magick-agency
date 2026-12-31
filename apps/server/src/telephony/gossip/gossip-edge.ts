// This process's connection to the GosSIP edge (docs/gossip.md): the one `GossipClient`, and the
// Redis client the callback stores use. Built on first use, from env only (GS1); both the trunk
// sync (main process) and the dial (whichever process places it) take the client from here, so
// each process learns the edge's boot id from every answer it gets.
import { Redis } from 'ioredis';
import { GossipClient, RedisEventStore, RedisNonceStore, type EventStore, type NonceStore } from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import type { AppConfig } from '../../config/index.js';
import { gossipCapabilities } from './gossip.capabilities.js';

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
  return gossipCapabilities.serviceAccountReady!(telephony as AppConfig['telephony']);
}

/** A name only an internal network resolves: one label (`gossip`), or under a suffix kept for such names. */
const INTERNAL_NAME = /^[^.]+$|\.(internal|local|localdomain|lan|private|intranet|corp|home\.arpa)$/;
const PRIVATE_V4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const PRIVATE_V6 = /^\[(::1\]|f[cd]|fe[89ab])/;

/** Whether the control address is plain `http` to a host that does not look private: the token would cross in the clear. */
export function sendsTokenInTheClear(baseUrl: string): boolean {
  const { protocol, hostname } = new URL(baseUrl);
  if (protocol !== 'http:') return false;
  const host = hostname.replace(/\.$/, '');
  if (host.startsWith('[')) return !PRIVATE_V6.test(host);
  return /^[\d.]+$/.test(host) ? !PRIVATE_V4.test(host) : !INTERNAL_NAME.test(host);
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
