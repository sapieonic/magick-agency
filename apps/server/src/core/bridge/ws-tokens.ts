/**
 * The bridge's purpose-bound per-call credentials (the carrier's media-socket and
 * webhook tokens) in Redis, and the process-local memory of every token this process
 * minted (SEC96). Split out of `webrtc-bridge-manager.ts`, which keeps `verifyWsToken` as a
 * delegate (the webhook route and the PSTN leg call it there); its log lines keep
 * the manager's component name. No metrics are imported here (see the note in
 * `hangupProviderLeg`).
 */
import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { createChildLogger } from '@magick-agency/observability';
import { WEBHOOK_TOKEN_POST_END_GRACE_SECONDS } from '../../telephony/webhook-grace.js';
import { WEBRTC_MAX_DURATION_SECONDS } from '../../config/call-duration-limits.js';

const log = createChildLogger({ component: 'webrtc-bridge-manager' });

const WS_TOKEN_MIN_TTL_SECONDS = 120;
/** The per-call credentials the bridge mints: the carrier's media socket and its webhooks. */
export type WsTokenPurpose = 'provider' | 'webhook';
/**
 * Hard ceiling on the minted-token memory (`mintedWsTokens`, SEC96). Expired entries
 * are pruned first; past this the oldest go. A process holds one entry per live call
 * and purpose, plus each ended call's webhook entry for the post-end grace, so the
 * ceiling sits well above what one process dials in that window (an entry is a
 * 32-byte digest and its key, a few MB at the cap). An evicted entry only matters
 * while Redis cannot answer: then its call's posts are refused. The oldest are the
 * windows nearest to ending.
 */
export const MINTED_WS_TOKEN_CAP = 50_000;
/**
 * How often an insert may sweep the minted-token memory for expired entries. Gated on
 * time, not size: a scan on every insert would sit on the dial path.
 */
export const MINTED_WS_TOKEN_SWEEP_MS = 10_000;
/**
 * How long a call's signed-callback nonces are remembered after its last callback
 * ({@link BridgeWsTokens.claimCallbackNonce}): past the longest a callback can still pass the
 * webhook token (the call, then WEBHOOK_TOKEN_POST_END_GRACE_SECONDS after it ends), so a
 * captured callback cannot be replayed while its token would still let it through. Every
 * callback re-arms it, but the call may run on after its last one (its answer) for as long
 * as an account's max duration allows, so the TTL is the longest any account's call may
 * last (`WEBRTC_MAX_DURATION_SECONDS`, 4 h) plus that grace.
 */
export const CALLBACK_NONCE_TTL_SECONDS = WEBHOOK_TOKEN_POST_END_GRACE_SECONDS + WEBRTC_MAX_DURATION_SECONDS;
/*
 * WEBHOOK_TOKEN_POST_END_GRACE_SECONDS (`telephony/webhook-grace.ts`), Q6 (Manas,
 * 2026-10-09): how long a call's WEBHOOK token stays verifiable after the call ends. VoiceLink keeps posting to `/webrtc-status/:callId` after our teardown — the
 * carrier's own terminal report lands at dial+45–75s and carries the recording URL that
 * `persistLateVoicelinkTerminal` saves for playback and analysis (which waits up to
 * `DIALER_ANALYSIS_RECORDING_WAIT_MINUTES`, default 30). A missing key is refused, so the
 * token is kept for this window instead of being deleted at teardown (a 122-bit secret
 * held in Redis two more hours, not an open door). Two hours is four times the default recording
 * wait.
 *
 * DEPLOYMENT INVARIANT (Q6): Redis must keep these keys for their TTL — persistence on
 * (AOF/RDB) and an eviction policy that cannot drop them (`noeviction`, or a `volatile-*`
 * policy only if nothing else with a TTL competes for memory). A key lost early is a
 * REFUSAL while Redis answers: an evicted provider/webhook token cuts a live call's carrier
 * leg and status events, and a Redis restarted without persistence refuses every in-flight
 * call's posts. (While Redis is DOWN, the minting process answers from its memory, SEC96.)
 */

/** One minted token as the process remembers it: its digest, never the token itself. */
interface MintedWsToken {
  digest: Buffer;
  /** Epoch ms; mirrors the Redis key's TTL (re-armed to the post-end grace for a webhook token). */
  expiresAt: number;
  /**
   * Whether Redis took the SET. While Redis answers it is the authority for a stored token
   * (cleared at teardown by whichever process tears down, expired by its TTL), so the memory
   * then speaks only for a token Redis never held.
   */
  stored: boolean;
}

function tokenDigest(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

export class BridgeWsTokens {
  /**
   * SEC96 (amends Q6): every token this process MINTED, keyed `${purpose}:${callId}`, as a
   * SHA-256 digest with the expiry its Redis key has. Q6 used to remember only the tokens
   * whose Redis SET failed, and accepted those, and every token while Redis was absent or
   * erroring, without comparing anything: the call id was the only guard. Now a token is
   * accepted only when it matches what was minted, compared in constant time: against Redis
   * while it answers, against this memory when Redis is absent or erroring or never took
   * the SET. Process-local is enough: a carrier's media socket and
   * webhooks are routed back to the process that minted them (`w=<slot>`, docs/scaling.md
   * §5.3), and a bridged call does not survive a restart.
   */
  private readonly mintedWsTokens = new Map<string, MintedWsToken>();
  private lastMintedSweepAt = 0;

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
  ) {}

  // ── Purpose-bound per-call credentials ─────────────────────────────────────
  // Random nonces in Redis (replica-safe). Separate high-entropy tokens per purpose
  // keep the provider-WSS and webhook trust domains distinct; both live only in the
  // URLs we send VoiceLink. (Every leg is borrowed, so there is no browser token.)
  private wsTokenKey(callId: string, purpose: WsTokenPurpose): string {
    return `${this.keyPrefix}webrtc:ws-token:${purpose}:${callId}`;
  }

  async storeWsToken(
    callId: string,
    token: string,
    ttlSeconds: number,
    purpose: WsTokenPurpose,
  ): Promise<void> {
    const ttl = Math.max(WS_TOKEN_MIN_TTL_SECONDS, ttlSeconds);
    // SEC96: remembered here first, whatever Redis does next, so a live call is never
    // hard-failed by an outage and is never let through on its id alone either.
    const entry = this.rememberMinted(callId, purpose, tokenDigest(token), ttl * 1000, false);
    if (!this.redis) return;
    try {
      // TTL spans the whole call (cleared on end) so the token never expires
      // mid-call.
      await this.redis.set(this.wsTokenKey(callId, purpose), token, 'EX', ttl);
      entry.stored = true;
    } catch (err) {
      log.warn({ err, callId, purpose }, 'Failed to store WebRTC WS token — verifying it from this process\'s memory');
    }
  }

  private mintedKey(callId: string, purpose: WsTokenPurpose): string {
    return `${purpose}:${callId}`;
  }

  private rememberMinted(callId: string, purpose: WsTokenPurpose, digest: Buffer, forMs: number, stored: boolean): MintedWsToken {
    const now = Date.now();
    // Bounded: prune expired entries, at most once per sweep interval.
    if (now - this.lastMintedSweepAt >= MINTED_WS_TOKEN_SWEEP_MS) {
      this.lastMintedSweepAt = now;
      for (const [key, entry] of this.mintedWsTokens) if (entry.expiresAt <= now) this.mintedWsTokens.delete(key);
    }
    const key = this.mintedKey(callId, purpose);
    // Re-remembering a key moves it to the newest end (Map order is insertion order).
    this.mintedWsTokens.delete(key);
    // ...and capped even when nothing has expired: one insert evicts at most the oldest.
    if (this.mintedWsTokens.size >= MINTED_WS_TOKEN_CAP) {
      const oldest = this.mintedWsTokens.keys().next();
      if (!oldest.done) this.mintedWsTokens.delete(oldest.value);
      log.warn({ cap: MINTED_WS_TOKEN_CAP }, 'Minted WebRTC token memory full — forgetting the oldest');
    }
    const entry: MintedWsToken = { digest, expiresAt: now + forMs, stored };
    this.mintedWsTokens.set(key, entry);
    return entry;
  }

  /** The live remembered token for this call and purpose, if any. */
  private mintedEntry(callId: string, purpose: WsTokenPurpose): MintedWsToken | undefined {
    const key = this.mintedKey(callId, purpose);
    const entry = this.mintedWsTokens.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.mintedWsTokens.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Both sides are 32-byte digests, so the comparison is constant-time whatever was presented. */
  private static sameToken(presented: string, digest: Buffer): boolean {
    return crypto.timingSafeEqual(tokenDigest(presented), digest);
  }

  /**
   * Whether `token` is the one this process minted for a call it holds, read from memory alone: for
   * the media upgrade of a carrier that signs it, which waits only seconds for its answer and must
   * not spend them on a Redis that is away (docs/gossip.md GS13).
   */
  mintedHere(callId: string, token: string | undefined, purpose: WsTokenPurpose): boolean {
    const minted = this.mintedEntry(callId, purpose);
    return !!token && minted !== undefined && BridgeWsTokens.sameToken(token, minted.digest);
  }

  async verifyWsToken(
    callId: string,
    token: string | undefined,
    purpose: WsTokenPurpose,
  ): Promise<boolean> {
    // SEC96 (amends Q6, Manas 2026-10-09). A token is accepted only when it matches one that
    // was minted for this call and purpose and is still live; nothing is accepted on the call
    // id alone, whatever state Redis is in:
    //  - `provider` / `webhook` are minted in `placeOutboundLeg` (step 5) BEFORE the dial
    //    (step 6) that hands them to the carrier, held for the whole call (maxDuration +
    //    60s), and the webhook token is kept WEBHOOK_TOKEN_POST_END_GRACE_SECONDS past the
    //    end (`clearWsToken`) for the carrier's late terminal posts.
    //  - While Redis answers it decides: a present key is compared; a missing key is refused,
    //    unless this process minted the token and Redis never took its SET (down at mint,
    //    back since), when the minted digest is compared instead.
    //  - Redis absent or erroring: the minted digest is compared. This process holds every
    //    token it minted, and the carrier's media and webhooks come back to the minting
    //    process (docs/scaling.md §5.3), so a live call is not hard-failed by an outage; a
    //    token minted elsewhere (a late post on the primary's session-less bridge) is refused.
    if (!token) return false;
    const minted = this.mintedEntry(callId, purpose);
    const fromMemory = (): boolean => minted !== undefined && BridgeWsTokens.sameToken(token, minted.digest);
    if (!this.redis) {
      if (!minted) log.warn({ callId, purpose }, 'WebRTC WS token not minted here and no Redis — rejecting');
      return fromMemory();
    }
    try {
      const stored = await this.redis.get(this.wsTokenKey(callId, purpose));
      if (stored === null) {
        if (minted && !minted.stored) return fromMemory();
        // Never minted, cleared at teardown, or past its post-end grace: there is no
        // credential this caller can match, so nothing is accepted on the call id alone.
        // Logged: a burst of these for LIVE calls means the keys vanished (eviction, a flushed
        // or non-persistent Redis), not forgery — see WEBHOOK_TOKEN_POST_END_GRACE_SECONDS.
        log.warn({ callId, purpose }, 'WebRTC WS token missing while Redis answered — rejecting');
        return false;
      }
      if (BridgeWsTokens.sameToken(token, tokenDigest(stored))) return true;
      // A re-mint whose SET failed leaves the older token in Redis; the newer one is ours.
      return minted !== undefined && !minted.stored && fromMemory();
    } catch (err) {
      const ok = fromMemory();
      if (!ok) log.warn({ err, callId, purpose }, 'WebRTC WS token verify failed (Redis) and no matching minted token here — rejecting');
      return ok;
    }
  }

  private callbackNonceKey(callId: string): string {
    return `${this.keyPrefix}webrtc:callback-nonces:${callId}`;
  }

  /**
   * Record a signed carrier callback's nonce for its call, once its signature verified:
   * true the first time, false for a nonce this call has already seen (a replay of a
   * captured callback, which the signature alone would accept for as long as the webhook
   * token lives). One Redis set per call (`SADD`, re-armed to
   * {@link CALLBACK_NONCE_TTL_SECONDS}), shared by every process, so a replay is refused
   * whichever worker it reaches. Fails OPEN: with no Redis, or Redis erroring, the callback
   * is accepted and logged, never a real callback refused over an outage.
   */
  async claimCallbackNonce(callId: string, nonce: string): Promise<boolean> {
    if (!this.redis) return true;
    const key = this.callbackNonceKey(callId);
    try {
      const result = await this.redis.multi().sadd(key, nonce).expire(key, CALLBACK_NONCE_TTL_SECONDS).exec();
      const added = result?.[0];
      if (!added || added[0]) throw added?.[0] ?? new Error('SADD answered nothing');
      return added[1] === 1;
    } catch (err) {
      log.warn({ err, callId }, 'Carrier callback nonce not recorded (Redis) — accepting the callback unchecked for replay');
      return true;
    }
  }

  /**
   * Forget a nonce whose callback could not be processed, so the carrier's retry of that
   * same request is not refused as a replay. Never throws.
   */
  async releaseCallbackNonce(callId: string, nonce: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.srem(this.callbackNonceKey(callId), nonce);
    } catch (err) {
      log.warn({ err, callId }, 'Carrier callback nonce not released (Redis) — a retry of it may be refused');
    }
  }

  private credentialNonceKey(credentialId: string, nonce: string): string {
    return `${this.keyPrefix}webrtc:credential-callback-nonce:${credentialId}:${nonce}`;
  }

  /**
   * The same replay guard for a callback that names no call of ours: the inbound Application's
   * credential-level URLs (docs/inbound.md §3.1), whose token is the credential's and does not
   * die with a call. One key per (credential, nonce), `SET NX` with
   * {@link CALLBACK_NONCE_TTL_SECONDS}: a set per credential would grow with every call the
   * number ever took. Past the TTL a replay is answered idempotently by the call it names (the
   * spine is unique on the carrier's call id). When Redis cannot answer it resolves
   * `unavailable`, and the caller decides: Plivo's inbound callbacks fail closed (QA-F11: refused
   * with a 503, so Plivo answers the caller from the Application's fallback URL or retries the
   * hangup, and no replay slips through an outage); Twilio's inbound status callback fails open
   * (TW32: processed with a warning once its signature has passed). With no Redis configured at
   * all (a dev process) every nonce is `claimed`.
   */
  async claimCredentialCallbackNonce(credentialId: string, nonce: string): Promise<'claimed' | 'replay' | 'unavailable'> {
    if (!this.redis) return 'claimed';
    try {
      const set = await this.redis.set(this.credentialNonceKey(credentialId, nonce), '1', 'EX', CALLBACK_NONCE_TTL_SECONDS, 'NX');
      return set === 'OK' ? 'claimed' : 'replay';
    } catch (err) {
      log.warn({ err, credentialId }, 'Credential callback nonce not recorded (Redis) — refusing the callback (fails closed)');
      return 'unavailable';
    }
  }

  /** Forget a credential callback's nonce whose processing failed, so the carrier's retry is not a replay. Never throws. */
  async releaseCredentialCallbackNonce(credentialId: string, nonce: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(this.credentialNonceKey(credentialId, nonce));
    } catch (err) {
      log.warn({ err, credentialId }, 'Credential callback nonce not released (Redis) — a retry of it may be refused');
    }
  }

  async clearWsToken(callId: string): Promise<void> {
    // Q6: the media legs' tokens die with the call; the WEBHOOK token outlives it by the
    // grace window, because the carrier's terminal report and recording URL arrive after
    // teardown and a missing key is refused. The minted-token memory (SEC96) follows Redis.
    this.mintedWsTokens.delete(this.mintedKey(callId, 'provider'));
    const webhook = this.mintedWsTokens.get(this.mintedKey(callId, 'webhook'));
    if (webhook) {
      // Re-remembered, so the re-armed window moves to the newest end of the eviction order.
      this.rememberMinted(callId, 'webhook', webhook.digest, WEBHOOK_TOKEN_POST_END_GRACE_SECONDS * 1000, webhook.stored);
    }
    if (!this.redis) return;
    try {
      await Promise.all([
        this.redis.del(this.wsTokenKey(callId, 'provider')),
        // Q6: kept for the post-end grace rather than deleted. `EXPIRE` on a missing key is
        // a no-op, so a call that never stored one gains nothing here.
        this.redis.expire(this.wsTokenKey(callId, 'webhook'), WEBHOOK_TOKEN_POST_END_GRACE_SECONDS),
      ]);
    } catch {
      /* TTLs out anyway */
    }
  }
}
