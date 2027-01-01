/**
 * Super-admin management of the SIP trunks of the `gossip` carrier (docs/gossip.md GS2, GS3,
 * GS6–GS8). A trunk belongs to the service, not to a tenant's account: a number says which trunk
 * it goes out on (`PhoneNumber.gossip_trunk_id`), and a trunk may be reserved for one tenant. The
 * SIP password is write-only: every read carries `password_set` and nothing else about it.
 *
 * Routes (all under `/super-admin`, super-admin JWT):
 *  - `GET    /gossip/trunks`               → `GossipTrunksResponse` (also when not configured)
 *  - `POST   /gossip/trunks`               `CreateGossipTrunkBody` → 201 `GossipTrunkResponse`
 *  - `PUT    /gossip/trunks/:id`           `UpdateGossipTrunkBody` → `GossipTrunkResponse`
 *  - `DELETE /gossip/trunks/:id`           → 204
 *  - `POST   /gossip/trunks/sync`          → `GossipTrunkSyncResponse`: send every trunk again
 *  - `POST   /phone-numbers/:id/trunk`     `MoveNumberToTrunkBody` → `MoveNumberToTrunkResponse`
 *
 * Errors are `{ error: GossipTrunkErrorCode, message, details? }` (the phone-number routes keep their
 * own shape, with the code in `code`); `details` lists field paths and
 * messages, never submitted values. `message` is ready to show.
 */
import type { AllListed } from '../../primitives';
import type { PhoneNumber } from './super-admin';

/** A trunk's settings, named as the edge names them. No password: it is sent beside them. */
export interface GossipTrunkSettings {
  /** DNS name or IPv4 address of the trunk's SIP server. */
  host: string;
  port: number;
  transport: 'udp' | 'tcp';
  auth: {
    /** `ip`: the trunk trusts our address. `digest`: it asks for a username and password. */
    mode: 'ip' | 'digest';
    /** `digest` only. */
    username?: string;
    /** `digest` only: answer challenges for this realm alone. */
    realm?: string;
  };
  /** Registration needs `digest`. */
  register: { enabled: boolean; expires_s?: number; contact_user?: string };
  /** How numbers are written on this trunk: `+919812345678`, `919812345678`, `09812345678`, `9812345678`. */
  number_format: 'e164_plus' | 'e164_digits' | 'national_0' | 'national';
  /** The country calling code the national formats leave out, e.g. `91`. */
  country_code: string;
  caller_id_header: 'from' | 'p_asserted_identity' | 'p_preferred_identity';
  /** Numbers it may call, as leading digits with `+`. Empty: any. */
  allowed_prefixes: string[];
  /** Most calls at once. */
  max_channels: number;
  /** New calls a second. */
  cps: number;
  /** The regular check that the trunk answers. */
  options: { enabled: boolean; interval_s: number };
}

/**
 * How the last push of one trunk went (GS8), from this server's memory:
 * `off` (the trunk is off, or its tenant is deleted, and the edge does not have it), `pending` (not pushed yet since the start,
 * the edge's restart or the last edit; a trunk that is off: the edge may still have it), `synced`, `refused` (the edge will not take it: `code`),
 * `failed` (did not work this time; tried again soon), `password_unreadable` (the stored password
 * does not open, so the trunk is not sent).
 */
export type GossipTrunkSyncState = 'off' | 'pending' | 'synced' | 'refused' | 'failed' | 'password_unreadable';

export interface GossipTrunkStatus {
  sync: GossipTrunkSyncState;
  /** On `refused` and `failed`: the edge's error code and the setting it is about, when it named one. */
  code: string | null;
  field: string | null;
  /** Whether the trunk answers, as the edge sees it; null when the edge could not be asked or does not have the trunk. */
  state: 'up' | 'down' | 'unknown' | null;
  registration: 'disabled' | 'registering' | 'registered' | 'failed' | null;
  /** Calls on it now; null as `state`. */
  active_calls: number | null;
}

export interface GossipTrunk {
  id: string;
  /** Null: shared. Set: reserved for that tenant; never changes (GS3). */
  tenant_id: string | null;
  tenant_name: string | null;
  /** The tenant it is reserved for is deleted: it is taken off the edge as if it were off, whatever `enabled` says. */
  tenant_deleted: boolean;
  label: string;
  enabled: boolean;
  settings: GossipTrunkSettings;
  password_set: boolean;
  /** Numbers on it that are not deleted. While there are any it cannot be deleted (GS7). */
  number_count: number;
  created_at: string;
  updated_at: string;
  status: GossipTrunkStatus;
}

export interface GossipEdgeStatus {
  /** Whether the edge answered this request. */
  reachable: boolean;
  /** It is finishing its calls before a restart and takes no new ones. */
  draining: boolean;
  /** Somebody else keeps changing our trunks at the edge: most likely another deployment with the same consumer id. */
  contested: boolean;
  /** The trunk sync as a whole; `stopped` when it does not run in this process. */
  sync: 'stopped' | 'starting' | 'synced' | 'degraded' | 'failing';
  /** Why the last push failed as a whole, or null. */
  problem: 'unreachable' | 'edge_error' | 'unauthorized' | 'wrong_consumer' | 'source_error' | 'internal_error' | null;
  last_synced_at: string | null;
}

export interface GossipTrunksResponse {
  /** False: this server has no account on the edge. Trunks are still listed; every write is refused. */
  configured: boolean;
  /** False: the server has no credential key, so no password can be saved. */
  store_available: boolean;
  /** Null when not configured. */
  edge: GossipEdgeStatus | null;
  trunks: GossipTrunk[];
}

export interface GossipTrunkResponse {
  trunk: GossipTrunk;
}

export interface CreateGossipTrunkBody {
  label: string;
  /** Null: shared. */
  tenant_id: string | null;
  enabled: boolean;
  settings: GossipTrunkSettings;
  /** Needed for `digest`, refused for `ip`. */
  password?: string;
}

/** The whole trunk as it should be. Its tenant is not in it: that never changes. */
export interface UpdateGossipTrunkBody {
  label: string;
  enabled: boolean;
  settings: GossipTrunkSettings;
  /**
   * Left out: the stored one is kept, unless the server, port, transport, username or realm changes
   * (`password_required`). `auth.mode: 'ip'` drops it.
   */
  password?: string;
  /** The `updated_at` the form was opened at; an edit in between answers `trunk_changed`. */
  expected_updated_at: string;
}

export interface GossipTrunkSyncResponse {
  /** `running`: still at work when the request had waited long enough. */
  outcome: 'complete' | 'running' | 'stopped' | NonNullable<GossipEdgeStatus['problem']>;
  /** Trunks sent and accepted. */
  pushed: number;
  /** Trunks that are not as they should be. */
  problems: number;
}

/** `POST /super-admin/phone-numbers/:id/trunk`: calls already up stay on the old trunk (GS2). */
export interface MoveNumberToTrunkBody {
  gossip_trunk_id: string;
  /** Bring a deleted number back, active, on this trunk. Of no effect on a number that is not deleted. */
  restore?: boolean;
}

export interface MoveNumberToTrunkResponse {
  phone_number: PhoneNumber;
}

/**
 * Why a trunk write, or adding or moving a number on this carrier, was refused.
 * - `gossip_not_configured` (409): the server has no account on the edge.
 * - `credential_store_unavailable` (503): no credential key, so a password cannot be saved.
 * - `password_required` (400): `digest` without a password, or an edit that changes the server, port,
 *   transport, username or realm and keeps the password: it would be used at a server it was not entered for.
 * - `trunk_changed` (409): edited since the form was opened.
 * - `trunk_in_use` (409): numbers that are not deleted are on it.
 * - `trunk_required` (400): a number on this carrier needs a trunk.
 * - `trunk_not_allowed` (409): a trunk on a number of another carrier.
 * - `trunk_reserved` (409): the trunk is reserved for a tenant and the number is assigned to another.
 * - `phone_number_deleted` (409): a deleted number cannot be moved, only brought back (`restore`).
 */
export type GossipTrunkErrorCode =
  | 'gossip_not_configured'
  | 'credential_store_unavailable'
  | 'invalid_input'
  | 'tenant_not_found'
  | 'trunk_not_found'
  | 'duplicate_label'
  | 'password_required'
  | 'trunk_changed'
  | 'trunk_in_use'
  | 'trunk_required'
  | 'trunk_not_allowed'
  | 'trunk_reserved'
  | 'phone_number_not_found'
  | 'phone_number_deleted';

/** Runtime list of {@link GossipTrunkErrorCode}, in declaration order. */
export const GOSSIP_TRUNK_ERROR_CODES = [
  'gossip_not_configured',
  'credential_store_unavailable',
  'invalid_input',
  'tenant_not_found',
  'trunk_not_found',
  'duplicate_label',
  'password_required',
  'trunk_changed',
  'trunk_in_use',
  'trunk_required',
  'trunk_not_allowed',
  'trunk_reserved',
  'phone_number_not_found',
  'phone_number_deleted',
] as const satisfies readonly GossipTrunkErrorCode[];

const _allGossipTrunkErrorCodesListed: AllListed<GossipTrunkErrorCode, typeof GOSSIP_TRUNK_ERROR_CODES> = true;
void _allGossipTrunkErrorCodesListed;

export interface GossipTrunkError {
  error: GossipTrunkErrorCode;
  message: string;
  details?: Array<{ path: string; message: string }>;
}
