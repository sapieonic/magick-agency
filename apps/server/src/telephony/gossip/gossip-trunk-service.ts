// The super-admin's trunks (docs/gossip.md §2): the settings and the sealed password in the
// database, then the sync told. The password goes in and never comes out: no answer, log line or
// audit entry of this service holds it.
import { randomUUID } from 'node:crypto';
import type {
  GossipEdgeStatus,
  GossipTrunk,
  GossipTrunkErrorCode,
  GossipTrunkSettings,
  GossipTrunksResponse,
  GossipTrunkSyncResponse,
} from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import type { GossipTrunkRecord, SealedTrunkPassword } from '@magick-agency/db/models/gossip-trunk.model';
import { GOSSIP_TRUNK_LABEL_UNIQUE, gossipTrunkRepository, type GossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import { createChildLogger } from '@magick-agency/observability';
import type { GossipClient, Health } from '@magick-comms/gossip-sdk';
import { config } from '../../config/index.js';
import { withTimeoutOr } from '../../utils/with-timeout.js';
import { buildSealerFromConfig } from '../credentials/configured-sealer.js';
import type { CredentialSealer } from '../credentials/credential-sealer.js';
import { gossipClient, gossipConfigured } from './gossip-edge.js';
import type { CreateGossipTrunkInput, UpdateGossipTrunkInput } from './gossip-trunk-settings.js';
import { trunkSealContext } from './gossip-trunk-seal.js';
import { getGossipTrunkSync, type GossipTrunkSync, type GossipTrunkSyncItem } from './gossip-trunk-sync.js';

const log = createChildLogger({ component: 'gossip-trunk-service' });

/** How long opening the page may wait for the edge, and "Send again" for the run it starts. */
const HEALTH_TIMEOUT_MS = 2_000;
const SEND_AGAIN_WAIT_MS = 10_000;

export type TrunkResult<T> = { ok: true; value: T } | { ok: false; code: GossipTrunkErrorCode; message: string; path?: string };

export interface GossipTrunkServiceDeps {
  repo: Pick<GossipTrunkRepository, 'list' | 'create' | 'update' | 'delete'>;
  sealer: () => CredentialSealer | null;
  /** The edge's client, or null while the carrier is not configured. */
  client: () => GossipClient | null;
  sync: () => GossipTrunkSync | null;
  timing?: { healthMs?: number; sendAgainMs?: number };
}

/** What a write changed, for its audit entry. */
export interface TrunkWrite {
  trunk: GossipTrunk;
  passwordChanged: boolean;
  passwordVersion: number;
  /** What an edit replaced; absent on a new trunk. */
  previous?: Pick<GossipTrunk, 'label' | 'enabled' | 'settings'>;
}

const settingsOf = (row: GossipTrunkRecord): GossipTrunkSettings => row.config as unknown as GossipTrunkSettings;

/** Where and as whom a password is used (GS6). */
const loginOf = (s: GossipTrunkSettings): string =>
  JSON.stringify([s.host.toLowerCase(), s.port, s.transport, s.auth.username ?? '', s.auth.realm ?? '']);

const refusal = (code: GossipTrunkErrorCode, message: string, path?: string): Extract<TrunkResult<never>, { ok: false }> =>
  ({ ok: false, code, message, ...(path ? { path } : {}) });

const NOT_FOUND = refusal('trunk_not_found', 'This trunk is not there any more');
const NO_KEY = refusal('credential_store_unavailable', 'This server has no credential key, so a password cannot be saved. Set the key and try again.');

export class GossipTrunkService {
  constructor(private readonly deps: GossipTrunkServiceDeps) {}

  /** Null, or why no trunk can be written on this server. */
  unconfigured(): Extract<TrunkResult<never>, { ok: false }> | null {
    return this.deps.client() ? null : refusal('gossip_not_configured', 'SIP trunks are not set up on this server');
  }

  async list(): Promise<GossipTrunksResponse> {
    const [rows, health] = await Promise.all([this.deps.repo.list(), this.readHealth()]);
    const configured = this.deps.client() !== null;
    return {
      configured,
      store_available: this.deps.sealer() !== null,
      edge: configured ? this.edgeStatus(health) : null,
      trunks: rows.map((row) => this.toWire(row, health)),
    };
  }

  async create(input: CreateGossipTrunkInput, adminId: string): Promise<TrunkResult<TrunkWrite>> {
    const off = this.unconfigured();
    if (off) return off;
    const id = randomUUID();
    let password: SealedTrunkPassword | null = null;
    if (input.settings.auth.mode === 'digest') {
      if (input.password === undefined) return refusal('password_required', 'Enter the password', 'password');
      const sealer = this.deps.sealer();
      if (!sealer) return NO_KEY;
      password = await sealer.seal({ password: input.password }, trunkSealContext(id, input.tenant_id, 1));
    }
    try {
      const row = await this.deps.repo.create({
        id, tenant_id: input.tenant_id, label: input.label, enabled: input.enabled,
        config: { ...input.settings }, password, admin_id: adminId,
      });
      return this.written(row, password !== null);
    } catch (err) {
      return this.refusedWrite(err);
    }
  }

  /**
   * Edit a trunk, judged with its row locked. A kept password is used only where and as it was
   * entered for: with the login's place or name changed it must be entered again, or whoever may
   * edit a trunk could have the edge log in with it at a server of their own.
   */
  async update(id: string, input: UpdateGossipTrunkInput, adminId: string): Promise<TrunkResult<TrunkWrite>> {
    const off = this.unconfigured();
    if (off) return off;
    type Refused = Extract<TrunkResult<never>, { ok: false }>;
    let previous: TrunkWrite['previous'];
    try {
      const result = await this.deps.repo.update<Refused>(id, adminId, async (current) => {
        previous = { label: current.label, enabled: current.enabled, settings: settingsOf(current) };
        if (current.updated_at.getTime() !== Date.parse(input.expected_updated_at)) {
          return { refuse: refusal('trunk_changed', 'This trunk was changed after you opened it. Refresh the page and make your change again.') };
        }
        const write = { label: input.label, enabled: input.enabled, config: { ...input.settings } };
        if (input.settings.auth.mode === 'ip') return { write: { ...write, password: null } };
        if (input.password !== undefined) {
          const sealer = this.deps.sealer();
          if (!sealer) return { refuse: NO_KEY };
          const password = await sealer.seal({ password: input.password }, trunkSealContext(id, current.tenant_id, current.password_version + 1));
          return { write: { ...write, password } };
        }
        if (!current.password_set) return { refuse: refusal('password_required', 'Enter the password', 'password') };
        const old = settingsOf(current);
        if (loginOf(old) !== loginOf(input.settings)) {
          return { refuse: refusal('password_required', 'Enter the password again: the server, port, transport, username or realm has changed', 'password') };
        }
        return { write };
      });
      if (result.ok) return this.written(result.trunk, input.password !== undefined, previous);
      return result.reason === 'refused' ? result.refusal : NOT_FOUND;
    } catch (err) {
      return this.refusedWrite(err);
    }
  }

  async delete(id: string): Promise<TrunkResult<GossipTrunkRecord>> {
    const off = this.unconfigured();
    if (off) return off;
    const result = await this.deps.repo.delete(id);
    if (!result.ok) {
      if (result.reason === 'trunk_not_found') return NOT_FOUND;
      const n = result.numberCount;
      return refusal('trunk_in_use', `${n === 1 ? '1 number is' : `${n} numbers are`} on this trunk. Move ${n === 1 ? 'it' : 'them'} to another trunk or delete ${n === 1 ? 'it' : 'them'} first.`);
    }
    this.deps.sync()?.trunkChanged(id);
    return { ok: true, value: result.trunk };
  }

  async sendAgain(): Promise<TrunkResult<GossipTrunkSyncResponse>> {
    const off = this.unconfigured();
    if (off) return off;
    const sync = this.deps.sync();
    if (!sync) return { ok: true, value: { outcome: 'stopped', pushed: 0, problems: 0 } };
    const report = await withTimeoutOr(sync.sendAgain(), this.deps.timing?.sendAgainMs ?? SEND_AGAIN_WAIT_MS, null);
    return {
      ok: true,
      value: report
        ? { outcome: report.outcome, pushed: report.pushed, problems: report.problems }
        : { outcome: 'running', pushed: 0, problems: sync.status().problems.length },
    };
  }

  private async written(row: GossipTrunkRecord, passwordChanged: boolean, previous?: TrunkWrite['previous']): Promise<TrunkResult<TrunkWrite>> {
    this.deps.sync()?.trunkChanged(row.id);
    return { ok: true, value: { trunk: this.toWire(row, null), passwordChanged, passwordVersion: row.password_version, ...(previous ? { previous } : {}) } };
  }

  private refusedWrite(err: unknown): Extract<TrunkResult<never>, { ok: false }> {
    if (isUniqueViolation(err, GOSSIP_TRUNK_LABEL_UNIQUE)) return refusal('duplicate_label', 'Another trunk has this name', 'label');
    if ((err as { constraint?: string }).constraint === 'gossip_trunks_tenant_id_fkey') return refusal('tenant_not_found', 'This organisation is not there any more', 'tenant_id');
    throw err;
  }

  /** The edge's own view, once per request; null when it does not answer in time. */
  private async readHealth(): Promise<Health | null> {
    const client = this.deps.client();
    if (!client) return null;
    try {
      return await client.health({ timeoutMs: this.deps.timing?.healthMs ?? HEALTH_TIMEOUT_MS });
    } catch (err) {
      log.warn({ err }, 'The SIP edge did not say how its trunks are');
      return null;
    }
  }

  private edgeStatus(health: Health | null): GossipEdgeStatus {
    const status = this.deps.sync()?.status();
    const outcome = status?.lastOutcome;
    return {
      reachable: health !== null,
      draining: health?.draining ?? false,
      contested: status?.contested ?? false,
      sync: status?.state ?? 'stopped',
      problem: outcome === undefined || outcome === 'complete' || outcome === 'stopped' ? null : outcome,
      last_synced_at: status?.lastCompleteAt?.toISOString() ?? null,
    };
  }

  /** A trunk that is off, or whose tenant is deleted, reads `off` only once the edge no longer has it: until then calls can still go out on it. */
  private offStatus(pushed: GossipTrunkSyncItem, health: Health | null, atEdge: boolean): GossipTrunkSyncItem {
    const plain = (sync: 'off' | 'pending') => ({ sync, code: null, field: null });
    if (!this.deps.client()) return plain('off');
    if (health && !atEdge) return plain('off');
    if (pushed.sync === 'failed' || pushed.sync === 'refused') return { ...pushed, sync: 'failed' };
    return plain(atEdge || pushed.sync === 'pending' ? 'pending' : 'off');
  }

  private toWire(row: GossipTrunkRecord, health: Health | null): GossipTrunk {
    const sync = this.deps.sync();
    const seen = health?.trunks?.find((t) => t.id === row.id);
    const pushed = sync?.itemStatus(row.id, sync.status()) ?? { sync: 'pending' as const, code: null, field: null };
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      tenant_name: row.tenant_name,
      tenant_deleted: row.tenant_deleted,
      label: row.label,
      enabled: row.enabled,
      settings: settingsOf(row),
      password_set: row.password_set,
      number_count: row.number_count,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
      status: {
        ...(row.enabled && !row.tenant_deleted ? pushed : this.offStatus(pushed, health, seen !== undefined)),
        state: seen?.state ?? null,
        registration: seen?.registration_state ?? null,
        active_calls: seen?.active_channels ?? null,
      },
    };
  }
}

let service: GossipTrunkService | null = null;

export function getGossipTrunkService(): GossipTrunkService {
  if (!service) {
    const sealer = buildSealerFromConfig(config.telephonyCredentials);
    service = new GossipTrunkService({
      repo: gossipTrunkRepository,
      sealer: () => sealer,
      client: () => (gossipConfigured(config.telephony) ? gossipClient(config.telephony.gossip) : null),
      sync: getGossipTrunkSync,
    });
  }
  return service;
}
