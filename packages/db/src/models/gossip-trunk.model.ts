// The SIP trunks of the `gossip` carrier (0128_gossip_trunks.sql, docs/gossip.md GS2–GS7).
//
// `GossipTrunkRecord` carries no secret material and is what every listing and API path reads. The
// sealed password is in `GossipTrunkSyncRecord`, which only the trunk sync reads.
import type { PhoneNumberRecord } from './phone-number.model.js';

export interface GossipTrunkRecord {
  id: string;
  /** NULL: shared. Set: reserved for that tenant; never changes (GS3). */
  tenant_id: string | null;
  tenant_name: string | null;
  /** That tenant is deleted: the sync leaves the trunk out, enabled or not. */
  tenant_deleted: boolean;
  label: string;
  enabled: boolean;
  /** The settings as the edge names them, without the password. */
  config: Record<string, unknown>;
  password_set: boolean;
  /** Counts every password the trunk has had; part of the seal's context (GS6). */
  password_version: number;
  /** Numbers on it that are not deleted. */
  number_count: number;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

/** A password as the sealer sealed it. */
export interface SealedTrunkPassword {
  ciphertext: Buffer;
  wrappedDek: Buffer;
  kekId: string;
}

/** An enabled trunk as the sync reads it; none of a deleted tenant's. */
export interface GossipTrunkSyncRecord {
  id: string;
  tenant_id: string | null;
  config: Record<string, unknown>;
  password_version: number;
  sealed: SealedTrunkPassword | null;
}

export interface CreateGossipTrunkInput {
  /** Chosen by the caller: the seal binds the row id, so it exists before the INSERT. */
  id: string;
  tenant_id: string | null;
  label: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Sealed under version 1. */
  password: SealedTrunkPassword | null;
  admin_id: string;
}

/** What an edit writes; a field left out stays. */
export interface GossipTrunkChange {
  label?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** Null drops it. A new one is sealed under the current `password_version + 1`, which the write sets. */
  password?: SealedTrunkPassword | null;
}

export type UpdateGossipTrunkResult<R> =
  | { ok: true; trunk: GossipTrunkRecord }
  | { ok: false; reason: 'trunk_not_found' }
  /** The caller's decision under the lock refused it. */
  | { ok: false; reason: 'refused'; refusal: R };

export type DeleteGossipTrunkResult =
  | { ok: true; trunk: GossipTrunkRecord }
  | { ok: false; reason: 'trunk_not_found' }
  | { ok: false; reason: 'trunk_in_use'; numberCount: number };

export type MoveNumberToTrunkResult =
  | { ok: true; phoneNumber: PhoneNumberRecord; previousTrunkId: string | null; /** It was deleted, and is active again. */ restored: boolean }
  | { ok: false; reason: 'phone_number_not_found' | 'phone_number_deleted' | 'trunk_not_found' | 'trunk_not_allowed' }
  /** Reserved for another tenant than one the number is assigned to. */
  | { ok: false; reason: 'trunk_reserved' };
