/**
 * Tenant access (docs/tenant-access.md TA3, TA11, TA12, TA15): the in-memory copy of `tenant_access`
 * every process reads on its hot paths, and the one writer of the table.
 *
 *  - Reads are synchronous Map lookups (`get`, `level`, `blocksWrites`, ...). No row: active.
 *  - The Map is replaced from the table at boot (`load`, which may throw: a process that cannot
 *    read the table does not start, TA15) and every `refreshMs` after (`start`; a failed refresh
 *    keeps the cache and logs at warn). A refresh emits `onChange` for every tenant whose version
 *    changed, except on the first load.
 *  - The primary's writes (`set`, `restore`) apply locally at once and emit `onChange`; the
 *    primary broadcasts that to its media workers, which `apply` it (TA15). Workers never write.
 *
 * `set()` order is pinned (TA7): the transaction (row + platform audit row), the super-admin audit
 * row, `apply` (so every gate already reads "on hold"), then the hold hook that pauses the
 * running campaigns. The hook is registered by the agency area (`setTenantHoldHook`); this module
 * imports nothing from it.
 */
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { auditRepository } from '@magick-agency/db/repositories/platform/audit.repository';
import type { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import type {
  SetTenantAccessBody,
} from '@magick-agency/contracts/api/platform/super-admin';
import type { TenantAccessLevel } from '@magick-agency/contracts/api/platform/tenant-access';
import { SYSTEM_AUDIT_ACTOR } from '../audit/platform/audit-actor.js';
import { canonicalUuidOrNull } from '../utils/uuid.js';
import type { PlatformCreateAuditLogInput } from '../audit/platform/audit-logger.js';
import { writeSuperAdminAudit } from '../audit/super-admin-audit.js';
import {
  TenantNotFoundError,
  stateFromRow,
  versionOf,
  type TenantAccessActor,
  type TenantAccessState,
} from './types.js';

/**
 * The tenant id as the cache, the gates, the broadcast and the stations key it: Postgres's own
 * spelling. An upper-case id would write the right row (the SQL casts it) but cache it under a
 * key no gate reads. Not a uuid at all: no such tenant.
 */
function canonicalTenantId(raw: string): string {
  const id = canonicalUuidOrNull(raw);
  if (id === null) throw new TenantNotFoundError(raw);
  return id;
}

/** What one level allows, for the gates below. */
interface LevelPolicy {
  readonly blocksWrites: boolean;
  readonly refusesOutbound: boolean;
  readonly refusesInbound: boolean;
  readonly allowsBackground: boolean;
}

/**
 * Every level's answer to each gate (docs/tenant-access.md §6). A `Record` over the levels, so a
 * new level (`notice`, `locked`) is a compile error here until its row says what it allows.
 */
const LEVEL_POLICY: Readonly<Record<TenantAccessLevel, LevelPolicy>> = Object.freeze({
  active: { blocksWrites: false, refusesOutbound: false, refusesInbound: false, allowsBackground: true },
  read_only: { blocksWrites: true, refusesOutbound: true, refusesInbound: true, allowsBackground: false },
});

/** The logger calls the service makes (pino's shape). */
export interface TenantAccessLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface TenantAccessServiceDeps {
  repo: Pick<TenantAccessRepository, 'listAll' | 'lockByTenant' | 'upsert' | 'delete'>;
  pool: Pick<Pool, 'connect'>;
  logger: TenantAccessLogger;
  /** How often the cache is reloaded from the table. Default 30 s. */
  refreshMs?: number;
}

export type TenantAccessListener = (tenantId: string, state: TenantAccessState | null) => void;

/**
 * The hold hook (TA7): pauses the tenant's running campaigns when its account goes on hold and
 * answers their ids. Registered by the agency area at start; null in a process without it.
 */
export type TenantHoldHook = (tenantId: string) => Promise<string[]>;

let holdHook: TenantHoldHook | null = null;

/** Register (or clear, with null) the hold hook `set()` calls on active → on hold. */
export function setTenantHoldHook(fn: TenantHoldHook | null): void {
  holdHook = fn;
}

export interface SetTenantAccessInput extends SetTenantAccessBody {
  tenantId: string;
}

export interface SetTenantAccessResult {
  state: TenantAccessState;
  previous: TenantAccessState | null;
  campaignsPaused: string[];
}

const DEFAULT_REFRESH_MS = 30_000;

export class TenantAccessService {
  private readonly states = new Map<string, TenantAccessState>();
  private readonly listeners = new Set<TenantAccessListener>();
  private timer: NodeJS.Timeout | null = null;
  private loaded = false;
  /** Bumped by every `apply`; a load that started before an apply leaves that tenant alone. */
  private epoch = 0;
  private readonly touchedAt = new Map<string, number>();

  constructor(private readonly deps: TenantAccessServiceDeps) {}

  // ── The cache ───────────────────────────────────────────────────────────

  /**
   * Replace the cache from the table. A tenant `apply`'d while the read was in flight keeps its
   * entry: the apply is newer than the read. Emits `onChange` for each changed version, except on
   * the first load. Throws when the table cannot be read.
   */
  async load(): Promise<void> {
    const startEpoch = this.epoch;
    const rows = await this.deps.repo.listAll();
    const next = new Map<string, TenantAccessState>();
    for (const row of rows) next.set(row.tenant_id, stateFromRow(row));

    const changed: Array<[string, TenantAccessState | null]> = [];
    const tenants = new Set<string>([...this.states.keys(), ...next.keys()]);
    for (const tenantId of tenants) {
      // Strictly after: only an apply made while this read was in flight (epoch bumped past
      // `startEpoch`) wins over it. One made before the read started is older than the read, so the
      // table's answer stands (the most recent apply before a reload must not be skipped forever).
      if ((this.touchedAt.get(tenantId) ?? -1) > startEpoch) continue;
      const before = this.states.get(tenantId) ?? null;
      const after = next.get(tenantId) ?? null;
      if (sameVersion(before, after)) continue;
      if (after) this.states.set(tenantId, after);
      else this.states.delete(tenantId);
      changed.push([tenantId, after]);
    }
    const first = !this.loaded;
    this.loaded = true;
    if (!first) for (const [tenantId, state] of changed) this.emit(tenantId, state);
  }

  /** Reload every `refreshMs` (unref'd). A failed reload keeps the cache and logs at warn. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.load().catch((err: unknown) => {
        this.deps.logger.warn({ err: errText(err) }, 'Tenant access refresh failed; keeping the cached access');
      });
    }, this.deps.refreshMs ?? DEFAULT_REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get(tenantId: string): TenantAccessState | null {
    return this.states.get(tenantId) ?? null;
  }

  level(tenantId: string): TenantAccessLevel {
    return this.states.get(tenantId)?.level ?? 'active';
  }

  /** TA4: the tenant's users may not change anything (the request gate's question). */
  blocksWrites(tenantId: string): boolean {
    return LEVEL_POLICY[this.level(tenantId)].blocksWrites;
  }

  /** TA6: no new outbound call may start. */
  refusesOutbound(tenantId: string): boolean {
    return LEVEL_POLICY[this.level(tenantId)].refusesOutbound;
  }

  /** TA9: an inbound call is answered with the closed message, not routed. */
  refusesInbound(tenantId: string): boolean {
    return LEVEL_POLICY[this.level(tenantId)].refusesInbound;
  }

  /** TA10: background work (automations, report periods, summaries) may run for the tenant. */
  allowsBackground(tenantId: string): boolean {
    return LEVEL_POLICY[this.level(tenantId)].allowsBackground;
  }

  /** Replace one tenant's entry (a write here, or the primary's broadcast). Emits only when the version changed. */
  apply(tenantId: string, state: TenantAccessState | null): void {
    this.epoch += 1;
    this.touchedAt.set(tenantId, this.epoch);
    const before = this.states.get(tenantId) ?? null;
    if (state) this.states.set(tenantId, state);
    else this.states.delete(tenantId);
    if (!sameVersion(before, state)) this.emit(tenantId, state);
  }

  /** Listen for changes; answers the function that stops listening. A listener's throw is logged, never passed on. */
  onChange(fn: TenantAccessListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(tenantId: string, state: TenantAccessState | null): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(tenantId, state);
      } catch (err) {
        this.deps.logger.error({ tenantId, err: errText(err) }, 'Tenant access listener threw; other listeners still ran');
      }
    }
  }

  // ── Writes (the primary, through the super-admin routes) ───────────────

  /**
   * Put the account on hold, or change the hold's text (TA11). Throws `TenantNotFoundError` for
   * an unknown or deleted tenant. Order pinned: transaction (with both audit rows: the platform
   * row and, SEC105, the super-admin row), apply, hold hook.
   */
  async set(input: SetTenantAccessInput, actor: TenantAccessActor): Promise<SetTenantAccessResult> {
    const tenantId = canonicalTenantId(input.tenantId);
    const { previous, state } = await withTransaction(async (client) => {
      await lockLiveTenant(client, tenantId);
      const before = await this.deps.repo.lockByTenant(client, tenantId);
      const row = await this.deps.repo.upsert(client, {
        tenantId,
        level: input.level,
        reason: input.reason,
        message: input.message,
        agentMessage: input.agent_message,
        internalNote: input.internal_note,
        setBy: actor.superAdminId,
      });
      const after = stateFromRow(row);
      const prev = before ? stateFromRow(before) : null;
      await auditRepository.insertBatch([platformAuditRow(tenantId, prev, after)], client);
      await recordAccessAudit(client, 'tenant_access_set', tenantId, actor, {
        before: prev ? auditSnapshot(prev) : null,
        after: auditSnapshot(after),
      });
      return { previous: prev, state: after };
    }, { pool: this.deps.pool });

    this.apply(tenantId, state);

    let campaignsPaused: string[] = [];
    if (previous === null && holdHook) {
      try {
        campaignsPaused = await holdHook(tenantId);
      } catch (err) {
        // The pacing reconciler pauses whatever this missed (TA7).
        this.deps.logger.error({ tenantId, err: errText(err) }, 'Could not pause running campaigns for an account hold; the hold stands');
      }
    }
    return { state, previous, campaignsPaused };
  }

  /**
   * Restore the account (TA11): delete the row. A tenant with no row is a no-op that still
   * answers and writes no audit row of either kind: nothing changed. Throws
   * `TenantNotFoundError` for an unknown or deleted tenant. Never resumes a campaign (TA7).
   */
  async restore(rawTenantId: string, internalNote: string | null, actor: TenantAccessActor): Promise<{ previous: TenantAccessState | null }> {
    const tenantId = canonicalTenantId(rawTenantId);
    const previous = await withTransaction(async (client) => {
      await lockLiveTenant(client, tenantId);
      const row = await this.deps.repo.delete(client, tenantId);
      const prev = row ? stateFromRow(row) : null;
      // An active tenant: nothing was restored, so no row of either kind says it was.
      if (prev) {
        await auditRepository.insertBatch([platformAuditRow(tenantId, prev, null)], client);
        await recordAccessAudit(client, 'tenant_access_restored', tenantId, actor, {
          before: auditSnapshot(prev),
          internal_note: internalNote,
        });
      }
      return prev;
    }, { pool: this.deps.pool });

    this.apply(tenantId, null);
    return { previous };
  }
}

/**
 * The super-admin audit row of a hold change, in the change's own transaction (SEC105): the hold
 * and its row commit together or not at all. `details` between the tenant id and who, from where.
 */
async function recordAccessAudit(
  client: Pick<PoolClient, 'query'>,
  action: 'tenant_access_set' | 'tenant_access_restored',
  tenantId: string,
  actor: TenantAccessActor,
  details: Record<string, unknown>,
): Promise<void> {
  await writeSuperAdminAudit({
    admin_id: actor.superAdminId,
    admin_email: actor.email,
    action,
    resource_type: 'tenant',
    resource_id: tenantId,
    details: { tenant_id: tenantId, ...details, ip: actor.ip, user_agent: actor.userAgent },
  }, { client });
}

/** Lock the tenant row against a concurrent delete; throws `TenantNotFoundError` when it is gone or deleted. */
async function lockLiveTenant(client: { query: Pool['query'] }, tenantId: string): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM tenants WHERE id = $1 AND status <> 'deleted' FOR NO KEY UPDATE`,
    [tenantId],
  );
  if (rows.length === 0) throw new TenantNotFoundError(tenantId);
}

/**
 * The platform audit row (TA12): the SYSTEM actor, filed under the tenant. The tenant's own
 * trail sees what changed and the text its users were shown, never the internal note or who.
 */
function platformAuditRow(
  tenantId: string,
  previous: TenantAccessState | null,
  next: TenantAccessState | null,
): PlatformCreateAuditLogInput {
  return {
    tenant_id: tenantId,
    ...SYSTEM_AUDIT_ACTOR,
    action: 'tenant.access_changed',
    resource_type: 'tenant',
    resource_id: tenantId,
    details: {
      level: next?.level ?? 'active',
      previous_level: previous?.level ?? 'active',
      reason: next?.reason ?? null,
      message: next?.message ?? null,
      agent_message: next?.agentMessage ?? null,
      since: next ? next.since.toISOString() : null,
    },
  };
}

/** The whole state for the super-admin audit row, internal note included. */
function auditSnapshot(s: TenantAccessState): Record<string, unknown> {
  return {
    level: s.level,
    reason: s.reason,
    message: s.message,
    agent_message: s.agentMessage,
    internal_note: s.internalNote,
    since: s.since.toISOString(),
  };
}

function sameVersion(a: TenantAccessState | null, b: TenantAccessState | null): boolean {
  if (a === null || b === null) return a === b;
  return versionOf(a) === versionOf(b) && a.level === b.level;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
