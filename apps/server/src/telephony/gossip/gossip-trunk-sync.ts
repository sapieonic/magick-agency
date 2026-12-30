// Keeps the edge's trunks equal to `gossip_trunks` (docs/gossip.md GS8). The edge forgets them when
// it restarts, so the SDK's `TrunkSync` pushes them at boot, after an edit and after an edge
// restart. Main process only (`bootstrap/voice.ts`); the callback route and a dial reach it through
// `gossip-sync-seam.ts`.
import { TrunkSync, type GossipCallback, type GossipClient, type SyncReport, type SyncStatus, type TrunkConfig, type TrunkSourceData } from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import { primeGossipTrunkSync, setGossipTrunkSyncProvider, trackGossipTrunkSyncFailure } from '@magick-agency/observability/metrics/voice';
import type { GossipTrunkSyncState } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import type { GossipTrunkSyncRecord } from '@magick-agency/db/models/gossip-trunk.model';
import type { CredentialSealer } from '../credentials/credential-sealer.js';
import { setGossipSync, type GossipSyncSeam } from './gossip-sync-seam.js';
import { trunkSealContext } from './gossip-trunk-seal.js';

const log = createChildLogger({ component: 'gossip-trunk-sync' });

/** Least time between two runs asked for by dials: each dial on a missing trunk asks for one. */
const HINT_GAP_MS = 5_000;

export interface GossipTrunkSyncDeps {
  client: GossipClient;
  /** Our consumer id at the edge: with another deployment's token nothing is written (GS1). */
  consumer: string;
  repo: { listForSync(): Promise<GossipTrunkSyncRecord[]> };
  sealer: CredentialSealer | null;
  /** Tests only: the SDK's waits. */
  timing?: { checkIntervalMs?: number; retryBaseMs?: number; retryMaxMs?: number; authRetryMs?: number; hintGapMs?: number };
}

/** The edge's list as the database has it now. A failed read throws; a partial list would remove working trunks. */
async function readTrunks({ repo, sealer }: Pick<GossipTrunkSyncDeps, 'repo' | 'sealer'>): Promise<TrunkSourceData> {
  const rows = await repo.listForSync();
  const trunks = await Promise.all(rows.map(async (row) => {
    const config = structuredClone(row.config) as unknown as TrunkConfig;
    if (config.auth?.mode !== 'digest') return { id: row.id, config };
    try {
      if (!row.sealed) throw new Error('no password is stored');
      if (!sealer) throw new Error('no credential key is configured');
      const { password } = await sealer.open(row.sealed, trunkSealContext(row.id, row.tenant_id, row.password_version));
      if (typeof password !== 'string' || password === '') throw new Error('the sealed value holds no password');
      return { id: row.id, config: { ...config, auth: { ...config.auth, password } } };
    } catch (err) {
      // By id alone: the edge keeps what it has and every other trunk is still pushed. The sealer's
      // errors carry no key or password.
      log.error({ err, trunkId: row.id }, 'The password of a SIP trunk does not open; the edge keeps the settings it has');
      return { id: row.id } as TrunkSourceData['trunks'][number];
    }
  }));
  return { trunks };
}

export interface GossipTrunkSyncItem {
  sync: GossipTrunkSyncState;
  code: string | null;
  field: string | null;
}

export class GossipTrunkSync implements GossipSyncSeam {
  readonly #sync: TrunkSync;
  readonly #hintGapMs: number;
  /**
   * Trunks edited and not yet seen by a complete run: `failedAt` is null while the run asked for is
   * out, then when it failed; a run complete after that has read the edit.
   */
  readonly #edited = new Map<string, { failedAt: number | null }>();
  #hint: NodeJS.Timeout | null = null;
  #lastHint = Number.NEGATIVE_INFINITY;

  constructor(deps: GossipTrunkSyncDeps) {
    const { hintGapMs = HINT_GAP_MS, ...timing } = deps.timing ?? {};
    this.#hintGapMs = hintGapMs;
    this.#sync = new TrunkSync({
      client: deps.client,
      consumer: deps.consumer,
      source: () => readTrunks(deps),
      // The source throws when it cannot read, so an empty list is the last trunk disabled.
      allowEmpty: true,
      logger: log,
      onError: (_err, { phase }) => trackGossipTrunkSyncFailure(phase),
      ...timing,
    });
  }

  start(): void {
    this.#sync.start();
  }

  async stop(): Promise<void> {
    if (this.#hint) clearTimeout(this.#hint);
    this.#hint = null;
    await this.#sync.stop();
  }

  handleCallback(event: GossipCallback): boolean {
    return this.#sync.handleCallback(event);
  }

  /** A dial's or a worker's hint: at most one run each {@link HINT_GAP_MS}, the last one never lost. */
  requestSync(reason: string): void {
    if (this.#hint) return;
    const wait = Math.max(0, this.#lastHint + this.#hintGapMs - performance.now());
    this.#hint = setTimeout(() => {
      this.#hint = null;
      this.#lastHint = performance.now();
      log.info({ reason }, 'SIP trunk sync asked for');
      void this.#sync.requestSync();
    }, wait);
    this.#hint.unref();
  }

  /** After every committed write of a trunk: read again and push. Does not wait. */
  trunkChanged(trunkId: string): void {
    const edit: { failedAt: number | null } = { failedAt: null };
    this.#edited.set(trunkId, edit);
    void this.#sync.requestSync().then((report) => {
      if (report.outcome !== 'complete') edit.failedAt = Date.now();
      else if (this.#edited.get(trunkId) === edit) this.#edited.delete(trunkId);
    });
  }

  /** Every trunk again, changed or not, refused ones included; the edge looks the hosts up again. */
  sendAgain(): Promise<SyncReport> {
    return this.#sync.requestSync({ force: true });
  }

  status(): SyncStatus {
    return this.#sync.status();
  }

  /** How the last push of one enabled trunk went, given one {@link status} for the whole page. */
  itemStatus(trunkId: string, status: SyncStatus): GossipTrunkSyncItem {
    const plain = (sync: GossipTrunkSyncState): GossipTrunkSyncItem => ({ sync, code: null, field: null });
    const edit = this.#edited.get(trunkId);
    if (edit) {
      const seen = edit.failedAt !== null && status.lastCompleteAt !== undefined && status.lastCompleteAt.getTime() > edit.failedAt;
      if (!seen) return plain('pending');
      this.#edited.delete(trunkId);
    }
    const problem = status.problems.find((p) => p.kind === 'trunk' && p.id === trunkId);
    if (!problem) return plain(status.synced ? 'synced' : 'pending');
    if (problem.code === 'no_config_in_source') return plain('password_unreadable');
    return { sync: problem.status === 'rejected' ? 'refused' : 'failed', code: problem.code ?? null, field: problem.field ?? null };
  }
}

let running: GossipTrunkSync | null = null;

/** The sync of this process; null in a media worker and while the carrier is not configured. */
export function getGossipTrunkSync(): GossipTrunkSync | null {
  return running;
}

/** Starts the sync and installs it for the callback route and dials. Returns the stop function. */
export function startGossipTrunkSync(deps: GossipTrunkSyncDeps): () => Promise<void> {
  const sync = new GossipTrunkSync(deps);
  running = sync;
  setGossipSync(sync);
  primeGossipTrunkSync();
  setGossipTrunkSyncProvider(() => {
    const s = sync.status();
    return { failing: s.state === 'failing', problems: s.problems.length };
  });
  sync.start();
  return async () => {
    if (running === sync) {
      running = null;
      setGossipSync(null);
      setGossipTrunkSyncProvider(null);
    }
    await sync.stop();
  };
}
