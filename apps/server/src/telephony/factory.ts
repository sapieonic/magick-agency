// Two kinds of adapter, one map per account mode (docs/carriers.md §2.3). An adapter on the
// service's own carrier account is built from env by `SERVICE_ADAPTERS` (VoiceLink, Twilio, GosSIP); any name
// with no entry there throws `Unknown telephony provider: <name>`. An adapter on a tenant's own
// carrier account (BYOC, decision B18) is built by `TENANT_ADAPTERS` from a credential the
// credential service resolves (Plivo, VoiceLink, Twilio). A carrier registers one line in the map of each mode its
// catalogue entry declares (`carrier-catalog.ts`, CR14); the conformance test
// (`test/unit/telephony/carrier-conformance.test.ts`) holds both maps equal to the catalogue.
import type { TelephonyProvider } from './types.js';
import type { AppConfig } from '../config/index.js';
import { VoicelinkAdapter } from './voicelink/voicelink.adapter.js';
import { createVoicelinkTenantAdapter } from './voicelink/voicelink-tenant.js';
import { createPlivoAdapter } from './plivo/plivo.adapter.js';
import { createTwilioAdapter, createTwilioServiceAdapter } from './twilio/twilio.adapter.js';
import { createGossipAdapter } from './gossip/gossip.adapter.js';
import { findCarrier } from './carrier-catalog.js';
import {
  CredentialUnavailableError,
  isKeyringFaultKind,
  type CredentialPeek,
  type CredentialUnavailableKind,
  type ResolvedCredential,
  type ResolvePurpose,
} from './credentials/credential-service.js';

/**
 * Thrown when a call carries a carrier credential id that cannot be resolved: no
 * credential store, an unknown / disabled / revoked / unopenable credential, one of
 * another provider, or a provider with no BYOC adapter.
 *
 * Fatal by design. The alternative is a hangup or a recording fetch issued
 * against the service's own carrier account for a call it has never heard of,
 * which fails anyway but reports the wrong cause.
 */
export class ByocCredentialUnavailableError extends Error {
  /** Read by the bridge, which may not import this module's classes (`isCredentialUnavailable`). */
  readonly credentialUnavailable = true;
  /**
   * True when the cause is this server's keyring, not the credential (`isKeyringFaultKind`:
   * no keyring, or a secret that would not open): the credential is fine and serves again
   * once an operator restores the key, so the dial path reads it as a failure of its own,
   * never as an account that cannot dial. Read by the bridge as a flag, like
   * {@link credentialUnavailable}.
   */
  readonly keyringFault: boolean;
  constructor(
    readonly credentialId: string,
    readonly reason?: string,
    /** The credential service's cause, when it gave one. */
    readonly credentialKind?: CredentialUnavailableKind,
  ) {
    super(`Telephony credential ${credentialId} could not be resolved${reason ? `: ${reason}` : ''}`);
    this.name = 'ByocCredentialUnavailableError';
    this.keyringFault = isKeyringFaultKind(credentialKind);
  }
}

/**
 * What the registry needs from the credential service: `peek` (the row checks, nothing
 * opened) on every lookup, `resolve` (opens the secrets) only to build an adapter.
 */
export interface CredentialResolver {
  peek(credentialId: string, purpose: ResolvePurpose): Promise<CredentialPeek>;
  resolve(credentialId: string, purpose: ResolvePurpose): Promise<ResolvedCredential>;
  /** The carrier refused a credential on a call: record that verdict (`TelephonyCredentialService`). Never throws. */
  recordCarrierRefusal?(
    credentialId: string,
    secretVersion: number,
    reason: string,
    at: { tenantId: string; accountId: string; callId?: string },
  ): Promise<unknown>;
}

/** Builds an adapter on a tenant's own carrier account. */
export type TenantAdapterFactory = (credential: ResolvedCredential, config: AppConfig) => TelephonyProvider;

/** Builds an adapter on the service's own carrier account, from env. */
export type ServiceAdapterFactory = (config: AppConfig) => TelephonyProvider;

/**
 * Service-account adapters by provider name: one per carrier whose catalogue entry declares
 * `accounts.service`.
 *
 * Two rules are load-bearing:
 *
 *  * Each builds from `config.telephony.<provider>` unchanged ({@link buildProviderConfig}).
 *  * `webhookBaseUrl` **always comes from env**, never from tenant data, on either account
 *    mode. A per-tenant callback host is an SSRF sink and a call-hijack vector: the carrier
 *    would POST our answer/status webhooks — which carry the call's identity and drive its
 *    state machine — at an address the tenant chose. A tenant adapter takes its account's
 *    credential from the resolved credential and everything else, the webhook base included,
 *    from env.
 */
const SERVICE_ADAPTERS: ReadonlyMap<string, { settings: (config: AppConfig) => unknown; build: ServiceAdapterFactory }> = new Map([
  ['voicelink', {
    settings: (config: AppConfig) => config.telephony.voicelink,
    build: (config: AppConfig) => new VoicelinkAdapter(config.telephony.voicelink, { accountMode: 'service' }),
  }],
  // The service's own Twilio account, optional (docs/twilio.md TW3): unconfigured, its adapter refuses every dial unsent.
  ['twilio', { settings: (config: AppConfig) => config.telephony.twilio, build: createTwilioServiceAdapter }],
  // Our own SIP edge, optional (docs/gossip.md GS1): unconfigured, its adapter refuses every dial unsent.
  ['gossip', { settings: (config: AppConfig) => config.telephony.gossip, build: createGossipAdapter }],
]);

/** Tenant-account adapters by provider name: one per carrier whose catalogue entry declares `accounts.tenant`. */
const TENANT_ADAPTERS: ReadonlyMap<string, TenantAdapterFactory> = new Map<string, TenantAdapterFactory>([
  ['plivo', createPlivoAdapter],
  // The tenant's own VoiceLink login (CR2, CR4); the API and webhook bases stay this deployment's.
  ['voicelink', createVoicelinkTenantAdapter],
  // The tenant's own Twilio account (TW4); the API host is a constant, the webhook base this deployment's.
  ['twilio', createTwilioAdapter],
]);

/** The providers with an adapter on the service's own account. The conformance test reads it. */
export function serviceProviderNames(): string[] {
  return [...SERVICE_ADAPTERS.keys()];
}

/** The providers a tenant credential can dial on. The conformance test reads it. */
export function tenantProviderNames(): string[] {
  return [...TENANT_ADAPTERS.keys()];
}

/** The service-account factory for a provider, or undefined. The conformance test builds adapters with it. */
export function findServiceAdapterFactory(provider: string): ServiceAdapterFactory | undefined {
  return SERVICE_ADAPTERS.get(provider)?.build;
}

/** The tenant-account factory for a provider, or undefined. The conformance test builds adapters with it. */
export function findTenantAdapterFactory(provider: string): TenantAdapterFactory | undefined {
  return TENANT_ADAPTERS.get(provider);
}

/** How many BYOC adapters the process keeps (one per credential and purpose in use). */
const BYOC_CACHE_MAX = 256;

/**
 * The env settings a provider's service-account adapter is built from: `config.telephony[provider]`
 * unchanged. Throws `Unknown telephony provider: <name>` for a provider with no service account
 * (a name no carrier answers to, or a tenant-accounts-only carrier such as Plivo).
 */
export function buildProviderConfig(
  provider: string,
  config: AppConfig,
): unknown {
  return serviceAdapter(provider).settings(config);
}

function serviceAdapter(provider: string) {
  const entry = SERVICE_ADAPTERS.get(provider);
  if (entry) return entry;
  // A carrier the catalogue knows but with no service account: say so, so a log line read
  // later does not suggest a typo where a call was sent down the wrong account mode.
  const why = findCarrier(provider) ? ' (it has no service account: its calls run on a tenant credential)' : '';
  throw new Error(`Unknown telephony provider: ${provider}${why}`);
}

function createProviderInstance(providerName: string, config: AppConfig): TelephonyProvider {
  return serviceAdapter(providerName).build(config);
}

/**
 * Registry that lazily creates and caches TelephonyProvider instances.
 * Supports per-call provider selection by maintaining one adapter per provider
 * name.
 */
export class TelephonyProviderRegistry {
  /** Adapters on the service's own accounts, keyed by provider name. At most one per provider. */
  private providers = new Map<string, TelephonyProvider>();
  /** BYOC adapters, keyed `credentialId:purpose` and tagged with the versions `peek` listed when built. */
  private byoc = new Map<string, { fingerprint: string; adapter: TelephonyProvider }>();
  /** Which credential, at which secret version, each BYOC adapter this registry built holds. */
  private readonly byocOrigin = new WeakMap<TelephonyProvider, { credentialId: string; secretVersion: number }>();
  private readonly config: AppConfig;
  private readonly credentials: (() => CredentialResolver) | null;
  private readonly tenantAdapters: ReadonlyMap<string, TenantAdapterFactory>;

  constructor(config: AppConfig, opts: {
    /** Lazy, so building a registry never builds the credential service. */
    credentials?: () => CredentialResolver;
    /** Tests only: replaces `TENANT_ADAPTERS`. */
    tenantAdapters?: ReadonlyMap<string, TenantAdapterFactory>;
  } = {}) {
    this.config = config;
    this.credentials = opts.credentials ?? null;
    this.tenantAdapters = opts.tenantAdapters ?? TENANT_ADAPTERS;
  }

  /**
   * Get a provider by name on the service's own carrier credentials. Creates and
   * caches on first access.
   *
   * Deliberately synchronous: callers that have no tenant in hand (webhook
   * parsing, startup validation) use it directly.
   */
  get(providerName: string): TelephonyProvider {
    let provider = this.providers.get(providerName);
    if (!provider) {
      provider = createProviderInstance(providerName, this.config);
      this.providers.set(providerName, provider);
    }
    return provider;
  }

  /** Get the default provider: VoiceLink, the service's own account (BYOC carriers have no default). */
  getDefault(): TelephonyProvider {
    return this.get('voicelink');
  }

  /**
   * The adapter for the credential a call is pinned to. A null id means the call
   * runs on the service's own carrier account, so it resolves to that adapter.
   *
   * `purpose` decides which credential statuses may serve (see `ResolvePurpose`) and
   * has no default, so a dial path cannot inherit the permissive one: `dial` is
   * served only by an active credential, `call_control` (hangup, cancel, webhook
   * checks for a placed call) by a disabled one too, with the previous secret
   * versions still inside the rotation grace. `tenantId` is the tenant of the call or
   * campaign the id came from; a credential of any other tenant is refused (the
   * composite foreign keys already prevent such a pin; this is the in-process check).
   *
   * The credential row is read on every call (`peek`: the status checks, no secret
   * read or opened). The tenant and provider are checked on that read, before any
   * secret is opened. The adapter is cached per credential and purpose; `resolve`
   * opens the secrets only on a miss.
   *
   * The cache entry is tagged with the versions `peek` listed (current, then those
   * inside the rotation grace), not with the versions the adapter ended up holding:
   * `resolve` skips a retired version that will not open, and tagging with what it
   * returned would make every lookup a miss. A rotation or a grace expiry changes the
   * list, so the adapter is still rebuilt. If one commits between `peek` and `resolve`,
   * the adapter is newer than its tag and the next lookup rebuilds it once.
   *
   * A credential that stops resolving (a `CredentialUnavailableError` from either
   * call) drops every adapter built on it. Any other error (a database failure) is
   * rethrown unchanged and leaves the cache alone: it says nothing about the credential.
   *
   * @throws ByocCredentialUnavailableError for a non-null id that cannot serve.
   *   Never substitutes the service's own account for a missing credential.
   */
  async getForCredentialId(
    providerName: string,
    credentialId: string | null,
    purpose: ResolvePurpose,
    tenantId: string,
  ): Promise<TelephonyProvider> {
    if (!credentialId) return this.get(providerName);
    // A pinned id that cannot be resolved is NOT the service's own account —
    // substituting it would issue the hangup against the wrong carrier and report
    // the wrong cause.
    if (!this.credentials) throw new ByocCredentialUnavailableError(credentialId, 'no credential store', 'store_unconfigured');
    const credentials = this.credentials();
    const peeked = await this.unavailableAsByoc(credentialId, () => credentials.peek(credentialId, purpose));
    if (peeked.tenantId !== tenantId) {
      throw new ByocCredentialUnavailableError(credentialId, 'credential belongs to another tenant');
    }
    if (peeked.provider !== providerName) {
      throw new ByocCredentialUnavailableError(credentialId, `credential is for ${peeked.provider}, not ${providerName}`);
    }
    const slot = `${peeked.id}:${purpose}`;
    const fingerprint = peeked.versions.join(',');
    const cached = this.byoc.get(slot);
    if (cached && cached.fingerprint === fingerprint) return cached.adapter;
    const factory = this.tenantAdapters.get(providerName);
    if (!factory) throw new ByocCredentialUnavailableError(credentialId, `no BYOC adapter for ${providerName}`);
    const resolved = await this.unavailableAsByoc(credentialId, () => credentials.resolve(credentialId, purpose));
    // The row was re-read: a tenant or provider changed in SQL since `peek` is refused too.
    if (resolved.tenantId !== tenantId || resolved.provider !== providerName) {
      throw new ByocCredentialUnavailableError(credentialId, 'credential changed while it was resolved');
    }
    const adapter = factory(resolved, this.config);
    this.byocOrigin.set(adapter, { credentialId: resolved.id, secretVersion: resolved.version });
    this.byoc.delete(slot);
    if (this.byoc.size >= BYOC_CACHE_MAX) this.byoc.delete(this.byoc.keys().next().value!);
    this.byoc.set(slot, { fingerprint, adapter });
    return adapter;
  }

  /**
   * The carrier refused the credential `adapter` holds (HTTP 401 on a dial): record that
   * verdict on the credential through the credential service, against the secret
   * version this adapter was built with, so a rotation since is never marked by an old
   * secret's refusal (B20). An adapter on the service's own account, or one this registry
   * did not build, has no credential and records nothing. Never throws.
   *
   * @returns whether the verdict was written.
   */
  async recordCredentialRefused(
    adapter: TelephonyProvider,
    reason: string,
    at: { tenantId: string; accountId: string; callId?: string },
  ): Promise<boolean> {
    const origin = this.byocOrigin.get(adapter);
    if (!origin || !this.credentials) return false;
    try {
      const written = await this.credentials().recordCarrierRefusal?.(origin.credentialId, origin.secretVersion, reason, at);
      return written !== null && written !== undefined;
    } catch {
      // The credential service logs its own failures; a resolver that threw says nothing more.
      return false;
    }
  }

  /** Run a credential-service call; a credential that cannot serve drops its adapters. */
  private async unavailableAsByoc<T>(credentialId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof CredentialUnavailableError)) throw err;
      this.dropByoc(credentialId);
      throw new ByocCredentialUnavailableError(credentialId, err.reason, err.kind);
    }
  }

  private dropByoc(credentialId: string): void {
    for (const k of [...this.byoc.keys()]) if (k.startsWith(`${credentialId}:`)) this.byoc.delete(k);
  }
}
