// Keeps the edge's trunks equal to `gossip_trunks` (docs/gossip.md GS8). The edge forgets them when
// it restarts, so the SDK's `TrunkSync` pushes them at boot, after an edit and after an edge
// restart. Main process only (`bootstrap/voice.ts`); the callback route and a dial reach it through
// `gossip-sync-seam.ts`.
import { TrunkSync, type GossipCallback, type GossipClient, type SyncReport, type SyncStatus, type TrunkConfig, type TrunkSourceData } from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import { primeGossipTrunkSync, setGossipTrunkSyncProvider, trackGossipTrunkSyncFailure } from '@magick-agency/observability/metrics/voice';
import type { GossipTrunkSyncState } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import type { GossipTrunkSyncRecord } from '@magick-agency/db/models/gossip-trunk.model';
import { CredentialSealError, type CredentialSealer } from '../credentials/credential-sealer.js';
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

/** The stored password of a digest trunk, or null when it can never open as things are: none stored, no key for it, a seal that does not fit. */
async function openPassword(row: GossipTrunkSyncRecord, sealer: CredentialSealer | null): Promise<string | null> {
  if (!row.sealed || !sealer) return null;
  try {
    const { password } = await sealer.open(row.sealed, trunkSealContext(row.id, row.tenant_id, row.password_version));
    return typeof password === 'string' && password !== '' ? password : null;
  } catch (err) {
    if (err instanceof CredentialSealError) return null;
    throw err;
  }
}

/**
 * The edge's list as the database has it now. A failed read throws, since a partial list would
 * remove working trunks. So does a key service that cannot be reached: the run fails and is tried
 * again soon, where a trunk held back would count as done and wait for the next check.
 */
async function readTrunks({ repo, sealer }: Pick<GossipTrunkSyncDeps, 'repo' | 'sealer'>): Promise<TrunkSourceData> {
  const rows = await repo.listForSync();
  const trunks = await Promise.all(rows.map(async (row) => {
    const config = structuredClone(row.config) as unknown as TrunkConfig;
    if (config.auth?.mode !== 'digest') return { id: row.id, config };
    const password = await openPassword(row, sealer);
    if (password !== null) return { id: row.id, config: { ...config, auth: { ...config.auth, password } } };
    // By id alone: what the edge has of it is left alone and every other trunk is still pushed.
    log.error({ trunkId: row.id, stored: row.sealed !== null, keyConfigured: sealer !== null }, 'The password of a SIP trunk does not open, so the trunk is not sent to the edge');
    return { id: row.id } as TrunkSourceData['trunks'][number];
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
    return { failing: s.state === 'failing', contested: s.contested, problems: s.problems.length };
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
